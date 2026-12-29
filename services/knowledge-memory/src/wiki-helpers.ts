import { RakkoError, type WikiIndexPromptBlock, type WikiPageRecord } from '@rakko/contracts';

const WIKI_LINK_RE = /\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]/g;
const ASSET_URI_RE = /asset:\/\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+/g;

/** Normalize a project wiki page path to canonical "wiki/...md" form and reject traversal. */
export function normalizeWikiPath(raw: string): string {
  let clean = raw.trim().replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+/g, '/');
  if (!clean) {
    throw new RakkoError('INVALID_PARAMS', 'Wiki page path cannot be empty');
  }
  const parts = clean.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new RakkoError('INVALID_PARAMS', `Invalid wiki page path "${raw}"`);
  }
  if (!clean.startsWith('wiki/')) {
    clean = `wiki/${clean}`;
  }
  if (!clean.toLowerCase().endsWith('.md')) {
    clean = `${clean}.md`;
  }
  if (clean.length > 200) {
    throw new RakkoError('INVALID_PARAMS', 'Wiki page path exceeds 200 characters');
  }
  return clean;
}

/** Extract unique [[wiki-link]] target names from Markdown content. */
export function extractWikiLinks(content: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of content.matchAll(WIKI_LINK_RE)) {
    const target = match[1]?.trim();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

/** Extract unique asset://<projectId>/<assetId> references from Markdown content. */
export function extractAssetUris(content: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of content.matchAll(ASSET_URI_RE)) {
    const uri = match[0];
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    out.push(uri);
  }
  return out;
}

/** Resolve a [[target]] wikilink string to its canonical "wiki/...md" path. */
export function resolveWikiLinkToPath(target: string): string {
  const trimmed = target.trim().replaceAll('\\', '/').replace(/^\/+/, '');
  if (!trimmed) return '';
  const withPrefix = trimmed.startsWith('wiki/') ? trimmed : `wiki/${trimmed}`;
  return withPrefix.toLowerCase().endsWith('.md') ? withPrefix : `${withPrefix}.md`;
}

/** Match a normalized wiki path against teammate allowed write glob patterns (e.g. "wiki/**", "wiki/api/**"). */
export function isWikiPathAllowed(pagePath: string, allowedPatterns?: string[]): boolean {
  if (!allowedPatterns || allowedPatterns.length === 0) return true;
  const normalized = pagePath.replaceAll('\\', '/');
  for (const rawPat of allowedPatterns) {
    const pat = rawPat.trim().replaceAll('\\', '/');
    if (!pat) continue;
    if (pat === '*' || pat === '**' || pat === 'wiki/**') return true;
    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '___GLOBSTAR___')
      .replace(/\*/g, '[^/]*')
      .replace(/___GLOBSTAR___/g, '.*');
    if (new RegExp(`^${escaped}$`, 'i').test(normalized)) return true;
  }
  return false;
}

/** Build a byte-budgeted (default <=3KB) Project LLM Wiki overview for systemAppendix injection. */
export function buildWikiPromptBlock(
  projectId: string,
  pages: WikiPageRecord[],
  assetCount: number,
  maxBytes = 3072,
): WikiIndexPromptBlock {
  if (pages.length === 0 && assetCount === 0) {
    return {
      projectId,
      pageCount: 0,
      assetCount: 0,
      promptBlock: '',
      truncated: false,
      bytes: 0,
    };
  }

  const indexPage = pages.find((p) => p.path === 'wiki/index.md');
  const headerLines = [
    `[Project LLM Wiki L0 Route Map (${pages.length} pages, ${assetCount} raw/ assets)]`,
    'Tools: project_context_locate(query, asOfSnapshotId?, includeHistory?) for unified cross-source search; wiki_read(path, version?), wiki_write(path, content, title?), wiki_history(path), wiki_diff(path, fromVersion, toVersion), wiki_lint(). Use [[page]] links and asset:// URIs.',
  ];

  const pageLines: string[] = [];
  if (indexPage) {
    const compactIndex = indexPage.content
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1] !== ''))
      .slice(0, 16)
      .join('\n');
    pageLines.push(`### wiki/index.md (v${indexPage.version})`, compactIndex);
  }

  const otherPages = pages.filter((p) => p.path !== 'wiki/index.md');
  if (otherPages.length > 0) {
    pageLines.push('### Pages (path · version · tags · summary)');
    for (const p of otherPages.slice(0, 30)) {
      const desc = p.summary ? ` — ${p.summary.slice(0, 72)}` : '';
      const tagStr = p.tags.length > 0 ? ` [${p.tags.slice(0, 3).map((t) => `#${t}`).join(' ')}]` : '';
      const by = p.updatedByTeammate ? ` [@${p.updatedByTeammate}]` : '';
      pageLines.push(`- ${p.path}@v${p.version} (${p.title})${tagStr}${desc}${by}`);
    }
  }

  let combined = [...headerLines, ...pageLines].join('\n');
  let truncated = false;
  if (Buffer.byteLength(combined, 'utf8') > maxBytes) {
    truncated = true;
    while (Buffer.byteLength(`${combined}\n…(truncated; use wiki_search/wiki_read)`, 'utf8') > maxBytes && combined.length > 120) {
      combined = combined.slice(0, Math.floor(combined.length * 0.85));
    }
    combined = `${combined}\n…(truncated; use wiki_search/wiki_read)`;
  }

  return {
    projectId,
    pageCount: pages.length,
    assetCount,
    promptBlock: combined,
    truncated,
    bytes: Buffer.byteLength(combined, 'utf8'),
  };
}

export function inferWikiTitle(pagePath: string, content: string): string {
  const heading = content.match(/^#\s+(.+)$/m);
  if (heading?.[1]?.trim()) return heading[1].trim().slice(0, 120);
  const base = pagePath.split('/').pop() ?? pagePath;
  return base.replace(/\.md$/i, '');
}

export function inferWikiSummary(content: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('---'));
  return (lines[0] ?? '').slice(0, 160);
}
