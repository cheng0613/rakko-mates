import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { RakkoError, type RuntimeKind } from '@rakko/contracts';
import type { InMemoryEventBus, ServiceRegistry } from '@rakko/service-kit';
import { createDemoNotesAppBundle, type AppHostingService } from '@rakko/service-app-hosting';
import type { IdentityTeamService } from '@rakko/service-identity-team';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { OrcaCoordinatorService, createOrcaCoordinatorService } from '@rakko/service-orca-coordinator';
import {
  FakeHarnessAdapter,
  PiAdapter,
  createAcpAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpenCodeAdapter,
  type AgentAdapter,
  type PiRuntimeVersionManager,
  type SessionRuntimeRepository,
  type SessionRuntimeService,
  type createSessionRuntimeService,
} from '@rakko/service-session-runtime';
import { mergeCapabilityOverlay, type WorkflowOrchestratorService } from '@rakko/service-workflow-orchestrator';
import {
  CONTAINER_AGENT_DIR,
  CONTAINER_PI_ROOT,
  CONTAINER_WORKSPACE_DIR,
  type WorkspaceNodeService,
} from '@rakko/service-workspace-node';
import { executeAppBridgeMethod, type SandboxServerHandle } from './app-sandbox-server.js';
import type { SoloDatabase } from './db.js';
import type { ProjectIdResolver } from './routes/http-utils.js';
import type { WsHub } from './ws-handler.js';

export function createProjectIdResolver(workspaceNode: WorkspaceNodeService): ProjectIdResolver {
  return async (ctx, session) => {
    if (session?.projectId) return session.projectId;
    if (!session?.workingDir) return undefined;
    const projs = await workspaceNode.listProjects(ctx).catch(() => []);
    const normWd = path.resolve(session.workingDir).toLowerCase();
    return projs.find((p) => {
      const normRoot = path.resolve(p.rootPath).toLowerCase();
      return normWd === normRoot || normWd.startsWith(`${normRoot}${path.sep}`);
    })?.id;
  };
}

export interface SoloAppHostingRegistryDeps {
  registry: ServiceRegistry;
  appHosting: AppHostingService;
  modelGateway: ModelGatewayService;
  knowledgeMemory: KnowledgeMemoryService;
  getSandboxHandle: () => SandboxServerHandle | null;
  getBaseUrl: () => string;
  getWorkflowOrchestrator: () => WorkflowOrchestratorService | null;
}

export function registerSoloAppHostingEndpoints(deps: SoloAppHostingRegistryDeps): void {
  const { registry, appHosting, modelGateway, knowledgeMemory, getSandboxHandle, getBaseUrl, getWorkflowOrchestrator } =
    deps;

  registry.register('app-hosting', 'getRuntimeConfig', async () => {
    const sandboxHandle = getSandboxHandle();
    return {
      sandboxOrigin: sandboxHandle?.origin ?? '',
      sandboxPort: sandboxHandle?.port ?? 0,
      bridgeOrigin: getBaseUrl(),
    };
  });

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
    const install = !input.escalatePermissions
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
    const workflowOrchestrator = getWorkflowOrchestrator();
    return executeAppBridgeMethod(
      {
        appHosting,
        modelGateway,
        knowledgeMemory,
        ...(workflowOrchestrator ? { workflowOrchestrator } : {}),
      },
      ctx,
      payload,
      input.method,
      input.payload ?? {},
    );
  });
}

export interface SessionRuntimeWiringDeps {
  db: SoloDatabase;
  eventBus: InMemoryEventBus;
  repository: SessionRuntimeRepository;
  piRuntimeManager: PiRuntimeVersionManager;
  piUserRoot: string;
  identityTeam: IdentityTeamService;
  modelGateway: ModelGatewayService;
  knowledgeMemory: KnowledgeMemoryService;
  workspaceNode: WorkspaceNodeService;
  wsHub: WsHub;
  resolveProjectIdForSession: ProjectIdResolver;
  getBaseUrl: () => string;
  getOrcaCoordinator: () => OrcaCoordinatorService | null;
  getWorkflowOrchestrator: () => WorkflowOrchestratorService | null;
}

export function createSessionRuntimeOptions(
  deps: SessionRuntimeWiringDeps,
): Parameters<typeof createSessionRuntimeService>[0] {
  const {
    db,
    eventBus,
    repository,
    piRuntimeManager,
    piUserRoot,
    identityTeam,
    modelGateway,
    knowledgeMemory,
    workspaceNode,
    wsHub,
    resolveProjectIdForSession,
    getBaseUrl,
    getOrcaCoordinator,
    getWorkflowOrchestrator,
  } = deps;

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

  return {
    repository,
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

      const activeBaseUrl = getBaseUrl();
      const orcaBinding = getOrcaCoordinator()?.getBindingForSession(session.id) ?? null;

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
          cuaEndpointUrl: `${containerBaseUrl}/api/cua`,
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
        cuaEndpointUrl: `${activeBaseUrl}/api/cua`,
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
      const orcaAppendix = getOrcaCoordinator()?.getPromptAppendixForSession(session.id) ?? '';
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
        const workflowOrchestrator = getWorkflowOrchestrator();
        const projWfs = workflowOrchestrator
          ? await workflowOrchestrator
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
                .map(
                  (t) =>
                    `@${t.slug}(${t.displayName}, kind=${t.kind}, role=${t.roleCategory}${boundSlugs.has(t.slug) ? ', in-project' : ''})`,
                )
                .join('; ')}`
            : 'Available Teammates: none yet — create teammates via copilot_create_teammate as needed.',
          projWfs.length > 0
            ? `Reusable Workflows (${projWfs.length}): ${projWfs
                .slice(0, 12)
                .map((w) => `${w.slug} (v${w.version}, ${w.status}${w.lastVerifiedRunId ? ', verified' : ''})`)
                .join(', ')}`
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
      wsHub.emitEphemeralSessionDelta(sid, ev);
      if (ev.type === 'assistant.text.delta' && ev.text) {
        getOrcaCoordinator()?.onWorkerLiveDelta(sid, ev.text);
      }
    },
    onPersistedEvent: (stored) => wsHub.emitSessionEventToSubscribers(stored),
    onQueueUpdated: (sid, items) => wsHub.emitSessionTopic(sid, 'turn.queue.updated', { sessionId: sid, items }),
  };
}

export interface OrcaRuntimeWiringDeps {
  sessionRuntime: SessionRuntimeService;
  workspaceNode: WorkspaceNodeService;
}

export function createOrcaRuntimeHooks(
  deps: OrcaRuntimeWiringDeps,
): Parameters<typeof createOrcaCoordinatorService>[0]['runtime'] {
  const { sessionRuntime, workspaceNode } = deps;

  return {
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
  };
}

export interface CrossServiceBridgesDeps {
  db: SoloDatabase;
  registry: ServiceRegistry;
  eventBus: InMemoryEventBus;
  knowledgeMemory: KnowledgeMemoryService;
  sessionRuntime: SessionRuntimeService;
  orcaCoordinator: OrcaCoordinatorService;
  workflowOrchestrator: WorkflowOrchestratorService;
  resolveProjectIdForSession: ProjectIdResolver;
}

/**
 * Wires acyclic OrchestrationBridgePort endpoints and EventBus cross-service
 * subscriptions (Orca settled turn relay + B0-03 project context archiving).
 */
export function registerCrossServiceBridges(deps: CrossServiceBridgesDeps): void {
  const {
    db,
    registry,
    eventBus,
    knowledgeMemory,
    sessionRuntime,
    orcaCoordinator,
    workflowOrchestrator,
    resolveProjectIdForSession,
  } = deps;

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
}
