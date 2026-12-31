import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { ID_PREFIXES, RakkoError, createPrefixedId, toRakkoError } from '@rakko/contracts';
import type { AppHostingService } from '@rakko/service-app-hosting';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { SessionRuntimeService } from '@rakko/service-session-runtime';
import { CONTAINER_WORKSPACE_DIR } from '@rakko/service-workspace-node';
import type { SoloDatabase } from '../db.js';
import {
  MAX_CONTROL_BODY_BYTES,
  MAX_INTERNAL_BODY_BYTES,
  extractRequestToken,
  readRequestBodyUtf8,
  requireSessionToken,
  sendApiError,
  sendJson,
  timingSafeTokenMatch,
} from './http-utils.js';

export interface RuntimeControlRouteDeps {
  db: SoloDatabase;
  modelGateway: ModelGatewayService;
  sessionRuntime: SessionRuntimeService;
  appHosting: AppHostingService;
  getSandboxOrigin: () => string;
}

export interface ScheduleWebhookRouteDeps {
  db: SoloDatabase;
  knowledgeMemory: KnowledgeMemoryService;
}

export interface LocalApiAndStaticDeps {
  db: SoloDatabase;
  localAccessToken: string;
  webDistDir?: string;
}

const STATIC_MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function handleHealthzRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  db: SoloDatabase,
): boolean {
  if (req.method !== 'GET' || url.pathname !== '/healthz') {
    return false;
  }
  sendJson(res, 200, {
    ok: true,
    mode: 'solo',
    db: 'sqlite-wal',
    fts5: db.fts5Available,
    tenant: db.tenant,
  });
  return true;
}

/**
 * Handles sessionToken-authenticated runtime control routes:
 * - POST /policy/check (RT-02 / RT-06)
 * - POST /api/runtime/question (RT-02 / A2-02)
 * - POST /api/forge/validate & /api/forge/pack-draft (APP-04)
 */
export function handleRuntimeControlRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: RuntimeControlRouteDeps,
): boolean {
  const { db, modelGateway, sessionRuntime, appHosting, getSandboxOrigin } = deps;

  // Blocking host tool permission gate for rakko-pi-bridge (RT-02 / RT-06).
  if (req.method === 'POST' && url.pathname === '/policy/check') {
    void (async () => {
      try {
        const rawSessionToken =
          typeof req.headers['x-rakko-session-token'] === 'string' ? req.headers['x-rakko-session-token'] : '';
        const tokenRec = modelGateway.validateSessionToken(rawSessionToken);
        const body = JSON.parse(await readRequestBodyUtf8(req, MAX_CONTROL_BODY_BYTES)) as {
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
          sendJson(res, 200, {
            allow: true,
            ...(evalRes.materializedWorktree ? { materializedWorktree: evalRes.materializedWorktree } : {}),
          });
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
          sendJson(res, 200, {
            ...verdict,
            ...(materializedWorktree ? { materializedWorktree } : {}),
          });
          return;
        }
        sendJson(res, 200, { allow: false, reason: evalRes.reason ?? 'Denied by policy' });
      } catch (err) {
        const rk = toRakkoError(err);
        sendJson(res, rk.httpStatus, { allow: false, reason: rk.message });
      }
    })();
    return true;
  }

  // Non-blocking async user decision endpoint for rakko-pi-bridge (RT-02 / A2-02)
  if (req.method === 'POST' && url.pathname === '/api/runtime/question') {
    void (async () => {
      try {
        // Host authority: sessionId ALWAYS comes from the validated sessionToken, never body
        const tokenRec = requireSessionToken(req, modelGateway);
        const body = JSON.parse((await readRequestBodyUtf8(req, MAX_CONTROL_BODY_BYTES)) || '{}') as {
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
        sendJson(res, 200, { ok: true, result: question });
      } catch (err) {
        const rk = toRakkoError(err);
        sendJson(res, rk.httpStatus, { ok: false, error: { code: rk.code, message: rk.message } });
      }
    })();
    return true;
  }

  // Agent-side rakko_app_forge endpoints (/api/forge/validate, /api/forge/pack-draft) authenticated via sessionToken (APP-04)
  if (req.method === 'POST' && (url.pathname === '/api/forge/validate' || url.pathname === '/api/forge/pack-draft')) {
    void (async () => {
      try {
        const tokenRec = requireSessionToken(req, modelGateway);
        const body = JSON.parse((await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES)) || '{}') as Record<
          string,
          unknown
        >;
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
          sendJson(res, 200, { ok: true, result: report });
          return;
        }

        const forged = await appHosting.forgePackDraft(ctx, {
          sourceDir: resolvedDir,
          ...(typeof body.targetChannel === 'string' ? { targetChannel: body.targetChannel } : {}),
          ...(typeof body.changelog === 'string' ? { changelog: body.changelog } : {}),
          ...(typeof body.devDraftReload === 'boolean' ? { devDraftReload: body.devDraftReload } : {}),
          ...(typeof body.autoApprove === 'boolean' ? { autoApprove: body.autoApprove } : {}),
        });
        const sandboxOrigin = getSandboxOrigin();
        sendJson(res, 200, {
          ok: true,
          result: {
            appId: forged.app.id,
            slug: forged.app.slug,
            version: forged.release.version,
            releaseId: forged.release.id,
            previewUrl: sandboxOrigin ? `${sandboxOrigin}/app/${forged.release.id}/?surface=sidebar` : '',
            preflight: forged.preflight,
          },
        });
      } catch (err) {
        sendApiError(res, err);
      }
    })();
    return true;
  }

  return false;
}

/**
 * KM-07: Inbound HMAC-SHA256 verified schedule webhook (/hooks/schedule/:scheduleId).
 */
export function handleScheduleWebhookRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: ScheduleWebhookRouteDeps,
): boolean {
  if (req.method !== 'POST' || !url.pathname.startsWith('/hooks/schedule/')) {
    return false;
  }

  const scheduleId = decodeURIComponent(url.pathname.slice('/hooks/schedule/'.length));
  void (async () => {
    const traceId = createPrefixedId(ID_PREFIXES.sessionEvent);
    try {
      const rawBody = await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES);
      const sigHeader = String(req.headers['x-rakko-signature'] ?? '');
      const tsHeader = Number(req.headers['x-rakko-timestamp'] ?? '0');
      const result = await deps.knowledgeMemory.scheduleTriggerWebhook(deps.db.createRequestContext(traceId), {
        scheduleId,
        rawBody,
        signatureHex: sigHeader,
        timestampSec: tsHeader,
      });
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const rk = toRakkoError(err, traceId);
      sendJson(res, rk.httpStatus, { ok: false, error: rk.toPayload() });
    }
  })();
  return true;
}

/**
 * Handles remaining /api/* routes (requiring local_access_token per SEC-01) and
 * single-process production web UI static serving (apps/web/dist) with path traversal
 * containment and HttpOnly cookie bootstrap.
 */
export function handleLocalApiAndStaticRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: LocalApiAndStaticDeps,
): boolean {
  const { db, localAccessToken, webDistDir } = deps;

  // All remaining /api/* routes require local_access_token (SEC-01)
  if (url.pathname.startsWith('/api/')) {
    const token = extractRequestToken(req, url);
    if (!timingSafeTokenMatch(token, localAccessToken)) {
      sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid local access token' } });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/cookie') {
      sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': `rakko_solo_token=${encodeURIComponent(localAccessToken)}; HttpOnly; SameSite=Strict; Path=/` },
      );
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/context') {
      sendJson(res, 200, { ok: true, mode: 'solo', tenant: db.tenant });
      return true;
    }
    return false;
  }

  // Single-process production web UI static serving (apps/web/dist) with SEC-01 cookie bootstrap
  const webDist = webDistDir ?? path.join(process.cwd(), 'apps', 'web', 'dist');
  if (
    req.method === 'GET' &&
    !url.pathname.startsWith('/proxy/') &&
    fs.existsSync(path.join(webDist, 'index.html'))
  ) {
    const urlToken = url.searchParams.get('token');
    const reqRel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const resolvedWebDist = path.resolve(webDist);
    const resolvedFile = path.resolve(resolvedWebDist, reqRel);
    const safeFile =
      (resolvedFile === resolvedWebDist || resolvedFile.startsWith(resolvedWebDist + path.sep)) &&
      fs.existsSync(resolvedFile) &&
      fs.statSync(resolvedFile).isFile()
        ? resolvedFile
        : path.join(resolvedWebDist, 'index.html');
    const ext = path.extname(safeFile).toLowerCase();
    const headers: Record<string, string> = {
      'content-type': STATIC_MIME_MAP[ext] ?? 'application/octet-stream',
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
    return true;
  }

  return false;
}
