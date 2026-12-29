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

/** Validates a remote Git repository URL (blocks raw credentials embedded in URL). */
export function normalizeGitRepoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new RakkoError('INVALID_PARAMS', 'Git repository URL is required');
  if (/^file:\/\//i.test(trimmed) || path.isAbsolute(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RakkoError('INVALID_PARAMS', `Invalid Git repository URL: "${trimmed}"`);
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
    if (opts.branch) cloneArgs.push('--branch', opts.branch);
    cloneArgs.push(normalizedUrl, absCache);
    execFileSync('git', cloneArgs, {
      encoding: 'utf8',
      windowsHide: true,
      env: gitEnv,
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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

/** Launches a lightweight detached Docker sandbox container mounting the isolated worktree (Stage A1). */
export function startDockerSandboxContainer(opts: {
  hostWorktreePath: string;
  label: string;
  image?: string;
}): { containerId: string; image: string } {
  const docker = probeDockerAvailability();
  if (!docker.available) {
    throw new RakkoError('NODE_OFFLINE', docker.detail);
  }
  const image = opts.image ?? process.env.RAKKO_SANDBOX_IMAGE ?? 'node:22-bookworm-slim';
  const safeName = `rakko-sbx-${opts.label.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
  const containerId = execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      safeName,
      '--label',
      'rakko.managed=true',
      '-w',
      '/workspace',
      '-v',
      `${path.resolve(opts.hostWorktreePath)}:/workspace`,
      image,
      'sleep',
      'infinity',
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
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
