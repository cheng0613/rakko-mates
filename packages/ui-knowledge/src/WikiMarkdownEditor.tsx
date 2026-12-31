import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers, placeholder as cmPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { tags } from '@lezer/highlight';
import type { WikiPageRecord, WikiSectionId } from '@rakko/contracts';
import { KnowledgeIcons } from './icons.js';
import { MarkdownProse } from './markdown-blocks.js';

export type WikiEditorLayout = 'split' | 'source';

export interface WikiMarkdownEditorProps {
  initialTitle: string;
  initialSummary: string;
  initialSection: WikiSectionId;
  initialContent: string;
  currentPath: string;
  nextVersion: number;
  allPages: WikiPageRecord[];
  busy?: boolean;
  onCancel: () => void;
  onSave: (draft: {
    title: string;
    summary: string;
    section: WikiSectionId;
    content: string;
  }) => Promise<void> | void;
  onNavigateWikiLink?: (target: string) => void;
}

/** 100% CSS-Variable Cindy Atom One Theme for CodeMirror 6 (zero hardcoded colors; instant light/dark sync). */
const cindyEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    width: '100%',
    backgroundColor: 'var(--surface-elevated)',
    color: 'var(--text-primary)',
    fontSize: '13.5px',
    fontFamily: 'var(--font-sans, inherit)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'inherit',
    lineHeight: '1.75',
  },
  '.cm-content': {
    padding: '18px 22px 48px',
    caretColor: 'var(--accent)',
    minHeight: '100%',
  },
  '.cm-line': {
    padding: '0 2px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--surface-panel)',
    color: 'var(--text-placeholder)',
    borderRight: '1px solid var(--border-subtle)',
    minWidth: '42px',
    fontFamily: '"JetBrains Mono", "Cascadia Code", ui-monospace, monospace',
    fontSize: '11.5px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 6px',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--surface)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--surface-subtle)',
    color: 'var(--text-secondary)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--accent-soft)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '1.8px',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--surface-elevated)',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-xl)',
    boxShadow: 'var(--shadow-menu)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    padding: '5px',
    maxHeight: '240px',
    fontFamily: 'inherit',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '6px 10px',
    borderRadius: 'var(--radius-sm)',
    color: 'var(--text-primary)',
    fontSize: '12.5px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--surface-hover)',
    color: 'var(--text-primary)',
  },
  '.cm-completionDetail': {
    color: 'var(--text-tertiary)',
    fontSize: '11px',
    marginLeft: '8px',
    fontStyle: 'normal',
  },
});

const cindyMarkdownHighlight = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.35em', fontWeight: '600', color: 'var(--text-primary)' },
  { tag: tags.heading2, fontSize: '1.16em', fontWeight: '600', color: 'var(--text-primary)' },
  { tag: tags.heading3, fontSize: '1.05em', fontWeight: '600', color: 'var(--text-primary)' },
  { tag: tags.strong, fontWeight: '600', color: 'var(--text-primary)' },
  { tag: tags.emphasis, fontStyle: 'italic', color: 'var(--text-description)' },
  { tag: tags.quote, color: 'var(--text-secondary)', fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--accent)' },
  {
    tag: tags.monospace,
    fontFamily: '"JetBrains Mono", "Cascadia Code", ui-monospace, monospace',
    fontSize: '0.92em',
    color: 'var(--tag-purple)',
  },
  { tag: [tags.processingInstruction, tags.punctuation, tags.meta], color: 'var(--text-tertiary)' },
  { tag: tags.list, color: 'var(--accent)' },
]);

/** Full-bleed Cindy-styled CodeMirror 6 Markdown studio with live [[wikilink]] autocomplete & split preview. */
export function WikiMarkdownEditor({
  initialTitle,
  initialSummary,
  initialSection,
  initialContent,
  currentPath,
  nextVersion,
  allPages,
  busy = false,
  onCancel,
  onSave,
  onNavigateWikiLink,
}: WikiMarkdownEditorProps) {
  const [title, setTitle] = useState(initialTitle);
  const [summary, setSummary] = useState(initialSummary);
  const [section, setSection] = useState<WikiSectionId>(initialSection);
  const [content, setContent] = useState(initialContent);
  const [layout, setLayout] = useState<WikiEditorLayout>('split');
  const [metaOpen, setMetaOpen] = useState(true);
  const [linkMenuOpen, setLinkMenuOpen] = useState(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const pagesRef = useRef<WikiPageRecord[]>(allPages);
  pagesRef.current = allPages;
  const saveRef = useRef<() => void>(() => {});
  saveRef.current = () => {
    if (busy) return;
    void onSave({
      title: title.trim() || initialTitle,
      summary: summary.trim(),
      section,
      content,
    });
  };

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const wikiLinkSource = (context: CompletionContext): CompletionResult | null => {
      const before = context.matchBefore(/\[\[[^\]\n]*/);
      if (!before) return null;
      const query = before.text.slice(2).toLowerCase();
      const options = pagesRef.current
        .filter((p) => p.path !== currentPath)
        .filter((p) => !query || p.path.toLowerCase().includes(query) || p.title.toLowerCase().includes(query))
        .slice(0, 24)
        .map((p) => {
          const shortPath = p.path.replace(/^wiki\//, '');
          return {
            label: `[[${shortPath}]]`,
            displayLabel: p.title,
            detail: shortPath,
            apply: `[[${shortPath}]]`,
          };
        });
      if (options.length === 0) return null;
      return {
        from: before.from,
        options,
        validFor: /^\[\[[^\]\n]*$/,
      };
    };

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        markdown(),
        syntaxHighlighting(cindyMarkdownHighlight),
        cindyEditorTheme,
        EditorView.lineWrapping,
        cmPlaceholder('输入 Markdown 正文，键入 [[ 自动补全本空间双向链接…'),
        autocompletion({
          override: [wikiLinkSource],
          activateOnTyping: true,
        }),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              saveRef.current();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setContent(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [currentPath, initialContent]);

  const insertSnippet = (before: string, fallback: string, after = '') => {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    const picked = view.state.sliceDoc(sel.from, sel.to) || fallback;
    const inserted = `${before}${picked}${after}`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: inserted },
      selection: { anchor: sel.from + before.length, head: sel.from + before.length + picked.length },
    });
    view.focus();
  };

  const insertWikiLink = (wikiPath: string) => {
    const clean = wikiPath.replace(/^wiki\//, '');
    insertSnippet('[[', clean, ']]');
    setLinkMenuOpen(false);
  };

  const linkCount = useMemo(() => (content.match(/\[\[[^\]]+\]\]/g) ?? []).length, [content]);
  const estimatedTokens = useMemo(() => Math.max(10, Math.ceil(content.length / 4)), [content]);
  const wikiCandidates = useMemo(
    () => allPages.filter((p) => p.path !== currentPath).slice(0, 20),
    [allPages, currentPath],
  );
  const canChangeSection =
    currentPath.toLowerCase() !== 'schema.md' &&
    currentPath.toLowerCase() !== 'wiki/index.md' &&
    currentPath.toLowerCase() !== 'wiki/log.md';

  return (
    <div className="rk-md-studio">
      {metaOpen && (
        <div className="rk-md-meta-bar">
          <div className="rk-md-meta-top">
            <input
              className="rk-md-title-input"
              value={title}
              placeholder="输入知识页标题…"
              onChange={(e) => setTitle(e.target.value)}
            />
            {canChangeSection && (
              <select
                className="rk-uk-select-pill font-mono"
                aria-label="知识分类目录"
                value={section}
                onChange={(e) => setSection(e.target.value as WikiSectionId)}
              >
                <option value="concepts">wiki/concepts/</option>
                <option value="entities">wiki/entities/</option>
                <option value="sources">wiki/sources/</option>
                <option value="outputs">wiki/outputs/</option>
              </select>
            )}
            <button
              type="button"
              className="rk-btn-ghost-sm"
              onClick={() => setMetaOpen(false)}
            >
              收起元信息
            </button>
          </div>
          <div className="rk-md-sum-row">
            <span className="rk-badge">L1 摘要</span>
            <input
              value={summary}
              placeholder="一句话核心摘要（注入 Agent 上下文与列表卡片展示）"
              onChange={(e) => setSummary(e.target.value)}
            />
          </div>
        </div>
      )}

      {/* Markdown Formatting & Layout Toolbar */}
      <div className="rk-md-toolbar">
        <div className="rk-md-tool-group">
          {!metaOpen && (
            <>
              <button type="button" className="rk-md-tool-btn" onClick={() => setMetaOpen(true)}>
                展开标题/摘要
              </button>
              <span className="rk-md-tool-sep" />
            </>
          )}
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('\n## ', '章节标题', '\n')}>
            H2
          </button>
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('\n### ', '子标题', '\n')}>
            H3
          </button>
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('**', '强调内容', '**')}>
            <strong>B</strong>
          </button>
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('*', '斜体', '*')}>
            <em>I</em>
          </button>
          <button type="button" className="rk-md-tool-btn font-mono" onClick={() => insertSnippet('`', 'symbol', '`')}>
            {'</>'}
          </button>
          <span className="rk-md-tool-sep" />
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('\n- ', '要点条目')}>
            列表
          </button>
          <button type="button" className="rk-md-tool-btn" onClick={() => insertSnippet('\n> ', '核心约束说明')}>
            引用
          </button>
          <button
            type="button"
            className="rk-md-tool-btn"
            onClick={() => insertSnippet('\n| 字段 | 说明 | 约束 |\n| --- | --- | --- |\n| ', 'key', ' | 描述 | 必填 |\n')}
          >
            表格
          </button>
          <span className="rk-md-tool-sep" />
          <div className="rk-uk-menu-wrap">
            <button
              type="button"
              className="rk-md-tool-btn accent"
              onClick={() => setLinkMenuOpen((v) => !v)}
            >
              {KnowledgeIcons.link!()} [[ 插入双链
            </button>
            {linkMenuOpen && (
              <div className="rk-uk-menu-pop left">
                <div className="rk-md-ac-head">
                  <span>选择要关联的页面</span>
                  <span className="font-mono">[[</span>
                </div>
                {wikiCandidates.length === 0 ? (
                  <div className="rk-sb-empty-hint">当前空间暂无其他可关联页面</div>
                ) : (
                  wikiCandidates.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="rk-uk-menu-item"
                      onClick={() => insertWikiLink(p.path)}
                    >
                      <span className="rk-uk-menu-item-l rk-truncate">
                        {KnowledgeIcons.file!()} <span className="rk-truncate">{p.title}</span>
                      </span>
                      <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                        v{p.version}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        <div className="rk-md-tool-group">
          <div className="rk-uk-pill-seg">
            <button
              type="button"
              className={`rk-uk-pill-seg-btn${layout === 'split' ? ' active' : ''}`}
              onClick={() => setLayout('split')}
            >
              分栏预览
            </button>
            <button
              type="button"
              className={`rk-uk-pill-seg-btn${layout === 'source' ? ' active' : ''}`}
              onClick={() => setLayout('source')}
            >
              纯源码
            </button>
          </div>
        </div>
      </div>

      {/* Full-Height CodeMirror 6 + Live Preview Body */}
      <div className="rk-md-body">
        <div className="rk-md-pane-code" ref={hostRef} />
        {layout === 'split' && (
          <div className="rk-md-pane-preview">
            <div className="rk-md-pane-label">
              <span>实时预览（双链与表格同步渲染）</span>
              <span className="rk-badge">CodeMirror 6</span>
            </div>
            <MarkdownProse markdown={content} {...(onNavigateWikiLink ? { onWikiLinkClick: onNavigateWikiLink } : {})} />
          </div>
        )}
      </div>

      {/* Sticky Slim Status & Save Bar */}
      <div className="rk-md-statusbar">
        <span className="rk-uk-meta-line tabular-nums">
          <span>{content.length} 字</span>
          <span className="rk-uk-meta-sep">·</span>
          <span>约 {estimatedTokens} tokens</span>
          <span className="rk-uk-meta-sep">·</span>
          <span>已识别 {linkCount} 条 [[双链]]</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" className="rk-btn" disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="rk-btn-solid"
            disabled={busy}
            onClick={() =>
              void onSave({
                title: title.trim() || initialTitle,
                summary: summary.trim(),
                section,
                content,
              })
            }
          >
            {busy ? '保存中…' : `保存为 v${nextVersion}`}
          </button>
        </div>
      </div>
    </div>
  );
}
