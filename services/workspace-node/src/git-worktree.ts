import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RakkoError,
  type GitBranchEntry,
  type GitExistingWorktreeEntry,
  type GitWorkspaceInspection,
  type GitWorkspaceSyncStatus,
} from '@rakko/contracts';

export const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;

export interface DiffFileEntry {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  bytes: number;
  binary: boolean;
  statOnly: boolean;
  patch?: string;
}

export interface WorktreeDiffResult {
  worktreePath: string;
  files: DiffFileEntry[];
  totalFiles: number;
  truncatedFiles: number;
}

export interface MergeWorktreeResult {
  merged: boolean;
  targetBranch: string;
  strategy: 'merge' | 'squash' | 'cherry_pick';
  conflictFiles: string[];
}

function runGit(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
}

function normalizePosixPath(p: string): string {
  return path.resolve(p).replaceAll('\\', '/');
}

/** Resolves any subdirectory or linked worktree back to its main repository root (WN-04). */
export function resolveMainRepoRoot(dir: string): string {
  const commonDirRaw = runGit(dir, ['rev-parse', '--git-common-dir']).trim();
  const absCommon = path.resolve(dir, commonDirRaw);
  const root = path.basename(absCommon) === '.git' ? path.dirname(absCommon) : absCommon;
  return normalizePosixPath(root);
}

/**
 * Ensures a path pattern (e.g. ".rakko-worktrees/") is listed in the repo's private
 * .git/info/exclude file so project-local worktrees never dirty git status or tracked .gitignore.
 */
export function ensureGitInfoExclude(repoRoot: string, pattern: string): void {
  try {
    const commonDirRaw = runGit(repoRoot, ['rev-parse', '--git-common-dir']).trim();
    const absCommon = path.resolve(repoRoot, commonDirRaw);
    const infoDir = path.join(absCommon, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, 'exclude');
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(pattern.trim())) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(excludeFile, `${existing}${prefix}${pattern.trim()}\n`, 'utf8');
  } catch {
    // Non-fatal if .git/info is read-only
  }
}

/**
 * Initializes a brand-new local project directory as a Git repository with an initial commit
 * so Git Worktree isolation, Diff review, and Checkpoint rewind work from Turn 1.
 */
export function initLocalGitRepo(dir: string, projectName?: string): { defaultBranch: string } {
  const absDir = path.resolve(dir);
  fs.mkdirSync(absDir, { recursive: true });
  try {
    runGit(absDir, ['init', '-b', 'main']);
  } catch {
    runGit(absDir, ['init']);
    try {
      runGit(absDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    } catch {
      // Ignore on older git
    }
  }
  const readmePath = path.join(absDir, 'README.md');
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, `# ${projectName?.trim() || path.basename(absDir)}\n`, 'utf8');
  }
  ensureGitInfoExclude(absDir, '.rakko-worktrees/');
  try {
    runGit(absDir, ['add', '-A']);
    runGit(absDir, [
      '-c',
      'user.name=Rakko Mates',
      '-c',
      'user.email=local@rakko.dev',
      'commit',
      '-m',
      'chore: initialize project workspace',
    ]);
  } catch {
    // Repo already has commits or nothing to commit
  }
  let defaultBranch = 'main';
  try {
    const b = runGit(absDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    if (b && b !== 'HEAD') defaultBranch = b;
  } catch {
    // Fallback main
  }
  return { defaultBranch };
}

const WT_ADJECTIVES = ['amber', 'brisk', 'cedar', 'clear', 'crisp', 'lively', 'moss', 'nimble', 'quiet', 'warm'] as const;
const WT_NOUNS = ['badger', 'falcon', 'harbor', 'lynx', 'meadow', 'otter', 'pine', 'river', 'sparrow', 'swift'] as const;

export function generateReadableWorktreeSlug(label?: string): string {
  const cleaned = (label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const randHex = crypto.randomBytes(2).toString('hex');
  if (cleaned && cleaned !== 'dev' && cleaned !== 'solo' && cleaned !== 'worker') {
    return `${cleaned}-${randHex}`;
  }
  const adj = WT_ADJECTIVES[crypto.randomInt(WT_ADJECTIVES.length)]!;
  const noun = WT_NOUNS[crypto.randomInt(WT_NOUNS.length)]!;
  return `${adj}-${noun}-${randHex}`;
}

/** Strict GIT_ASKPASS anti-phishing URL guard (HTTPS only, exact host allowlist). */
export function validateGitAskpassUrl(rawUrl: string, allowedHosts: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return allowedHosts.some((h) => h.toLowerCase() === host);
  } catch {
    return false;
  }
}

/** Strict Git ref guard preventing option injection (leading '-') and invalid ref syntax. */
export function assertSafeGitRef(rawRef: string): string {
  const ref = rawRef.trim();
  if (
    !ref ||
    ref.length > 200 ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    !/^[A-Za-z0-9._/@+-]+$/.test(ref)
  ) {
    throw new RakkoError('INVALID_PARAMS', `Invalid Git ref "${rawRef}"`);
  }
  return ref;
}

export function createGitWorktree(opts: {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseRef?: string;
}): { branch: string; baseCommitSha: string; worktreePath: string } {
  const repoRoot = resolveMainRepoRoot(opts.repoRoot);
  if (process.platform === 'win32') {
    try {
      runGit(repoRoot, ['config', 'core.longpaths', 'true']);
    } catch {
      // Non-fatal if repo config is read-only
    }
  }
  try {
    runGit(repoRoot, ['worktree', 'prune']);
  } catch {
    // Ignore prune noise on fresh repo
  }

  const baseRef = opts.baseRef !== undefined ? assertSafeGitRef(opts.baseRef) : 'HEAD';
  const baseCommitSha = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).trim();
  const targetPath = path.resolve(opts.worktreePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (!fs.existsSync(targetPath)) {
    runGit(repoRoot, ['worktree', 'add', '-b', opts.branch, targetPath, baseCommitSha]);
  }

  return {
    branch: opts.branch,
    baseCommitSha,
    worktreePath: normalizePosixPath(targetPath),
  };
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Computes tracked + untracked diff while guarding against large (>512KB) & binary files (WN-05). */
export function getGitWorktreeDiff(
  worktreePath: string,
  maxFileBytes = DEFAULT_MAX_DIFF_BYTES,
): WorktreeDiffResult {
  const absRoot = path.resolve(worktreePath);
  const statusOut = runGit(absRoot, ['status', '--porcelain=v1', '-uall']);
  const files: DiffFileEntry[] = [];
  let truncatedFiles = 0;

  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const code = rawLine.slice(0, 2);
    const relPath = rawLine.slice(3).trim().replace(/^"(.*)"$/, '$1');
    const fullPath = path.join(absRoot, relPath);

    let status: DiffFileEntry['status'] = 'modified';
    if (code === '??') status = 'untracked';
    else if (code.includes('A')) status = 'added';
    else if (code.includes('D')) status = 'deleted';
    else if (code.includes('R')) status = 'renamed';

    let bytes = 0;
    let binary = false;
    if (status !== 'deleted' && fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        bytes = stat.size;
        if (bytes <= maxFileBytes) {
          binary = isBinaryBuffer(fs.readFileSync(fullPath));
        } else {
          // Check only first 8KB for binary signature without loading a 10MB file into RAM!
          const fd = fs.openSync(fullPath, 'r');
          try {
            const head = Buffer.alloc(8192);
            const read = fs.readSync(fd, head, 0, head.length, 0);
            binary = isBinaryBuffer(head.subarray(0, read));
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    }

    const statOnly = binary || bytes > maxFileBytes;
    if (statOnly) {
      truncatedFiles += 1;
      files.push({ path: relPath, status, bytes, binary, statOnly: true });
      continue;
    }

    let patch = '';
    if (status === 'untracked' && fs.existsSync(fullPath)) {
      const text = fs.readFileSync(fullPath, 'utf8');
      patch = text
        .split(/\r?\n/)
        .map((l) => `+${l}`)
        .join('\n');
    } else {
      try {
        patch = runGit(absRoot, ['diff', 'HEAD', '--', relPath]);
      } catch {
        patch = runGit(absRoot, ['diff', '--', relPath]);
      }
    }

    files.push({ path: relPath, status, bytes, binary: false, statOnly: false, patch });
  }

  return {
    worktreePath: normalizePosixPath(absRoot),
    files,
    totalFiles: files.length,
    truncatedFiles,
  };
}

/** Merges a worktree branch into targetBranch; rolls back cleanly on conflict (WN-03). */
export function mergeGitWorktree(opts: {
  repoRoot: string;
  sourceBranch: string;
  targetBranch: string;
  strategy?: 'merge' | 'squash' | 'cherry_pick';
}): MergeWorktreeResult {
  const strategy = opts.strategy ?? 'merge';
  const repoRoot = resolveMainRepoRoot(opts.repoRoot);
  const originalBranch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

  if (originalBranch !== opts.targetBranch) {
    runGit(repoRoot, ['checkout', opts.targetBranch]);
  }

  try {
    if (strategy === 'squash') {
      runGit(repoRoot, ['merge', '--squash', opts.sourceBranch]);
      runGit(repoRoot, ['commit', '-m', `Merge branch '${opts.sourceBranch}' (squash)`]);
    } else if (strategy === 'cherry_pick') {
      const tip = runGit(repoRoot, ['rev-parse', opts.sourceBranch]).trim();
      runGit(repoRoot, ['cherry-pick', tip]);
    } else {
      runGit(repoRoot, ['merge', '--no-ff', opts.sourceBranch, '-m', `Merge branch '${opts.sourceBranch}'`]);
    }
    return { merged: true, targetBranch: opts.targetBranch, strategy, conflictFiles: [] };
  } catch {
    let conflictFiles: string[] = [];
    try {
      conflictFiles = runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'])
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      conflictFiles = [];
    }
    try {
      if (strategy === 'cherry_pick') runGit(repoRoot, ['cherry-pick', '--abort']);
      else if (strategy === 'squash') runGit(repoRoot, ['reset', '--hard', 'HEAD']);
      else runGit(repoRoot, ['merge', '--abort']);
    } catch {
      runGit(repoRoot, ['reset', '--hard', 'HEAD']);
    }
    return { merged: false, targetBranch: opts.targetBranch, strategy, conflictFiles };
  } finally {
    if (originalBranch && originalBranch !== opts.targetBranch) {
      try {
        runGit(repoRoot, ['checkout', originalBranch]);
      } catch {
        // Ignore restore failure if detached
      }
    }
  }
}

/** Idempotent worktree removal with Windows EBUSY/EPERM backoff retry (WN-03 / WN-04). */
export async function removeGitWorktree(opts: {
  repoRoot: string;
  worktreePath: string;
  branch?: string;
  deleteBranch?: boolean;
}): Promise<{ removed: boolean }> {
  const absTarget = path.resolve(opts.worktreePath);
  const repoRoot = resolveMainRepoRoot(opts.repoRoot);
  const delays = [200, 500, 1500];

  if (fs.existsSync(absTarget)) {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        runGit(repoRoot, ['worktree', 'remove', '--force', absTarget]);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < delays.length) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
        }
      }
    }
    if (lastErr && fs.existsSync(absTarget)) {
      try {
        fs.rmSync(absTarget, { recursive: true, force: true });
        runGit(repoRoot, ['worktree', 'prune']);
      } catch (cause) {
        throw new RakkoError('CONFLICT', `Failed to remove worktree "${absTarget}"`, { cause });
      }
    }
  } else {
    try {
      runGit(repoRoot, ['worktree', 'prune']);
    } catch {
      // Already pruned
    }
  }

  if (opts.deleteBranch && opts.branch) {
    try {
      runGit(repoRoot, ['branch', '-D', opts.branch]);
    } catch {
      // Already deleted
    }
  }
  return { removed: true };
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.runtime-cache', '.rakko-data', '.next', 'target', '__pycache__']);
const SENSITIVE_PREVIEW_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|master\.key(?:\.dpapi)?|local_access_token|solo\.sqlite|id_rsa|id_ed25519|\.ssh)(?:$|[\\/])/i;

function resolveStrictlyInside(rootDir: string, relPath: string): string {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, relPath);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RakkoError('FORBIDDEN', `Path "${relPath}" escapes project root`);
  }
  return absTarget;
}

export function probeGitRepo(dir: string): { isGit: boolean; defaultBranch?: string; repoRoot?: string } {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new RakkoError('NOT_FOUND', `Directory "${dir}" does not exist`);
  }
  try {
    const repoRoot = resolveMainRepoRoot(abs);
    const branch = runGit(abs, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    return { isGit: true, repoRoot, ...(branch ? { defaultBranch: branch } : {}) };
  } catch {
    return { isGit: false };
  }
}

function countGitDirtyEntries(dir: string): number {
  try {
    const out = runGit(dir, ['status', '--porcelain']);
    if (!out.trim()) return 0;
    return out.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/** Inspects a repository's linked worktrees, remote/local branches, dirty counts, and remote sync state. */
export function inspectGitWorkspace(
  dir: string,
  managedWorktrees?: ReadonlyArray<{ id: string; path: string }>,
): GitWorkspaceInspection {
  const checkedAtMs = Date.now();
  const empty: GitWorkspaceInspection = {
    isGit: false,
    hasRemote: false,
    syncStatus: 'no_remote',
    aheadCount: 0,
    behindCount: 0,
    existingWorktrees: [],
    remoteBranches: [],
    localBranches: [],
    checkedAtMs,
  };
  if (!dir?.trim() || !fs.existsSync(dir)) return empty;

  let probe: { isGit: boolean; defaultBranch?: string; repoRoot?: string };
  try {
    probe = probeGitRepo(dir);
  } catch {
    return empty;
  }
  if (!probe.isGit || !probe.repoRoot) return empty;
  const repoRoot = probe.repoRoot;
  const currentBranch = probe.defaultBranch && probe.defaultBranch !== 'HEAD' ? probe.defaultBranch : 'main';

  const managedByPath = new Map<string, string>();
  for (const wt of managedWorktrees ?? []) {
    managedByPath.set(normalizePosixPath(wt.path).toLowerCase(), wt.id);
  }

  // 1. Parse `git worktree list --porcelain` for linked worktrees + dirty count
  const existingWorktrees: GitExistingWorktreeEntry[] = [];
  try {
    const wtOut = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
    const blocks = wtOut.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
    for (const block of blocks) {
      let wtPath = '';
      let headSha = '';
      let branch = '';
      let detached = false;
      for (const rawLine of block.split('\n')) {
        const line = rawLine.trim();
        if (line.startsWith('worktree ')) wtPath = normalizePosixPath(line.slice(9).trim());
        else if (line.startsWith('HEAD ')) headSha = line.slice(5).trim().slice(0, 8);
        else if (line.startsWith('branch ')) branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
        else if (line === 'detached') detached = true;
      }
      if (!wtPath) continue;
      const isMain = wtPath.toLowerCase() === repoRoot.toLowerCase();
      if (isMain) continue;
      if (!fs.existsSync(wtPath)) continue;
      const relRaw = path.relative(repoRoot, wtPath).replaceAll('\\', '/');
      const relPath = relRaw && !relRaw.startsWith('..') ? relRaw : wtPath;
      const worktreeId = managedByPath.get(wtPath.toLowerCase());
      existingWorktrees.push({
        path: wtPath,
        relPath,
        branch: branch || (detached ? `detached@${headSha}` : 'HEAD'),
        ...(headSha ? { commitSha: headSha } : {}),
        dirtyCount: countGitDirtyEntries(wtPath),
        isMain: false,
        ...(worktreeId ? { worktreeId } : {}),
      });
    }
  } catch {
    // Non-fatal if git worktree list unavailable
  }

  // 2. Determine origin default remote ref & list remote branches
  let defaultRemoteRef: string | undefined;
  try {
    const sym = runGit(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
    if (sym && sym.startsWith('origin/')) defaultRemoteRef = sym;
  } catch {
    // origin/HEAD not set
  }

  const remoteBranches: GitBranchEntry[] = [];
  try {
    const remOut = runGit(repoRoot, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(objectname:short)',
      'refs/remotes/origin',
    ]);
    for (const line of remOut.split(/\r?\n/)) {
      const [name, sha] = line.split('\t');
      if (!name || name === 'origin' || name === 'origin/HEAD') continue;
      remoteBranches.push({
        name,
        isRemote: true,
        isCurrent: false,
        isRecommended: false,
        ...(sha ? { commitSha: sha } : {}),
      });
    }
  } catch {
    // No remote refs
  }

  if (!defaultRemoteRef && remoteBranches.length > 0) {
    defaultRemoteRef =
      remoteBranches.find((b) => b.name === `origin/${currentBranch}`)?.name ??
      remoteBranches.find((b) => b.name === 'origin/main')?.name ??
      remoteBranches.find((b) => b.name === 'origin/master')?.name ??
      remoteBranches[0]?.name;
  }
  if (defaultRemoteRef) {
    for (const rb of remoteBranches) {
      if (rb.name === defaultRemoteRef) rb.isRecommended = true;
    }
    remoteBranches.sort((a, b) => Number(b.isRecommended) - Number(a.isRecommended));
  }

  // 3. List local branches
  const localBranches: GitBranchEntry[] = [];
  try {
    const locOut = runGit(repoRoot, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(objectname:short)\t%(HEAD)',
      'refs/heads',
    ]);
    for (const line of locOut.split(/\r?\n/)) {
      const [name, sha, headFlag] = line.split('\t');
      if (!name) continue;
      localBranches.push({
        name,
        isRemote: false,
        isCurrent: headFlag?.trim() === '*' || name === currentBranch,
        isRecommended: false,
        ...(sha ? { commitSha: sha } : {}),
      });
    }
  } catch {
    // No local branches yet (unborn HEAD)
  }

  // 4. Remote sync status (compare HEAD vs defaultRemoteRef)
  const hasRemote = remoteBranches.length > 0;
  let aheadCount = 0;
  let behindCount = 0;
  let syncStatus: GitWorkspaceSyncStatus = hasRemote ? 'unknown' : 'no_remote';
  if (hasRemote && defaultRemoteRef) {
    try {
      const counts = runGit(repoRoot, ['rev-list', '--left-right', '--count', `HEAD...${defaultRemoteRef}`]).trim();
      const parts = counts.split(/\s+/).map((n) => Number.parseInt(n, 10));
      aheadCount = Number.isFinite(parts[0]) ? Math.max(0, parts[0]!) : 0;
      behindCount = Number.isFinite(parts[1]) ? Math.max(0, parts[1]!) : 0;
      if (aheadCount === 0 && behindCount === 0) syncStatus = 'up_to_date';
      else if (aheadCount === 0 && behindCount > 0) syncStatus = 'behind';
      else if (aheadCount > 0 && behindCount === 0) syncStatus = 'ahead';
      else syncStatus = 'diverged';
    } catch {
      syncStatus = 'unknown';
    }
  }

  return {
    isGit: true,
    repoRoot,
    currentBranch,
    ...(defaultRemoteRef ? { defaultRemoteRef } : {}),
    hasRemote,
    syncStatus,
    aheadCount,
    behindCount,
    existingWorktrees,
    remoteBranches: remoteBranches.slice(0, 40),
    localBranches: localBranches.slice(0, 60),
    checkedAtMs,
  };
}

/** Runs `git fetch --prune origin` cleanly and returns fresh inspection metadata. */
export function fetchGitRemote(
  dir: string,
  managedWorktrees?: ReadonlyArray<{ id: string; path: string }>,
): { ok: boolean; error?: string; inspection: GitWorkspaceInspection } {
  let probe: { isGit: boolean; defaultBranch?: string; repoRoot?: string } = { isGit: false };
  try {
    if (dir && fs.existsSync(dir)) probe = probeGitRepo(dir);
  } catch {
    probe = { isGit: false };
  }
  if (!probe.isGit || !probe.repoRoot) {
    return { ok: false, error: '当前目录不是有效的 Git 仓库', inspection: inspectGitWorkspace(dir, managedWorktrees) };
  }
  try {
    execFileSync('git', ['fetch', '--prune', 'origin'], {
      cwd: probe.repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, inspection: inspectGitWorkspace(probe.repoRoot, managedWorktrees) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message.slice(0, 220) : String(err),
      inspection: inspectGitWorkspace(probe.repoRoot, managedWorktrees),
    };
  }
}

export interface DirectoryEntry {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
}

export function listWorkspaceDirectory(
  rootDir: string,
  relSubdir = '',
  maxEntries = 200,
): { rootDir: string; currentDir: string; entries: DirectoryEntry[] } {
  const absRoot = path.resolve(rootDir);
  const absDir = resolveStrictlyInside(absRoot, relSubdir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new RakkoError('NOT_FOUND', `Directory "${relSubdir || '.'}" not found`);
  }
  const dirents = fs.readdirSync(absDir, { withFileTypes: true });
  const entries: DirectoryEntry[] = [];
  for (const d of dirents) {
    if (SKIP_DIRS.has(d.name)) continue;
    const full = path.join(absDir, d.name);
    const rel = path.relative(absRoot, full).replaceAll('\\', '/');
    if (d.isDirectory()) {
      entries.push({ name: d.name, relPath: rel, kind: 'dir' });
    } else if (d.isFile()) {
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(full).size;
      } catch {
        // Ignore stat error
      }
      entries.push({ name: d.name, relPath: rel, kind: 'file', sizeBytes });
    }
    if (entries.length >= maxEntries) break;
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  return { rootDir: normalizePosixPath(absRoot), currentDir: path.relative(absRoot, absDir).replaceAll('\\', '/'), entries };
}

export function searchWorkspaceFiles(rootDir: string, query: string, limit = 30): string[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) return [];
  const q = query.trim().toLowerCase();
  const out: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: absRoot, depth: 0 }];
  while (stack.length > 0 && out.length < limit) {
    const cur = stack.pop()!;
    if (cur.depth > 5) continue;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of items) {
      if (SKIP_DIRS.has(d.name)) continue;
      const full = path.join(cur.dir, d.name);
      if (d.isDirectory()) {
        stack.push({ dir: full, depth: cur.depth + 1 });
      } else if (d.isFile()) {
        const rel = path.relative(absRoot, full).replaceAll('\\', '/');
        if (!q || rel.toLowerCase().includes(q)) {
          out.push(rel);
          if (out.length >= limit) break;
        }
      }
    }
  }
  return out.sort();
}

export function readWorkspaceFilePreview(
  rootDir: string,
  relPath: string,
  maxBytes = 64 * 1024,
): { path: string; content: string; truncated: boolean; bytes: number } {
  const absFile = resolveStrictlyInside(rootDir, relPath);
  if (SENSITIVE_PREVIEW_RE.test(relPath) || SENSITIVE_PREVIEW_RE.test(absFile)) {
    throw new RakkoError('FORBIDDEN', `Previewing sensitive file "${relPath}" is blocked`);
  }
  if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
    throw new RakkoError('NOT_FOUND', `File "${relPath}" not found`);
  }
  const buf = fs.readFileSync(absFile);
  const truncated = buf.byteLength > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  return {
    path: relPath.replaceAll('\\', '/'),
    content: slice.toString('utf8'),
    truncated,
    bytes: buf.byteLength,
  };
}

/** Reverts a single modified tracked file or removes an untracked file strictly inside the repo root. */
export function revertGitFile(dir: string, relPath: string): { reverted: boolean; action: 'checkout' | 'deleted' } {
  const absDir = path.resolve(dir);
  const absFile = resolveStrictlyInside(absDir, relPath);
  const posixRel = path.relative(absDir, absFile).replaceAll('\\', '/');
  try {
    runGit(absDir, ['ls-files', '--error-unmatch', '--', posixRel]);
    runGit(absDir, ['checkout', '--', posixRel]);
    return { reverted: true, action: 'checkout' };
  } catch {
    if (fs.existsSync(absFile)) {
      fs.rmSync(absFile, { force: true });
      return { reverted: true, action: 'deleted' };
    }
    return { reverted: false, action: 'checkout' };
  }
}

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Non-invasive working-tree snapshot using a temporary GIT_INDEX_FILE (A3-03).
 * Never mutates HEAD or the user's real Git staging index; captures tracked + untracked (non-ignored) files.
 */
export function createGitWorkspaceSnapshot(dir: string): { isGit: boolean; gitRef?: string } {
  const absDir = path.resolve(dir);
  let probe: { isGit: boolean };
  try {
    probe = probeGitRepo(absDir);
  } catch {
    return { isGit: false };
  }
  if (!probe.isGit) return { isGit: false };

  const tmpIndex = path.join(os.tmpdir(), `rakko-chk-idx-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    runGit(absDir, ['add', '-A'], env);
    const treeSha = runGit(absDir, ['write-tree'], env).trim();
    if (!GIT_SHA_RE.test(treeSha)) return { isGit: true };
    return { isGit: true, gitRef: treeSha };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * Restores a working tree to a previously captured tree snapshot without altering HEAD or `.git/index` (A3-03).
 */
export function restoreGitWorkspaceSnapshot(dir: string, gitRef: string): { restored: boolean; removedFiles: number } {
  if (!GIT_SHA_RE.test(gitRef)) {
    throw new RakkoError('INVALID_PARAMS', `Invalid git snapshot ref "${gitRef}"`);
  }
  const absDir = path.resolve(dir);
  const objType = runGit(absDir, ['cat-file', '-t', gitRef]).trim();
  if (objType !== 'tree') {
    throw new RakkoError('NOT_FOUND', `Git snapshot tree "${gitRef}" not found`);
  }

  const snapshotRaw = runGit(absDir, ['ls-tree', '-r', '--name-only', '-z', gitRef]);
  const snapshotPaths = new Set(snapshotRaw.split('\0').filter(Boolean));

  const currentRaw = runGit(absDir, ['ls-files', '-c', '-o', '--exclude-standard', '-z']);
  const currentPaths = currentRaw.split('\0').filter(Boolean);

  let removedFiles = 0;
  for (const rel of currentPaths) {
    if (snapshotPaths.has(rel)) continue;
    const absTarget = resolveStrictlyInside(absDir, rel);
    if (fs.existsSync(absTarget)) {
      fs.rmSync(absTarget, { force: true });
      removedFiles += 1;
      // Prune empty parent folders strictly inside absDir
      let parent = path.dirname(absTarget);
      while (parent !== absDir && parent.startsWith(absDir)) {
        try {
          if (fs.readdirSync(parent).length === 0) {
            fs.rmdirSync(parent);
            parent = path.dirname(parent);
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }
  }

  const tmpIndex = path.join(os.tmpdir(), `rakko-rst-idx-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    runGit(absDir, ['read-tree', gitRef], env);
    runGit(absDir, ['checkout-index', '-a', '-f'], env);
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
  return { restored: true, removedFiles };
}
