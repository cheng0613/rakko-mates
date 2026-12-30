import { RakkoError, type WikiIndexPromptBlock, type WikiPageRecord } from '@rakko/contracts';

const WIKI_LINK_RE = /\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]/g;
const ASSET_URI_RE = /asset:\/\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+/g;

/** Normalize a project wiki page path to canonical form ("SCHEMA.md" or "wiki/...md"); reject traversal and immutable raw/. */
export function normalizeWikiPath(raw: string): string {
  let clean = raw.trim().replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+/g, '/');
  if (!clean) {
    throw new RakkoError('INVALID_PARAMS', 'Wiki page path cannot be empty');
  }
  const parts = clean.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new RakkoError('INVALID_PARAMS', `Invalid wiki page path "${raw}"`);
  }
  if (/^raw(\/|$)/i.test(clean)) {
    throw new RakkoError(
      'FORBIDDEN',
      `Immutable raw/ source "${raw}" cannot be overwritten via wikiWrite; upload new sources to raw/ and compile summaries into wiki/sources/.`,
    );
  }
  if (/^(?:wiki\/)?schema\.md$/i.test(clean) || /^schema$/i.test(clean)) {
    return 'SCHEMA.md';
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

/** Resolve a [[target]] wikilink string to its canonical path ("SCHEMA.md" or "wiki/...md"). */
export function resolveWikiLinkToPath(target: string): string {
  const trimmed = target.trim().replaceAll('\\', '/').replace(/^\/+/, '');
  if (!trimmed) return '';
  if (/^(?:wiki\/)?schema(?:\.md)?$/i.test(trimmed)) return 'SCHEMA.md';
  const withPrefix = trimmed.startsWith('wiki/') ? trimmed : `wiki/${trimmed}`;
  return withPrefix.toLowerCase().endsWith('.md') ? withPrefix : `${withPrefix}.md`;
}

/** Match a normalized wiki path against teammate allowed write glob patterns (e.g. "wiki/**", "wiki/api/**"). */
export function isWikiPathAllowed(pagePath: string, allowedPatterns?: string[]): boolean {
  if (/^raw(\/|$)/i.test(pagePath.trim().replaceAll('\\', '/'))) return false;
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

/** Build a byte-budgeted (default <=3.5KB) mainstream LLM Wiki overview (SCHEMA + index.md + raw/ count) for Agent Querying. */
export function buildWikiPromptBlock(
  projectId: string,
  pages: WikiPageRecord[],
  assetCount: number,
  maxBytes = 3584,
  pendingRawCount = 0,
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

  const schemaPage = pages.find((p) => p.path === 'SCHEMA.md');
  const indexPage = pages.find((p) => p.path === 'wiki/index.md');
  const headerLines = [
    `[Project LLM Wiki (${pages.length} wiki pages, ${assetCount} immutable raw/ sources${pendingRawCount > 0 ? `, ${pendingRawCount} pending ingest` : ''})]`,
    'Mainstream 3-Layer Protocol: 1) raw/ sources are immutable (read via project_asset_read); 2) Read wiki/index.md first, then drill into relevant wiki/sources/* or wiki/concepts/* pages via wiki_read; 3) Compile new raw/ inputs with wiki_ingest or update wiki/ pages via wiki_write with [[links]] and asset:// citations.',
  ];

  const pageLines: string[] = [];
  if (schemaPage) {
    const schemaBrief = schemaPage.content
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0)
      .slice(0, 6)
      .join('\n');
    pageLines.push(`### SCHEMA.md (v${schemaPage.version})`, schemaBrief);
  }
  if (indexPage) {
    const compactIndex = indexPage.content
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1] !== ''))
      .slice(0, 20)
      .join('\n');
    pageLines.push(`### wiki/index.md (v${indexPage.version})`, compactIndex);
  }

  const otherPages = pages.filter((p) => p.path !== 'wiki/index.md' && p.path !== 'SCHEMA.md');
  if (otherPages.length > 0) {
    pageLines.push('### Catalog (path · version · summary)');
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
