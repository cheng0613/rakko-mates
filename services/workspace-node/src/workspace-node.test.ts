import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type RequestContext } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  OutputRingBuffer,
  PTY_RING_BUFFER_BYTES,
  PtyManager,
  WorkspaceNodeRepository,
  createWorkspaceNodeService,
  isProcessAlive,
  killProcessTree,
  resolveMainRepoRoot,
  spawnManagedProcess,
  validateGitAskpassUrl,
} from './index.js';
import { startWorkspaceNodeServer } from './server.js';
import { normalizeGitRepoUrl } from './workspace-driver.js';

function makeCtx(): RequestContext {
  return {
    traceId: 'tr_wn_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
  };
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-git-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@rakko.dev'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Rakko Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('@rakko/service-workspace-node (M1-04 · WN-03..07 / SVC-05)', () => {
  it('WN-03 / WN-04 / WN-05: handles idempotent worktree create/remove, main-root resolution, >512KB diff guard and clean conflict rollback', async () => {
    const repoDir = initTempGitRepo();
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-wt-root-'));
    const repo = new WorkspaceNodeRepository(':memory:');
    const svc = createWorkspaceNodeService({ repository: repo, worktreesRoot: wtRoot });
    const ctx = makeCtx();

    try {
      // Idempotent create with same reqId
      const wt1 = await svc.createWorktree(ctx, { reqId: 'req_wt_1', repoRoot: repoDir, workerLabel: 'dev' });
      const wt1Retry = await svc.createWorktree(ctx, { reqId: 'req_wt_1', repoRoot: repoDir, workerLabel: 'dev' });
      expect(wt1Retry.id).toBe(wt1.id);

      // git-common-dir resolves linked worktree back to main repo root (WN-04)
      expect(resolveMainRepoRoot(wt1.path)).toBe(resolveMainRepoRoot(repoDir));

      // Write both a normal file and a 600KB file (> 512KB limit -> statOnly, WN-05)
      fs.writeFileSync(path.join(wt1.path, 'README.md'), 'worker change\n', 'utf8');
      fs.writeFileSync(path.join(wt1.path, 'huge.bin'), Buffer.alloc(600 * 1024, 0x41));

      const diff = await svc.getWorktreeDiff(ctx, { worktreeId: wt1.id });
      const huge = diff.files.find((f) => f.path === 'huge.bin');
      const readme = diff.files.find((f) => f.path === 'README.md');
      expect(huge?.statOnly).toBe(true);
      expect(huge?.patch).toBeUndefined();
      expect(readme?.statOnly).toBe(false);
      expect(readme?.patch).toContain('worker change');

      // Commit worker change on worktree branch, create conflicting commit on main -> merge rolls back cleanly (WN-03)
      fs.rmSync(path.join(wt1.path, 'huge.bin'));
      execFileSync('git', ['add', 'README.md'], { cwd: wt1.path, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'worker edit'], { cwd: wt1.path, stdio: 'ignore' });

      fs.writeFileSync(path.join(repoDir, 'README.md'), 'main conflicting edit\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'main edit'], { cwd: repoDir, stdio: 'ignore' });

      const mergeRes = await svc.mergeWorktree(ctx, { worktreeId: wt1.id, targetBranch: 'main' });
      expect(mergeRes.merged).toBe(false);
      expect(mergeRes.conflictFiles).toContain('README.md');
      // Main working tree must remain clean after conflict abort
      expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toBe('main conflicting edit\n');

      // Idempotent remove
      expect(await svc.removeWorktree(ctx, { worktreeId: wt1.id, deleteBranch: true })).toEqual({ removed: true });
      expect(await svc.removeWorktree(ctx, { worktreeId: wt1.id, deleteBranch: true })).toEqual({ removed: true });
      expect(fs.existsSync(wt1.path)).toBe(false);
    } finally {
      await svc.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('WN-06: kills nested grandchild process tree leaving zero orphan processes', async () => {
    const pidFile = path.join(os.tmpdir(), `rakko-grandchild-${Date.now()}.pid`);
    const childScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;
    const child = spawnManagedProcess(process.execPath, ['-e', childScript], { stdio: 'ignore' });
    try {
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(isProcessAlive(child.pid!)).toBe(true);
      expect(isProcessAlive(grandchildPid)).toBe(true);

      await killProcessTree(child.pid!);
      await new Promise((r) => setTimeout(r, 150));

      expect(isProcessAlive(child.pid!)).toBe(false);
      expect(isProcessAlive(grandchildPid)).toBe(false);
    } finally {
      if (child.pid) await killProcessTree(child.pid);
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('WN-07: enforces 256KB ring buffer cap and live PTY replay + GIT_ASKPASS anti-phishing', async () => {
    const ring = new OutputRingBuffer(PTY_RING_BUFFER_BYTES);
    ring.push('A'.repeat(200 * 1024));
    ring.push('B'.repeat(100 * 1024));
    expect(ring.sizeBytes()).toBe(PTY_RING_BUFFER_BYTES);
    expect(ring.snapshot().endsWith('B'.repeat(1024))).toBe(true);

    expect(validateGitAskpassUrl('https://github.com/org/repo.git', ['github.com'])).toBe(true);
    expect(validateGitAskpassUrl('http://github.com/org/repo.git', ['github.com'])).toBe(false);
    expect(validateGitAskpassUrl('https://github.com.evil.com/org/repo.git', ['github.com'])).toBe(false);

    const pty = new PtyManager(16);
    const info = pty.open({ cwd: os.tmpdir(), cols: 100, rows: 30 });
    try {
      const chunks: string[] = [];
      pty.subscribe(info.ptyId, (c) => chunks.push(c));
      pty.resize(info.ptyId, 120, 40);
      pty.write(info.ptyId, 'echo RAKKO_PTY_ALIVE\r\n');
      const deadline = Date.now() + 5000;
      while (!pty.getReplayBuffer(info.ptyId).includes('RAKKO_PTY_ALIVE') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(pty.getReplayBuffer(info.ptyId)).toContain('RAKKO_PTY_ALIVE');
    } finally {
      await pty.closeAll();
    }
  });

  it('Phase 1B: manages projects, safe directory/file preview (blocking .env & traversal), and single-file git revert', async () => {
    const repoRoot = initTempGitRepo();
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, '.env.local'), 'SECRET=123\n', 'utf8');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add app'], { cwd: repoRoot, stdio: 'ignore' });

    const repo = new WorkspaceNodeRepository(':memory:');
    const svc = createWorkspaceNodeService({ repository: repo, worktreesRoot: path.join(repoRoot, '.wt') });
    const ctx = makeCtx();
    try {
      const proj = await svc.registerProject(ctx, { rootPath: repoRoot, name: 'demo-proj' });
      expect(proj.isGit).toBe(true);
      expect(await svc.listProjects(ctx)).toHaveLength(1);

      const dir = await svc.listDirectory(ctx, { rootDir: repoRoot });
      expect(dir.entries.some((e) => e.name === 'src' && e.kind === 'dir')).toBe(true);

      const matches = await svc.searchFiles(ctx, { rootDir: repoRoot, query: 'app.ts' });
      expect(matches).toContain('src/app.ts');

      const preview = await svc.readFilePreview(ctx, { rootDir: repoRoot, relPath: 'src/app.ts' });
      expect(preview.content).toContain('export const v = 1;');

      // Sensitive file & traversal must be blocked with FORBIDDEN
      await expect(svc.readFilePreview(ctx, { rootDir: repoRoot, relPath: '.env.local' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(svc.readFilePreview(ctx, { rootDir: repoRoot, relPath: '../../etc/passwd' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });

      // Modify tracked file + create untracked file -> revert both cleanly
      fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 999;\n', 'utf8');
      fs.writeFileSync(path.join(repoRoot, 'scratch.tmp'), 'temp\n', 'utf8');
      const revTracked = await svc.revertFile(ctx, { path: repoRoot, relPath: 'src/app.ts' });
      expect(revTracked).toEqual({ reverted: true, action: 'checkout' });
      expect(fs.readFileSync(path.join(repoRoot, 'src', 'app.ts'), 'utf8')).toContain('v = 1');

      const revUntracked = await svc.revertFile(ctx, { path: repoRoot, relPath: 'scratch.tmp' });
      expect(revUntracked).toEqual({ reverted: true, action: 'deleted' });
      expect(fs.existsSync(path.join(repoRoot, 'scratch.tmp'))).toBe(false);

      expect(await svc.removeProject(ctx, { projectId: proj.id })).toEqual({ removed: true });
    } finally {
      await svc.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startWorkspaceNodeServer({ internalSecret: 'sec_wn_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'workspace-node' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'workspace-node': handle.baseUrl },
        internalSecret: 'sec_wn_test',
      });
      const nodes = await rpc.invoke<Array<{ kind: string }>>('workspace-node', 'listNodes', makeCtx(), {});
      expect(nodes[0]?.kind).toBe('local');
    } finally {
      await handle.close();
    }
  });

  it('Stage A1 (A1-01/02): supports dual-mode local_dir & git_repo projects, blocks URL credentials, probes drivers, and materializes git_repo into isolated worktree', async () => {
    const originRepo = initTempGitRepo();
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-a1-wt-'));
    const repo = new WorkspaceNodeRepository(':memory:');
    const svc = createWorkspaceNodeService({ repository: repo, worktreesRoot: wtRoot });
    const ctx = makeCtx();

    try {
      // Driver capabilities always include local_worktree + docker_sandbox + future Stage D drivers
      const caps = await svc.getDriverCapabilities(ctx);
      expect(caps.find((c) => c.kind === 'local_worktree')?.available).toBe(true);
      expect(caps.some((c) => c.kind === 'docker_sandbox')).toBe(true);

      // Embedded credentials in HTTPS repoUrl must be rejected (security boundary)
      await expect(
        svc.registerProject(ctx, {
          sourceKind: 'git_repo',
          repoUrl: 'https://user:ghp_secret@github.com/org/private.git',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      // Register git_repo pointing to local Git repo URL and prepare an isolated workspace run
      const gitProj = await svc.registerProject(ctx, {
        sourceKind: 'git_repo',
        repoUrl: originRepo,
        name: 'cloud-sim-repo',
        defaultDriver: 'local_worktree',
      });
      expect(gitProj.sourceKind).toBe('git_repo');
      expect(gitProj.repoUrl).toBe(originRepo);
      expect(gitProj.defaultDriver).toBe('local_worktree');

      const prepared = await svc.prepareWorkspaceRun(ctx, {
        projectId: gitProj.id,
        workerLabel: 'pi',
      });
      expect(prepared.isolated).toBe(true);
      expect(prepared.driver).toBe('local_worktree');
      expect(prepared.worktreeId).toBeTruthy();
      expect(fs.existsSync(path.join(prepared.workingDir, 'README.md'))).toBe(true);

      await svc.removeWorktree(ctx, { worktreeId: prepared.worktreeId!, deleteBranch: true });
    } finally {
      await svc.close();
      fs.rmSync(originRepo, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  it('Stage A3 (A3-03): captures and restores non-invasive Git workspace snapshots without mutating HEAD or staging index', async () => {
    const repoRoot = initTempGitRepo();
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'ignored.log\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'v1-committed\n', 'utf8');
    execFileSync('git', ['add', '.gitignore', 'tracked.txt'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'seed'], { cwd: repoRoot, stdio: 'ignore' });

    // Create a staged change + an untracked file + an ignored file BEFORE taking snapshot
    fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'v2-snapshot-state\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'staged.txt'), 'keep-staged\n', 'utf8');
    execFileSync('git', ['add', 'staged.txt'], { cwd: repoRoot, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoRoot, 'untracked-at-snap.txt'), 'snap-untracked\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'ignored.log'), 'stay-ignored\n', 'utf8');

    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const repo = new WorkspaceNodeRepository(':memory:');
    const svc = createWorkspaceNodeService({ repository: repo, worktreesRoot: path.join(repoRoot, '.wt') });
    const ctx = makeCtx();

    try {
      const snap = await svc.createWorkspaceSnapshot(ctx, { path: repoRoot });
      expect(snap.isGit).toBe(true);
      expect(snap.gitRef).toMatch(/^[0-9a-f]{40}$/);

      // Mutate files and add new nested untracked files AFTER snapshot
      fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'v3-broken-edit\n', 'utf8');
      fs.rmSync(path.join(repoRoot, 'untracked-at-snap.txt'));
      fs.mkdirSync(path.join(repoRoot, 'extra', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'extra', 'nested', 'junk.ts'), 'export const junk = 1;\n', 'utf8');

      const restored = await svc.restoreWorkspaceSnapshot(ctx, { path: repoRoot, gitRef: snap.gitRef! });
      expect(restored.restored).toBe(true);
      expect(restored.removedFiles).toBe(1);

      // Exact state restored, post-snapshot files removed, ignored file & HEAD/staging preserved
      expect(fs.readFileSync(path.join(repoRoot, 'tracked.txt'), 'utf8')).toBe('v2-snapshot-state\n');
      expect(fs.readFileSync(path.join(repoRoot, 'untracked-at-snap.txt'), 'utf8')).toBe('snap-untracked\n');
      expect(fs.existsSync(path.join(repoRoot, 'extra', 'nested', 'junk.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(repoRoot, 'ignored.log'), 'utf8')).toBe('stay-ignored\n');
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()).toBe(headBefore);
      const cached = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repoRoot, encoding: 'utf8' }).trim();
      expect(cached).toBe('staged.txt');
    } finally {
      await svc.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('persists P0 project organization metadata and settings via updateProject', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-wn-org-'));
    const dbFile = path.join(tmpDir, 'wn.sqlite');
    const ctx = makeCtx();
    const svc1 = createWorkspaceNodeService({ repository: new WorkspaceNodeRepository(dbFile), worktreesRoot: path.join(tmpDir, '.wt') });
    try {
      const p = await svc1.registerProject(ctx, { rootPath: tmpDir, name: 'Demo Repo' });
      const now = Date.now();
      const updated = await svc1.updateProject(ctx, {
        projectId: p.id,
        name: 'Renamed Repo',
        defaultDriver: 'docker_sandbox',
        isPinned: true,
        isUnread: true,
        isMuted: true,
        tagColor: 'green',
        archivedAtMs: now,
      });
      expect(updated.name).toBe('Renamed Repo');
      expect(updated.defaultDriver).toBe('docker_sandbox');
      expect(updated.isPinned).toBe(true);
      expect(updated.isMuted).toBe(true);
      expect(updated.tagColor).toBe('green');
      expect(updated.archivedAtMs).toBe(now);
      await expect(svc1.updateProject(ctx, { projectId: p.id, name: '   ' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      await svc1.close();

      const svc2 = createWorkspaceNodeService({ repository: new WorkspaceNodeRepository(dbFile), worktreesRoot: path.join(tmpDir, '.wt') });
      try {
        const list = await svc2.listProjects(ctx);
        expect(list[0]?.name).toBe('Renamed Repo');
        expect(list[0]?.tagColor).toBe('green');
        const restored = await svc2.updateProject(ctx, { projectId: p.id, tagColor: null, archivedAtMs: null });
        expect(restored.tagColor).toBeUndefined();
        expect(restored.archivedAtMs).toBeUndefined();
      } finally {
        await svc2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Stage C2 (C2-01..C2-03): manages defaultProjectsDir, isolated _tasks, host dataDir guard, auto git init, and project-local .rakko-worktrees', async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-c2-sandbox-'));
    const dataDir = path.join(sandbox, 'app-data');
    const projectsRoot1 = path.join(sandbox, 'RakkoProjects');
    const projectsRoot2 = path.join(sandbox, 'CustomProjects');
    const wtRoot = path.join(dataDir, 'worktrees');
    const dbFile = path.join(dataDir, 'solo.sqlite');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'project-assets'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'project-assets', 'sample.txt'), 'hello-assets', 'utf8');

    const ctx = makeCtx();
    const svc = createWorkspaceNodeService({
      repository: new WorkspaceNodeRepository(dbFile),
      worktreesRoot: wtRoot,
      dataDir,
      defaultProjectsDir: projectsRoot1,
    });

    try {
      // 1. Default storage overview is strictly read-only (no mkdirSync side effect); ensureDefaultStorageDirs materializes the 3 default folders
      const ov0 = await svc.getStorageOverview(ctx);
      expect(ov0.defaultProjectsDir).toBe(path.resolve(projectsRoot1).replaceAll('\\', '/'));
      expect(ov0.tasksScratchDir).toBe(path.join(dataDir, 'owners', ctx.workspaceId, 'dialogues').replaceAll('\\', '/'));
      expect(ov0.teammatesWorkspaceDir).toBe(path.join(dataDir, 'owners', ctx.workspaceId, 'bots').replaceAll('\\', '/'));
      expect(fs.existsSync(ov0.tasksScratchDir)).toBe(false);
      expect(fs.existsSync(ov0.teammatesWorkspaceDir)).toBe(false);

      await svc.ensureDefaultStorageDirs(ctx);
      expect(fs.existsSync(ov0.defaultProjectsDir)).toBe(true);
      expect(fs.existsSync(ov0.tasksScratchDir)).toBe(true);
      expect(fs.existsSync(ov0.teammatesWorkspaceDir)).toBe(true);
      // Whitespace-only paths must be rejected by Zod schema (.trim().min(1))
      await expect(svc.updateStorageSettings(ctx, { defaultProjectsDir: '   ' })).rejects.toThrow();
      expect(ov0.isTasksScratchDirDefault).toBe(true);
      expect(ov0.isTeammatesWorkspaceDirDefault).toBe(true);
      expect(ov0.isDefaultProjectsDirDefault).toBe(true);
      expect(ov0.appDataDir).toBe(path.resolve(dataDir).replaceAll('\\', '/'));
      expect(ov0.worktreeLocationMode).toBe('project_local');
      expect(ov0.autoGitInitNewProjects).toBe(true);
      expect(ov0.usage.assetsBytes).toBeGreaterThan(0);

      // 2. Hard guard blocks appDataDir, its parent (sandbox), and its children with FORBIDDEN
      await expect(svc.registerProject(ctx, { rootPath: dataDir, name: 'bad-self' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(svc.registerProject(ctx, { rootPath: sandbox, name: 'bad-parent' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(
        svc.registerProject(ctx, { rootPath: path.join(dataDir, 'nested'), name: 'bad-child' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(svc.updateStorageSettings(ctx, { defaultProjectsDir: dataDir })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });

      // 3. Auto-creating projects without rootPath or with '.' allocates unique subdirs + git init (with initial commit)
      const p1 = await svc.registerProject(ctx, { name: 'Demo App', sourceKind: 'local_dir' });
      const p2 = await svc.registerProject(ctx, { name: 'Demo App', sourceKind: 'local_dir', rootPath: '.' });
      expect(p1.rootPath.startsWith(ov0.defaultProjectsDir + '/')).toBe(true);
      expect(p2.rootPath.startsWith(ov0.defaultProjectsDir + '/')).toBe(true);
      expect(p2.rootPath).not.toBe(p1.rootPath);
      expect(p1.isGit).toBe(true);
      expect(p2.isGit).toBe(true);
      expect(execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: p1.rootPath, encoding: 'utf8' }).trim()).toMatch(
        /^[0-9a-f]{40}$/,
      );

      // 4. Standalone tasks allocate isolated scratch folders under _tasks/
      const t1 = await svc.allocateTaskWorkspace(ctx, { titleHint: 'Analyze Sales CSV' });
      const t2 = await svc.allocateTaskWorkspace(ctx, { titleHint: 'Analyze Sales CSV' });
      expect(t1.isolated).toBe(true);
      expect(t1.workingDir.startsWith(ov0.tasksScratchDir + '/')).toBe(true);
      expect(t2.workingDir).not.toBe(t1.workingDir);
      expect(fs.existsSync(t1.workingDir)).toBe(true);

      // 5. Default project_local worktree lives under <project>/.rakko-worktrees/<readable> & hides via .git/info/exclude
      const wtLocal = await svc.createWorktree(ctx, { repoRoot: p1.rootPath, workerLabel: 'frontend' });
      expect(wtLocal.path).toContain('/.rakko-worktrees/');
      expect(wtLocal.branch).toMatch(/^rakko\//);
      expect(fs.existsSync(wtLocal.path)).toBe(true);
      const excludeText = fs.readFileSync(path.join(p1.rootPath, '.git', 'info', 'exclude'), 'utf8');
      expect(excludeText).toContain('.rakko-worktrees/');
      // Main repo git status must remain completely clean (no .gitignore pollution, no untracked .rakko-worktrees)
      const mainStatus = execFileSync('git', ['status', '--porcelain'], { cwd: p1.rootPath, encoding: 'utf8' }).trim();
      expect(mainStatus).toBe('');
      await svc.removeWorktree(ctx, { worktreeId: wtLocal.id, deleteBranch: true });

      // 6. Switching to app_data mode + custom defaultProjectsDir persists across service restart
      const ov1 = await svc.updateStorageSettings(ctx, {
        defaultProjectsDir: projectsRoot2,
        worktreeLocationMode: 'app_data',
        autoGitInitNewProjects: false,
      });
      expect(ov1.defaultProjectsDir).toBe(path.resolve(projectsRoot2).replaceAll('\\', '/'));
      expect(ov1.worktreeLocationMode).toBe('app_data');
      expect(ov1.autoGitInitNewProjects).toBe(false);
      await svc.close();

      const svc2 = createWorkspaceNodeService({
        repository: new WorkspaceNodeRepository(dbFile),
        worktreesRoot: wtRoot,
        dataDir,
        defaultProjectsDir: projectsRoot1,
      });
      try {
        const ovReloaded = await svc2.getStorageOverview(ctx);
        expect(ovReloaded.defaultProjectsDir).toBe(path.resolve(projectsRoot2).replaceAll('\\', '/'));
        expect(ovReloaded.worktreeLocationMode).toBe('app_data');
        expect(ovReloaded.autoGitInitNewProjects).toBe(false);

        const wtAppData = await svc2.createWorktree(ctx, { repoRoot: p1.rootPath, workerLabel: 'backend' });
        expect(wtAppData.path.startsWith(path.resolve(wtRoot).replaceAll('\\', '/') + '/')).toBe(true);
        await svc2.removeWorktree(ctx, { worktreeId: wtAppData.id, deleteBranch: true });

        // With autoGitInitNewProjects=false, new auto-created project stays non-Git unless autoGitInit=true
        const plainProj = await svc2.registerProject(ctx, { name: 'Notes Folder', createUnderDefaultRoot: true });
        expect(plainProj.rootPath.startsWith(ovReloaded.defaultProjectsDir + '/')).toBe(true);
        expect(plainProj.isGit).toBe(false);
      } finally {
        await svc2.close();
      }
    } finally {
      await svc.close().catch(() => {});
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('Stage C2.1 (C2-05): supports Cindy-parity cache clearing, 4 independent storage locations, teammate workspaces, and collision-free task exports', async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-c21-storage-'));
    const dataDir = path.join(sandbox, 'app-data');
    const projectsRoot = path.join(sandbox, 'RakkoProjects');
    const customDialogues = path.join(sandbox, 'CustomDialogues');
    const customTeammates = path.join(sandbox, 'CustomBots');
    const customExports = path.join(sandbox, 'Exports');
    const wtRoot = path.join(dataDir, 'worktrees');
    const dbFile = path.join(dataDir, 'solo.sqlite');
    fs.mkdirSync(path.join(dataDir, 'project-assets'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'project-assets', 'raw-keep.md'), '# keep me\n', 'utf8');
    fs.mkdirSync(path.join(dataDir, 'cache', 'images'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'cache', 'images', 'shot.png'), Buffer.alloc(4096, 1));
    fs.mkdirSync(path.join(dataDir, 'cache', 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'cache', 'attachments', 'spec.pdf'), Buffer.alloc(2048, 2));
    fs.mkdirSync(path.join(dataDir, 'cache', 'remote-images'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'cache', 'remote-images', 'avatar.webp'), Buffer.alloc(1024, 3));

    const ctx = makeCtx();
    const svc = createWorkspaceNodeService({
      repository: new WorkspaceNodeRepository(dbFile),
      worktreesRoot: wtRoot,
      dataDir,
      defaultProjectsDir: projectsRoot,
    });

    try {
      const ov0 = await svc.getStorageOverview(ctx);
      expect(ov0.usage.imageCacheBytes).toBe(4096);
      expect(ov0.usage.attachmentCacheBytes).toBe(2048);
      expect(ov0.usage.remoteImageCacheBytes).toBe(1024);
      expect(ov0.dbAlertThresholdBytes).toBe(10 * 1024 * 1024 * 1024);
      expect(ov0.taskExportDir).toBeNull();
      expect(ov0.autoArchiveAfterDays).toBe(0);
      expect(ov0.isTasksScratchDirDefault).toBe(true);
      expect(ov0.isTeammatesWorkspaceDirDefault).toBe(true);

      // Exporting before taskExportDir is set reports saved=false so UI prompts user
      expect(await svc.exportTaskMarkdown(ctx, { filename: 'note.md', content: '# hi' })).toEqual({ saved: false });

      // Clear ONLY image_cache -> leaves attachment_cache, remote_image_cache, and project-assets intact
      const cleared = await svc.clearStorageCache(ctx, { target: 'image_cache' });
      expect(cleared.freedBytes).toBe(4096);
      expect(cleared.removedEntries).toBe(1);
      expect(cleared.overview.usage.imageCacheBytes).toBe(0);
      expect(cleared.overview.usage.attachmentCacheBytes).toBe(2048);
      expect(cleared.overview.usage.remoteImageCacheBytes).toBe(1024);
      expect(fs.existsSync(path.join(dataDir, 'project-assets', 'raw-keep.md'))).toBe(true);

      // Customizing all 3 independent paths + autoArchiveAfterDays (while blocking appDataDir)
      await expect(svc.updateStorageSettings(ctx, { taskExportDir: dataDir })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      const ov1 = await svc.updateStorageSettings(ctx, {
        tasksScratchDir: customDialogues,
        teammatesWorkspaceDir: customTeammates,
        taskExportDir: customExports,
        autoArchiveAfterDays: 30,
      });
      expect(ov1.tasksScratchDir).toBe(path.resolve(customDialogues).replaceAll('\\', '/'));
      expect(ov1.teammatesWorkspaceDir).toBe(path.resolve(customTeammates).replaceAll('\\', '/'));
      expect(ov1.taskExportDir).toBe(path.resolve(customExports).replaceAll('\\', '/'));
      expect(ov1.isTasksScratchDirDefault).toBe(false);
      expect(ov1.isTeammatesWorkspaceDirDefault).toBe(false);
      expect(ov1.autoArchiveAfterDays).toBe(30);

      // Cindy parity: with no injected defaultProjectsDir, new projects default to the user's Desktop (when present)
      const bareSvc = createWorkspaceNodeService({
        repository: new WorkspaceNodeRepository(':memory:'),
        worktreesRoot: path.join(sandbox, 'bare-data', 'worktrees'),
        dataDir: path.join(sandbox, 'bare-data'),
      });
      try {
        const desktop = path.join(os.homedir(), 'Desktop');
        const expectedDefault = fs.existsSync(desktop) ? desktop : path.join(os.homedir(), 'RakkoProjects');
        const bareOv = await bareSvc.getStorageOverview(ctx);
        expect(bareOv.defaultProjectsDir).toBe(path.resolve(expectedDefault).replaceAll('\\', '/'));
        expect(bareOv.isDefaultProjectsDirDefault).toBe(true);
        expect(bareOv.tasksScratchDir.endsWith(`/owners/${ctx.workspaceId}/dialogues`)).toBe(true);
        expect(bareOv.teammatesWorkspaceDir.endsWith(`/owners/${ctx.workspaceId}/bots`)).toBe(true);
      } finally {
        await bareSvc.close();
      }

      // Allocate dialogue & teammate workspaces inside their custom roots
      const dlg = await svc.allocateTaskWorkspace(ctx, { titleHint: 'Weekly Plan' });
      expect(dlg.workingDir.startsWith(ov1.tasksScratchDir + '/')).toBe(true);
      const tmWs = await svc.allocateTeammateWorkspace(ctx, { teammateSlug: 'code-reviewer' });
      expect(tmWs.workingDir).toBe(`${ov1.teammatesWorkspaceDir}/code-reviewer`);
      expect(fs.existsSync(tmWs.workingDir)).toBe(true);

      // Non-overwriting Markdown export into taskExportDir
      const exp1 = await svc.exportTaskMarkdown(ctx, { filename: 'weekly.md', content: '# V1\r\n' });
      const exp2 = await svc.exportTaskMarkdown(ctx, { filename: 'weekly.md', content: '# V2\n' });
      expect(exp1.saved).toBe(true);
      expect(exp2.saved).toBe(true);
      expect(exp1.filePath).toMatch(/\/weekly\.md$/);
      expect(exp2.filePath).toMatch(/\/weekly-2\.md$/);
      expect(fs.readFileSync(exp1.filePath!, 'utf8')).toBe('# V1\n');
      expect(fs.readFileSync(exp2.filePath!, 'utf8')).toBe('# V2\n');

      // Reset overrides cleanly back to defaults
      const ovReset = await svc.updateStorageSettings(ctx, {
        tasksScratchDir: null,
        teammatesWorkspaceDir: null,
        taskExportDir: null,
      });
      expect(ovReset.isTasksScratchDirDefault).toBe(true);
      expect(ovReset.isTeammatesWorkspaceDirDefault).toBe(true);
      expect(ovReset.taskExportDir).toBeNull();
    } finally {
      await svc.close().catch(() => {});
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('inspects Git branches, linked worktree dirty counts, remote fetch, and global/project worktree policy overrides', async () => {
    const ctx = makeCtx();
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-git-inspect-'));
    const bareRemote = path.join(sandbox, 'origin.git');
    const localRepo = path.join(sandbox, 'app-repo');
    const wtRoot = path.join(sandbox, 'wt');
    const svc = createWorkspaceNodeService({
      repository: new WorkspaceNodeRepository(':memory:'),
      worktreesRoot: wtRoot,
      dataDir: path.join(sandbox, 'data'),
      defaultProjectsDir: path.join(sandbox, 'projects'),
    });

    try {
      fs.mkdirSync(bareRemote, { recursive: true });
      execFileSync('git', ['init', '--bare'], { cwd: bareRemote, stdio: 'ignore' });
      fs.mkdirSync(localRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@rakko.dev'], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localRepo, stdio: 'ignore' });
      fs.writeFileSync(path.join(localRepo, 'README.md'), '# hello\n', 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: localRepo, stdio: 'ignore' });
      execFileSync('git', ['branch', 'feat/demo'], { cwd: localRepo, stdio: 'ignore' });

      const proj = await svc.registerProject(ctx, { rootPath: localRepo, name: 'AppRepo' });
      const wt = await svc.createWorktree(ctx, { repoRoot: localRepo, branch: 'rakko/test-wt', baseRef: 'origin/main' });
      fs.writeFileSync(path.join(wt.path, 'dirty-1.txt'), 'a\n', 'utf8');
      fs.writeFileSync(path.join(wt.path, 'dirty-2.txt'), 'b\n', 'utf8');

      const insp = await svc.inspectGitWorkspace(ctx, { projectId: proj.id });
      expect(insp.isGit).toBe(true);
      expect(insp.hasRemote).toBe(true);
      expect(insp.defaultRemoteRef).toBe('origin/main');
      expect(insp.syncStatus).toBe('up_to_date');
      expect(insp.remoteBranches.some((b) => b.name === 'origin/main' && b.isRecommended)).toBe(true);
      expect(insp.localBranches.some((b) => b.name === 'feat/demo')).toBe(true);
      const foundWt = insp.existingWorktrees.find((w) => w.branch === 'rakko/test-wt');
      expect(foundWt).toBeDefined();
      expect(foundWt?.dirtyCount).toBe(2);
      expect(foundWt?.worktreeId).toBe(wt.id);

      const fetched = await svc.fetchGitRemote(ctx, { projectId: proj.id });
      expect(fetched.ok).toBe(true);
      expect(fetched.inspection.syncStatus).toBe('up_to_date');

      // Worktree policy: default on_demand -> global eager -> project direct -> reset null follows global eager
      const p0 = await svc.getWorktreePolicy(ctx, { projectId: proj.id });
      expect(p0.globalDefault).toBe('on_demand');
      expect(p0.projectOverride).toBeNull();
      expect(p0.effectivePolicy).toBe('on_demand');

      const p1 = await svc.setWorktreePolicy(ctx, { globalDefault: 'eager', projectId: proj.id });
      expect(p1.globalDefault).toBe('eager');
      expect(p1.effectivePolicy).toBe('eager');

      const p2 = await svc.setWorktreePolicy(ctx, {
        projectId: proj.id,
        projectOverride: 'direct',
        defaultBaseRef: 'origin/main',
      });
      expect(p2.projectOverride).toBe('direct');
      expect(p2.effectivePolicy).toBe('direct');
      expect(p2.defaultBaseRef).toBe('origin/main');

      const p3 = await svc.setWorktreePolicy(ctx, { projectId: proj.id, projectOverride: null });
      expect(p3.projectOverride).toBeNull();
      expect(p3.effectivePolicy).toBe('eager');

      // Git ref option injection & malformed refs must be rejected cleanly
      await expect(
        svc.setWorktreePolicy(ctx, { projectId: proj.id, defaultBaseRef: '--upload-pack=evil' }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      await expect(
        svc.createWorktree(ctx, { repoRoot: localRepo, baseRef: '--all' }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    } finally {
      await svc.close().catch(() => {});
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('New Project Modal parity: supports parentDir shallow git clone, SSH URL validation, unique -2 suffixes, and initial isMuted', async () => {
    // URL normalization allows HTTPS/SSH/SCP and blocks credentials or leading-dash option injection
    expect(normalizeGitRepoUrl('git@github.com:owner/repo.git')).toBe('git@github.com:owner/repo.git');
    expect(normalizeGitRepoUrl('ssh://git@gitlab.com/team/repo.git')).toBe('ssh://git@gitlab.com/team/repo.git');
    expect(() => normalizeGitRepoUrl('ssh://git:pass@gitlab.com/team/repo.git')).toThrow();
    expect(() => normalizeGitRepoUrl('--upload-pack=evil')).toThrow();

    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-np-parity-'));
    const dataDir = path.join(sandbox, 'appdata');
    const projectsParent = path.join(sandbox, 'projects');
    const originRepo = initTempGitRepo();
    // Add a second commit so --depth 1 shallow clone can be verified cleanly via file:// URL
    fs.writeFileSync(path.join(originRepo, 'CHANGELOG.md'), 'v2\n', 'utf8');
    execFileSync('git', ['add', 'CHANGELOG.md'], { cwd: originRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'second commit'], { cwd: originRepo, stdio: 'ignore' });

    const repo = new WorkspaceNodeRepository(':memory:');
    const svc = createWorkspaceNodeService({
      repository: repo,
      worktreesRoot: path.join(dataDir, 'worktrees'),
      dataDir,
      defaultProjectsDir: projectsParent,
    });
    const ctx = makeCtx();

    try {
      // 1. Local auto-created project persists isMuted=true on initial registerProject
      const mutedLocal = await svc.registerProject(ctx, {
        sourceKind: 'local_dir',
        name: 'Silent Project',
        createUnderDefaultRoot: true,
        isMuted: true,
      });
      expect(mutedLocal.isMuted).toBe(true);
      expect(mutedLocal.rootPath.startsWith(projectsParent.replaceAll('\\', '/') + '/')).toBe(true);

      // 2. Git repo import into explicit parentDir with shallow=true (--depth 1) & collision suffix (-2)
      const fileRepoUrl = `file:///${originRepo.replaceAll('\\', '/').replace(/^\/+/, '')}`;
      const cloned1 = await svc.registerProject(ctx, {
        sourceKind: 'git_repo',
        name: 'Imported App',
        repoUrl: fileRepoUrl,
        parentDir: projectsParent,
        cloneNow: true,
        shallow: true,
        isMuted: true,
      });
      expect(cloned1.isMuted).toBe(true);
      expect(cloned1.isGit).toBe(true);
      expect(cloned1.rootPath).toBe(path.join(projectsParent, 'imported-app').replaceAll('\\', '/'));
      const commitCount = Number(
        execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: cloned1.rootPath, encoding: 'utf8' }).trim(),
      );
      expect(commitCount).toBe(1);

      const cloned2 = await svc.registerProject(ctx, {
        sourceKind: 'git_repo',
        name: 'Imported App',
        repoUrl: fileRepoUrl,
        parentDir: projectsParent,
        cloneNow: true,
        shallow: false,
      });
      expect(cloned2.rootPath).toBe(path.join(projectsParent, 'imported-app-2').replaceAll('\\', '/'));
      const fullCommitCount = Number(
        execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: cloned2.rootPath, encoding: 'utf8' }).trim(),
      );
      expect(fullCommitCount).toBe(2);
    } finally {
      await svc.close().catch(() => {});
      fs.rmSync(originRepo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
});
