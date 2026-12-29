import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  RakkoError,
  type AppTemplateKind,
  type GitProviderKind,
  type RakkoAppManifest,
} from '@rakko/contracts';

const IGNORED_WATCH_SEGMENTS = new Set(['.git', 'node_modules', '.rakko-data', '.runtime-cache']);

function runGit(cwd: string, args: string[], extraArgs: string[] = []): string {
  try {
    return execFileSync('git', [...extraArgs, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr?.toString('utf8') ?? e.message ?? 'git error';
    // Redact any Authorization header that might echo back on error
    const safeErr = stderr.replace(/Authorization:\s*[^\r\n]+/gi, 'Authorization: [REDACTED]').trim();
    throw new RakkoError('INTERNAL_ERROR', `Git operation failed: ${safeErr.slice(0, 320)}`);
  }
}

/**
 * Builds ephemeral in-memory HTTP Authorization args for git push/fetch.
 * Credentials are NEVER persisted into `.git/config` or remote URLs (SEC-02).
 */
export function buildGitAuthArgs(kind?: GitProviderKind, token?: string): string[] {
  if (!token || !kind) return [];
  const user = kind === 'github' ? 'x-access-token' : 'oauth2';
  const basic = Buffer.from(`${user}:${token}`, 'utf8').toString('base64');
  return ['-c', `http.extraHeader=Authorization: Basic ${basic}`];
}

function buildStarterTemplate(input: {
  slug: string;
  name: string;
  description?: string;
  templateKind: AppTemplateKind;
}): { manifest: RakkoAppManifest; files: Record<string, string> } {
  const isAi = input.templateKind === 'ai-app';
  const manifest: RakkoAppManifest = {
    manifestVersion: 1,
    slug: input.slug,
    name: input.name,
    version: '1.0.0',
    description: input.description || (isAi ? `${input.name} · AI 交互微应用` : `${input.name} · 页面微应用`),
    entry: 'index.html',
    surfaces: ['sidebar', 'chat-card', 'standalone-url'],
    capabilities: {
      kvStorage: { scope: 'per-user', maxMb: 2 },
      records: {
        collections: ['items'],
        scope: 'per-workspace',
        externalShareWriteMode: 'append-only',
        maxMb: 10,
      },
      ...(isAi ? { aiCompletion: { allowedTiers: ['fast', 'standard'] } } : {}),
      workflows: [],
      mcpTools: [],
      networkDomains: [],
    },
  };

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${input.name}</title>
  <link rel="stylesheet" href="./app.css" />
</head>
<body>
  <main class="wrap">
    <h1>${input.name}</h1>
    <p id="meta" class="sub">正在连接 Rakko 宿主桥...</p>
    <div class="card">
      <div class="row">
        <input id="prompt" class="input" placeholder="${isAi ? '输入问题并调用宿主安全 AI...' : '输入内容并写入隔离存储...'}" />
        <button id="run" class="btn">${isAi ? '发送给 AI' : '保存'}</button>
      </div>
      <pre id="out" class="out"></pre>
    </div>
  </main>
  <script src="./app.js"></script>
</body>
</html>
`;

  const css = `:root { --bg: #faf9f7; --surface: #ffffff; --border-default: #e6e3dd; --text-primary: #1a1918; --text-secondary: #5c5a56; --accent: #2563eb; --accent-fg: #ffffff; }
[data-theme="dark"] { --bg: #171716; --surface: #20201e; --border-default: #33332f; --text-primary: #f2f1ed; --text-secondary: #a8a6a0; --accent: #60a5fa; --accent-fg: #111110; }
body { margin: 0; padding: 16px; background: var(--bg); color: var(--text-primary); font-family: system-ui, sans-serif; font-size: 13px; }
.wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
h1 { margin: 0; font-size: 16px; }
.sub { margin: 0; font-size: 12px; color: var(--text-secondary); }
.card { padding: 12px; border-radius: 10px; border: 1px solid var(--border-default); background: var(--surface); }
.row { display: flex; gap: 8px; }
.input { flex: 1; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--border-default); background: var(--bg); color: var(--text-primary); }
.btn { padding: 7px 12px; border-radius: 8px; border: none; background: var(--accent); color: var(--accent-fg); cursor: pointer; }
.out { margin: 10px 0 0; white-space: pre-wrap; font-family: inherit; }
`;

  const js = `(async function () {
  var meta = document.getElementById('meta');
  var input = document.getElementById('prompt');
  var out = document.getElementById('out');
  if (!window.rakko) { meta.textContent = '未检测到宿主桥'; return; }
  var info = await window.rakko.context.getRuntimeInfo();
  meta.textContent = info.surface + ' · v' + (info.appVersion || '1.0.0') + ' · 主题: ' + info.theme;
  window.rakko.context.onThemeChange(function (t) { meta.textContent = info.surface + ' · v' + (info.appVersion || '1.0.0') + ' · 主题: ' + t; });
  document.getElementById('run').onclick = async function () {
    var text = input.value.trim();
    if (!text) return;
    ${
      isAi
        ? `out.textContent = '思考中...';
    try {
      var res = await window.rakko.ai.complete({ tier: 'fast', messages: [{ role: 'user', content: text }] });
      out.textContent = res.text || '';
    } catch (e) { out.textContent = '调用失败：' + (e.message || e); }`
        : `try {
      await window.rakko.records.create('items', { text: text, ts: Date.now() });
      var rows = await window.rakko.records.query('items', { limit: 10 });
      out.textContent = rows.map(function (r) { return '- ' + (r.data && r.data.text); }).join('\\n');
      input.value = '';
    } catch (e) { out.textContent = '保存失败：' + (e.message || e); }`
    }
  };
})();
`;

  return {
    manifest,
    files: {
      'index.html': html,
      'app.css': css,
      'app.js': js,
    },
  };
}

export function scaffoldSpaceAppRepo(input: {
  localDir: string;
  slug: string;
  name: string;
  description?: string;
  templateKind: AppTemplateKind;
  defaultBranch: string;
  draftBranch: string;
  remoteUrl?: string;
  authorName?: string;
  authorEmail?: string;
}): { commitSha: string; manifest: RakkoAppManifest } {
  fs.mkdirSync(input.localDir, { recursive: true });
  const { manifest, files } = buildStarterTemplate(input);

  fs.writeFileSync(path.join(input.localDir, 'rakko.app.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(input.localDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  fs.writeFileSync(
    path.join(input.localDir, 'README.md'),
    `# ${input.name}\n\nManaged by Rakko App Hosting Space (\`${input.slug}\`).\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(input.localDir, '.gitignore'), `node_modules/\n.DS_Store\n*.local\n`, 'utf8');

  if (!fs.existsSync(path.join(input.localDir, '.git'))) {
    runGit(input.localDir, ['init', '-b', input.defaultBranch]);
  }
  runGit(input.localDir, ['config', 'user.name', input.authorName ?? 'Rakko App Hosting']);
  runGit(input.localDir, ['config', 'user.email', input.authorEmail ?? 'rakko-hosting@local']);
  runGit(input.localDir, ['add', '-A']);
  runGit(input.localDir, ['commit', '-m', `chore(app): initialize ${input.slug} v${manifest.version}`]);

  if (input.remoteUrl) {
    try {
      runGit(input.localDir, ['remote', 'set-url', 'origin', input.remoteUrl]);
    } catch {
      runGit(input.localDir, ['remote', 'add', 'origin', input.remoteUrl]);
    }
  }

  // Create and stay on draftBranch so debounced real-time edits push cleanly to draft
  runGit(input.localDir, ['checkout', '-B', input.draftBranch]);
  const commitSha = runGit(input.localDir, ['rev-parse', 'HEAD']);
  return { commitSha, manifest };
}

/** Commits pending changes on `draftBranch` and pushes to `origin/<draftBranch>` safely. */
export function commitAndPushDraftBranch(input: {
  localDir: string;
  draftBranch: string;
  commitMessage?: string;
  remoteUrl?: string;
  providerKind?: GitProviderKind;
  token?: string;
}): { commitSha: string; pushed: boolean; hadChanges: boolean } {
  if (!fs.existsSync(path.join(input.localDir, '.git'))) {
    throw new RakkoError('NOT_FOUND', `Local git workspace "${input.localDir}" is not initialized`);
  }
  runGit(input.localDir, ['checkout', '-B', input.draftBranch]);
  runGit(input.localDir, ['add', '-A']);
  const status = runGit(input.localDir, ['status', '--porcelain']);
  const hadChanges = status.length > 0;
  if (hadChanges) {
    runGit(input.localDir, ['commit', '-m', input.commitMessage ?? `chore(draft): sync ${new Date().toISOString()}`]);
  }
  const commitSha = runGit(input.localDir, ['rev-parse', 'HEAD']);
  let pushed = false;
  if (input.remoteUrl) {
    const authArgs = buildGitAuthArgs(input.providerKind, input.token);
    runGit(input.localDir, ['push', '-u', 'origin', `HEAD:refs/heads/${input.draftBranch}`], authArgs);
    pushed = true;
  }
  return { commitSha, pushed, hadChanges };
}

/**
 * Merges `draftBranch` into `defaultBranch`, tags `v<version>`, and pushes both to `origin`.
 * Returns to `draftBranch` afterward so continuous auto-sync stays on `draft`.
 */
export function pushStableReleaseAndTag(input: {
  localDir: string;
  defaultBranch: string;
  draftBranch: string;
  version: string;
  changelog?: string;
  remoteUrl?: string;
  providerKind?: GitProviderKind;
  token?: string;
}): { commitSha: string; tag: string; pushed: boolean } {
  if (!fs.existsSync(path.join(input.localDir, '.git'))) {
    throw new RakkoError('NOT_FOUND', `Local git workspace "${input.localDir}" is not initialized`);
  }
  // Ensure latest working tree edits are committed on draftBranch first
  commitAndPushDraftBranch({
    localDir: input.localDir,
    draftBranch: input.draftBranch,
    commitMessage: `chore(release): prepare v${input.version}`,
    ...(input.remoteUrl ? { remoteUrl: input.remoteUrl } : {}),
    ...(input.providerKind ? { providerKind: input.providerKind } : {}),
    ...(input.token ? { token: input.token } : {}),
  });

  const tag = input.version.startsWith('v') ? input.version : `v${input.version}`;
  runGit(input.localDir, ['checkout', '-B', input.defaultBranch, input.draftBranch]);
  const commitSha = runGit(input.localDir, ['rev-parse', 'HEAD']);
  runGit(input.localDir, ['tag', '-f', '-a', tag, '-m', input.changelog || `Release ${tag}`]);

  let pushed = false;
  if (input.remoteUrl) {
    const authArgs = buildGitAuthArgs(input.providerKind, input.token);
    runGit(input.localDir, ['push', 'origin', `refs/heads/${input.defaultBranch}`], authArgs);
    runGit(input.localDir, ['push', '-f', 'origin', `refs/tags/${tag}`], authArgs);
    pushed = true;
  }

  runGit(input.localDir, ['checkout', input.draftBranch]);
  return { commitSha, tag, pushed };
}

export function pullDraftFromRemote(input: {
  localDir: string;
  draftBranch: string;
  remoteUrl: string;
  providerKind?: GitProviderKind;
  token?: string;
}): { commitSha: string } {
  const authArgs = buildGitAuthArgs(input.providerKind, input.token);
  runGit(input.localDir, ['checkout', '-B', input.draftBranch]);
  runGit(input.localDir, ['fetch', 'origin', input.draftBranch], authArgs);
  runGit(input.localDir, ['merge', '--ff-only', 'FETCH_HEAD']);
  return { commitSha: runGit(input.localDir, ['rev-parse', 'HEAD']) };
}

/**
 * Debounced per-app filesystem watcher for real-time auto-push to `draft` branch.
 * Serializes sync runs per appId and ignores `.git` / `node_modules` noise.
 */
export class AppDirectoryAutoSyncManager {
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Set<string>();
  private readonly dirtyAfterInflight = new Set<string>();
  private readonly debounceMs: number;
  private readonly onSync: (appId: string) => Promise<void>;

  constructor(opts: { debounceMs?: number; onSync: (appId: string) => Promise<void> }) {
    this.debounceMs = opts.debounceMs ?? 3000;
    this.onSync = opts.onSync;
  }

  private schedule(appId: string): void {
    const existing = this.timers.get(appId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(appId);
      void this.trigger(appId);
    }, this.debounceMs);
    this.timers.set(appId, timer);
  }

  private async trigger(appId: string): Promise<void> {
    if (this.inflight.has(appId)) {
      this.dirtyAfterInflight.add(appId);
      return;
    }
    this.inflight.add(appId);
    try {
      await this.onSync(appId);
    } catch {
      // Sync errors are persisted onto app_git_bindings.last_error by onSync
    } finally {
      this.inflight.delete(appId);
      if (this.dirtyAfterInflight.delete(appId)) {
        this.schedule(appId);
      }
    }
  }

  watch(appId: string, localDir: string): void {
    this.unwatch(appId);
    if (!fs.existsSync(localDir)) return;
    try {
      const watcher = fs.watch(localDir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const normalized = String(filename).replaceAll('\\', '/');
        const parts = normalized.split('/');
        if (parts.some((p) => IGNORED_WATCH_SEGMENTS.has(p))) return;
        this.schedule(appId);
      });
      watcher.on('error', () => {
        // Ignore transient OS watch errors
      });
      this.watchers.set(appId, watcher);
    } catch {
      // Platform without recursive watch fallback: manual sync still works
    }
  }

  unwatch(appId: string): void {
    const t = this.timers.get(appId);
    if (t) {
      clearTimeout(t);
      this.timers.delete(appId);
    }
    const w = this.watchers.get(appId);
    if (w) {
      w.close();
      this.watchers.delete(appId);
    }
  }

  isWatching(appId: string): boolean {
    return this.watchers.has(appId);
  }

  closeAll(): void {
    for (const id of [...this.watchers.keys()]) {
      this.unwatch(id);
    }
  }
}
