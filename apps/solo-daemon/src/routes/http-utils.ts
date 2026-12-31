import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { RakkoError, toRakkoError, type RequestContext } from '@rakko/contracts';
import type { ModelGatewayService } from '@rakko/service-model-gateway';

export const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
export const DOCKER_HOST_RE = /^host\.docker\.internal(?::\d+)?$/i;
export const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

export const CONTAINER_CALLBACK_PATHS = new Set([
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

export const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_PROXY_BODY_BYTES = 20 * 1024 * 1024;
export const MAX_INTERNAL_BODY_BYTES = 12 * 1024 * 1024;
export const MAX_CONTROL_BODY_BYTES = 2 * 1024 * 1024;

export type ProjectIdResolver = (
  ctx: RequestContext,
  session: { projectId?: string; workingDir?: string } | null,
) => Promise<string | undefined>;

export function loadOrCreateLocalToken(dataDir: string): string {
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

export function isOriginAllowed(origin: string | undefined, allowlist?: string[]): boolean {
  // Non-browser local CLI/test clients omit Origin; browser requests must match loopback or explicit allowlist.
  if (!origin) return true;
  if (allowlist && allowlist.includes(origin)) return true;
  return LOOPBACK_ORIGIN_RE.test(origin);
}

export function timingSafeTokenMatch(provided: string | null | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractCookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'rakko_solo_token') return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

export function extractRequestToken(req: http.IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice('Bearer '.length);
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken;
  return extractCookieToken(req.headers.cookie) ?? null;
}

/**
 * SEC-01 hardened container bridge: host.docker.internal is ONLY accepted on
 * non-browser POST callbacks carrying x-rakko-session-token.
 */
export function isContainerCallbackRequest(
  req: http.IncomingMessage,
  reqHost: string,
  pathnameOnly: string,
): boolean {
  return (
    DOCKER_HOST_RE.test(reqHost) &&
    !req.headers.origin &&
    req.method === 'POST' &&
    typeof req.headers['x-rakko-session-token'] === 'string' &&
    req.headers['x-rakko-session-token'].length > 0 &&
    (CONTAINER_CALLBACK_PATHS.has(pathnameOnly) ||
      pathnameOnly.startsWith('/api/orca/') ||
      pathnameOnly.startsWith('/api/cua/'))
  );
}

export async function readRequestBodyUtf8(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += buf.length;
    if (total > maxBytes) {
      req.resume();
      throw new RakkoError('INVALID_PARAMS', `Request body exceeds ${maxBytes} byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function requireSessionToken(
  req: http.IncomingMessage,
  modelGateway: ModelGatewayService,
): ReturnType<ModelGatewayService['validateSessionToken']> {
  const rawSessionToken = req.headers['x-rakko-session-token'];
  if (typeof rawSessionToken !== 'string' || !rawSessionToken) {
    throw new RakkoError('UNAUTHORIZED', 'Missing x-rakko-session-token');
  }
  return modelGateway.validateSessionToken(rawSessionToken);
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

export function sendApiError(res: http.ServerResponse, err: unknown): void {
  const rk = toRakkoError(err);
  sendJson(res, rk.httpStatus, { ok: false, error: { code: rk.code, message: rk.message, details: rk.details } });
}
