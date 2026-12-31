import type http from 'node:http';
import { RakkoError } from '@rakko/contracts';
import type { IdentityTeamService } from '@rakko/service-identity-team';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { OrcaCoordinatorService } from '@rakko/service-orca-coordinator';
import type { SessionRuntimeService } from '@rakko/service-session-runtime';
import type { SoloDatabase } from '../db.js';
import {
  MAX_INTERNAL_BODY_BYTES,
  readRequestBodyUtf8,
  requireSessionToken,
  sendApiError,
  sendJson,
  type ProjectIdResolver,
} from './http-utils.js';

export interface KmRouteDeps {
  db: SoloDatabase;
  identityTeam: IdentityTeamService;
  knowledgeMemory: KnowledgeMemoryService;
  modelGateway: ModelGatewayService;
  orcaCoordinator: OrcaCoordinatorService;
  sessionRuntime: SessionRuntimeService;
  resolveProjectIdForSession: ProjectIdResolver;
}

/**
 * Stage A4+: Knowledge-Memory, Skills, Wiki & External MCP Gateway endpoints for Pi
 * (/api/km/*), host-authenticated via sessionToken.
 */
export function handleKmRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: KmRouteDeps,
): boolean {
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/km/')) {
    return false;
  }

  const { db, identityTeam, knowledgeMemory, modelGateway, orcaCoordinator, sessionRuntime, resolveProjectIdForSession } =
    deps;

  void (async () => {
    try {
      const tokenRec = requireSessionToken(req, modelGateway);
      const body = JSON.parse((await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES)) || '{}') as Record<
        string,
        unknown
      >;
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
          const teammateSlug = session?.teammateSlug;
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

      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendApiError(res, err);
    }
  })();
  return true;
}
