import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  RakkoError,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
} from '@rakko/contracts';
import { validateGitAskpassUrl } from './git-worktree.js';

export interface DockerProbeResult {
  available: boolean;
  detail: string;
  checkedAtMs: number;
}

let dockerProbeCache: DockerProbeResult | null = null;

/** Cached (60s) host Docker daemon probe without shell invocation. */
export function probeDockerAvailability(forceRefresh = false): DockerProbeResult {
  if (!forceRefresh && dockerProbeCache && Date.now() - dockerProbeCache.checkedAtMs < 60_000) {
    return dockerProbeCache;
  }
  try {
    const out = execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      encoding: 'utf8',
      timeout: 2_500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    dockerProbeCache = {
      available: Boolean(out),
      detail: out ? `Docker Engine ${out}` : 'Docker daemon ready',
      checkedAtMs: Date.now(),
    };
  } catch {
    dockerProbeCache = {
      available: false,
      detail: '未检测到运行中的本机 Docker（可改用本地 Worktree 或启动 Docker Desktop）',
      checkedAtMs: Date.now(),
    };
  }
  return dockerProbeCache;
}

export function listWorkspaceDriverCapabilities(forceRefresh = false): WorkspaceDriverCapability[] {
  const docker = probeDockerAvailability(forceRefresh);
  return [
    {
      kind: 'local_worktree',
      available: true,
      label: '本地 Worktree',
      detail: '本机零运维默认，支持独立 Git 分支隔离',
    },
    {
      kind: 'docker_sandbox',
      available: docker.available,
      label: 'Docker 沙箱',
      detail: docker.detail,
    },
    {
      kind: 'cloud_runner',
      available: false,
      label: '云端 Runner 池',
      detail: 'Stage D · 接入企业云端控制面后启用',
    },
    {
      kind: 'ssh',
      available: false,
      label: 'SSH 远端机',
      detail: 'Stage D · 可选远端开发节点',
    },
  ];
}

export function isIsolatedSandboxDriver(driver?: WorkspaceDriverKind, hasWorktree?: boolean): boolean {
  return Boolean(hasWorktree) || driver === 'docker_sandbox' || driver === 'cloud_runner';
}

/** Validates a remote Git repository URL (HTTPS/HTTP/SSH/SCP, blocking embedded HTTP credentials & flag injection). */
export function normalizeGitRepoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new RakkoError('INVALID_PARAMS', 'Git repository URL is required');
  if (trimmed.startsWith('-')) {
    throw new RakkoError('INVALID_PARAMS', `Invalid Git repository URL: "${trimmed}"`);
  }
  if (/^file:\/\//i.test(trimmed) || path.isAbsolute(trimmed)) {
    return trimmed;
  }
  // SCP-style SSH URL: e.g. git@github.com:owner/repo.git
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/@-]+$/.test(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RakkoError('INVALID_PARAMS', `Invalid Git repository URL: "${trimmed}"`);
  }
  if (parsed.protocol === 'ssh:') {
    if (parsed.password) {
      throw new RakkoError(
        'INVALID_PARAMS',
        'Do not embed passwords inside SSH repoUrl; use SSH keys instead',
      );
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RakkoError('INVALID_PARAMS', `Unsupported Git repository protocol "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new RakkoError(
      'INVALID_PARAMS',
      'Do not embed credentials inside repoUrl; bind a Git Provider or use GIT_ASKPASS instead',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Derives a deterministic local cache directory for a cloud Git repository. */
export function resolveGitRepoCachePath(worktreesRoot: string, repoUrl: string): string {
  const hash = crypto.createHash('sha256').update(repoUrl).digest('hex').slice(0, 12);
  const slug =
    repoUrl
      .replace(/\.git$/i, '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-zA-Z0-9._-]/g, '-')
      .slice(0, 32) || 'repo';
  return path.join(worktreesRoot, 'repos', `${slug}-${hash}`).replaceAll('\\', '/');
}

/** Clones (if absent) or fetches a remote/local Git repo into the managed cache directory. */
export function ensureGitRepoCloned(opts: {
  repoUrl: string;
  cacheDir: string;
  branch?: string;
  shallow?: boolean;
  allowedHttpsHosts?: readonly string[];
}): { cacheDir: string; defaultBranch: string } {
  const normalizedUrl = normalizeGitRepoUrl(opts.repoUrl);
  if (opts.allowedHttpsHosts && /^https:/i.test(normalizedUrl)) {
    if (!validateGitAskpassUrl(normalizedUrl, opts.allowedHttpsHosts)) {
      throw new RakkoError('FORBIDDEN', `Git host is not in allowed HTTPS host list: ${normalizedUrl}`);
    }
  }
  const absCache = path.resolve(opts.cacheDir);
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

  if (!fs.existsSync(path.join(absCache, '.git'))) {
    fs.mkdirSync(path.dirname(absCache), { recursive: true });
    const cloneArgs = ['clone', '--quiet'];
    if (opts.shallow) cloneArgs.push('--depth', '1');
    if (opts.branch) cloneArgs.push('--branch', opts.branch);
    cloneArgs.push('--', normalizedUrl, absCache);
    try {
      execFileSync('git', cloneArgs, {
        encoding: 'utf8',
        windowsHide: true,
        env: gitEnv,
        timeout: 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
          ? err.stderr.trim()
          : '';
      throw new RakkoError(
        'INTERNAL_ERROR',
        stderr ? `Git clone 失败：${stderr}` : `Git clone 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    try {
      execFileSync('git', ['fetch', '--quiet', '--prune', 'origin'], {
        cwd: absCache,
        encoding: 'utf8',
        windowsHide: true,
        env: gitEnv,
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Offline cache remains usable when remote fetch transiently fails
    }
  }

  let defaultBranch = opts.branch ?? 'main';
  try {
    const head = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: absCache,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (head) defaultBranch = head;
  } catch {
    // Detached HEAD fallback
  }

  return { cacheDir: absCache.replaceAll('\\', '/'), defaultBranch };
}

export const DEFAULT_DOCKER_SANDBOX_IMAGE = 'node:22-bookworm';
export const CONTAINER_WORKSPACE_DIR = '/workspace';
export const CONTAINER_AGENT_DIR = '/rakko-agent';
export const CONTAINER_PI_ROOT = '/opt/rakko-pi';

/** Creates a self-contained Git clone (no host-absolute .gitdir pointer) for cross-OS Docker sandboxes. */
export function createSelfContainedSandboxClone(opts: {
  repoRoot: string;
  sandboxPath: string;
  branch: string;
  baseRef?: string;
}): { branch: string; baseCommitSha: string; worktreePath: string } {
  const mainRoot = path.resolve(opts.repoRoot);
  const targetPath = path.resolve(opts.sandboxPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const baseRef = opts.baseRef ?? 'HEAD';
  const baseCommitSha = execFileSync('git', ['rev-parse', baseRef], {
    cwd: mainRoot,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  if (!fs.existsSync(path.join(targetPath, '.git'))) {
    execFileSync(
      'git',
      ['clone', '--quiet', '--no-hardlinks', '-c', 'core.autocrlf=false', mainRoot, targetPath],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    execFileSync('git', ['checkout', '--quiet', '-b', opts.branch, baseCommitSha], {
      cwd: targetPath,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Remove host filesystem origin so container has zero reference back to host repo path
    try {
      execFileSync('git', ['remote', 'remove', 'origin'], {
        cwd: targetPath,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Ignore if origin absent
    }
  }

  return {
    branch: opts.branch,
    baseCommitSha,
    worktreePath: targetPath.replaceAll('\\', '/'),
  };
}

/** Pulls commits from a self-contained Docker sandbox clone back into a branch on the host main repo. */
export function fetchSandboxBranchToRepo(opts: {
  repoRoot: string;
  sandboxPath: string;
  branch: string;
}): void {
  execFileSync(
    'git',
    ['fetch', '--quiet', '--force', path.resolve(opts.sandboxPath), `refs/heads/${opts.branch}:refs/heads/${opts.branch}`],
    {
      cwd: path.resolve(opts.repoRoot),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

/** Launches a hardened detached Docker sandbox container with resource caps and tenant labels. */
export function startDockerSandboxContainer(opts: {
  hostWorktreePath: string;
  hostAgentDirPath?: string;
  hostPiRuntimeRoot?: string;
  label: string;
  image?: string;
  orgId?: string;
  workspaceId?: string;
  cpus?: string;
  memory?: string;
  pidsLimit?: number;
}): { containerId: string; image: string } {
  const docker = probeDockerAvailability();
  if (!docker.available) {
    throw new RakkoError('NODE_OFFLINE', docker.detail);
  }
  const image = opts.image ?? process.env.RAKKO_SANDBOX_IMAGE ?? DEFAULT_DOCKER_SANDBOX_IMAGE;
  const safeName = `rakko-sbx-${opts.label.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
  const args = [
    'run',
    '-d',
    '--rm',
    '--name',
    safeName,
    '--cpus',
    opts.cpus ?? process.env.RAKKO_SANDBOX_CPUS ?? '2',
    '--memory',
    opts.memory ?? process.env.RAKKO_SANDBOX_MEMORY ?? '2g',
    '--pids-limit',
    String(opts.pidsLimit ?? 256),
    '--security-opt',
    'no-new-privileges:true',
    '--label',
    'rakko.managed=true',
    ...(opts.orgId ? ['--label', `rakko.org=${opts.orgId}`] : []),
    ...(opts.workspaceId ? ['--label', `rakko.workspace=${opts.workspaceId}`] : []),
    // Linux native Docker needs host-gateway; Windows/macOS Docker Desktop natively routes host.docker.internal -> host 127.0.0.1
    ...(process.platform === 'linux' ? ['--add-host=host.docker.internal:host-gateway'] : []),
    '-w',
    CONTAINER_WORKSPACE_DIR,
    '-v',
    `${path.resolve(opts.hostWorktreePath)}:${CONTAINER_WORKSPACE_DIR}`,
  ];
  if (opts.hostAgentDirPath) {
    fs.mkdirSync(path.resolve(opts.hostAgentDirPath), { recursive: true });
    args.push('-v', `${path.resolve(opts.hostAgentDirPath)}:${CONTAINER_AGENT_DIR}`);
  }
  if (opts.hostPiRuntimeRoot && fs.existsSync(opts.hostPiRuntimeRoot)) {
    args.push('-v', `${path.resolve(opts.hostPiRuntimeRoot)}:${CONTAINER_PI_ROOT}:ro`);
  }
  args.push(image, 'sleep', 'infinity');

  const containerId = execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 45_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  // Configure git safe.directory inside container so mounted workspace passes git ownership checks
  try {
    execFileSync(
      'docker',
      ['exec', containerId, 'git', 'config', '--global', '--add', 'safe.directory', CONTAINER_WORKSPACE_DIR],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch {
    // Non-fatal if custom image omits git
  }

  return { containerId, image };
}

export function stopDockerSandboxContainer(containerId: string | undefined): void {
  if (!containerId) return;
  try {
    execFileSync('docker', ['rm', '-f', containerId], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Container may already be stopped/removed
  }
}
