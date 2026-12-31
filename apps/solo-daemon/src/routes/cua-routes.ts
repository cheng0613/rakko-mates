import type http from 'node:http';
import {
  CuaCheckSchema,
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type CuaActionInput,
  type CuaActionStep,
  type CuaCheck,
  type CuaTakeoverCategory,
} from '@rakko/contracts';
import type { CuaSandboxService } from '@rakko/service-cua-sandbox';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { SoloDatabase } from '../db.js';
import {
  MAX_INTERNAL_BODY_BYTES,
  readRequestBodyUtf8,
  requireSessionToken,
  sendApiError,
  sendJson,
} from './http-utils.js';

export interface CuaRouteDeps {
  db: SoloDatabase;
  modelGateway: ModelGatewayService;
  cuaSandbox: CuaSandboxService;
}

/**
 * Host-authoritative Pi `rakko_cua` HTTP bridge (`POST /api/cua/:tool`, Stage B3-01).
 * The model NEVER supplies `cuaSessionId`: ownership is bound exclusively via `x-rakko-session-token`.
 */
export function handleCuaRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: CuaRouteDeps,
): boolean {
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/cua/')) {
    return false;
  }

  const toolName = url.pathname.slice('/api/cua/'.length);
  const { db, modelGateway, cuaSandbox } = deps;

  void (async () => {
    try {
      const auth = requireSessionToken(req, modelGateway);
      const rawBody = await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES);
      const body = (rawBody.trim() ? JSON.parse(rawBody) : {}) as Record<string, unknown>;
      const ctx = db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent));
      const ownerSessionId = auth.sessionId;

      const ensureActiveSession = async (initialUrl?: string) => {
        const existing = cuaSandbox.getActiveSessionForOwner(ctx, ownerSessionId);
        if (existing) return existing;
        return cuaSandbox.allocateTarget(ctx, {
          targetKind: 'browser_cdp',
          ownerSessionId,
          ...(initialUrl ? { url: initialUrl } : {}),
        });
      };

      const requireActiveSession = () => {
        const existing = cuaSandbox.getActiveSessionForOwner(ctx, ownerSessionId);
        if (!existing) {
          throw new RakkoError(
            'CONFLICT',
            'No active browser_cdp session for this agent session; call cua_observe(url) or cua_open_url(url) first.',
          );
        }
        return existing;
      };

      let result: unknown;

      if (toolName === 'cua_observe') {
        const urlArg = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
        const target = await ensureActiveSession(urlArg);
        result = await cuaSandbox.observe(ctx, {
          cuaSessionId: target.id,
          ...(body.includeDomTree !== undefined ? { includeDomTree: Boolean(body.includeDomTree) } : {}),
          ...(body.includeScreenshot !== undefined ? { includeScreenshot: Boolean(body.includeScreenshot) } : {}),
          ...(body.screenshotFormat === 'png' || body.screenshotFormat === 'jpeg'
            ? { screenshotFormat: body.screenshotFormat }
            : {}),
        });
      } else if (toolName === 'cua_open_url') {
        const urlArg = typeof body.url === 'string' ? body.url.trim() : '';
        if (!urlArg) throw new RakkoError('INVALID_PARAMS', 'cua_open_url requires url');
        const existing = cuaSandbox.getActiveSessionForOwner(ctx, ownerSessionId);
        if (!existing) {
          const allocated = await cuaSandbox.allocateTarget(ctx, {
            targetKind: 'browser_cdp',
            ownerSessionId,
            url: urlArg,
          });
          result = await cuaSandbox.observe(ctx, { cuaSessionId: allocated.id, includeDomTree: true });
        } else {
          result = await cuaSandbox.executeAction(ctx, {
            action: 'open_url',
            cuaSessionId: existing.id,
            url: urlArg,
            ...(body.waitUntil === 'load' || body.waitUntil === 'networkidle' ? { waitUntil: body.waitUntil } : {}),
          });
        }
      } else if (
        toolName === 'cua_click' ||
        toolName === 'cua_type' ||
        toolName === 'cua_hotkey' ||
        toolName === 'cua_scroll' ||
        toolName === 'cua_drag' ||
        toolName === 'cua_wait'
      ) {
        const target = requireActiveSession();
        const action = toolName.slice('cua_'.length);
        const sanitized: Record<string, unknown> = { ...body, action, cuaSessionId: target.id };
        result = await cuaSandbox.executeAction(ctx, sanitized as CuaActionInput);
      } else if (toolName === 'cua_assert') {
        const rawChecks = Array.isArray(body.checks) ? body.checks : [];
        const checks: CuaCheck[] = rawChecks.map((c) => CuaCheckSchema.parse(c));
        const urlArg = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
        if (urlArg) {
          result = await cuaSandbox.runAcceptanceCheck(ctx, {
            url: urlArg,
            ownerSessionId,
            ...(Array.isArray(body.steps) ? { steps: body.steps as CuaActionStep[] } : {}),
            checks,
            ...(body.includeScreenshot !== undefined ? { includeScreenshot: Boolean(body.includeScreenshot) } : {}),
          });
        } else {
          const target = requireActiveSession();
          result = await cuaSandbox.assertCurrentPage(ctx, {
            cuaSessionId: target.id,
            checks,
            ...(body.includeScreenshot !== undefined ? { includeScreenshot: Boolean(body.includeScreenshot) } : {}),
          });
        }
      } else if (toolName === 'cua_request_human_takeover') {
        const target = requireActiveSession();
        result = await cuaSandbox.requestHumanTakeover(ctx, {
          cuaSessionId: target.id,
          category: String(body.category ?? 'sensitive_action') as CuaTakeoverCategory,
          reason: String(body.reason ?? 'Human intervention requested by agent'),
        });
      } else if (toolName === 'cua_close') {
        const existing = cuaSandbox.getActiveSessionForOwner(ctx, ownerSessionId);
        result = existing
          ? await cuaSandbox.releaseTarget(ctx, { cuaSessionId: existing.id })
          : { released: false };
      } else {
        throw new RakkoError('NOT_FOUND', `Unknown CUA tool endpoint: ${toolName}`);
      }

      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendApiError(res, err);
    }
  })();

  return true;
}
