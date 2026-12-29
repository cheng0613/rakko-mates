import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MEMORY_INDEX_HARD_LIMIT_BYTES,
  MEMORY_INDEX_SOFT_LIMIT_BYTES,
  RakkoError,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryIndexBudget,
  type MemoryScope,
  type RequestContext,
} from '@rakko/contracts';

const CATEGORY_ORDER: MemoryCategory[] = ['user', 'feedback', 'project', 'reference'];

/** Enforces CT-10 / KM-01 / KM-08: Orca Workers and unverified external IM guests can NEVER mutate long-term memory. */
export function assertMemoryWritable(ctx: RequestContext): void {
  if (ctx.orcaRole === 'worker') {
    throw new RakkoError(
      'MEMORY_WRITE_FORBIDDEN_FOR_WORKER',
      'Orca Worker sessions have read-only access to long-term memory; report durable findings to the Lead instead.',
      { traceId: ctx.traceId },
    );
  }
  if (ctx.channelOrigin && !ctx.channelOrigin.verified) {
    throw new RakkoError(
      'MEMORY_WRITE_FORBIDDEN_FOR_WORKER',
      'Unverified external IM guest sessions cannot mutate long-term memory.',
      { traceId: ctx.traceId },
    );
  }
}

export function normalizeMemorySlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) {
    throw new RakkoError('INVALID_PARAMS', 'Memory entry name must contain alphanumeric characters');
  }
  return cleaned;
}

export function formatUtcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideOsTmp(dir: string): boolean {
  const tmpNorm = normalizePathForCompare(os.tmpdir());
  const dirNorm = normalizePathForCompare(dir);
  return dirNorm === tmpNorm || dirNorm.startsWith(`${tmpNorm}${path.sep}`);
}

/**
 * Resolves any project subdirectory or linked Git worktree to its canonical main repository root
 * via `git rev-parse --git-common-dir` (KM-01). Ephemeral non-Git OS temp directories are ineligible.
 */
export function resolveCanonicalProjectRoot(workingDir?: string): {
  canonicalRoot?: string;
  eligible: boolean;
  isGit: boolean;
} {
  if (!workingDir || !workingDir.trim()) {
    return { eligible: false, isGit: false };
  }
  const absDir = path.resolve(workingDir);
  if (!fs.existsSync(absDir)) {
    return { eligible: false, isGit: false };
  }

  try {
    const commonDirRaw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: absDir,
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDirRaw) {
      const commonDirAbs = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(absDir, commonDirRaw);
      // Standard repo/worktree has commonDir = "<mainRepo>/.git"; bare repo uses commonDir directly
      const mainRoot = path.basename(commonDirAbs).toLowerCase() === '.git' ? path.dirname(commonDirAbs) : commonDirAbs;
      let realRoot = mainRoot;
      try {
        realRoot = fs.realpathSync(mainRoot);
      } catch {
        // Keep resolved path
      }
      return { canonicalRoot: realRoot, eligible: true, isGit: true };
    }
  } catch {
    // Not a Git repository
  }

  // Non-Git ephemeral temp folders do not persist project memory (Spec 09 §2.1)
  if (isInsideOsTmp(absDir)) {
    return { eligible: false, isGit: false };
  }

  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {
    // Keep resolved path
  }
  return { canonicalRoot: realDir, eligible: true, isGit: false };
}

export function buildMemoryScopeKey(
  ctx: RequestContext,
  scope: MemoryScope,
  opts?: { workingDir?: string; teammateId?: string },
): { scopeKey: string; canonicalProjectRoot?: string; eligible: boolean } {
  if (scope === 'user') {
    return { scopeKey: `${ctx.orgId}:${ctx.actorUserId}`, eligible: true };
  }
  if (scope === 'teammate') {
    if (!opts?.teammateId?.trim()) {
      throw new RakkoError('INVALID_PARAMS', 'teammateId is required for teammate memory scope', {
        traceId: ctx.traceId,
      });
    }
    return { scopeKey: `${ctx.workspaceId}:${opts.teammateId.trim()}`, eligible: true };
  }
  const resolved = resolveCanonicalProjectRoot(opts?.workingDir);
  if (!resolved.eligible || !resolved.canonicalRoot) {
    return { scopeKey: '', eligible: false };
  }
  const normalizedRoot = process.platform === 'win32'
    ? resolved.canonicalRoot.replace(/\\/g, '/').toLowerCase()
    : resolved.canonicalRoot;
  return {
    scopeKey: `${ctx.workspaceId}:${normalizedRoot}`,
    canonicalProjectRoot: resolved.canonicalRoot,
    eligible: true,
  };
}

/**
 * Derives a compact, Prompt-Cache-stable MEMORY.md index from entries (KM-02).
 * Every line ends with YYYY-MM-DD (day granularity only) so same-day body edits do not churn cache keys.
 */
export function renderMemoryIndexMarkdown(entries: MemoryEntryRecord[], heading: string): string {
  if (entries.length === 0) return '';
  const byCategory = new Map<MemoryCategory, MemoryEntryRecord[]>();
  for (const cat of CATEGORY_ORDER) byCategory.set(cat, []);
  for (const e of entries) {
    const list = byCategory.get(e.category) ?? [];
    list.push(e);
    byCategory.set(e.category, list);
  }

  const lines: string[] = [`# ${heading}`];
  for (const cat of CATEGORY_ORDER) {
    const list = byCategory.get(cat) ?? [];
    if (list.length === 0) continue;
    lines.push('', `## ${cat}`);
    for (const e of list) {
      const filename = `${e.category}_${e.name}.md`;
      const oneLineDesc = e.description.replace(/\r?\n/g, ' ').trim();
      lines.push(`- [${filename}] ${e.title.trim()} — ${oneLineDesc} (${e.updatedDay})`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function evaluateMemoryIndexBudget(markdown: string): MemoryIndexBudget {
  const sizeBytes = Buffer.byteLength(markdown, 'utf8');
  return {
    sizeBytes,
    softLimitBytes: MEMORY_INDEX_SOFT_LIMIT_BYTES,
    hardLimitBytes: MEMORY_INDEX_HARD_LIMIT_BYTES,
    ...(sizeBytes > MEMORY_INDEX_SOFT_LIMIT_BYTES ? { warning: 'index-size-exceeded' as const } : {}),
  };
}

export function renderMemoryShardMarkdown(entry: MemoryEntryRecord): string {
  const esc = (v: string) => JSON.stringify(v.replace(/\r?\n/g, ' ').trim());
  return [
    '---',
    `name: ${esc(entry.name)}`,
    `category: ${esc(entry.category)}`,
    `title: ${esc(entry.title)}`,
    `description: ${esc(entry.description)}`,
    `updated_day: ${esc(entry.updatedDay)}`,
    '---',
    '',
    entry.body.replace(/\r\n/g, '\n').trim(),
    '',
  ].join('\n');
}

function resolveScopeMirrorDir(memoryRootDir: string, scope: MemoryScope, scopeKey: string): string {
  const keyHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
  return path.join(memoryRootDir, scope, keyHash);
}

/**
 * Lazily persists human-readable Markdown shards + derived MEMORY.md on disk (KM-02).
 * NEVER called on read-only queries; only invoked after an actual write/delete/consolidate mutation.
 */
export function syncMemoryDiskMirror(
  memoryRootDir: string | undefined,
  scope: MemoryScope,
  scopeKey: string,
  entries: MemoryEntryRecord[],
  heading: string,
): void {
  if (!memoryRootDir) return;
  const dir = resolveScopeMirrorDir(memoryRootDir, scope, scopeKey);

  if (entries.length === 0) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return;
  }

  fs.mkdirSync(dir, { recursive: true });
  const expectedFiles = new Set<string>(['MEMORY.md']);
  for (const entry of entries) {
    const filename = `${entry.category}_${entry.name}.md`;
    expectedFiles.add(filename);
    fs.writeFileSync(path.join(dir, filename), renderMemoryShardMarkdown(entry), 'utf8');
  }
  const indexMd = renderMemoryIndexMarkdown(entries, heading);
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), indexMd, 'utf8');

  // Remove stale shard files from deleted or consolidated entries
  for (const file of fs.readdirSync(dir)) {
    if (!expectedFiles.has(file) && file.endsWith('.md')) {
      fs.rmSync(path.join(dir, file), { force: true });
    }
  }
}
