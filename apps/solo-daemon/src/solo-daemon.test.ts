import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type ServerWsFrame } from '@rakko/contracts';
import { createFakeBrowserDriver } from '@rakko/service-cua-sandbox';
import type { ProviderRouteSpec } from '@rakko/service-model-gateway';
import { createSoloDaemon } from './daemon.js';
import { executeAppBridgeMethod } from './app-sandbox-server.js';

function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function collectFrames(ws: WebSocket, count: number, timeoutMs = 3000): Promise<ServerWsFrame[]> {
  return new Promise((resolve, reject) => {
    const frames: ServerWsFrame[] = [];
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for ${count} frames (received ${frames.length})`));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      frames.push(JSON.parse(raw.toString('utf8')) as ServerWsFrame);
      if (frames.length >= count) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(frames);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('@rakko/solo-daemon (M0-06 · SEC-01 / UX-01)', () => {
  it('initializes SQLite WAL + FTS5, persists default Solo tenant, and enforces SEC-01 loopback/token guards', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-solo-'));
    const daemon1 = await createSoloDaemon({ dataDir: tmpDir });
    const tenant1 = daemon1.db.tenant;
    try {
      const health = (await fetch(`${daemon1.baseUrl}/healthz`).then((r) => r.json())) as {
        ok: boolean;
        db: string;
        fts5: boolean;
        tenant: typeof tenant1;
      };
      expect(health).toMatchObject({ ok: true, db: 'sqlite-wal', fts5: true, tenant: tenant1 });

      // Cross-site Origin must be rejected on both HTTP & WS (SEC-01)
      const evilOriginHttp = await fetch(`${daemon1.baseUrl}/healthz`, {
        headers: { origin: 'https://evil.example' },
      });
      expect(evilOriginHttp.status).toBe(403);

      // DNS Rebinding Host header must be rejected (SEC-01)
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        import('node:http').then(({ default: http }) => {
          const req = http.request(
            { host: '127.0.0.1', port: daemon1.port, path: '/healthz', headers: { Host: 'evil.com' } },
            (res) => resolve(res.statusCode ?? 0),
          );
          req.on('error', reject);
          req.end();
        });
      });
      expect(rebindStatus).toBe(403);

      // /api/* requires local_access_token (SEC-01)
      expect((await fetch(`${daemon1.baseUrl}/api/context`)).status).toBe(401);
      const authedApi = await fetch(`${daemon1.baseUrl}/api/context`, {
        headers: { authorization: `Bearer ${daemon1.localAccessToken}` },
      });
      expect(authedApi.status).toBe(200);

      await expect(
        openWs(`${daemon1.wsUrl}?token=${daemon1.localAccessToken}`, { origin: 'https://evil.example' }),
      ).rejects.toThrow(/403/);

      // Missing/bad token must be rejected (SEC-01)
      await expect(openWs(`${daemon1.wsUrl}?token=wrong_token`)).rejects.toThrow(/401/);
    } finally {
      await daemon1.close();
    }

    // Reopening same dataDir preserves exact Solo tenant IDs and token
    const daemon2 = await createSoloDaemon({ dataDir: tmpDir });
    try {
      expect(daemon2.db.tenant).toEqual(tenant1);
      expect(daemon2.localAccessToken).toBe(daemon1.localAccessToken);
    } finally {
      await daemon2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports WS RPC, ping/pong, and gapless afterSeq replay across disconnect (UX-01)', async () => {
    const daemon = await createSoloDaemon();
    const sessionId = createPrefixedId(ID_PREFIXES.session);

    try {
      const ws1 = await openWs(`${daemon.wsUrl}?token=${daemon.localAccessToken}`, {
        origin: 'http://127.0.0.1:5173',
      });

      // Ping/pong + RPC roundtrip
      const pongPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'ping', ts: 12345 }));
      expect(await pongPromise).toEqual([{ type: 'pong', ts: 12345 }]);

      const rpcPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'rpc.req', id: 'r1', method: 'identity-team.resolveContext' }));
      const [rpcRes] = await rpcPromise;
      expect(rpcRes).toMatchObject({ type: 'rpc.res', id: 'r1', ok: true });

      const routesPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'rpc.req', id: 'r2', method: 'model-gateway.listRoutes' }));
      const [routesRes] = await routesPromise;
      expect(routesRes).toMatchObject({ type: 'rpc.res', id: 'r2', ok: true });

      // Subscribe and receive initial 3 live events
      ws1.send(
        JSON.stringify({
          type: 'stream.subscribe',
          subscriptionId: 'sub_1',
          channel: { kind: 'session', sessionId, afterSeq: 0 },
        }),
      );
      const live3 = collectFrames(ws1, 3);
      for (let i = 1; i <= 3; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { text: `chunk-${i}` });
      }
      const receivedLive = await live3;
      const lastSeq = receivedLive[2]?.type === 'stream.event' ? receivedLive[2].seq! : 0;
      expect(lastSeq).toBe(3);

      // Simulate disconnect while 20 events happen server-side
      ws1.close();
      await new Promise((r) => setTimeout(r, 30));
      for (let i = 4; i <= 23; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { text: `offline-${i}` });
      }

      // Reconnect with afterSeq = 3 -> receives exact 20 missed events (seq 4..23), ordered, no duplicates
      const ws2 = await openWs(`${daemon.wsUrl}?token=${daemon.localAccessToken}`);
      const replay20 = collectFrames(ws2, 20);
      ws2.send(
        JSON.stringify({
          type: 'stream.subscribe',
          subscriptionId: 'sub_2',
          channel: { kind: 'session', sessionId, afterSeq: lastSeq },
        }),
      );
      const replayed = await replay20;
      const seqs = replayed.map((f) => (f.type === 'stream.event' ? f.seq : -1));
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 4));
      ws2.close();
    } finally {
      await daemon.close();
    }
  });

  it('blocks /policy/check until human approval is resolved and supports WS PTY I/O', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-policy-pty-'));
    const daemon = await createSoloDaemon({ dataDir: tmpDir });
    const ctx = daemon.db.createRequestContext('tr_policy_1');
    try {
      const session = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Policy test',
        harness: 'pi',
        workingDir: tmpDir,
        permissionMode: 'workspace-write',
      });
      const { sessionToken } = await daemon.modelGateway.issueSessionToken(ctx, {
        sessionId: session.id,
        allowedGroups: ['standard'],
      });

      // Trigger blocking /policy/check on sensitive .env.local
      const checkPromise = fetch(`${daemon.baseUrl}/policy/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
        body: JSON.stringify({ toolName: 'write', input: { path: path.join(tmpDir, '.env.local') } }),
      }).then((r) => r.json() as Promise<{ allow: boolean; reason?: string }>);

      // Wait briefly until approval record appears
      let pending = await daemon.sessionRuntime.listPendingApprovals(ctx, { sessionId: session.id });
      for (let i = 0; i < 20 && pending.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        pending = await daemon.sessionRuntime.listPendingApprovals(ctx, { sessionId: session.id });
      }
      expect(pending).toHaveLength(1);

      // Approve from host -> unblocks /policy/check immediately
      await daemon.sessionRuntime.resolveApproval(ctx, {
        approvalId: pending[0]!.id,
        decision: 'approved',
      });
      const verdict = await checkPromise;
      expect(verdict.allow).toBe(true);

      // Verify WS PTY open -> command -> output -> close
      const ws = await openWs(`${daemon.wsUrl}?token=${daemon.localAccessToken}`);
      const ptyOutputPromise = new Promise<string>((resolve, reject) => {
        let acc = '';
        const timer = setTimeout(() => reject(new Error(`PTY timeout, got: ${acc}`)), 5000);
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as ServerWsFrame;
          if (frame.type === 'pty.data' && frame.ptyId === 'pty_t1') {
            acc += Buffer.from(frame.dataBase64, 'base64').toString('utf8');
            if (acc.includes('RAKKO_PTY_OK')) {
              clearTimeout(timer);
              resolve(acc);
            }
          }
        });
      });
      ws.send(
        JSON.stringify({
          type: 'pty.open',
          ptyId: 'pty_t1',
          nodeId: 'local',
          cwd: tmpDir,
          cols: 80,
          rows: 24,
        }),
      );
      ws.send(
        JSON.stringify({
          type: 'pty.data',
          ptyId: 'pty_t1',
          dataBase64: Buffer.from('echo RAKKO_PTY_OK\r\n', 'utf8').toString('base64'),
        }),
      );
      const out = await ptyOutputPromise;
      expect(out).toContain('RAKKO_PTY_OK');
      ws.send(JSON.stringify({ type: 'pty.close', ptyId: 'pty_t1' }));
      ws.close();
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs a real managed Pi autonomous tool-calling turn through /proxy/v1/chat/completions and settles ledger', async () => {
    const bundledPi = path.join(
      process.cwd(),
      '.runtime-cache',
      'pi',
      '1.10.0',
      'node_modules',
      '@earendil-works',
      'pi-coding-agent',
      'dist',
      'bundle',
      'cli.js',
    );
    if (!fs.existsSync(bundledPi)) {
      return;
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-pi-e2e-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-pi-data-'));
    let requestCount = 0;
    let sawTools = false;
    let sawAuthHeader = '';

    const mockLlm = http.createServer(async (req, res) => {
      sawAuthHeader = req.headers.authorization ?? '';
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role?: string }>;
      };
      if (Array.isArray(body.tools) && body.tools.length > 0) sawTools = true;
      requestCount += 1;

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (requestCount === 1) {
        // Turn 1: instruct Pi to call its built-in `write` tool to create hello.txt
        const writeArgs = JSON.stringify({ path: 'hello.txt', content: 'Hello from autonomous Pi!\n' });
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_write_1', type: 'function', function: { name: 'write', arguments: writeArgs } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1000, completion_tokens: 200 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Turn 2: after Pi executed `write` and posted the tool result back, reply with final answer
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl_2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Created hello.txt successfully.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl_2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 100 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    const { port: llmPort } = mockLlm.address() as AddressInfo;

    const route: ProviderRouteSpec = {
      providerId: 'mock-e2e',
      protocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      apiKey: 'sk-upstream-isolated-key',
      modelId: 'mock-agent-model',
      inputMicrosPer1k: 1000,
      outputMicrosPer1k: 2000,
    };

    const daemon = await createSoloDaemon({
      dataDir,
      modelRoutes: { fast: [route], standard: [route], expert: [route], 'vision-cua': [route] },
    });

    const ctx = daemon.db.createRequestContext('tr_pi_e2e');
    try {
      const session = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Real Pi E2E',
        harness: 'pi',
        modelGroup: 'standard',
        workingDir: workDir,
        permissionMode: 'workspace-write',
      });

      const turn = await daemon.sessionRuntime.sendTurn(ctx, {
        sessionId: session.id,
        prompt: 'Create hello.txt with a greeting.',
      });

      expect(sawTools).toBe(true);
      expect(sawAuthHeader).toBe('Bearer sk-upstream-isolated-key');
      expect(requestCount).toBeGreaterThanOrEqual(2);
      expect(turn.text).toContain('Created hello.txt successfully.');
      expect(fs.readFileSync(path.join(workDir, 'hello.txt'), 'utf8')).toBe('Hello from autonomous Pi!\n');

      const evs = await daemon.sessionRuntime.listEvents(ctx, { sessionId: session.id });
      expect(evs.some((e) => e.topic === 'tool.call.started')).toBe(true);
      expect(evs.some((e) => e.topic === 'tool.call.completed')).toBe(true);

      const ledger = await daemon.modelGateway.queryUsageLedger(ctx);
      expect(ledger.length).toBeGreaterThanOrEqual(2);
      const totalMicros = ledger.reduce((sum, e) => sum + e.costMicros, 0);
      expect(totalMicros).toBeGreaterThan(0);
    } finally {
      await daemon.close();
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('Phase 1A: enforces pre-call budget cap, 429 fallback, and Anthropic protocol bridging on /proxy/v1/chat/completions', async () => {
    let primaryHits = 0;
    let anthropicHits = 0;

    // Primary route always returns 429
    const server429 = http.createServer((_req, res) => {
      primaryHits += 1;
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limited' } }));
    });
    // Secondary route speaks native Anthropic Messages SSE
    const serverAnthropic = http.createServer(async (req, res) => {
      anthropicHits += 1;
      expect(req.url).toBe('/v1/messages');
      expect(req.headers['x-api-key']).toBe('sk-ant-isolated');
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 500, output_tokens: 0 } } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello from Claude bridge!' } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } })}\n\n`,
      );
      res.end();
    });

    await Promise.all([
      new Promise<void>((r) => server429.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => serverAnthropic.listen(0, '127.0.0.1', r)),
    ]);
    const p429 = (server429.address() as AddressInfo).port;
    const pAnt = (serverAnthropic.address() as AddressInfo).port;

    const routes: ProviderRouteSpec[] = [
      {
        providerId: 'primary-429',
        protocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${p429}/v1`,
        apiKey: 'sk-primary',
        modelId: 'm1',
        inputMicrosPer1k: 1000,
        outputMicrosPer1k: 2000,
      },
      {
        providerId: 'backup-anthropic',
        protocol: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${pAnt}/v1`,
        apiKey: 'sk-ant-isolated',
        modelId: 'claude-sonnet',
        inputMicrosPer1k: 3000,
        outputMicrosPer1k: 15000,
      },
    ];

    const daemon = await createSoloDaemon({
      modelRoutes: { fast: routes, standard: routes, expert: routes, 'vision-cua': routes },
    });
    const ctx = daemon.db.createRequestContext('tr_proxy_1a');
    try {
      const rootRunId = createPrefixedId(ID_PREFIXES.workflowRun);
      await daemon.modelGateway.registerRunBudget(ctx, { rootRunId, limitMicros: 20_000 });
      const { sessionToken } = await daemon.modelGateway.issueSessionToken(ctx, {
        sessionId: 'ses_bridge_1',
        rootRunId,
        allowedGroups: ['standard'],
      });

      // 1. Streaming call falls back from 429 OpenAI to Anthropic Messages and emits valid OpenAI SSE!
      const resp1 = await fetch(`${daemon.baseUrl}/proxy/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
        body: JSON.stringify({ model: 'standard', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(resp1.status).toBe(200);
      const sseText = await resp1.text();
      expect(primaryHits).toBe(1);
      expect(anthropicHits).toBe(1);
      expect(sseText).toContain('Hello from Claude bridge!');
      expect(sseText).toContain('[DONE]');

      // 2. Now tighten budget below reservation (5000) -> blocked BEFORE calling upstream!
      await daemon.modelGateway.registerRunBudget(ctx, { rootRunId, limitMicros: 3_000 });
      const resp2 = await fetch(`${daemon.baseUrl}/proxy/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
        body: JSON.stringify({ model: 'standard', stream: true, messages: [{ role: 'user', content: 'over budget' }] }),
      });
      expect(resp2.status).toBe(402);
      expect(primaryHits).toBe(1); // Upstream was NEVER called!
      expect(anthropicHits).toBe(1);
    } finally {
      await daemon.close();
      await new Promise<void>((r) => server429.close(() => r()));
      await new Promise<void>((r) => serverAnthropic.close(() => r()));
    }
  });

  it('Stage B0 (KM-03 / SEC-08): archives project session context via EventBus and isolates /api/km/* project assets by sessionToken', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-b0-daemon-'));
    const projADir = path.join(tmpDir, 'proj-a');
    const projBDir = path.join(tmpDir, 'proj-b');
    fs.mkdirSync(projADir, { recursive: true });
    fs.mkdirSync(projBDir, { recursive: true });

    const daemon = await createSoloDaemon({ dataDir: path.join(tmpDir, 'data'), port: 0, sandboxPort: 0 });
    const ctx = daemon.db.createRequestContext('tr_b0_e2e');
    try {
      const projA = await daemon.workspaceNode.registerProject(ctx, { rootPath: projADir, name: 'Project A' });
      const projB = await daemon.workspaceNode.registerProject(ctx, { rootPath: projBDir, name: 'Project B' });

      const sesA = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Design Auth API',
        workingDir: projADir,
        projectId: projA.id,
      });
      const sesB = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Project B Session',
        workingDir: projBDir,
        projectId: projB.id,
      });

      const tokA = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: sesA.id, allowedGroups: ['standard'] })
      ).sessionToken;
      const tokB = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: sesB.id, allowedGroups: ['standard'] })
      ).sessionToken;

      // 1. Project A session puts an indexed document asset via /api/km/assets/put
      const putResp = await fetch(`${daemon.baseUrl}/api/km/assets/put`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': tokA },
        body: JSON.stringify({
          name: 'auth-contract.md',
          kind: 'document',
          content: '# Auth Contract\nUse Ed25519 JWT signing keys.',
          indexInKb: true,
        }),
      });
      expect(putResp.status).toBe(200);
      const putJson = (await putResp.json()) as { ok: boolean; result: { id: string; uri: string } };
      expect(putJson.ok).toBe(true);
      expect(putJson.result.uri).toContain(`asset://${projA.id}/`);

      // 2. Project A searches KB via /api/km/kb/search -> receives SEC-08 trusted="false" wrapper
      const kbResp = await fetch(`${daemon.baseUrl}/api/km/kb/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': tokA },
        body: JSON.stringify({ query: 'Ed25519' }),
      });
      const kbJson = (await kbResp.json()) as { ok: boolean; result: { hits: Array<{ wrappedXml: string }>; promptBlock: string } };
      expect(kbJson.ok).toBe(true);
      expect(kbJson.result.hits).toHaveLength(1);
      expect(kbJson.result.promptBlock).toContain('trusted="false"');

      // 3. Host Authority: Project B session MUST NOT read Project A's asset (403 FORBIDDEN)
      const crossResp = await fetch(`${daemon.baseUrl}/api/km/assets/get`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': tokB },
        body: JSON.stringify({ uriOrId: putJson.result.uri }),
      });
      expect(crossResp.status).toBe(403);

      // 4. EventBus async archiving: settling a turn on Project A archives work ledger into Project A context timeline
      await daemon.eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: 'session.turn.settled',
        aggregateId: sesA.id,
        aggregateVersion: 1,
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        traceId: ctx.traceId,
        occurredAt: Date.now(),
        payload: {
          sessionId: sesA.id,
          projectId: projA.id,
          turnId: 'turn_1',
          outcome: 'ok',
          tailText: 'Completed Ed25519 signing specification.',
        },
      });

      const ctxResp = await fetch(`${daemon.baseUrl}/api/km/context/list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': tokA },
        body: JSON.stringify({ query: 'Ed25519' }),
      });
      const ctxJson = (await ctxResp.json()) as { ok: boolean; result: Array<{ title: string; summary: string }> };
      expect(ctxJson.ok).toBe(true);
      expect(ctxJson.result).toHaveLength(1);
      expect(ctxJson.result[0]?.title).toBe('Design Auth API');
      expect(ctxJson.result[0]?.summary).toContain('Ed25519');
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Stage B1 (CT-01 / CT-02 / CT-10): enforces Host Authority on /api/orca/* endpoints and hard-blocks Orca Worker memory writes via /api/km/*', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-b1-daemon-'));
    const workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });

    const daemon = await createSoloDaemon({ dataDir: path.join(tmpDir, 'data'), port: 0, sandboxPort: 0 });
    const ctx = daemon.db.createRequestContext('tr_b1_e2e');
    try {
      const leadSes = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Orca Lead Session',
        harness: 'pi',
        workingDir: workDir,
      });
      const leadTok = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: leadSes.id, allowedGroups: ['standard'] })
      ).sessionToken;

      // 1. Lead starts team & creates 1 Pi worker via /api/orca/lead/*
      const startRes = await fetch(`${daemon.baseUrl}/api/orca/lead/start_team`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': leadTok },
        body: JSON.stringify({ title: 'Pi Squad' }),
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as { ok: boolean; result: { team: { id: string } } };
      expect(startJson.ok).toBe(true);
      expect(startJson.result.team.id).toMatch(/^tm_/);

      const createRes = await fetch(`${daemon.baseUrl}/api/orca/lead/create_workers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': leadTok },
        body: JSON.stringify({
          workers: [{ role: 'developer', label: 'dev-pi', harness: 'pi', worktreeMode: 'shared_root' }],
        }),
      });
      expect(createRes.status).toBe(200);
      const createJson = (await createRes.json()) as {
        ok: boolean;
        result: { created: Array<{ worker: { id: string; sessionId: string } }> };
      };
      const worker = createJson.result.created[0]!.worker;

      const workerTok = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: worker.sessionId, allowedGroups: ['standard'] })
      ).sessionToken;

      // 2. CT-10: Orca Worker attempting to write long-term memory MUST be hard-blocked with 403 MEMORY_WRITE_FORBIDDEN_FOR_WORKER
      const memWriteRes = await fetch(`${daemon.baseUrl}/api/km/memory/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': workerTok },
        body: JSON.stringify({
          scope: 'project',
          type: 'project',
          name: 'worker-attempt',
          title: 'Illegal Write',
          description: 'Should be blocked',
          body: 'Workers are read-only for long-term memory.',
        }),
      });
      expect(memWriteRes.status).toBe(403);
      const memWriteJson = (await memWriteRes.json()) as { ok: boolean; error: { code: string } };
      expect(memWriteJson.error.code).toBe('MEMORY_WRITE_FORBIDDEN_FOR_WORKER');

      // Worker CAN still read/search long-term memory
      const memSearchRes = await fetch(`${daemon.baseUrl}/api/km/memory/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': workerTok },
        body: JSON.stringify({ query: 'anything' }),
      });
      expect(memSearchRes.status).toBe(200);

      // 3. CT-01: Worker calling Lead-only /api/orca/lead/start_team MUST be rejected with 403
      const escalatedRes = await fetch(`${daemon.baseUrl}/api/orca/lead/start_team`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': workerTok },
        body: JSON.stringify({ title: 'Rogue Team' }),
      });
      expect(escalatedRes.status).toBe(403);

      // 4. CT-01: Worker spoofing workerId on /api/orca/worker/send-to-lead MUST be rejected with 403
      const spoofRes = await fetch(`${daemon.baseUrl}/api/orca/worker/send-to-lead`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': workerTok },
        body: JSON.stringify({ workerId: 'wrk_spoofed', message: 'Fake report' }),
      });
      expect(spoofRes.status).toBe(403);

      // 5. Legitimate Worker report via /api/orca/worker/send-to-lead succeeds and produces rpt_ report
      const reportRes = await fetch(`${daemon.baseUrl}/api/orca/worker/send-to-lead`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': workerTok },
        body: JSON.stringify({ message: 'Task completed cleanly.', statusHint: 'in_review' }),
      });
      expect(reportRes.status).toBe(200);
      const reportJson = (await reportRes.json()) as { ok: boolean; result: { reportId: string; reportFulfilled: boolean } };
      expect(reportJson.ok).toBe(true);
      expect(reportJson.result.reportId).toMatch(/^rpt_/);
      expect(reportJson.result.reportFulfilled).toBe(true);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Stage B2 (WT-01..05 / KM-07): executes LoopForge SOP with Module 2 preview extraction and HMAC-verified /hooks/schedule/:id webhook trigger', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-b2-daemon-'));
    const workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });

    const daemon = await createSoloDaemon({ dataDir: path.join(tmpDir, 'data'), port: 0, sandboxPort: 0 });
    const ctx = daemon.db.createRequestContext('tr_b2_e2e');
    try {
      const proj = await daemon.workspaceNode.registerProject(ctx, { rootPath: workDir, name: 'B2 Proj' });
      await daemon.workflowOrchestrator.saveWorkflow(ctx, {
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'preview-sop', name: 'Preview SOP', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 600, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 20 },
          inputs: {},
          nodes: [
            {
              id: 'gen_preview',
              type: 'deterministic',
              label: 'Generate Preview',
              config: {
                kind: 'preview_extract',
                title: 'SOP Landing Preview',
                htmlContent: '<!doctype html><html><body><h1>LoopForge Preview OK</h1></body></html>',
              },
            },
            { id: 'approve_gate', type: 'human_gate', label: 'Human Review', config: { mode: 'approve_reject' } },
          ],
          edges: [{ from: 'gen_preview', to: 'approve_gate' }],
        },
      });

      // Trigger SOP via HMAC-signed webhook endpoint /hooks/schedule/:id
      const secret = 'whsec_b2_daemon_secret';
      const sched = await daemon.knowledgeMemory.scheduleUpsert(ctx, {
        name: 'Webhook SOP Trigger',
        triggerKind: 'webhook',
        webhookSecret: secret,
        actionKind: 'run_workflow',
        actionConfig: { workflowSlug: 'preview-sop', projectId: proj.id, workingDir: workDir },
      });

      const body = JSON.stringify({ trigger: 'ci' });
      const tsSec = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${body}`).digest('hex');

      // Bad signature -> 403
      const badRes = await fetch(`${daemon.baseUrl}/hooks/schedule/${sched.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-rakko-timestamp': String(tsSec),
          'x-rakko-signature': 'deadbeef',
        },
        body,
      });
      expect(badRes.status).toBe(403);

      // Valid signature -> starts workflow run, extracts preview into Module 2 sandbox, pauses at human_gate!
      const okRes = await fetch(`${daemon.baseUrl}/hooks/schedule/${sched.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-rakko-timestamp': String(tsSec),
          'x-rakko-signature': `sha256=${sig}`,
        },
        body,
      });
      expect(okRes.status).toBe(200);

      const runs = await daemon.workflowOrchestrator.listRuns(ctx, { workflowSlug: 'preview-sop' });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe('waiting_human');
      expect(runs[0]?.previewUrls[0]).toContain(`${daemon.sandboxOrigin}/app/`);
      expect(runs[0]?.previewAssetUris[0]).toContain(`asset://${proj.id}/`);

      // Approve human_gate -> completes cleanly
      const done = await daemon.workflowOrchestrator.resolveHumanGate(ctx, {
        runId: runs[0]!.id,
        decision: 'approve',
      });
      expect(done.run.status).toBe('succeeded');
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Stage B2.5: enforces Flow Copilot host bridge (/api/copilot/*), Reuse-First teammates, Wiki bridge, and test-run verification', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-b25-copilot-'));
    const dataDir = path.join(tmpDir, 'data');
    const workDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(workDir, { recursive: true });
    const daemon = await createSoloDaemon({ dataDir });

    try {
      const ctx = daemon.db.createRequestContext('tr_b25_e2e');
      const proj = await daemon.workspaceNode.registerProject(ctx, {
        name: '订单审批系统',
        sourceKind: 'local_dir',
        rootPath: workDir,
        preferredMode: 'workflow',
        deploymentTarget: 'cloud_ready',
      });
      expect(proj.preferredMode).toBe('workflow');
      expect(proj.deploymentTarget).toBe('cloud_ready');
      await daemon.knowledgeMemory.wikiEnsureIndex(ctx, { projectId: proj.id, projectName: proj.name });

      // Existing expert created outside in chat (Workspace pool)
      await daemon.identityTeam.upsertTeammate(ctx, {
        slug: 'coding-expert',
        displayName: '外部编码专家',
        kind: 'ai',
        roleCategory: 'developer',
        personaPrompt: '专注高质量代码实现',
      });

      // Normal chat session MUST be blocked from calling /api/copilot/*
      const normalSes = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Normal Chat',
        workingDir: workDir,
        projectId: proj.id,
      });
      const normalTok = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: normalSes.id, allowedGroups: ['standard'] })
      ).sessionToken;
      const blockedRes = await fetch(`${daemon.baseUrl}/api/copilot/teammates/list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': normalTok },
        body: '{}',
      });
      expect(blockedRes.status).toBe(403);

      // Flow Copilot session can list/reuse existing teammates, create missing human approver, apply draft, and test-run!
      const copilotSes = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Flow Copilot',
        workingDir: workDir,
        projectId: proj.id,
        sessionKind: 'flow_copilot',
      });
      const cpTok = (
        await daemon.modelGateway.issueSessionToken(ctx, { sessionId: copilotSes.id, allowedGroups: ['standard'] })
      ).sessionToken;

      const callCp = async (endpoint: string, body: Record<string, unknown>) => {
        const res = await fetch(`${daemon.baseUrl}/api/copilot${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
          body: JSON.stringify(body),
        });
        return (await res.json()) as { ok: boolean; result?: any; error?: any };
      };

      // 1. Reuse-First lookup finds coding-expert
      const listed = await callCp('/teammates/list', { query: '编码' });
      expect(listed.ok).toBe(true);
      expect(listed.result.teammates.some((t: any) => t.slug === 'coding-expert')).toBe(true);

      // 2. Create missing human approver teammate (auto-bound to project)
      const createdHuman = await callCp('/teammates/create', {
        slug: 'li-reviewer',
        displayName: '李工（发布审批）',
        kind: 'human',
        humanProfile: { email: 'li@example.com', title: 'Release Owner' },
      });
      expect(createdHuman.ok).toBe(true);
      expect(createdHuman.result.boundToProject).toBe(true);

      // 3. Apply draft onto canvas -> emits workflow.draft.proposed event & auto-binds reused coding-expert
      const applied = await callCp('/workflow/apply-draft', {
        summary: '复用外部编码专家并新增李工审批节点',
        reusedTeammateSlugs: ['coding-expert'],
        createdTeammateSlugs: ['li-reviewer'],
        dsl: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'order-approval-sop', name: '订单研发审批流' },
          nodes: [
            { id: 'check_env', type: 'deterministic', label: '环境校验', config: { kind: 'script', command: 'echo ok' } },
            { id: 'li_gate', type: 'human_gate', label: '李工审核', config: { approverTeammateSlugs: ['li-reviewer'] } },
          ],
          edges: [{ from: 'check_env', to: 'li_gate' }],
        },
      });
      expect(applied.ok).toBe(true);
      expect(applied.result.nodeCount).toBe(2);

      const events = await daemon.sessionRuntime.listEvents(ctx, { sessionId: copilotSes.id, afterSeq: 0 });
      expect(events.some((e) => e.topic === 'workflow.draft.proposed')).toBe(true);
      const projTms = await daemon.identityTeam.listProjectTeammates(ctx, { projectId: proj.id });
      expect(projTms.map((x) => x.teammate.slug).sort()).toEqual(['coding-expert', 'li-reviewer']);

      // 4. Test-run via Copilot hits deterministic script -> pauses cleanly at li_gate!
      const testRes = await callCp('/workflow/test-run', {});
      expect(testRes.ok).toBe(true);
      expect(testRes.result.status).toBe('waiting_human');
      expect(testRes.result.pendingGateNodeId).toBe('li_gate');

      // 5. Copilot writes flow spec into shared Project LLM Wiki via /api/km/wiki/write
      const wikiRes = await fetch(`${daemon.baseUrl}/api/km/wiki/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
        body: JSON.stringify({
          path: 'wiki/workflows.md',
          content: '# SOP 规范\n订单流程由 @coding-expert 实现并由 @li-reviewer 审批。',
        }),
      });
      expect(wikiRes.status).toBe(200);
      const readWiki = await daemon.knowledgeMemory.wikiRead(ctx, { projectId: proj.id, path: 'wiki/workflows.md' });
      expect(readWiki.content).toContain('@li-reviewer');

      // 6. B2.6: Copilot lists reusable workflows & real capabilities; Wiki history/diff/context locate & gate evidence work end-to-end
      await daemon.workflowOrchestrator.saveWorkflow(ctx, {
        projectId: proj.id,
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'reusable-check', name: '通用校验子流', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 300, maxBudgetUsd: 2, maxCallDepth: 3, maxSteps: 10 },
          inputs: {},
          nodes: [{ id: 'ok', type: 'deterministic', config: { kind: 'script', command: 'echo sub-ok' } }],
          edges: [],
        },
      });
      const cpWfs = await callCp('/workflows/list', {});
      expect(cpWfs.ok).toBe(true);
      expect(cpWfs.result.workflows.some((w: any) => w.slug === 'reusable-check')).toBe(true);

      const cpCaps = await callCp('/capabilities/list', {});
      expect(cpCaps.ok).toBe(true);
      expect(Array.isArray(cpCaps.result.skills)).toBe(true);
      expect(Array.isArray(cpCaps.result.plugins)).toBe(true);

      // Update wiki v2 -> check /api/km/wiki/history, /api/km/wiki/diff, /api/km/context/locate
      await fetch(`${daemon.baseUrl}/api/km/wiki/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
        body: JSON.stringify({
          path: 'wiki/workflows.md',
          content: '# SOP 规范 v2\n新增 reusable-check 子流程与 @li-reviewer 审批。',
          logSummary: 'Upgrade workflow wiki to v2',
        }),
      });
      const histRes = await fetch(`${daemon.baseUrl}/api/km/wiki/history`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
        body: JSON.stringify({ path: 'wiki/workflows.md' }),
      }).then((r) => r.json()) as { ok: boolean; result: Array<{ version: number }> };
      expect(histRes.ok).toBe(true);
      expect(histRes.result.map((r) => r.version)).toEqual([2, 1]);

      const diffRes = await fetch(`${daemon.baseUrl}/api/km/wiki/diff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
        body: JSON.stringify({ path: 'wiki/workflows.md', fromVersion: 1, toVersion: 2 }),
      }).then((r) => r.json()) as { ok: boolean; result: { unifiedText: string } };
      expect(diffRes.ok).toBe(true);
      expect(diffRes.result.unifiedText).toContain('+新增 reusable-check');

      const locateRes = await fetch(`${daemon.baseUrl}/api/km/context/locate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakko-session-token': cpTok },
        body: JSON.stringify({ query: 'reusable-check', includeHistory: true }),
      }).then((r) => r.json()) as { ok: boolean; result: { hits: Array<{ coordinate: string }> } };
      expect(locateRes.ok).toBe(true);
      expect(locateRes.result.hits.some((h) => h.coordinate === 'wiki://wiki/workflows.md@v2')).toBe(true);

      // Gate review evidence works for paused test run
      const evidence = await daemon.workflowOrchestrator.getGateReviewEvidence(ctx, { runId: testRes.result.runId });
      expect(evidence.runId).toBe(testRes.result.runId);
      expect(evidence.nodeId).toBe('li_gate');

      // Review #3: Mounted readonly workspace KB slug works through app-bridge kb/search
      const wsKb = await daemon.knowledgeMemory.kbCreate(ctx, {
        ownerKind: 'workspace',
        ownerId: ctx.workspaceId,
        slug: 'company-docs',
        title: 'Company Docs',
      });
      await daemon.knowledgeMemory.kbUploadDoc(ctx, {
        kbId: wsKb.id,
        sourceName: 'runbook.md',
        content: 'Escalation policy: rotate_signing_key every 90 days.',
      });
      const kbBridgeRes = (await executeAppBridgeMethod(
        {
          appHosting: daemon.appHosting,
          modelGateway: daemon.modelGateway,
          knowledgeMemory: daemon.knowledgeMemory,
          workflowOrchestrator: daemon.workflowOrchestrator,
        },
        ctx,
        {
          tokenId: 'cap_kb_test',
          appId: 'app_kb_test',
          releaseId: 'apr_kb_test',
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          userId: ctx.actorUserId,
          surface: 'sidebar',
          approvedCapabilities: {
            knowledgeBase: {
              mode: 'mounted',
              maxMb: 10,
              allowRuntimeUpload: false,
              mountedReadonlyKbSlugs: ['company-docs'],
            },
            workflows: [],
            mcpTools: [],
            networkDomains: [],
          },
          issuedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
        'kb/search',
        { kb: 'company-docs', query: 'rotate_signing_key' },
      )) as { hits: Array<{ content?: string; wrappedXml: string }>; promptBlock: string };
      expect(kbBridgeRes.hits.length).toBeGreaterThanOrEqual(1);
      expect(kbBridgeRes.hits[0]?.wrappedXml).toContain('rotate_signing_key');
      expect(kbBridgeRes.promptBlock).toContain('trusted="false"');
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Wave 1 Security: enforces HTTP request body size limits and Vite server.fs lockdown against .rakko-data exposure', async () => {
    // 1. Verify apps/web/vite.config.ts explicitly locks server.fs so dev:network cannot serve .rakko-data secrets
    const viteCfgPath = path.resolve(import.meta.dirname, '..', '..', 'web', 'vite.config.ts');
    const viteCfgText = fs.readFileSync(viteCfgPath, 'utf8');
    expect(viteCfgText).toContain('strict: true');
    expect(viteCfgText).toContain('**/.rakko-data/**');
    expect(viteCfgText).toContain('**/local_access_token');
    expect(viteCfgText).toContain('**/*.dpapi');

    // 2. Verify daemon HTTP internal routes reject oversized bodies (>2 MiB on /api/runtime/question)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-body-cap-'));
    const dataDir = path.join(tmpDir, 'data');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const daemon = await createSoloDaemon({ dataDir });
    try {
      const ctx = daemon.db.createRequestContext('tr_body_cap');
      const ses = await daemon.sessionRuntime.createSession(ctx, { title: 'Cap Test', workingDir: workDir });
      const issued = await daemon.modelGateway.issueSessionToken(ctx, {
        sessionId: ses.id,
        allowedGroups: ['standard'],
      });
      const hugePayload = JSON.stringify({ prompt: 'x'.repeat(2 * 1024 * 1024 + 4096) });
      const res = await fetch(`${daemon.baseUrl}/api/runtime/question`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-rakko-session-token': issued.sessionToken,
        },
        body: hugePayload,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error?: { code?: string; message?: string } };
      expect(body.ok).toBe(false);
      expect(body.error?.message).toMatch(/exceeds .* byte limit/i);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Stage B3-01 (CUA-01..08): enforces /api/cua/* Host Authority, WS cua_session stream, and workflow cua_action acceptance', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-b3-cua-'));
    const dataDir = path.join(tmpDir, 'data');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const cuaDriver = createFakeBrowserDriver({
      onAction(call, screen) {
        if (call.method === 'click') {
          screen.domText = 'Acceptance Passed! Status OK.';
          screen.screenHash = 'abcdef0123456789';
        }
      },
    });
    const daemon = await createSoloDaemon({ dataDir, cuaDriver });

    try {
      // 1. Missing session token -> 401 UNAUTHORIZED
      const unauth = await fetch(`${daemon.baseUrl}/api/cua/cua_observe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `${daemon.sandboxOrigin}/app/rel_demo/` }),
      });
      expect(unauth.status).toBe(401);

      // 2. Host-authoritative /api/cua/* binds ownerSessionId from sessionToken (ignores spoofed cuaSessionId)
      const ctx = daemon.db.createRequestContext('tr_b3_cua');
      const proj = await daemon.workspaceNode.registerProject(ctx, { name: 'CUA Proj', rootPath: workDir });
      const ses = await daemon.sessionRuntime.createSession(ctx, { title: 'CUA Agent', workingDir: workDir });
      const issued = await daemon.modelGateway.issueSessionToken(ctx, {
        sessionId: ses.id,
        allowedGroups: ['standard'],
      });
      const headers = {
        'content-type': 'application/json',
        'x-rakko-session-token': issued.sessionToken,
      };

      const obsRes = await fetch(`${daemon.baseUrl}/api/cua/cua_observe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: `${daemon.sandboxOrigin}/app/rel_demo/`, cuaSessionId: 'cus_spoofed' }),
      });
      expect(obsRes.status).toBe(200);
      const obsJson = (await obsRes.json()) as {
        ok: boolean;
        result: { cuaSessionId: string; snapshotId: string; elements: Array<{ ref: string }> };
      };
      expect(obsJson.ok).toBe(true);
      expect(obsJson.result.cuaSessionId).not.toBe('cus_spoofed');
      const cuaSessionId = obsJson.result.cuaSessionId;

      const sessionRec = await daemon.cuaSandbox.getSession(ctx, { cuaSessionId });
      expect(sessionRec.ownerSessionId).toBe(ses.id);

      // Subscribe via WS to cua_session stream and verify timeline event forwarding
      const ws = await openWs(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.localAccessToken)}`);
      try {
        const subPromise = collectFrames(ws, 2, 3000);
        ws.send(
          JSON.stringify({
            type: 'stream.subscribe',
            subscriptionId: 'sub_cua_1',
            channel: { kind: 'cua_session', cuaSessionId },
          }),
        );

        const clickRes = await fetch(`${daemon.baseUrl}/api/cua/cua_click`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ snapshotId: obsJson.result.snapshotId, elementRef: '#e1' }),
        });
        expect(clickRes.status).toBe(200);

        const frames = await subPromise;
        expect(frames.some((f) => f.type === 'stream.event' && f.topic === 'cua.timeline.step')).toBe(true);
      } finally {
        ws.close();
      }

      const assertRes = await fetch(`${daemon.baseUrl}/api/cua/cua_assert`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ checks: [{ kind: 'text_contains', text: 'Acceptance Passed' }] }),
      });
      expect(assertRes.status).toBe(200);
      const assertJson = (await assertRes.json()) as { ok: boolean; result: { passed: boolean } };
      expect(assertJson.result.passed).toBe(true);

      const closeRes = await fetch(`${daemon.baseUrl}/api/cua/cua_close`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(closeRes.status).toBe(200);
      expect(cuaDriver.openSessions.size).toBe(0);

      // 3. Workflow cua_action wired into solo-daemon executes real acceptance check & saves asset:// screenshot
      const savedWf = await daemon.workflowOrchestrator.saveWorkflow(ctx, {
        projectId: proj.id,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'cua-preview-check', name: 'Preview Acceptance', version: 1, visibility: 'workspace' },
          limits: { maxCallDepth: 3, maxSteps: 20, maxDurationSec: 60, maxBudgetUsd: 1 },
          triggers: [],
          inputs: {},
          nodes: [
            {
              id: 'check_app',
              type: 'cua_action',
              config: {
                url: `${daemon.sandboxOrigin}/app/rel_demo/`,
                steps: [{ action: 'click', elementRef: '#e1' }],
                checks: [{ kind: 'text_contains', text: 'Acceptance Passed' }],
                captureScreenshot: true,
              },
            },
          ],
          edges: [],
        },
      });
      await daemon.workflowOrchestrator.publishWorkflow(ctx, { workflowId: savedWf.workflow.id });
      const runDetail = await daemon.workflowOrchestrator.startRun(ctx, {
        slugOrId: 'cua-preview-check',
        projectId: proj.id,
        workingDir: workDir,
      });
      expect(runDetail.run.status).toBe('succeeded');
      expect(runDetail.run.previewAssetUris.some((u) => u.startsWith(`asset://${proj.id}/`))).toBe(true);
      expect(JSON.stringify(runDetail.steps)).not.toContain('skipped_cua_pending_b3');
      expect(cuaDriver.openSessions.size).toBe(0);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
