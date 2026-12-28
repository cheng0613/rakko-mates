import { useState, type ReactNode } from 'react';

interface Block {
  kind: 'heading' | 'code' | 'ul' | 'ol' | 'quote' | 'paragraph';
  level?: number;
  lang?: string;
  text: string;
  items?: string[];
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block ```lang
    const fence = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    // Heading #..####
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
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

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push({ kind: 'ul', text: '', items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ kind: 'ol', text: '', items });
      continue;
    }

    // Paragraph until next blank or block boundary
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !lines[i]!.startsWith('> ') &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!)
    ) {
      pLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: pLines.join('\n') });
  }

  return blocks;
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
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
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
      if (lm) {
        nodes.push(
          <a key={k++} href={lm[2]} target="_blank" rel="noreferrer" className="rk-md-link">
            {lm[1]}
          </a>,
        );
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
        <code>{code}</code>
      </pre>
    </div>
  );
}

/** XSS-safe Markdown renderer with fenced code blocks and one-click copy (Phase 1C). */
export function MarkdownView({ content }: { content: string }) {
  const blocks = parseBlocks(content);
  return (
    <div className="rk-md">
      {blocks.map((b, idx) => {
        if (b.kind === 'code') {
          return <CodeBlock key={idx} lang={b.lang ?? ''} code={b.text} />;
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
        if (b.kind === 'ul') {
          return (
            <ul key={idx} className="rk-md-list">
              {(b.items ?? []).map((it, j) => (
                <li key={j}>{renderInline(it)}</li>
              ))}
            </ul>
          );
        }
        if (b.kind === 'ol') {
          return (
            <ol key={idx} className="rk-md-list">
              {(b.items ?? []).map((it, j) => (
                <li key={j}>{renderInline(it)}</li>
              ))}
            </ol>
          );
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
