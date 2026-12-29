import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  RakkoError,
  toRakkoError,
  type AiModelTier,
  type AppCapabilityTokenPayload,
  type AppSurface,
  type RequestContext,
} from '@rakko/contracts';
import { RAKKO_BRIDGE_JS } from '@rakko/app-sdk';
import type { AppHostingService } from '@rakko/service-app-hosting';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService, SemanticModelGroup } from '@rakko/service-model-gateway';
import type { WorkflowOrchestratorService } from '@rakko/service-workflow-orchestrator';

export interface SandboxServerDeps {
  appHosting: AppHostingService;
  mainWorkbenchOrigin: string;
  appBridgeOrigin: string;
  port?: number;
  host?: string;
}

export interface SandboxServerHandle {
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function injectShareCtxMeta(html: string, ctxObj: Record<string, unknown>): string {
  const metaTag = `<meta name="rakko-share-ctx" content="${escapeHtmlAttr(JSON.stringify(ctxObj))}" />`;
  const headMatch = html.match(/<head(\s[^>]*)?>/i);
  if (headMatch && headMatch.index !== undefined) {
    const pos = headMatch.index + headMatch[0].length;
    return `${html.slice(0, pos)}\n  ${metaTag}${html.slice(pos)}`;
  }
  return `${metaTag}\n${html}`;
}

function renderPasscodeUnlockHtml(shareToken: string, errorMsg?: string): string {
  const safeToken = encodeURIComponent(shareToken);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>输入访问口令 · Rakko Hosted App</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#faf9f7; color:#1a1918; font-family:system-ui,-apple-system,sans-serif; }
    .box { width:min(360px,92vw); padding:20px; border-radius:12px; border:1px solid #e6e3dd; background:#fff; }
    h1 { margin:0 0 8px; font-size:16px; }
    p { margin:0 0 14px; font-size:13px; color:#5c5a56; }
    input { width:100%; box-sizing:border-box; padding:8px 10px; border-radius:8px; border:1px solid #d6d3cd; margin-bottom:10px; }
    button { width:100%; padding:8px 12px; border-radius:8px; border:none; background:#1a1918; color:#fff; cursor:pointer; }
    .err { color:#dc2626; font-size:12px; margin-bottom:10px; }
  </style>
</head>
<body>
  <form class="box" method="POST" action="/s/${safeToken}/unlock">
    <h1>受口令保护的托管应用</h1>
    <p>请输入分享者提供的访问口令以打开应用。</p>
    ${errorMsg ? `<div class="err">${escapeHtmlAttr(errorMsg)}</div>` : ''}
    <input type="password" name="passcode" placeholder="输入访问口令" required autofocus />
    <button type="submit">验证并进入</button>
  </form>
</body>
</html>`;
}

async function readBodyRaw(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.byteLength;
    if (total > maxBytes) throw new RakkoError('INVALID_PARAMS', 'Request body exceeds limit');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function extractCookie(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

/**
 * Isolated Origin static server for hosted micro-apps (APP-05 / UX-06).
 * Runs on a separate localhost port (default 3742) so micro-apps can NEVER share
 * cookies, localStorage, or DOM origin with the main workbench (3741).
 */
export async function startAppSandboxServer(deps: SandboxServerDeps): Promise<SandboxServerHandle> {
  const host = deps.host ?? '127.0.0.1';
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', `http://${host}`);

        // Auto-injected zero-build bridge script (APP-05)
        if (req.method === 'GET' && url.pathname === '/_rakko/bridge.js') {
          res.writeHead(200, {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(RAKKO_BRIDGE_JS);
          return;
        }

        // Embedded workbench iframe assets: /app/:releaseId/*
        const appMatch = url.pathname.match(/^\/app\/([^/]+)(?:\/(.*))?$/);
        if (req.method === 'GET' && appMatch) {
          const releaseId = decodeURIComponent(appMatch[1]!);
          const relPath = appMatch[2] ? decodeURIComponent(appMatch[2]) : undefined;
          const surfaceParam = url.searchParams.get('surface');
          const surface: AppSurface = surfaceParam === 'chat-card' ? 'chat-card' : 'sidebar';

          const rel = deps.appHosting.repository.getReleaseById(releaseId);
          if (!rel) throw new RakkoError('NOT_FOUND', 'Release not found');
          const app = deps.appHosting.repository.getAppById(rel.appId);
          if (!app || app.status === 'suspended') {
            throw new RakkoError('FORBIDDEN', 'Hosted app is suspended');
          }

          const asset = deps.appHosting.readReleaseAsset({ releaseId, ...(relPath ? { relPath } : {}), injectBridge: true });
          const csp = deps.appHosting.buildSandboxCsp({
            surface,
            approvedCapabilities: rel.capabilities,
            mainWorkbenchOrigin: deps.mainWorkbenchOrigin,
            appBridgeOrigin: deps.appBridgeOrigin,
          });
          res.writeHead(200, {
            'content-type': asset.mimeType,
            'content-security-policy': csp,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'cache-control': 'no-store',
          });
          res.end(asset.content);
          return;
        }

        // Standalone share URL unlock form POST: /s/:shareToken/unlock
        const unlockMatch = url.pathname.match(/^\/s\/([^/]+)\/unlock$/);
        if (req.method === 'POST' && unlockMatch) {
          const shareToken = decodeURIComponent(unlockMatch[1]!);
          const rawBody = await readBodyRaw(req, 8192);
          const form = new URLSearchParams(rawBody);
          const passcode = form.get('passcode') ?? '';
          try {
            await deps.appHosting.verifyShareAccess({
              shareToken,
              passcode,
              visitorIp: req.socket.remoteAddress ?? '127.0.0.1',
            });
            res.writeHead(303, {
              location: `/s/${encodeURIComponent(shareToken)}/`,
              'set-cookie': `rakko_share_pass_${shareToken.slice(-8)}=${encodeURIComponent(passcode)}; HttpOnly; SameSite=Strict; Path=/s/${encodeURIComponent(shareToken)}`,
            });
            res.end();
          } catch (err) {
            const rk = toRakkoError(err);
            res.writeHead(rk.httpStatus, {
              'content-type': 'text/html; charset=utf-8',
              'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
            });
            res.end(renderPasscodeUnlockHtml(shareToken, rk.message));
          }
          return;
        }

        // Standalone share URL assets: /s/:shareToken/*
        const shareMatch = url.pathname.match(/^\/s\/([^/]+)(?:\/(.*))?$/);
        if (req.method === 'GET' && shareMatch) {
          const shareToken = decodeURIComponent(shareMatch[1]!);
          if (!url.pathname.endsWith('/') && !shareMatch[2]) {
            res.writeHead(302, { location: `/s/${encodeURIComponent(shareToken)}/` });
            res.end();
            return;
          }
          const relPath = shareMatch[2] ? decodeURIComponent(shareMatch[2]) : undefined;
          const cookiePass = extractCookie(req, `rakko_share_pass_${shareToken.slice(-8)}`);
          const queryPass = url.searchParams.get('passcode') ?? undefined;
          const wsIdHeader =
            typeof req.headers['x-rakko-workspace-id'] === 'string' ? req.headers['x-rakko-workspace-id'] : undefined;

          const resolvedPasscode = queryPass ?? cookiePass;
          try {
            const verified = await deps.appHosting.verifyShareAccess({
              shareToken,
              ...(resolvedPasscode !== undefined ? { passcode: resolvedPasscode } : {}),
              ...(wsIdHeader ? { authenticatedWorkspaceId: wsIdHeader } : {}),
              visitorIp: req.socket.remoteAddress ?? '127.0.0.1',
            });
            const asset = deps.appHosting.readReleaseAsset({
              releaseId: verified.release.id,
              ...(relPath ? { relPath } : {}),
              injectBridge: true,
            });
            const csp = deps.appHosting.buildSandboxCsp({
              surface: 'standalone-url',
              approvedCapabilities: verified.release.capabilities,
              mainWorkbenchOrigin: deps.mainWorkbenchOrigin,
              appBridgeOrigin: deps.appBridgeOrigin,
            });
            const content = asset.isEntryHtml
              ? Buffer.from(
                  injectShareCtxMeta(asset.content.toString('utf8'), {
                    bridgeOrigin: deps.appBridgeOrigin,
                    capabilityToken: verified.capabilityToken,
                    appVersion: verified.release.version,
                    approvedCapabilities: verified.release.capabilities,
                    allowVisitorByok: verified.shareLink.allowVisitorByok,
                    remainingQuotaMicros: verified.payload.remainingQuotaMicros,
                  }),
                  'utf8',
                )
              : asset.content;

            res.writeHead(200, {
              'content-type': asset.mimeType,
              'content-security-policy': csp,
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
              'cache-control': 'no-store',
            });
            res.end(content);
          } catch (err) {
            const rk = toRakkoError(err);
            if (!relPath && rk.code === 'UNAUTHORIZED' && rk.message.toLowerCase().includes('passcode')) {
              res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
              });
              res.end(renderPasscodeUnlockHtml(shareToken));
              return;
            }
            res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message } }));
          }
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Sandbox route not found' } }));
      } catch (err) {
        const rk = toRakkoError(err);
        res.writeHead(rk.httpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message } }));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `http://${host}:${port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface AppBridgeHandlerDeps {
  appHosting: AppHostingService;
  modelGateway: ModelGatewayService;
  knowledgeMemory?: KnowledgeMemoryService;
  workflowOrchestrator?: WorkflowOrchestratorService;
  sandboxOrigin: string;
}

function mapAiTierToModelGroup(tier: AiModelTier): SemanticModelGroup {
  if (tier === 'reasoning') return 'expert';
  return tier;
}

/** Shared executor for both embedded `postMessage` bridge calls and standalone `/api/app-bridge/v1/*` HTTP calls. */
export async function executeAppBridgeMethod(
  deps: {
    appHosting: AppHostingService;
    modelGateway: ModelGatewayService;
    knowledgeMemory?: KnowledgeMemoryService;
    workflowOrchestrator?: WorkflowOrchestratorService;
  },
  ctx: RequestContext,
  payload: AppCapabilityTokenPayload,
  method: string,
  body: Record<string, unknown>,
  visitorByokKey?: string,
): Promise<unknown> {
  if (method === 'kv') {
    return deps.appHosting.kvOp(ctx, {
      ...body,
      appId: payload.appId,
      capabilities: payload.approvedCapabilities,
      ...(payload.visitorRef ? { shareVisitorRef: payload.visitorRef } : {}),
    } as Parameters<AppHostingService['kvOp']>[1]);
  }
  if (method === 'records') {
    return deps.appHosting.recordsOp(ctx, {
      ...body,
      appId: payload.appId,
      capabilities: payload.approvedCapabilities,
      ...(payload.visitorRef ? { shareVisitorRef: payload.visitorRef } : {}),
    } as Parameters<AppHostingService['recordsOp']>[1]);
  }
  if (method === 'files') {
    return deps.appHosting.filesOp(ctx, {
      ...body,
      appId: payload.appId,
      capabilities: payload.approvedCapabilities,
      ...(payload.visitorRef ? { shareVisitorRef: payload.visitorRef } : {}),
    } as Parameters<AppHostingService['filesOp']>[1]);
  }
  if (method === 'ai/complete' || method === 'ai/stream') {
    const tier = ((body.tier as AiModelTier | undefined) ?? 'fast') as AiModelTier;
    deps.appHosting.assertAiTierAllowed(payload, tier);

    const group = mapAiTierToModelGroup(tier);
    const messages = (Array.isArray(body.messages) ? body.messages : []) as Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }>;

    if (payload.shareLinkId) {
      const link = deps.appHosting.repository.getShareLinkById(payload.shareLinkId);
      if (!link || link.revokedAtMs != null) throw new RakkoError('UNAUTHORIZED', 'Share link revoked');
      deps.appHosting.checkShareRateLimit(link.id, payload.visitorRef ?? 'anon', link.rateLimitRpm);
      // Pre-check share quota unless visitor supplies in-memory BYOK key when permitted (APP-09)
      const usingByok = Boolean(visitorByokKey && link.allowVisitorByok);
      if (!usingByok && link.quotaMicros > 0 && link.spentMicros >= link.quotaMicros) {
        throw new RakkoError('SHARE_QUOTA_EXCEEDED', 'Share link AI quota exceeded');
      }
      if (usingByok) {
        // Zero-persistence BYOK passthrough: forwarded directly in-memory, never stored in DB or logs (APP-09)
        const issued = await deps.modelGateway.issueSessionToken(ctx, {
          sessionId: `app_${payload.appId}`,
          allowedGroups: [group],
          ttlMs: 10_000,
        });
        let route: { baseUrl?: string; modelId: string };
        try {
          route = deps.modelGateway.resolveRouteForProxy(issued.sessionToken, group).route;
        } finally {
          await deps.modelGateway.revokeSessionToken(ctx, { sessionToken: issued.sessionToken });
        }
        if (!route.baseUrl) {
          throw new RakkoError('INTERNAL_ERROR', 'No model route configured for visitor BYOK passthrough');
        }
        const upstreamRes = await fetch(`${route.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${visitorByokKey}`,
          },
          body: JSON.stringify({
            model: route.modelId,
            messages,
            ...(body.maxTokens ? { max_tokens: Number(body.maxTokens) } : {}),
          }),
        });
        if (!upstreamRes.ok) {
          throw new RakkoError('INTERNAL_ERROR', `Visitor BYOK upstream error (HTTP ${upstreamRes.status})`);
        }
        const data = (await upstreamRes.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          model?: string;
        };
        const byokText = data.choices?.[0]?.message?.content ?? '';
        return {
          text: byokText,
          model: data.model ?? route.modelId,
          costMicros: 0,
          usedVisitorByok: true,
          ...(method === 'ai/stream' ? { chunks: [{ kind: 'text_delta', text: byokText }] } : {}),
        };
      }
    }

    const systemPrompt = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n')
      .trim();
    const canonicalMessages = messages
      .filter((m): m is { role: 'user' | 'assistant'; content: string } => m.role === 'user' || m.role === 'assistant');

    if (method === 'ai/stream') {
      const collected: Array<{ kind: 'text_delta' | 'thinking_delta'; text: string }> = [];
      const streamed = await deps.modelGateway.stream(
        ctx,
        {
          modelGroup: group,
          request: {
            model: group,
            ...(systemPrompt ? { system: systemPrompt } : {}),
            messages: canonicalMessages,
            ...(body.maxTokens ? { maxTokens: Number(body.maxTokens) } : {}),
            stream: true,
          },
        },
        (chunk) => {
          if (chunk.kind === 'text_delta' || chunk.kind === 'thinking_delta') {
            collected.push({ kind: chunk.kind, text: chunk.text });
          }
        },
      );
      if (payload.shareLinkId && streamed.costMicros > 0) {
        deps.appHosting.chargeShareAiSpend(payload.shareLinkId, streamed.costMicros);
      }
      return {
        text: streamed.text,
        model: streamed.model,
        costMicros: streamed.costMicros,
        usedVisitorByok: false,
        chunks: collected,
      };
    }

    const completed = await deps.modelGateway.complete(ctx, {
      modelGroup: group,
      request: {
        model: group,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: canonicalMessages,
        ...(body.maxTokens ? { maxTokens: Number(body.maxTokens) } : {}),
      },
    });
    if (payload.shareLinkId && completed.costMicros > 0) {
      deps.appHosting.chargeShareAiSpend(payload.shareLinkId, completed.costMicros);
    }
    return {
      text: completed.response.text,
      model: completed.response.model,
      costMicros: completed.costMicros,
      usedVisitorByok: false,
    };
  }
  if (method === 'kb/search') {
    const kbTarget = String(body.kb ?? 'dedicated');
    deps.appHosting.assertKbAllowed(payload, kbTarget);
    const query = String(body.query ?? '').trim();
    if (!query || !deps.knowledgeMemory) {
      return { hits: [], promptBlock: '' };
    }
    const limit = typeof body.limit === 'number' ? Math.min(20, Math.max(1, body.limit)) : 8;
    const isDedicated = kbTarget === 'dedicated';
    const ownerKind = isDedicated ? 'hosted_app' : 'workspace';
    const ownerId = isDedicated ? payload.appId : ctx.workspaceId;
    return deps.knowledgeMemory.kbSearch(ctx, {
      query,
      ownerKind,
      ownerId,
      ...(isDedicated || kbTarget === 'workspace' ? {} : { kbSlug: kbTarget }),
      limit,
    });
  }
  if (method === 'workflow/run') {
    const slug = String(body.slug ?? '').trim();
    deps.appHosting.assertWorkflowAllowed(payload, slug);
    if (!slug) throw new RakkoError('INVALID_PARAMS', 'workflow/run requires slug');
    if (!deps.workflowOrchestrator) {
      throw new RakkoError('INTERNAL_ERROR', 'Workflow orchestrator is not attached');
    }
    const detail = await deps.workflowOrchestrator.startRun(ctx, {
      slugOrId: slug,
      ...(body.inputs && typeof body.inputs === 'object' ? { inputs: body.inputs as Record<string, unknown> } : {}),
      ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
      ...(typeof body.async === 'boolean' ? { async: body.async } : {}),
    });
    return {
      runId: detail.run.id,
      status: detail.run.status,
      spentMicros: detail.run.spentMicros,
      previewUrls: detail.run.previewUrls,
    };
  }
  if (method === 'mcp/call') {
    const qualified = String(body.toolName ?? '').trim();
    deps.appHosting.assertMcpToolAllowed(payload, qualified);
    if (!qualified) throw new RakkoError('INVALID_PARAMS', 'mcp/call requires toolName');
    if (!deps.knowledgeMemory) {
      throw new RakkoError('INTERNAL_ERROR', 'External MCP gateway is not attached');
    }
    let serverId = typeof body.serverId === 'string' ? body.serverId.trim() : '';
    let toolName = qualified;
    if (!serverId && qualified.includes('.')) {
      const dot = qualified.indexOf('.');
      serverId = qualified.slice(0, dot);
      toolName = qualified.slice(dot + 1);
    }
    if (!serverId) {
      throw new RakkoError('INVALID_PARAMS', 'mcp/call requires serverId or qualified "serverSlug.toolName"');
    }
    return deps.knowledgeMemory.mcpCallTool(ctx, {
      serverId,
      toolName,
      ...(body.arguments && typeof body.arguments === 'object'
        ? { arguments: body.arguments as Record<string, unknown> }
        : {}),
      allowedQualifiedTools: [qualified],
    });
  }
  throw new RakkoError('NOT_FOUND', `Unknown app bridge method "${method}"`);
}

/** Handles `/api/app-bridge/v1/*` requests authenticated strictly via `app_capability_token` (APP-08/09). */
export function handleAppBridgeHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: AppBridgeHandlerDeps,
): boolean {
  if (!url.pathname.startsWith('/api/app-bridge/v1/')) return false;

  const origin = req.headers.origin;
  const corsHeaders: Record<string, string> =
    origin === deps.sandboxOrigin
      ? {
          'access-control-allow-origin': deps.sandboxOrigin,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization, x-rakko-visitor-byok',
          vary: 'Origin',
        }
      : {};

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return true;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json', ...corsHeaders });
    res.end(JSON.stringify({ ok: false, error: { code: 'INVALID_PARAMS', message: 'POST required' } }));
    return true;
  }

  void (async () => {
    try {
      const auth = req.headers.authorization;
      const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
      if (!token) throw new RakkoError('UNAUTHORIZED', 'Missing app capability token');
      const payload = deps.appHosting.verifyCapabilityToken(token);
      const rawBody = await readBodyRaw(req);
      const body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const method = url.pathname.slice('/api/app-bridge/v1/'.length);
      const visitorByok =
        typeof req.headers['x-rakko-visitor-byok'] === 'string'
          ? req.headers['x-rakko-visitor-byok'].trim()
          : undefined;

      const ctx: RequestContext = {
        traceId: `trc_app_${Date.now()}`,
        orgId: payload.orgId,
        workspaceId: payload.workspaceId,
        actorUserId: payload.userId ?? `visitor:${payload.visitorRef ?? 'anon'}`,
        actorRole: payload.userId ? 'builder' : 'viewer',
      };

      // Live SSE streaming endpoint for standalone hosted apps (APP-06 / A2-04)
      if (method === 'ai/stream') {
        const tier = ((body.tier as AiModelTier | undefined) ?? 'fast') as AiModelTier;
        deps.appHosting.assertAiTierAllowed(payload, tier);
        const group = mapAiTierToModelGroup(tier);
        const messages = (Array.isArray(body.messages) ? body.messages : []) as Array<{
          role: 'system' | 'user' | 'assistant';
          content: string;
        }>;
        let usingByok = false;
        if (payload.shareLinkId) {
          const link = deps.appHosting.repository.getShareLinkById(payload.shareLinkId);
          if (!link || link.revokedAtMs != null) throw new RakkoError('UNAUTHORIZED', 'Share link revoked');
          deps.appHosting.checkShareRateLimit(link.id, payload.visitorRef ?? 'anon', link.rateLimitRpm);
          usingByok = Boolean(visitorByok && link.allowVisitorByok);
          if (!usingByok && link.quotaMicros > 0 && link.spentMicros >= link.quotaMicros) {
            throw new RakkoError('SHARE_QUOTA_EXCEEDED', 'Share link AI quota exceeded');
          }
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          ...corsHeaders,
        });

        if (usingByok && visitorByok) {
          const byokRes = (await executeAppBridgeMethod(
            deps,
            ctx,
            payload,
            'ai/complete',
            body,
            visitorByok,
          )) as { text: string; model?: string; costMicros?: number; usedVisitorByok?: boolean };
          if (byokRes.text) {
            res.write(`data: ${JSON.stringify({ kind: 'text_delta', text: byokRes.text })}\n\n`);
          }
          res.write(`data: ${JSON.stringify({ kind: 'done', ...byokRes })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const systemPrompt = messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n')
          .trim();
        const canonicalMessages = messages.filter(
          (m): m is { role: 'user' | 'assistant'; content: string } => m.role === 'user' || m.role === 'assistant',
        );
        const streamed = await deps.modelGateway.stream(
          ctx,
          {
            modelGroup: group,
            request: {
              model: group,
              ...(systemPrompt ? { system: systemPrompt } : {}),
              messages: canonicalMessages,
              ...(body.maxTokens ? { maxTokens: Number(body.maxTokens) } : {}),
              stream: true,
            },
          },
          (chunk) => {
            if (chunk.kind === 'text_delta' || chunk.kind === 'thinking_delta') {
              res.write(`data: ${JSON.stringify({ kind: chunk.kind, text: chunk.text })}\n\n`);
            }
          },
        );
        if (payload.shareLinkId && streamed.costMicros > 0) {
          deps.appHosting.chargeShareAiSpend(payload.shareLinkId, streamed.costMicros);
        }
        res.write(
          `data: ${JSON.stringify({
            kind: 'done',
            text: streamed.text,
            model: streamed.model,
            costMicros: streamed.costMicros,
            usedVisitorByok: false,
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const result = await executeAppBridgeMethod(deps, ctx, payload, method, body, visitorByok);
      res.writeHead(200, { 'content-type': 'application/json', ...corsHeaders });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      const rk = toRakkoError(err);
      if (!res.headersSent) {
        res.writeHead(rk.httpStatus, { 'content-type': 'application/json', ...corsHeaders });
        res.end(JSON.stringify({ ok: false, error: { code: rk.code, message: rk.message, details: rk.details } }));
      } else {
        res.end();
      }
    }
  })();

  return true;
}
