import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type RequestContext } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  AgentStartupStoppedError,
  FakeHarnessAdapter,
  SessionRuntimeRepository,
  StrictLfJsonlFramer,
  ToolLoopGuard,
  buildDynamicUserPreface,
  buildStableSystemPrefix,
  createSessionRuntimeService,
  evaluateToolPermission,
} from './index.js';
import { startSessionRuntimeServer } from './server.js';

function makeCtx(): RequestContext {
  return {
    traceId: 'tr_sr_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
  };
}

describe('@rakko/service-session-runtime (M1-05 & M3-03 · RT-01/06/07/08/09 / SEC-03 / SVC-05)', () => {
  it('RT-01: parses strict LF JSONL preserving U+2028, drops oversized frames, and honors startupSignal abort', async () => {
    const framer = new StrictLfJsonlFramer(64);
    const okPayload = JSON.stringify({ text: 'line1\u2028line2' });
    const hugeLine = `${'x'.repeat(100)}\n`;
    const frames = framer.push(Buffer.from(`${okPayload}\r\n${hugeLine}{"ok":true}\n`, 'utf8'));

    expect(frames).toHaveLength(3);
    expect(frames[0]).toEqual({ ok: true, record: { text: 'line1\u2028line2' } });
    expect(frames[1]).toMatchObject({ ok: false, code: 'PI_RPC_OVERSIZED_FRAME' });
    expect(frames[2]).toEqual({ ok: true, record: { ok: true } });

    const abortController = new AbortController();
    abortController.abort();
    const fake = new FakeHarnessAdapter({ kind: 'pi' });
    await expect(
      fake.startSession({
        sessionId: 'ses_abort',
        workingDir: os.tmpdir(),
        modelRef: { providerId: 'rakko-proxy', modelId: 'standard' },
        permissionMode: 'workspace-write',
        startupSignal: abortController.signal,
      }),
    ).rejects.toBeInstanceOf(AgentStartupStoppedError);
  });

  it('RT-06: enforces 3-tier tool permissions, workspace boundary and sensitive credential path protection', () => {
    const workDir = path.join(os.tmpdir(), 'rakko-ws-test');

    expect(
      evaluateToolPermission({ permissionMode: 'read-only', workingDir: workDir, toolName: 'read_file', input: { path: 'a.ts' } }),
    ).toEqual({ decision: 'allow', audit: false });

    expect(
      evaluateToolPermission({ permissionMode: 'read-only', workingDir: workDir, toolName: 'write_file', input: { path: 'a.ts' } }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluateToolPermission({
        permissionMode: 'workspace-write',
        workingDir: workDir,
        toolName: 'write_file',
        input: { path: path.join(workDir, 'src/ok.ts') },
      }),
    ).toEqual({ decision: 'allow', audit: false });

    expect(
      evaluateToolPermission({
        permissionMode: 'workspace-write',
        workingDir: workDir,
        toolName: 'write_file',
        input: { path: '../outside.ts' },
      }),
    ).toMatchObject({ decision: 'require_approval', riskLevel: 'high' });

    // Sensitive paths require approval even in full-access
    expect(
      evaluateToolPermission({
        permissionMode: 'full-access',
        workingDir: workDir,
        toolName: 'read_file',
        input: { path: '~/.ssh/id_rsa' },
      }),
    ).toMatchObject({ decision: 'require_approval', riskLevel: 'critical' });

    expect(
      evaluateToolPermission({
        permissionMode: 'workspace-write',
        workingDir: workDir,
        toolName: 'read_file',
        input: { path: '.env.local' },
      }),
    ).toMatchObject({ decision: 'require_approval', riskLevel: 'critical' });
  });

  it('RT-07 / RT-09: trips ToolLoopGuard on 4 identical errors and preserves byte-stable Prompt Cache prefix', () => {
    const guard = new ToolLoopGuard(4);
    expect(guard.record('bash', { cmd: 'bad' }, false, 'INVALID_ARGS')).toEqual({ tripped: false, count: 1 });
    expect(guard.record('bash', { cmd: 'bad' }, false, 'INVALID_ARGS')).toEqual({ tripped: false, count: 2 });
    expect(guard.record('bash', { cmd: 'bad' }, false, 'INVALID_ARGS')).toEqual({ tripped: false, count: 3 });
    expect(guard.record('bash', { cmd: 'bad' }, false, 'INVALID_ARGS')).toEqual({ tripped: true, count: 4 });
    // Varied call resets cleanly
    expect(guard.record('bash', { cmd: 'ok' }, true)).toEqual({ tripped: false, count: 0 });

    const p1 = buildStableSystemPrefix({ baseInstructions: 'You are Rakko.', toolContract: 'Use tools.' });
    const p2 = buildStableSystemPrefix({ baseInstructions: 'You are Rakko.', toolContract: 'Use tools.' });
    expect(p1.sha256).toBe(p2.sha256);

    const preface1 = buildDynamicUserPreface({ dateUtc: new Date('2026-12-28T01:02:03Z'), worktreeBranch: 'main' });
    const preface2 = buildDynamicUserPreface({ dateUtc: new Date('2026-12-28T23:59:59Z'), worktreeBranch: 'main' });
    expect(preface1).toBe(preface2);
  });

  it('RT-08 / SEC-03: executes dual-layer cross-harness Handover (degrading L2->L1 on failure) and reconciles orphan sessions', async () => {
    const piFake = new FakeHarnessAdapter({ kind: 'pi', scripts: [{ deltas: ['Pi step 1'] }] });
    const claudeFake = new FakeHarnessAdapter({
      kind: 'claude-code',
      supportsSteer: false,
      scripts: [{ deltas: ['Claude resumed!'] }],
    });
    const repo = new SessionRuntimeRepository(':memory:');
    const svc = createSessionRuntimeService({
      repository: repo,
      adapters: { pi: piFake, 'claude-code': claudeFake },
      summarizeHandoverLayer2: async () => {
        throw new Error('Fast summarizer offline');
      },
    });
    const ctx = makeCtx();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-sr-'));

    try {
      const session = await svc.createSession(ctx, {
        title: 'Build auth module',
        harness: 'pi',
        workingDir: tmpDir,
      });

      // Produce 7 events so olderEvents triggers L2 summary attempt
      for (let i = 0; i < 4; i++) {
        await svc.sendTurn(ctx, { sessionId: session.id, prompt: `step ${i}` });
      }

      // Switch Pi -> Claude Code; L2 fails and gracefully degrades to pure L1
      const { session: switched, handover } = await svc.switchHarnessHandover(ctx, {
        sessionId: session.id,
        toHarness: 'claude-code',
        worktreeBranch: 'rakko/solo/dev-1',
      });
      expect(switched.harness).toBe('claude-code');
      expect(handover.layer2Degraded).toBe(true);

      // Next turn runs on Claude Code and receives injected HandoverSnapshot preface
      const turnRes = await svc.sendTurn(ctx, { sessionId: session.id, prompt: 'continue' });
      expect(turnRes.text).toBe('Claude resumed!');
      expect(claudeFake.receivedPrompts[0]).toContain('Rakko Cross-Harness Handover: pi -> claude-code');

      // Approval & async question round-trip
      const toolCheck = await svc.evaluateAndRecordToolCall(ctx, {
        sessionId: session.id,
        toolName: 'read_file',
        toolInput: { path: '.env.local' },
      });
      expect(toolCheck.allow).toBe(false);
      expect(toolCheck.approval?.status).toBe('pending');
      const resolved = await svc.resolveApproval(ctx, {
        approvalId: toolCheck.approval!.id,
        decision: 'approved',
      });
      expect(resolved.status).toBe('approved');

      const q = await svc.askAsyncQuestion(ctx, { sessionId: session.id, prompt: 'Keep legacy JWT?' });
      expect((await svc.answerAsyncQuestion(ctx, { questionId: q.id, answer: 'Yes' })).status).toBe('answered');

      // SEC-03: orphan running session marked host_restart_orphan on reconciliation
      repo.updateSession(session.id, { status: 'running' });
      const orphaned = await svc.reconcileOrphanSessions(new Set());
      expect(orphaned).toEqual([session.id]);
      expect((await svc.getSession(ctx, { sessionId: session.id })).status).toBe('error');
    } finally {
      await svc.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startSessionRuntimeServer({ internalSecret: 'sec_sr_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'session-runtime' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'session-runtime': handle.baseUrl },
        internalSecret: 'sec_sr_test',
      });
      const harnesses = await rpc.invoke<Array<{ kind: string }>>(
        'session-runtime',
        'listAvailableHarnesses',
        makeCtx(),
        {},
      );
      expect(harnesses.map((h) => h.kind)).toEqual(['pi', 'claude-code', 'codex', 'acp']);
    } finally {
      await handle.close();
    }
  });
});
