import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ORCA_LEAD_TOOL_NAMES,
  ORCA_WORKER_TOOL_NAMES,
  type RequestContext,
} from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  OrcaCoordinatorRepository,
  buildOrcaLeadSystemPrompt,
  buildOrcaWorkerSystemPrompt,
  createOrcaCoordinatorService,
  type OrcaRuntimeDeps,
} from './index.js';
import { startOrcaCoordinatorServer } from './server.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_orca_test',
    orgId: 'org_solo',
    workspaceId: 'ws_solo',
    actorUserId: 'usr_solo',
    actorRole: 'owner',
    ...overrides,
  };
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-orca-git-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@rakko.local'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Rakko Test'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Orca Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  return dir;
}

function createFakeRuntime(opts?: {
  steerResult?: { accepted: boolean; steerFallbackReason?: string };
  failSessionCreationOnCall?: number;
  deniedNodes?: Set<string>;
  gitRepoRoot?: string;
}) {
  let sessionSeq = 0;
  let worktreeSeq = 0;
  const runningSessions = new Set<string>();
  const sentTurns: Array<{ sessionId: string; prompt: string; dispatchEpoch?: number }> = [];
  const interruptedSessions: string[] = [];
  const idleReleasedSessions: string[] = [];
  const createdWorktrees = new Map<string, { id: string; repoRoot: string; path: string; branch: string }>();
  const removedWorktrees: Array<{ worktreeId: string; deleteBranch?: boolean }> = [];
  const deletedSessions: string[] = [];
  const lifecycleOps: string[] = [];

  const runtime: OrcaRuntimeDeps = {
    async createWorkerSession(_ctx, _input) {
      sessionSeq += 1;
      if (opts?.failSessionCreationOnCall === sessionSeq) {
        throw new Error('Injected session creation failure');
      }
      return { id: `ses_wrk_${sessionSeq}` };
    },
    async deleteWorkerSession(_ctx, sessionId) {
      deletedSessions.push(sessionId);
    },
    async updateWorkerSession() {},
    async sendSessionTurn(_ctx, input) {
      sentTurns.push({
        sessionId: input.sessionId,
        prompt: input.prompt,
        ...(input.dispatchEpoch !== undefined ? { dispatchEpoch: input.dispatchEpoch } : {}),
      });
      runningSessions.add(input.sessionId);
    },
    async steerSessionTurn(_ctx, input) {
      if (opts?.steerResult) return opts.steerResult;
      sentTurns.push({ sessionId: input.sessionId, prompt: `[STEER] ${input.message}` });
      return { accepted: true };
    },
    async interruptSessionTurn(_ctx, sessionId) {
      interruptedSessions.push(sessionId);
    },
    async idleReleaseSession(_ctx, sessionId) {
      idleReleasedSessions.push(sessionId);
      lifecycleOps.push(`idleRelease:${sessionId}`);
      runningSessions.delete(sessionId);
    },
    isSessionRunning(sessionId) {
      return runningSessions.has(sessionId);
    },
    async createWorktree(_ctx, input) {
      worktreeSeq += 1;
      const id = `wt_orca_${worktreeSeq}`;
      if (opts?.gitRepoRoot) {
        const wtPath = path.join(path.dirname(opts.gitRepoRoot), `${path.basename(opts.gitRepoRoot)}-wt-${worktreeSeq}`);
        execFileSync('git', ['worktree', 'add', '-b', input.branch, wtPath, 'HEAD'], {
          cwd: opts.gitRepoRoot,
          stdio: 'ignore',
          windowsHide: true,
        });
        createdWorktrees.set(id, { id, repoRoot: opts.gitRepoRoot, path: wtPath, branch: input.branch });
        return { id, path: wtPath, branch: input.branch };
      }
      const fakePath = path.join(input.repoRoot, '.wt', `${worktreeSeq}`);
      createdWorktrees.set(id, { id, repoRoot: input.repoRoot, path: fakePath, branch: input.branch });
      return { id, path: fakePath, branch: input.branch };
    },
    async getWorktreeDiff(_ctx, worktreePath) {
      if (opts?.gitRepoRoot && fs.existsSync(worktreePath)) {
        const porcelain = execFileSync('git', ['status', '--porcelain'], {
          cwd: worktreePath,
          encoding: 'utf8',
          windowsHide: true,
        }).trim();
        const files = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
        return { files, dirty: files > 0 };
      }
      return { files: 0, dirty: false };
    },
    async mergeWorktree(_ctx, input) {
      const wt = createdWorktrees.get(input.worktreeId);
      if (opts?.gitRepoRoot && wt) {
        execFileSync('git', ['merge', '--no-edit', wt.branch], {
          cwd: wt.repoRoot,
          stdio: 'ignore',
          windowsHide: true,
        });
      }
      return { merged: true };
    },
    async removeWorktree(_ctx, input) {
      removedWorktrees.push(input);
      lifecycleOps.push(`removeWorktree:${input.worktreeId}`);
      const wt = createdWorktrees.get(input.worktreeId);
      if (opts?.gitRepoRoot && wt) {
        if (fs.existsSync(wt.path)) {
          execFileSync('git', ['worktree', 'remove', '--force', wt.path], {
            cwd: wt.repoRoot,
            stdio: 'ignore',
            windowsHide: true,
          });
        }
        if (input.deleteBranch) {
          execFileSync('git', ['branch', '-D', wt.branch], {
            cwd: wt.repoRoot,
            stdio: 'ignore',
            windowsHide: true,
          });
        }
      }
      createdWorktrees.delete(input.worktreeId);
    },
    async checkNodeOwnership(_ctx, nodeId) {
      if (opts?.deniedNodes?.has(nodeId)) {
        return { allowed: false, reason: `Node "${nodeId}" is private to another member` };
      }
      return { allowed: true };
    },
  };

  return {
    runtime,
    runningSessions,
    sentTurns,
    interruptedSessions,
    idleReleasedSessions,
    createdWorktrees,
    removedWorktrees,
    deletedSessions,
    lifecycleOps,
  };
}

describe('@rakko/service-orca-coordinator (Stage B1 · Cindy-aligned Pi Orca)', () => {
  it('CT-01 & CT-02: enforces Host Authority isolation (cross-team, spoofed workerId, unauthorized node) and full prompt/tool parity', async () => {
    const fake = createFakeRuntime({ deniedNodes: new Set(['nod_other_private']) });
    const repo = new OrcaCoordinatorRepository(':memory:');
    const svc = createOrcaCoordinatorService({ repository: repo, runtime: fake.runtime, batchWindowMs: 25 });
    const ctx = makeCtx();

    try {
      // Create two teams A and B
      const teamA = await svc.startTeam(ctx, { leadSessionId: 'ses_lead_a', title: 'Team A', workingDir: '/tmp/a' });
      const teamB = await svc.startTeam(ctx, { leadSessionId: 'ses_lead_b', title: 'Team B', workingDir: '/tmp/b' });

      const wA = (
        await svc.createWorkers(ctx, {
          teamId: teamA.team.id,
          workers: [{ role: 'developer', label: 'dev-a', worktreeMode: 'shared_root' }],
        })
      ).created[0]!.worker;
      const wB = (
        await svc.createWorkers(ctx, {
          teamId: teamB.team.id,
          workers: [{ role: 'developer', label: 'dev-b', worktreeMode: 'shared_root' }],
        })
      ).created[0]!.worker;

      // CT-02: Prompt / Tool Surface Parity
      const leadPrompt = buildOrcaLeadSystemPrompt(teamA.team, [wA]);
      for (const tool of ORCA_LEAD_TOOL_NAMES) {
        expect(leadPrompt).toContain(tool);
      }
      const workerPrompt = buildOrcaWorkerSystemPrompt(teamA.team, wA);
      for (const tool of ORCA_WORKER_TOOL_NAMES) {
        expect(workerPrompt).toContain(tool);
      }

      // Cross-team sendToWorker rejected with FORBIDDEN
      await expect(
        svc.sendToWorker(ctx, { teamId: teamA.team.id, workerRef: wB.id, message: 'Cross-team attack' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Unauthorized private node rejected cleanly
      const deniedRes = await svc.createWorkers(ctx, {
        teamId: teamA.team.id,
        workers: [
          {
            role: 'researcher',
            label: 'intruder',
            worktreeMode: 'shared_root',
            executionNodeId: 'nod_other_private',
          },
        ],
      });
      expect(deniedRes.created).toHaveLength(0);
      expect(deniedRes.failed[0]?.error).toContain('private to another member');

      // Worker binding token spoofing workerIdParam rejected with FORBIDDEN
      const wABinding = svc.getBindingForSession(wA.sessionId)!;
      expect(wABinding.orcaRole).toBe('worker');
      await expect(
        svc.sendToLead(ctx, {
          binding: wABinding,
          workerIdParam: wB.id,
          message: 'Spoofed report',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Tampered binding token rejected with UNAUTHORIZED
      expect(() => svc.validateBindingToken('orca_bnd_forged')).toThrowError(/Invalid or expired/);
    } finally {
      await svc.close();
    }
  });

  it('CT-03 & CT-04: fences stale Dispatch Epochs and emits 64KB fallback report on silent completion (never on stopped_by_user)', async () => {
    const fake = createFakeRuntime();
    const repo = new OrcaCoordinatorRepository(':memory:');
    const svc = createOrcaCoordinatorService({ repository: repo, runtime: fake.runtime, batchWindowMs: 20 });
    const ctx = makeCtx();

    try {
      const { team } = await svc.startTeam(ctx, { leadSessionId: 'ses_lead_epoch', title: 'Epoch Team', workingDir: '/tmp/e' });
      const worker = (
        await svc.createWorkers(ctx, {
          teamId: team.id,
          workers: [{ role: 'developer', label: 'dev-e', worktreeMode: 'shared_root', initialTask: 'Task 1' }],
        })
      ).created[0]!.worker;
      expect(worker.activeDispatchEpoch).toBe(1);

      // Interrupt and re-dispatch to epoch=2 via settle + immediate drain
      await svc.interruptWorker(ctx, { teamId: team.id, workerRef: worker.id, message: 'Task 2 urgent' });
      fake.runningSessions.delete(worker.sessionId);
      await svc.onSessionTurnSettled(ctx, { sessionId: worker.sessionId, dispatchEpoch: 1, outcome: 'aborted' });

      const afterDrain = (await svc.listWorkers(ctx, { teamId: team.id }))[0]!;
      expect(afterDrain.activeDispatchEpoch).toBe(2);
      expect(afterDrain.status).toBe('running');

      // CT-03: Late stale failure for epoch=1 MUST be silently ignored while epoch=2 is running
      const staleRes = await svc.onSessionTurnSettled(ctx, {
        sessionId: worker.sessionId,
        dispatchEpoch: 1,
        outcome: 'failed',
      });
      expect(staleRes).toEqual({ handled: true, ignored: true });
      expect((await svc.listWorkers(ctx, { teamId: team.id }))[0]!.status).toBe('running');

      // CT-04 (Case A): Worker streams output and finishes WITHOUT calling send_to_lead -> Host emits fallback report
      svc.onWorkerLiveDelta(worker.sessionId, 'Implemented OAuth PKCE flow cleanly.');
      fake.runningSessions.delete(worker.sessionId);
      const settleOk = await svc.onSessionTurnSettled(ctx, {
        sessionId: worker.sessionId,
        dispatchEpoch: 2,
        outcome: 'ok',
      });
      expect(settleOk.fallbackSent).toBe(true);

      await new Promise((r) => setTimeout(r, 60));
      const leadWakeups = fake.sentTurns.filter((t) => t.sessionId === 'ses_lead_epoch');
      expect(leadWakeups).toHaveLength(1);
      expect(leadWakeups[0]!.prompt).toContain('[Host Fallback Report');
      expect(leadWakeups[0]!.prompt).toContain('Implemented OAuth PKCE flow cleanly.');

      // Finish Lead turn so Lead is idle again
      fake.runningSessions.delete('ses_lead_epoch');
      await svc.onSessionTurnSettled(ctx, { sessionId: 'ses_lead_epoch', outcome: 'ok' });

      // CT-04 (Case B): idleWorker (stopped_by_user) MUST NOT emit fallback report
      await svc.sendToWorker(ctx, { teamId: team.id, workerRef: worker.id, message: 'Task 3' });
      svc.onWorkerLiveDelta(worker.sessionId, 'Partial abandoned output');
      await svc.idleWorker(ctx, { teamId: team.id, workerRef: worker.id, reason: 'stopped_by_user' });
      const settleStopped = await svc.onSessionTurnSettled(ctx, {
        sessionId: worker.sessionId,
        dispatchEpoch: 3,
        outcome: 'aborted',
      });
      expect(settleStopped.fallbackSent).not.toBe(true);

      await new Promise((r) => setTimeout(r, 50));
      expect(fake.sentTurns.filter((t) => t.sessionId === 'ses_lead_epoch')).toHaveLength(1);
    } finally {
      await svc.close();
    }
  });

  it('CT-05: supports persistent queue hold/release/update/move/merge (QUEUE_CHANGED & ALREADY_DISPATCHED) and steer fallback reason', async () => {
    const fake = createFakeRuntime({
      steerResult: { accepted: false, steerFallbackReason: 'tool_in_progress' },
    });
    const repo = new OrcaCoordinatorRepository(':memory:');
    const svc = createOrcaCoordinatorService({ repository: repo, runtime: fake.runtime, batchWindowMs: 20 });
    const ctx = makeCtx();

    try {
      const { team } = await svc.startTeam(ctx, { leadSessionId: 'ses_lead_q', title: 'Queue Team', workingDir: '/tmp/q' });
      const worker = (
        await svc.createWorkers(ctx, {
          teamId: team.id,
          workers: [{ role: 'developer', label: 'dev-q', worktreeMode: 'shared_root', initialTask: 'Running work' }],
        })
      ).created[0]!.worker;

      // Worker is running -> steer falls back to queue with explicit steerFallbackReason
      const m1 = await svc.sendToWorker(ctx, {
        teamId: team.id,
        workerRef: worker.id,
        message: 'First follow-up',
        delivery: 'steer',
      });
      expect(m1.queued).toBe(true);
      expect(m1.steerFallbackReason).toBe('tool_in_progress');

      const m2 = await svc.sendToWorker(ctx, { teamId: team.id, workerRef: worker.id, message: 'Second follow-up' });
      const m3 = await svc.sendToWorker(ctx, { teamId: team.id, workerRef: worker.id, message: 'Third follow-up' });

      // Hold m1, move m3 to position 0, update m2
      await svc.queueHold(ctx, { teamId: team.id, workerRef: worker.id, queuedMessageId: m1.queuedMessageId! });
      await svc.queueMove(ctx, { teamId: team.id, workerRef: worker.id, queuedMessageId: m3.queuedMessageId!, position: 0 });
      await svc.queueUpdate(ctx, {
        teamId: team.id,
        workerRef: worker.id,
        queuedMessageId: m2.queuedMessageId!,
        message: 'Second follow-up (edited)',
      });

      const snap = await svc.queueGet(ctx, { teamId: team.id, workerRef: worker.id });
      expect(snap.messages[0]?.id).toBe(m3.queuedMessageId);
      expect(snap.messages.find((x) => x.id === m1.queuedMessageId)?.status).toBe('paused');

      // Optimistic lock mismatch on merge MUST reject with QUEUE_CHANGED
      await expect(
        svc.queueMerge(ctx, {
          teamId: team.id,
          workerRef: worker.id,
          queuedMessageIds: [m3.queuedMessageId!, m2.queuedMessageId!],
          message: 'Combined 2+3',
          expectedVersion: snap.version - 1,
        }),
      ).rejects.toMatchObject({ code: 'QUEUE_CHANGED' });

      // Retry with fresh expectedVersion succeeds
      const merged = await svc.queueMerge(ctx, {
        teamId: team.id,
        workerRef: worker.id,
        queuedMessageIds: [m3.queuedMessageId!, m2.queuedMessageId!],
        message: 'Combined 2+3',
        expectedVersion: snap.version,
      });
      expect(merged.mergedMessageId).toBe(m3.queuedMessageId);
      expect(merged.replacedIds).toEqual([m2.queuedMessageId]);

      // Settle active turn -> pops Combined 2+3 while held m1 stays paused!
      fake.runningSessions.delete(worker.sessionId);
      await svc.onSessionTurnSettled(ctx, { sessionId: worker.sessionId, dispatchEpoch: 1, outcome: 'ok' });

      const lastWorkerTurn = fake.sentTurns.filter((t) => t.sessionId === worker.sessionId).at(-1)!;
      expect(lastWorkerTurn.prompt).toContain('Combined 2+3');
      expect(lastWorkerTurn.prompt).toContain('(Queue note:'); // Held item m1 annotated in prompt!

      // Attempting to cancel already-dispatched merged message MUST throw ALREADY_DISPATCHED
      await expect(
        svc.queueCancel(ctx, {
          teamId: team.id,
          workerRef: worker.id,
          queuedMessageId: merged.mergedMessageId,
        }),
      ).rejects.toMatchObject({ code: 'ALREADY_DISPATCHED' });

      // Release held m1 -> status returns to pending
      const released = await svc.queueRelease(ctx, {
        teamId: team.id,
        workerRef: worker.id,
        queuedMessageId: m1.queuedMessageId!,
      });
      expect(released.status).toBe('pending');
    } finally {
      await svc.close();
    }
  });

  it('CT-06 & CT-09: batches worker reports under wait_for_batch barrier, paginates read_report, and injects [Human Intervention Notice]', async () => {
    const fake = createFakeRuntime();
    const repo = new OrcaCoordinatorRepository(':memory:');
    const svc = createOrcaCoordinatorService({ repository: repo, runtime: fake.runtime, batchWindowMs: 30 });
    const ctx = makeCtx();

    try {
      const { team } = await svc.startTeam(ctx, { leadSessionId: 'ses_lead_b', title: 'Batch Team', workingDir: '/tmp/b' });
      const created = (
        await svc.createWorkers(ctx, {
          teamId: team.id,
          workers: [
            { role: 'backend', label: 'be-1', worktreeMode: 'shared_root', initialTask: 'Build API', batchId: 'b_auth' },
            { role: 'frontend', label: 'fe-1', worktreeMode: 'shared_root', initialTask: 'Build UI', batchId: 'b_auth' },
          ],
        })
      ).created;
      const w1 = created[0]!.worker;
      const w2 = created[1]!.worker;

      const barrier = await svc.waitForBatch(ctx, { teamId: team.id, batchId: 'b_auth', timeoutSec: 30 });
      expect(barrier.expectedWorkerIds.sort()).toEqual([w1.id, w2.id].sort());

      // CT-09: Human directly intervenes on w1
      const hi = await svc.recordHumanIntervention(ctx, {
        teamId: team.id,
        workerRef: w1.id,
        message: 'Switch JWT signing to Ed25519',
        sendToWorker: false,
      });
      expect(hi.recorded).toBe(true);

      // w1 submits long report -> barrier holds Lead wakeup until w2 also reports
      const longReport = 'Backend done. '.repeat(40);
      const r1 = await svc.sendToLead(ctx, {
        binding: svc.getBindingForSession(w1.sessionId)!,
        message: longReport,
        statusHint: 'in_review',
        artifacts: ['src/auth.ts'],
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(fake.sentTurns.filter((t) => t.sessionId === 'ses_lead_b')).toHaveLength(0);

      // w2 submits report -> barrier trips and wakes Lead ONCE with BOTH reports + [Human Intervention Notice]!
      await svc.sendToLead(ctx, {
        binding: svc.getBindingForSession(w2.sessionId)!,
        message: 'Frontend login screen complete.',
        statusHint: 'in_review',
      });
      await new Promise((r) => setTimeout(r, 50));

      const leadWakeups = fake.sentTurns.filter((t) => t.sessionId === 'ses_lead_b');
      expect(leadWakeups).toHaveLength(1);
      expect(leadWakeups[0]!.prompt).toContain('[Orca Batch Complete | batch_id=b_auth | workers=2]');
      expect(leadWakeups[0]!.prompt).toContain('[Human Intervention Notice');
      expect(leadWakeups[0]!.prompt).toContain('Switch JWT signing to Ed25519');
      expect(leadWakeups[0]!.prompt).toContain('Backend done.');
      expect(leadWakeups[0]!.prompt).toContain('Frontend login screen complete.');

      // Paginated read_report works accurately
      const page1 = await svc.readReport(ctx, { teamId: team.id, reportId: r1.reportId, offset: 0, limit: 120 });
      expect(page1.content.length).toBe(120);
      expect(page1.hasMore).toBe(true);
      const page2 = await svc.readReport(ctx, {
        teamId: team.id,
        reportId: r1.reportId,
        offset: page1.nextOffset,
        limit: 1000,
      });
      expect(page1.content + page2.content).toBe(longReport);
      expect(page2.hasMore).toBe(false);
    } finally {
      await svc.close();
    }
  });

  it('CT-08 & SVC-06: isolates concurrent real Git worktrees, enforces dirty diff disposition guard, and Saga-compensates failed worker creation', async () => {
    const repoRoot = initTempGitRepo();
    const fake = createFakeRuntime({ gitRepoRoot: repoRoot, failSessionCreationOnCall: 3 });
    const repo = new OrcaCoordinatorRepository(':memory:');
    const svc = createOrcaCoordinatorService({ repository: repo, runtime: fake.runtime, batchWindowMs: 20 });
    const ctx = makeCtx();

    try {
      const { team } = await svc.startTeam(ctx, {
        leadSessionId: 'ses_lead_git',
        title: 'Git Isolation Team',
        workingDir: repoRoot,
      });

      // Spawn 2 isolated workers + 1 failing worker (session creation fails on 3rd call -> triggers Saga rollback!)
      const res = await svc.createWorkers(ctx, {
        teamId: team.id,
        workers: [
          { role: 'developer', label: 'dev-1', worktreeMode: 'isolated_worktree' },
          { role: 'developer', label: 'dev-2', worktreeMode: 'isolated_worktree' },
          { role: 'tester', label: 'fail-3', worktreeMode: 'isolated_worktree' },
        ],
      });
      expect(res.created).toHaveLength(2);
      expect(res.failed).toHaveLength(1);
      // SVC-06: Saga compensated the 3rd worktree with deleteBranch: true!
      expect(fake.removedWorktrees).toHaveLength(1);
      expect(fake.removedWorktrees[0]?.deleteBranch).toBe(true);

      const w1 = res.created[0]!.worker;
      const w2 = res.created[1]!.worker;
      expect(w1.workingDir).not.toBe(w2.workingDir);
      expect(w1.worktreeBranch).not.toBe(w2.worktreeBranch);

      // Concurrent modifications in both worktrees without interfering
      fs.writeFileSync(path.join(w1.workingDir, 'feat-a.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(path.join(w2.workingDir, 'feat-b.ts'), 'export const b = 2;\n', 'utf8');

      // CT-08: Archiving dirty worktree without diffDisposition MUST throw CONFLICT
      await expect(svc.archiveWorker(ctx, { teamId: team.id, workerRef: w1.id })).rejects.toMatchObject({
        code: 'CONFLICT',
      });

      // endTeam without diffDisposition reports blockedWorkers without losing work
      const blockedEnd = await svc.endTeam(ctx, { teamId: team.id, archiveWorkers: true });
      expect(blockedEnd.blockedWorkers).toHaveLength(2);

      // Commit w1 change & archive with merge -> feat-a.ts lands on main!
      execFileSync('git', ['add', 'feat-a.ts'], { cwd: w1.workingDir, stdio: 'ignore', windowsHide: true });
      execFileSync('git', ['commit', '-m', 'add feat-a'], { cwd: w1.workingDir, stdio: 'ignore', windowsHide: true });
      const arch1 = await svc.archiveWorker(ctx, {
        teamId: team.id,
        workerRef: w1.id,
        diffDisposition: 'merge',
      });
      expect(arch1.worktreeAction).toBe('merged_and_removed');
      expect(fs.existsSync(path.join(repoRoot, 'feat-a.ts'))).toBe(true);
      // Harness process must be released before worktree removal (Windows cwd lock)
      const idleIdx = fake.lifecycleOps.indexOf(`idleRelease:${w1.sessionId}`);
      const rmIdx = fake.lifecycleOps.indexOf(`removeWorktree:${w1.worktreeId}`);
      expect(idleIdx).toBeGreaterThan(-1);
      expect(rmIdx).toBeGreaterThan(idleIdx);

      // Discard w2 dirty changes cleanly on endTeam
      const finalEnd = await svc.endTeam(ctx, {
        teamId: team.id,
        archiveWorkers: true,
        diffDisposition: 'discard',
      });
      expect(finalEnd.blockedWorkers).toHaveLength(0);
      expect(finalEnd.team.status).toBe('ended');
    } finally {
      await svc.close();
      // Clean up temporary repo & sibling worktree directories
      const parent = path.dirname(repoRoot);
      const base = path.basename(repoRoot);
      for (const entry of fs.readdirSync(parent)) {
        if (entry === base || entry.startsWith(`${base}-wt-`)) {
          fs.rmSync(path.join(parent, entry), { recursive: true, force: true });
        }
      }
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves Saved Team CRUD over HttpRpcTransport', async () => {
    const handle = await startOrcaCoordinatorServer({ internalSecret: 'sec_orca_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'orca-coordinator' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'orca-coordinator': handle.baseUrl },
        internalSecret: 'sec_orca_test',
      });
      const ctx = makeCtx();
      const saved = await rpc.invoke<{ id: string; revision: number }>('orca-coordinator', 'saveTeam', ctx, {
        name: 'Pi Core Pair',
        members: [
          { role: 'developer', label: 'dev-pi', harness: 'pi' },
          { role: 'reviewer', label: 'rev-pi', harness: 'pi' },
        ],
      });
      expect(saved.id).toMatch(/^stm_/);
      expect(saved.revision).toBe(1);

      const list = await rpc.invoke<Array<{ id: string }>>('orca-coordinator', 'listSavedTeams', ctx, {});
      expect(list.some((x) => x.id === saved.id)).toBe(true);

      const del = await rpc.invoke<{ deleted: boolean }>('orca-coordinator', 'deleteSavedTeam', ctx, {
        savedTeamId: saved.id,
      });
      expect(del.deleted).toBe(true);
    } finally {
      await handle.close();
    }
  });
});
