import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ClientWsFrameSchema,
  ID_PREFIXES,
  MissingTeammateDraftSchema,
  RakkoError,
  WorkflowDslV1Schema,
  createPrefixedId,
  toRakkoError,
  type ExternalWikiRef,
  type MissingTeammateDraft,
  type RuntimeKind,
  type ServerWsFrame,
  type ServiceName,
  type StreamChannel,
  type WorkflowDslV1,
} from '@rakko/contracts';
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
  calculateCostMicros,
  createModelGatewayService,
  createOpenAiHttpExecutor,
  createOpenAiHttpStreamExecutor,
  decodeSseChunk,
  encodeOpenAiSseChunk,
  registerModelGatewayEndpoints,
  translateOpenAiChatRequestForProtocol,
  type CanonicalUsage,
  type ModelGatewayService,
  type ProviderRouteSpec,
  type SemanticModelGroup,
  type UpstreamExecutor,
  type UpstreamStreamExecutor,
} from '@rakko/service-model-gateway';
import {
  FakeHarnessAdapter,
  PiAdapter,
  PiRuntimeVersionManager,
  SessionRuntimeRepository,
  createAcpAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpenCodeAdapter,
  createSessionRuntimeService,
  registerSessionRuntimeEndpoints,
  type AgentAdapter,
  type SessionRuntimeService,
} from '@rakko/service-session-runtime';
import {
  AppHostingRepository,
  createAppHostingService,
  createDemoNotesAppBundle,
  registerAppHostingEndpoints,
  type AppHostingService,
} from '@rakko/service-app-hosting';
import {
  OrcaCoordinatorRepository,
  createOrcaCoordinatorService,
  registerOrcaCoordinatorEndpoints,
  type OrcaCoordinatorService,
} from '@rakko/service-orca-coordinator';
import {
  WorkflowOrchestratorRepository,
  computeAutoLayoutPositions,
  createWorkflowOrchestratorService,
  mergeCapabilityOverlay,
  registerWorkflowOrchestratorEndpoints,
  type WorkflowOrchestratorService,
} from '@rakko/service-workflow-orchestrator';
import {
  CONTAINER_AGENT_DIR,
  CONTAINER_PI_ROOT,
  CONTAINER_WORKSPACE_DIR,
  WorkspaceNodeRepository,
  createWorkspaceNodeService,
  registerWorkspaceNodeEndpoints,
  type WorkspaceNodeService,
} from '@rakko/service-workspace-node';
import {
  executeAppBridgeMethod,
  handleAppBridgeHttp,
  startAppSandboxServer,
  type SandboxServerHandle,
} from './app-sandbox-server.js';
import { SoloDatabase, type StoredSessionEvent } from './db.js';
import { runSoloBackup } from './ops-cli.js';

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
  readonly registry: ServiceRegistry;
  readonly transport: InProcessTransport;
  readonly eventBus: InMemoryEventBus;
  appendSessionEvent(sessionId: string, topic: string, data: unknown): StoredSessionEvent;
  close(): Promise<void>;
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const DOCKER_HOST_RE = /^host\.docker\.internal(?::\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const CONTAINER_CALLBACK_PATHS = new Set([
  '/proxy/v1/chat/completions',
  '/policy/check',
  '/api/runtime/question',
  '/api/forge/validate',
  '/api/forge/pack-draft',
  '/api/km/memory/read',
  '/api/km/memory/search',
  '/api/km/memory/write',
  '/api/km/memory/delete',
  '/api/km/memory/consolidate',
  '/api/km/skills/load',
  '/api/km/mcp/list-tools',
  '/api/km/mcp/describe-tool',
  '/api/km/mcp/call-tool',
  '/api/km/kb/search',
  '/api/km/assets/list',
  '/api/km/assets/get',
  '/api/km/assets/put',
  '/api/km/context/list',
  '/api/km/context/locate',
  '/api/km/wiki/read',
  '/api/km/wiki/history',
  '/api/km/wiki/diff',
  '/api/km/wiki/neighbors',
  '/api/km/wiki/write',
  '/api/km/wiki/search',
  '/api/km/wiki/lint',
  '/api/km/wiki/ingest',
  '/api/copilot/teammates/list',
  '/api/copilot/teammates/create',
  '/api/copilot/workflow/get',
  '/api/copilot/workflow/apply-draft',
  '/api/copilot/workflow/test-run',
]);

function loadOrCreateLocalToken(dataDir: string): string {
  const tokenPath = path.join(dataDir, 'local_access_token');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const token = `rk_local_${crypto.randomBytes(24).toString('hex')}`;
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  return token;
}

function isOriginAllowed(origin: string | undefined, allowlist?: string[]): boolean {
  // Non-browser local CLI/test clients omit Origin; browser requests must match loopback or explicit allowlist.
  if (!origin) return true;
  if (allowlist && allowlist.includes(origin)) return true;
  return LOOPBACK_ORIGIN_RE.test(origin);
}

function timingSafeTokenMatch(provided: string | null | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractCookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'rakko_solo_token') return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

function extractRequestToken(req: http.IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice('Bearer '.length);
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken;
  return extractCookieToken(req.headers.cookie) ?? null;
}

function sendFrame(ws: WebSocket, frame: ServerWsFrame): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(frame));
  }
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

  let sandboxHandle: SandboxServerHandle | null = null;
  let activeBaseUrl = '';

  registry.register('app-hosting', 'getRuntimeConfig', async () => ({
    sandboxOrigin: sandboxHandle?.origin ?? '',
    sandboxPort: sandboxHandle?.port ?? 0,
    bridgeOrigin: activeBaseUrl,
  }));

  registry.register('app-hosting', 'installDemoApp', async (ctx, raw) => {
    const input = (raw ?? {}) as { version?: string; escalatePermissions?: boolean; channel?: 'draft' | 'beta' | 'stable' };
    const version = input.version ?? '1.0.0';
    const demo = createDemoNotesAppBundle(version, Boolean(input.escalatePermissions));
    const existingApp = appHosting.repository.getAppBySlug(ctx.workspaceId, demo.manifest.slug);
    const existingRel = existingApp ? appHosting.repository.getReleaseByVersion(existingApp.id, version) : null;
    const packed = existingRel
      ? { app: existingApp!, release: existingRel }
      : await appHosting.packRelease(ctx, {
          manifest: demo.manifest,
          files: demo.files,
          channel: input.channel ?? 'stable',
          changelog: input.escalatePermissions
            ? 'v1.1.0: 新增 expert 模型档位与 api.github.com 外网权限（用于演示 8 维权限扩容复审）'
            : '内置零构建示范微应用初始版本',
        });
    const install =
      !input.escalatePermissions
        ? await appHosting.installApp(ctx, {
            appId: packed.app.id,
            version: packed.release.version,
            channel: input.channel ?? 'stable',
            pinnedToSidebar: true,
          })
        : appHosting.repository.getInstallForUserApp(ctx.workspaceId, ctx.actorUserId, packed.app.id);
    return { app: packed.app, release: packed.release, install };
  });

  registry.register('app-hosting', 'bridgeInvoke', async (ctx, raw) => {
    const input = raw as {
      appId: string;
      releaseId: string;
      surface?: 'sidebar' | 'chat-card';
      method: string;
      payload?: Record<string, unknown>;
    };
    const install = appHosting.repository.getInstallForUserApp(ctx.workspaceId, ctx.actorUserId, input.appId);
    if (!install) {
      throw new RakkoError('FORBIDDEN', `App "${input.appId}" is not installed for current user`);
    }
    const app = appHosting.repository.getAppById(input.appId);
    if (!app || app.status === 'suspended') {
      throw new RakkoError('FORBIDDEN', 'Hosted app is suspended');
    }
    const { payload } = appHosting.issueCapabilityToken({
      appId: input.appId,
      releaseId: input.releaseId,
      orgId: ctx.orgId,
      workspaceId: ctx.workspaceId,
      userId: ctx.actorUserId,
      surface: input.surface ?? 'sidebar',
      approvedCapabilities: install.approvedCapabilities,
      ttlMs: 30_000,
    });
    return executeAppBridgeMethod(
      {
        appHosting,
        modelGateway,
        knowledgeMemory,
        ...(workflowOrchestratorRef ? { workflowOrchestrator: workflowOrchestratorRef } : {}),
      },
      ctx,
      payload,
      input.method,
      input.payload ?? {},
    );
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

  const clientSubs = new Map<WebSocket, Map<string, StreamChannel>>();

  const emitSessionEventToSubscribers = (stored: StoredSessionEvent) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'session' && channel.sessionId === stored.sessionId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic: stored.topic,
            seq: stored.seq,
            data: stored.data,
          });
        }
      }
    }
  };

  const emitSessionTopic = (sessionId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'session' && channel.sessionId === sessionId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const emitEphemeralSessionDelta = (sessionId: string, data: unknown) => {
    emitSessionTopic(sessionId, 'session.delta', data);
  };

  const emitOrcaTeamEvent = (teamId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'orca_team' && channel.teamId === teamId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const emitWorkflowRunEvent = (runId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'workflow_run' && channel.runId === runId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  let orcaCoordinatorRef: OrcaCoordinatorService | null = null;
  const copilotDraftBySession = new Map<string, WorkflowDslV1>();

  // Register managed Pi via PiRuntimeVersionManager (resolved from module root, never cwd-dependent) + multi-harness adapters.
  let resolvedPi: ReturnType<PiRuntimeVersionManager['resolve']> | null = null;
  try {
    resolvedPi = piRuntimeManager.resolve();
  } catch {
    resolvedPi = null;
  }
  const piAdapter: AgentAdapter = resolvedPi
    ? new PiAdapter({
        resolveCliPath: () => piRuntimeManager.resolve().cliPath,
        agentHomesRoot: path.join(piUserRoot, 'agent-homes'),
      })
    : new FakeHarnessAdapter({ kind: 'pi' });

  const sessionAdapters: Partial<Record<RuntimeKind, AgentAdapter>> = {
    pi: piAdapter,
    opencode: createOpenCodeAdapter(),
    'claude-code': createClaudeCodeAdapter(),
    codex: createCodexAdapter(),
    acp: createAcpAdapter(),
  };

  const resolveProjectIdForSession = async (
    ctx: ReturnType<SoloDatabase['createRequestContext']>,
    session: { projectId?: string; workingDir?: string } | null,
  ): Promise<string | undefined> => {
    if (session?.projectId) return session.projectId;
    if (!session?.workingDir) return undefined;
    const projs = await workspaceNode.listProjects(ctx).catch(() => []);
    const normWd = path.resolve(session.workingDir).toLowerCase();
    return projs.find((p) => {
      const normRoot = path.resolve(p.rootPath).toLowerCase();
      return normWd === normRoot || normWd.startsWith(`${normRoot}${path.sep}`);
    })?.id;
  };

  const sessionRuntimeRepo = new SessionRuntimeRepository(db.db);
  const sessionRuntime = createSessionRuntimeService({
    repository: sessionRuntimeRepo,
    adapters: sessionAdapters,
    runtimeManager: piRuntimeManager,
    managedPiInstalled: Boolean(resolvedPi),
    ...(resolvedPi ? { managedPiVersion: resolvedPi.version } : {}),
    materializeWorkspace: async (ctx, req) => {
      const prepared = await workspaceNode.prepareWorkspaceRun(ctx, {
        ...(req.projectId ? { projectId: req.projectId } : {}),
        workingDir: req.workingDir,
        driver: req.driver,
        useWorktree: true,
        ...(req.baseRef ? { baseRef: req.baseRef } : {}),
        ...(req.workerLabel ? { workerLabel: req.workerLabel } : {}),
      });
      return {
        workingDir: prepared.workingDir,
        ...(prepared.worktreeId ? { worktreeId: prepared.worktreeId } : {}),
        ...(prepared.branch ? { branch: prepared.branch } : {}),
        ...(prepared.containerId ? { containerId: prepared.containerId } : {}),
        ...(prepared.containerAgentDir ? { containerAgentDir: prepared.containerAgentDir } : {}),
      };
    },
    resolveRuntimeBindings: async (ctx, session) => {
      const { sessionToken } = await modelGateway.issueSessionToken(ctx, {
        sessionId: session.id,
        allowedGroups: ['fast', 'standard', 'expert', 'vision-cua'],
        ttlMs: 60 * 60 * 1000,
      });

      const orcaBinding = orcaCoordinatorRef?.getBindingForSession(session.id) ?? null;

      if (session.workspaceDriver === 'docker_sandbox') {
        const wt = session.worktreeId
          ? await workspaceNode.getWorktree(ctx, { worktreeId: session.worktreeId })
          : null;
        const containerId = session.sandboxContainerId ?? wt?.containerId;
        const hostAgentDir = session.sandboxAgentDir ?? wt?.containerAgentDir;
        if (!containerId || !hostAgentDir) {
          throw new RakkoError(
            'NODE_OFFLINE',
            `Session "${session.id}" requires Docker sandbox container, but no running container binding was found (fail-closed).`,
          );
        }
        const manifest = piRuntimeManager.readBundledManifest();
        const containerBaseUrl = activeBaseUrl.replace('://127.0.0.1:', '://host.docker.internal:');
        return {
          proxyAuth: { baseUrl: `${containerBaseUrl}/proxy/v1`, sessionToken },
          policyEndpointUrl: `${containerBaseUrl}/policy/check`,
          forgeEndpointUrl: `${containerBaseUrl}/api/forge`,
          questionEndpointUrl: `${containerBaseUrl}/api/runtime/question`,
          kmEndpointUrl: `${containerBaseUrl}/api/km`,
          orcaEndpointUrl: `${containerBaseUrl}/api/orca`,
          ...(orcaBinding ? { orcaRole: orcaBinding.orcaRole } : {}),
          ...(session.sessionKind === 'flow_copilot' ? { copilotEndpointUrl: `${containerBaseUrl}/api/copilot` } : {}),
          dockerSandbox: {
            containerId,
            hostAgentDir,
            containerWorkspaceDir: CONTAINER_WORKSPACE_DIR,
            containerAgentDir: CONTAINER_AGENT_DIR,
            containerPiCliPath: `${CONTAINER_PI_ROOT}/node_modules/${manifest.package}/${manifest.cliEntry}`,
          },
        };
      }

      return {
        proxyAuth: { baseUrl: `${activeBaseUrl}/proxy/v1`, sessionToken },
        policyEndpointUrl: `${activeBaseUrl}/policy/check`,
        forgeEndpointUrl: `${activeBaseUrl}/api/forge`,
        questionEndpointUrl: `${activeBaseUrl}/api/runtime/question`,
        kmEndpointUrl: `${activeBaseUrl}/api/km`,
        orcaEndpointUrl: `${activeBaseUrl}/api/orca`,
        ...(orcaBinding ? { orcaRole: orcaBinding.orcaRole } : {}),
        ...(session.sessionKind === 'flow_copilot' ? { copilotEndpointUrl: `${activeBaseUrl}/api/copilot` } : {}),
      };
    },
    resolveContextAppendix: async (ctx, session) => {
      const projectId = await resolveProjectIdForSession(ctx, session);
      const teammate = session.teammateSlug
        ? await identityTeam.getTeammate(ctx, { slugOrId: session.teammateSlug }).catch(() => null)
        : null;
      const mergedCaps =
        teammate || session.capabilityOverlay
          ? mergeCapabilityOverlay(
              teammate
                ? {
                    boundSkills: teammate.boundSkills,
                    allowedMcpTools: teammate.allowedMcpTools,
                    boundPlugins: teammate.boundPlugins,
                    permissionMode: teammate.permissionMode,
                    worktreeMode: teammate.worktreeMode,
                    primaryRoute: teammate.modelPolicy.primaryRoute,
                  }
                : null,
              session.capabilityOverlay ?? null,
            )
          : null;
      const kmAppendix = await knowledgeMemory.buildPromptEcosystemAppendix(ctx, {
        workingDir: session.workingDir,
        ...(projectId ? { projectId } : {}),
        ...(mergedCaps && mergedCaps.effectiveSkills.length > 0 ? { boundSkills: mergedCaps.effectiveSkills } : {}),
        ...(mergedCaps ? { allowedMcpTools: mergedCaps.effectiveMcpTools } : {}),
        ...(mergedCaps && mergedCaps.effectivePlugins.length > 0 ? { boundPlugins: mergedCaps.effectivePlugins } : {}),
        ...(session.contextSnapshotId ? { contextSnapshotId: session.contextSnapshotId } : {}),
        ...(teammate ? { readProjectMemory: teammate.readProjectMemory } : {}),
        ...(teammate?.dedicatedMemoryScope ? { teammateId: teammate.dedicatedMemoryScope } : {}),
      });
      const orcaAppendix = orcaCoordinatorRef?.getPromptAppendixForSession(session.id) ?? '';
      const teammateCrossWikiBlock =
        teammate && teammate.externalWikiRefs && teammate.externalWikiRefs.length > 0
          ? (
              await knowledgeMemory
                .wikiReadCrossProject(ctx, { refs: teammate.externalWikiRefs, maxChars: 6000 })
                .catch(() => ({ promptBlock: '' }))
            ).promptBlock
          : '';
      const teammateAppendix =
        teammate || mergedCaps?.promptAppendix
          ? [
              teammate
                ? `[Active Teammate Identity: ${teammate.displayName} (@${teammate.slug}, role=${teammate.roleCategory})]`
                : '',
              teammate?.personaPrompt.trim() ?? '',
              mergedCaps?.promptAppendix ? `[Node-Specific Instructions]\n${mergedCaps.promptAppendix}` : '',
              teammate && teammate.wikiWritePaths.length > 0
                ? `Allowed Project Wiki write paths: ${teammate.wikiWritePaths.join(', ')}`
                : '',
              teammateCrossWikiBlock,
            ]
              .filter(Boolean)
              .join('\n')
          : '';
      let copilotAppendix = '';
      if (session.sessionKind === 'flow_copilot') {
        const allTms = await identityTeam.listTeammates(ctx).catch(() => []);
        const bound = projectId ? await identityTeam.listProjectTeammates(ctx, { projectId }).catch(() => []) : [];
        const boundSlugs = new Set(bound.map((b) => b.teammate.slug));
        const projWfs = workflowOrchestratorRef
          ? await workflowOrchestratorRef
              .listWorkflows(ctx, { ...(projectId ? { projectId, includeGlobal: true } : {}) })
              .catch(() => [])
          : [];
        copilotAppendix = [
          '[Rakko Flow Copilot — System SOP Architect]',
          'You are the built-in Flow Copilot embedded on the right side of the SOP Canvas.',
          'Core rules:',
          '1. REUSE FIRST: Before designing nodes or creating any teammate, ALWAYS call copilot_list_teammates(...) AND copilot_list_workflows(...) to reuse existing AI/Human teammates and verified sub-workflows.',
          '2. Every functional node is a teammate or reusable sub-workflow: use type="teammate_agent" (with config.teammateSlug, config.contextMode="resume_on_rework", and optional config.capabilityOverlay.{extraSkills,extraMcpTools,extraPlugins} from copilot_list_capabilities), type="sub_workflow" (with config.workflowSlug) to embed completed SOPs, and type="human_gate" (with config.approverTeammateSlugs=[slug]) for Human approvers.',
          '3. If a required capability/approver has NO matching teammate: prefer including a structured draft in missingTeammates when calling copilot_apply_workflow_draft so the user can confirm creating it (or pick an existing teammate); only call copilot_create_teammate directly when the user explicitly asks you to create one immediately.',
          '4. Call copilot_apply_workflow_draft({ summary, dsl, reusedTeammateSlugs, createdTeammateSlugs, missingTeammates }) to push a valid WorkflowDslV1 (apiVersion="rakko.dev/v1", kind="Workflow", metadata.slug lowercase-hyphen, optional contextPolicy) directly onto the user canvas. If the user attached images (wireframes/diagrams/screenshots), inspect them carefully to infer nodes and handoffs.',
          '5. When the user wants to test the flow, call copilot_trigger_test_run(...) and inspect any failed step to help fix it before saving/publishing.',
          '6. Keep project docs synced in the shared Project LLM Wiki using project_context_locate / wiki_read / wiki_write when appropriate.',
          allTms.length > 0
            ? `Available Teammates (${allTms.length}): ${allTms
                .slice(0, 20)
                .map((t) => `@${t.slug}(${t.displayName}, kind=${t.kind}, role=${t.roleCategory}${boundSlugs.has(t.slug) ? ', in-project' : ''})`)
                .join('; ')}`
            : 'Available Teammates: none yet — create teammates via copilot_create_teammate as needed.',
          projWfs.length > 0
            ? `Reusable Workflows (${projWfs.length}): ${projWfs.slice(0, 12).map((w) => `${w.slug} (v${w.version}, ${w.status}${w.lastVerifiedRunId ? ', verified' : ''})`).join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n');
      }
      return [teammateAppendix, copilotAppendix, kmAppendix, orcaAppendix].filter(Boolean).join('\n\n') || undefined;
    },
    onAuditLog: async (ctx, ev) => {
      await identityTeam.appendAuditLog(ctx, {
        action: ev.action,
        resourceType: ev.targetType,
        resourceId: ev.targetId,
        ...(ev.metadata ? { metadata: ev.metadata } : {}),
      });
    },
    checkpointHooks: {
      createSnapshot: async (workingDir) => {
        const res = await workspaceNode.createWorkspaceSnapshot(db.createRequestContext(`chk_${Date.now()}`), {
          path: workingDir,
        });
        return res.gitRef;
      },
      restoreSnapshot: async (workingDir, gitRef) => {
        const res = await workspaceNode.restoreWorkspaceSnapshot(db.createRequestContext(`rst_${Date.now()}`), {
          path: workingDir,
          gitRef,
        });
        return res.restored;
      },
    },
    eventBus,
    onLiveDelta: (sid, ev) => {
      emitEphemeralSessionDelta(sid, ev);
      if (ev.type === 'assistant.text.delta' && ev.text) {
        orcaCoordinatorRef?.onWorkerLiveDelta(sid, ev.text);
      }
    },
    onPersistedEvent: (stored) => emitSessionEventToSubscribers(stored),
    onQueueUpdated: (sid, items) => emitSessionTopic(sid, 'turn.queue.updated', { sessionId: sid, items }),
  });
  await sessionRuntime.reconcileOrphanSessions(new Set());
  registerSessionRuntimeEndpoints(registry, sessionRuntime);

  // Stage B1: Cindy-aligned Orca multi-agent coordinator (wired cleanly via runtime callbacks, zero cross-service imports)
  const orcaRepo = new OrcaCoordinatorRepository(db.db);
  const orcaCoordinator = createOrcaCoordinatorService({
    repository: orcaRepo,
    eventBus,
    onTeamStreamEvent: (teamId, topic, data) => emitOrcaTeamEvent(teamId, topic, data),
    runtime: {
      createWorkerSession: async (ctx, input) => {
        const s = await sessionRuntime.createSession(ctx, {
          title: input.title,
          harness: input.harness,
          modelGroup: input.modelGroup,
          permissionMode: input.permissionMode,
          nodeId: input.nodeId,
          workingDir: input.workingDir,
          ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
        });
        return { id: s.id };
      },
      deleteWorkerSession: async (ctx, sessionId) => {
        await sessionRuntime.deleteSession(ctx, { sessionId });
      },
      updateWorkerSession: async (ctx, input) => {
        await sessionRuntime.updateSession(ctx, {
          sessionId: input.sessionId,
          ...(input.title ? { title: input.title } : {}),
          ...(input.modelGroup ? { modelGroup: input.modelGroup } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        });
      },
      sendSessionTurn: async (ctx, input) => {
        await sessionRuntime.sendTurn(ctx, {
          sessionId: input.sessionId,
          prompt: input.prompt,
          ...(input.dispatchEpoch !== undefined ? { dispatchEpoch: input.dispatchEpoch } : {}),
        });
      },
      steerSessionTurn: async (ctx, input) => {
        const res = await sessionRuntime.steerTurn(ctx, input);
        return {
          accepted: res.accepted,
          ...(res.steerFallbackReason ? { steerFallbackReason: res.steerFallbackReason } : {}),
        };
      },
      interruptSessionTurn: async (ctx, sessionId) => {
        await sessionRuntime.interruptTurn(ctx, { sessionId });
      },
      idleReleaseSession: async (ctx, sessionId) => {
        await sessionRuntime.idleReleaseSession(ctx, { sessionId });
      },
      isSessionRunning: (sessionId) => sessionRuntime.isSessionRunning(sessionId),
      createWorktree: async (ctx, input) => {
        const wt = await workspaceNode.createWorktree(ctx, {
          repoRoot: input.repoRoot,
          branch: input.branch,
          workerLabel: input.workerLabel,
        });
        return { id: wt.id, path: wt.path, branch: wt.branch };
      },
      getWorktreeDiff: async (ctx, worktreePath) => {
        const diff = await workspaceNode.getWorktreeDiff(ctx, { path: worktreePath });
        return { files: diff.totalFiles, dirty: diff.totalFiles > 0 };
      },
      mergeWorktree: async (ctx, input) => {
        let targetBranch = input.targetBranch;
        if (!targetBranch) {
          const wt = (await workspaceNode.listWorktrees(ctx)).find((w) => w.id === input.worktreeId);
          if (wt) {
            try {
              const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
                cwd: wt.repoRoot,
                encoding: 'utf8',
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'ignore'],
              }).trim();
              if (out && out !== 'HEAD') targetBranch = out;
            } catch {
              // Fallback to main below
            }
          }
        }
        const res = await workspaceNode.mergeWorktree(ctx, {
          worktreeId: input.worktreeId,
          targetBranch: targetBranch ?? 'main',
        });
        return {
          merged: res.merged,
          ...(res.conflictFiles.length > 0 ? { conflicts: res.conflictFiles } : {}),
        };
      },
      removeWorktree: async (ctx, input) => {
        await workspaceNode.removeWorktree(ctx, {
          worktreeId: input.worktreeId,
          deleteBranch: Boolean(input.deleteBranch),
        });
      },
    },
  });
  orcaCoordinatorRef = orcaCoordinator;
  registerOrcaCoordinatorEndpoints(registry, orcaCoordinator);

  // Stage B2-01: LoopForge-style Workflow Orchestrator wired via runtime hooks + OrchestrationBridgePort
  const workflowRepo = new WorkflowOrchestratorRepository(db.db);
  const workflowOrchestrator = createWorkflowOrchestratorService({
    repository: workflowRepo,
    eventBus,
    onRunStreamEvent: (runId, topic, data) => emitWorkflowRunEvent(runId, topic, data),
    runtime: {
      resolveTeammate: async (ctx, slug) => identityTeam.getTeammate(ctx, { slugOrId: slug }).catch(() => null),
      resolveTeamBlueprint: async (ctx, slug) => identityTeam.getTeamBlueprint(ctx, { slugOrId: slug }).catch(() => null),
      runAgentNode: async (ctx, input) => {
        const mergedCaps = mergeCapabilityOverlay(
          input.teammate
            ? {
                boundSkills: input.teammate.boundSkills,
                allowedMcpTools: input.teammate.allowedMcpTools,
                boundPlugins: input.teammate.boundPlugins,
                permissionMode: input.teammate.permissionMode,
                worktreeMode: input.teammate.worktreeMode,
                primaryRoute: input.teammate.modelPolicy.primaryRoute,
              }
            : null,
          input.capabilityOverlay ?? null,
        );
        const routes = [
          input.modelGroup ?? mergedCaps.effectiveModelGroup,
          ...(input.teammate?.modelPolicy.fallbackRoutes ?? []),
        ];
        const personaParts = [
          input.teammate?.personaPrompt
            ? `[Teammate: ${input.teammate.displayName} (${input.teammate.slug})]\n${input.teammate.personaPrompt}`
            : '',
          mergedCaps.effectivePermissionMode === 'read-only'
            ? '[Permission Mode: read-only — Do NOT call write/edit/bash tools; return your complete structured deliverable directly as Markdown text in your reply.]'
            : '',
          mergedCaps.promptAppendix ? `[Node Overlay Instructions]\n${mergedCaps.promptAppendix}` : '',
        ].filter(Boolean);
        const persona = personaParts.length > 0 ? `${personaParts.join('\n\n')}\n\n` : '';

        const sumSessionCostMicros = async (sid: string): Promise<number> => {
          const rows = await modelGateway.queryUsageLedger(ctx, { limit: 200 }).catch(() => []);
          return rows.filter((r) => r.sessionId === sid).reduce((acc, r) => acc + r.costMicros, 0);
        };

        // B2.5 / B2.7: resume_on_rework or share_run_session reuses an existing session so context stays continuous
        if (
          input.resumeSessionId &&
          (input.contextMode === 'resume_on_rework' || input.contextMode === 'share_run_session')
        ) {
          const existingSes = await sessionRuntime
            .getSession(ctx, { sessionId: input.resumeSessionId })
            .catch(() => null);
          if (existingSes) {
            input.onSessionBound?.(existingSes.id);
            const beforeMicros = await sumSessionCostMicros(existingSes.id);
            const prefix =
              input.contextMode === 'share_run_session'
                ? `${persona}[SOP Step: ${input.nodeId}]\n`
                : input.reworkReason
                  ? `[Human Gate Rework Request]\nReason: ${input.reworkReason}\nPlease refine your prior output in this same context.\n\n`
                  : '[Rework Continuation]\n';
            const turn = await sessionRuntime.sendTurn(ctx, {
              sessionId: existingSes.id,
              prompt: `${prefix}${input.prompt}`,
            });
            const afterMicros = await sumSessionCostMicros(existingSes.id);
            return { text: turn.text, sessionId: existingSes.id, costMicros: Math.max(0, afterMicros - beforeMicros) };
          }
        }

        // Honor merged worktreeMode='isolated_worktree' when project/workingDir is a Git repo
        let effectiveWorkingDir = input.workingDir;
        let worktreeId: string | undefined;
        if (mergedCaps.effectiveWorktreeMode === 'isolated_worktree') {
          try {
            const prepared = await workspaceNode.prepareWorkspaceRun(ctx, {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              workingDir: input.workingDir,
              useWorktree: true,
              workerLabel: input.teammate?.slug ?? input.nodeId,
              teamShortId: input.runId.slice(-6).toLowerCase(),
            });
            effectiveWorkingDir = prepared.workingDir;
            worktreeId = prepared.worktreeId;
          } catch {
            // Non-git directories gracefully run in shared workingDir
          }
        }

        let lastErr: unknown;
        for (const group of routes) {
          try {
            const ses = await sessionRuntime.createSession(ctx, {
              title: input.teammate ? `SOP ${input.nodeId} · ${input.teammate.displayName}` : `SOP ${input.nodeId}`,
              harness: input.teammate?.defaultHarness ?? 'pi',
              modelGroup: group,
              ...(input.teammate?.modelPolicy.reasoningEffort
                ? { reasoningEffort: input.teammate.modelPolicy.reasoningEffort }
                : {}),
              permissionMode: mergedCaps.effectivePermissionMode,
              workingDir: effectiveWorkingDir,
              ...(worktreeId ? { worktreeId } : {}),
              ...(input.projectId ? { projectId: input.projectId } : {}),
              sessionKind: 'workflow_node',
              ...(input.teammate?.slug ? { teammateSlug: input.teammate.slug } : {}),
              ...(input.capabilityOverlay ? { capabilityOverlay: input.capabilityOverlay } : {}),
              ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
            });
            input.onSessionBound?.(ses.id);
            const turn = await sessionRuntime.sendTurn(ctx, {
              sessionId: ses.id,
              prompt: `${persona}${input.prompt}`,
            });
            const spentMicros = await sumSessionCostMicros(ses.id);
            return { text: turn.text, sessionId: ses.id, costMicros: spentMicros };
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr ?? new RakkoError('INTERNAL_ERROR', `All model routes failed for node "${input.nodeId}"`);
      },
      runOrcaTeamNode: async (ctx, input) => {
        const leadSes = await sessionRuntime.createSession(ctx, {
          title: `SOP Orca · ${input.nodeId}`,
          harness: 'pi',
          modelGroup: 'standard',
          permissionMode: 'workspace-write',
          workingDir: input.workingDir,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          sessionKind: 'workflow_node',
        });
        input.onSessionBound?.(leadSes.id);
        const started = await orcaCoordinator.startTeam(ctx, {
          leadSessionId: leadSes.id,
          title: `SOP ${input.nodeId}`,
          workingDir: input.workingDir,
          ...(input.projectId ? { projectId: input.projectId } : {}),
        });
        const memberSpecs =
          input.blueprint && input.blueprint.members.length > 0
            ? input.blueprint.members.flatMap((m) =>
                Array.from({ length: m.count }, (_, idx) => ({
                  role: m.teammateSlug,
                  label: m.label ? `${m.label}${m.count > 1 ? `-${idx + 1}` : ''}` : `${m.teammateSlug}-${idx + 1}`,
                  harness: 'pi' as RuntimeKind,
                  worktreeMode: m.worktreeMode ?? 'shared_root',
                  ...(m.overridePermission ? { permissionMode: m.overridePermission } : {}),
                  initialTask: input.goal,
                })),
              )
            : [
                {
                  role: 'developer',
                  label: 'sop-worker-1',
                  harness: 'pi' as RuntimeKind,
                  worktreeMode: 'shared_root' as const,
                  initialTask: input.goal,
                },
              ];
        const created = await orcaCoordinator.createWorkers(ctx, {
          teamId: started.team.id,
          workers: memberSpecs,
        });
        return {
          teamId: started.team.id,
          summary: `Started Orca team ${started.team.id} with ${created.created.length} worker(s) for goal: ${input.goal}`,
          worktreeBranches: created.created
            .map((c) => c.worker.worktreeBranch)
            .filter((b): b is string => Boolean(b)),
          costMicros: 0,
        };
      },
      runMcpTool: async (ctx, input) =>
        knowledgeMemory.mcpCallTool(ctx, {
          serverId: input.serverId,
          toolName: input.toolName,
          ...(input.arguments ? { arguments: input.arguments } : {}),
        }),
      interruptSession: async (ctx, sessionId) => {
        await sessionRuntime.interruptTurn(ctx, { sessionId }).catch(() => {});
      },
      putProjectAsset: async (ctx, input) => {
        const asset = await knowledgeMemory.assetPut(ctx, {
          projectId: input.projectId,
          name: input.name,
          kind: 'artifact',
          textContent: input.textContent,
          sourceRunId: input.sourceRunId,
          sourceNodeId: input.sourceNodeId,
          ...(input.indexInKb ? { indexInKb: true } : {}),
        });
        return { id: asset.id, uri: asset.uri };
      },
      extractPreviewToSandbox: async (ctx, input) => {
        const slug = `sop-${input.nodeId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${input.runId.slice(-6).toLowerCase()}`;
        const draft = await appHosting.forgePackDraft(ctx, {
          manifest: {
            manifestVersion: 1,
            slug,
            name: input.title,
            version: '0.1.0',
            description: `LoopForge SOP Preview (${input.runId}/${input.nodeId})`,
            entry: 'index.html',
            surfaces: ['sidebar'],
            capabilities: {},
          },
          files: { 'index.html': input.htmlContent },
          channel: 'draft',
          devDraftReload: true,
        });
        let assetUri: string | undefined;
        if (input.projectId) {
          const asset = await knowledgeMemory.assetPut(ctx, {
            projectId: input.projectId,
            name: `${slug}.html`,
            kind: 'artifact',
            mimeType: 'text/html',
            textContent: input.htmlContent,
            sourceRunId: input.runId,
            sourceNodeId: input.nodeId,
          });
          assetUri = asset.uri;
        }
        const origin = sandboxHandle?.origin ?? activeBaseUrl;
        return {
          previewUrl: `${origin}/app/${draft.release.id}/?surface=sidebar`,
          appId: draft.app.id,
          ...(assetUri ? { assetUri } : {}),
        };
      },
      createContextSnapshot: async (ctx, input) => {
        let gitHeadSha: string | undefined;
        if (input.workingDir) {
          try {
            gitHeadSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
              cwd: input.workingDir,
              encoding: 'utf8',
              windowsHide: true,
            }).trim();
          } catch {
            // Non-git directory
          }
        }
        const snap = await knowledgeMemory.contextSnapshotCreate(ctx, {
          projectId: input.projectId,
          label: input.label,
          ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
          ...(gitHeadSha ? { gitHeadSha } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
        });
        return { id: snap.id };
      },
      resolveNodeContextBlock: async (ctx, input) => {
        const mergedExternalRefs: ExternalWikiRef[] = [...(input.externalWikiRefs ?? [])];
        if (input.teammateSlug) {
          const tm = await identityTeam.getTeammate(ctx, { slugOrId: input.teammateSlug }).catch(() => null);
          if (tm?.externalWikiRefs?.length) {
            for (const ext of tm.externalWikiRefs) {
              const dup = mergedExternalRefs.some(
                (r) => r.projectId === ext.projectId && (r.snapshotId ?? '') === (ext.snapshotId ?? ''),
              );
              if (!dup) mergedExternalRefs.push(ext);
            }
          }
        }
        return knowledgeMemory.resolveNodeContextBlock(ctx, {
          projectId: input.projectId,
          readWikiPaths: input.readWikiPaths,
          pinnedWikiPaths: input.pinnedWikiPaths,
          ...(mergedExternalRefs.length > 0 ? { externalWikiRefs: mergedExternalRefs } : {}),
          ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
          ...(input.injectReworkLessons !== undefined ? { injectReworkLessons: input.injectReworkLessons } : {}),
          ...(input.maxContextTokens !== undefined ? { maxContextTokens: input.maxContextTokens } : {}),
          ...(input.expandLinksHops !== undefined ? { expandLinksHops: input.expandLinksHops } : {}),
          ...(input.summaryFallback !== undefined ? { summaryFallback: input.summaryFallback } : {}),
        });
      },
      onDistillRunSummary: async (ctx, { projectId, run, steps }) => {
        const shortId = run.id.slice(-8);
        const dateStr = new Date(run.finishedAtMs ?? Date.now()).toISOString();
        // B2.8-1: Preserve verbatim SOP raw outputs into immutable raw/ before writing wiki/outputs/ summary
        const rawTranscript = [
          `# Raw SOP Output · ${run.workflowSlug} (${run.id})`,
          `Status: ${run.status} | Version: v${run.workflowVersion} | Finished: ${dateStr}`,
          '',
          ...steps.map((s) => {
            const fullOut =
              s.output && typeof s.output === 'object' && 'text' in (s.output as Record<string, unknown>)
                ? String((s.output as Record<string, unknown>).text)
                : JSON.stringify(s.output ?? {}, null, 2);
            return `## Step ${s.nodeId} (${s.nodeType} #${s.attempt} · ${s.status})\n${s.error ? `Error: ${s.error}\n` : ''}${fullOut}\n`;
          }),
        ].join('\n');
        const rawAsset = await knowledgeMemory
          .assetPut(ctx, {
            projectId,
            name: `sop-${run.workflowSlug}-${shortId}.md`,
            kind: 'document',
            mimeType: 'text/markdown',
            textContent: rawTranscript.slice(0, 256_000),
            tags: ['raw_context', 'sop_run', run.workflowSlug],
            sourceRunId: run.id,
            indexInKb: true,
          })
          .catch(() => null);

        const lines = [
          `# SOP 运行摘要 · ${run.workflowSlug} (${shortId})`,
          '',
          `- 状态：\`${run.status}\` · 版本：v${run.workflowVersion} · 花费：$${(run.spentMicros / 1_000_000).toFixed(4)}`,
          `- 时间：${dateStr}`,
          ...(rawAsset ? [`- 完整原典：\`${rawAsset.uri}\`（\`raw/${rawAsset.name}\`）`] : []),
          ...(run.error ? [`- 错误：${run.error}`] : []),
          '',
          '## 节点执行摘要',
          ...steps.slice(-24).map((s) => {
            const snippet =
              s.output && typeof s.output === 'object' && 'text' in (s.output as Record<string, unknown>)
                ? String((s.output as Record<string, unknown>).text).slice(0, 180).replace(/\s+/g, ' ')
                : s.error
                  ? `ERR: ${s.error.slice(0, 140)}`
                  : '';
            return `- \`${s.nodeId}\` (${s.nodeType} · #${s.attempt}) → **${s.status}**${snippet ? ` — ${snippet}` : ''}`;
          }),
        ];
        await knowledgeMemory.wikiWrite(ctx, {
          projectId,
          path: `wiki/outputs/run-${shortId}.md`,
          title: `SOP 运行摘要 · ${run.workflowSlug} (${shortId})`,
          summary: `SOP ${run.workflowSlug} v${run.workflowVersion} ${run.status} (${steps.length} 步)`,
          content: lines.join('\n'),
          tags: ['outputs', 'run', run.status],
          sourceRunId: run.id,
          logSummary: `蒸馏 SOP ${run.workflowSlug} 运行摘要 (${run.status})`,
        });
      },
      onRecordReworkLesson: async (ctx, { projectId, run, gateNodeId, targetNodeId, reason }) => {
        const dateStr = new Date().toISOString().slice(0, 16).replace('T', ' ');
        const existing = await knowledgeMemory
          .wikiRead(ctx, { projectId, path: 'wiki/lessons/rework-log.md' })
          .catch(() => null);
        const entry = `- [${dateStr}] \`${run.workflowSlug}\` 关卡 \`${gateNodeId ?? 'human_gate'}\` 打回至 \`${targetNodeId}\`：${reason.trim()}`;
        const nextContent = existing
          ? `${existing.content.trimEnd()}\n${entry}\n`
          : `# 审批打回与返工教训台账\n\n${entry}\n`;
        await knowledgeMemory.wikiWrite(ctx, {
          projectId,
          path: 'wiki/lessons/rework-log.md',
          title: '审批打回与返工教训台账',
          summary: `新增返工教训（${run.workflowSlug} → ${targetNodeId}）`,
          content: nextContent,
          tags: ['lessons', 'rework', 'L3'],
          sourceRunId: run.id,
          ...(gateNodeId ? { sourceNodeId: gateNodeId } : {}),
          logSummary: `沉淀审批打回教训至 wiki/lessons/rework-log.md`,
        });
      },
      writeWikiFromNode: async (ctx, input) => {
        let allowedWritePaths: string[] | undefined;
        if (input.teammateSlug) {
          const tm = await identityTeam.getTeammate(ctx, { slugOrId: input.teammateSlug }).catch(() => null);
          allowedWritePaths = tm?.wikiWritePaths;
        }
        const res = await knowledgeMemory.wikiWrite(ctx, {
          projectId: input.projectId,
          path: input.path,
          title: input.title,
          content: input.content,
          sourceRunId: input.sourceRunId,
          sourceNodeId: input.sourceNodeId,
          ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
          ...(allowedWritePaths ? { allowedWritePaths } : {}),
          logSummary: `SOP 节点 ${input.sourceNodeId} 自动写回 (${input.sourceRunId.slice(-6)})`,
        });
        return { path: res.page.path, version: res.page.version };
      },
      collectGateEvidence: async (ctx, input) => {
        let gitDiff = '';
        let changedFiles: string[] = [];
        let gitBranch: string | undefined;
        try {
          const diffRes = await workspaceNode.getWorktreeDiff(ctx, { path: input.workingDir, maxFileBytes: 48 * 1024 });
          changedFiles = diffRes.files.map((f) => `${f.status}: ${f.path}`);
          gitDiff = diffRes.files
            .map((f) => f.patch ?? `--- ${f.path} (${f.status}, ${f.bytes}B)`)
            .join('\n')
            .slice(0, 24_000);
          gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: input.workingDir,
            encoding: 'utf8',
            windowsHide: true,
          }).trim();
        } catch {
          // Non-git workingDir
        }
        const wikiChanges: Array<{ path: string; title: string; version: number; summary: string; diffPreview?: string }> = [];
        if (input.projectId) {
          const revs = await knowledgeMemory
            .listWikiRevisionsForRun(ctx, { projectId: input.projectId, runId: input.runId })
            .catch(() => []);
          for (const rev of revs.slice(-8)) {
            let diffPreview: string | undefined;
            if (rev.version > 1) {
              const d = await knowledgeMemory
                .wikiDiff(ctx, {
                  projectId: input.projectId,
                  path: rev.path,
                  fromVersion: rev.version - 1,
                  toVersion: rev.version,
                })
                .catch(() => null);
              if (d) diffPreview = d.unifiedText.slice(0, 4000);
            } else {
              diffPreview = rev.content.slice(0, 1500);
            }
            wikiChanges.push({
              path: rev.path,
              title: rev.title,
              version: rev.version,
              summary: rev.commitMessage || rev.summary,
              ...(diffPreview ? { diffPreview } : {}),
            });
          }
        }
        return {
          runId: input.runId,
          nodeId: input.nodeId,
          workingDir: input.workingDir,
          ...(gitBranch ? { gitBranch } : {}),
          gitDiff,
          changedFiles,
          previewUrls: input.previewUrls,
          previewAssetUris: input.previewAssetUris,
          wikiChanges,
          ...(input.childRunId ? { childRunId: input.childRunId } : {}),
          collectedAtMs: Date.now(),
        };
      },
    },
  });
  workflowOrchestratorRef = workflowOrchestrator;
  registerWorkflowOrchestratorEndpoints(registry, workflowOrchestrator);

  // Acyclic OrchestrationBridgePort binding (Spec 07 / AGENTS.md §3)
  registry.register('orchestration-bridge', 'invokeWorkflowFromOrca', async (ctx, raw) => {
    const input = raw as { slug: string; inputs?: Record<string, unknown>; workingDir?: string; projectId?: string };
    const res = await workflowOrchestrator.startRun(ctx, {
      slugOrId: input.slug,
      ...(input.inputs ? { inputs: input.inputs } : {}),
      ...(input.workingDir ? { workingDir: input.workingDir } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
    return { runId: res.run.id };
  });
  registry.register('orchestration-bridge', 'invokeOrcaFromWorkflow', async (ctx, raw) => {
    const input = raw as { blueprintSlug?: string; goal: string; workingDir?: string; projectId?: string };
    const leadSes = await sessionRuntime.createSession(ctx, {
      title: `Bridge Orca · ${input.goal.slice(0, 32)}`,
      workingDir: input.workingDir ?? '.',
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
    const started = await orcaCoordinator.startTeam(ctx, {
      leadSessionId: leadSes.id,
      title: input.goal.slice(0, 48),
      workingDir: input.workingDir ?? '.',
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
    return { teamId: started.team.id };
  });

  eventBus.subscribe('session.turn.settled', async (ev) => {
    const payload = ev.payload as {
      sessionId?: string;
      dispatchEpoch?: number;
      outcome?: 'ok' | 'aborted' | 'failed';
      tailText?: string;
    };
    if (!payload?.sessionId) return;
    await orcaCoordinator
      .onSessionTurnSettled(db.createRequestContext(ev.traceId), {
        sessionId: payload.sessionId,
        ...(payload.dispatchEpoch !== undefined ? { dispatchEpoch: payload.dispatchEpoch } : {}),
        outcome: payload.outcome ?? 'ok',
        ...(payload.tailText ? { tailText: payload.tailText } : {}),
      })
      .catch(() => {});
  });

  // Stage B0-03: Asynchronously archive settled session work ledgers into project context timeline via EventBus (SVC-03)
  eventBus.subscribe('session.turn.settled', async (ev) => {
    const payload = ev.payload as { sessionId?: string; projectId?: string; outcome?: string; tailText?: string };
    if (!payload?.sessionId || payload.outcome !== 'ok') return;
    try {
      const ctx = db.createRequestContext(ev.traceId);
      const session = await sessionRuntime.getSession(ctx, { sessionId: payload.sessionId }).catch(() => null);
      const projectId = payload.projectId ?? (await resolveProjectIdForSession(ctx, session));
      if (!projectId || !session) return;
      const ledger = await sessionRuntime.getWorkLedger(ctx, { sessionId: session.id }).catch(() => null);
      const summaryParts = [
        ...(ledger?.conclusions.slice(-3) ?? []),
        ...(ledger?.conclusions.length ? [] : payload.tailText ? [payload.tailText.slice(0, 320)] : []),
      ];
      const rawTurnTail = (payload.tailText ?? '').trim();
      let rawSessionAssetUri: string | undefined;
      if (rawTurnTail.length >= 60) {
        const storedRaw = await knowledgeMemory
          .assetPut(ctx, {
            projectId,
            name: `session-${session.id.slice(-8)}-turn.md`,
            kind: 'document',
            mimeType: 'text/markdown',
            textContent: `# Raw Session Context · ${session.title}\n\n- Session: ${session.id}\n- Captured: ${new Date().toISOString()}\n\n${rawTurnTail.slice(0, 128_000)}\n`,
            tags: ['raw_context', 'session'],
            sourceSessionId: session.id,
            indexInKb: true,
          })
          .catch(() => null);
        rawSessionAssetUri = storedRaw?.uri;
      }
      await knowledgeMemory.contextArchive(ctx, {
        projectId,
        kind: 'work_ledger',
        sourceSessionId: session.id,
        title: session.title,
        summary: summaryParts.join('\n').trim() || `会话 "${session.title}" 已完成一轮执行`,
        filesTouched: ledger?.filesTouched ?? [],
        commandsRun: ledger?.commandsRun ?? [],
        ...(rawSessionAssetUri ? { assetUris: [rawSessionAssetUri] } : {}),
      });
    } catch {
      // Never block EventBus on best-effort project context archiving
    }
  });

  const appendSessionEvent = (sessionId: string, topic: string, data: unknown): StoredSessionEvent => {
    const stored = db.appendSessionEvent(sessionId, topic, data);
    emitSessionEventToSubscribers(stored);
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
            emitEphemeralSessionDelta(input.sessionId, chunk);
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
    // SEC-01 hardened container bridge: host.docker.internal is ONLY accepted on non-browser POST callbacks carrying x-rakko-session-token.
    const isContainerCallback =
      DOCKER_HOST_RE.test(reqHost) &&
      !req.headers.origin &&
      req.method === 'POST' &&
      typeof req.headers['x-rakko-session-token'] === 'string' &&
      req.headers['x-rakko-session-token'].length > 0 &&
      (CONTAINER_CALLBACK_PATHS.has(pathnameOnly) || pathnameOnly.startsWith('/api/orca/'));

    if (!isLoopbackHost && !isContainerCallback) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Invalid Host header' } }));
      return;
    }

    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, opts.allowedOrigins)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('vary', 'Origin');
    } else if (origin) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Origin rejected' } }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${reqHost}`);
    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          mode: 'solo',
          db: 'sqlite-wal',
          fts5: db.fts5Available,
          tenant: db.tenant,
        }),
      );
      return;
    }

    // Transparent zero-key multi-protocol streaming proxy with pre-call budget cap & 429/5xx fallback (RT-03 / RT-04 / RT-05 / SVC-07).
    if (req.method === 'POST' && url.pathname === '/proxy/v1/chat/completions') {
      void (async () => {
        const proxyCtx = db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent));
        let budgetReservation: { reservedScopes: Array<{ scopeKind: 'org' | 'workspace' | 'user' | 'run'; scopeId: string; periodKey: string }>; estimatedMicros: number } | null = null;
        let settled = false;
        try {
          const rawSessionToken =
            typeof req.headers['x-rakko-session-token'] === 'string'
              ? req.headers['x-rakko-session-token']
              : req.headers.authorization?.startsWith('Bearer ')
                ? req.headers.authorization.slice('Bearer '.length)
                : '';
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          const rawEffort = req.headers['x-rakko-reasoning-effort'];
          if (
            typeof rawEffort === 'string' &&
            reqBody.reasoning_effort === undefined &&
            (rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'xhigh')
          ) {
            reqBody.reasoning_effort = rawEffort === 'xhigh' ? 'high' : rawEffort;
          }
          const { token, candidates } = modelGateway.resolveRoutesForProxy(
            rawSessionToken,
            typeof reqBody.model === 'string' ? reqBody.model : undefined,
          );

          // Pre-call atomic 4-level budget reservation (hard cap BEFORE calling upstream)
          budgetReservation = modelGateway.reserveProxyBudget(proxyCtx, {
            ...(token.rootRunId ? { rootRunId: token.rootRunId } : {}),
            estimatedMicros: 5_000,
          });

          const isStream = reqBody.stream === true;
          let lastStatus = 502;
          let lastError = 'All upstream providers failed';

          for (const route of candidates) {
            const forwardBody = translateOpenAiChatRequestForProtocol(route.protocol, route.modelId, reqBody, isStream);
            const base = route.baseUrl!.replace(/\/$/, '');
            const upstreamHeaders: Record<string, string> = {
              'content-type': 'application/json',
              ...(isStream ? { accept: 'text/event-stream' } : {}),
            };
            let upstreamUrl: string;
            if (route.protocol === 'anthropic-messages') {
              upstreamUrl = `${base}/messages`;
              if (route.apiKey) upstreamHeaders['x-api-key'] = route.apiKey;
              upstreamHeaders['anthropic-version'] = '2023-06-01';
            } else if (route.protocol === 'gemini-native') {
              const method = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
              const keySuffix = route.apiKey ? `${method.includes('?') ? '&' : '?'}key=${encodeURIComponent(route.apiKey)}` : '';
              upstreamUrl = `${base}/models/${encodeURIComponent(route.modelId)}:${method}${keySuffix}`;
            } else {
              upstreamUrl = `${base}/chat/completions`;
              if (route.apiKey) upstreamHeaders.authorization = `Bearer ${route.apiKey}`;
            }

            let upstreamResp: Response;
            try {
              upstreamResp = await fetch(upstreamUrl, {
                method: 'POST',
                headers: upstreamHeaders,
                body: JSON.stringify(forwardBody),
              });
            } catch (fetchErr) {
              lastStatus = 503;
              lastError = fetchErr instanceof Error ? fetchErr.message : 'Upstream unreachable';
              continue;
            }

            if (!upstreamResp.ok || !upstreamResp.body) {
              const errText = await upstreamResp.text().catch(() => '');
              lastStatus = upstreamResp.status || 502;
              lastError = route.apiKey ? errText.split(route.apiKey).join('[REDACTED]') : errText;
              if (lastStatus === 429 || lastStatus >= 500) {
                continue; // Fallback to next candidate route
              }
              break;
            }

            let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
            if (isStream) {
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
              });
              const reader = upstreamResp.body.getReader();
              const decoder = new TextDecoder('utf-8');
              let sseBuf = '';
              let toolIdx = 0;
              const synthId = `chatcmpl_${Date.now()}`;

              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (route.protocol === 'openai-chat') {
                  res.write(Buffer.from(value));
                }
                sseBuf += decoder.decode(value, { stream: true });
                let nl: number;
                while ((nl = sseBuf.indexOf('\n')) !== -1) {
                  const line = sseBuf.slice(0, nl).replace(/\r$/, '');
                  sseBuf = sseBuf.slice(nl + 1);
                  if (!line.startsWith('data:')) continue;
                  const payload = line.slice(5).trim();
                  if (!payload || payload === '[DONE]') continue;
                  try {
                    const parsed = JSON.parse(payload) as Record<string, unknown>;
                    for (const c of decodeSseChunk(route.protocol, parsed)) {
                      if (c.kind === 'usage') {
                        usage = {
                          inputTokens: c.usage.inputTokens || usage.inputTokens,
                          outputTokens: c.usage.outputTokens || usage.outputTokens,
                          cacheReadTokens: c.usage.cacheReadTokens || usage.cacheReadTokens,
                          cacheWriteTokens: c.usage.cacheWriteTokens || usage.cacheWriteTokens,
                        };
                      }
                      if (route.protocol !== 'openai-chat') {
                        const frame = encodeOpenAiSseChunk(synthId, route.modelId, c, c.kind === 'tool_call' ? toolIdx++ : 0);
                        if (frame) res.write(frame);
                      }
                    }
                  } catch {
                    // Ignore non-JSON SSE keepalives
                  }
                }
              }
              if (route.protocol !== 'openai-chat') {
                res.write('data: [DONE]\n\n');
              }
              res.end();
            } else {
              const rawRespText = await upstreamResp.text();
              if (route.protocol === 'openai-chat') {
                try {
                  const parsed = JSON.parse(rawRespText) as {
                    usage?: {
                      prompt_tokens?: number;
                      completion_tokens?: number;
                      prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
                    };
                  };
                  if (parsed.usage) {
                    usage = {
                      inputTokens: Number(parsed.usage.prompt_tokens ?? 0),
                      outputTokens: Number(parsed.usage.completion_tokens ?? 0),
                      cacheReadTokens: Number(parsed.usage.prompt_tokens_details?.cached_tokens ?? 0),
                      cacheWriteTokens: Number(parsed.usage.prompt_tokens_details?.cache_write_tokens ?? 0),
                    };
                  }
                } catch {
                  // Pass through raw response
                }
                res.writeHead(upstreamResp.status, { 'content-type': 'application/json' });
                res.end(rawRespText);
              } else {
                // Non-stream Anthropic / Gemini -> OpenAI JSON
                let text = '';
                const parsed = JSON.parse(rawRespText) as Record<string, unknown>;
                for (const c of decodeSseChunk(route.protocol, parsed)) {
                  if (c.kind === 'text_delta') text += c.text;
                  else if (c.kind === 'usage') usage = c.usage;
                }
                if (route.protocol === 'anthropic-messages' && Array.isArray(parsed.content)) {
                  for (const blk of parsed.content as Array<Record<string, unknown>>) {
                    if (blk.type === 'text' && typeof blk.text === 'string') text += blk.text;
                  }
                  const u = parsed.usage as Record<string, unknown> | undefined;
                  if (u) {
                    usage = {
                      inputTokens: Number(u.input_tokens ?? 0),
                      outputTokens: Number(u.output_tokens ?? 0),
                      cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
                      cacheWriteTokens: Number(u.cache_creation_input_tokens ?? 0),
                    };
                  }
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                  JSON.stringify({
                    id: `chatcmpl_${Date.now()}`,
                    object: 'chat.completion',
                    model: route.modelId,
                    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens },
                  }),
                );
              }
            }

            const costMicros = calculateCostMicros(route, usage);
            await modelGateway.settleProxyBudget(proxyCtx, {
              reservedScopes: budgetReservation.reservedScopes,
              estimatedMicros: budgetReservation.estimatedMicros,
              actualMicros: costMicros,
              ledger: {
                sessionId: token.sessionId,
                ...(token.rootRunId ? { rootRunId: token.rootRunId } : {}),
                providerId: route.providerId,
                modelId: route.modelId,
                usage,
              },
            });
            settled = true;
            return;
          }

          // All routes failed -> release full budget reservation
          await modelGateway.settleProxyBudget(proxyCtx, {
            reservedScopes: budgetReservation.reservedScopes,
            estimatedMicros: budgetReservation.estimatedMicros,
            actualMicros: 0,
          });
          settled = true;
          res.writeHead(lastStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: lastError || `Upstream HTTP ${lastStatus}` } }));
        } catch (err) {
          if (budgetReservation && !settled) {
            await modelGateway
              .settleProxyBudget(proxyCtx, {
                reservedScopes: budgetReservation.reservedScopes,
                estimatedMicros: budgetReservation.estimatedMicros,
                actualMicros: 0,
              })
              .catch(() => {});
          }
          const rk = toRakkoError(err);
          if (!res.headersSent) {
            res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: rk.toPayload() }));
          } else {
            res.end();
          }
        }
      })();
      return;
    }

    // Blocking host tool permission gate for rakko-pi-bridge (RT-02 / RT-06).
    if (req.method === 'POST' && url.pathname === '/policy/check') {
      void (async () => {
        try {
          const rawSessionToken =
            typeof req.headers['x-rakko-session-token'] === 'string' ? req.headers['x-rakko-session-token'] : '';
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            toolName: string;
            input: unknown;
          };
          const ctx = db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent));
          const evalRes = await sessionRuntime.evaluateAndRecordToolCall(ctx, {
            sessionId: tokenRec.sessionId,
            toolName: body.toolName,
            toolInput: body.input,
          });
          if (evalRes.allow) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                allow: true,
                ...(evalRes.materializedWorktree ? { materializedWorktree: evalRes.materializedWorktree } : {}),
              }),
            );
            return;
          }
          if (evalRes.approval) {
            const verdict = await sessionRuntime.waitForApprovalDecision(evalRes.approval.id);
            const materializedWorktree = verdict.allow
              ? await sessionRuntime.ensureOnDemandWorktreeForApprovedTool(ctx, {
                  sessionId: tokenRec.sessionId,
                  toolName: body.toolName,
                  toolInput: body.input,
                })
              : undefined;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ...verdict,
                ...(materializedWorktree ? { materializedWorktree } : {}),
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ allow: false, reason: evalRes.reason ?? 'Denied by policy' }));
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ allow: false, reason: rk.message }));
        }
      })();
      return;
    }

    // Non-blocking async user decision endpoint for rakko-pi-bridge (RT-02 / A2-02)
    if (req.method === 'POST' && url.pathname === '/api/runtime/question') {
      void (async () => {
        try {
          const rawSessionToken = req.headers['x-rakko-session-token'];
          if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
            throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
          }
          // Host authority: sessionId ALWAYS comes from the validated sessionToken, never body
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            prompt?: string;
            options?: string[];
          };
          const promptText = typeof body.prompt === 'string' ? body.prompt.trim() : '';
          if (!promptText) {
            throw new RakkoError('INVALID_PARAMS', 'Question prompt is required');
          }
          const options = Array.isArray(body.options)
            ? body.options.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
            : [];
          const ctx = db.createRequestContext(`trc_qst_${Date.now()}`);
          const question = await sessionRuntime.askAsyncQuestion(ctx, {
            sessionId: tokenRec.sessionId,
            prompt: promptText,
            options,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: question }));
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message } }));
        }
      })();
      return;
    }

    // Agent-side rakko_app_forge endpoints (/api/forge/validate, /api/forge/pack-draft) authenticated via sessionToken (APP-04)
    if (req.method === 'POST' && (url.pathname === '/api/forge/validate' || url.pathname === '/api/forge/pack-draft')) {
      void (async () => {
        try {
          const rawSessionToken = req.headers['x-rakko-session-token'];
          if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
            throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
          }
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          const ctx = db.createRequestContext(`trc_forge_${Date.now()}`);
          const session = await sessionRuntime.getSession(ctx, { sessionId: tokenRec.sessionId }).catch(() => null);
          const rawDir = typeof body.sourceDir === 'string' ? body.sourceDir : '.';
          let resolvedDir: string;
          if (
            session?.workspaceDriver === 'docker_sandbox' &&
            (rawDir === CONTAINER_WORKSPACE_DIR || rawDir.startsWith(`${CONTAINER_WORKSPACE_DIR}/`))
          ) {
            const relFromContainer = rawDir.slice(CONTAINER_WORKSPACE_DIR.length).replace(/^\/+/, '');
            resolvedDir = path.resolve(session.workingDir, relFromContainer || '.');
          } else {
            resolvedDir = path.isAbsolute(rawDir)
              ? rawDir
              : path.resolve(session?.workingDir ?? process.cwd(), rawDir);
          }

          if (url.pathname === '/api/forge/validate') {
            const report = await appHosting.validateManifest(ctx, { sourceDir: resolvedDir });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: report }));
            return;
          }

          const forged = await appHosting.forgePackDraft(ctx, {
            sourceDir: resolvedDir,
            ...(typeof body.targetChannel === 'string' ? { targetChannel: body.targetChannel } : {}),
            ...(typeof body.changelog === 'string' ? { changelog: body.changelog } : {}),
            ...(typeof body.devDraftReload === 'boolean' ? { devDraftReload: body.devDraftReload } : {}),
            ...(typeof body.autoApprove === 'boolean' ? { autoApprove: body.autoApprove } : {}),
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                appId: forged.app.id,
                slug: forged.app.slug,
                version: forged.release.version,
                releaseId: forged.release.id,
                previewUrl: sandboxHandle ? `${sandboxHandle.origin}/app/${forged.release.id}/?surface=sidebar` : '',
                preflight: forged.preflight,
              },
            }),
          );
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message, details: rk.details } }));
        }
      })();
      return;
    }

    // Stage A4: Knowledge-Memory, Skills & External MCP Gateway endpoints for Pi (/api/km/*), host-authenticated via sessionToken
    if (req.method === 'POST' && url.pathname.startsWith('/api/km/')) {
      void (async () => {
        try {
          const rawSessionToken = req.headers['x-rakko-session-token'];
          if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
            throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
          }
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          const baseCtx = db.createRequestContext(`trc_km_${Date.now()}`);
          // CT-10: Host Authority injects orcaRole='worker' for Orca Worker sessions so memory writes are hard-blocked
          const orcaBinding = orcaCoordinator.getBindingForSession(tokenRec.sessionId);
          const ctx = orcaBinding?.orcaRole === 'worker' ? { ...baseCtx, orcaRole: 'worker' as const } : baseCtx;
          const session = await sessionRuntime.getSession(ctx, { sessionId: tokenRec.sessionId }).catch(() => null);
          const workingDir = session?.workingDir;
          const projectId = await resolveProjectIdForSession(ctx, session);

          let result: unknown;
          switch (url.pathname) {
            case '/api/km/memory/read':
              result = await knowledgeMemory.memoryRead(ctx, {
                ...(typeof body.scope === 'string' ? { scope: body.scope as 'user' | 'project' } : {}),
                ...(typeof body.name === 'string' ? { name: body.name } : {}),
                ...(typeof body.filename === 'string' ? { filename: body.filename } : {}),
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/memory/search':
              result = await knowledgeMemory.memorySearch(ctx, {
                query: String(body.query ?? ''),
                ...(typeof body.scope === 'string' ? { scope: body.scope as 'user' | 'project' } : {}),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/memory/write':
              result = await knowledgeMemory.memoryWrite(ctx, {
                ...(typeof body.scope === 'string' ? { scope: body.scope as 'user' | 'project' } : {}),
                category: body.category as 'user' | 'feedback' | 'project' | 'reference',
                name: String(body.name ?? ''),
                title: String(body.title ?? ''),
                description: String(body.description ?? ''),
                body: String(body.body ?? ''),
                ...(typeof body.mode === 'string' ? { mode: body.mode as 'create' | 'update' | 'upsert' } : {}),
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/memory/delete':
              result = await knowledgeMemory.memoryDelete(ctx, {
                ...(typeof body.scope === 'string' ? { scope: body.scope as 'user' | 'project' } : {}),
                name: String(body.name ?? ''),
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/memory/consolidate':
              result = await knowledgeMemory.memoryConsolidate(ctx, {
                scope: body.scope as 'user' | 'project',
                sources: Array.isArray(body.sources) ? body.sources.map(String) : [],
                target: body.target as {
                  category: 'user' | 'feedback' | 'project' | 'reference';
                  name: string;
                  title: string;
                  description: string;
                  body: string;
                },
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/skills/load':
              result = await knowledgeMemory.loadSkill(ctx, {
                slug: String(body.slug ?? ''),
                ...(workingDir ? { workingDir } : {}),
              });
              break;
            case '/api/km/mcp/list-tools': {
              const tm = session?.teammateSlug
                ? await identityTeam.getTeammate(ctx, { slugOrId: session.teammateSlug }).catch(() => null)
                : null;
              result = await knowledgeMemory.mcpListTools(ctx, {
                ...(typeof body.serverId === 'string' ? { serverId: body.serverId } : {}),
                ...(tm && Array.isArray(tm.allowedMcpTools) ? { allowedQualifiedTools: tm.allowedMcpTools } : {}),
                includeDrifted: false,
              });
              break;
            }
            case '/api/km/mcp/describe-tool':
              result = await knowledgeMemory.mcpDescribeTool(ctx, {
                serverId: String(body.serverId ?? ''),
                toolName: String(body.toolName ?? ''),
              });
              break;
            case '/api/km/mcp/call-tool': {
              const tm = session?.teammateSlug
                ? await identityTeam.getTeammate(ctx, { slugOrId: session.teammateSlug }).catch(() => null)
                : null;
              result = await knowledgeMemory.mcpCallTool(ctx, {
                serverId: String(body.serverId ?? ''),
                toolName: String(body.toolName ?? ''),
                ...(tm && Array.isArray(tm.allowedMcpTools) ? { allowedQualifiedTools: tm.allowedMcpTools } : {}),
                ...(body.arguments && typeof body.arguments === 'object'
                  ? { arguments: body.arguments as Record<string, unknown> }
                  : {}),
              });
              break;
            }
            case '/api/km/kb/search':
              result = await knowledgeMemory.kbSearch(ctx, {
                query: String(body.query ?? ''),
                ...(projectId ? { ownerKind: 'project' as const, ownerId: projectId } : {}),
                ...(typeof body.kbSlug === 'string' ? { kbSlug: body.kbSlug } : {}),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
              });
              break;
            case '/api/km/assets/list':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.assetList(ctx, {
                projectId,
                ...(typeof body.kind === 'string'
                  ? { kind: body.kind as 'static' | 'document' | 'artifact' | 'image' }
                  : {}),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
              });
              break;
            case '/api/km/assets/get': {
              const fetched = await knowledgeMemory.assetGet(ctx, { uriOrId: String(body.uriOrId ?? '') });
              if (projectId && fetched.asset.projectId !== projectId) {
                throw new RakkoError('FORBIDDEN', 'Cannot access assets belonging to another project');
              }
              result = fetched;
              break;
            }
            case '/api/km/assets/put':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.assetPut(ctx, {
                projectId,
                name: String(body.name ?? ''),
                textContent: String(body.content ?? ''),
                ...(typeof body.kind === 'string'
                  ? { kind: body.kind as 'static' | 'document' | 'artifact' | 'image' }
                  : { kind: 'artifact' as const }),
                ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
                ...(typeof body.indexInKb === 'boolean' ? { indexInKb: body.indexInKb } : {}),
                ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
                sourceSessionId: tokenRec.sessionId,
              });
              break;
            case '/api/km/context/list':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result =
                typeof body.query === 'string' && body.query.trim()
                  ? await knowledgeMemory.contextSearch(ctx, {
                      projectId,
                      query: body.query.trim(),
                      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
                    })
                  : await knowledgeMemory.contextList(ctx, {
                      projectId,
                      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
                    });
              break;
            case '/api/km/wiki/read':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiRead(ctx, {
                projectId,
                path: String(body.path ?? 'wiki/index.md'),
                ...(typeof body.version === 'number' ? { version: body.version } : {}),
              });
              break;
            case '/api/km/wiki/history':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiHistory(ctx, {
                projectId,
                ...(typeof body.path === 'string' && body.path.trim() ? { path: body.path.trim() } : {}),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
              });
              break;
            case '/api/km/wiki/diff':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiDiff(ctx, {
                projectId,
                path: String(body.path ?? ''),
                fromVersion: Number(body.fromVersion ?? 1),
                toVersion: Number(body.toVersion ?? 1),
              });
              break;
            case '/api/km/context/locate':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.projectContextLocate(ctx, {
                projectId,
                query: String(body.query ?? ''),
                ...(typeof body.asOfSnapshotId === 'string' && body.asOfSnapshotId.trim()
                  ? { asOfSnapshotId: body.asOfSnapshotId.trim() }
                  : session?.contextSnapshotId
                    ? { asOfSnapshotId: session.contextSnapshotId }
                    : {}),
                ...(typeof body.includeHistory === 'boolean' ? { includeHistory: body.includeHistory } : {}),
                ...(typeof body.expandLinks === 'boolean' ? { expandLinks: body.expandLinks } : {}),
                ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
              });
              break;
            case '/api/km/wiki/write': {
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              let allowedWritePaths: string[] | undefined;
              let teammateSlug = session?.teammateSlug;
              if (teammateSlug) {
                const tm = await identityTeam.getTeammate(ctx, { slugOrId: teammateSlug }).catch(() => null);
                const projBindings = await identityTeam.listProjectTeammates(ctx, { projectId }).catch(() => []);
                const binding = projBindings.find((b) => b.teammate.slug === teammateSlug);
                allowedWritePaths = binding?.binding.wikiWritePathsOverride ?? tm?.wikiWritePaths;
              }
              result = await knowledgeMemory.wikiWrite(ctx, {
                projectId,
                path: String(body.path ?? ''),
                content: String(body.content ?? ''),
                ...(typeof body.title === 'string' ? { title: body.title } : {}),
                ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
                ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
                ...(teammateSlug ? { teammateSlug } : {}),
                ...(allowedWritePaths ? { allowedWritePaths } : {}),
                ...(typeof body.logSummary === 'string' ? { logSummary: body.logSummary } : {}),
              });
              break;
            }
            case '/api/km/wiki/search':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiSearch(ctx, {
                projectId,
                query: String(body.query ?? ''),
                ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
              });
              break;
            case '/api/km/wiki/lint':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiLint(ctx, { projectId });
              break;
            case '/api/km/wiki/neighbors':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiGetNeighbors(ctx, {
                projectId,
                path: String(body.path ?? ''),
                ...(body.depth === 2 ? { depth: 2 } : body.depth === 1 ? { depth: 1 } : {}),
                ...(typeof body.includeBacklinks === 'boolean' ? { includeBacklinks: body.includeBacklinks } : {}),
              });
              break;
            case '/api/km/wiki/ingest':
              if (!projectId) {
                throw new RakkoError('INVALID_PARAMS', 'Current session is not bound to a registered project');
              }
              result = await knowledgeMemory.wikiIngestRaw(ctx, {
                projectId,
                assetUriOrId: String(body.assetUriOrId ?? ''),
                ...(typeof body.autoUpdateIndex === 'boolean' ? { autoUpdateIndex: body.autoUpdateIndex } : {}),
                ...(session?.teammateSlug ? { teammateSlug: session.teammateSlug } : {}),
              });
              break;
            default:
              throw new RakkoError('NOT_FOUND', `Unknown KM endpoint: ${url.pathname}`);
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message, details: rk.details } }));
        }
      })();
      return;
    }

    // Stage B1: Host-authenticated Orca Lead & Worker HTTP bridge for Pi (/api/orca/*)
    if (req.method === 'POST' && url.pathname.startsWith('/api/orca/')) {
      void (async () => {
        try {
          const rawSessionToken = req.headers['x-rakko-session-token'];
          if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
            throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
          }
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          const ctx = db.createRequestContext(`trc_orca_${Date.now()}`);
          const session = await sessionRuntime.getSession(ctx, { sessionId: tokenRec.sessionId }).catch(() => null);
          const callerBinding = orcaCoordinator.getBindingForSession(tokenRec.sessionId);

          let result: unknown;
          if (url.pathname === '/api/orca/worker/send-to-lead') {
            if (!callerBinding || callerBinding.orcaRole !== 'worker') {
              throw new RakkoError('FORBIDDEN', 'Only Orca Worker sessions can call send_to_lead');
            }
            result = await orcaCoordinator.sendToLead(ctx, {
              binding: callerBinding,
              workerIdParam: typeof body.workerId === 'string' ? body.workerId : undefined,
              message: String(body.message ?? ''),
              statusHint: typeof body.statusHint === 'string' ? (body.statusHint as 'in_review' | 'blocked' | 'info') : undefined,
              delivery: typeof body.delivery === 'string' ? (body.delivery as 'queue' | 'steer') : undefined,
              silent: typeof body.silent === 'boolean' ? body.silent : undefined,
              artifacts: Array.isArray(body.artifacts) ? body.artifacts.map(String) : undefined,
            });
          } else if (url.pathname.startsWith('/api/orca/lead/')) {
            if (callerBinding?.orcaRole === 'worker') {
              throw new RakkoError('FORBIDDEN', 'Orca Worker sessions cannot call Lead orchestration tools');
            }
            const toolName = url.pathname.slice('/api/orca/lead/'.length);
            const requireLeadTeamId = () => {
              const teamId = callerBinding?.orcaRole === 'lead' ? callerBinding.teamId : undefined;
              if (!teamId) throw new RakkoError('CONFLICT', 'No active Orca team for this session; call start_team first');
              return teamId;
            };

            switch (toolName) {
              case 'start_team': {
                const projectId = await resolveProjectIdForSession(ctx, session);
                result = await orcaCoordinator.startTeam(ctx, {
                  leadSessionId: tokenRec.sessionId,
                  title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : session?.title ?? 'Orca Team',
                  workingDir: session?.workingDir ?? process.cwd(),
                  projectId,
                  savedTeamId: typeof body.savedTeamId === 'string' ? body.savedTeamId : undefined,
                  defaultPermissionMode: typeof body.defaultPermissionMode === 'string' ? (body.defaultPermissionMode as 'read-only' | 'workspace-write' | 'full-access') : undefined,
                });
                break;
              }
              case 'create_workers':
                result = await orcaCoordinator.createWorkers(ctx, {
                  teamId: requireLeadTeamId(),
                  workers: Array.isArray(body.workers) ? (body.workers as Parameters<OrcaCoordinatorService['createWorkers']>[1]['workers']) : [],
                });
                break;
              case 'list_workers':
                result = await orcaCoordinator.listWorkers(ctx, {
                  teamId: requireLeadTeamId(),
                  includeArchived: Boolean(body.includeArchived),
                });
                break;
              case 'switch_focus':
                result = await orcaCoordinator.switchFocus(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                });
                break;
              case 'send_to_worker':
                result = await orcaCoordinator.sendToWorker(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  message: String(body.message ?? ''),
                  delivery: typeof body.delivery === 'string' ? (body.delivery as 'queue' | 'steer') : undefined,
                  batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
                });
                break;
              case 'interrupt_worker':
                result = await orcaCoordinator.interruptWorker(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  message: String(body.message ?? ''),
                  batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
                });
                break;
              case 'get_worker_queue_status':
                result = await orcaCoordinator.queueGet(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                });
                break;
              case 'update_queued_message':
                result = await orcaCoordinator.queueUpdate(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                  message: String(body.message ?? ''),
                  expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
                });
                break;
              case 'cancel_queued_message':
                result = await orcaCoordinator.queueCancel(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                  expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
                });
                break;
              case 'merge_queued_messages':
                result = await orcaCoordinator.queueMerge(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageIds: Array.isArray(body.queuedMessageIds) ? body.queuedMessageIds.map(String) : [],
                  message: String(body.message ?? ''),
                  expectedVersion: Number(body.expectedVersion ?? 0),
                });
                break;
              case 'move_queued_message':
                result = await orcaCoordinator.queueMove(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                  position: Number(body.position ?? 0),
                  expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
                });
                break;
              case 'hold_queued_message':
                result = await orcaCoordinator.queueHold(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                  expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
                });
                break;
              case 'release_queue_hold':
                result = await orcaCoordinator.queueRelease(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                  expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
                });
                break;
              case 'steer_queued_message':
                result = await orcaCoordinator.queueSteer(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
                  queuedMessageId: String(body.queuedMessageId ?? ''),
                });
                break;
              case 'update_worker':
                result = await orcaCoordinator.updateWorker(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  role: typeof body.role === 'string' ? body.role : undefined,
                  label: typeof body.label === 'string' ? body.label : undefined,
                });
                break;
              case 'set_worker_runtime':
                result = await orcaCoordinator.setWorkerRuntime(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  harness: typeof body.harness === 'string' ? (body.harness as RuntimeKind) : undefined,
                  modelGroup: typeof body.modelGroup === 'string' ? body.modelGroup : undefined,
                  permissionMode: typeof body.permissionMode === 'string' ? (body.permissionMode as 'read-only' | 'workspace-write' | 'full-access') : undefined,
                  executionNodeId: typeof body.executionNodeId === 'string' ? body.executionNodeId : undefined,
                });
                break;
              case 'idle_worker':
                result = await orcaCoordinator.idleWorker(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  reason: typeof body.reason === 'string' ? body.reason : undefined,
                });
                break;
              case 'archive_worker':
                result = await orcaCoordinator.archiveWorker(ctx, {
                  teamId: requireLeadTeamId(),
                  workerRef: String(body.workerRef ?? ''),
                  diffDisposition: typeof body.diffDisposition === 'string' ? (body.diffDisposition as 'merge' | 'keep_branch' | 'discard') : undefined,
                });
                break;
              case 'end_team':
                result = await orcaCoordinator.endTeam(ctx, {
                  teamId: requireLeadTeamId(),
                  archiveWorkers: typeof body.archiveWorkers === 'boolean' ? body.archiveWorkers : undefined,
                  diffDisposition: typeof body.diffDisposition === 'string' ? (body.diffDisposition as 'merge' | 'keep_branch' | 'discard') : undefined,
                });
                break;
              case 'wait_for_batch':
                result = await orcaCoordinator.waitForBatch(ctx, {
                  teamId: requireLeadTeamId(),
                  batchId: String(body.batchId ?? ''),
                  timeoutSec: typeof body.timeoutSec === 'number' ? body.timeoutSec : undefined,
                });
                break;
              case 'read_report':
                result = await orcaCoordinator.readReport(ctx, {
                  teamId: requireLeadTeamId(),
                  reportId: String(body.reportId ?? ''),
                  offset: typeof body.offset === 'number' ? body.offset : undefined,
                  limit: typeof body.limit === 'number' ? body.limit : undefined,
                });
                break;
              case 'list_saved_teams':
                result = await orcaCoordinator.listSavedTeams(ctx);
                break;
              case 'save_team':
                result = await orcaCoordinator.saveTeam(ctx, {
                  savedTeamId: typeof body.savedTeamId === 'string' ? body.savedTeamId : undefined,
                  name: String(body.name ?? ''),
                  defaultPermissionMode: typeof body.defaultPermissionMode === 'string' ? (body.defaultPermissionMode as 'read-only' | 'workspace-write' | 'full-access') : undefined,
                  members: Array.isArray(body.members) ? (body.members as Parameters<OrcaCoordinatorService['saveTeam']>[1]['members']) : [],
                  expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
                });
                break;
              case 'delete_saved_team':
                result = await orcaCoordinator.deleteSavedTeam(ctx, { savedTeamId: String(body.savedTeamId ?? '') });
                break;
              default:
                throw new RakkoError('NOT_FOUND', `Unknown Orca tool: ${toolName}`);
            }
          } else {
            throw new RakkoError('NOT_FOUND', `Unknown Orca endpoint: ${url.pathname}`);
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message, details: rk.details } }));
        }
      })();
      return;
    }

    // Stage B2.5: Host-authenticated Flow Copilot HTTP bridge (/api/copilot/*) for Canvas SOP Architect sessions
    if (req.method === 'POST' && url.pathname.startsWith('/api/copilot/')) {
      void (async () => {
        try {
          const rawSessionToken = req.headers['x-rakko-session-token'];
          if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
            throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
          }
          const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          const ctx = db.createRequestContext(`trc_copilot_${Date.now()}`);
          const session = await sessionRuntime.getSession(ctx, { sessionId: tokenRec.sessionId }).catch(() => null);
          if (!session || session.sessionKind !== 'flow_copilot') {
            throw new RakkoError('FORBIDDEN', 'Copilot tools are restricted to flow_copilot sessions');
          }
          const projectId = await resolveProjectIdForSession(ctx, session);

          let result: unknown;
          switch (url.pathname) {
            case '/api/copilot/teammates/list': {
              const matches = await identityTeam.searchTeammates(ctx, {
                ...(typeof body.query === 'string' ? { query: body.query } : {}),
                ...(body.kind === 'ai' || body.kind === 'human' ? { kind: body.kind } : {}),
                ...(projectId ? { projectId } : {}),
              });
              result = {
                teammates: matches.map((t) => ({
                  slug: t.slug,
                  displayName: t.displayName,
                  kind: t.kind,
                  roleCategory: t.roleCategory,
                  boundToProject: t.boundToProject,
                  modelRoute: t.modelPolicy.primaryRoute,
                  permissionMode: t.permissionMode,
                  worktreeMode: t.worktreeMode,
                  wikiWritePaths: t.wikiWritePaths,
                  humanProfile: t.humanProfile,
                  personaSummary: t.personaPrompt.slice(0, 140),
                })),
              };
              break;
            }
            case '/api/copilot/teammates/create': {
              const kind = body.kind === 'human' ? 'human' : 'ai';
              const created = await identityTeam.upsertTeammate(ctx, {
                slug: String(body.slug ?? ''),
                displayName: String(body.displayName ?? body.slug ?? ''),
                kind,
                ...(typeof body.roleCategory === 'string'
                  ? { roleCategory: body.roleCategory as Parameters<IdentityTeamService['upsertTeammate']>[1]['roleCategory'] }
                  : {}),
                personaPrompt: typeof body.personaPrompt === 'string' ? body.personaPrompt : '',
                ...(typeof body.modelRoute === 'string'
                  ? { modelPolicy: { primaryRoute: body.modelRoute, fallbackRoutes: [] } }
                  : {}),
                ...(typeof body.permissionMode === 'string'
                  ? { permissionMode: body.permissionMode as 'read-only' | 'workspace-write' | 'full-access' }
                  : {}),
                ...(typeof body.worktreeMode === 'string'
                  ? { worktreeMode: body.worktreeMode as 'shared_root' | 'isolated_worktree' | 'cua_sandbox' }
                  : {}),
                ...(Array.isArray(body.boundSkills) ? { boundSkills: body.boundSkills.map(String) } : {}),
                ...(Array.isArray(body.wikiWritePaths) ? { wikiWritePaths: body.wikiWritePaths.map(String) } : {}),
                ...(body.humanProfile && typeof body.humanProfile === 'object'
                  ? { humanProfile: body.humanProfile as Parameters<IdentityTeamService['upsertTeammate']>[1]['humanProfile'] }
                  : {}),
                ...(projectId ? { bindProjectId: projectId } : {}),
              });
              result = { teammate: created, boundToProject: Boolean(projectId) };
              break;
            }
            case '/api/copilot/workflows/list': {
              const allWfs = await workflowOrchestrator.listWorkflows(ctx, {
                ...(projectId ? { projectId, includeGlobal: true } : {}),
              });
              const filtered = body.verifiedOnly ? allWfs.filter((w) => Boolean(w.lastVerifiedRunId)) : allWfs;
              result = {
                workflows: filtered.map((w) => ({
                  slug: w.slug,
                  name: w.name,
                  version: w.version,
                  status: w.status,
                  verified: Boolean(w.lastVerifiedRunId),
                  inputs: Object.keys(w.definition.inputs),
                  nodeCount: w.definition.nodes.length,
                })),
              };
              break;
            }
            case '/api/copilot/capabilities/list': {
              const [skillsRes, mcpTools, hostedApps] = await Promise.all([
                knowledgeMemory.listSkills(ctx, { workingDir: session.workingDir }).catch(() => ({ skills: [] })),
                knowledgeMemory.mcpListTools(ctx, { includeDrifted: false }).catch(() => []),
                appHosting.listApps(ctx).catch(() => []),
              ]);
              result = {
                skills: skillsRes.skills.map((s) => ({ slug: s.slug, name: s.name, description: s.description })),
                mcpTools: mcpTools.map((t) => ({ qualifiedName: t.qualifiedName, description: t.shortDescription })),
                plugins: hostedApps.map((a) => ({ slug: a.slug, name: a.name, status: a.status })),
              };
              break;
            }
            case '/api/copilot/workflow/get': {
              const saved = await workflowOrchestrator.listWorkflows(ctx, {
                ...(projectId ? { projectId, includeGlobal: true } : {}),
              });
              const activeDraft = copilotDraftBySession.get(session.id) ?? null;
              const bySlug =
                typeof body.slug === 'string' && body.slug.trim()
                  ? saved.find((w) => w.slug === body.slug)
                  : saved[0];
              result = {
                activeDraft: activeDraft ?? bySlug?.definition ?? null,
                workflows: saved.map((w) => ({
                  id: w.id,
                  slug: w.slug,
                  name: w.name,
                  version: w.version,
                  status: w.status,
                  projectId: w.projectId,
                  verified: Boolean(w.lastVerifiedRunId),
                })),
              };
              break;
            }
            case '/api/copilot/workflow/apply-draft': {
              const parsed = WorkflowDslV1Schema.parse(body.dsl);
              const validated = await workflowOrchestrator.validateWorkflow(ctx, { definition: parsed });
              const autoPos = computeAutoLayoutPositions(validated.definition);
              const laidOut: WorkflowDslV1 = {
                ...validated.definition,
                nodes: validated.definition.nodes.map((n) => {
                  if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) return n;
                  const pos = autoPos[n.id] ?? { x: 80, y: 120 };
                  return { ...n, ui: { x: pos.x, y: pos.y } };
                }),
              };
              copilotDraftBySession.set(session.id, laidOut);

              // Auto-bind referenced existing teammates & surface any missing teammates for user confirmation
              const existingTms = await identityTeam.listTeammates(ctx).catch(() => []);
              const existingSlugSet = new Set(existingTms.map((t) => t.slug));
              const explicitMissing: MissingTeammateDraft[] = [];
              if (Array.isArray(body.missingTeammates)) {
                for (const item of body.missingTeammates) {
                  const parsedItem = MissingTeammateDraftSchema.safeParse(item);
                  if (parsedItem.success && !existingSlugSet.has(parsedItem.data.slug)) {
                    explicitMissing.push(parsedItem.data);
                  }
                }
              }
              const missingBySlug = new Map<string, MissingTeammateDraft>(explicitMissing.map((m) => [m.slug, m]));

              const reusedSlugs = new Set<string>(
                Array.isArray(body.reusedTeammateSlugs) ? body.reusedTeammateSlugs.map(String) : [],
              );
              const createdSlugs = Array.isArray(body.createdTeammateSlugs) ? body.createdTeammateSlugs.map(String) : [];

              for (const n of laidOut.nodes) {
                const candidateAi = typeof n.config.teammateSlug === 'string' ? n.config.teammateSlug.trim() : '';
                if (candidateAi) {
                  if (existingSlugSet.has(candidateAi)) {
                    reusedSlugs.add(candidateAi);
                  } else if (!missingBySlug.has(candidateAi)) {
                    missingBySlug.set(candidateAi, {
                      slug: candidateAi,
                      displayName: n.label || candidateAi,
                      kind: 'ai',
                      roleCategory: 'developer',
                      personaPrompt: typeof n.config.prompt === 'string' ? n.config.prompt.slice(0, 400) : '',
                      permissionMode: 'workspace-write',
                      boundSkills: [],
                      reason: `画布节点「${n.label || n.id}」引用了尚未创建的 AI 伙伴 @${candidateAi}`,
                    });
                  }
                }
                const humanSlugs: string[] = [];
                if (typeof n.config.approverTeammateSlug === 'string' && n.config.approverTeammateSlug.trim()) {
                  humanSlugs.push(n.config.approverTeammateSlug.trim());
                }
                if (Array.isArray(n.config.approverTeammateSlugs)) {
                  for (const s of n.config.approverTeammateSlugs) {
                    if (typeof s === 'string' && s.trim()) humanSlugs.push(s.trim());
                  }
                }
                for (const hs of humanSlugs) {
                  if (existingSlugSet.has(hs)) {
                    reusedSlugs.add(hs);
                  } else if (!missingBySlug.has(hs)) {
                    missingBySlug.set(hs, {
                      slug: hs,
                      displayName: n.label || hs,
                      kind: 'human',
                      roleCategory: 'reviewer',
                      personaPrompt: '',
                      permissionMode: 'read-only',
                      boundSkills: [],
                      reason: `审批节点「${n.label || n.id}」引用了尚未创建的真人审批伙伴 @${hs}`,
                    });
                  }
                }
              }

              if (projectId) {
                for (const slug of new Set<string>([...reusedSlugs, ...createdSlugs])) {
                  if (existingSlugSet.has(slug)) {
                    await identityTeam.bindProjectTeammate(ctx, { projectId, teammateSlugOrId: slug }).catch(() => {});
                  }
                }
              }

              const proposal = {
                proposalId: createPrefixedId(ID_PREFIXES.workflow),
                ...(projectId ? { projectId } : {}),
                workflowSlug: laidOut.metadata.slug,
                summary: typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim() : '已生成 SOP 流程草稿',
                dsl: laidOut,
                reusedTeammateSlugs: [...reusedSlugs].filter((s) => existingSlugSet.has(s)),
                createdTeammateSlugs: createdSlugs,
                missingTeammates: [...missingBySlug.values()],
              };
              await sessionRuntime.appendEvent(ctx, {
                sessionId: session.id,
                topic: 'workflow.draft.proposed',
                data: proposal,
              });
              result = {
                applied: true,
                proposalId: proposal.proposalId,
                nodeCount: laidOut.nodes.length,
                edgeCount: laidOut.edges.length,
                missingTeammateCount: proposal.missingTeammates.length,
              };
              break;
            }
            case '/api/copilot/workflow/test-run': {
              const rawDsl = body.dsl ? WorkflowDslV1Schema.parse(body.dsl) : copilotDraftBySession.get(session.id);
              if (!rawDsl) {
                throw new RakkoError('INVALID_PARAMS', 'No workflow draft available; call copilot_apply_workflow_draft first');
              }
              const detail = await workflowOrchestrator.startTestRun(ctx, {
                definition: rawDsl,
                ...(body.inputs && typeof body.inputs === 'object' ? { inputs: body.inputs as Record<string, unknown> } : {}),
                ...(projectId ? { projectId } : {}),
                workingDir: session.workingDir,
              });
              result = {
                runId: detail.run.id,
                status: detail.run.status,
                pendingGateNodeId: detail.run.pendingGateNodeId,
                error: detail.run.error,
                steps: detail.steps.map((s) => ({
                  nodeId: s.nodeId,
                  nodeType: s.nodeType,
                  status: s.status,
                  error: s.error,
                })),
              };
              break;
            }
            default:
              throw new RakkoError('NOT_FOUND', `Unknown Copilot endpoint: ${url.pathname}`);
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          const rk = toRakkoError(err);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message, details: rk.details } }));
        }
      })();
      return;
    }

    // Standalone hosted micro-app capability bridge (/api/app-bridge/v1/*) authenticated via app_capability_token (APP-08/09)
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

    // KM-07: Inbound HMAC-SHA256 verified schedule webhook (/hooks/schedule/:scheduleId)
    if (req.method === 'POST' && url.pathname.startsWith('/hooks/schedule/')) {
      const scheduleId = decodeURIComponent(url.pathname.slice('/hooks/schedule/'.length));
      void (async () => {
        const traceId = createPrefixedId(ID_PREFIXES.sessionEvent);
        try {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const sigHeader = String(req.headers['x-rakko-signature'] ?? '');
          const tsHeader = Number(req.headers['x-rakko-timestamp'] ?? '0');
          const result = await knowledgeMemory.scheduleTriggerWebhook(db.createRequestContext(traceId), {
            scheduleId,
            rawBody,
            signatureHex: sigHeader,
            timestampSec: tsHeader,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          const rk = toRakkoError(err, traceId);
          res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: rk.toPayload() }));
        }
      })();
      return;
    }

    // All /api/* routes require local_access_token (SEC-01)
    if (url.pathname.startsWith('/api/')) {
      const token = extractRequestToken(req, url);
      if (!timingSafeTokenMatch(token, localAccessToken)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid local access token' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/cookie') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `rakko_solo_token=${encodeURIComponent(localAccessToken)}; HttpOnly; SameSite=Strict; Path=/`,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/context') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'solo', tenant: db.tenant }));
        return;
      }
    }

    // Single-process production web UI static serving (apps/web/dist) with SEC-01 cookie bootstrap
    const webDist = opts.webDistDir ?? path.join(process.cwd(), 'apps', 'web', 'dist');
    if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/proxy/') && fs.existsSync(path.join(webDist, 'index.html'))) {
      const urlToken = url.searchParams.get('token');
      const reqRel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const resolvedFile = path.resolve(webDist, reqRel);
      const safeFile =
        resolvedFile.startsWith(path.resolve(webDist)) && fs.existsSync(resolvedFile) && fs.statSync(resolvedFile).isFile()
          ? resolvedFile
          : path.join(webDist, 'index.html');
      const ext = path.extname(safeFile).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
      };
      const headers: Record<string, string> = {
        'content-type': mimeMap[ext] ?? 'application/octet-stream',
        'cache-control':
          ext === '.html'
            ? 'no-store'
            : reqRel.startsWith('assets/')
              ? 'public, max-age=31536000, immutable'
              : 'no-cache',
      };
      if (urlToken && timingSafeTokenMatch(urlToken, localAccessToken)) {
        headers['set-cookie'] = `rakko_solo_token=${encodeURIComponent(localAccessToken)}; HttpOnly; SameSite=Strict; Path=/`;
      }
      res.writeHead(200, headers);
      res.end(fs.readFileSync(safeFile));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const reqHost = req.headers.host ?? '';
    const origin = req.headers.origin;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname !== '/ws' || !LOOPBACK_HOST_RE.test(reqHost) || !isOriginAllowed(origin, opts.allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const providedToken = extractRequestToken(req, url);
    if (!timingSafeTokenMatch(providedToken, localAccessToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const subs = new Map<string, StreamChannel>();
    const ptyUnsubs = new Map<string, () => void>();
    const ptyClientToServer = new Map<string, string>();
    clientSubs.set(ws, subs);

    ws.on('close', () => {
      clientSubs.delete(ws);
      for (const unsub of ptyUnsubs.values()) unsub();
      ptyUnsubs.clear();
      ptyClientToServer.clear();
    });

    ws.on('message', async (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        sendFrame(ws, {
          type: 'rpc.res',
          id: 'parse',
          ok: false,
          error: new RakkoError('INVALID_PARAMS', 'Invalid JSON frame').toPayload(),
        });
        return;
      }

      const parsed = ClientWsFrameSchema.safeParse(json);
      if (!parsed.success) {
        const frameId =
          json && typeof json === 'object' && 'id' in json && typeof (json as { id: unknown }).id === 'string'
            ? (json as { id: string }).id
            : 'unknown';
        sendFrame(ws, {
          type: 'rpc.res',
          id: frameId,
          ok: false,
          error: new RakkoError('INVALID_PARAMS', 'Invalid WebSocket frame', {
            details: parsed.error.flatten(),
          }).toPayload(),
        });
        return;
      }

      const frame = parsed.data;
      if (frame.type === 'ping') {
        sendFrame(ws, { type: 'pong', ts: frame.ts });
        return;
      }

      if (frame.type === 'stream.subscribe') {
        subs.set(frame.subscriptionId, frame.channel);
        if (frame.channel.kind === 'session') {
          const missed = db.listSessionEventsAfter(frame.channel.sessionId, frame.channel.afterSeq);
          for (const ev of missed) {
            sendFrame(ws, {
              type: 'stream.event',
              subscriptionId: frame.subscriptionId,
              topic: ev.topic,
              seq: ev.seq,
              data: ev.data,
            });
          }
        } else if (frame.channel.kind === 'orca_team') {
          const snap = await orcaCoordinator
            .getTeam(db.createRequestContext(`tr_sub_${Date.now()}`), { teamId: frame.channel.teamId })
            .catch(() => null);
          if (snap) {
            sendFrame(ws, {
              type: 'stream.event',
              subscriptionId: frame.subscriptionId,
              topic: 'orca.team.updated',
              data: snap,
            });
          }
        } else if (frame.channel.kind === 'workflow_run') {
          const snap = await workflowOrchestrator
            .getRun(db.createRequestContext(`tr_sub_${Date.now()}`), { runId: frame.channel.runId })
            .catch(() => null);
          if (snap) {
            sendFrame(ws, {
              type: 'stream.event',
              subscriptionId: frame.subscriptionId,
              topic: 'workflow.run.updated',
              data: snap,
            });
          }
        }
        return;
      }

      if (frame.type === 'stream.unsubscribe') {
        subs.delete(frame.subscriptionId);
        return;
      }

      if (frame.type === 'pty.open') {
        try {
          const info = workspaceNode.ptyManager.open({
            cwd: frame.cwd,
            cols: frame.cols,
            rows: frame.rows,
          });
          const unsub = workspaceNode.ptyManager.subscribe(
            info.ptyId,
            (chunk) => {
              sendFrame(ws, {
                type: 'pty.data',
                ptyId: frame.ptyId,
                dataBase64: Buffer.from(chunk, 'utf8').toString('base64'),
              });
            },
            (exitCode) => {
              sendFrame(ws, { type: 'pty.exit', ptyId: frame.ptyId, exitCode });
              ptyUnsubs.delete(frame.ptyId);
              ptyClientToServer.delete(frame.ptyId);
            },
          );
          ptyUnsubs.set(frame.ptyId, () => {
            unsub();
            void workspaceNode.ptyManager.close(info.ptyId);
          });
          ptyClientToServer.set(frame.ptyId, info.ptyId);
        } catch (err) {
          sendFrame(ws, {
            type: 'pty.exit',
            ptyId: frame.ptyId,
            exitCode: 1,
          });
          logger.warn('PTY open failed', { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (frame.type === 'pty.resize') {
        const realId = ptyClientToServer.get(frame.ptyId);
        if (realId) {
          workspaceNode.ptyManager.resize(realId, frame.cols, frame.rows);
        }
        return;
      }

      if (frame.type === 'pty.data') {
        const realId = ptyClientToServer.get(frame.ptyId);
        if (realId) {
          try {
            workspaceNode.ptyManager.write(realId, Buffer.from(frame.dataBase64, 'base64').toString('utf8'));
          } catch {
            // PTY closed
          }
        }
        return;
      }

      if (frame.type === 'pty.close') {
        const unsub = ptyUnsubs.get(frame.ptyId);
        unsub?.();
        ptyUnsubs.delete(frame.ptyId);
        ptyClientToServer.delete(frame.ptyId);
        return;
      }

      if (frame.type === 'rpc.req') {
        const traceId = createPrefixedId(ID_PREFIXES.sessionEvent);
        const dotIdx = frame.method.indexOf('.');
        if (dotIdx <= 0 || dotIdx === frame.method.length - 1) {
          sendFrame(ws, {
            type: 'rpc.res',
            id: frame.id,
            ok: false,
            error: new RakkoError('INVALID_PARAMS', `Method must be "<service>.<method>": "${frame.method}"`, {
              traceId,
            }).toPayload(),
          });
          return;
        }
        const service = frame.method.slice(0, dotIdx) as ServiceName;
        const method = frame.method.slice(dotIdx + 1);
        const ctx = db.createRequestContext(traceId, frame.idempotencyKey);
        try {
          const result = await transport.invoke(service, method, ctx, frame.params);
          sendFrame(ws, { type: 'rpc.res', id: frame.id, ok: true, result });
        } catch (err) {
          sendFrame(ws, {
            type: 'rpc.res',
            id: frame.id,
            ok: false,
            error: toRakkoError(err, traceId).toPayload(),
          });
        }
      }
    });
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
      for (const ws of wss.clients) {
        ws.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (sandboxHandle) await sandboxHandle.close();
      await orcaCoordinator.close();
      await sessionRuntime.close();
      await workspaceNode.close();
      await appHosting.close();
      db.close();
    },
  };
}
