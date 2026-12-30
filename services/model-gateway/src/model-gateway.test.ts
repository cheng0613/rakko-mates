import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type RequestContext } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  ModelGatewayRepository,
  createModelGatewayService,
  createOpenAiHttpExecutor,
  createOpenAiHttpStreamExecutor,
  decodeSseChunk,
  encodeClientResponse,
  encodeUpstreamRequest,
  resolveModelPricing,
  translateOpenAiChatRequestForProtocol,
  type CanonicalLlmRequest,
  type CanonicalStreamChunk,
  type ProviderRouteSpec,
  type SemanticModelGroup,
} from './index.js';
import { startModelGatewayServer } from './server.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_mg_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
    ...overrides,
  };
}

describe('@rakko/service-model-gateway (M1-03 · RT-03 / RT-04 / RT-05 / SVC-05 / SVC-07)', () => {
  it('RT-03: isolates real API keys behind short-lived sessionTokens and enforces group & expiry checks', async () => {
    const repo = new ModelGatewayRepository(':memory:');
    const secretKey = 'sk-real-upstream-secret-999999';
    const routes: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
      fast: [{ providerId: 'p1', protocol: 'openai-chat', modelId: 'm-fast', apiKey: secretKey, inputMicrosPer1k: 100, outputMicrosPer1k: 200 }],
      standard: [{ providerId: 'p1', protocol: 'openai-chat', modelId: 'm-std', apiKey: secretKey, inputMicrosPer1k: 500, outputMicrosPer1k: 1000 }],
      expert: [],
      'vision-cua': [],
    };
    const svc = createModelGatewayService({
      repository: repo,
      routes,
      upstreamExecutor: async (route) => ({
        status: 500,
        errorMessage: `Upstream echoed key ${route.apiKey}`,
      }),
    });

    const ctx = makeCtx();
    try {
      const publicRoutes = await svc.listRoutes();
      expect(JSON.stringify(publicRoutes)).not.toContain(secretKey);

      const { sessionToken } = await svc.issueSessionToken(ctx, {
        sessionId: 'ses_1',
        allowedGroups: ['fast'],
        ttlMs: 5_000,
      });

      // Disallowed group rejected with FORBIDDEN (403)
      await expect(
        svc.complete(ctx, {
          sessionToken,
          modelGroup: 'standard',
          request: { model: 'm-std', messages: [{ role: 'user', content: 'hi' }] },
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Upstream error reflecting apiKey must be scrubbed
      const err: unknown = await svc
        .complete(ctx, {
          sessionToken,
          modelGroup: 'fast',
          request: { model: 'm-fast', messages: [{ role: 'user', content: 'hi' }] },
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(secretKey);
      expect((err as Error).message).toContain('[REDACTED]');

      // Revoked token rejected with UNAUTHORIZED (401)
      await svc.revokeSessionToken(ctx, { sessionToken });
      await expect(
        svc.complete(ctx, {
          sessionToken,
          modelGroup: 'fast',
          request: { model: 'm-fast', messages: [{ role: 'user', content: 'hi' }] },
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    } finally {
      repo.close();
    }
  });

  it('RT-04: translates requests, golden SSE chunks (thinking/tool/usage), and responses across OpenAI, Anthropic, Gemini', () => {
    const req: CanonicalLlmRequest = {
      model: 'demo-model',
      system: 'Stay concise',
      messages: [{ role: 'user', content: 'Check git status' }],
      stream: true,
    };

    const oaReq = encodeUpstreamRequest('openai-chat', req);
    expect((oaReq.messages as Array<{ role: string }>)[0]?.role).toBe('system');
    expect(oaReq.stream_options).toEqual({ include_usage: true });

    const anReq = encodeUpstreamRequest('anthropic-messages', req);
    expect(anReq.system).toBe('Stay concise');

    const gmReq = encodeUpstreamRequest('gemini-native', req);
    expect(gmReq.systemInstruction).toEqual({ parts: [{ text: 'Stay concise' }] });

    // Golden SSE chunks for all 3 protocols
    expect(
      decodeSseChunk('openai-chat', {
        choices: [{ delta: { reasoning_content: 'plan', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } },
      }),
    ).toEqual([
      { kind: 'thinking_delta', text: 'plan' },
      { kind: 'text_delta', text: 'ok' },
      { kind: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 } },
      { kind: 'done', stopReason: 'stop' },
    ]);

    expect(
      decodeSseChunk('anthropic-messages', {
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 'tu_1', name: 'bash', input: { cmd: 'ls' } },
      }),
    ).toEqual([{ kind: 'tool_call', toolCall: { id: 'tu_1', name: 'bash', argumentsJson: '{"cmd":"ls"}' } }]);

    expect(
      decodeSseChunk('gemini-native', {
        candidates: [{ content: { parts: [{ thought: true, text: 'hmm' }, { functionCall: { name: 'read', args: { p: 'a' } } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, cachedContentTokenCount: 5 },
      }),
    ).toEqual([
      { kind: 'thinking_delta', text: 'hmm' },
      { kind: 'tool_call', toolCall: { id: 'call_gemini_0', name: 'read', argumentsJson: '{"p":"a"}' } },
      { kind: 'usage', usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0 } },
      { kind: 'done', stopReason: 'stop' },
    ]);

    const anthropicResp = encodeClientResponse('anthropic-messages', {
      id: 'resp_1',
      model: 'claude-sonnet',
      text: 'done',
      thinking: 'thought',
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0 },
      stopReason: 'stop',
    });
    expect(anthropicResp.stop_reason).toBe('end_turn');
  });

  it('RT-05: falls back on upstream 429/503 and records exact integer micro-USD in ledger & run counter', async () => {
    const repo = new ModelGatewayRepository(':memory:');
    const routes: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
      fast: [],
      standard: [
        { providerId: 'primary-429', protocol: 'anthropic-messages', modelId: 'm1', inputMicrosPer1k: 1000, outputMicrosPer1k: 2000 },
        { providerId: 'backup-ok', protocol: 'openai-chat', modelId: 'm2', inputMicrosPer1k: 1000, outputMicrosPer1k: 2000 },
      ],
      expert: [],
      'vision-cua': [],
    };
    const svc = createModelGatewayService({
      repository: repo,
      routes,
      upstreamExecutor: async (route) => {
        if (route.providerId === 'primary-429') return { status: 429, errorMessage: 'Rate limited' };
        return {
          status: 200,
          response: {
            id: 'r_ok',
            model: route.modelId,
            text: 'hello',
            toolCalls: [],
            usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
            stopReason: 'stop',
          },
        };
      },
    });

    const ctx = makeCtx();
    const rootRunId = createPrefixedId(ID_PREFIXES.workflowRun);
    try {
      await svc.registerRunBudget(ctx, { rootRunId, limitMicros: 50_000 });
      const res = await svc.complete(ctx, {
        modelGroup: 'standard',
        rootRunId,
        estimatedMicros: 5_000,
        request: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
      });
      // 1000 input @ 1000/1k + 500 output @ 2000/1k = 2000 micros exact
      expect(res.providerId).toBe('backup-ok');
      expect(res.fallbackUsed).toBe(true);
      expect(res.costMicros).toBe(2000);

      const status = await svc.getBudgetStatus(ctx, { scopeKind: 'run', scopeId: rootRunId, periodKey: 'run' });
      expect(status?.spentMicros).toBe(2000);
      expect(status?.reservedMicros).toBe(0);

      const ledger = await svc.queryUsageLedger(ctx, { rootRunId });
      expect(ledger).toHaveLength(1);
      expect(ledger[0]?.costMicros).toBe(2000);
    } finally {
      repo.close();
    }
  });

  it('SVC-07: enforces atomic four-level budget cap under 200 concurrent racing requests with zero leakage', async () => {
    const repo = new ModelGatewayRepository(':memory:');
    const routes: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
      fast: [{ providerId: 'sim', protocol: 'openai-chat', modelId: 'm', inputMicrosPer1k: 1000, outputMicrosPer1k: 0 }],
      standard: [],
      expert: [],
      'vision-cua': [],
    };
    const svc = createModelGatewayService({
      repository: repo,
      routes,
      upstreamExecutor: async (route) => ({
        status: 200,
        response: {
          id: 'r_race',
          model: route.modelId,
          text: 'ok',
          toolCalls: [],
          usage: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          stopReason: 'stop',
        },
      }),
    });

    const ctx = makeCtx();
    const rootRunId = createPrefixedId(ID_PREFIXES.workflowRun);
    try {
      // Cap = 25_000 micros, each request estimates & costs 1_000 micros -> max 25 can succeed
      await svc.registerRunBudget(ctx, { rootRunId, limitMicros: 25_000 });
      const results = await Promise.allSettled(
        Array.from({ length: 200 }, () =>
          svc.complete(ctx, {
            modelGroup: 'fast',
            rootRunId,
            estimatedMicros: 1_000,
            request: { model: 'm', messages: [{ role: 'user', content: 'race' }] },
          }),
        ),
      );
      const succeeded = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(succeeded).toHaveLength(25);
      expect(rejected).toHaveLength(175);

      const status = await svc.getBudgetStatus(ctx, { scopeKind: 'run', scopeId: rootRunId, periodKey: 'run' });
      expect(status?.spentMicros).toBe(25_000);
      expect(status?.reservedMicros).toBe(0);
    } finally {
      repo.close();
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startModelGatewayServer({ internalSecret: 'sec_mg_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'model-gateway' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'model-gateway': handle.baseUrl },
        internalSecret: 'sec_mg_test',
      });
      const routes = await rpc.invoke<Array<{ group: string }>>('model-gateway', 'listRoutes', makeCtx(), {});
      expect(routes.map((r) => r.group)).toEqual(['fast', 'standard', 'expert', 'vision-cua']);
    } finally {
      await handle.close();
    }
  });

  it('calls an OpenAI-compatible HTTP upstream via createOpenAiHttpExecutor without leaking API keys', async () => {
    let seenAuth = '';
    const mockUpstream = http.createServer((req, res) => {
      seenAuth = req.headers.authorization ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_mock_1',
          model: 'mock-model',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
          usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
        }),
      );
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const { port } = mockUpstream.address() as AddressInfo;

    const repo = new ModelGatewayRepository(':memory:');
    try {
      const route: ProviderRouteSpec = {
        providerId: 'mock-http',
        protocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-local-mock-key',
        modelId: 'mock-model',
        inputMicrosPer1k: 1000,
        outputMicrosPer1k: 2000,
      };
      const svc = createModelGatewayService({
        repository: repo,
        routes: { fast: [route], standard: [route], expert: [route], 'vision-cua': [route] },
        upstreamExecutor: createOpenAiHttpExecutor(),
      });
      const res = await svc.complete(makeCtx(), {
        modelGroup: 'fast',
        request: { model: 'mock-model', messages: [{ role: 'user', content: 'ping' }] },
      });
      expect(seenAuth).toBe('Bearer sk-local-mock-key');
      expect(res.response.text).toBe('OK');
      expect(res.response.usage.cacheReadTokens).toBe(4);
    } finally {
      repo.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    }
  });

  it('streams OpenAI-compatible SSE deltas incrementally and settles exact usage ledger', async () => {
    const mockSse = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' } }] })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 0 } } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => mockSse.listen(0, '127.0.0.1', resolve));
    const { port } = mockSse.address() as AddressInfo;

    const repo = new ModelGatewayRepository(':memory:');
    try {
      const route: ProviderRouteSpec = {
        providerId: 'mock-sse',
        protocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-sse-mock',
        modelId: 'mock-sse-model',
        inputMicrosPer1k: 1000,
        outputMicrosPer1k: 2000,
      };
      const svc = createModelGatewayService({
        repository: repo,
        routes: { fast: [route], standard: [route], expert: [route], 'vision-cua': [route] },
        upstreamStreamExecutor: createOpenAiHttpStreamExecutor(),
      });
      const chunks: CanonicalStreamChunk[] = [];
      const ctx = makeCtx();
      const res = await svc.stream(
        ctx,
        {
          modelGroup: 'fast',
          sessionId: 'ses_sse_1',
          request: { model: 'mock-sse-model', messages: [{ role: 'user', content: 'hi' }] },
        },
        (c) => chunks.push(c),
      );
      expect(res.thinking).toBe('think');
      expect(res.text).toBe('Hello');
      expect(res.costMicros).toBe(2000);
      expect(chunks.filter((c) => c.kind === 'text_delta').map((c) => c.text)).toEqual(['Hel', 'lo']);
      expect((await svc.queryUsageLedger(ctx)).length).toBe(1);
    } finally {
      repo.close();
      await new Promise<void>((resolve) => mockSse.close(() => resolve()));
    }
  });

  it('resolves model pricing from built-in catalog with optional micro-USD overrides', () => {
    expect(resolveModelPricing('claude-sonnet-4')).toMatchObject({ inputMicrosPer1k: 3_000, outputMicrosPer1k: 15_000 });
    expect(resolveModelPricing('custom-flash-model', { inputMicrosPer1k: 123 })).toMatchObject({
      inputMicrosPer1k: 123,
    });
  });

  it('persists provider API keys encrypted at rest and hydrates routes on restart', async () => {
    const repo = new ModelGatewayRepository(':memory:');
    const cipher = {
      encrypt: (plain: string) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
      decrypt: (blob: string) => Buffer.from(blob.slice(4), 'base64').toString('utf8'),
    };
    const ctx = makeCtx();
    try {
      const svc1 = createModelGatewayService({ repository: repo, secretCipher: cipher });
      const saved = await svc1.saveProviderConfig(ctx, {
        providerId: 'openai-custom',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'sk-super-secret-encrypted-key',
        modelId: 'gpt-4o-mini',
      });
      expect(saved.hasApiKey).toBe(true);
      expect(JSON.stringify(saved)).not.toContain('sk-super-secret-encrypted-key');

      // Raw DB record must NOT store plaintext key
      const rawRows = repo.listProviderConfigs();
      expect(rawRows).toHaveLength(1);
      expect(rawRows[0]?.encryptedApiKey).not.toContain('sk-super-secret-encrypted-key');

      // New service instance on same DB hydrates encrypted route automatically
      const svc2 = createModelGatewayService({ repository: repo, secretCipher: cipher });
      const summary = await svc2.getActiveProviderSummary(ctx);
      expect(summary).toEqual({
        providerId: 'openai-custom',
        modelGroup: 'standard',
        protocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'gpt-4o-mini',
        hasApiKey: true,
      });

      // Group-specific override only changes 'expert' while preserving 'standard'
      await svc2.saveProviderConfig(ctx, {
        providerId: 'expert-claude',
        modelGroup: 'expert',
        protocol: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:9998/v1',
        apiKey: 'sk-expert-key',
        modelId: 'claude-opus-4',
      });
      const list = await svc2.listProviderConfigs(ctx);
      expect(list).toHaveLength(2);
      expect(JSON.stringify(list)).not.toContain('sk-expert-key');

      const { sessionToken } = await svc2.issueSessionToken(ctx, {
        sessionId: 'ses_proxy_1',
        allowedGroups: ['fast', 'standard', 'expert'],
      });
      const resolvedStd = svc2.resolveRouteForProxy(sessionToken, 'standard');
      expect(resolvedStd.route.apiKey).toBe('sk-super-secret-encrypted-key');
      expect(resolvedStd.route.modelId).toBe('gpt-4o-mini');
      const resolvedExp = svc2.resolveRouteForProxy(sessionToken, 'expert');
      expect(resolvedExp.route.modelId).toBe('claude-opus-4');
      expect(resolvedExp.route.protocol).toBe('anthropic-messages');

      // Review #4: Updating global 'all' provider later must NEVER hijack group-specific 'expert' override!
      await svc2.saveProviderConfig(ctx, {
        providerId: 'global-fallback',
        modelGroup: 'all',
        protocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9997/v1',
        apiKey: 'sk-global-key',
        modelId: 'gpt-4o-global',
      });
      expect(svc2.resolveRouteForProxy(sessionToken, 'expert').route.modelId).toBe('claude-opus-4');
      expect(svc2.resolveRouteForProxy(sessionToken, 'fast').route.modelId).toBe('gpt-4o-global');
      await svc2.deleteProviderConfig(ctx, { providerId: 'global-fallback' });

      await svc2.deleteProviderConfig(ctx, { providerId: 'expert-claude' });
      expect(await svc2.listProviderConfigs(ctx)).toHaveLength(1);
    } finally {
      repo.close();
    }
  });

  it('A2-01: preserves multimodal base64 & URL images across Anthropic and Gemini protocol bridges', () => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const reqBody = {
      model: 'standard',
      max_completion_tokens: 12000,
      messages: [
        { role: 'system', content: 'Be helpful.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this screenshot' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
            { type: 'image_url', image_url: { url: 'https://example.com/ui.png' } },
          ],
        },
      ],
    };

    const anthropic = translateOpenAiChatRequestForProtocol('anthropic-messages', 'claude-sonnet-4', reqBody, true);
    expect(anthropic.max_tokens).toBe(12000);
    const aMsgs = anthropic.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(aMsgs[0]?.content).toEqual([
      { type: 'text', text: 'Inspect this screenshot' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/ui.png' } },
    ]);

    const gemini = translateOpenAiChatRequestForProtocol('gemini-native', 'gemini-2.5-pro', reqBody, false);
    const gContents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(gContents[0]?.parts).toEqual([
      { text: 'Inspect this screenshot' },
      { inlineData: { mimeType: 'image/png', data: b64 } },
      { fileData: { fileUri: 'https://example.com/ui.png' } },
    ]);
    expect((gemini.generationConfig as { maxOutputTokens?: number }).maxOutputTokens).toBe(12000);
  });

  it('persists multi-model provider metadata, disables routing on disconnect, and discovers /models safely', async () => {
    const repo = new ModelGatewayRepository(':memory:');
    const cipher = {
      encrypt: (plain: string) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
      decrypt: (blob: string) => Buffer.from(blob.slice(4), 'base64').toString('utf8'),
    };
    const ctx = makeCtx();
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash', context_length: 1_048_576 },
              { id: 'minimax-m3', context_length: 500_000 },
              { id: 'text-embedding-3-large', context_length: 8192 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const svc = createModelGatewayService({ repository: repo, secretCipher: cipher });
      const fetched = await svc.fetchProviderModels(ctx, {
        protocol: 'openai-chat',
        baseUrl,
        apiKey: 'sk-fetch-secret-123',
      });
      expect(fetched.ok).toBe(true);
      expect(fetched.models).toHaveLength(3);
      expect(fetched.models[0]?.vendor).toBe('深度求索');
      expect(fetched.models[0]?.contextWindow).toBe(1_048_576);
      expect(fetched.models[1]?.vendor).toBe('MINIMAX');
      expect(fetched.models[2]?.kind).toBe('embedding');

      const saved = await svc.saveProviderConfig(ctx, {
        providerId: 'juneyao',
        displayName: 'juneyao',
        baseUrl,
        apiKey: 'sk-fetch-secret-123',
        modelGroup: 'all',
        allowRemoteCall: true,
        models: fetched.models.map((m, idx) => ({ ...m, enabled: idx !== 1 })),
      });
      expect(saved.displayName).toBe('juneyao');
      expect(saved.allowRemoteCall).toBe(true);
      expect(saved.models).toHaveLength(3);
      expect(saved.models?.[1]?.enabled).toBe(false);
      expect(JSON.stringify(saved)).not.toContain('sk-fetch-secret-123');

      const { sessionToken } = await svc.issueSessionToken(ctx, {
        sessionId: 'ses_mp_1',
        allowedGroups: ['standard'],
      });
      expect(svc.resolveRouteForProxy(sessionToken, 'standard').route.providerId).toBe('juneyao');

      // Disabling provider removes it from active routing immediately
      await svc.saveProviderConfig(ctx, {
        providerId: 'juneyao',
        baseUrl,
        enabled: false,
      });
      const listAfter = await svc.listProviderConfigs(ctx);
      expect(listAfter[0]?.enabled).toBe(false);
      expect(() => svc.resolveRouteForProxy(sessionToken, 'standard')).toThrow();
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      repo.close();
    }
  });
});
