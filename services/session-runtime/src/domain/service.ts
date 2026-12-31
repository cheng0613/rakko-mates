import fs from 'node:fs';
import path from 'node:path';
import {
  ID_PREFIXES,
  RakkoError,
  SidebarTagColorSchema,
  createPrefixedId,
  type PermissionMode,
  type QueuedTurnAttachment,
  type QueuedTurnRecord,
  type ReasoningEffort,
  type RequestContext,
  type RuntimeKind,
  type SessionCheckpointRecord,
  type SessionKind,
  type SessionSearchHit,
  type SessionWorkLedger,
  type SidebarTagColor,
  type TurnImageAttachment,
  type WorkflowCapabilityOverlay,
  type WorkspaceDriverKind,
  type WorktreeCreationPolicy,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import { probeBinaryDetails } from '../adapters/multi-harness.js';
import type {
  AdapterCapabilities,
  AdapterSessionHandle,
  AdapterSessionStats,
  AgentAdapter,
  CanonicalAgentEvent,
  DockerSandboxExecConfig,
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
import { ToolLoopGuard, evaluateToolPermission, isWorkspaceMutatingToolCall } from '../policy/guards.js';
import type { PiRuntimeVersionManager } from '../runtimes/runtime-manager.js';
import {
  buildAutoCompactInstructions,
  buildRewindContextPreface,
  buildWorkLedger,
  renderWorkLedgerAppendix,
} from '../work-ledger.js';

const MAX_PROJECT_RULES_BYTES = 16 * 1024;
/** Raster-only image data URL whitelist (blocks image/svg+xml script vectors). */
const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_ATTACHMENTS_PER_TURN = 10;
const MAX_IMAGE_ATTACHMENTS_PER_TURN = 6;
const MAX_SINGLE_IMAGE_DATAURL_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_DATA_BYTES = 10 * 1024 * 1024;
const MAX_PERSISTED_THUMBNAIL_BYTES = 350_000;

function validateTurnAttachments(
  attachments: ReadonlyArray<{ name: string; mimeType: string; dataUrl?: string; textExcerpt?: string }> | undefined,
  traceId?: string,
): void {
  if (!attachments || attachments.length === 0) return;
  if (attachments.length > MAX_ATTACHMENTS_PER_TURN) {
    throw new RakkoError(
      'INVALID_PARAMS',
      `Too many attachments (${attachments.length}); max ${MAX_ATTACHMENTS_PER_TURN} per turn.`,
      { ...(traceId ? { traceId } : {}) },
    );
  }
  let imageCount = 0;
  let totalBytes = 0;
  for (const att of attachments) {
    const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl.trim() : '';
    const textExcerpt = typeof att.textExcerpt === 'string' ? att.textExcerpt : '';
    totalBytes += Buffer.byteLength(dataUrl, 'utf8') + Buffer.byteLength(textExcerpt, 'utf8');
    if (dataUrl) {
      if (/^data:image\/svg\+xml/i.test(dataUrl) || /^image\/svg\+xml/i.test(att.mimeType)) {
        throw new RakkoError(
          'INVALID_PARAMS',
          `SVG image data URLs are blocked for security (${att.name}); use PNG/JPEG/WebP/GIF.`,
          { ...(traceId ? { traceId } : {}) },
        );
      }
      if (DATA_IMAGE_RE.test(dataUrl)) {
        imageCount += 1;
        if (imageCount > MAX_IMAGE_ATTACHMENTS_PER_TURN) {
          throw new RakkoError(
            'INVALID_PARAMS',
            `Too many image attachments; max ${MAX_IMAGE_ATTACHMENTS_PER_TURN} images per turn.`,
            { ...(traceId ? { traceId } : {}) },
          );
        }
        if (Buffer.byteLength(dataUrl, 'utf8') > MAX_SINGLE_IMAGE_DATAURL_BYTES) {
          throw new RakkoError(
            'INVALID_PARAMS',
            `Image attachment "${att.name}" exceeds ${MAX_SINGLE_IMAGE_DATAURL_BYTES} byte limit.`,
            { ...(traceId ? { traceId } : {}) },
          );
        }
      }
    }
    if (totalBytes > MAX_TOTAL_ATTACHMENT_DATA_BYTES) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Total attachment payload exceeds ${MAX_TOTAL_ATTACHMENT_DATA_BYTES} byte limit.`,
        { ...(traceId ? { traceId } : {}) },
      );
    }
  }
}

function loadProjectSystemAppendix(session: SessionRecord, workLedger?: SessionWorkLedger): string | undefined {
  const sections: string[] = [];
  if (session.workspaceDriver || session.worktreeId) {
    const mode = session.workspaceDriver === 'docker_sandbox'
      ? 'Docker 隔离沙箱'
      : session.worktreeId
        ? 'Git Worktree 隔离分支'
        : '本地目录';
    sections.push(`[Rakko Workspace Context]\nWorking Directory: ${session.workingDir}\nExecution Mode: ${mode}\nPermission Mode: ${session.permissionMode}`);
  }
  const absDir = path.resolve(session.workingDir);
  for (const filename of ['AGENTS.md', 'CLAUDE.md']) {
    const candidate = path.join(absDir, filename);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const raw = fs.readFileSync(candidate, 'utf8').trim();
        if (raw) {
          const clipped = raw.length > MAX_PROJECT_RULES_BYTES ? `${raw.slice(0, MAX_PROJECT_RULES_BYTES)}\n... [truncated]` : raw;
          sections.push(`[Project Instructions (${filename})]\n${clipped}`);
          break;
        }
      }
    } catch {
      // Ignore unreadable instruction files
    }
  }
  const ledgerBlock = renderWorkLedgerAppendix(workLedger);
  if (ledgerBlock) {
    sections.push(ledgerBlock);
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

export interface RuntimeSessionBindings {
  proxyAuth?: { baseUrl: string; sessionToken: string };
  policyEndpointUrl?: string;
  forgeEndpointUrl?: string;
  questionEndpointUrl?: string;
  kmEndpointUrl?: string;
  orcaEndpointUrl?: string;
  orcaRole?: 'lead' | 'worker';
  copilotEndpointUrl?: string;
  cuaEndpointUrl?: string;
  dockerSandbox?: DockerSandboxExecConfig;
}

export interface SessionAuditEvent {
  action: string;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown>;
}

export interface SessionCheckpointHooks {
  createSnapshot(workingDir: string): Promise<string | undefined>;
  restoreSnapshot(workingDir: string, gitRef: string): Promise<boolean>;
}

export interface MaterializeWorkspaceRequest {
  sessionId: string;
  projectId?: string;
  workingDir: string;
  driver: WorkspaceDriverKind;
  baseRef?: string;
  workerLabel?: string;
}

export interface MaterializedWorkspaceResult {
  workingDir: string;
  worktreeId?: string;
  branch?: string;
  containerId?: string;
  containerAgentDir?: string;
}

export interface SessionRuntimeServiceDeps {
  repository: SessionRuntimeRepository;
  adapters: Partial<Record<RuntimeKind, AgentAdapter>>;
  runtimeManager?: PiRuntimeVersionManager;
  managedPiInstalled?: boolean;
  managedPiVersion?: string;
  idleHandleTtlMs?: number;
  /** Ratio (0..1) of contextTokens/contextWindow that triggers auto-compaction. Default 0.8; 0 disables. */
  autoCompactThresholdRatio?: number;
  checkpointHooks?: SessionCheckpointHooks;
  materializeWorkspace?: (ctx: RequestContext, req: MaterializeWorkspaceRequest) => Promise<MaterializedWorkspaceResult>;
  resolveRuntimeBindings?: (ctx: RequestContext, session: SessionRecord) => Promise<RuntimeSessionBindings>;
  resolveContextAppendix?: (ctx: RequestContext, session: SessionRecord) => Promise<string | undefined>;
  onAuditLog?: (ctx: RequestContext, event: SessionAuditEvent) => Promise<void>;
  eventBus?: EventBus;
  onLiveDelta?: (sessionId: string, event: CanonicalAgentEvent) => void;
  onPersistedEvent?: (event: SessionEventRecord) => void;
  onQueueUpdated?: (sessionId: string, items: QueuedTurnRecord[]) => void;
  summarizeHandoverLayer2?: (
    events: ReadonlyArray<{ seq: number; topic: string; data: unknown }>,
  ) => Promise<HandoverLayer2Summary>;
}

export interface CreateSessionInput {
  title: string;
  harness?: RuntimeKind;
  modelGroup?: string;
  reasoningEffort?: ReasoningEffort;
  nodeId?: string;
  workspaceDriver?: WorkspaceDriverKind;
  sandboxContainerId?: string;
  sandboxAgentDir?: string;
  workingDir: string;
  worktreeId?: string;
  worktreePolicy?: WorktreeCreationPolicy;
  pendingWorktreeBaseRef?: string;
  projectId?: string;
  sessionKind?: SessionKind;
  teammateSlug?: string;
  capabilityOverlay?: WorkflowCapabilityOverlay;
  contextSnapshotId?: string;
  permissionMode?: PermissionMode;
}

export interface UpdateSessionInput {
  sessionId: string;
  title?: string;
  modelGroup?: string;
  reasoningEffort?: ReasoningEffort;
  workspaceDriver?: WorkspaceDriverKind;
  permissionMode?: PermissionMode;
  workingDir?: string;
  worktreeId?: string;
  projectId?: string | null;
  isPinned?: boolean;
  archivedAtMs?: number | null;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor | null;
}

export interface HarnessAvailability {
  kind: RuntimeKind;
  installed: boolean;
  source: 'managed' | 'path' | 'unavailable';
  version?: string;
  binaryPath?: string;
  capabilities: AdapterCapabilities;
}

export interface SessionLiveRunState {
  running: boolean;
  turnId?: string;
  startedAtMs?: number;
  streamingText: string;
  streamingThinking: string;
  activeTools: Array<{ toolCallId: string; toolName: string; startedAtMs: number }>;
}

export interface SessionRuntimeService {
  readonly repository: SessionRuntimeRepository;
  listAvailableHarnesses(): HarnessAvailability[];
  createSession(ctx: RequestContext, input: CreateSessionInput): Promise<SessionRecord>;
  getSession(ctx: RequestContext, input: { sessionId: string }): Promise<SessionRecord>;
  updateSession(ctx: RequestContext, input: UpdateSessionInput): Promise<SessionRecord>;
  deleteSession(ctx: RequestContext, input: { sessionId: string }): Promise<{ deleted: boolean }>;
  archiveInactiveSessions(
    ctx: RequestContext,
    input: { olderThanDays: number },
  ): Promise<{ archivedCount: number; archivedSessionIds: string[] }>;
  listSessions(ctx: RequestContext, input?: { limit?: number }): Promise<SessionRecord[]>;
  isSessionRunning(sessionId: string): boolean;
  getSessionRunState(ctx: RequestContext, input: { sessionId: string }): Promise<SessionLiveRunState>;
  getSessionStats(ctx: RequestContext, input: { sessionId: string }): Promise<AdapterSessionStats>;
  getWorkLedger(ctx: RequestContext, input: { sessionId: string }): Promise<SessionWorkLedger>;
  compactSession(
    ctx: RequestContext,
    input: { sessionId: string; customInstructions?: string },
  ): Promise<{ compacted: boolean; summary?: string; ledger?: SessionWorkLedger }>;
  sendTurn(
    ctx: RequestContext,
    input: {
      sessionId: string;
      prompt: string;
      attachments?: Array<{ name: string; mimeType: string; dataUrl?: string; textExcerpt?: string }>;
      dispatchEpoch?: number;
      proxyAuth?: { baseUrl: string; sessionToken: string };
    },
  ): Promise<{ turnId: string; text: string; seq: number }>;
  enqueueTurn(
    ctx: RequestContext,
    input: { sessionId: string; prompt: string; attachments?: QueuedTurnAttachment[] },
  ): Promise<{ item: QueuedTurnRecord; queue: QueuedTurnRecord[]; dispatchedImmediately: boolean }>;
  listQueuedTurns(ctx: RequestContext, input: { sessionId: string }): Promise<QueuedTurnRecord[]>;
  updateQueuedTurn(
    ctx: RequestContext,
    input: { queueItemId: string; prompt: string },
  ): Promise<QueuedTurnRecord>;
  cancelQueuedTurn(ctx: RequestContext, input: { queueItemId: string }): Promise<QueuedTurnRecord>;
  promoteQueuedTurnToSteer(
    ctx: RequestContext,
    input: { queueItemId: string },
  ): Promise<{ promoted: boolean; accepted: boolean; steerFallbackReason?: 'harness_steer_unsupported' | 'session_not_running' }>;
  steerTurn(
    ctx: RequestContext,
    input: { sessionId: string; message: string },
  ): Promise<{ accepted: boolean; steerFallbackReason?: 'harness_steer_unsupported' | 'session_not_running' }>;
  interruptTurn(ctx: RequestContext, input: { sessionId: string }): Promise<{ interrupted: boolean }>;
  idleReleaseSession(ctx: RequestContext, input: { sessionId: string }): Promise<{ released: boolean }>;
  closeSession(ctx: RequestContext, input: { sessionId: string }): Promise<{ closed: boolean }>;
  switchHarnessHandover(
    ctx: RequestContext,
    input: { sessionId: string; toHarness: RuntimeKind; toModelGroup?: string; worktreeBranch?: string },
  ): Promise<{ session: SessionRecord; handover: HandoverRecord; renderedContextPrompt: string }>;
  listCheckpoints(ctx: RequestContext, input: { sessionId: string }): Promise<SessionCheckpointRecord[]>;
  rewindToCheckpoint(
    ctx: RequestContext,
    input: { sessionId: string; checkpointId: string; restoreFiles?: boolean },
  ): Promise<{
    rewoundToSeq: number;
    deletedEvents: number;
    deletedCheckpoints: number;
    restoredFiles: boolean;
    promptPreview: string;
    session: SessionRecord;
  }>;
  appendEvent(
    ctx: RequestContext,
    input: { sessionId: string; topic: string; data: unknown },
  ): Promise<SessionEventRecord>;
  listEvents(ctx: RequestContext, input: { sessionId: string; afterSeq?: number }): Promise<SessionEventRecord[]>;
  searchEvents(
    ctx: RequestContext,
    input: { query: string; sessionId?: string; limit?: number },
  ): Promise<SessionSearchHit[]>;
  evaluateAndRecordToolCall(
    ctx: RequestContext,
    input: { sessionId: string; toolName: string; toolInput: unknown },
  ): Promise<{
    allow: boolean;
    approval?: ApprovalRecord;
    reason?: string;
    materializedWorktree?: {
      workingDir: string;
      previousWorkingDir: string;
      worktreeId?: string;
      branch?: string;
    };
  }>;
  ensureOnDemandWorktreeForApprovedTool(
    ctx: RequestContext,
    input: { sessionId: string; toolName: string; toolInput: unknown },
  ): Promise<
    { workingDir: string; previousWorkingDir: string; worktreeId?: string; branch?: string } | undefined
  >;
  waitForApprovalDecision(
    approvalId: string,
    timeoutMs?: number,
  ): Promise<{ allow: boolean; reason?: string }>;
  resolveApproval(
    ctx: RequestContext,
    input: { approvalId: string; decision: 'approved' | 'denied'; scope?: 'once' | 'session'; reason?: string },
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
  listPendingQuestions(ctx: RequestContext, input?: { sessionId?: string }): Promise<AsyncQuestionRecord[]>;
  listRuntimeVersions(): Promise<ReturnType<PiRuntimeVersionManager['listInstalledVersions']>>;
  setActiveRuntimeVersion(version: string): Promise<ReturnType<PiRuntimeVersionManager['setActiveManagedVersion']>>;
  rollbackRuntimeVersion(): Promise<ReturnType<PiRuntimeVersionManager['rollback']>>;
  /** Step 4 of the 6-step startup/crash reconciliation protocol (SEC-03). */
  reconcileOrphanSessions(aliveSessionIds: ReadonlySet<string>): Promise<string[]>;
  close(): Promise<void>;
}

export function createSessionRuntimeService(deps: SessionRuntimeServiceDeps): SessionRuntimeService {
  const {
    repository,
    adapters,
    runtimeManager,
    managedPiInstalled,
    managedPiVersion = '1.10.0',
    idleHandleTtlMs = 15 * 60 * 1000,
    autoCompactThresholdRatio = 0.8,
    checkpointHooks,
    resolveRuntimeBindings,
    resolveContextAppendix,
    onAuditLog,
    eventBus,
    onLiveDelta,
    onPersistedEvent,
    onQueueUpdated,
    summarizeHandoverLayer2,
    materializeWorkspace,
  } = deps;

  const activeHandles = new Map<
    string,
    {
      handle: AdapterSessionHandle;
      lastUsedAtMs: number;
      modelGroup: string;
      reasoningEffort?: ReasoningEffort;
      permissionMode: PermissionMode;
      workingDir: string;
    }
  >();
  const activeRuns = new Map<
    string,
    {
      turnId: string;
      startedAtMs: number;
      streamingText: string;
      streamingThinking: string;
      activeTools: Array<{ toolCallId: string; toolName: string; startedAtMs: number }>;
    }
  >();
  const pendingHandoverPrompts = new Map<string, string>();
  const pendingRewindPrompts = new Map<string, string>();
  const pendingHandleRecycleAfterTurn = new Set<string>();
  const materializingInFlight = new Map<
    string,
    Promise<{ workingDir: string; previousWorkingDir: string; worktreeId?: string; branch?: string } | undefined>
  >();
  const pendingQuestionAnswers = new Map<string, string[]>();
  const drainingSessions = new Set<string>();
  const loopGuards = new Map<string, ToolLoopGuard>();
  const sessionAllowedTools = new Map<string, Set<string>>();
  const approvalWaiters = new Map<
    string,
    { resolve: (verdict: { allow: boolean; reason?: string }) => void; timer: ReturnType<typeof setTimeout> }
  >();

  // Idle subprocess GC: prevents memory buildup & Windows folder handle locks on inactive sessions.
  const idleGcTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of activeHandles) {
      if (activeRuns.has(sid)) continue;
      if (now - entry.lastUsedAtMs > idleHandleTtlMs) {
        activeHandles.delete(sid);
        void entry.handle.close();
      }
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(idleHandleTtlMs / 3))));
  idleGcTimer.unref?.();

  const auditSafe = async (ctx: RequestContext, ev: SessionAuditEvent) => {
    if (!onAuditLog) return;
    try {
      await onAuditLog(ctx, ev);
    } catch {
      // Never block primary runtime flow on audit sink errors
    }
  };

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

  const releaseHandle = async (sessionId: string): Promise<boolean> => {
    const entry = activeHandles.get(sessionId);
    if (!entry) return false;
    activeHandles.delete(sessionId);
    await entry.handle.close();
    return true;
  };

  const ensureHandle = async (
    ctx: RequestContext,
    session: SessionRecord,
    proxyAuth?: { baseUrl: string; sessionToken: string },
  ): Promise<AdapterSessionHandle> => {
    const existing = activeHandles.get(session.id);
    if (
      existing &&
      existing.handle.harness === session.harness &&
      existing.modelGroup === session.modelGroup &&
      existing.reasoningEffort === session.reasoningEffort &&
      existing.permissionMode === session.permissionMode &&
      existing.workingDir === session.workingDir
    ) {
      existing.lastUsedAtMs = Date.now();
      return existing.handle;
    }
    if (existing) {
      await releaseHandle(session.id);
    }
    const adapter = adapters[session.harness];
    if (!adapter) {
      throw new RakkoError('NOT_FOUND', `Harness adapter "${session.harness}" is not registered`);
    }
    const bindings = resolveRuntimeBindings ? await resolveRuntimeBindings(ctx, session) : {};
    const effectiveProxy = proxyAuth ?? bindings.proxyAuth;
    const workLedger = repository.getWorkLedger(session.id);
    const baseAppendix = loadProjectSystemAppendix(session, workLedger);
    let extraAppendix = '';
    if (resolveContextAppendix) {
      try {
        extraAppendix = (await resolveContextAppendix(ctx, session))?.trim() ?? '';
      } catch {
        extraAppendix = '';
      }
    }
    const systemAppendix = [baseAppendix, extraAppendix].filter(Boolean).join('\n\n') || undefined;
    const handle = await adapter.startSession({
      sessionId: session.id,
      workingDir: session.workingDir,
      modelRef: { providerId: 'rakko-proxy', modelId: session.modelGroup },
      ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
      permissionMode: session.permissionMode,
      ...(systemAppendix ? { systemAppendix } : {}),
      ...(session.nativeSessionId ? { resumeNativeSessionId: session.nativeSessionId } : {}),
      ...(effectiveProxy ? { proxyAuth: effectiveProxy } : {}),
      ...(bindings.policyEndpointUrl ? { policyEndpointUrl: bindings.policyEndpointUrl } : {}),
      ...(bindings.forgeEndpointUrl ? { forgeEndpointUrl: bindings.forgeEndpointUrl } : {}),
      ...(bindings.questionEndpointUrl ? { questionEndpointUrl: bindings.questionEndpointUrl } : {}),
      ...(bindings.kmEndpointUrl ? { kmEndpointUrl: bindings.kmEndpointUrl } : {}),
      ...(bindings.orcaEndpointUrl ? { orcaEndpointUrl: bindings.orcaEndpointUrl } : {}),
      ...(bindings.orcaRole ? { orcaRole: bindings.orcaRole } : {}),
      ...(bindings.copilotEndpointUrl ? { copilotEndpointUrl: bindings.copilotEndpointUrl } : {}),
      ...(bindings.cuaEndpointUrl ? { cuaEndpointUrl: bindings.cuaEndpointUrl } : {}),
      ...(bindings.dockerSandbox ? { dockerSandbox: bindings.dockerSandbox } : {}),
    });
    activeHandles.set(session.id, {
      handle,
      lastUsedAtMs: Date.now(),
      modelGroup: session.modelGroup,
      ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
      permissionMode: session.permissionMode,
      workingDir: session.workingDir,
    });
    if (handle.nativeSessionId && handle.nativeSessionId !== session.nativeSessionId) {
      repository.updateSession(session.id, { nativeSessionId: handle.nativeSessionId });
    }
    return handle;
  };

  const emitQueueUpdate = (sessionId: string): QueuedTurnRecord[] => {
    const items = repository.listQueuedTurns(sessionId, 'queued');
    onQueueUpdated?.(sessionId, items);
    return items;
  };

  const service: SessionRuntimeService = {
    repository,

    listAvailableHarnesses() {
      const cliBin: Partial<Record<RuntimeKind, string>> = {
        'claude-code': 'claude',
        codex: 'codex',
        opencode: 'opencode',
        acp: 'acp-agent',
      };
      return (Object.values(adapters).filter(Boolean) as AgentAdapter[]).map((a) => {
        if (a.kind === 'pi') {
          const ready = managedPiInstalled ?? true;
          return {
            kind: a.kind,
            installed: ready,
            source: ready ? ('managed' as const) : ('unavailable' as const),
            ...(ready ? { version: managedPiVersion } : {}),
            capabilities: a.capabilities,
          };
        }
        const bin = cliBin[a.kind];
        const probe = bin ? probeBinaryDetails(bin) : { installed: false };
        return {
          kind: a.kind,
          installed: probe.installed,
          source: probe.installed ? ('path' as const) : ('unavailable' as const),
          ...(probe.version ? { version: probe.version } : {}),
          ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
          capabilities: a.capabilities,
        };
      });
    },

    async createSession(ctx, input) {
      const harness = input.harness ?? 'pi';
      if (!adapters[harness]) {
        throw new RakkoError('NOT_FOUND', `Harness "${harness}" is not available`, { traceId: ctx.traceId });
      }
      const created = repository.insertSession({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        title: input.title,
        harness,
        modelGroup: input.modelGroup ?? 'standard',
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        nodeId: input.nodeId ?? 'local',
        ...(input.workspaceDriver ? { workspaceDriver: input.workspaceDriver } : {}),
        ...(input.sandboxContainerId ? { sandboxContainerId: input.sandboxContainerId } : {}),
        ...(input.sandboxAgentDir ? { sandboxAgentDir: input.sandboxAgentDir } : {}),
        workingDir: input.workingDir,
        ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
        ...(input.worktreePolicy ? { worktreePolicy: input.worktreePolicy } : {}),
        ...(input.pendingWorktreeBaseRef ? { pendingWorktreeBaseRef: input.pendingWorktreeBaseRef } : {}),
        ...(input.worktreeId ? { worktreeMaterialized: true } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        ...(input.capabilityOverlay ? { capabilityOverlay: input.capabilityOverlay } : {}),
        ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
        permissionMode: input.permissionMode ?? 'workspace-write',
        status: 'idle',
      });
      await auditSafe(ctx, {
        action: 'session.created',
        targetType: 'session',
        targetId: created.id,
        metadata: { harness, workingDir: created.workingDir, permissionMode: created.permissionMode },
      });
      return created;
    },

    async getSession(ctx, input) {
      const s = repository.getSession(input.sessionId);
      if (!s) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      return s;
    },

    async updateSession(ctx, input) {
      const existing = repository.getSession(input.sessionId);
      if (!existing) {
        throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      }
      const needsHandleReset =
        (input.modelGroup && input.modelGroup !== existing.modelGroup) ||
        (input.reasoningEffort && input.reasoningEffort !== existing.reasoningEffort) ||
        (input.permissionMode && input.permissionMode !== existing.permissionMode) ||
        (input.workingDir && input.workingDir !== existing.workingDir);
      if (needsHandleReset && activeRuns.has(input.sessionId)) {
        throw new RakkoError('CONFLICT', 'Cannot change model/permission/workingDir while a turn is running', {
          traceId: ctx.traceId,
        });
      }
      let validatedTagColor: SidebarTagColor | null | undefined;
      if (input.tagColor !== undefined) {
        if (input.tagColor === null) {
          validatedTagColor = null;
        } else {
          const parsedTag = SidebarTagColorSchema.safeParse(input.tagColor);
          if (!parsedTag.success) {
            throw new RakkoError('INVALID_PARAMS', `Invalid tagColor "${String(input.tagColor)}"`, {
              traceId: ctx.traceId,
            });
          }
          validatedTagColor = parsedTag.data;
        }
      }
      const updated = repository.updateSession(input.sessionId, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.modelGroup !== undefined ? { modelGroup: input.modelGroup } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.workspaceDriver !== undefined ? { workspaceDriver: input.workspaceDriver } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.workingDir !== undefined ? { workingDir: input.workingDir } : {}),
        ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.isPinned !== undefined ? { isPinned: input.isPinned } : {}),
        ...(input.archivedAtMs !== undefined ? { archivedAtMs: input.archivedAtMs } : {}),
        ...(input.isUnread !== undefined ? { isUnread: input.isUnread } : {}),
        ...(input.isMuted !== undefined ? { isMuted: input.isMuted } : {}),
        ...(validatedTagColor !== undefined ? { tagColor: validatedTagColor } : {}),
      })!;
      if (needsHandleReset) {
        await releaseHandle(input.sessionId);
      }
      if (input.modelGroup && input.modelGroup !== existing.modelGroup) {
        await persistEvent(
          ctx,
          updated.id,
          'session.model.switched',
          {
            fromModelGroup: existing.modelGroup,
            toModelGroup: updated.modelGroup,
            harness: updated.harness,
            ...(existing.reasoningEffort ? { fromReasoningEffort: existing.reasoningEffort } : {}),
            ...(updated.reasoningEffort ? { toReasoningEffort: updated.reasoningEffort } : {}),
          },
          'system',
        );
      }
      await auditSafe(ctx, {
        action: 'session.updated',
        targetType: 'session',
        targetId: updated.id,
        metadata: {
          title: updated.title,
          modelGroup: updated.modelGroup,
          permissionMode: updated.permissionMode,
        },
      });
      return updated;
    },

    async deleteSession(ctx, input) {
      if (activeRuns.has(input.sessionId)) {
        const entry = activeHandles.get(input.sessionId);
        await entry?.handle.interrupt();
        activeRuns.delete(input.sessionId);
      }
      await releaseHandle(input.sessionId);
      sessionAllowedTools.delete(input.sessionId);
      loopGuards.delete(input.sessionId);
      pendingHandoverPrompts.delete(input.sessionId);
      pendingRewindPrompts.delete(input.sessionId);
      const deleted = repository.deleteSession(input.sessionId);
      if (deleted) {
        await auditSafe(ctx, { action: 'session.deleted', targetType: 'session', targetId: input.sessionId });
      }
      return { deleted };
    },

    async archiveInactiveSessions(ctx, input) {
      const days = Math.floor(Number(input.olderThanDays));
      if (!Number.isFinite(days) || days <= 0) {
        return { archivedCount: 0, archivedSessionIds: [] };
      }
      const now = Date.now();
      const cutoffMs = now - days * 24 * 60 * 60 * 1000;
      const archivedSessionIds = repository.archiveInactiveSessions(
        ctx.workspaceId,
        cutoffMs,
        new Set(activeRuns.keys()),
        now,
      );
      if (archivedSessionIds.length > 0) {
        await auditSafe(ctx, {
          action: 'session.auto_archived',
          targetType: 'workspace',
          targetId: ctx.workspaceId,
          metadata: { olderThanDays: days, archivedCount: archivedSessionIds.length },
        });
      }
      return { archivedCount: archivedSessionIds.length, archivedSessionIds };
    },

    async listSessions(ctx, input) {
      return repository.listSessions(ctx.workspaceId, input?.limit ?? 50);
    },

    isSessionRunning(sessionId) {
      return activeRuns.has(sessionId);
    },

    async getSessionRunState(_ctx, input) {
      const run = activeRuns.get(input.sessionId);
      if (!run) {
        return { running: false, streamingText: '', streamingThinking: '', activeTools: [] };
      }
      return {
        running: true,
        turnId: run.turnId,
        startedAtMs: run.startedAtMs,
        streamingText: run.streamingText,
        streamingThinking: run.streamingThinking,
        activeTools: [...run.activeTools],
      };
    },

    async getSessionStats(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      const entry = activeHandles.get(input.sessionId);
      if (entry?.handle.getStats) {
        try {
          return await entry.handle.getStats();
        } catch {
          // Fall back to event-based estimate
        }
      }
      const events = repository.listEventsAfter(input.sessionId, 0);
      let estTokens = 0;
      for (const e of events) {
        const d = (e.data ?? {}) as Record<string, unknown>;
        const attachments = Array.isArray(d.attachments) ? (d.attachments as Array<Record<string, unknown>>) : null;
        if (attachments && attachments.length > 0) {
          const stripped = {
            ...d,
            attachments: attachments.map((a) => ({
              name: a.name,
              mimeType: a.mimeType,
              ...(typeof a.textExcerpt === 'string' ? { textExcerpt: a.textExcerpt } : {}),
            })),
          };
          estTokens += Math.ceil(JSON.stringify(stripped).length / 4);
          const imageCount = attachments.filter((a) => typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/')).length;
          estTokens += imageCount * 1000;
        } else {
          estTokens += Math.ceil(JSON.stringify(d).length / 4);
        }
      }
      return {
        inputTokens: estTokens,
        outputTokens: 0,
        contextTokens: estTokens,
        contextWindow: 128_000,
        messageCount: events.filter((e) => e.topic === 'session.event.appended').length,
      };
    },

    async getWorkLedger(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      const stored = repository.getWorkLedger(session.id);
      if (stored) return stored;
      const events = repository.listEventsAfter(session.id, 0);
      const built = buildWorkLedger(session.id, events);
      if (built.filesTouched.length > 0 || built.commandsRun.length > 0 || built.conclusions.length > 0) {
        repository.upsertWorkLedger(built);
      }
      return built;
    },

    async compactSession(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (activeRuns.has(input.sessionId)) {
        throw new RakkoError('CONFLICT', 'Cannot compact while a turn is running', { traceId: ctx.traceId });
      }
      const existingLedger = repository.getWorkLedger(session.id);
      const recentEvents = repository.listEventsAfter(session.id, existingLedger?.lastCompactedSeq ?? 0);
      const mergedLedger = buildWorkLedger(session.id, recentEvents, {
        ...(existingLedger ? { existing: existingLedger } : {}),
      });
      const handle = await ensureHandle(ctx, session);
      if (!handle.compact) {
        return { compacted: false, summary: `Harness "${session.harness}" does not support native compaction`, ledger: mergedLedger };
      }
      const statsBefore = handle.getStats ? await handle.getStats().catch(() => null) : null;
      const instructions = input.customInstructions
        ? `${input.customInstructions}\n\n${buildAutoCompactInstructions(mergedLedger)}`
        : buildAutoCompactInstructions(mergedLedger);
      const res = await handle.compact(instructions);
      if (res.compacted) {
        const statsAfter = handle.getStats ? await handle.getStats().catch(() => null) : null;
        const updatedLedger: SessionWorkLedger = {
          ...mergedLedger,
          compactedCount: mergedLedger.compactedCount + 1,
          lastCompactedSeq: session.lastSeq,
          updatedAtMs: Date.now(),
        };
        repository.upsertWorkLedger(updatedLedger);
        const ledgerItemCount =
          updatedLedger.filesTouched.length + updatedLedger.commandsRun.length + updatedLedger.conclusions.length;
        await persistEvent(
          ctx,
          session.id,
          'session.event.appended',
          {
            role: 'system',
            eventKind: 'compaction',
            autoCompacted: false,
            compactedCount: updatedLedger.compactedCount,
            ...(statsBefore && statsBefore.contextTokens > 0 ? { tokensBefore: statsBefore.contextTokens } : {}),
            ...(statsAfter && statsAfter.contextTokens >= 0 ? { tokensAfter: statsAfter.contextTokens } : {}),
            ...(statsBefore && statsBefore.contextWindow > 0 ? { contextWindow: statsBefore.contextWindow } : {}),
            ...(res.summary ? { summary: res.summary.slice(0, 3000) } : {}),
            ledgerItemCount,
            filesTouched: updatedLedger.filesTouched.slice(0, 12),
            commandsRun: updatedLedger.commandsRun.slice(0, 8),
            conclusions: updatedLedger.conclusions.slice(0, 6),
            text: res.summary
              ? `上下文已压缩（第 ${updatedLedger.compactedCount} 次 · 台账已保留 ${updatedLedger.filesTouched.length} 文件）：${res.summary.slice(0, 240)}`
              : `会话上下文已压缩（第 ${updatedLedger.compactedCount} 次 · 已同步工作台账）。`,
          },
          'system',
        );
        return { ...res, ledger: updatedLedger };
      }
      return { ...res, ledger: mergedLedger };
    },

    async sendTurn(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (session.status === 'closed') {
        throw new RakkoError('INVALID_STATE_TRANSITION', `Session "${input.sessionId}" is closed`, {
          traceId: ctx.traceId,
        });
      }
      if (activeRuns.has(session.id)) {
        throw new RakkoError(
          'CONFLICT',
          `Session "${input.sessionId}" already has an active turn; use steerTurn or interruptTurn first`,
          { traceId: ctx.traceId },
        );
      }
      validateTurnAttachments(input.attachments, ctx.traceId);

      const turnId = createPrefixedId(ID_PREFIXES.sessionEvent);
      const runState = {
        turnId,
        startedAtMs: Date.now(),
        streamingText: '',
        streamingThinking: '',
        activeTools: [] as Array<{ toolCallId: string; toolName: string; startedAtMs: number }>,
      };
      // Claim per-session mutex synchronously before the first await so zero-tick races cannot double-enter.
      activeRuns.set(session.id, runState);
      repository.updateSession(session.id, { status: 'running' });

      const preTurnSeq = session.lastSeq;
      try {
        const gitRef = checkpointHooks
          ? await checkpointHooks.createSnapshot(session.workingDir).catch(() => undefined)
          : undefined;
        repository.insertCheckpoint({
          sessionId: session.id,
          turnId,
          seq: preTurnSeq,
          promptPreview: input.prompt.replace(/\s+/g, ' ').trim().slice(0, 140),
          ...(gitRef ? { gitRef } : {}),
          workingDir: session.workingDir,
        });
      } catch {
        // Non-fatal: checkpoint snapshot failure must never block sending a turn
      }

      try {
        await persistEvent(
          ctx,
          session.id,
          'session.event.appended',
          {
            role: 'user',
            text: input.prompt,
            ...(input.attachments?.length
              ? {
                  attachments: input.attachments.map((a) => ({
                    name: a.name,
                    mimeType: a.mimeType,
                    ...(typeof a.dataUrl === 'string' &&
                    DATA_IMAGE_RE.test(a.dataUrl.trim()) &&
                    a.dataUrl.length <= MAX_PERSISTED_THUMBNAIL_BYTES
                      ? { dataUrl: a.dataUrl }
                      : {}),
                  })),
                }
              : {}),
            turnId,
          },
          'user',
        );
      } catch (err) {
        activeRuns.delete(session.id);
        repository.updateSession(session.id, { status: 'error' });
        throw err;
      }

      // Extract real multimodal image payloads + text excerpts for harnesses (A2-01)
      let promptWithAttachments = input.prompt;
      const imageAttachments: TurnImageAttachment[] = [];
      if (input.attachments?.length) {
        const blocks: string[] = [];
        for (const att of input.attachments) {
          if (att.dataUrl) {
            const matched = DATA_IMAGE_RE.exec(att.dataUrl.trim());
            if (matched && matched[1] && matched[2]) {
              imageAttachments.push({ type: 'image', mimeType: matched[1], data: matched[2] });
              blocks.push(`[Attached image: ${att.name} (${matched[1]})]`);
              continue;
            }
          }
          blocks.push(
            att.textExcerpt
              ? `[Attached file: ${att.name} (${att.mimeType})]\n${att.textExcerpt}`
              : `[Attached media: ${att.name} (${att.mimeType})]`,
          );
        }
        promptWithAttachments = `${input.prompt}\n\n${blocks.join('\n\n')}`;
      }

      let handle: AdapterSessionHandle;
      try {
        handle = await ensureHandle(ctx, session, input.proxyAuth);
      } catch (err) {
        activeRuns.delete(session.id);
        repository.updateSession(session.id, { status: 'error' });
        throw err;
      }

      // Prepend pending cross-harness handover snapshot, rewind context, & any answered async questions
      const prefaces: string[] = [];
      const handoverPreface = pendingHandoverPrompts.get(session.id);
      if (handoverPreface) {
        prefaces.push(handoverPreface);
        pendingHandoverPrompts.delete(session.id);
      }
      const rewindPreface = pendingRewindPrompts.get(session.id);
      if (rewindPreface) {
        prefaces.push(rewindPreface);
        pendingRewindPrompts.delete(session.id);
      }
      const queuedAnswers = pendingQuestionAnswers.get(session.id);
      if (queuedAnswers?.length) {
        prefaces.push(queuedAnswers.join('\n'));
        pendingQuestionAnswers.delete(session.id);
      }
      const effectivePrompt =
        prefaces.length > 0 ? `${prefaces.join('\n\n')}\n\n${promptWithAttachments}` : promptWithAttachments;

      let guard = loopGuards.get(session.id);
      if (!guard) {
        guard = new ToolLoopGuard(4);
        loopGuards.set(session.id, guard);
      }

      let finalText = '';
      let finalThinking = '';
      let failureMessage = '';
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
            if (ev.type === 'assistant.text.delta') {
              finalText += ev.text;
              runState.streamingText += ev.text;
            } else if (ev.type === 'assistant.thinking.delta') {
              finalThinking += ev.text;
              runState.streamingThinking += ev.text;
            } else if (ev.type === 'tool.call.started') {
              runState.activeTools.push({ toolCallId: ev.toolCallId, toolName: ev.toolName, startedAtMs: Date.now() });
              void persistEvent(ctx, session.id, 'tool.call.started', ev, 'tool');
            } else if (ev.type === 'tool.call.completed') {
              runState.activeTools = runState.activeTools.filter((t) => t.toolCallId !== ev.toolCallId);
              void persistEvent(ctx, session.id, 'tool.call.completed', ev, 'tool');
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
              failureMessage = ev.message;
            }
          },
          ...(input.dispatchEpoch !== undefined || imageAttachments.length > 0
            ? [
                {
                  ...(input.dispatchEpoch !== undefined ? { dispatchEpoch: input.dispatchEpoch } : {}),
                  ...(imageAttachments.length > 0 ? { images: imageAttachments } : {}),
                },
              ]
            : []),
        );
      } catch (err) {
        turnState.outcome = 'failed';
        activeRuns.delete(session.id);
        repository.updateSession(session.id, { status: 'error' });
        await persistEvent(
          ctx,
          session.id,
          'session.event.appended',
          { role: 'system', error: err instanceof Error ? err.message : String(err), turnId },
          'system',
        );
        if (pendingHandleRecycleAfterTurn.delete(session.id)) {
          await releaseHandle(session.id);
        }
        throw err;
      } finally {
        activeRuns.delete(session.id);
        const entry = activeHandles.get(session.id);
        if (entry) entry.lastUsedAtMs = Date.now();
        if (handle.nativeSessionId) {
          repository.updateSession(session.id, { nativeSessionId: handle.nativeSessionId });
        }
      }

      repository.updateSession(session.id, { status: turnState.outcome === 'failed' ? 'error' : 'idle' });
      const stored = await persistEvent(
        ctx,
        session.id,
        'session.event.appended',
        {
          role: turnState.outcome === 'failed' && !finalText ? 'system' : 'assistant',
          harness: session.harness,
          ...(turnState.outcome === 'failed' && failureMessage ? { error: failureMessage } : {}),
          text: turnState.loopTripped
            ? `${finalText}\n[Tool Loop Guard interrupted repeated failing tool calls]`
            : finalText,
          ...(finalThinking ? { thinking: finalThinking } : {}),
          turnId,
          outcome: turnState.outcome,
        },
        'assistant',
      );

      // A3-01: Update persisted Work Ledger from this turn BEFORE emitting session.turn.settled so subscribers see fresh state
      let updatedLedgerForAutoCompact: SessionWorkLedger | null = null;
      if (turnState.outcome === 'ok') {
        try {
          const prevLedger = repository.getWorkLedger(session.id);
          const turnEvents = repository.listEventsAfter(session.id, preTurnSeq);
          updatedLedgerForAutoCompact = buildWorkLedger(session.id, turnEvents, {
            ...(prevLedger ? { existing: prevLedger } : {}),
          });
          repository.upsertWorkLedger(updatedLedgerForAutoCompact);
        } catch {
          // Never fail a completed turn due to ledger maintenance
        }
      }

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
            ...(session.projectId ? { projectId: session.projectId } : {}),
            turnId,
            ...(input.dispatchEpoch !== undefined ? { dispatchEpoch: input.dispatchEpoch } : {}),
            outcome: turnState.outcome,
            tailText: finalText.slice(-1024),
          },
        });
      }

      // A3-01: Trigger Auto-Compaction when near context limit
      if (turnState.outcome === 'ok' && updatedLedgerForAutoCompact) {
        try {
          const updatedLedger = updatedLedgerForAutoCompact;
          if (autoCompactThresholdRatio > 0 && handle.compact && handle.getStats) {
            const stats = await handle.getStats().catch(() => null);
            if (stats && stats.contextWindow > 0 && stats.contextTokens / stats.contextWindow >= autoCompactThresholdRatio) {
              const pct = Math.round((stats.contextTokens / stats.contextWindow) * 100);
              const compactRes = await handle.compact(buildAutoCompactInstructions(updatedLedger));
              if (compactRes.compacted) {
                const statsAfter = handle.getStats ? await handle.getStats().catch(() => null) : null;
                const postCompactLedger: SessionWorkLedger = {
                  ...updatedLedger,
                  compactedCount: updatedLedger.compactedCount + 1,
                  lastCompactedSeq: stored.seq,
                  updatedAtMs: Date.now(),
                };
                repository.upsertWorkLedger(postCompactLedger);
                const ledgerItemCount =
                  postCompactLedger.filesTouched.length +
                  postCompactLedger.commandsRun.length +
                  postCompactLedger.conclusions.length;
                await persistEvent(
                  ctx,
                  session.id,
                  'session.event.appended',
                  {
                    role: 'system',
                    eventKind: 'compaction',
                    autoCompacted: true,
                    compactedCount: postCompactLedger.compactedCount,
                    tokensBefore: stats.contextTokens,
                    ...(statsAfter && statsAfter.contextTokens >= 0 ? { tokensAfter: statsAfter.contextTokens } : {}),
                    contextWindow: stats.contextWindow,
                    ...(compactRes.summary ? { summary: compactRes.summary.slice(0, 3000) } : {}),
                    ledgerItemCount,
                    filesTouched: postCompactLedger.filesTouched.slice(0, 12),
                    commandsRun: postCompactLedger.commandsRun.slice(0, 8),
                    conclusions: postCompactLedger.conclusions.slice(0, 6),
                    text: `上下文使用率达 ${pct}%，已自动压缩并同步工作台账（第 ${postCompactLedger.compactedCount} 次 · 记录 ${postCompactLedger.filesTouched.length} 文件 / ${postCompactLedger.commandsRun.length} 命令）。`,
                  },
                  'system',
                );
                await auditSafe(ctx, {
                  action: 'session.auto_compacted',
                  targetType: 'session',
                  targetId: session.id,
                  metadata: {
                    contextTokens: stats.contextTokens,
                    contextWindow: stats.contextWindow,
                    compactedCount: postCompactLedger.compactedCount,
                  },
                });
              }
            }
          }
        } catch {
          // Never fail a completed turn due to post-turn ledger/auto-compaction errors
        }
      }

      // Recycle handle AFTER auto-compaction so stats/compact run against the live handle before switching cwd
      if (pendingHandleRecycleAfterTurn.delete(session.id)) {
        await releaseHandle(session.id);
      }

      if (turnState.outcome === 'ok' && updatedLedgerForAutoCompact) {
        // A3-02: Auto-drain next queued follow-up turn asynchronously after turn settles cleanly
        scheduleQueueDrain(ctx, session.id);
      }

      return { turnId, text: finalText, seq: stored.seq };
    },

    async enqueueTurn(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (session.status === 'closed') {
        throw new RakkoError('INVALID_STATE_TRANSITION', `Session "${input.sessionId}" is closed`, {
          traceId: ctx.traceId,
        });
      }
      const prompt = input.prompt.trim();
      if (!prompt) {
        throw new RakkoError('INVALID_PARAMS', 'Queued prompt cannot be empty', { traceId: ctx.traceId });
      }
      validateTurnAttachments(input.attachments, ctx.traceId);
      const item = repository.enqueueTurn(session.id, prompt, input.attachments);
      const queue = emitQueueUpdate(session.id);
      const idle = !activeRuns.has(session.id);
      if (idle) {
        scheduleQueueDrain(ctx, session.id);
      }
      return { item, queue, dispatchedImmediately: idle };
    },

    async listQueuedTurns(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      return repository.listQueuedTurns(session.id, 'queued');
    },

    async updateQueuedTurn(ctx, input) {
      const prompt = input.prompt.trim();
      if (!prompt) {
        throw new RakkoError('INVALID_PARAMS', 'Queued prompt cannot be empty', { traceId: ctx.traceId });
      }
      const res = repository.updateQueuedTurn(input.queueItemId, prompt);
      if (res.status === 'not_found') {
        throw new RakkoError('NOT_FOUND', `Queued turn "${input.queueItemId}" not found`, { traceId: ctx.traceId });
      }
      if (res.status === 'already_dispatched') {
        throw new RakkoError('ALREADY_DISPATCHED', `Queued turn "${input.queueItemId}" was already dispatched or cancelled`, {
          traceId: ctx.traceId,
        });
      }
      emitQueueUpdate(res.record!.sessionId);
      return res.record!;
    },

    async cancelQueuedTurn(ctx, input) {
      const res = repository.cancelQueuedTurn(input.queueItemId);
      if (res.status === 'not_found') {
        throw new RakkoError('NOT_FOUND', `Queued turn "${input.queueItemId}" not found`, { traceId: ctx.traceId });
      }
      if (res.status === 'already_dispatched') {
        throw new RakkoError('ALREADY_DISPATCHED', `Queued turn "${input.queueItemId}" was already dispatched or cancelled`, {
          traceId: ctx.traceId,
        });
      }
      emitQueueUpdate(res.record!.sessionId);
      return res.record!;
    },

    async promoteQueuedTurnToSteer(ctx, input) {
      const existing = repository.getQueuedTurn(input.queueItemId);
      if (!existing) {
        throw new RakkoError('NOT_FOUND', `Queued turn "${input.queueItemId}" not found`, { traceId: ctx.traceId });
      }
      if (existing.status !== 'queued') {
        throw new RakkoError('ALREADY_DISPATCHED', `Queued turn "${input.queueItemId}" was already dispatched or cancelled`, {
          traceId: ctx.traceId,
        });
      }
      const session = repository.getSession(existing.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${existing.sessionId}" not found`, { traceId: ctx.traceId });
      const entry = activeHandles.get(session.id);
      if (!entry || !activeRuns.has(session.id)) {
        return { promoted: false, accepted: false, steerFallbackReason: 'session_not_running' };
      }
      const adapter = adapters[session.harness];
      if (!adapter?.capabilities.supportsSteer || !entry.handle.steer) {
        return { promoted: false, accepted: false, steerFallbackReason: 'harness_steer_unsupported' };
      }
      const claimed = repository.claimSpecificQueuedTurn(input.queueItemId);
      if (claimed.status !== 'claimed' || !claimed.record) {
        throw new RakkoError('ALREADY_DISPATCHED', `Queued turn "${input.queueItemId}" was already dispatched`, {
          traceId: ctx.traceId,
        });
      }
      emitQueueUpdate(session.id);
      const steerRes = await entry.handle.steer(claimed.record.prompt);
      if (steerRes.accepted) {
        await persistEvent(
          ctx,
          session.id,
          'session.event.appended',
          { role: 'system', text: `已插话纠偏 (Steer)：${claimed.record.prompt.slice(0, 160)}` },
          'system',
        );
      }
      return { promoted: true, accepted: steerRes.accepted };
    },

    async steerTurn(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      const entry = activeHandles.get(session.id);
      if (!entry || !activeRuns.has(session.id)) {
        return { accepted: false, steerFallbackReason: 'session_not_running' };
      }
      const adapter = adapters[session.harness];
      if (!adapter?.capabilities.supportsSteer || !entry.handle.steer) {
        return { accepted: false, steerFallbackReason: 'harness_steer_unsupported' };
      }
      const res = await entry.handle.steer(input.message);
      return { accepted: res.accepted };
    },

    async interruptTurn(ctx, input) {
      const entry = activeHandles.get(input.sessionId);
      if (!entry) return { interrupted: false };
      await entry.handle.interrupt();
      repository.updateSession(input.sessionId, { status: 'idle' });
      await persistEvent(ctx, input.sessionId, 'turn.interrupted', { reason: 'user_interrupt' }, 'system');
      return { interrupted: true };
    },

    async idleReleaseSession(_ctx, input) {
      if (activeRuns.has(input.sessionId)) return { released: false };
      const released = await releaseHandle(input.sessionId);
      return { released };
    },

    async closeSession(_ctx, input) {
      await releaseHandle(input.sessionId);
      activeRuns.delete(input.sessionId);
      repository.updateSession(input.sessionId, { status: 'closed' });
      return { closed: true };
    },

    async switchHarnessHandover(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (activeRuns.has(session.id) || session.status === 'running') {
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

      const existingLedger = repository.getWorkLedger(session.id);
      const handoverLedger = buildWorkLedger(session.id, events, {
        ...(existingLedger ? { existing: existingLedger } : {}),
      });
      const ledgerItemCount =
        handoverLedger.filesTouched.length + handoverLedger.commandsRun.length + handoverLedger.conclusions.length;
      const nextModelGroup = input.toModelGroup ?? session.modelGroup;

      await releaseHandle(session.id);
      repository.updateSession(session.id, {
        harness: input.toHarness,
        nativeSessionId: '',
        ...(input.toModelGroup ? { modelGroup: input.toModelGroup } : {}),
      });
      pendingHandoverPrompts.set(session.id, snapshot.renderedContextPrompt);
      await persistEvent(
        ctx,
        session.id,
        'session.handover.completed',
        {
          fromHarness: session.harness,
          toHarness: input.toHarness,
          fromModelGroup: session.modelGroup,
          modelGroup: nextModelGroup,
          atSeq: session.lastSeq,
          layer2Degraded: snapshot.layer2Degraded,
          ledgerItemCount: ledgerItemCount > 0 ? ledgerItemCount : snapshot.layer1.recentEvents.length,
          filesTouched: handoverLedger.filesTouched.slice(0, 12),
          commandsRun: handoverLedger.commandsRun.slice(0, 8),
          conclusions: handoverLedger.conclusions.slice(0, 6),
          handoverPreview: snapshot.renderedContextPrompt.slice(0, 3000),
        },
        'system',
      );

      const updated = repository.getSession(session.id)!;
      await auditSafe(ctx, {
        action: 'session.handover',
        targetType: 'session',
        targetId: session.id,
        metadata: { fromHarness: session.harness, toHarness: input.toHarness },
      });
      return { session: updated, handover, renderedContextPrompt: snapshot.renderedContextPrompt };
    },

    async listCheckpoints(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      return repository.listCheckpoints(session.id);
    },

    async rewindToCheckpoint(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      if (activeRuns.has(session.id) || session.status === 'running') {
        throw new RakkoError('CONFLICT', 'Cannot rewind while a turn is running; interrupt first', {
          traceId: ctx.traceId,
        });
      }
      const cp = repository.getCheckpoint(input.checkpointId);
      if (!cp || cp.sessionId !== session.id) {
        throw new RakkoError('NOT_FOUND', `Checkpoint "${input.checkpointId}" not found for session`, {
          traceId: ctx.traceId,
        });
      }

      await releaseHandle(session.id);
      repository.updateSession(session.id, { nativeSessionId: '', status: 'idle' });
      const truncated = repository.truncateSessionAfterSeq(session.id, cp.seq);

      const remainingEvents = repository.listEventsAfter(session.id, 0);
      const rebuiltLedger = buildWorkLedger(session.id, remainingEvents);
      repository.upsertWorkLedger(rebuiltLedger);
      const rewindPreface = buildRewindContextPreface(remainingEvents, rebuiltLedger);
      if (rewindPreface) {
        pendingRewindPrompts.set(session.id, rewindPreface);
      } else {
        pendingRewindPrompts.delete(session.id);
      }

      let restoredFiles = false;
      if (input.restoreFiles && cp.gitRef && checkpointHooks) {
        restoredFiles = await checkpointHooks.restoreSnapshot(session.workingDir, cp.gitRef);
      }

      const updatedSession = repository.getSession(session.id)!;
      await auditSafe(ctx, {
        action: 'session.rewound',
        targetType: 'session',
        targetId: session.id,
        metadata: {
          checkpointId: cp.id,
          rewoundToSeq: cp.seq,
          deletedEvents: truncated.deletedEvents,
          restoredFiles,
        },
      });
      return {
        rewoundToSeq: cp.seq,
        deletedEvents: truncated.deletedEvents,
        deletedCheckpoints: truncated.deletedCheckpoints,
        restoredFiles,
        promptPreview: cp.promptPreview,
        session: updatedSession,
      };
    },

    async appendEvent(ctx, input) {
      return persistEvent(ctx, input.sessionId, input.topic, input.data);
    },

    async listEvents(_ctx, input) {
      return repository.listEventsAfter(input.sessionId, input.afterSeq ?? 0);
    },

    async searchEvents(ctx, input) {
      return repository.searchEvents(ctx.workspaceId, input.query, {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    },

    async ensureOnDemandWorktreeForApprovedTool(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) return undefined;
      return materializeSessionWorkspaceOnDemand(ctx, session, input.toolName, input.toolInput);
    },

    async evaluateAndRecordToolCall(ctx, input) {
      const session = repository.getSession(input.sessionId);
      if (!session) throw new RakkoError('NOT_FOUND', `Session "${input.sessionId}" not found`, { traceId: ctx.traceId });
      let allowSet = sessionAllowedTools.get(session.id);
      if (!allowSet) {
        const persisted = repository.listSessionAllowedTools(session.id);
        if (persisted.length > 0) {
          allowSet = new Set(persisted);
          sessionAllowedTools.set(session.id, allowSet);
        }
      }

      // Evaluate permission strictly against current workingDir BEFORE creating any on-demand worktree.
      // This prevents creating orphan worktrees for denied/unapproved calls and avoids false-positive escape checks.
      const isIsolatedSandbox = Boolean(session.worktreeId) || session.workspaceDriver === 'docker_sandbox';
      const verdict = evaluateToolPermission({
        permissionMode: session.permissionMode,
        workingDir: session.workingDir,
        toolName: input.toolName,
        input: input.toolInput,
        isIsolatedSandbox,
        ...(session.workspaceDriver === 'docker_sandbox' ? { containerWorkspaceDir: '/workspace' } : {}),
        ...(allowSet ? { sessionAllowedTools: allowSet } : {}),
      });
      if (verdict.decision === 'allow') {
        const materializedWorktree = await materializeSessionWorkspaceOnDemand(
          ctx,
          session,
          input.toolName,
          input.toolInput,
        );
        if (verdict.audit) {
          await auditSafe(ctx, {
            action: 'tool.allowed',
            targetType: 'session',
            targetId: session.id,
            metadata: { toolName: input.toolName, permissionMode: session.permissionMode },
          });
        }
        return {
          allow: true,
          ...(materializedWorktree ? { materializedWorktree } : {}),
        };
      }
      if (verdict.decision === 'deny') {
        await auditSafe(ctx, {
          action: 'tool.denied_by_policy',
          targetType: 'session',
          targetId: session.id,
          metadata: { toolName: input.toolName, reason: verdict.reason },
        });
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
      return {
        allow: false,
        approval,
        reason: verdict.reason,
      };
    },

    async waitForApprovalDecision(approvalId, timeoutMs = 180_000) {
      return new Promise<{ allow: boolean; reason?: string }>((resolve) => {
        const timer = setTimeout(() => {
          approvalWaiters.delete(approvalId);
          repository.resolveApproval(approvalId, 'denied', 'Approval timed out');
          resolve({ allow: false, reason: 'Human approval timed out (fail-closed)' });
        }, timeoutMs);
        approvalWaiters.set(approvalId, { resolve, timer });
      });
    },

    async resolveApproval(ctx, input) {
      const rec = repository.resolveApproval(input.approvalId, input.decision, input.reason);
      if (!rec) {
        throw new RakkoError('NOT_FOUND', `Approval "${input.approvalId}" not found`, { traceId: ctx.traceId });
      }
      if (input.decision === 'approved' && input.scope === 'session') {
        let allowSet = sessionAllowedTools.get(rec.sessionId);
        if (!allowSet) {
          allowSet = new Set(repository.listSessionAllowedTools(rec.sessionId));
          sessionAllowedTools.set(rec.sessionId, allowSet);
        }
        allowSet.add(rec.toolName.toLowerCase());
        repository.addSessionAllowedTool(rec.sessionId, rec.toolName.toLowerCase());
      }
      await persistEvent(ctx, rec.sessionId, 'approval.resolved', { ...rec, scope: input.scope ?? 'once' }, 'system');
      await auditSafe(ctx, {
        action: `approval.${input.decision}`,
        targetType: 'approval',
        targetId: rec.id,
        metadata: {
          sessionId: rec.sessionId,
          toolName: rec.toolName,
          scope: input.scope ?? 'once',
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });
      const waiter = approvalWaiters.get(input.approvalId);
      if (waiter) {
        clearTimeout(waiter.timer);
        approvalWaiters.delete(input.approvalId);
        waiter.resolve({
          allow: input.decision === 'approved',
          ...(input.reason ? { reason: input.reason } : {}),
        });
      }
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
      const answerNote = `[User answered async question "${q.prompt}"]: ${input.answer}`;
      // Deliver directly into active turn if running & steer-capable, otherwise queue for next turn
      const activeEntry = activeHandles.get(q.sessionId);
      if (activeEntry && activeRuns.has(q.sessionId) && activeEntry.handle.steer) {
        try {
          await activeEntry.handle.steer(answerNote);
        } catch {
          const list = pendingQuestionAnswers.get(q.sessionId) ?? [];
          list.push(answerNote);
          pendingQuestionAnswers.set(q.sessionId, list);
        }
      } else {
        const list = pendingQuestionAnswers.get(q.sessionId) ?? [];
        list.push(answerNote);
        pendingQuestionAnswers.set(q.sessionId, list);
      }
      return q;
    },

    async listPendingQuestions(_ctx, input) {
      return repository.listPendingQuestions(input?.sessionId);
    },

    async listRuntimeVersions() {
      return runtimeManager ? runtimeManager.listInstalledVersions() : [];
    },

    async setActiveRuntimeVersion(version) {
      if (!runtimeManager) throw new RakkoError('NOT_FOUND', 'Managed Pi runtime version manager is not configured');
      return runtimeManager.setActiveManagedVersion(version);
    },

    async rollbackRuntimeVersion() {
      if (!runtimeManager) throw new RakkoError('NOT_FOUND', 'Managed Pi runtime version manager is not configured');
      return runtimeManager.rollback();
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
      repository.expireOrphanPendingApprovals(aliveSessionIds);
      return orphaned;
    },

    async close() {
      clearInterval(idleGcTimer);
      for (const [, w] of approvalWaiters) {
        clearTimeout(w.timer);
        w.resolve({ allow: false, reason: 'Session runtime shutting down' });
      }
      approvalWaiters.clear();
      activeRuns.clear();
      await Promise.all([...activeHandles.values()].map((e) => e.handle.close()));
      activeHandles.clear();
      repository.close();
    },
  };

  function scheduleQueueDrain(ctx: RequestContext, sessionId: string): void {
    if (drainingSessions.has(sessionId)) return;
    const queued = repository.listQueuedTurns(sessionId, 'queued');
    if (queued.length === 0) return;
    drainingSessions.add(sessionId);
    queueMicrotask(() => {
      void (async () => {
        try {
          if (activeRuns.has(sessionId)) return;
          const s = repository.getSession(sessionId);
          if (!s || s.status === 'closed') return;
          const next = repository.claimNextQueuedTurn(sessionId);
          if (!next) return;
          emitQueueUpdate(sessionId);
          await service.sendTurn(ctx, {
            sessionId,
            prompt: next.prompt,
            ...(next.attachments?.length ? { attachments: next.attachments } : {}),
          });
        } catch {
          // Error is already recorded as a session event inside sendTurn
        } finally {
          drainingSessions.delete(sessionId);
          // If more items remain and session is idle (not errored/closed), continue FIFO chain
          const latest = repository.getSession(sessionId);
          if (latest && latest.status === 'idle' && !activeRuns.has(sessionId)) {
            if (repository.listQueuedTurns(sessionId, 'queued').length > 0) {
              scheduleQueueDrain(ctx, sessionId);
            }
          }
        }
      })();
    });
  }

  async function materializeSessionWorkspaceOnDemand(
    ctx: RequestContext,
    session: SessionRecord,
    toolName: string,
    toolInput: unknown,
  ): Promise<
    { workingDir: string; previousWorkingDir: string; worktreeId?: string; branch?: string } | undefined
  > {
    if (
      !materializeWorkspace ||
      session.worktreePolicy !== 'on_demand' ||
      session.worktreeMaterialized ||
      session.worktreeId ||
      session.permissionMode === 'read-only' ||
      !isWorkspaceMutatingToolCall(toolName, toolInput)
    ) {
      return undefined;
    }
    const sid = session.id;
    let inflight = materializingInFlight.get(sid);
    if (!inflight) {
      const prevDir = session.workingDir;
      const projId = session.projectId;
      const driver = session.workspaceDriver ?? 'local_worktree';
      const pendingBaseRef = session.pendingWorktreeBaseRef;
      const harness = session.harness;
      inflight = (async () => {
        const mat = await materializeWorkspace(ctx, {
          sessionId: sid,
          ...(projId ? { projectId: projId } : {}),
          workingDir: prevDir,
          driver,
          ...(pendingBaseRef ? { baseRef: pendingBaseRef } : {}),
          workerLabel: harness,
        });
        const actuallyMaterialized =
          Boolean(mat.worktreeId) ||
          Boolean(mat.containerId) ||
          path.resolve(mat.workingDir) !== path.resolve(prevDir);
        if (!actuallyMaterialized) {
          repository.updateSession(sid, { worktreeMaterialized: true });
          return undefined;
        }
        repository.updateSession(sid, {
          workingDir: mat.workingDir,
          ...(mat.worktreeId ? { worktreeId: mat.worktreeId } : {}),
          ...(mat.containerId ? { sandboxContainerId: mat.containerId } : {}),
          ...(mat.containerAgentDir ? { sandboxAgentDir: mat.containerAgentDir } : {}),
          worktreeMaterialized: true,
        });
        pendingHandleRecycleAfterTurn.add(sid);
        const payload = {
          sessionId: sid,
          workingDir: mat.workingDir,
          previousWorkingDir: prevDir,
          ...(mat.worktreeId ? { worktreeId: mat.worktreeId } : {}),
          ...(mat.branch ? { branch: mat.branch } : {}),
          ...(pendingBaseRef ? { baseRef: pendingBaseRef } : {}),
          triggeredByTool: toolName,
        };
        await persistEvent(ctx, sid, 'session.workspace_materialized', payload, 'system');
        await auditSafe(ctx, {
          action: 'session.worktree_materialized',
          targetType: 'session',
          targetId: sid,
          metadata: payload,
        });
        return {
          workingDir: mat.workingDir,
          previousWorkingDir: prevDir,
          ...(mat.worktreeId ? { worktreeId: mat.worktreeId } : {}),
          ...(mat.branch ? { branch: mat.branch } : {}),
        };
      })().finally(() => {
        materializingInFlight.delete(sid);
      });
      materializingInFlight.set(sid, inflight);
    }
    return inflight;
  }

  return service;
}

export function registerSessionRuntimeEndpoints(registry: ServiceRegistry, service: SessionRuntimeService): void {
  registry.register('session-runtime', 'listAvailableHarnesses', async () => service.listAvailableHarnesses());
  registry.register('session-runtime', 'createSession', (ctx, i) => service.createSession(ctx, i as CreateSessionInput));
  registry.register('session-runtime', 'getSession', (ctx, i) => service.getSession(ctx, i as { sessionId: string }));
  registry.register('session-runtime', 'updateSession', (ctx, i) => service.updateSession(ctx, i as UpdateSessionInput));
  registry.register('session-runtime', 'deleteSession', (ctx, i) =>
    service.deleteSession(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'archiveInactiveSessions', (ctx, i) =>
    service.archiveInactiveSessions(ctx, i as { olderThanDays: number }),
  );
  registry.register('session-runtime', 'listSessions', (ctx, i) =>
    service.listSessions(ctx, i as { limit?: number } | undefined),
  );
  registry.register('session-runtime', 'getSessionRunState', (ctx, i) =>
    service.getSessionRunState(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'getSessionStats', (ctx, i) =>
    service.getSessionStats(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'getWorkLedger', (ctx, i) =>
    service.getWorkLedger(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'compactSession', (ctx, i) =>
    service.compactSession(ctx, i as { sessionId: string; customInstructions?: string }),
  );
  registry.register('session-runtime', 'sendTurn', (ctx, i) =>
    service.sendTurn(
      ctx,
      i as {
        sessionId: string;
        prompt: string;
        attachments?: Array<{ name: string; mimeType: string; dataUrl?: string; textExcerpt?: string }>;
        dispatchEpoch?: number;
      },
    ),
  );
  registry.register('session-runtime', 'enqueueTurn', (ctx, i) =>
    service.enqueueTurn(
      ctx,
      i as { sessionId: string; prompt: string; attachments?: QueuedTurnAttachment[] },
    ),
  );
  registry.register('session-runtime', 'listQueuedTurns', (ctx, i) =>
    service.listQueuedTurns(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'updateQueuedTurn', (ctx, i) =>
    service.updateQueuedTurn(ctx, i as { queueItemId: string; prompt: string }),
  );
  registry.register('session-runtime', 'cancelQueuedTurn', (ctx, i) =>
    service.cancelQueuedTurn(ctx, i as { queueItemId: string }),
  );
  registry.register('session-runtime', 'promoteQueuedTurnToSteer', (ctx, i) =>
    service.promoteQueuedTurnToSteer(ctx, i as { queueItemId: string }),
  );
  registry.register('session-runtime', 'steerTurn', (ctx, i) =>
    service.steerTurn(ctx, i as { sessionId: string; message: string }),
  );
  registry.register('session-runtime', 'interruptTurn', (ctx, i) =>
    service.interruptTurn(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'idleReleaseSession', (ctx, i) =>
    service.idleReleaseSession(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'closeSession', (ctx, i) =>
    service.closeSession(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'switchHarnessHandover', (ctx, i) =>
    service.switchHarnessHandover(
      ctx,
      i as { sessionId: string; toHarness: RuntimeKind; toModelGroup?: string; worktreeBranch?: string },
    ),
  );
  registry.register('session-runtime', 'listCheckpoints', (ctx, i) =>
    service.listCheckpoints(ctx, i as { sessionId: string }),
  );
  registry.register('session-runtime', 'rewindToCheckpoint', (ctx, i) =>
    service.rewindToCheckpoint(
      ctx,
      i as { sessionId: string; checkpointId: string; restoreFiles?: boolean },
    ),
  );
  registry.register('session-runtime', 'appendEvent', (ctx, i) =>
    service.appendEvent(ctx, i as { sessionId: string; topic: string; data: unknown }),
  );
  registry.register('session-runtime', 'listEvents', (ctx, i) =>
    service.listEvents(ctx, i as { sessionId: string; afterSeq?: number }),
  );
  registry.register('session-runtime', 'searchEvents', (ctx, i) =>
    service.searchEvents(ctx, i as { query: string; sessionId?: string; limit?: number }),
  );
  registry.register('session-runtime', 'resolveApproval', (ctx, i) =>
    service.resolveApproval(
      ctx,
      i as { approvalId: string; decision: 'approved' | 'denied'; scope?: 'once' | 'session'; reason?: string },
    ),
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
  registry.register('session-runtime', 'listPendingQuestions', (ctx, i) =>
    service.listPendingQuestions(ctx, i as { sessionId?: string } | undefined),
  );
  registry.register('session-runtime', 'listRuntimeVersions', () => service.listRuntimeVersions());
  registry.register('session-runtime', 'setActiveRuntimeVersion', (_ctx, i) =>
    service.setActiveRuntimeVersion((i as { version: string }).version),
  );
  registry.register('session-runtime', 'rollbackRuntimeVersion', () => service.rollbackRuntimeVersion());
}
