import { useState, type ReactNode } from 'react';
import { FileCode2, ICON_STROKE } from '@rakko/design-system/icons';

export interface MarkdownListItem {
  text: string;
  children?: MarkdownBlock[];
}

export interface MarkdownBlock {
  kind: 'heading' | 'code' | 'ul' | 'ol' | 'quote' | 'table' | 'hr' | 'paragraph';
  level?: number;
  lang?: string;
  text: string;
  items?: string[];
  nestedItems?: MarkdownListItem[];
  headers?: string[];
  alignments?: Array<'left' | 'center' | 'right'>;
  rows?: string[][];
}

export interface CodeToken {
  kind: 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'add' | 'del';
  text: string;
}

const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default', 'delete',
  'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from', 'func', 'function',
  'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'mut', 'new', 'nil', 'None', 'null', 'package',
  'private', 'protected', 'pub', 'public', 'raise', 'readonly', 'return', 'select', 'SELECT', 'FROM',
  'WHERE', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'JOIN', 'ORDER', 'BY', 'LIMIT',
  'struct', 'switch', 'throw', 'trait', 'true', 'True', 'False', 'try', 'type', 'typeof', 'undefined',
  'use', 'var', 'void', 'while', 'with', 'yield',
]);

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function parseTableSeparator(line: string): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('|')) return null;
  const cells = splitTableCells(line);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

const LIST_LINE_RE = /^([ \t]*)(?:([-*])|(\d+)\.)\s+(.*)$/;

function getIndentWidth(ws: string): number {
  let width = 0;
  for (const ch of ws) width += ch === '\t' ? 2 : 1;
  return width;
}

function parseListBlock(lines: string[], startIdx: number): { block: MarkdownBlock; nextIdx: number } {
  const firstMatch = lines[startIdx]!.match(LIST_LINE_RE)!;
  const baseIndent = getIndentWidth(firstMatch[1] ?? '');
  const kind: 'ul' | 'ol' = firstMatch[2] ? 'ul' : 'ol';
  const nestedItems: MarkdownListItem[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const m = lines[i]!.match(LIST_LINE_RE);
    if (!m) break;
    const indent = getIndentWidth(m[1] ?? '');
    const itemKind: 'ul' | 'ol' = m[2] ? 'ul' : 'ol';
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      const child = parseListBlock(lines, i);
      if (nestedItems.length > 0) {
        const prev = nestedItems[nestedItems.length - 1]!;
        prev.children = prev.children ? [...prev.children, child.block] : [child.block];
      } else {
        nestedItems.push({ text: '', children: [child.block] });
      }
      i = child.nextIdx;
      continue;
    }
    if (itemKind !== kind) break;
    nestedItems.push({ text: m[4] ?? '' });
    i += 1;
  }

  return {
    block: {
      kind,
      text: '',
      items: nestedItems.map((it) => it.text),
      nestedItems,
    },
    nextIdx: i > startIdx ? i : startIdx + 1,
  };
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block ```lang (including info strings and 4+ backticks)
    const fence = line.match(/^(`{3,})(.*)$/);
    if (fence) {
      const fenceTicks = fence[1]!;
      const lang = (fence[2] ?? '').trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith(fenceTicks)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule --- / *** / ___
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ kind: 'hr', text: '' });
      i += 1;
      continue;
    }

    // GFM Pipe Table
    if (line.includes('|') && i + 1 < lines.length) {
      const alignments = parseTableSeparator(lines[i + 1]!);
      if (alignments) {
        const headers = splitTableCells(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) {
          rows.push(splitTableCells(lines[i]!));
          i += 1;
        }
        blocks.push({ kind: 'table', text: '', headers, alignments, rows });
        continue;
      }
    }

    // Heading #..#### (allows empty text during streaming, e.g. "## ")
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! });
      i += 1;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('> ')) {
        qLines.push(lines[i]!.slice(2));
        i += 1;
      }
      blocks.push({ kind: 'quote', text: qLines.join('\n') });
      continue;
    }

    // Unordered or ordered list (with nested indentation support)
    if (LIST_LINE_RE.test(line)) {
      const parsed = parseListBlock(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // Paragraph: always consume at least one line so mismatched/partial syntax can never infinite-loop
    const pLines: string[] = [];
    do {
      pLines.push(lines[i]!);
      i += 1;
    } while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.startsWith('```') &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]!) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && parseTableSeparator(lines[i + 1]!) !== null) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !lines[i]!.startsWith('> ') &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!)
    );
    blocks.push({ kind: 'paragraph', text: pLines.join('\n') });
  }

  return blocks;
}

/** Lightweight zero-dependency syntax tokenizer styled exclusively via design-system semantic tokens. */
export function tokenizeCode(code: string, lang: string): CodeToken[] {
  const normLang = lang.trim().toLowerCase();
  if (normLang === 'diff' || normLang === 'patch') {
    const out: CodeToken[] = [];
    const lines = code.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]!;
      const suffix = i < lines.length - 1 ? '\n' : '';
      if (l.startsWith('+') && !l.startsWith('+++')) out.push({ kind: 'add', text: l + suffix });
      else if (l.startsWith('-') && !l.startsWith('---')) out.push({ kind: 'del', text: l + suffix });
      else if (l.startsWith('@@')) out.push({ kind: 'keyword', text: l + suffix });
      else out.push({ kind: 'plain', text: l + suffix });
    }
    return out;
  }

  const hashComments = new Set(['py', 'python', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'ps1', 'powershell', 'dockerfile']);
  const sqlComments = normLang === 'sql';
  const tokenRe = hashComments.has(normLang)
    ? /(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
    : sqlComments
      ? /(--[^\n]*|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

  const tokens: CodeToken[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(code)) !== null) {
    if (m.index > last) {
      tokens.push({ kind: 'plain', text: code.slice(last, m.index) });
    }
    const val = m[0];
    if (val.startsWith('//') || val.startsWith('/*') || val.startsWith('#') || val.startsWith('--')) {
      tokens.push({ kind: 'comment', text: val });
    } else if (val.startsWith('"') || val.startsWith("'") || val.startsWith('`')) {
      tokens.push({ kind: 'string', text: val });
    } else if (/^\d/.test(val)) {
      tokens.push({ kind: 'number', text: val });
    } else if (CODE_KEYWORDS.has(val)) {
      tokens.push({ kind: 'keyword', text: val });
    } else {
      tokens.push({ kind: 'plain', text: val });
    }
    last = m.index + val.length;
  }
  if (last < code.length) {
    tokens.push({ kind: 'plain', text: code.slice(last) });
  }
  return tokens;
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|\[[^\]]+\]\((?:https?|file):\/\/[^)]+\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code key={k++} className="rk-md-inline-code font-mono">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      nodes.push(<del key={k++}>{tok.slice(2, -2)}</del>);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      nodes.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(((?:https?|file):\/\/[^)]+)\)$/);
      if (lm) {
        const href = lm[2]!;
        if (href.startsWith('file://')) {
          nodes.push(
            <span key={k++} className="rk-md-file-ref font-mono" title={href.replace(/^file:\/\/\/?/, '')}>
              <FileCode2 size={13} strokeWidth={ICON_STROKE} />
              <span>{lm[1]}</span>
            </span>,
          );
        } else {
          nodes.push(
            <a key={k++} href={href} target="_blank" rel="noreferrer" className="rk-md-link">
              {lm[1]}
            </a>,
          );
        }
      } else {
        nodes.push(tok);
      }
    }
    lastIdx = match.index + tok.length;
  }
  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const tokens = tokenizeCode(code, lang);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="rk-md-code-wrap">
      <div className="rk-md-code-head">
        <span className="font-mono">{lang || 'text'}</span>
        <button type="button" className="rk-btn-icon" onClick={copy}>
          {copied ? '已复制' : '复制代码'}
        </button>
      </div>
      <pre className="rk-md-pre font-mono">
        <code>
          {tokens.map((t, idx) =>
            t.kind === 'plain' ? (
              t.text
            ) : (
              <span key={idx} className={`rk-tok-${t.kind}`}>
                {t.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

function renderListBlock(block: MarkdownBlock, key: number, depth = 0): ReactNode {
  const Tag = block.kind === 'ol' ? 'ol' : 'ul';
  const listItems: MarkdownListItem[] =
    block.nestedItems ?? (block.items ?? []).map((text) => ({ text }));
  return (
    <Tag key={key} className="rk-md-list" data-depth={depth}>
      {listItems.map((it, j) => (
        <li key={j}>
          {renderInline(it.text)}
          {it.children?.map((child, ci) => renderListBlock(child, ci, depth + 1))}
        </li>
      ))}
    </Tag>
  );
}

/** XSS-safe Markdown renderer with GFM tables, nested lists, inline formatting, token highlighting, and one-click copy (A3-04). */
export function MarkdownView({ content }: { content: string }) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className="rk-md">
      {blocks.map((b, idx) => {
        if (b.kind === 'code') {
          return <CodeBlock key={idx} lang={b.lang ?? ''} code={b.text} />;
        }
        if (b.kind === 'hr') {
          return <hr key={idx} className="rk-md-hr" />;
        }
        if (b.kind === 'table') {
          const aligns = b.alignments ?? [];
          return (
            <div key={idx} className="rk-md-table-wrap">
              <table className="rk-md-table">
                <thead>
                  <tr>
                    {(b.headers ?? []).map((h, ci) => (
                      <th key={ci} style={aligns[ci] ? { textAlign: aligns[ci] } : undefined}>
                        {renderInline(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(b.rows ?? []).map((row, ri) => (
                    <tr key={ri}>
                      {(b.headers ?? []).map((_, ci) => (
                        <td key={ci} style={aligns[ci] ? { textAlign: aligns[ci] } : undefined}>
                          {renderInline(row[ci] ?? '')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (b.kind === 'heading') {
          const cls = `rk-md-h${b.level ?? 3}`;
          return (
            <div key={idx} className={cls}>
              {renderInline(b.text)}
            </div>
          );
        }
        if (b.kind === 'quote') {
          return (
            <blockquote key={idx} className="rk-md-quote">
              {renderInline(b.text)}
            </blockquote>
          );
        }
        if (b.kind === 'ul' || b.kind === 'ol') {
          return renderListBlock(b, idx, 0);
        }
        return (
          <p key={idx} className="rk-md-p">
            {renderInline(b.text)}
          </p>
        );
      })}
    </div>
  );
}
