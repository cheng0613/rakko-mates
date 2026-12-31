import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ID_PREFIXES, RakkoError, createPrefixedId, type WorkflowDslV1 } from '@rakko/contracts';
import {
  InMemoryEventBus,
  InProcessTransport,
  ServiceRegistry,
  createLogger,
  type StructuredLogger,
} from '@rakko/service-kit';
import {
  IdentityTeamRepository,
  SecretCipher,
  createIdentityTeamService,
  loadOrCreateLocalMasterKey,
  registerIdentityTeamEndpoints,
  type IdentityTeamService,
} from '@rakko/service-identity-team';
import {
  KnowledgeMemoryRepository,
  createKnowledgeMemoryService,
  registerKnowledgeMemoryEndpoints,
  type KnowledgeMemoryService,
} from '@rakko/service-knowledge-memory';
import {
  ModelGatewayRepository,
  createModelGatewayService,
  createOpenAiHttpExecutor,
  createOpenAiHttpStreamExecutor,
  registerModelGatewayEndpoints,
  type ModelGatewayService,
  type ProviderRouteSpec,
  type SemanticModelGroup,
  type UpstreamExecutor,
  type UpstreamStreamExecutor,
} from '@rakko/service-model-gateway';
import {
  PiRuntimeVersionManager,
  SessionRuntimeRepository,
  createSessionRuntimeService,
  registerSessionRuntimeEndpoints,
  type SessionRuntimeService,
} from '@rakko/service-session-runtime';
import {
  AppHostingRepository,
  createAppHostingService,
  registerAppHostingEndpoints,
  type AppHostingService,
} from '@rakko/service-app-hosting';
import {
  CuaSandboxRepository,
  PlaywrightBrowserDriver,
  createCuaSandboxService,
  registerCuaSandboxEndpoints,
  type CuaBrowserDriver,
  type CuaSandboxService,
} from '@rakko/service-cua-sandbox';
import {
  OrcaCoordinatorRepository,
  createOrcaCoordinatorService,
  registerOrcaCoordinatorEndpoints,
  type OrcaCoordinatorService,
} from '@rakko/service-orca-coordinator';
import {
  WorkflowOrchestratorRepository,
  createWorkflowOrchestratorService,
  registerWorkflowOrchestratorEndpoints,
  type WorkflowOrchestratorService,
} from '@rakko/service-workflow-orchestrator';
import {
  WorkspaceNodeRepository,
  createWorkspaceNodeService,
  registerWorkspaceNodeEndpoints,
  type WorkspaceNodeService,
} from '@rakko/service-workspace-node';
import { handleAppBridgeHttp, startAppSandboxServer, type SandboxServerHandle } from './app-sandbox-server.js';
import { SoloDatabase, type StoredSessionEvent } from './db.js';
import { runSoloBackup } from './ops-cli.js';
import {
  handleHealthzRoute,
  handleLocalApiAndStaticRoutes,
  handleRuntimeControlRoutes,
  handleScheduleWebhookRoute,
} from './routes/control-routes.js';
import { handleCopilotRoutes } from './routes/copilot-routes.js';
import { handleCuaRoutes } from './routes/cua-routes.js';
import {
  LOOPBACK_HOST_RE,
  isContainerCallbackRequest,
  isOriginAllowed,
  loadOrCreateLocalToken,
  sendJson,
} from './routes/http-utils.js';
import { handleKmRoutes } from './routes/km-routes.js';
import { handleOrcaRoutes } from './routes/orca-routes.js';
import { handleProxyRoute } from './routes/proxy-routes.js';
import {
  createOrcaRuntimeHooks,
  createProjectIdResolver,
  createSessionRuntimeOptions,
  registerCrossServiceBridges,
  registerSoloAppHostingEndpoints,
} from './runtime-hooks.js';
import { createWorkflowRuntimeHooks } from './workflow-runtime.js';
import { createWsHub } from './ws-handler.js';

export interface SoloDaemonOptions {
  dataDir?: string;
  dbPath?: string;
  port?: number;
  sandboxPort?: number;
  localAccessToken?: string;
  allowedOrigins?: string[];
  webDistDir?: string;
  logger?: StructuredLogger;
  modelRoutes?: Record<SemanticModelGroup, ProviderRouteSpec[]>;
  upstreamExecutor?: UpstreamExecutor;
  upstreamStreamExecutor?: UpstreamStreamExecutor;
  cuaDriver?: CuaBrowserDriver;
}

export interface SoloDaemonHandle {
  readonly port: number;
  readonly sandboxPort: number;
  readonly host: '127.0.0.1';
  readonly baseUrl: string;
  readonly sandboxOrigin: string;
  readonly wsUrl: string;
  readonly localAccessToken: string;
  readonly db: SoloDatabase;
  readonly identityTeam: IdentityTeamService;
  readonly modelGateway: ModelGatewayService;
  readonly knowledgeMemory: KnowledgeMemoryService;
  readonly workspaceNode: WorkspaceNodeService;
  readonly sessionRuntime: SessionRuntimeService;
  readonly orcaCoordinator: OrcaCoordinatorService;
  readonly workflowOrchestrator: WorkflowOrchestratorService;
  readonly appHosting: AppHostingService;
  readonly cuaSandbox: CuaSandboxService;
  readonly registry: ServiceRegistry;
  readonly transport: InProcessTransport;
  readonly eventBus: InMemoryEventBus;
  appendSessionEvent(sessionId: string, topic: string, data: unknown): StoredSessionEvent;
  close(): Promise<void>;
}

export async function createSoloDaemon(opts: SoloDaemonOptions = {}): Promise<SoloDaemonHandle> {
  const host = '127.0.0.1' as const;
  const logger = opts.logger ?? createLogger('solo-daemon', () => {});
  const dbPath = opts.dbPath ?? (opts.dataDir ? path.join(opts.dataDir, 'solo.sqlite') : ':memory:');
  const localAccessToken =
    opts.localAccessToken ??
    (opts.dataDir ? loadOrCreateLocalToken(opts.dataDir) : `rk_local_${crypto.randomBytes(24).toString('hex')}`);

  const db = new SoloDatabase(dbPath);
  const registry = new ServiceRegistry();
  const transport = new InProcessTransport({ registry, strictBoundary: true });
  const eventBus = new InMemoryEventBus();

  const identityRepo = new IdentityTeamRepository(db.db);
  const identityTeam = createIdentityTeamService({ repository: identityRepo, eventBus });
  registerIdentityTeamEndpoints(registry, identityTeam);

  const masterKey = opts.dataDir ? loadOrCreateLocalMasterKey(opts.dataDir) : crypto.randomBytes(32);
  const secretCipher = new SecretCipher(masterKey, 1);

  const modelGatewayRepo = new ModelGatewayRepository(db.db);
  const modelGateway = createModelGatewayService({
    repository: modelGatewayRepo,
    eventBus,
    secretCipher,
    ...(opts.modelRoutes ? { routes: opts.modelRoutes } : {}),
    upstreamExecutor: opts.upstreamExecutor ?? createOpenAiHttpExecutor(),
    upstreamStreamExecutor: opts.upstreamStreamExecutor ?? createOpenAiHttpStreamExecutor(),
  });
  registerModelGatewayEndpoints(registry, modelGateway);

  let workflowOrchestratorRef: WorkflowOrchestratorService | null = null;
  let orcaCoordinatorRef: OrcaCoordinatorService | null = null;
  let sandboxHandle: SandboxServerHandle | null = null;
  let activeBaseUrl = '';

  const knowledgeMemoryRepo = new KnowledgeMemoryRepository(db.db);
  const knowledgeMemory = createKnowledgeMemoryService({
    repository: knowledgeMemoryRepo,
    secretCipher,
    ...(opts.dataDir ? { memoryRootDir: path.join(opts.dataDir, 'memory') } : {}),
    ...(opts.dataDir ? { assetsRootDir: path.join(opts.dataDir, 'project-assets') } : {}),
    eventBus,
    fastSummarize: async (ctx, input) => {
      const res = await modelGateway.complete(ctx, {
        modelGroup: 'fast',
        request: {
          model: 'fast',
          system: input.systemPrompt,
          messages: [{ role: 'user', content: input.userPrompt }],
          ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}),
        },
      });
      return res.response.text;
    },
    onScheduleFire: async (ctx, sched, payload) => {
      const cfg = sched.actionConfig;
      if (sched.actionKind === 'run_workflow' && workflowOrchestratorRef) {
        const slugOrId = String(cfg.workflowSlug ?? cfg.slugOrId ?? '');
        if (!slugOrId) throw new RakkoError('INVALID_PARAMS', 'Schedule actionConfig requires workflowSlug');
        const res = await workflowOrchestratorRef.startRun(ctx, {
          slugOrId,
          inputs: {
            ...(cfg.inputs && typeof cfg.inputs === 'object' ? (cfg.inputs as Record<string, unknown>) : {}),
            ...(payload.webhookPayload !== undefined ? { webhookPayload: payload.webhookPayload } : {}),
            fireKey: payload.fireKey,
          },
          ...(typeof cfg.projectId === 'string' ? { projectId: cfg.projectId } : {}),
          ...(typeof cfg.workingDir === 'string' ? { workingDir: cfg.workingDir } : {}),
        });
        return `workflowRun=${res.run.id} (${res.run.status})`;
      }
      if (sched.actionKind === 'create_session') {
        const prompt = String(cfg.prompt ?? `Scheduled run: ${sched.name}`);
        const s = await sessionRuntime.createSession(ctx, {
          title: sched.name,
          workingDir: typeof cfg.workingDir === 'string' ? cfg.workingDir : '.',
          ...(typeof cfg.projectId === 'string' ? { projectId: cfg.projectId } : {}),
        });
        void sessionRuntime.sendTurn(ctx, { sessionId: s.id, prompt }).catch(() => {});
        return `session=${s.id}`;
      }
      return `scheduled:${sched.actionKind}`;
    },
  });
  registerKnowledgeMemoryEndpoints(registry, knowledgeMemory);

  // Initialize PiRuntimeVersionManager early so both workspace-node (Docker mounts) and session-runtime share the same managed runtime.
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const piUserRoot = opts.dataDir
    ? path.join(opts.dataDir, 'runtimes', 'pi')
    : path.join(os.tmpdir(), `rakko-pi-runtime-${process.pid}`);
  const piRuntimeManager = new PiRuntimeVersionManager({
    bundledManifestPath: path.join(repoRoot, 'tools', 'runtimes', 'pi', 'manifest.json'),
    bundledVersionsRoot: path.join(repoRoot, '.runtime-cache', 'pi'),
    userRuntimeRoot: piUserRoot,
  });

  const worktreesRoot = opts.dataDir ? path.join(opts.dataDir, 'worktrees') : path.join(os.tmpdir(), 'rakko-worktrees');
  const workspaceNodeRepo = new WorkspaceNodeRepository(db.db);
  const workspaceNode = createWorkspaceNodeService({
    repository: workspaceNodeRepo,
    worktreesRoot,
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    piRuntimeRootResolver: () => {
      try {
        return piRuntimeManager.resolve().installRoot;
      } catch {
        return null;
      }
    },
  });
  registerWorkspaceNodeEndpoints(registry, workspaceNode);
  registry.register('workspace-node', 'runBackup', async () => {
    if (!opts.dataDir) {
      throw new RakkoError('INVALID_PARAMS', 'Backup is only available when running with a persistent dataDir');
    }
    return runSoloBackup({ dataDir: opts.dataDir });
  });

  const appArtifactsRoot = opts.dataDir
    ? path.join(opts.dataDir, 'artifacts')
    : path.join(os.tmpdir(), `rakko-artifacts-${process.pid}-${Date.now()}`);
  const appDataRoot = opts.dataDir
    ? path.join(opts.dataDir, 'app-data')
    : path.join(os.tmpdir(), `rakko-appdata-${process.pid}-${Date.now()}`);
  const appSpacesRoot = opts.dataDir
    ? path.join(opts.dataDir, 'spaces')
    : path.join(os.tmpdir(), `rakko-spaces-${process.pid}-${Date.now()}`);
  const appHostingRepo = new AppHostingRepository(db.db);
  const appHosting = createAppHostingService({
    repository: appHostingRepo,
    artifactsRoot: appArtifactsRoot,
    appDataRoot,
    spacesRoot: appSpacesRoot,
    secretCipher,
    eventBus,
  });
  registerAppHostingEndpoints(registry, appHosting);
  registerSoloAppHostingEndpoints({
    registry,
    appHosting,
    modelGateway,
    knowledgeMemory,
    getSandboxHandle: () => sandboxHandle,
    getBaseUrl: () => activeBaseUrl,
    getWorkflowOrchestrator: () => workflowOrchestratorRef,
  });

  // Automatically mirror app lifecycle events into immutable audit logs via EventBus
  eventBus.subscribe('app.release.published', async (ev) => {
    await identityTeam.appendAuditLog(db.createRequestContext(ev.traceId), {
      action: 'app.release.published',
      resourceType: 'hosted_app',
      resourceId: ev.aggregateId,
      metadata: ev.payload as Record<string, unknown>,
    });
  });
  eventBus.subscribe('app.suspended', async (ev) => {
    await identityTeam.appendAuditLog(db.createRequestContext(ev.traceId), {
      action: 'app.suspended',
      resourceType: 'hosted_app',
      resourceId: ev.aggregateId,
      metadata: ev.payload as Record<string, unknown>,
    });
  });

  const wsHub = createWsHub();
  const copilotDraftBySession = new Map<string, WorkflowDslV1>();
  const resolveProjectIdForSession = createProjectIdResolver(workspaceNode);

  // Stage B3-01: Lightweight browser_cdp CUA verification service (9th autonomous service)
  const cuaRepo = new CuaSandboxRepository(db.db);
  const cuaSandbox = createCuaSandboxService({
    repository: cuaRepo,
    driver: opts.cuaDriver ?? new PlaywrightBrowserDriver(),
    eventBus,
  });
  registerCuaSandboxEndpoints(registry, cuaSandbox);
  eventBus.subscribe('cua.timeline.step', async (ev) => {
    const payload = ev.payload as { cuaSessionId?: string };
    if (payload.cuaSessionId) {
      wsHub.emitCuaSessionEvent(payload.cuaSessionId, ev.topic, ev.payload);
    }
  });
  eventBus.subscribe('cua.takeover.requested', async (ev) => {
    const payload = ev.payload as { cuaSessionId?: string };
    if (payload.cuaSessionId) {
      wsHub.emitCuaSessionEvent(payload.cuaSessionId, ev.topic, ev.payload);
    }
  });

  const sessionRuntimeRepo = new SessionRuntimeRepository(db.db);
  const sessionRuntime = createSessionRuntimeService(
    createSessionRuntimeOptions({
      db,
      eventBus,
      repository: sessionRuntimeRepo,
      piRuntimeManager,
      piUserRoot,
      identityTeam,
      modelGateway,
      knowledgeMemory,
      workspaceNode,
      wsHub,
      resolveProjectIdForSession,
      getBaseUrl: () => activeBaseUrl,
      getOrcaCoordinator: () => orcaCoordinatorRef,
      getWorkflowOrchestrator: () => workflowOrchestratorRef,
    }),
  );
  await sessionRuntime.reconcileOrphanSessions(new Set());
  registerSessionRuntimeEndpoints(registry, sessionRuntime);

  // Stage B1: Cindy-aligned Orca multi-agent coordinator (wired cleanly via runtime callbacks, zero cross-service imports)
  const orcaRepo = new OrcaCoordinatorRepository(db.db);
  const orcaCoordinator = createOrcaCoordinatorService({
    repository: orcaRepo,
    eventBus,
    onTeamStreamEvent: (teamId, topic, data) => wsHub.emitOrcaTeamEvent(teamId, topic, data),
    runtime: createOrcaRuntimeHooks({ sessionRuntime, workspaceNode }),
  });
  orcaCoordinatorRef = orcaCoordinator;
  registerOrcaCoordinatorEndpoints(registry, orcaCoordinator);

  // Stage B2-01: LoopForge-style Workflow Orchestrator wired via runtime hooks + OrchestrationBridgePort
  const workflowRepo = new WorkflowOrchestratorRepository(db.db);
  const workflowOrchestrator = createWorkflowOrchestratorService({
    repository: workflowRepo,
    eventBus,
    onRunStreamEvent: (runId, topic, data) => wsHub.emitWorkflowRunEvent(runId, topic, data),
    runtime: createWorkflowRuntimeHooks({
      identityTeam,
      modelGateway,
      knowledgeMemory,
      workspaceNode,
      sessionRuntime,
      orcaCoordinator,
      appHosting,
      cuaSandbox,
      getSandboxOrigin: () => sandboxHandle?.origin,
      getBaseUrl: () => activeBaseUrl,
    }),
  });
  workflowOrchestratorRef = workflowOrchestrator;
  registerWorkflowOrchestratorEndpoints(registry, workflowOrchestrator);

  registerCrossServiceBridges({
    db,
    registry,
    eventBus,
    knowledgeMemory,
    sessionRuntime,
    orcaCoordinator,
    workflowOrchestrator,
    resolveProjectIdForSession,
  });

  const appendSessionEvent = (sessionId: string, topic: string, data: unknown): StoredSessionEvent => {
    const stored = db.appendSessionEvent(sessionId, topic, data);
    wsHub.emitSessionEventToSubscribers(stored);
    return stored;
  };

  registry.register(
    'model-gateway',
    'streamToSession',
    async (
      ctx,
      input: {
        sessionId: string;
        modelGroup: SemanticModelGroup;
        messages: Array<{ role: 'user' | 'assistant'; content: string }>;
      },
    ) => {
      const res = await modelGateway.stream(
        ctx,
        {
          sessionId: input.sessionId,
          modelGroup: input.modelGroup,
          request: { model: input.modelGroup, messages: input.messages, stream: true },
        },
        (chunk) => {
          if (chunk.kind === 'text_delta' || chunk.kind === 'thinking_delta') {
            wsHub.emitEphemeralSessionDelta(input.sessionId, chunk);
          }
        },
      );
      const stored = appendSessionEvent(input.sessionId, 'session.event.appended', {
        role: 'assistant',
        model: res.model,
        text: res.text,
        ...(res.thinking ? { thinking: res.thinking } : {}),
        costMicros: res.costMicros,
      });
      return { seq: stored.seq, text: res.text, model: res.model, costMicros: res.costMicros };
    },
  );

  const server = http.createServer((req, res) => {
    const reqHost = req.headers.host ?? '';
    const pathnameOnly = (req.url ?? '/').split('?')[0] ?? '/';
    const isLoopbackHost = LOOPBACK_HOST_RE.test(reqHost);
    const isContainerCallback = isContainerCallbackRequest(req, reqHost, pathnameOnly);

    if (!isLoopbackHost && !isContainerCallback) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Invalid Host header' } });
      return;
    }

    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, opts.allowedOrigins)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('vary', 'Origin');
    } else if (origin) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Origin rejected' } });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${reqHost}`);

    if (handleHealthzRoute(req, res, url, db)) return;
    if (handleProxyRoute(req, res, url, { db, modelGateway })) return;
    if (
      handleRuntimeControlRoutes(req, res, url, {
        db,
        modelGateway,
        sessionRuntime,
        appHosting,
        getSandboxOrigin: () => sandboxHandle?.origin ?? '',
      })
    ) {
      return;
    }
    if (
      handleKmRoutes(req, res, url, {
        db,
        identityTeam,
        knowledgeMemory,
        modelGateway,
        orcaCoordinator,
        sessionRuntime,
        resolveProjectIdForSession,
      })
    ) {
      return;
    }
    if (
      handleOrcaRoutes(req, res, url, {
        db,
        modelGateway,
        orcaCoordinator,
        sessionRuntime,
        resolveProjectIdForSession,
      })
    ) {
      return;
    }
    if (
      handleCopilotRoutes(req, res, url, {
        db,
        identityTeam,
        knowledgeMemory,
        modelGateway,
        sessionRuntime,
        workflowOrchestrator,
        appHosting,
        copilotDraftBySession,
        resolveProjectIdForSession,
      })
    ) {
      return;
    }
    if (handleCuaRoutes(req, res, url, { db, modelGateway, cuaSandbox })) {
      return;
    }
    if (
      sandboxHandle &&
      handleAppBridgeHttp(req, res, url, {
        appHosting,
        modelGateway,
        knowledgeMemory,
        workflowOrchestrator,
        sandboxOrigin: sandboxHandle.origin,
      })
    ) {
      return;
    }
    if (handleScheduleWebhookRoute(req, res, url, { db, knowledgeMemory })) return;
    if (
      handleLocalApiAndStaticRoutes(req, res, url, {
        db,
        localAccessToken,
        ...(opts.webDistDir ? { webDistDir: opts.webDistDir } : {}),
      })
    ) {
      return;
    }

    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  wsHub.attach(server, {
    db,
    transport,
    workspaceNode,
    orcaCoordinator,
    workflowOrchestrator,
    cuaSandbox,
    logger,
    localAccessToken,
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  activeBaseUrl = `http://${host}:${port}`;
  sandboxHandle = await startAppSandboxServer({
    appHosting,
    mainWorkbenchOrigin: activeBaseUrl,
    appBridgeOrigin: activeBaseUrl,
    port: opts.sandboxPort ?? (opts.port === 0 || opts.port === undefined ? 0 : port + 1),
    host,
  });

  let autoArchiveTimer: ReturnType<typeof setInterval> | null = null;
  if (opts.dataDir) {
    void workspaceNode.ensureDefaultStorageDirs(db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent)));
    knowledgeMemory.startSchedulerLoop(() => db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent)), 15_000);
    const runAutoArchiveSweep = async () => {
      try {
        const ctx = db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent));
        const ov = await workspaceNode.getStorageOverview(ctx);
        if (ov.autoArchiveAfterDays > 0) {
          await sessionRuntime.archiveInactiveSessions(ctx, { olderThanDays: ov.autoArchiveAfterDays });
        }
      } catch {
        // Ignore transient sweep errors
      }
    };
    void runAutoArchiveSweep();
    autoArchiveTimer = setInterval(() => void runAutoArchiveSweep(), 60 * 60 * 1000);
    autoArchiveTimer.unref();
  }
  logger.info('Solo daemon started', { host, port, sandboxPort: sandboxHandle.port, dbPath });

  return {
    port,
    sandboxPort: sandboxHandle.port,
    host,
    baseUrl: `http://${host}:${port}`,
    sandboxOrigin: sandboxHandle.origin,
    wsUrl: `ws://${host}:${port}/ws`,
    localAccessToken,
    db,
    identityTeam,
    modelGateway,
    knowledgeMemory,
    workspaceNode,
    sessionRuntime,
    orcaCoordinator,
    workflowOrchestrator,
    appHosting,
    cuaSandbox,
    registry,
    transport,
    eventBus,
    appendSessionEvent,
    async close() {
      if (autoArchiveTimer) {
        clearInterval(autoArchiveTimer);
        autoArchiveTimer = null;
      }
      knowledgeMemory.stopSchedulerLoop();
      await wsHub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (sandboxHandle) await sandboxHandle.close();
      await orcaCoordinator.close();
      await sessionRuntime.close();
      await workspaceNode.close();
      await appHosting.close();
      await cuaSandbox.close();
      db.close();
    },
  };
}
