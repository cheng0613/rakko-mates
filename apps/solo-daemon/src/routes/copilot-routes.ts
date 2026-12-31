import type http from 'node:http';
import {
  ID_PREFIXES,
  MissingTeammateDraftSchema,
  RakkoError,
  WorkflowDslV1Schema,
  createPrefixedId,
  type MissingTeammateDraft,
  type WorkflowDslV1,
} from '@rakko/contracts';
import type { AppHostingService } from '@rakko/service-app-hosting';
import type { IdentityTeamService } from '@rakko/service-identity-team';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { SessionRuntimeService } from '@rakko/service-session-runtime';
import { computeAutoLayoutPositions, type WorkflowOrchestratorService } from '@rakko/service-workflow-orchestrator';
import type { SoloDatabase } from '../db.js';
import {
  MAX_INTERNAL_BODY_BYTES,
  readRequestBodyUtf8,
  requireSessionToken,
  sendApiError,
  sendJson,
  type ProjectIdResolver,
} from './http-utils.js';

export interface CopilotRouteDeps {
  db: SoloDatabase;
  identityTeam: IdentityTeamService;
  knowledgeMemory: KnowledgeMemoryService;
  modelGateway: ModelGatewayService;
  sessionRuntime: SessionRuntimeService;
  workflowOrchestrator: WorkflowOrchestratorService;
  appHosting: AppHostingService;
  copilotDraftBySession: Map<string, WorkflowDslV1>;
  resolveProjectIdForSession: ProjectIdResolver;
}

/**
 * Stage B2.5: Host-authenticated Flow Copilot HTTP bridge (/api/copilot/*) for
 * Canvas SOP Architect sessions.
 */
export function handleCopilotRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: CopilotRouteDeps,
): boolean {
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/copilot/')) {
    return false;
  }

  const {
    db,
    identityTeam,
    knowledgeMemory,
    modelGateway,
    sessionRuntime,
    workflowOrchestrator,
    appHosting,
    copilotDraftBySession,
    resolveProjectIdForSession,
  } = deps;

  void (async () => {
    try {
      const tokenRec = requireSessionToken(req, modelGateway);
      const body = JSON.parse((await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES)) || '{}') as Record<
        string,
        unknown
      >;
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
            typeof body.slug === 'string' && body.slug.trim() ? saved.find((w) => w.slug === body.slug) : saved[0];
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
            throw new RakkoError(
              'INVALID_PARAMS',
              'No workflow draft available; call copilot_apply_workflow_draft first',
            );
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

      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendApiError(res, err);
    }
  })();
  return true;
}
