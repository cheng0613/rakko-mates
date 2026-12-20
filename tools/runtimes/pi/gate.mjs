#!/usr/bin/env node
/**
 * Managed Pi Runtime Upgrade & Protocol Compatibility Gate
 * Analogous to Cindy's vendors:gate — MUST pass before any Pi version bump merges.
 *
 * Verifies 8 live invariants against a zero-internet local loopback proxy:
 *  1. Managed runtime ensures cleanly & passes SHA-512 + transitive license audit
 *  2. get_state handshake returns expected provider & model
 *  3. Zero real API key env leakage; loopback proxy receives x-rakko-session-token
 *  4. prompt -> tool_call intercepted by rakko-pi-bridge -> { block: true } blocks bash execution
 *  5. Blocked reason fed back to LLM; U+2028 preserved intact across strict LF (0x0A) framing
 *  6. steer injected mid-turn reaches subsequent model request
 *  7. abort mid-stream settles cleanly with agent_settled
 *  8. Closing stdin triggers orderly shutdown with exit code 0
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensurePiRuntime, loadPiManifest } from './ensure.mjs';
import { auditDirectoryLicenses } from '../../../scripts/check-licenses.mjs';

const BRIDGE_EXTENSION_SOURCE = `
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const proxyUrl = process.env.RAKKO_PROXY_URL!;
  const sessionToken = process.env.RAKKO_SESSION_TOKEN!;
  const policyUrl = process.env.RAKKO_POLICY_URL!;

  pi.registerProvider("rakko-proxy", {
    baseUrl: proxyUrl,
    apiKey: "rakko-ephemeral-gate-token",
    headers: {
      "x-rakko-session-token": sessionToken,
    },
    api: "openai-completions",
    models: [
      {
        id: "rakko-gate-1",
        name: "Rakko Gate Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  });

  pi.on("tool_call", async (event) => {
    const resp = await fetch(policyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-rakko-session-token": sessionToken,
      },
      body: JSON.stringify({ toolName: event.toolName, input: event.input }),
    });
    const verdict = (await resp.json()) as { allow: boolean; reason?: string };
    if (!verdict.allow) {
      return { block: true, reason: verdict.reason ?? "Blocked by Rakko host policy" };
    }
  });
}
`;

function writeSse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function createStrictLfRpcClient(child) {
  let buf = Buffer.alloc(0);
  const events = [];
  const waiters = [];

  function notify(rec) {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(rec)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(rec);
      }
    }
  }

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let idx;
    while ((idx = buf.indexOf(0x0a)) !== -1) {
      let line = buf.subarray(0, idx);
      buf = buf.subarray(idx + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      const str = line.toString('utf8');
      if (!str) continue;
      const rec = JSON.parse(str);
      events.push(rec);
      notify(rec);
    }
  });

  return {
    events,
    send(cmd) {
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
    },
    waitFor(pred, label, timeoutMs = 15000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `[runtimes:pi:gate] Timeout waiting for ${label} (seen: ${events.map((e) => e.type).join(', ')})`,
            ),
          );
        }, timeoutMs);
        waiters.push({ pred, resolve, timer });
      });
    },
  };
}

function assert(cond, message) {
  if (!cond) throw new Error(`[runtimes:pi:gate] ASSERTION FAILED: ${message}`);
}

async function runGate() {
  const manifest = loadPiManifest();
  const ensured = await ensurePiRuntime({ manifest });
  const { summary, hits } = auditDirectoryLicenses(ensured.installRoot);
  assert(hits.length === 0, `Forbidden licenses in Pi runtime: ${hits.join(', ')}`);
  console.log(
    `[runtimes:pi:gate] Runtime pi@${ensured.version} ready (${ensured.status}, ${summary.total} pkgs, 0 forbidden licenses).`,
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-pi-gate-'));
  const agentDir = path.join(tmpRoot, 'agent-home');
  const workDir = path.join(tmpRoot, 'work');
  const extPath = path.join(tmpRoot, 'rakko-pi-bridge-gate.ts');
  const sentinelFile = path.join(workDir, 'must-not-exist.txt');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(extPath, BRIDGE_EXTENSION_SOURCE.trimStart(), 'utf8');

  const sessionToken = 'tok_gate_ephemeral_01';
  let llmCalls = 0;
  let sawSteerInCall4 = false;
  const capturedTokens = [];
  const capturedBodies = [];
  const policyCalls = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};

    if (req.url === '/policy/check') {
      policyCalls.push({ token: req.headers['x-rakko-session-token'], body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ allow: false, reason: 'RAKKO_GATE_POLICY_BLOCKED: bash denied' }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      llmCalls += 1;
      capturedTokens.push(req.headers['x-rakko-session-token']);
      capturedBodies.push(body);

      if (llmCalls === 1) {
        // Turn 1: Trigger bash tool call (must be blocked by tool_call hook)
        writeSse(res, [
          {
            id: 'gate-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'rakko-gate-1',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_gate_1',
                      type: 'function',
                      function: {
                        name: 'bash',
                        arguments: JSON.stringify({ command: `echo LEAK > "${sentinelFile}"` }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: 'gate-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'rakko-gate-1',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          },
        ]);
        return;
      }

      if (llmCalls === 2) {
        // Turn 1 follow-up after tool block: include U+2028 to prove strict LF framing
        writeSse(res, [
          {
            id: 'gate-2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'rakko-gate-1',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'Blocked safely\u2028with U+2028 preserved.' },
                finish_reason: null,
              },
            ],
          },
          {
            id: 'gate-2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'rakko-gate-1',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 150, completion_tokens: 15, total_tokens: 165 },
          },
        ]);
        return;
      }

      if (llmCalls === 3) {
        // Turn 2 (steer test): emit slow tool_call so steer lands before next LLM turn
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'gate-3',
            object: 'chat.completion.chunk',
            created: 1700000002,
            model: 'rakko-gate-1',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_gate_2',
                      type: 'function',
                      function: { name: 'bash', arguments: '{"command":"echo steer-check"}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                id: 'gate-3',
                object: 'chat.completion.chunk',
                created: 1700000002,
                model: 'rakko-gate-1',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 300);
        return;
      }

      if (llmCalls === 4) {
        // Turn 2 follow-up after steer
        sawSteerInCall4 = raw.includes('RAKKO_GATE_STEER_MARKER');
        writeSse(res, [
          {
            id: 'gate-4',
            object: 'chat.completion.chunk',
            created: 1700000003,
            model: 'rakko-gate-1',
            choices: [
              { index: 0, delta: { role: 'assistant', content: 'Steer received.' }, finish_reason: null },
            ],
          },
          {
            id: 'gate-4',
            object: 'chat.completion.chunk',
            created: 1700000003,
            model: 'rakko-gate-1',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ]);
        return;
      }

      // Turn 3 (abort test): hold SSE stream open until abort
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'gate-5',
          object: 'chat.completion.chunk',
          created: 1700000004,
          model: 'rakko-gate-1',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Long stream...' }, finish_reason: null }],
        })}\n\n`,
      );
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 10000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Strip real API keys from child environment
  const childEnv = { ...process.env };
  delete childEnv.OPENAI_API_KEY;
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.GEMINI_API_KEY;
  childEnv.RAKKO_PROXY_URL = `${baseUrl}/v1`;
  childEnv.RAKKO_POLICY_URL = `${baseUrl}/policy/check`;
  childEnv.RAKKO_SESSION_TOKEN = sessionToken;

  const child = spawn(
    process.execPath,
    [
      ensured.cliPath,
      '--mode',
      'rpc',
      '--no-session',
      '--no-extensions',
      '-e',
      extPath,
      '--agent-dir',
      agentDir,
      '--provider',
      'rakko-proxy',
      '--model',
      'rakko-gate-1',
    ],
    {
      cwd: workDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const stderrChunks = [];
  child.stderr.on('data', (d) => stderrChunks.push(d.toString('utf8')));
  const rpc = createStrictLfRpcClient(child);

  try {
    // 1. Handshake get_state
    rpc.send({ id: 'g-state', type: 'get_state' });
    const stateRes = await rpc.waitFor((e) => e.id === 'g-state', 'get_state');
    assert(stateRes.success === true, 'get_state must succeed');
    assert(stateRes.data?.model?.provider === 'rakko-proxy', 'provider must be rakko-proxy');
    assert(stateRes.data?.model?.id === 'rakko-gate-1', 'model must be rakko-gate-1');

    // 2. Prompt + Policy block + U+2028 LF framing + agent_settled
    rpc.send({ id: 'g-p1', type: 'prompt', message: 'Run bash tool test' });
    const p1Res = await rpc.waitFor((e) => e.id === 'g-p1', 'prompt-1 response');
    assert(p1Res.success === true && p1Res.data?.disposition === 'started', 'prompt-1 must start');
    await rpc.waitFor((e) => e.type === 'agent_settled', 'agent_settled #1');

    assert(policyCalls.length >= 1, 'policy endpoint must be invoked');
    assert(!fs.existsSync(sentinelFile), 'blocked bash command must NOT execute');
    assert(
      JSON.stringify(capturedBodies[1] ?? {}).includes('RAKKO_GATE_POLICY_BLOCKED'),
      'blocked reason must be returned to LLM',
    );
    assert(
      rpc.events.some((e) => JSON.stringify(e).includes('\\u2028') || JSON.stringify(e).includes('\u2028')),
      'strict LF framing must preserve U+2028 inside JSON string',
    );
    assert(
      capturedTokens.every((t) => t === sessionToken),
      'loopback proxy must receive x-rakko-session-token on every call',
    );

    // 3. Steer injection mid-run
    const settledAfterP1 = rpc.events.filter((e) => e.type === 'agent_settled').length;
    const startsAfterP1 = rpc.events.filter((e) => e.type === 'agent_start').length;
    rpc.send({ id: 'g-p2', type: 'prompt', message: 'Start turn for steer' });
    await rpc.waitFor((e) => e.id === 'g-p2', 'prompt-2 response');
    await rpc.waitFor(
      () => rpc.events.filter((e) => e.type === 'agent_start').length > startsAfterP1,
      'agent_start #2',
    );
    rpc.send({ id: 'g-steer', type: 'steer', message: 'RAKKO_GATE_STEER_MARKER: pivot now' });
    const steerRes = await rpc.waitFor((e) => e.id === 'g-steer', 'steer response');
    assert(steerRes.success === true && steerRes.command === 'steer', 'steer must succeed');
    await rpc.waitFor(
      () => rpc.events.filter((e) => e.type === 'agent_settled').length > settledAfterP1,
      'agent_settled #2',
    );
    assert(sawSteerInCall4 === true, 'steer message must reach subsequent LLM request');

    // 4. Abort mid-stream
    const settledAfterP2 = rpc.events.filter((e) => e.type === 'agent_settled').length;
    const updatesBeforeP3 = rpc.events.filter((e) => e.type === 'message_update').length;
    rpc.send({ id: 'g-p3', type: 'prompt', message: 'Start slow stream for abort' });
    await rpc.waitFor((e) => e.id === 'g-p3', 'prompt-3 response');
    await rpc.waitFor(
      () => rpc.events.filter((e) => e.type === 'message_update').length > updatesBeforeP3,
      'message_update on turn 3',
    );
    rpc.send({ id: 'g-abort', type: 'abort' });
    const abortRes = await rpc.waitFor((e) => e.id === 'g-abort', 'abort response');
    assert(abortRes.success === true, 'abort must succeed');
    await rpc.waitFor(
      () => rpc.events.filter((e) => e.type === 'agent_settled').length > settledAfterP2,
      'agent_settled #3 after abort',
    );

    // 5. Orderly shutdown via stdin EOF
    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    assert(exitCode === 0, `Pi process must exit with code 0 on stdin EOF (got ${exitCode})`);

    console.log(
      `[runtimes:pi:gate] PASS — pi@${ensured.version} passed all 8 protocol/security invariants (LLM calls=${llmCalls}, policy blocks=${policyCalls.length}, exit=0).`,
    );
  } finally {
    if (!child.killed) child.kill();
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    await runGate();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
