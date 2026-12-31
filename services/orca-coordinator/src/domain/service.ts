import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ID_PREFIXES,
  OrcaDeliveryModeSchema,
  OrcaDiffDispositionSchema,
  OrcaReportStatusHintSchema,
  OrcaSavedTeamMemberSpecSchema,
  OrcaWorktreeModeSchema,
  PermissionModeSchema,
  RakkoError,
  RuntimeKindSchema,
  createPrefixedId,
  type OrcaCallerBinding,
  type OrcaDeliveryMode,
  type OrcaDiffDisposition,
  type OrcaReportStatusHint,
  type OrcaSavedTeamMemberSpec,
  type OrcaSavedTeamRecord,
  type OrcaTeamRecord,
  type OrcaWorkerDiffStat,
  type OrcaWorkerQueueSnapshot,
  type OrcaWorkerRecord,
  type OrcaWorktreeMode,
  type PermissionMode,
  type RequestContext,
  type RuntimeKind,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import {
  CapturedTextBuffer,
  acceptWorkerDispatch,
  archiveWorker as archiveWorkerState,
  cancelQueuedMessage as cancelQueueItemState,
  dequeueNextPending,
  holdQueuedMessage as holdQueueItemState,
  mergeQueuedMessages as mergeQueueItemsState,
  moveQueuedMessage as moveQueueItemState,
  recordWorkerReport,
  releaseQueuedMessage as releaseQueueItemState,
  settleWorkerTurn,
  updateQueuedMessage as updateQueueItemState,
  type OrcaQueueState,
  type TurnOutcome,
  type WorkerMachineState,
} from '@rakko/state-machines';
import { OrcaCoordinatorRepository } from '../db/repository.js';
import {
  buildOrcaLeadSystemPrompt,
  buildOrcaWorkerSystemPrompt,
  formatHostFallbackReportEnvelope,
  formatHumanInterventionNotice,
  formatLeadToWorkerEnvelope,
  formatWorkerToLeadEnvelope,
} from '../prompts.js';

/** Cross-service runtime hooks injected by assembly shell (solo-daemon or HttpRpcTransport). Zero direct service imports! */
export interface OrcaRuntimeDeps {
  createWorkerSession(
    ctx: RequestContext,
    input: {
      title: string;
      harness: RuntimeKind;
      modelGroup: string;
      permissionMode: PermissionMode;
      nodeId: string;
      workingDir: string;
      worktreeId?: string;
      projectId?: string;
    },
  ): Promise<{ id: string }>;
  deleteWorkerSession?(ctx: RequestContext, sessionId: string): Promise<void>;
  updateWorkerSession?(
    ctx: RequestContext,
    input: {
      sessionId: string;
      title?: string;
      modelGroup?: string;
      permissionMode?: PermissionMode;
    },
  ): Promise<void>;
  sendSessionTurn(
    ctx: RequestContext,
    input: {
      sessionId: string;
      prompt: string;
      dispatchEpoch?: number;
    },
  ): Promise<void>;
  steerSessionTurn?(
    ctx: RequestContext,
    input: { sessionId: string; message: string },
  ): Promise<{ accepted: boolean; steerFallbackReason?: string }>;
  interruptSessionTurn?(ctx: RequestContext, sessionId: string): Promise<void>;
  idleReleaseSession?(ctx: RequestContext, sessionId: string): Promise<void>;
  isSessionRunning?(sessionId: string): boolean;
  createWorktree?(
    ctx: RequestContext,
    input: { repoRoot: string; branch: string; workerLabel: string },
  ): Promise<{ id: string; path: string; branch: string }>;
  getWorktreeDiff?(ctx: RequestContext, worktreePath: string): Promise<OrcaWorkerDiffStat>;
  mergeWorktree?(ctx: RequestContext, input: { worktreeId: string; targetBranch?: string }): Promise<{ merged: boolean; conflicts?: string[] }>;
  removeWorktree?(ctx: RequestContext, input: { worktreeId: string; deleteBranch?: boolean }): Promise<void>;
  checkNodeOwnership?(ctx: RequestContext, nodeId: string): Promise<{ allowed: boolean; reason?: string }>;
}

export interface OrcaCoordinatorServiceOptions {
  repository: OrcaCoordinatorRepository;
  runtime: OrcaRuntimeDeps;
  eventBus?: EventBus;
  /** Report batching debounce window in ms (default 1500ms per Spec 01 §5.2). */
  batchWindowMs?: number;
  /** Optional realtime callback for WebSocket `orca_team` stream subscribers. */
  onTeamStreamEvent?: (teamId: string, topic: string, data: unknown) => void;
}

export interface CreateWorkerSpecInput {
  role: string;
  label?: string | undefined;
  harness?: RuntimeKind | undefined;
  modelGroup?: string | undefined;
  permissionMode?: PermissionMode | undefined;
  worktreeMode?: OrcaWorktreeMode | undefined;
  executionNodeId?: string | undefined;
  initialTask?: string | undefined;
  batchId?: string | undefined;
}

export interface OrcaCoordinatorService {
  readonly repository: OrcaCoordinatorRepository;

  // Host Authority token bindings (CT-01)
  issueBindingToken(binding: OrcaCallerBinding): string;
  validateBindingToken(token: string): OrcaCallerBinding;
  getBindingForSession(sessionId: string): OrcaCallerBinding | null;
  getPromptAppendixForSession(sessionId: string): string | null;

  // Team lifecycle
  startTeam(
    ctx: RequestContext,
    input: {
      leadSessionId: string;
      title: string;
      workingDir: string;
      projectId?: string | undefined;
      savedTeamId?: string | undefined;
      defaultPermissionMode?: PermissionMode | undefined;
    },
  ): Promise<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[]; leadBindingToken: string }>;
  getTeam(ctx: RequestContext, input: { teamId: string }): Promise<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[] }>;
  getTeamByLeadSession(
    ctx: RequestContext,
    input: { leadSessionId: string },
  ): Promise<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[] } | null>;
  listTeams(ctx: RequestContext, input?: { includeEnded?: boolean | undefined }): Promise<OrcaTeamRecord[]>;
  endTeam(
    ctx: RequestContext,
    input: { teamId: string; archiveWorkers?: boolean | undefined; diffDisposition?: OrcaDiffDisposition | undefined },
  ): Promise<{
    team: OrcaTeamRecord;
    archivedWorkerIds: string[];
    blockedWorkers: Array<{ workerId: string; label: string; reason: string }>;
  }>;

  // Worker lifecycle
  createWorkers(
    ctx: RequestContext,
    input: { teamId: string; workers: CreateWorkerSpecInput[] },
  ): Promise<{
    created: Array<{
      worker: OrcaWorkerRecord;
      dispatched: boolean;
      dispatchEpoch?: number;
    }>;
    failed: Array<{ role: string; label: string; error: string }>;
  }>;
  listWorkers(
    ctx: RequestContext,
    input: { teamId: string; includeArchived?: boolean | undefined },
  ): Promise<OrcaWorkerRecord[]>;
  switchFocus(ctx: RequestContext, input: { teamId: string; workerRef: string }): Promise<OrcaTeamRecord>;
  updateWorker(
    ctx: RequestContext,
    input: { teamId: string; workerRef: string; role?: string | undefined; label?: string | undefined },
  ): Promise<OrcaWorkerRecord>;
  setWorkerRuntime(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef: string;
      harness?: RuntimeKind | undefined;
      modelGroup?: string | undefined;
      permissionMode?: PermissionMode | undefined;
      executionNodeId?: string | undefined;
    },
  ): Promise<OrcaWorkerRecord>;
  idleWorker(
    ctx: RequestContext,
    input: { teamId: string; workerRef: string; reason?: string | undefined },
  ): Promise<{ workerId: string; stoppedEpoch: number; runtimeReleased: boolean }>;
  archiveWorker(
    ctx: RequestContext,
    input: { teamId: string; workerRef: string; diffDisposition?: OrcaDiffDisposition | undefined },
  ): Promise<{ workerId: string; status: 'archived'; worktreeAction: string }>;

  // Dispatch, Interrupt, Batch Barrier & Reports
  sendToWorker(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef: string;
      message: string;
      delivery?: OrcaDeliveryMode | undefined;
      batchId?: string | undefined;
    },
  ): Promise<{
    workerId: string;
    targetSessionId: string;
    dispatched: boolean;
    queued: boolean;
    dispatchEpoch: number;
    queuedMessageId?: string;
    wakeKind: 'immediate' | 'queued' | 'steered';
    effectiveAt?: 'immediate' | 'after_tool_calls';
    steerFallbackReason?: string;
  }>;
  interruptWorker(
    ctx: RequestContext,
    input: { teamId: string; workerRef: string; message: string; batchId?: string | undefined },
  ): Promise<{
    workerId: string;
    interrupted: boolean;
    dispatched: boolean;
    queuedMessageId?: string;
    dispatchEpoch: number;
  }>;
  waitForBatch(
    ctx: RequestContext,
    input: { teamId: string; batchId: string; timeoutSec?: number | undefined },
  ): Promise<{ batchId: string; registered: true; expectedWorkerIds: string[] }>;
  readReport(
    ctx: RequestContext,
    input: { teamId?: string | undefined; reportId: string; offset?: number | undefined; limit?: number | undefined },
  ): Promise<{
    reportId: string;
    workerId: string;
    dispatchEpoch: number;
    content: string;
    hasMore: boolean;
    nextOffset: number;
  }>;
  sendToLead(
    ctx: RequestContext,
    input: {
      binding: OrcaCallerBinding;
      workerIdParam?: string | undefined;
      message: string;
      statusHint?: OrcaReportStatusHint | undefined;
      delivery?: OrcaDeliveryMode | undefined;
      silent?: boolean | undefined;
      artifacts?: string[] | undefined;
    },
  ): Promise<{
    leadSessionId: string;
    dispatchEpoch: number;
    reportId: string;
    reportFulfilled: true;
    queued: boolean;
    queuedMessageId: string;
  }>;

  // Bidirectional queue operations (CT-05 + Cindy hold/release)
  queueGet(
    ctx: RequestContext,
    input: { teamId: string; workerRef?: string | undefined },
  ): Promise<OrcaWorkerQueueSnapshot>;
  queueUpdate(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageId: string;
      message: string;
      expectedVersion?: number | undefined;
    },
  ): Promise<{ queuedMessageId: string; updated: true; version: number }>;
  queueMerge(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageIds: string[];
      message: string;
      expectedVersion: number;
    },
  ): Promise<{ mergedMessageId: string; replacedIds: string[]; version: number }>;
  queueCancel(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageId: string;
      expectedVersion?: number | undefined;
    },
  ): Promise<{ queuedMessageId: string; cancelled: true; version: number }>;
  queueMove(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageId: string;
      position: number;
      expectedVersion?: number | undefined;
    },
  ): Promise<{ queuedMessageId: string; newPosition: number; version: number }>;
  queueHold(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageId: string;
      expectedVersion?: number | undefined;
    },
  ): Promise<{ queuedMessageId: string; status: 'paused'; version: number }>;
  queueRelease(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef?: string | undefined;
      queuedMessageId: string;
      expectedVersion?: number | undefined;
    },
  ): Promise<{ queuedMessageId: string; status: 'pending'; version: number }>;
  queueSteer(
    ctx: RequestContext,
    input: { teamId: string; workerRef?: string | undefined; queuedMessageId: string },
  ): Promise<{ queuedMessageId: string; steered: boolean; content?: string; steerFallbackReason?: string }>;
  setWorkerQueuePaused(
    ctx: RequestContext,
    input: { teamId: string; workerRef: string; paused: boolean },
  ): Promise<OrcaWorkerRecord>;

  // Human Intervention Sync (CT-09)
  recordHumanIntervention(
    ctx: RequestContext,
    input: {
      teamId: string;
      workerRef: string;
      message: string;
      sendToWorker?: boolean | undefined;
      delivery?: OrcaDeliveryMode | undefined;
    },
  ): Promise<{ recorded: true; workerId: string; intervenedAtMs: number }>;

  // Cindy Saved Teams CRUD
  listSavedTeams(ctx: RequestContext): Promise<OrcaSavedTeamRecord[]>;
  saveTeam(
    ctx: RequestContext,
    input: {
      savedTeamId?: string | undefined;
      name: string;
      defaultPermissionMode?: PermissionMode | undefined;
      members: OrcaSavedTeamMemberSpec[];
      expectedRevision?: number | undefined;
    },
  ): Promise<OrcaSavedTeamRecord>;
  deleteSavedTeam(ctx: RequestContext, input: { savedTeamId: string }): Promise<{ deleted: boolean }>;

  // Runtime lifecycle hooks driven by EventBus / session-runtime
  onWorkerLiveDelta(sessionId: string, textDelta: string): void;
  onSessionTurnSettled(
    ctx: RequestContext,
    input: {
      sessionId: string;
      dispatchEpoch?: number | undefined;
      outcome: 'ok' | 'aborted' | 'failed';
      tailText?: string | undefined;
    },
  ): Promise<{ handled: boolean; ignored?: boolean; fallbackSent?: boolean }>;
  close(): Promise<void>;
}

function workerToMachineState(worker: OrcaWorkerRecord): WorkerMachineState {
  return {
    status: worker.status,
    activeDispatchEpoch: worker.activeDispatchEpoch,
    reportFulfilled: worker.reportFulfilled,
    ...(worker.lastError ? { lastError: worker.lastError } : {}),
  };
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'worker'
  );
}

export function createOrcaCoordinatorService(opts: OrcaCoordinatorServiceOptions): OrcaCoordinatorService {
  const { repository, runtime, eventBus, onTeamStreamEvent } = opts;
  const batchWindowMs = opts.batchWindowMs ?? 1500;

  // Host Authority token registry & per-worker 64KB fallback text capture buffers
  const tokenToBinding = new Map<string, OrcaCallerBinding>();
  const sessionToBinding = new Map<string, OrcaCallerBinding>();
  const captureBuffers = new Map<string, CapturedTextBuffer>();
  const leadBatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeBarriers = new Map<
    string,
    {
      teamId: string;
      batchId: string;
      expectedWorkerIds: Set<string>;
      timer?: ReturnType<typeof setTimeout>;
      ctx: RequestContext;
    }
  >();
  const leadRunningSessions = new Set<string>();
  const workerStopRequested = new Set<string>();

  const emitTeamUpdate = (team: OrcaTeamRecord, workers?: OrcaWorkerRecord[]) => {
    const list = workers ?? repository.listWorkers(team.id, false);
    onTeamStreamEvent?.(team.id, 'orca.team.updated', { team, workers: list });
    if (eventBus) {
      void eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: 'orca.team.updated',
        aggregateId: team.id,
        aggregateVersion: 1,
        orgId: 'org_solo',
        workspaceId: team.workspaceId,
        traceId: createPrefixedId(ID_PREFIXES.sessionEvent),
        occurredAt: Date.now(),
        payload: { teamId: team.id, status: team.status === 'active' ? 'active' : 'ended' },
      });
    }
  };

  const emitWorkerUpdate = (worker: OrcaWorkerRecord) => {
    onTeamStreamEvent?.(worker.teamId, 'orca.worker.updated', { worker });
  };

  const emitQueueUpdate = (teamId: string, workerId: string, targetSessionId: string) => {
    const messages = repository.listQueueMessages(targetSessionId, 'lead_to_worker', false);
    onTeamStreamEvent?.(teamId, 'orca.queue.updated', {
      workerId,
      targetSessionId,
      version: repository.getQueueVersion(targetSessionId, 'lead_to_worker'),
      messages,
    });
  };

  const issueBindingToken = (binding: OrcaCallerBinding): string => {
    const token = `orca_bnd_${crypto.randomBytes(24).toString('hex')}`;
    tokenToBinding.set(token, binding);
    sessionToBinding.set(binding.sessionId, binding);
    return token;
  };

  const getTeamOrThrow = (ctx: RequestContext, teamId: string): OrcaTeamRecord => {
    const team = repository.getTeamById(teamId);
    if (!team || team.workspaceId !== ctx.workspaceId) {
      throw new RakkoError('NOT_FOUND', `Orca team "${teamId}" not found`, { traceId: ctx.traceId });
    }
    return team;
  };

  /** Host Authority: strictly resolves workerRef inside the caller's own teamId; rejects cross-team access with FORBIDDEN (CT-01). */
  const resolveWorkerRef = (ctx: RequestContext, teamId: string, ref: string): OrcaWorkerRecord => {
    const team = getTeamOrThrow(ctx, teamId);
    const trimmed = ref.trim();
    const workers = repository.listWorkers(team.id, true);
    const matched = workers.find(
      (w) => w.id === trimmed || w.sessionId === trimmed || w.label.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matched) return matched;

    // Explicit cross-team access detection -> FORBIDDEN instead of ambiguous NOT_FOUND
    const foreignById = repository.getWorkerById(trimmed) ?? repository.getWorkerBySessionId(trimmed);
    if (foreignById && foreignById.teamId !== team.id) {
      throw new RakkoError('FORBIDDEN', `Worker "${ref}" belongs to another Orca team`, { traceId: ctx.traceId });
    }
    throw new RakkoError('NOT_FOUND', `Worker "${ref}" not found in team "${team.id}"`, { traceId: ctx.traceId });
  };

  const loadQueueState = (targetSessionId: string, direction: 'lead_to_worker' | 'worker_to_lead'): OrcaQueueState => {
    const version = repository.getQueueVersion(targetSessionId, direction);
    const rows = repository.listQueueMessages(targetSessionId, direction, true);
    return {
      version,
      items: rows.map((r) => ({
        id: r.id,
        direction: r.direction,
        content: r.content,
        status: r.status,
        priority: r.priority,
        silent: r.silent,
      })),
    };
  };

  const dispatchPromptToWorker = async (
    ctx: RequestContext,
    team: OrcaTeamRecord,
    worker: OrcaWorkerRecord,
    message: string,
    opts?: { batchId?: string; queueNote?: string | null },
  ): Promise<{ worker: OrcaWorkerRecord; dispatchEpoch: number }> => {
    const nextMachine = acceptWorkerDispatch(workerToMachineState(worker));
    const updated = repository.updateWorker(worker.id, {
      status: nextMachine.status,
      activeDispatchEpoch: nextMachine.activeDispatchEpoch,
      reportFulfilled: nextMachine.reportFulfilled,
      lastError: null,
    })!;

    repository.upsertDispatch({
      teamId: team.id,
      workerId: updated.id,
      epoch: updated.activeDispatchEpoch,
      ...(opts?.batchId ? { batchId: opts.batchId } : {}),
      status: 'running',
      reportFulfilled: false,
    });

    const buf = captureBuffers.get(updated.sessionId) ?? new CapturedTextBuffer();
    buf.clear();
    captureBuffers.set(updated.sessionId, buf);
    workerStopRequested.delete(updated.sessionId);

    emitWorkerUpdate(updated);
    const prompt = formatLeadToWorkerEnvelope({
      dispatchEpoch: updated.activeDispatchEpoch,
      message,
      queueNote: opts?.queueNote ?? null,
    });

    // Fire asynchronously so dispatch returns immediately without blocking Lead (Spec 01 §4.2)
    void runtime
      .sendSessionTurn(ctx, {
        sessionId: updated.sessionId,
        prompt,
        dispatchEpoch: updated.activeDispatchEpoch,
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        void service.onSessionTurnSettled(ctx, {
          sessionId: updated.sessionId,
          dispatchEpoch: updated.activeDispatchEpoch,
          outcome: 'failed',
          tailText: `Dispatch execution error: ${msg}`,
        });
      });

    return { worker: updated, dispatchEpoch: updated.activeDispatchEpoch };
  };

  const drainWorkerQueueIfReady = async (ctx: RequestContext, workerId: string): Promise<void> => {
    const worker = repository.getWorkerById(workerId);
    if (!worker || worker.status !== 'idle' || worker.queuePaused) return;
    const team = repository.getTeamById(worker.teamId);
    if (!team || team.status !== 'active') return;

    const qState = loadQueueState(worker.sessionId, 'lead_to_worker');
    const popped = dequeueNextPending(qState);
    if (!popped.dispatched) return;

    const origRecord = repository.getQueueMessageById(popped.dispatched.id);
    repository.persistQueueMutation(worker.sessionId, 'lead_to_worker', popped.state.version, popped.state.items);
    emitQueueUpdate(team.id, worker.id, worker.sessionId);

    await dispatchPromptToWorker(ctx, team, worker, popped.dispatched.content, {
      ...(origRecord?.batchId ? { batchId: origRecord.batchId } : {}),
      queueNote: popped.remainingQueueNote,
    });
  };

  const isLeadBusy = (leadSessionId: string): boolean => {
    return leadRunningSessions.has(leadSessionId) || Boolean(runtime.isSessionRunning?.(leadSessionId));
  };

  const flushLeadReportsNow = async (ctx: RequestContext, teamId: string, batchHeader?: string): Promise<boolean> => {
    const existingTimer = leadBatchTimers.get(teamId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      leadBatchTimers.delete(teamId);
    }
    const team = repository.getTeamById(teamId);
    if (!team || team.status !== 'active') return false;
    if (isLeadBusy(team.leadSessionId)) return false;

    const qState = loadQueueState(team.leadSessionId, 'worker_to_lead');
    const pendingItems = qState.items.filter((i) => i.status === 'pending');
    if (pendingItems.length === 0) return false;

    // Pop ALL currently pending reports into a single batched wakeup turn (CT-06)
    const pendingIds = new Set(pendingItems.map((i) => i.id));
    const nextItems = qState.items.map((i) => (pendingIds.has(i.id) ? { ...i, status: 'dispatched' as const } : i));
    const remainingPaused = nextItems.filter((i) => i.status === 'paused');
    repository.persistQueueMutation(team.leadSessionId, 'worker_to_lead', qState.version + 1, nextItems);

    // Prepend any unconsumed [Human Intervention Notice] records (CT-09)
    const interventions = repository.consumePendingHumanInterventions(team.id);
    const workersById = new Map(repository.listWorkers(team.id, true).map((w) => [w.id, w]));

    const blocks: string[] = [];
    if (batchHeader) blocks.push(batchHeader);
    for (const hi of interventions) {
      const w = workersById.get(hi.workerId);
      blocks.push(
        formatHumanInterventionNotice({
          workerLabel: w?.label ?? hi.workerId,
          workerId: hi.workerId,
          actorUserId: hi.actorUserId,
          atMs: hi.createdAtMs,
          message: hi.message,
        }),
      );
    }
    for (const item of pendingItems) {
      blocks.push(item.content);
    }
    if (remainingPaused.length > 0) {
      blocks.push(
        `(Queue note: ${remainingPaused.length} held report(s) remain in Lead queue: ${remainingPaused
          .map((r) => `${r.id}: "${r.content.slice(0, 60)}"`)
          .join('; ')})`,
      );
    }

    const batchedPrompt = blocks.join('\n\n---\n\n');
    leadRunningSessions.add(team.leadSessionId);
    void runtime
      .sendSessionTurn(ctx, {
        sessionId: team.leadSessionId,
        prompt: batchedPrompt,
      })
      .catch(() => {
        leadRunningSessions.delete(team.leadSessionId);
      });
    return true;
  };

  const checkBarriersAndMaybeScheduleLeadWakeup = (
    ctx: RequestContext,
    teamId: string,
    opts?: { urgentSteer?: boolean },
  ): void => {
    const barrier = activeBarriers.get(teamId);
    if (barrier) {
      const dispatches = repository.listDispatchesByBatch(teamId, barrier.batchId);
      const allSettled =
        dispatches.length > 0 &&
        dispatches.every(
          (d) =>
            d.reportFulfilled ||
            d.status === 'reported' ||
            d.status === 'completed' ||
            d.status === 'failed' ||
            d.status === 'stopped',
        );

      if (allSettled || opts?.urgentSteer) {
        if (barrier.timer) clearTimeout(barrier.timer);
        activeBarriers.delete(teamId);
        const header = allSettled
          ? `[Orca Batch Complete | batch_id=${barrier.batchId} | workers=${dispatches.length}]`
          : `[Orca Batch Early Wakeup (Urgent Blocker) | batch_id=${barrier.batchId}]`;
        void flushLeadReportsNow(ctx, teamId, header);
      }
      return;
    }

    // Standard 1500ms debounce batch window (CT-06)
    const team = repository.getTeamById(teamId);
    if (!team || team.status !== 'active') return;
    if (isLeadBusy(team.leadSessionId)) return;

    if (opts?.urgentSteer) {
      void flushLeadReportsNow(ctx, teamId);
      return;
    }

    if (leadBatchTimers.has(teamId)) return;
    const timer = setTimeout(() => {
      leadBatchTimers.delete(teamId);
      void flushLeadReportsNow(ctx, teamId);
    }, batchWindowMs);
    timer.unref?.();
    leadBatchTimers.set(teamId, timer);
  };

  const service: OrcaCoordinatorService = {
    repository,

    issueBindingToken,

    validateBindingToken(token) {
      const binding = tokenToBinding.get(token);
      if (!binding) {
        throw new RakkoError('UNAUTHORIZED', 'Invalid or expired Orca binding token');
      }
      return binding;
    },

    getBindingForSession(sessionId) {
      const cached = sessionToBinding.get(sessionId);
      if (cached) return cached;
      // Lazy rebuild from SQLite after daemon restart
      const worker = repository.getWorkerBySessionId(sessionId);
      if (worker && worker.status !== 'archived') {
        const team = repository.getTeamById(worker.teamId);
        if (team && team.status === 'active') {
          const rebuilt: OrcaCallerBinding = {
            orgId: 'org_solo',
            workspaceId: worker.workspaceId,
            actorUserId: 'usr_solo',
            teamId: team.id,
            sessionId,
            orcaRole: 'worker',
            workerId: worker.id,
            executionNodeId: worker.executionNodeId,
          };
          sessionToBinding.set(sessionId, rebuilt);
          return rebuilt;
        }
      }
      const leadTeam = repository.getActiveTeamByLeadSession(sessionId);
      if (leadTeam) {
        const rebuilt: OrcaCallerBinding = {
          orgId: 'org_solo',
          workspaceId: leadTeam.workspaceId,
          actorUserId: 'usr_solo',
          teamId: leadTeam.id,
          sessionId,
          orcaRole: 'lead',
          executionNodeId: 'local',
        };
        sessionToBinding.set(sessionId, rebuilt);
        return rebuilt;
      }
      return null;
    },

    getPromptAppendixForSession(sessionId) {
      const binding = service.getBindingForSession(sessionId);
      if (!binding) return null;
      const team = repository.getTeamById(binding.teamId);
      if (!team || team.status !== 'active') return null;
      if (binding.orcaRole === 'worker' && binding.workerId) {
        const worker = repository.getWorkerById(binding.workerId);
        if (!worker) return null;
        return buildOrcaWorkerSystemPrompt(team, worker);
      }
      const workers = repository.listWorkers(team.id, false);
      return buildOrcaLeadSystemPrompt(team, workers);
    },

    async startTeam(ctx, input) {
      // Prevent nested team creation by an Orca Worker (Spec 01 §1)
      const callerBinding = service.getBindingForSession(input.leadSessionId);
      if (callerBinding?.orcaRole === 'worker' || ctx.orcaRole === 'worker') {
        throw new RakkoError('FORBIDDEN', 'Orca Worker sessions cannot spawn nested Orca teams', {
          traceId: ctx.traceId,
        });
      }

      const existing = repository.getActiveTeamByLeadSession(input.leadSessionId);
      if (existing) {
        const workers = repository.listWorkers(existing.id, false);
        const leadBindingToken = issueBindingToken({
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          actorUserId: ctx.actorUserId,
          teamId: existing.id,
          sessionId: input.leadSessionId,
          orcaRole: 'lead',
          executionNodeId: 'local',
        });
        return { team: existing, workers, leadBindingToken };
      }

      let savedMembers: OrcaSavedTeamMemberSpec[] = [];
      let defaultPerm: PermissionMode = input.defaultPermissionMode ?? 'workspace-write';
      if (input.savedTeamId) {
        const saved = repository.getSavedTeamById(input.savedTeamId);
        if (!saved || saved.workspaceId !== ctx.workspaceId) {
          throw new RakkoError('NOT_FOUND', `Saved team "${input.savedTeamId}" not found`, { traceId: ctx.traceId });
        }
        savedMembers = saved.members;
        if (!input.defaultPermissionMode) defaultPerm = saved.defaultPermissionMode;
      }

      const team = repository.insertTeam({
        workspaceId: ctx.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        leadSessionId: input.leadSessionId,
        title: input.title.trim() || 'Orca 协同小队',
        defaultPermissionMode: defaultPerm,
        workingDir: input.workingDir,
      });

      const leadBindingToken = issueBindingToken({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        teamId: team.id,
        sessionId: input.leadSessionId,
        orcaRole: 'lead',
        executionNodeId: 'local',
      });

      let workers: OrcaWorkerRecord[] = [];
      if (savedMembers.length > 0) {
        const res = await service.createWorkers(ctx, { teamId: team.id, workers: savedMembers });
        workers = res.created.map((c) => c.worker);
      }

      const freshTeam = repository.getTeamById(team.id)!;
      emitTeamUpdate(freshTeam, workers);
      return { team: freshTeam, workers, leadBindingToken };
    },

    async getTeam(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const workers = repository.listWorkers(team.id, false);
      return { team, workers };
    },

    async getTeamByLeadSession(ctx, input) {
      const team = repository.getActiveTeamByLeadSession(input.leadSessionId);
      if (!team || team.workspaceId !== ctx.workspaceId) return null;
      return { team, workers: repository.listWorkers(team.id, false) };
    },

    async listTeams(ctx, input) {
      return repository.listTeams(ctx.workspaceId, Boolean(input?.includeEnded));
    },

    async createWorkers(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      if (team.status !== 'active') {
        throw new RakkoError('CONFLICT', `Orca team "${team.id}" is already ended`, { traceId: ctx.traceId });
      }
      if (input.workers.length === 0 || input.workers.length > 32) {
        throw new RakkoError('INVALID_PARAMS', 'workers count must be between 1 and 32', { traceId: ctx.traceId });
      }

      const existingLabels = new Set(repository.listWorkers(team.id, true).map((w) => w.label.toLowerCase()));
      const created: Array<{ worker: OrcaWorkerRecord; dispatched: boolean; dispatchEpoch?: number }> = [];
      const failed: Array<{ role: string; label: string; error: string }> = [];

      for (const spec of input.workers) {
        const role = spec.role.trim() || 'developer';
        let label = (spec.label?.trim() || sanitizeSlug(role)).slice(0, 48);
        if (existingLabels.has(label.toLowerCase())) {
          let n = 2;
          while (existingLabels.has(`${label}-${n}`.toLowerCase())) n += 1;
          label = `${label}-${n}`;
        }
        existingLabels.add(label.toLowerCase());

        const executionNodeId = spec.executionNodeId?.trim() || 'local';
        const worktreeMode: OrcaWorktreeMode =
          spec.worktreeMode ?? (/review|research|architect|audit/i.test(role) ? 'shared_root' : 'isolated_worktree');
        const harness: RuntimeKind = spec.harness ?? 'pi';
        const modelGroup = spec.modelGroup?.trim() || 'standard';
        const permissionMode: PermissionMode =
          spec.permissionMode ?? (worktreeMode === 'shared_root' ? 'read-only' : team.defaultPermissionMode);

        // CT-01: Private node ownership check
        if (runtime.checkNodeOwnership) {
          const check = await runtime.checkNodeOwnership(ctx, executionNodeId);
          if (!check.allowed) {
            failed.push({ role, label, error: check.reason ?? `Forbidden execution node "${executionNodeId}"` });
            continue;
          }
        }

        // SVC-06: Cross-service Saga (Worktree -> Session -> Worker DB) with reverse idempotent compensation
        const sagaSteps: Array<{ step: string; status: string; ref?: string }> = [];
        const saga = repository.recordSaga({
          teamId: team.id,
          operation: `create_worker:${label}`,
          status: 'running',
          steps: sagaSteps,
        });

        let createdWorktree: { id: string; path: string; branch: string } | null = null;
        let createdSessionId: string | null = null;

        try {
          let workerWorkingDir = team.workingDir;
          if (worktreeMode === 'isolated_worktree' && runtime.createWorktree) {
            const teamShort = team.id.slice(-6).toLowerCase();
            const id4 = crypto.randomBytes(2).toString('hex');
            const branch = `rakko/${teamShort}/${sanitizeSlug(label)}-${id4}`;
            createdWorktree = await runtime.createWorktree(ctx, {
              repoRoot: team.workingDir,
              branch,
              workerLabel: label,
            });
            workerWorkingDir = createdWorktree.path;
            sagaSteps.push({ step: 'create_worktree', status: 'done', ref: createdWorktree.id });
          }

          const workerSession = await runtime.createWorkerSession(ctx, {
            title: `[${label}] ${role}`,
            harness,
            modelGroup,
            permissionMode,
            nodeId: executionNodeId,
            workingDir: workerWorkingDir,
            ...(createdWorktree ? { worktreeId: createdWorktree.id } : {}),
            ...(team.projectId ? { projectId: team.projectId } : {}),
          });
          createdSessionId = workerSession.id;
          sagaSteps.push({ step: 'create_session', status: 'done', ref: createdSessionId });

          const worker = repository.insertWorker({
            teamId: team.id,
            workspaceId: team.workspaceId,
            sessionId: createdSessionId,
            role,
            label,
            harness,
            modelGroup,
            permissionMode,
            executionNodeId,
            worktreeMode,
            ...(createdWorktree ? { worktreeId: createdWorktree.id, worktreeBranch: createdWorktree.branch } : {}),
            workingDir: workerWorkingDir,
            status: 'idle',
          });
          sagaSteps.push({ step: 'insert_worker', status: 'done', ref: worker.id });
          repository.recordSaga({ id: saga.id, teamId: team.id, operation: saga.operation, status: 'completed', steps: sagaSteps });

          // Register Host Authority worker binding token
          issueBindingToken({
            orgId: ctx.orgId,
            workspaceId: ctx.workspaceId,
            actorUserId: ctx.actorUserId,
            teamId: team.id,
            sessionId: worker.sessionId,
            orcaRole: 'worker',
            workerId: worker.id,
            executionNodeId: worker.executionNodeId,
          });

          // Focus first created worker if team has none focused yet
          if (!team.focusedWorkerId) {
            repository.updateTeam(team.id, { focusedWorkerId: worker.id });
            team.focusedWorkerId = worker.id;
          }

          let dispatched = false;
          let dispatchEpoch: number | undefined;
          let finalWorker = worker;
          if (spec.initialTask?.trim()) {
            const disp = await dispatchPromptToWorker(ctx, team, worker, spec.initialTask.trim(), {
              ...(spec.batchId ? { batchId: spec.batchId } : {}),
            });
            dispatched = true;
            dispatchEpoch = disp.dispatchEpoch;
            finalWorker = disp.worker;
          }
          created.push({
            worker: finalWorker,
            dispatched,
            ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Reverse idempotent compensation (SVC-06)
          if (createdSessionId && runtime.deleteWorkerSession) {
            await runtime.deleteWorkerSession(ctx, createdSessionId).catch((cleanupErr) => {
              console.warn('[orca-coordinator] Failed to compensate worker session:', cleanupErr);
            });
            sagaSteps.push({ step: 'compensate_delete_session', status: 'done', ref: createdSessionId });
          }
          if (createdWorktree && runtime.removeWorktree) {
            await runtime.removeWorktree(ctx, { worktreeId: createdWorktree.id, deleteBranch: true }).catch((cleanupErr) => {
              console.warn('[orca-coordinator] Failed to compensate worker worktree:', cleanupErr);
            });
            sagaSteps.push({ step: 'compensate_remove_worktree', status: 'done', ref: createdWorktree.id });
          }
          repository.recordSaga({
            id: saga.id,
            teamId: team.id,
            operation: saga.operation,
            status: 'compensated',
            steps: sagaSteps,
            errorMessage: errMsg,
          });
          failed.push({ role, label, error: errMsg });
        }
      }

      emitTeamUpdate(repository.getTeamById(team.id)!);
      return { created, failed };
    },

    async listWorkers(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const workers = repository.listWorkers(team.id, Boolean(input.includeArchived));
      if (runtime.getWorktreeDiff) {
        await Promise.all(
          workers.map(async (w) => {
            if (w.worktreeId && w.status !== 'archived') {
              try {
                w.diffStat = await runtime.getWorktreeDiff!(ctx, w.workingDir);
              } catch {
                // Ignore transient diff errors
              }
            }
          }),
        );
      }
      return workers;
    },

    async switchFocus(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      const updated = repository.updateTeam(input.teamId, { focusedWorkerId: worker.id })!;
      emitTeamUpdate(updated);
      return updated;
    },

    async updateWorker(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      const updated = repository.updateWorker(worker.id, {
        ...(input.role !== undefined ? { role: input.role.trim() } : {}),
        ...(input.label !== undefined ? { label: input.label.trim() } : {}),
      })!;
      if (runtime.updateWorkerSession) {
        await runtime.updateWorkerSession(ctx, {
          sessionId: updated.sessionId,
          title: `[${updated.label}] ${updated.role}`,
        });
      }
      emitWorkerUpdate(updated);
      return updated;
    },

    async setWorkerRuntime(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      if (input.executionNodeId && runtime.checkNodeOwnership) {
        const check = await runtime.checkNodeOwnership(ctx, input.executionNodeId);
        if (!check.allowed) {
          throw new RakkoError('FORBIDDEN', check.reason ?? `Forbidden node "${input.executionNodeId}"`, {
            traceId: ctx.traceId,
          });
        }
      }
      if (worker.status === 'running') {
        throw new RakkoError('CONFLICT', 'Cannot change worker runtime while a turn is running; idle or wait first', {
          traceId: ctx.traceId,
        });
      }
      const updated = repository.updateWorker(worker.id, {
        ...(input.harness ? { harness: input.harness } : {}),
        ...(input.modelGroup ? { modelGroup: input.modelGroup } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.executionNodeId ? { executionNodeId: input.executionNodeId } : {}),
      })!;
      if (runtime.updateWorkerSession) {
        await runtime.updateWorkerSession(ctx, {
          sessionId: updated.sessionId,
          ...(input.modelGroup ? { modelGroup: input.modelGroup } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        });
      }
      emitWorkerUpdate(updated);
      return updated;
    },

    async idleWorker(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      const stoppedEpoch = worker.activeDispatchEpoch;
      if (worker.status === 'running') {
        workerStopRequested.add(worker.sessionId);
        await runtime.interruptSessionTurn?.(ctx, worker.sessionId);
        // Settle immediately as stopped_by_user if runtime doesn't trigger async settle
        const settled = settleWorkerTurn(workerToMachineState(worker), stoppedEpoch, 'stopped_by_user');
        repository.updateWorker(worker.id, {
          status: settled.state.status,
          reportFulfilled: settled.state.reportFulfilled,
        });
        repository.upsertDispatch({
          teamId: worker.teamId,
          workerId: worker.id,
          epoch: stoppedEpoch,
          status: 'stopped',
          reportFulfilled: settled.state.reportFulfilled,
        });
      }
      let runtimeReleased = false;
      if (runtime.idleReleaseSession) {
        await runtime.idleReleaseSession(ctx, worker.sessionId).catch(() => {});
        runtimeReleased = true;
      }
      emitWorkerUpdate(repository.getWorkerById(worker.id)!);
      return { workerId: worker.id, stoppedEpoch, runtimeReleased };
    },

    async archiveWorker(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      if (worker.status === 'archived') {
        return { workerId: worker.id, status: 'archived', worktreeAction: 'already_archived' };
      }
      if (worker.status === 'running') {
        throw new RakkoError('CONFLICT', `Worker "${worker.label}" is currently running; idle it before archiving`, {
          traceId: ctx.traceId,
        });
      }

      // CT-08: Uncommitted/unmerged worktree diff safety guard
      if (worker.worktreeId) {
        const diff = runtime.getWorktreeDiff ? await runtime.getWorktreeDiff(ctx, worker.workingDir) : { files: 0, dirty: false };
        if (diff.dirty && !input.diffDisposition) {
          throw new RakkoError(
            'CONFLICT',
            `Worker "${worker.label}" has ${diff.files} uncommitted change(s) in branch "${worker.worktreeBranch ?? ''}". Specify diffDisposition ("merge" | "keep_branch" | "discard").`,
            { traceId: ctx.traceId, details: { workerId: worker.id, label: worker.label, diff } },
          );
        }
      }

      // Release harness process BEFORE removing the worktree (Windows locks a child's cwd until it exits)
      await runtime.idleReleaseSession?.(ctx, worker.sessionId).catch(() => {});

      let worktreeAction = 'none';
      if (worker.worktreeId) {
        const disposition = input.diffDisposition ?? 'discard';
        if (disposition === 'merge') {
          if (runtime.mergeWorktree) {
            const m = await runtime.mergeWorktree(ctx, { worktreeId: worker.worktreeId });
            if (!m.merged) {
              throw new RakkoError('CONFLICT', `Merge conflicts in worker "${worker.label}"`, {
                traceId: ctx.traceId,
                details: { conflicts: m.conflicts ?? [] },
              });
            }
          }
          if (runtime.removeWorktree) {
            await runtime.removeWorktree(ctx, { worktreeId: worker.worktreeId, deleteBranch: true });
          }
          worktreeAction = 'merged_and_removed';
        } else if (disposition === 'keep_branch') {
          if (runtime.removeWorktree) {
            await runtime.removeWorktree(ctx, { worktreeId: worker.worktreeId, deleteBranch: false });
          }
          worktreeAction = 'branch_kept_worktree_removed';
        } else {
          if (runtime.removeWorktree) {
            await runtime.removeWorktree(ctx, { worktreeId: worker.worktreeId, deleteBranch: true });
          }
          worktreeAction = 'discarded';
        }
      }

      const nextState = archiveWorkerState(workerToMachineState(worker));
      const updated = repository.updateWorker(worker.id, {
        status: nextState.status,
        worktreeId: null,
      })!;
      captureBuffers.delete(worker.sessionId);
      emitWorkerUpdate(updated);
      return { workerId: updated.id, status: 'archived', worktreeAction };
    },

    async endTeam(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const workers = repository.listWorkers(team.id, false);
      const archivedWorkerIds: string[] = [];
      const blockedWorkers: Array<{ workerId: string; label: string; reason: string }> = [];

      if (input.archiveWorkers !== false) {
        for (const w of workers) {
          try {
            await service.archiveWorker(ctx, {
              teamId: team.id,
              workerRef: w.id,
              ...(input.diffDisposition ? { diffDisposition: input.diffDisposition } : {}),
            });
            archivedWorkerIds.push(w.id);
          } catch (err) {
            blockedWorkers.push({
              workerId: w.id,
              label: w.label,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      if (blockedWorkers.length > 0) {
        return { team, archivedWorkerIds, blockedWorkers };
      }

      const timer = leadBatchTimers.get(team.id);
      if (timer) {
        clearTimeout(timer);
        leadBatchTimers.delete(team.id);
      }
      const barrier = activeBarriers.get(team.id);
      if (barrier?.timer) clearTimeout(barrier.timer);
      activeBarriers.delete(team.id);

      const ended = repository.updateTeam(team.id, { status: 'ended' })!;
      emitTeamUpdate(ended, []);
      return { team: ended, archivedWorkerIds, blockedWorkers: [] };
    },

    async sendToWorker(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const worker = resolveWorkerRef(ctx, team.id, input.workerRef);
      if (worker.status === 'archived') {
        throw new RakkoError('CONFLICT', `Worker "${worker.label}" is archived`, { traceId: ctx.traceId });
      }

      const delivery: OrcaDeliveryMode = input.delivery ?? 'queue';

      // Prepend unconsumed human intervention notice if Lead is sending to a recently human-intervened worker
      let effectiveMessage = input.message;
      const hiList = repository.consumePendingHumanInterventions(team.id, worker.id);
      if (hiList.length > 0) {
        const note = hiList
          .map((h) => `[Note: user recently instructed this worker directly: ${JSON.stringify(h.message)}]`)
          .join('\n');
        effectiveMessage = `${note}\n\n${effectiveMessage}`;
      }

      // Case 1: Worker is idle/error/hibernated -> dispatch immediately (unless queue is paused)
      if (worker.status !== 'running' && !worker.queuePaused) {
        const disp = await dispatchPromptToWorker(ctx, team, worker, effectiveMessage, {
          ...(input.batchId ? { batchId: input.batchId } : {}),
        });
        return {
          workerId: worker.id,
          targetSessionId: worker.sessionId,
          dispatched: true,
          queued: false,
          dispatchEpoch: disp.dispatchEpoch,
          wakeKind: 'immediate',
          effectiveAt: 'immediate',
        };
      }

      // Case 2: Worker is running and delivery === 'steer' -> try native steer, fallback to queue with reason
      let steerFallbackReason: string | undefined;
      if (worker.status === 'running' && delivery === 'steer') {
        if (runtime.steerSessionTurn) {
          const res = await runtime.steerSessionTurn(ctx, { sessionId: worker.sessionId, message: effectiveMessage });
          if (res.accepted) {
            return {
              workerId: worker.id,
              targetSessionId: worker.sessionId,
              dispatched: true,
              queued: false,
              dispatchEpoch: worker.activeDispatchEpoch,
              wakeKind: 'steered',
              effectiveAt: 'after_tool_calls',
            };
          }
          steerFallbackReason = res.steerFallbackReason ?? 'harness_steer_unsupported';
        } else {
          steerFallbackReason = 'harness_steer_unsupported';
        }
      }

      // Case 3: Persistent enqueue (default when running or queue paused or steer fallback)
      const enq = repository.enqueueMessage({
        teamId: team.id,
        targetSessionId: worker.sessionId,
        senderSessionId: team.leadSessionId,
        workerId: worker.id,
        direction: 'lead_to_worker',
        content: effectiveMessage,
        delivery,
        ...(input.batchId ? { batchId: input.batchId } : {}),
      });
      emitQueueUpdate(team.id, worker.id, worker.sessionId);
      emitWorkerUpdate(repository.getWorkerById(worker.id)!);

      return {
        workerId: worker.id,
        targetSessionId: worker.sessionId,
        dispatched: false,
        queued: true,
        dispatchEpoch: worker.activeDispatchEpoch,
        queuedMessageId: enq.message.id,
        wakeKind: 'queued',
        ...(steerFallbackReason ? { steerFallbackReason } : {}),
      };
    },

    async interruptWorker(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const worker = resolveWorkerRef(ctx, team.id, input.workerRef);
      if (worker.status === 'archived') {
        throw new RakkoError('CONFLICT', `Worker "${worker.label}" is archived`, { traceId: ctx.traceId });
      }

      // Idle worker -> dispatch right away
      if (worker.status !== 'running') {
        const disp = await dispatchPromptToWorker(ctx, team, worker, input.message, {
          ...(input.batchId ? { batchId: input.batchId } : {}),
        });
        return {
          workerId: worker.id,
          interrupted: false,
          dispatched: true,
          dispatchEpoch: disp.dispatchEpoch,
        };
      }

      // Cindy interrupt_worker semantics: atomically reserve instruction at queue front (position 0), then gracefully interrupt current turn
      const enq = repository.enqueueMessage({
        teamId: team.id,
        targetSessionId: worker.sessionId,
        senderSessionId: team.leadSessionId,
        workerId: worker.id,
        direction: 'lead_to_worker',
        content: input.message,
        delivery: 'queue',
        priority: 100,
        insertAtFront: true,
        ...(input.batchId ? { batchId: input.batchId } : {}),
      });
      emitQueueUpdate(team.id, worker.id, worker.sessionId);

      workerStopRequested.add(worker.sessionId);
      await runtime.interruptSessionTurn?.(ctx, worker.sessionId);
      return {
        workerId: worker.id,
        interrupted: true,
        dispatched: false,
        queuedMessageId: enq.message.id,
        dispatchEpoch: worker.activeDispatchEpoch,
      };
    },

    async waitForBatch(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const dispatches = repository.listDispatchesByBatch(team.id, input.batchId);
      const expectedWorkerIds = [...new Set(dispatches.map((d) => d.workerId))];

      const prev = activeBarriers.get(team.id);
      if (prev?.timer) clearTimeout(prev.timer);

      const timeoutMs = Math.min(Math.max((input.timeoutSec ?? 180) * 1000, 100), 600_000);
      const timer = setTimeout(() => {
        const current = activeBarriers.get(team.id);
        if (!current || current.batchId !== input.batchId) return;
        activeBarriers.delete(team.id);
        const latestDispatches = repository.listDispatchesByBatch(team.id, input.batchId);
        const pendingIds = latestDispatches
          .filter((d) => !d.reportFulfilled && d.status === 'running')
          .map((d) => d.workerId);
        const header = `[Orca Batch Timeout | batch_id=${input.batchId} | still_running=${pendingIds.join(',') || 'none'}]`;
        void flushLeadReportsNow(ctx, team.id, header);
      }, timeoutMs);
      timer.unref?.();

      activeBarriers.set(team.id, {
        teamId: team.id,
        batchId: input.batchId,
        expectedWorkerIds: new Set(expectedWorkerIds),
        timer,
        ctx,
      });

      // If all dispatches already settled before wait_for_batch was called, flush immediately!
      checkBarriersAndMaybeScheduleLeadWakeup(ctx, team.id);
      return { batchId: input.batchId, registered: true, expectedWorkerIds };
    },

    async readReport(ctx, input) {
      const report = repository.getReportById(input.reportId);
      if (!report) {
        throw new RakkoError('NOT_FOUND', `Orca report "${input.reportId}" not found`, { traceId: ctx.traceId });
      }
      if (input.teamId && report.teamId !== input.teamId) {
        throw new RakkoError('FORBIDDEN', `Report "${input.reportId}" belongs to another Orca team`, {
          traceId: ctx.traceId,
        });
      }
      const offset = Math.max(0, input.offset ?? 0);
      const limit = Math.min(Math.max(input.limit ?? 8000, 100), 32000);
      const slice = report.content.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      return {
        reportId: report.id,
        workerId: report.workerId,
        dispatchEpoch: report.dispatchEpoch,
        content: slice,
        hasMore: nextOffset < report.content.length,
        nextOffset,
      };
    },

    async sendToLead(ctx, input) {
      const { binding } = input;
      if (binding.orcaRole !== 'worker' || !binding.workerId) {
        throw new RakkoError('FORBIDDEN', 'Only Orca Worker sessions can call send_to_lead', { traceId: ctx.traceId });
      }
      // CT-01: Reject spoofed worker_id
      if (input.workerIdParam && input.workerIdParam !== binding.workerId) {
        throw new RakkoError('FORBIDDEN', `Cannot spoof worker_id "${input.workerIdParam}"`, { traceId: ctx.traceId });
      }

      const team = getTeamOrThrow(ctx, binding.teamId);
      const worker = repository.getWorkerById(binding.workerId);
      if (!worker || worker.teamId !== team.id) {
        throw new RakkoError('NOT_FOUND', `Worker "${binding.workerId}" not found`, { traceId: ctx.traceId });
      }

      const epoch = worker.activeDispatchEpoch;
      if (worker.status === 'running') {
        const nextMachine = recordWorkerReport(workerToMachineState(worker), epoch);
        repository.updateWorker(worker.id, { reportFulfilled: nextMachine.reportFulfilled });
      } else {
        repository.updateWorker(worker.id, { reportFulfilled: true });
      }
      repository.upsertDispatch({
        teamId: team.id,
        workerId: worker.id,
        epoch,
        status: 'reported',
        reportFulfilled: true,
      });

      const report = repository.insertReport({
        teamId: team.id,
        workerId: worker.id,
        workerLabel: worker.label,
        workerRole: worker.role,
        dispatchEpoch: epoch,
        statusHint: input.statusHint ?? 'info',
        content: input.message,
        ...(input.artifacts ? { artifacts: input.artifacts } : {}),
        ...(input.silent !== undefined ? { silent: input.silent } : {}),
      });

      const diffStat =
        worker.worktreeId && runtime.getWorktreeDiff
          ? await runtime.getWorktreeDiff(ctx, worker.workingDir).catch(() => undefined)
          : undefined;
      const formatted = formatWorkerToLeadEnvelope({
        report,
        ...(worker.worktreeBranch ? { worktreeBranch: worker.worktreeBranch } : {}),
        ...(diffStat ? { diffStat } : {}),
      });

      const enq = repository.enqueueMessage({
        teamId: team.id,
        targetSessionId: team.leadSessionId,
        senderSessionId: worker.sessionId,
        workerId: worker.id,
        direction: 'worker_to_lead',
        content: formatted,
        delivery: input.delivery ?? 'queue',
        silent: Boolean(input.silent),
      });

      emitWorkerUpdate(repository.getWorkerById(worker.id)!);
      onTeamStreamEvent?.(team.id, 'orca.report.received', { report });

      checkBarriersAndMaybeScheduleLeadWakeup(ctx, team.id, {
        urgentSteer: input.delivery === 'steer' || input.statusHint === 'blocked',
      });

      return {
        leadSessionId: team.leadSessionId,
        dispatchEpoch: epoch,
        reportId: report.id,
        reportFulfilled: true,
        queued: true,
        queuedMessageId: enq.message.id,
      };
    },

    // --- Bidirectional Queue Operations (CT-05 + Cindy hold/release) ---

    async queueGet(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      if (input.workerRef) {
        const worker = resolveWorkerRef(ctx, team.id, input.workerRef);
        return {
          workerId: worker.id,
          targetSessionId: worker.sessionId,
          isWorking: worker.status === 'running',
          queuePaused: worker.queuePaused,
          version: repository.getQueueVersion(worker.sessionId, 'lead_to_worker'),
          messages: repository.listQueueMessages(worker.sessionId, 'lead_to_worker', false),
        };
      }
      return {
        workerId: 'lead',
        targetSessionId: team.leadSessionId,
        isWorking: isLeadBusy(team.leadSessionId),
        queuePaused: false,
        version: repository.getQueueVersion(team.leadSessionId, 'worker_to_lead'),
        messages: repository.listQueueMessages(team.leadSessionId, 'worker_to_lead', false),
      };
    },

    async queueUpdate(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const target = input.workerRef
        ? {
            sessionId: resolveWorkerRef(ctx, team.id, input.workerRef).sessionId,
            workerId: resolveWorkerRef(ctx, team.id, input.workerRef).id,
            dir: 'lead_to_worker' as const,
          }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = updateQueueItemState(cur, input.queuedMessageId, input.message, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      if (target.dir === 'lead_to_worker') emitQueueUpdate(team.id, target.workerId, target.sessionId);
      return { queuedMessageId: input.queuedMessageId, updated: true, version: next.version };
    },

    async queueMerge(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const target = input.workerRef
        ? {
            sessionId: resolveWorkerRef(ctx, team.id, input.workerRef).sessionId,
            workerId: resolveWorkerRef(ctx, team.id, input.workerRef).id,
            dir: 'lead_to_worker' as const,
          }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = mergeQueueItemsState(cur, input.queuedMessageIds, input.message, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      if (target.dir === 'lead_to_worker') emitQueueUpdate(team.id, target.workerId, target.sessionId);
      return {
        mergedMessageId: input.queuedMessageIds[0]!,
        replacedIds: input.queuedMessageIds.slice(1),
        version: next.version,
      };
    },

    async queueCancel(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const target = input.workerRef
        ? {
            sessionId: resolveWorkerRef(ctx, team.id, input.workerRef).sessionId,
            workerId: resolveWorkerRef(ctx, team.id, input.workerRef).id,
            dir: 'lead_to_worker' as const,
          }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = cancelQueueItemState(cur, input.queuedMessageId, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      if (target.dir === 'lead_to_worker') emitQueueUpdate(team.id, target.workerId, target.sessionId);
      return { queuedMessageId: input.queuedMessageId, cancelled: true, version: next.version };
    },

    async queueMove(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const target = input.workerRef
        ? {
            sessionId: resolveWorkerRef(ctx, team.id, input.workerRef).sessionId,
            workerId: resolveWorkerRef(ctx, team.id, input.workerRef).id,
            dir: 'lead_to_worker' as const,
          }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = moveQueueItemState(cur, input.queuedMessageId, input.position, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      const activeIds = next.items.filter((i) => i.status === 'pending' || i.status === 'paused').map((i) => i.id);
      if (target.dir === 'lead_to_worker') emitQueueUpdate(team.id, target.workerId, target.sessionId);
      return {
        queuedMessageId: input.queuedMessageId,
        newPosition: Math.max(0, activeIds.indexOf(input.queuedMessageId)),
        version: next.version,
      };
    },

    async queueHold(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const target = input.workerRef
        ? {
            sessionId: resolveWorkerRef(ctx, team.id, input.workerRef).sessionId,
            workerId: resolveWorkerRef(ctx, team.id, input.workerRef).id,
            dir: 'lead_to_worker' as const,
          }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = holdQueueItemState(cur, input.queuedMessageId, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      if (target.dir === 'lead_to_worker') emitQueueUpdate(team.id, target.workerId, target.sessionId);
      return { queuedMessageId: input.queuedMessageId, status: 'paused', version: next.version };
    },

    async queueRelease(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const worker = input.workerRef ? resolveWorkerRef(ctx, team.id, input.workerRef) : null;
      const target = worker
        ? { sessionId: worker.sessionId, workerId: worker.id, dir: 'lead_to_worker' as const }
        : { sessionId: team.leadSessionId, workerId: 'lead', dir: 'worker_to_lead' as const };
      const cur = loadQueueState(target.sessionId, target.dir);
      const next = releaseQueueItemState(cur, input.queuedMessageId, input.expectedVersion);
      repository.persistQueueMutation(target.sessionId, target.dir, next.version, next.items);
      if (worker) {
        emitQueueUpdate(team.id, worker.id, worker.sessionId);
        await drainWorkerQueueIfReady(ctx, worker.id);
      } else {
        checkBarriersAndMaybeScheduleLeadWakeup(ctx, team.id);
      }
      return { queuedMessageId: input.queuedMessageId, status: 'pending', version: next.version };
    },

    async queueSteer(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      // Omit workerRef -> pull Lead's own queued report immediately for in-turn inspection (Spec 01 §3.1)
      if (!input.workerRef) {
        const cur = loadQueueState(team.leadSessionId, 'worker_to_lead');
        const item = cur.items.find((i) => i.id === input.queuedMessageId);
        if (!item) throw new RakkoError('NOT_FOUND', `Queued Lead message "${input.queuedMessageId}" not found`);
        if (item.status === 'dispatched') {
          throw new RakkoError('ALREADY_DISPATCHED', `Queued message "${input.queuedMessageId}" already dispatched`);
        }
        const nextItems = cur.items.map((i) =>
          i.id === input.queuedMessageId ? { ...i, status: 'dispatched' as const } : i,
        );
        repository.persistQueueMutation(team.leadSessionId, 'worker_to_lead', cur.version + 1, nextItems);
        return { queuedMessageId: item.id, steered: true, content: item.content };
      }

      const worker = resolveWorkerRef(ctx, team.id, input.workerRef);
      const cur = loadQueueState(worker.sessionId, 'lead_to_worker');
      const item = cur.items.find((i) => i.id === input.queuedMessageId);
      if (!item) throw new RakkoError('NOT_FOUND', `Queued worker message "${input.queuedMessageId}" not found`);
      if (item.status === 'dispatched') {
        throw new RakkoError('ALREADY_DISPATCHED', `Queued message "${input.queuedMessageId}" already dispatched`);
      }

      if (worker.status === 'running' && runtime.steerSessionTurn) {
        const res = await runtime.steerSessionTurn(ctx, { sessionId: worker.sessionId, message: item.content });
        if (res.accepted) {
          const nextItems = cur.items.map((i) =>
            i.id === input.queuedMessageId ? { ...i, status: 'dispatched' as const } : i,
          );
          repository.persistQueueMutation(worker.sessionId, 'lead_to_worker', cur.version + 1, nextItems);
          emitQueueUpdate(team.id, worker.id, worker.sessionId);
          return { queuedMessageId: item.id, steered: true };
        }
        return {
          queuedMessageId: item.id,
          steered: false,
          steerFallbackReason: res.steerFallbackReason ?? 'harness_steer_unsupported',
        };
      }

      // Worker idle -> promote to front and dispatch
      const moved = moveQueueItemState(cur, input.queuedMessageId, 0);
      repository.persistQueueMutation(worker.sessionId, 'lead_to_worker', moved.version, moved.items);
      emitQueueUpdate(team.id, worker.id, worker.sessionId);
      await drainWorkerQueueIfReady(ctx, worker.id);
      return { queuedMessageId: item.id, steered: true };
    },

    async setWorkerQueuePaused(ctx, input) {
      const worker = resolveWorkerRef(ctx, input.teamId, input.workerRef);
      const updated = repository.updateWorker(worker.id, { queuePaused: input.paused })!;
      emitWorkerUpdate(updated);
      if (!input.paused) {
        await drainWorkerQueueIfReady(ctx, updated.id);
      }
      return repository.getWorkerById(updated.id)!;
    },

    // --- Human Intervention Sync (CT-09) ---

    async recordHumanIntervention(ctx, input) {
      const team = getTeamOrThrow(ctx, input.teamId);
      const worker = resolveWorkerRef(ctx, team.id, input.workerRef);
      const rec = repository.insertHumanIntervention({
        teamId: team.id,
        workerId: worker.id,
        actorUserId: ctx.actorUserId,
        message: input.message,
      });
      const updated = repository.updateWorker(worker.id, {
        humanIntervenedAtMs: rec.createdAtMs,
        humanInterventionSummary: input.message.slice(0, 160),
      })!;
      emitWorkerUpdate(updated);

      if (input.sendToWorker) {
        if (input.delivery === 'steer' && worker.status === 'running' && runtime.steerSessionTurn) {
          await runtime.steerSessionTurn(ctx, { sessionId: worker.sessionId, message: input.message });
        } else if (worker.status === 'running') {
          repository.enqueueMessage({
            teamId: team.id,
            targetSessionId: worker.sessionId,
            senderSessionId: ctx.actorUserId,
            workerId: worker.id,
            direction: 'lead_to_worker',
            content: `[Direct Instruction from User ${ctx.actorUserId}]\n${input.message}`,
            delivery: 'queue',
            insertAtFront: true,
          });
          emitQueueUpdate(team.id, worker.id, worker.sessionId);
        } else {
          await dispatchPromptToWorker(
            ctx,
            team,
            updated,
            `[Direct Instruction from User ${ctx.actorUserId}]\n${input.message}`,
          );
        }
      }

      return { recorded: true, workerId: worker.id, intervenedAtMs: rec.createdAtMs };
    },

    // --- Cindy Saved Teams CRUD ---

    async listSavedTeams(ctx) {
      return repository.listSavedTeams(ctx.workspaceId);
    },

    async saveTeam(ctx, input) {
      if (input.savedTeamId && input.expectedRevision !== undefined) {
        const cur = repository.getSavedTeamById(input.savedTeamId);
        if (cur && cur.revision !== input.expectedRevision) {
          throw new RakkoError(
            'CONFLICT',
            `Saved team revision mismatch: expected ${input.expectedRevision}, actual ${cur.revision}`,
            { traceId: ctx.traceId },
          );
        }
      }
      return repository.upsertSavedTeam({
        ...(input.savedTeamId ? { id: input.savedTeamId } : {}),
        workspaceId: ctx.workspaceId,
        name: input.name.trim(),
        defaultPermissionMode: input.defaultPermissionMode ?? 'workspace-write',
        members: input.members,
      });
    },

    async deleteSavedTeam(ctx, input) {
      return { deleted: repository.deleteSavedTeam(ctx.workspaceId, input.savedTeamId) };
    },

    // --- Lifecycle Hooks ---

    onWorkerLiveDelta(sessionId, textDelta) {
      const buf = captureBuffers.get(sessionId);
      if (buf) buf.append(textDelta);
    },

    async onSessionTurnSettled(ctx, input) {
      // 1. Check if this is an Orca Lead session settling
      const leadTeam = repository.getActiveTeamByLeadSession(input.sessionId);
      if (leadTeam) {
        leadRunningSessions.delete(input.sessionId);
        checkBarriersAndMaybeScheduleLeadWakeup(ctx, leadTeam.id);
        return { handled: true };
      }

      // 2. Check if this is an Orca Worker session settling
      const worker = repository.getWorkerBySessionId(input.sessionId);
      if (!worker || worker.status === 'archived') {
        return { handled: false };
      }

      const epoch = input.dispatchEpoch ?? worker.activeDispatchEpoch;
      const wasUserStopped = workerStopRequested.delete(worker.sessionId) || input.outcome === 'aborted';
      const outcome: TurnOutcome = wasUserStopped ? 'stopped_by_user' : input.outcome === 'failed' ? 'failed' : 'completed';

      // If already settled (e.g. via idleWorker), ignore duplicate settle safely
      if (worker.status !== 'running') {
        if (epoch !== worker.activeDispatchEpoch) {
          return { handled: true, ignored: true };
        }
        await drainWorkerQueueIfReady(ctx, worker.id);
        return { handled: true };
      }

      let settleRes;
      try {
        settleRes = settleWorkerTurn(
          workerToMachineState(worker),
          epoch,
          outcome,
          outcome === 'failed' ? input.tailText : undefined,
        );
      } catch (err) {
        if (err instanceof RakkoError && err.code === 'STALE_DISPATCH_EPOCH') {
          // CT-03: Silently discard late stale-epoch turn_end so new dispatch_epoch stays untouched!
          return { handled: true, ignored: true };
        }
        throw err;
      }

      const updatedWorker = repository.updateWorker(worker.id, {
        status: settleRes.state.status,
        reportFulfilled: settleRes.state.reportFulfilled,
        lastError: settleRes.state.lastError ?? null,
      })!;
      repository.upsertDispatch({
        teamId: worker.teamId,
        workerId: worker.id,
        epoch,
        status: outcome === 'failed' ? 'failed' : outcome === 'stopped_by_user' ? 'stopped' : 'completed',
        reportFulfilled: settleRes.state.reportFulfilled,
      });
      emitWorkerUpdate(updatedWorker);

      // CT-04: Automatic host fallback report when worker forgot send_to_lead (NEVER on stopped_by_user!)
      let fallbackSent = false;
      if (settleRes.needsFallbackReport) {
        const team = repository.getTeamById(worker.teamId);
        if (team && team.status === 'active') {
          const captured = captureBuffers.get(worker.sessionId)?.getText() || input.tailText || '';
          const fallbackBody = formatHostFallbackReportEnvelope({
            workerRole: worker.role,
            workerLabel: worker.label,
            workerId: worker.id,
            dispatchEpoch: epoch,
            capturedTail: captured,
          });
          const report = repository.insertReport({
            teamId: team.id,
            workerId: worker.id,
            workerLabel: worker.label,
            workerRole: worker.role,
            dispatchEpoch: epoch,
            statusHint: outcome === 'failed' ? 'blocked' : 'info',
            content: fallbackBody,
            silent: false,
          });
          repository.enqueueMessage({
            teamId: team.id,
            targetSessionId: team.leadSessionId,
            senderSessionId: worker.sessionId,
            workerId: worker.id,
            direction: 'worker_to_lead',
            content: fallbackBody,
            delivery: 'queue',
          });
          onTeamStreamEvent?.(team.id, 'orca.report.received', { report, fallback: true });
          fallbackSent = true;
          checkBarriersAndMaybeScheduleLeadWakeup(ctx, team.id);
        }
      } else {
        checkBarriersAndMaybeScheduleLeadWakeup(ctx, worker.teamId);
      }

      // Auto-drain next pending worker queue item (including interrupt_worker reserved front instruction)
      await drainWorkerQueueIfReady(ctx, worker.id);
      return { handled: true, fallbackSent };
    },

    async close() {
      for (const t of leadBatchTimers.values()) clearTimeout(t);
      leadBatchTimers.clear();
      for (const b of activeBarriers.values()) {
        if (b.timer) clearTimeout(b.timer);
      }
      activeBarriers.clear();
    },
  };

  return service;
}

// --- RPC Schemas & Registration ---

const CreateWorkerSpecInputSchema = z.object({
  role: z.string().min(1),
  label: z.string().optional(),
  harness: RuntimeKindSchema.optional(),
  modelGroup: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  worktreeMode: OrcaWorktreeModeSchema.optional(),
  executionNodeId: z.string().optional(),
  initialTask: z.string().optional(),
  batchId: z.string().optional(),
});

export function registerOrcaCoordinatorEndpoints(registry: ServiceRegistry, service: OrcaCoordinatorService): void {
  registry.register('orca-coordinator', 'startTeam', (ctx, raw) => {
    const input = z
      .object({
        leadSessionId: z.string().min(1),
        title: z.string().min(1),
        workingDir: z.string().min(1),
        projectId: z.string().optional(),
        savedTeamId: z.string().optional(),
        defaultPermissionMode: PermissionModeSchema.optional(),
      })
      .parse(raw);
    return service.startTeam(ctx, input);
  });

  registry.register('orca-coordinator', 'getTeam', (ctx, raw) => {
    const input = z.object({ teamId: z.string().min(1) }).parse(raw);
    return service.getTeam(ctx, input);
  });

  registry.register('orca-coordinator', 'getTeamByLeadSession', (ctx, raw) => {
    const input = z.object({ leadSessionId: z.string().min(1) }).parse(raw);
    return service.getTeamByLeadSession(ctx, input);
  });

  registry.register('orca-coordinator', 'listTeams', (ctx, raw) => {
    const input = z.object({ includeEnded: z.boolean().optional() }).optional().parse(raw);
    return service.listTeams(ctx, input);
  });

  registry.register('orca-coordinator', 'endTeam', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        archiveWorkers: z.boolean().optional(),
        diffDisposition: OrcaDiffDispositionSchema.optional(),
      })
      .parse(raw);
    return service.endTeam(ctx, input);
  });

  registry.register('orca-coordinator', 'createWorkers', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workers: z.array(CreateWorkerSpecInputSchema).min(1).max(32),
      })
      .parse(raw);
    return service.createWorkers(ctx, input);
  });

  registry.register('orca-coordinator', 'listWorkers', (ctx, raw) => {
    const input = z.object({ teamId: z.string().min(1), includeArchived: z.boolean().optional() }).parse(raw);
    return service.listWorkers(ctx, input);
  });

  registry.register('orca-coordinator', 'switchFocus', (ctx, raw) => {
    const input = z.object({ teamId: z.string().min(1), workerRef: z.string().min(1) }).parse(raw);
    return service.switchFocus(ctx, input);
  });

  registry.register('orca-coordinator', 'updateWorker', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        role: z.string().optional(),
        label: z.string().optional(),
      })
      .parse(raw);
    return service.updateWorker(ctx, input);
  });

  registry.register('orca-coordinator', 'setWorkerRuntime', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        harness: RuntimeKindSchema.optional(),
        modelGroup: z.string().optional(),
        permissionMode: PermissionModeSchema.optional(),
        executionNodeId: z.string().optional(),
      })
      .parse(raw);
    return service.setWorkerRuntime(ctx, input);
  });

  registry.register('orca-coordinator', 'idleWorker', (ctx, raw) => {
    const input = z
      .object({ teamId: z.string().min(1), workerRef: z.string().min(1), reason: z.string().optional() })
      .parse(raw);
    return service.idleWorker(ctx, input);
  });

  registry.register('orca-coordinator', 'archiveWorker', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        diffDisposition: OrcaDiffDispositionSchema.optional(),
      })
      .parse(raw);
    return service.archiveWorker(ctx, input);
  });

  registry.register('orca-coordinator', 'sendToWorker', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        message: z.string().min(1),
        delivery: OrcaDeliveryModeSchema.optional(),
        batchId: z.string().optional(),
      })
      .parse(raw);
    return service.sendToWorker(ctx, input);
  });

  registry.register('orca-coordinator', 'interruptWorker', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        message: z.string().min(1),
        batchId: z.string().optional(),
      })
      .parse(raw);
    return service.interruptWorker(ctx, input);
  });

  registry.register('orca-coordinator', 'waitForBatch', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        batchId: z.string().min(1),
        timeoutSec: z.number().positive().optional(),
      })
      .parse(raw);
    return service.waitForBatch(ctx, input);
  });

  registry.register('orca-coordinator', 'readReport', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().optional(),
        reportId: z.string().min(1),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
      })
      .parse(raw);
    return service.readReport(ctx, input);
  });

  registry.register('orca-coordinator', 'queueGet', (ctx, raw) => {
    const input = z.object({ teamId: z.string().min(1), workerRef: z.string().optional() }).parse(raw);
    return service.queueGet(ctx, input);
  });

  registry.register('orca-coordinator', 'queueUpdate', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
        message: z.string().min(1),
        expectedVersion: z.number().int().optional(),
      })
      .parse(raw);
    return service.queueUpdate(ctx, input);
  });

  registry.register('orca-coordinator', 'queueMerge', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageIds: z.array(z.string().min(1)).min(2),
        message: z.string().min(1),
        expectedVersion: z.number().int(),
      })
      .parse(raw);
    return service.queueMerge(ctx, input);
  });

  registry.register('orca-coordinator', 'queueCancel', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
        expectedVersion: z.number().int().optional(),
      })
      .parse(raw);
    return service.queueCancel(ctx, input);
  });

  registry.register('orca-coordinator', 'queueMove', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
        position: z.number().int().nonnegative(),
        expectedVersion: z.number().int().optional(),
      })
      .parse(raw);
    return service.queueMove(ctx, input);
  });

  registry.register('orca-coordinator', 'queueHold', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
        expectedVersion: z.number().int().optional(),
      })
      .parse(raw);
    return service.queueHold(ctx, input);
  });

  registry.register('orca-coordinator', 'queueRelease', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
        expectedVersion: z.number().int().optional(),
      })
      .parse(raw);
    return service.queueRelease(ctx, input);
  });

  registry.register('orca-coordinator', 'queueSteer', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().optional(),
        queuedMessageId: z.string().min(1),
      })
      .parse(raw);
    return service.queueSteer(ctx, input);
  });

  registry.register('orca-coordinator', 'setWorkerQueuePaused', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        paused: z.boolean(),
      })
      .parse(raw);
    return service.setWorkerQueuePaused(ctx, input);
  });

  registry.register('orca-coordinator', 'recordHumanIntervention', (ctx, raw) => {
    const input = z
      .object({
        teamId: z.string().min(1),
        workerRef: z.string().min(1),
        message: z.string().min(1),
        sendToWorker: z.boolean().optional(),
        delivery: OrcaDeliveryModeSchema.optional(),
      })
      .parse(raw);
    return service.recordHumanIntervention(ctx, input);
  });

  registry.register('orca-coordinator', 'listSavedTeams', (ctx) => service.listSavedTeams(ctx));

  registry.register('orca-coordinator', 'saveTeam', (ctx, raw) => {
    const input = z
      .object({
        savedTeamId: z.string().optional(),
        name: z.string().min(1),
        defaultPermissionMode: PermissionModeSchema.optional(),
        members: z.array(OrcaSavedTeamMemberSpecSchema),
        expectedRevision: z.number().int().positive().optional(),
      })
      .parse(raw);
    return service.saveTeam(ctx, input);
  });

  registry.register('orca-coordinator', 'deleteSavedTeam', (ctx, raw) => {
    const input = z.object({ savedTeamId: z.string().min(1) }).parse(raw);
    return service.deleteSavedTeam(ctx, input);
  });

  // Allow report submission with validated binding over internal RPC when running standalone
  registry.register('orca-coordinator', 'sendToLead', (ctx, raw) => {
    const input = z
      .object({
        bindingToken: z.string().min(1),
        workerId: z.string().optional(),
        message: z.string().min(1),
        statusHint: OrcaReportStatusHintSchema.optional(),
        delivery: OrcaDeliveryModeSchema.optional(),
        silent: z.boolean().optional(),
        artifacts: z.array(z.string()).optional(),
      })
      .parse(raw);
    const binding = service.validateBindingToken(input.bindingToken);
    return service.sendToLead(ctx, {
      binding,
      workerIdParam: input.workerId,
      message: input.message,
      statusHint: input.statusHint,
      delivery: input.delivery,
      silent: input.silent,
      artifacts: input.artifacts,
    });
  });
}
