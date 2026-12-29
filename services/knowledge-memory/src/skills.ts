import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILLS_ROSTER_BUDGET_BYTES,
  type SkillDocument,
  type SkillListResult,
  type SkillSourceLayer,
  type SkillSummary,
} from '@rakko/contracts';
import type { WorkspaceSkillRow } from './db/repository.js';

export interface ResolvedSkillInternal extends SkillDocument {}

const BUILTIN_SKILLS: ResolvedSkillInternal[] = [
  {
    slug: 'rakko-app-forge',
    name: 'Rakko Micro-App Forge',
    description: 'Build, validate, and preview sandboxed Rakko micro-apps with rakko.app.json and @rakko/app-sdk.',
    layer: 'builtin',
    supportingFiles: [],
    content: [
      '# Rakko Micro-App Forge',
      '',
      'When creating or updating a hosted Rakko micro-app:',
      '1. Ensure `rakko.app.json` declares `slug`, `name`, `version`, `entry` (`index.html`), and minimal `permissions`.',
      '2. Use `window.rakko` bridge APIs (`kv`, `records`, `files`, `ai.complete`, `ai.stream`) instead of hardcoding API keys.',
      '3. Run `app_validate_manifest` first, then `app_pack_draft` to publish a draft/beta preview card for the user.',
    ].join('\n'),
  },
];

export function parseSkillMarkdown(
  slug: string,
  raw: string,
  layer: SkillSourceLayer,
  sourcePath?: string,
  supportingFiles: string[] = [],
  updatedAtMs?: number,
): ResolvedSkillInternal {
  const normalized = raw.replace(/\r\n/g, '\n');
  let name = slug;
  let description = '';
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx > 0) {
      const fm = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 4).trim();
      for (const line of fm.split('\n')) {
        const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
        if (!m) continue;
        const key = m[1]!.toLowerCase();
        const val = m[2]!.trim().replace(/^["']|["']$/g, '');
        if (key === 'name' && val) name = val;
        if (key === 'description' && val) description = val;
      }
    }
  }

  if (!description) {
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      description = trimmed.slice(0, 160);
      break;
    }
  }
  if (!description) description = `Skill ${name}`;

  return {
    slug,
    name,
    description: description.replace(/\s+/g, ' ').trim(),
    layer,
    ...(sourcePath ? { sourcePath } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    content: normalized,
    supportingFiles,
  };
}

function scanSkillDirectory(dir: string, layer: SkillSourceLayer): ResolvedSkillInternal[] {
  if (!fs.existsSync(dir)) return [];
  const results: ResolvedSkillInternal[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(dir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    try {
      const stat = fs.statSync(skillFile);
      const raw = fs.readFileSync(skillFile, 'utf8');
      const slug = entry.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
      if (!slug) continue;
      const supportingFiles = fs
        .readdirSync(skillDir, { withFileTypes: true })
        .filter((f) => f.isFile() && f.name !== 'SKILL.md')
        .map((f) => f.name)
        .sort();
      results.push(parseSkillMarkdown(slug, raw, layer, skillFile, supportingFiles, Math.floor(stat.mtimeMs)));
    } catch {
      // Skip unreadable skill file
    }
  }
  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function countProjectSkillFiles(canonicalProjectRoot?: string): number {
  if (!canonicalProjectRoot) return 0;
  const projectSkillsDir = path.join(canonicalProjectRoot, '.rakko', 'skills');
  if (!fs.existsSync(projectSkillsDir)) return 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(projectSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(projectSkillsDir, entry.name, 'SKILL.md'))) count += 1;
    }
  } catch {
    return 0;
  }
  return count;
}

export function discoverAllSkills(opts: {
  workspaceSkills: WorkspaceSkillRow[];
  canonicalProjectRoot?: string;
  projectTrusted: boolean;
  userSkillsDir?: string;
}): {
  resolvedMap: Map<string, ResolvedSkillInternal>;
  untrustedProjectSkillCount: number;
} {
  const map = new Map<string, ResolvedSkillInternal>();

  // Priority order (low -> high): builtin < workspace < project (trusted only) < user
  for (const s of BUILTIN_SKILLS) {
    map.set(s.slug, s);
  }

  for (const ws of opts.workspaceSkills) {
    map.set(ws.slug, {
      slug: ws.slug,
      name: ws.name,
      description: ws.description,
      layer: 'workspace',
      updatedAtMs: ws.updatedAtMs,
      content: ws.content,
      supportingFiles: [],
    });
  }

  let untrustedProjectSkillCount = 0;
  if (opts.canonicalProjectRoot) {
    const projectSkillsDir = path.join(opts.canonicalProjectRoot, '.rakko', 'skills');
    if (opts.projectTrusted) {
      for (const ps of scanSkillDirectory(projectSkillsDir, 'project')) {
        map.set(ps.slug, ps);
      }
    } else {
      // KM-04: NEVER load untrusted repository skills into memory or prompt roster; only report count for trust gate UI.
      untrustedProjectSkillCount = countProjectSkillFiles(opts.canonicalProjectRoot);
    }
  }

  const userDir = opts.userSkillsDir ?? path.join(os.homedir(), '.rakko', 'skills');
  for (const us of scanSkillDirectory(userDir, 'user')) {
    map.set(us.slug, us);
  }

  return { resolvedMap: map, untrustedProjectSkillCount };
}

/** Formats a compact skills roster strictly within SKILLS_ROSTER_BUDGET_BYTES (3KB, KM-04). */
export function buildSkillsListResult(opts: {
  resolvedMap: Map<string, ResolvedSkillInternal>;
  canonicalProjectRoot?: string;
  projectTrusted: boolean;
  untrustedProjectSkillCount: number;
  budgetBytes?: number;
}): SkillListResult {
  const budgetBytes = opts.budgetBytes ?? SKILLS_ROSTER_BUDGET_BYTES;
  const allSummaries: SkillSummary[] = [...opts.resolvedMap.values()]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map(({ content: _c, supportingFiles: _f, ...summary }) => summary);

  const header = '# Available Skills (call skill_load(slug) on demand)\n';
  const lines: string[] = [header];
  let currentBytes = Buffer.byteLength(header, 'utf8');
  let truncatedCount = 0;

  for (const skill of allSummaries) {
    const desc = skill.description.replace(/\r?\n/g, ' ').trim().slice(0, 140);
    const line = `- ${skill.slug} [${skill.layer}]: ${desc}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (currentBytes + lineBytes > budgetBytes) {
      truncatedCount += 1;
      continue;
    }
    lines.push(line);
    currentBytes += lineBytes;
  }

  const rosterMarkdown = allSummaries.length === 0 ? '' : lines.join('');
  return {
    skills: allSummaries,
    rosterMarkdown,
    rosterBytes: Buffer.byteLength(rosterMarkdown, 'utf8'),
    rosterBudgetBytes: budgetBytes,
    truncatedCount,
    ...(opts.canonicalProjectRoot ? { canonicalProjectRoot: opts.canonicalProjectRoot } : {}),
    projectTrusted: opts.projectTrusted,
    untrustedProjectSkillCount: opts.untrustedProjectSkillCount,
  };
}
