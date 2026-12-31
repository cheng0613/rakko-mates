import type { ReactNode } from 'react';

export interface MarkdownProseProps {
  markdown: string;
  onWikiLinkClick?: (target: string) => void;
}

/** Parses inline Markdown tokens ([[wikilink]], `code`, **bold**, *italic*) safely into React nodes without innerHTML. */
function renderInline(text: string, onWikiLinkClick?: (target: string) => void): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[\[[^\]]+\]\]|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('[[') && token.endsWith(']]')) {
      const inner = token.slice(2, -2).trim();
      const [rawTarget, alias] = inner.split('|');
      const target = (rawTarget ?? inner).trim();
      const label = (alias ?? target).trim();
      nodes.push(
        <button
          key={`wl-${key++}`}
          type="button"
          className="rk-doc-wikilink font-mono"
          onClick={() => onWikiLinkClick?.(target)}
        >
          {label}
        </button>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={`cd-${key++}`} className="font-mono">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/** Parses small CSV text safely into headers + first N rows for raw/ table preview. */
export function parseCsvPreview(csvText: string, maxRows = 25): { headers: string[]; rows: string[][] } | null {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const splitRow = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitRow(lines[0]!);
  if (headers.length < 2) return null;
  const rows = lines.slice(1, maxRows + 1).map(splitRow);
  return { headers, rows };
}

/** Clean Cindy-styled Markdown renderer supporting headings, lists, quotes, code fences, GFM tables, and [[wikilinks]]. */
export function MarkdownProse({ markdown, onWikiLinkClick }: MarkdownProseProps) {
  const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        buf.push(lines[i]!);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={`pre-${key++}`} data-lang={lang || undefined}>
          <code className="font-mono">{buf.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // GFM Table
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1]!.trim())) {
      const parseCells = (raw: string) =>
        raw
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseCells(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('|') && lines[i]!.trim().endsWith('|')) {
        bodyRows.push(parseCells(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${key++}`} className="rk-doc-table-wrap">
          <table className="rk-doc-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, onWikiLinkClick)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? '', onWikiLinkClick)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings
    if (line.startsWith('### ')) {
      blocks.push(<h3 key={`h3-${key++}`}>{renderInline(line.slice(4), onWikiLinkClick)}</h3>);
      i += 1;
      continue;
    }
    if (line.startsWith('## ')) {
      blocks.push(<h2 key={`h2-${key++}`}>{renderInline(line.slice(3), onWikiLinkClick)}</h2>);
      i += 1;
      continue;
    }
    if (line.startsWith('# ')) {
      blocks.push(<h1 key={`h1-${key++}`}>{renderInline(line.slice(2), onWikiLinkClick)}</h1>);
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('> ')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('> ')) {
        qLines.push(lines[i]!.trim().slice(2));
        i += 1;
      }
      blocks.push(
        <blockquote key={`bq-${key++}`}>
          {qLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql, onWikiLinkClick)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${key++}`}>
          {items.map((it, li) => (
            <li key={li}>{renderInline(it, onWikiLinkClick)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${key++}`}>
          {items.map((it, li) => (
            <li key={li}>{renderInline(it, onWikiLinkClick)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${key++}`} />);
      i += 1;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,3}\s|```|>|\||[-*+]\s|\d+\.\s|[-*_]{3,}$)/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push(<p key={`p-${key++}`}>{renderInline(paraLines.join(' '), onWikiLinkClick)}</p>);
  }

  return (
    <article className="rk-doc-prose">
      {blocks.length > 0 ? (
        blocks
      ) : (
        <p style={{ color: 'var(--text-tertiary)' }}>（空文档，在左侧编辑器输入 Markdown 正文…）</p>
      )}
    </article>
  );
}
