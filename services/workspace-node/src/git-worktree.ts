import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RakkoError } from '@rakko/contracts';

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

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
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

  const baseRef = opts.baseRef ?? 'HEAD';
  const baseCommitSha = runGit(repoRoot, ['rev-parse', baseRef]).trim();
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
