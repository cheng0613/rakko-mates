import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type PermissionMode,
  type RequestContext,
  type RuntimeKind,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import type {
  AdapterCapabilities,
  AdapterSessionHandle,
  AgentAdapter,
  CanonicalAgentEvent,
} from '../adapters/types.js';
import {
  SessionRuntimeRepository,
  type ApprovalRecord,
  type AsyncQuestionRecord,
  type HandoverRecord,
  type SessionEventRecord,
  type SessionRecord,
} from '../db/repository.js';
import { buildHandoverSnapshot, type HandoverLayer2Summary } from '../handover.js';
import { ToolLoopGuard, evaluateToolPermission } from '../policy/guards.js';

export interface SessionRuntimeServiceDeps {
  repository: SessionRuntimeRepository;
  adapters: Partial<Record<RuntimeKind, AgentAdapter>>;
  eventBus?: EventBus;
  onLiveDelta?: (sessionId: string, event: CanonicalAgentEvent) => void;
  onPersistedEvent?: (event: SessionEventRecord) => void;
  summarizeHandoverLayer2?: (
    events: ReadonlyArray<{ seq: number; topic: string; data: unknown }>,
  ) => Promise<HandoverLayer2Summary>;
}

export interface CreateSessionInput {
  title: string;
  harness?: RuntimeKind;
  modelGroup?: string;
  nodeId?: string;
  workingDir: string;
  permissionMode?: PermissionMode;
}

export interface SessionRuntimeService {
  readonly repository: SessionRuntimeRepository;
  listAvailableHarnesses(): Array<{ kind: RuntimeKind; capabilities: AdapterCapabilities }>;
  createSession(ctx: RequestContext, input: CreateSessionInput): Promise<SessionRecord>;
  getSession(ctx: RequestContext, input: { sessionId: string }): Promise<SessionRecord>;
  listSessions(ctx: RequestContext, input?: { limit?: number }): Promise<SessionRecord[]>;
  sendTurn(
    ctx: RequestContext,
    input: { sessionId: string; prompt: string; dispatchEpoch?: number; proxyAuth?: { baseUrl: string; sessionToken: string } },
  ): Promise<{ turnId: string; text: string; seq: number }>;
  steerTurn(
    ctx: RequestContext,
    input: { sessionId: string; message: string },
  ): Promise<{ accepted: boolean; steerFallbackReason?: 'harness_steer_unsupported' | 'session_not_running' }>;
  interruptTurn(ctx: RequestContext, input: { sessionId: string }): Promise<{ interrupted: boolean }>;
  closeSession(ctx: RequestContext, input: { sessionId: string }): Promise<{ closed: boolean }>;
  switchHarnessHandover(
    ctx: RequestContext,
    input: { sessionId: string; toHarness: RuntimeKind; worktreeBranch?: string },
  ): Promise<{ session: SessionRecord; handover: HandoverRecord; renderedContextPrompt: string }>;
  appendEvent(
    ctx: RequestContext,
    input: { sessionId: string; topic: string; data: unknown },
  ): Promise<SessionEventRecord>;
  listEvents(ctx: RequestContext, input: { sessionId: string; afterSeq?: number }): Promise<SessionEventRecord[]>;
  evaluateAndRecordToolCall(
    ctx: RequestContext,
    input: { sessionId: string; toolName: string; toolInput: unknown },
  ): Promise<{ allow: boolean; approval?: ApprovalRecord; reason?: string }>;
  resolveApproval(
    ctx: RequestContext,
    input: { approvalId: string; decision: 'approved' | 'denied'; reason?: string },
  ): Promise<ApprovalRecord>;
  listPendingApprovals(ctx: RequestContext, input?: { sessionId?: string }): Promise<ApprovalRecord[]>;
  askAsyncQuestion(
    ctx: RequestContext,
    input: { sessionId: string; prompt: string; options?: string[] },
  ): Promise<AsyncQuestionRecord>;
  answerAsyncQuestion(
    ctx: RequestContext,
    input: { questionId: string; answer: string },
  ): Promise<AsyncQuestionRecord>;
  /** Step 4 of the 6-step startup/crash reconciliation protocol (SEC-03). */
  reconcileOrphanSessions(aliveSessionIds: ReadonlySet<string>): Promise<string[]>;
  close(): Promise<void>;
}

export function createSessionRuntimeService(deps: SessionRuntimeServiceDeps): SessionRuntimeService {
  const { repository, adapters, eventBus, onLiveDelta, onPersistedEvent, summarizeHandoverLayer2 } = deps;
  const activeHandles = new Map<string, AdapterSessionHandle>();
  const pendingHandoverPrompts = new Map<string, string>();
  const loopGuards = new Map<string, ToolLoopGuard>();

  const persistEvent = async (
    ctx: RequestContext,
    sessionId: string,
    topic: string,
    data: unknown,
    origin: 'user' | 'assistant' | 'tool' | 'system' = 'system',
  ): Promise<SessionEventRecord> => {
    const stored = repository.appendEvent(sessionId, topic, data);
    onPersistedEvent?.(stored);
    if (eventBus) {
      await eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: 'session.event.appended',
        aggregateId: sessionId,
        aggregateVersion: stored.seq,
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        traceId: ctx.traceId,
        occurredAt: stored.createdAtMs,
        payload: { sessionId, seq: stored.seq, eventType: topic, origin },
      });
    }
    return stored;
  };

  const ensureHandle = async (
    session: SessionRecord,
    proxyAuth?: { baseUrl: string; sessionToken: string },
  ): Promise<AdapterSessionHandle> => {
    const existing = activeHandles.get(session.id);
    if (existing && existing.harness === session.harness) return existing;
    if (existing) {
      await existing.close();
      activeHandles.delete(session.id);
    }
    const adapter = adapters[session.harness];
    if (!adapter) {
      throw new RakkoError('NOT_FOUND', `Harness adapter "${session.harness}" is not registered`);
    }
    const handle = await adapter.startSession({
      sessionId: session.id,
      workingDir: session.workingDir,
      modelRef: { providerId: 'rakko-proxy', modelId: session.modelGroup },
      permissionMode: session.permissionMode,
      ...(session.nativeSessionId ? { resumeNativeSessionId: session.nativeSessionId } : {}),
      ...(proxyAuth ? { proxyAuth } : {}),
    });
    activeHandles.set(session.id, handle);
    if (handle.nativeSessionId && handle.nativeSessionId !== session.nativeSessionId) {
      repository.updateSession(session.id, { nativeSessionId: handle.nativeSessionId });
    }
    return handle;
  };

  return {
    repository,

    listAvailableHarnesses() {
      return (Object.values(adapters).filter(Boolean) as AgentAdapter[]).map((a) => ({
        kind: a.kind,
        capabilities: a.capabilities,
      }));
    },

    async createSession(ctx, input) {
      const harness = input.harness ?? 'pi';
      if (!adapters[harness]) {
        throw new RakkoError('NOT_FOUND', `Harness "${harness}" is not available`, { traceId: ctx.traceId });
      }
      return repository.insertSession({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        title: input.title,
        harness,
        modelGroup: input.modelGroup ?? 'standard',
        nodeId: input.nodeId ?? 'local',
        workingDir: input.workingDir,
        permissionMode: input.permissionMode ?? 'workspace-write',
        status: 'idle',
      });
    },

    async getSession(ctx, input) {
      const s = repository.getSession(input.sessionId);
      if (!s) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      return s;
    },

    async listSessions(ctx, input) {
      return repository.listSessions(ctx.workspaceId, input?.limit ?? 50);
    },

    async sendTurn(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (session.status === 'closed') {
        throw new RakkoError('INVALID_STATE_TRANSITION', `Session "${input.sessionId}" is closed`, {
          traceId: ctx.traceId,
        });
      }

      const turnId = createPrefixedId(ID_PREFIXES.sessionEvent);
      await persistEvent(ctx, session.id, 'session.event.appended', { role: 'user', text: input.prompt, turnId }, 'user');

      repository.updateSession(session.id, { status: 'running' });
      const handle = await ensureHandle(session, input.proxyAuth);

      // Prepend pending cross-harness handover snapshot on the first turn after switch (RT-08)
      const handoverPreface = pendingHandoverPrompts.get(session.id);
      const effectivePrompt = handoverPreface ? `${handoverPreface}\n\n${input.prompt}` : input.prompt;
      if (handoverPreface) pendingHandoverPrompts.delete(session.id);

      let guard = loopGuards.get(session.id);
      if (!guard) {
        guard = new ToolLoopGuard(4);
        loopGuards.set(session.id, guard);
      }

      let finalText = '';
      const turnState: { outcome: 'ok' | 'aborted' | 'failed'; loopTripped: boolean } = {
        outcome: 'ok',
        loopTripped: false,
      };

      try {
        await handle.sendTurn(
          turnId,
          effectivePrompt,
          (ev) => {
            onLiveDelta?.(session.id, ev);
            if (ev.type === 'assistant.text.delta') finalText += ev.text;
            else if (ev.type === 'tool.call.completed') {
              const check = guard!.record(ev.toolName, ev.output ?? null, ev.ok, ev.errorCode);
              if (check.tripped) {
                turnState.loopTripped = true;
                void handle.interrupt();
              }
            } else if (ev.type === 'turn.completed') {
              finalText = ev.text || finalText;
              turnState.outcome = 'ok';
            } else if (ev.type === 'turn.interrupted') {
              turnState.outcome = 'aborted';
            } else if (ev.type === 'turn.failed') {
              turnState.outcome = 'failed';
            }
          },
          ...(input.dispatchEpoch !== undefined ? [{ dispatchEpoch: input.dispatchEpoch }] : []),
        );
      } catch (err) {
        turnState.outcome = 'failed';
        repository.updateSession(session.id, { status: 'error' });
        await persistEvent(
          ctx,
          session.id,
          'session.event.appended',
          { role: 'system', error: err instanceof Error ? err.message : String(err), turnId },
          'system',
        );
        throw err;
      }

      repository.updateSession(session.id, { status: turnState.outcome === 'failed' ? 'error' : 'idle' });
      const stored = await persistEvent(
        ctx,
        session.id,
        'session.event.appended',
        {
          role: 'assistant',
          harness: session.harness,
          text: turnState.loopTripped
            ? `${finalText}\n[Tool Loop Guard interrupted repeated failing tool calls]`
            : finalText,
          turnId,
          outcome: turnState.outcome,
        },
        'assistant',
      );

      if (eventBus) {
        await eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
          topic: 'session.turn.settled',
          aggregateId: session.id,
          aggregateVersion: stored.seq,
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          traceId: ctx.traceId,
          occurredAt: Date.now(),
          payload: {
            sessionId: session.id,
            turnId,
            ...(input.dispatchEpoch !== undefined ? { dispatchEpoch: input.dispatchEpoch } : {}),
            outcome: turnState.outcome,
            tailText: finalText.slice(-1024),
          },
        });
      }

      return { turnId, text: finalText, seq: stored.seq };
    },

    async steerTurn(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      const handle = activeHandles.get(session.id);
      if (!handle || session.status !== 'running') {
        return { accepted: false, steerFallbackReason: 'session_not_running' };
      }
      const adapter = adapters[session.harness];
      if (!adapter?.capabilities.supportsSteer || !handle.steer) {
        return { accepted: false, steerFallbackReason: 'harness_steer_unsupported' };
      }
      const res = await handle.steer(input.message);
      return { accepted: res.accepted };
    },

    async interruptTurn(ctx, input) {
      const handle = activeHandles.get(input.sessionId);
      if (!handle) return { interrupted: false };
      await handle.interrupt();
      repository.updateSession(input.sessionId, { status: 'idle' });
      await persistEvent(ctx, input.sessionId, 'turn.interrupted', { reason: 'user_interrupt' }, 'system');
      return { interrupted: true };
    },

    async closeSession(_ctx, input) {
      const handle = activeHandles.get(input.sessionId);
      if (handle) {
        await handle.close();
        activeHandles.delete(input.sessionId);
      }
      repository.updateSession(input.sessionId, { status: 'closed' });
      return { closed: true };
    },

    async switchHarnessHandover(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (session.status === 'running') {
        throw new RakkoError('CONFLICT', 'Cannot switch harness while a turn is running; interrupt first', {
          traceId: ctx.traceId,
        });
      }
      if (!adapters[input.toHarness]) {
        throw new RakkoError('NOT_FOUND', `Target harness "${input.toHarness}" is not registered`, {
          traceId: ctx.traceId,
        });
      }

      const events = repository.listEventsAfter(session.id, 0);
      const snapshot = await buildHandoverSnapshot({
        fromHarness: session.harness,
        toHarness: input.toHarness,
        atSeq: session.lastSeq,
        goal: session.title,
        workingDir: session.workingDir,
        ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
        events,
        ...(summarizeHandoverLayer2 ? { summarizeLayer2: summarizeHandoverLayer2 } : {}),
      });

      const handover = repository.insertHandover({
        sessionId: session.id,
        fromHarness: session.harness,
        toHarness: input.toHarness,
        atSeq: session.lastSeq,
        snapshotJson: JSON.stringify(snapshot),
        layer2Degraded: snapshot.layer2Degraded,
      });

      const oldHandle = activeHandles.get(session.id);
      if (oldHandle) {
        await oldHandle.close();
        activeHandles.delete(session.id);
      }

      repository.updateSession(session.id, { harness: input.toHarness, nativeSessionId: '' });
      pendingHandoverPrompts.set(session.id, snapshot.renderedContextPrompt);
      await persistEvent(
        ctx,
        session.id,
        'session.handover.completed',
        {
          fromHarness: session.harness,
          toHarness: input.toHarness,
          atSeq: session.lastSeq,
          layer2Degraded: snapshot.layer2Degraded,
        },
        'system',
      );

      const updated = repository.getSession(session.id)!;
      return { session: updated, handover, renderedContextPrompt: snapshot.renderedContextPrompt };
    },

    async appendEvent(ctx, input) {
      return persistEvent(ctx, input.sessionId, input.topic, input.data);
    },

    async listEvents(_ctx, input) {
      return repository.listEventsAfter(input.sessionId, input.afterSeq ?? 0);
    },

    async evaluateAndRecordToolCall(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      const verdict = evaluateToolPermission({
        permissionMode: session.permissionMode,
        workingDir: session.workingDir,
        toolName: input.toolName,
        input: input.toolInput,
      });
      if (verdict.decision === 'allow') {
        return { allow: true };
      }
      if (verdict.decision === 'deny') {
        return { allow: false, reason: verdict.reason };
      }
      const approval = repository.insertApproval({
        sessionId: session.id,
        toolName: input.toolName,
        inputJson: JSON.stringify(input.toolInput ?? {}),
        riskLevel: verdict.riskLevel,
        reason: verdict.reason,
      });
      await persistEvent(ctx, session.id, 'approval.requested', approval, 'system');
      if (eventBus) {
        await eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
          topic: 'session.approval.requested',
          aggregateId: session.id,
          aggregateVersion: Date.now(),
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          traceId: ctx.traceId,
          occurredAt: Date.now(),
          payload: {
            approvalId: approval.id,
            sessionId: session.id,
            toolName: approval.toolName,
            riskLevel: approval.riskLevel,
          },
        });
      }
      return { allow: false, approval, reason: verdict.reason };
    },

    async resolveApproval(ctx, input) {
      const rec = repository.resolveApproval(input.approvalId, input.decision, input.reason);
      if (!rec) {
        throw new RakkoError('NOT_FOUND', `Approval "${input.approvalId}" not found`, { traceId: ctx.traceId });
      }
      await persistEvent(ctx, rec.sessionId, 'approval.resolved', rec, 'system');
      return rec;
    },

    async listPendingApprovals(_ctx, input) {
      return repository.listPendingApprovals(input?.sessionId);
    },

    async askAsyncQuestion(ctx, input) {
      const q = repository.insertAsyncQuestion(input.sessionId, input.prompt, input.options ?? []);
      await persistEvent(ctx, input.sessionId, 'question.async.created', q, 'system');
      return q;
    },

    async answerAsyncQuestion(ctx, input) {
      const q = repository.answerAsyncQuestion(input.questionId, input.answer);
      if (!q) throw new RakkoError('NOT_FOUND', `Question "${input.questionId}" not found`, { traceId: ctx.traceId });
      await persistEvent(ctx, q.sessionId, 'question.async.answered', q, 'system');
      return q;
    },

    async reconcileOrphanSessions(aliveSessionIds) {
      const running = repository.listRunningSessions();
      const orphaned: string[] = [];
      for (const s of running) {
        if (aliveSessionIds.has(s.id)) continue;
        repository.updateSession(s.id, { status: 'error' });
        repository.appendEvent(s.id, 'session.event.appended', {
          role: 'system',
          reason: 'host_restart_orphan',
          text: '[Host Fallback Report: host_restart_orphan] Session process vanished before turn settled.',
        });
        orphaned.push(s.id);
      }
      return orphaned;
    },

    async close() {
      await Promise.all([...activeHandles.values()].map((h) => h.close()));
      activeHandles.clear();
      repository.close();
    },
  };
}

export function registerSessionRuntimeEndpoints(registry: ServiceRegistry, service: SessionRuntimeService): void {
  registry.register('session-runtime', 'listAvailableHarnesses', async () => service.listAvailableHarnesses());
  registry.register('session-runtime', 'createSession', (ctx, i) => service.createSession(ctx, i as CreateSessionInput));
  registry.register('session-runtime', 'getSession', (ctx, i) => service.getSession(ctx, i as { sessionId: string }));
  registry.register('session-runtime', 'listSessions', (ctx, i) =>
    service.listSessions(ctx, i as { limit?: number } | undefined),
  );
  registry.register('session-runtime', 'sendTurn', (ctx, i) =>
    service.sendTurn(ctx, i as { sessionId: string; prompt: string; dispatchEpoch?: number }),
  );
  registry.register('session-runtime', 'steerTurn', (ctx, i) =>
    service.steerTurn(ctx, i as { sessionId: string; message: string }),
  );
  registry.register('session-runtime', 'interruptTurn', (ctx, i) =>
    service.interruptTurn(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'closeSession', (ctx, i) =>
    service.closeSession(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'switchHarnessHandover', (ctx, i) =>
    service.switchHarnessHandover(ctx, i as { sessionId: string; toHarness: RuntimeKind; worktreeBranch?: string }),
  );
  registry.register('session-runtime', 'appendEvent', (ctx, i) =>
    service.appendEvent(ctx, i as { sessionId: string; topic: string; data: unknown }),
  );
  registry.register('session-runtime', 'listEvents', (ctx, i) =>
    service.listEvents(ctx, i as { sessionId: string; afterSeq?: number }),
  );
  registry.register('session-runtime', 'resolveApproval', (ctx, i) =>
    service.resolveApproval(ctx, i as { approvalId: string; decision: 'approved' | 'denied'; reason?: string }),
  );
  registry.register('session-runtime', 'listPendingApprovals', (ctx, i) =>
    service.listPendingApprovals(ctx, i as { sessionId?: string } | undefined),
  );
  registry.register('session-runtime', 'askAsyncQuestion', (ctx, i) =>
    service.askAsyncQuestion(ctx, i as { sessionId: string; prompt: string; options?: string[] }),
  );
  registry.register('session-runtime', 'answerAsyncQuestion', (ctx, i) =>
    service.answerAsyncQuestion(ctx, i as { questionId: string; answer: string }),
  );
}
