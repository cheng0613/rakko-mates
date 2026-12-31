import type http from 'node:http';
import { ID_PREFIXES, createPrefixedId, toRakkoError } from '@rakko/contracts';
import {
  calculateCostMicros,
  decodeSseChunk,
  encodeOpenAiSseChunk,
  translateOpenAiChatRequestForProtocol,
  type CanonicalUsage,
  type ModelGatewayService,
} from '@rakko/service-model-gateway';
import type { SoloDatabase } from '../db.js';
import { MAX_PROXY_BODY_BYTES, readRequestBodyUtf8 } from './http-utils.js';

export interface ProxyRouteDeps {
  db: SoloDatabase;
  modelGateway: ModelGatewayService;
}

/**
 * Transparent zero-key multi-protocol streaming proxy with pre-call budget cap &
 * 429/5xx fallback (RT-03 / RT-04 / RT-05 / SVC-07).
 */
export function handleProxyRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: ProxyRouteDeps,
): boolean {
  if (req.method !== 'POST' || url.pathname !== '/proxy/v1/chat/completions') {
    return false;
  }

  const { db, modelGateway } = deps;
  void (async () => {
    const proxyCtx = db.createRequestContext(createPrefixedId(ID_PREFIXES.sessionEvent));
    let budgetReservation: {
      reservedScopes: Array<{ scopeKind: 'org' | 'workspace' | 'user' | 'run'; scopeId: string; periodKey: string }>;
      estimatedMicros: number;
    } | null = null;
    let settled = false;
    try {
      const rawSessionToken =
        typeof req.headers['x-rakko-session-token'] === 'string'
          ? req.headers['x-rakko-session-token']
          : req.headers.authorization?.startsWith('Bearer ')
            ? req.headers.authorization.slice('Bearer '.length)
            : '';
      const reqBody = JSON.parse(await readRequestBodyUtf8(req, MAX_PROXY_BODY_BYTES)) as Record<string, unknown>;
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
          const keySuffix = route.apiKey
            ? `${method.includes('?') ? '&' : '?'}key=${encodeURIComponent(route.apiKey)}`
            : '';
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
                    const frame = encodeOpenAiSseChunk(
                      synthId,
                      route.modelId,
                      c,
                      c.kind === 'tool_call' ? toolIdx++ : 0,
                    );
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
  return true;
}
