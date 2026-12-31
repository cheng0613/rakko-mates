import { useMemo, useState } from 'react';
import {
  classifyWikiSection,
  type ProjectAssetContent,
  type ProjectAssetRecord,
  type WikiDiffResult,
  type WikiNeighborsResult,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSectionId,
  type WorkflowRecord,
} from '@rakko/contracts';
import type { GraphNeighborhoodSummary, PositionedGraphNode } from './graph-model.js';
import { KnowledgeIcons } from './icons.js';
import { MarkdownProse, parseCsvPreview } from './markdown-blocks.js';
import { WikiMarkdownEditor } from './WikiMarkdownEditor.js';

export type DocumentDetailTab = 'read' | 'edit' | 'history';

export interface DocumentDetailViewProps {
  vaultTitle: string;
  storageOriginLabel: string;
  readonly?: boolean;
  canBackHistory: boolean;
  page: WikiPageRecord | null;
  asset: ProjectAssetRecord | null;
  assetContent: ProjectAssetContent | null;
  assetCompiled: boolean;
  allPages: WikiPageRecord[];
  workflows: WorkflowRecord[];
  neighborhood: GraphNeighborhoodSummary | null;
  neighborsResult: WikiNeighborsResult | null;
  revisions: WikiRevisionRecord[];
  activeDiff: WikiDiffResult | null;
  initialTab?: DocumentDetailTab;
  busy?: boolean;
  onToggleSidebar?: () => void;
  onBack: () => void;
  onNavigateWikiPath: (path: string) => void;
  onNavigateAssetUri: (uri: string) => void;
  onSaveWiki: (draft: {
    title: string;
    summary: string;
    section: WikiSectionId;
    content: string;
  }) => Promise<void>;
  onDeleteWiki: () => Promise<void>;
  onIngestAsset: (asset: ProjectAssetRecord) => Promise<void>;
  onLoadDiff: (fromVersion: number, toVersion: number) => Promise<void>;
  onRevertVersion: (targetVersion: number) => Promise<void>;
  onToggleSopPin?: (workflowId: string, nodeId: string, wikiPath: string, nextAction: 'promote' | 'demote') => Promise<void>;
  onInsertMention?: (path: string) => void;
  onNotice?: (msg: string) => void;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimeShort(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ms).toLocaleDateString();
}

/** Cindy Editorial Document & Immutable Raw Asset Detail Page (Read / Full-Bleed CodeMirror 6 Edit / History Diff). */
export function DocumentDetailView({
  vaultTitle,
  storageOriginLabel,
  readonly = false,
  canBackHistory,
  page,
  asset,
  assetContent,
  assetCompiled,
  allPages,
  workflows,
  neighborhood,
  neighborsResult,
  revisions,
  activeDiff,
  initialTab = 'read',
  busy = false,
  onToggleSidebar,
  onBack,
  onNavigateWikiPath,
  onNavigateAssetUri,
  onSaveWiki,
  onDeleteWiki,
  onIngestAsset,
  onLoadDiff,
  onRevertVersion,
  onToggleSopPin,
  onInsertMention,
  onNotice,
}: DocumentDetailViewProps) {
  const isRaw = !page && Boolean(asset);
  const [tab, setTab] = useState<DocumentDetailTab>(isRaw || readonly ? 'read' : initialTab);
  const [railOpen, setRailOpen] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);
  const [showAgentJson, setShowAgentJson] = useState(false);

  const effectiveTab: DocumentDetailTab = isRaw || readonly ? 'read' : tab;
  const displayPath = page ? page.path : asset ? `raw/${asset.name}` : '';
  const displayTitle = page ? page.title : asset?.name ?? '';
  const estimatedTokens = useMemo(() => {
    const len = page ? (page.content ?? '').length : assetContent?.textContent?.length ?? asset?.sizeBytes ?? 0;
    return Math.max(10, Math.ceil(len / 4));
  }, [page, assetContent, asset]);

  const rawKind = useMemo<'csv' | 'image' | 'pdf' | 'text'>(() => {
    if (!asset) return 'text';
    const lower = asset.name.toLowerCase();
    if (lower.endsWith('.csv') || asset.mimeType.includes('csv')) return 'csv';
    if (asset.kind === 'image' || asset.mimeType.startsWith('image/')) return 'image';
    if (lower.endsWith('.pdf') || asset.mimeType.includes('pdf')) return 'pdf';
    return 'text';
  }, [asset]);

  const csvData = useMemo(() => {
    if (rawKind !== 'csv' || !assetContent?.textContent) return null;
    return parseCsvPreview(assetContent.textContent, 25);
  }, [rawKind, assetContent]);

  const sopBindings = useMemo(() => {
    if (!page) return [];
    const targetLower = page.path.toLowerCase();
    const out: Array<{ workflowId: string; workflowName: string; nodeId: string; nodeLabel: string; pinned: boolean }> = [];
    for (const wf of workflows) {
      const pinnedSet = new Set(
        (wf.definition.contextPolicy?.pinnedWikiPaths ?? []).map((p) => p.trim().toLowerCase()),
      );
      for (const n of wf.definition.nodes) {
        const cfg = (n.config ?? {}) as Record<string, unknown>;
        const ctxCfg = (cfg.contextConfig ?? {}) as Record<string, unknown>;
        const reads = Array.isArray(ctxCfg.readWikiPaths)
          ? ctxCfg.readWikiPaths.map((p) => String(p).trim().toLowerCase())
          : [];
        const isPinned = pinnedSet.has(targetLower) || pinnedSet.has(targetLower.replace(/^wiki\//, ''));
        const isRead = reads.some((r) => r === targetLower || `wiki/${r}` === targetLower);
        if (isPinned || isRead) {
          out.push({
            workflowId: wf.id,
            workflowName: wf.name,
            nodeId: n.id,
            nodeLabel: n.label || n.id,
            pinned: isPinned,
          });
        }
      }
    }
    return out;
  }, [page, workflows]);

  const handleDownloadAsset = () => {
    if (!asset || !assetContent) return;
    let blob: Blob;
    if (assetContent.dataBase64) {
      const bin = atob(assetContent.dataBase64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      blob = new Blob([arr], { type: asset.mimeType || 'application/octet-stream' });
    } else {
      blob = new Blob([assetContent.textContent ?? ''], { type: asset.mimeType || 'text/plain;charset=utf-8' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = asset.name;
    a.click();
    URL.revokeObjectURL(url);
    onNotice?.(`已下载原件 ${asset.name}`);
  };

  const handleCopyPath = () => {
    const token = `@${displayPath}`;
    void navigator.clipboard?.writeText(token).catch(() => {});
    onNotice?.(`已复制引用：${token}`);
    setMoreOpen(false);
  };

  const handleClickWikiLink = (target: string) => {
    const clean = target.trim().replace(/^\/+/, '');
    if (clean.startsWith('raw/')) {
      const matchedRaw = neighborhood?.rawSourceNodes.find((r) => r.label === clean.slice(4) || r.path === clean);
      if (matchedRaw?.assetUri) {
        onNavigateAssetUri(matchedRaw.assetUri);
        return;
      }
    }
    const exact = allPages.find(
      (p) =>
        p.path.toLowerCase() === clean.toLowerCase() ||
        p.path.toLowerCase() === `wiki/${clean.toLowerCase()}` ||
        p.path.toLowerCase() === `wiki/${clean.toLowerCase()}.md` ||
        p.path.toLowerCase() === `${clean.toLowerCase()}.md`,
    );
    if (exact) {
      onNavigateWikiPath(exact.path);
    } else {
      onNotice?.(`页面 [[${clean}]] 尚未创建`);
    }
  };

  const renderGraphLinkButton = (n: PositionedGraphNode, subtitle: string) => (
    <button
      key={`${subtitle}-${n.id}`}
      type="button"
      className="rk-uk-rail-row"
      onClick={() => {
        if (n.kind === 'wiki_page' && n.path) onNavigateWikiPath(n.path);
        else if (n.kind === 'raw_asset' && n.assetUri) onNavigateAssetUri(n.assetUri);
      }}
    >
      <div className="rk-truncate" style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
        <span className="rk-truncate" style={{ fontSize: 12.5, fontWeight: 500 }}>
          {n.label}
        </span>
        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{subtitle}</span>
      </div>
      <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>{KnowledgeIcons.chevR!()}</span>
    </button>
  );

  return (
    <div className="rk-doc-shell">
      {/* 44px Cindy Topbar */}
      <header className="rk-kh-topbar">
        <div className="rk-doc-breadcrumb">
          {onToggleSidebar && (
            <button
              type="button"
              className="rk-icon-btn"
              title="展开/收起左侧空间栏"
              onClick={onToggleSidebar}
            >
              {KnowledgeIcons.sidebar!()}
            </button>
          )}
          <button type="button" className="rk-doc-crumb-btn" onClick={onBack}>
            {KnowledgeIcons.back!()}
            <span>{canBackHistory ? '返回上一页' : vaultTitle}</span>
          </button>
          <span className="rk-uk-meta-sep">/</span>
          <span className="font-mono rk-truncate" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
            {displayPath}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {!isRaw && (
            <div className="rk-uk-pill-seg">
              <button
                type="button"
                className={`rk-uk-pill-seg-btn${effectiveTab === 'read' ? ' active' : ''}`}
                onClick={() => setTab('read')}
              >
                阅读
              </button>
              {!readonly && (
                <button
                  type="button"
                  className={`rk-uk-pill-seg-btn${effectiveTab === 'edit' ? ' active' : ''}`}
                  onClick={() => setTab('edit')}
                >
                  编辑
                </button>
              )}
              <button
                type="button"
                className={`rk-uk-pill-seg-btn${effectiveTab === 'history' ? ' active' : ''}`}
                onClick={() => {
                  setTab('history');
                  if (revisions.length >= 2) {
                    void onLoadDiff(revisions[1]!.version, revisions[0]!.version);
                  }
                }}
              >
                历史 · v{page?.version ?? 1}
              </button>
            </div>
          )}

          <div className="rk-uk-menu-wrap">
            <button
              type="button"
              className="rk-icon-btn"
              title="页面更多操作"
              onClick={() => setMoreOpen((v) => !v)}
            >
              {KnowledgeIcons.more!()}
            </button>
            {moreOpen && (
              <div className="rk-uk-menu-pop">
                <button type="button" className="rk-uk-menu-item" onClick={handleCopyPath}>
                  <span className="rk-uk-menu-item-l">
                    {KnowledgeIcons.copy!()} 复制 @path 引用
                  </span>
                </button>
                {!isRaw && !readonly && (
                  <>
                    <button
                      type="button"
                      className="rk-uk-menu-item"
                      onClick={() => {
                        setMoreOpen(false);
                        setTab('edit');
                      }}
                    >
                      <span className="rk-uk-menu-item-l">
                        {KnowledgeIcons.file!()} 全屏编辑正文与摘要
                      </span>
                    </button>
                    <div className="rk-uk-menu-div" />
                    <button
                      type="button"
                      className="rk-uk-menu-item danger"
                      disabled={busy}
                      onClick={() => {
                        setMoreOpen(false);
                        void onDeleteWiki();
                      }}
                    >
                      <span className="rk-uk-menu-item-l">
                        {KnowledgeIcons.trash!()} 删除此知识页
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {effectiveTab !== 'edit' && (
            <button
              type="button"
              className={`rk-icon-btn${railOpen ? ' active' : ''}`}
              title="切换右侧知识关联栏"
              onClick={() => setRailOpen((v) => !v)}
            >
              {KnowledgeIcons.panel!()}
            </button>
          )}
        </div>
      </header>

      {/* FULL-BLEED CODEMIRROR 6 EDITOR STUDIO */}
      {effectiveTab === 'edit' && page ? (
        <WikiMarkdownEditor
          key={`${page.id}-v${page.version}`}
          initialTitle={page.title}
          initialSummary={page.summary}
          initialSection={classifyWikiSection(page.path)}
          initialContent={page.content}
          currentPath={page.path}
          nextVersion={page.version + 1}
          allPages={allPages}
          busy={busy}
          onCancel={() => setTab('read')}
          onSave={async (draft) => {
            await onSaveWiki(draft);
            setTab('read');
          }}
          onNavigateWikiLink={handleClickWikiLink}
        />
      ) : (
        <div className="rk-doc-layout">
          <div className="rk-doc-main">
            <div className="rk-doc-article">
              <div>
                <h1 className="rk-doc-h1">{displayTitle}</h1>
                <div className="rk-uk-meta-line" style={{ marginTop: 8 }}>
                  <span>{isRaw ? '不可变原典' : `v${page?.version ?? 1}`}</span>
                  <span className="rk-uk-meta-sep">·</span>
                  <span>
                    {page?.updatedByTeammate ? `@${page.updatedByTeammate}` : page?.updatedBy || '已归档'} 更新于{' '}
                    {formatTimeShort(page?.updatedAtMs ?? asset?.updatedAtMs ?? Date.now())}
                  </span>
                  <span className="rk-uk-meta-sep">·</span>
                  <span className="tabular-nums">约 {estimatedTokens.toLocaleString()} tokens</span>
                  <span className="rk-uk-meta-sep">·</span>
                  <span>
                    {vaultTitle}（{storageOriginLabel}）
                  </span>
                </div>
              </div>

              {effectiveTab === 'history' && page ? (
                <>
                  {activeDiff && (
                    <div className="rk-c-section">
                      <div className="rk-c-section-head">
                        <span className="rk-c-section-label">
                          版本 Diff（v{activeDiff.fromVersion} → v{activeDiff.toVersion}）
                        </span>
                        {!readonly && (
                          <button
                            type="button"
                            className="rk-btn"
                            disabled={busy}
                            onClick={() => void onRevertVersion(activeDiff.fromVersion)}
                          >
                            回滚至 v{activeDiff.fromVersion}
                          </button>
                        )}
                      </div>
                      <div className="rk-diff-box font-mono">
                        {activeDiff.lines.slice(0, 120).map((l, idx) => (
                          <div
                            key={idx}
                            className={`rk-diff-line ${l.kind === 'add' ? 'add' : l.kind === 'remove' ? 'del' : 'ctx'}`}
                          >
                            {l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' '} {l.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">修订时间线（{revisions.length}）</span>
                    </div>
                    <div className="rk-c-card">
                      {revisions.length === 0 ? (
                        <div className="rk-c-row">
                          <span className="rk-c-row-desc">暂无历史修订记录。</span>
                        </div>
                      ) : (
                        revisions.map((r, idx) => (
                          <div key={r.id} className="rk-c-row">
                            <div className="rk-c-row-main">
                              <div className="rk-c-row-title-line">
                                <span className="rk-badge font-mono">v{r.version}</span>
                                <span className="rk-c-row-title">{r.commitMessage || r.title}</span>
                              </div>
                              <span className="rk-uk-meta-line">
                                {r.teammateSlug ? `@${r.teammateSlug}` : r.actor}
                                <span className="rk-uk-meta-sep">·</span>
                                {formatTimeShort(r.createdAtMs)}
                              </span>
                            </div>
                            <div className="rk-c-row-right">
                              {idx < revisions.length - 1 && (
                                <button
                                  type="button"
                                  className="rk-btn-ghost-sm"
                                  onClick={() => void onLoadDiff(revisions[idx + 1]!.version, r.version)}
                                >
                                  看 Diff
                                </button>
                              )}
                              {!readonly && r.version !== page.version && (
                                <button
                                  type="button"
                                  className="rk-btn-ghost-sm"
                                  disabled={busy}
                                  onClick={() => void onRevertVersion(r.version)}
                                >
                                  回滚
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* L1 Summary Callout / Raw Banner */}
                  <div className="rk-doc-summary-callout">
                    <div className="rk-doc-summary-head">
                      <span>{isRaw ? '不可变原典（AI 硬只读）' : 'L1 核心摘要（人机共用）'}</span>
                      {isRaw && asset ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {assetCompiled && <span className="rk-badge-ok">已编译</span>}
                          {!readonly && (
                            <button
                              type="button"
                              className={assetCompiled ? 'rk-btn-ghost-sm' : 'rk-btn-solid'}
                              disabled={busy}
                              onClick={() => void onIngestAsset(asset)}
                            >
                              {KnowledgeIcons.refresh!()} {assetCompiled ? '重新编译' : '一键 Ingest 编译'}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          {!readonly && (
                            <button type="button" className="rk-btn-ghost-sm" onClick={() => setTab('edit')}>
                              全屏编辑
                            </button>
                          )}
                          {onInsertMention && page && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => onInsertMention(page.path)}
                            >
                              引用到对话
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-description)', lineHeight: 1.6 }}>
                      {isRaw
                        ? `${asset?.name}（${formatBytes(asset?.sizeBytes ?? 0)} · ${asset?.mimeType || 'application/octet-stream'}）。归档原件仅供溯源与编译，AI 绝不可修改。`
                        : page?.summary || '暂无一句话摘要，点击「全屏编辑」补充 L1 摘要。'}
                    </div>
                  </div>

                  {/* Differentiated Raw Asset Preview */}
                  {isRaw && asset && (
                    <>
                      {rawKind === 'csv' && csvData ? (
                        <div className="rk-c-section">
                          <div className="rk-c-section-head">
                            <span className="rk-c-section-label">
                              CSV 表格预览（前 {csvData.rows.length} 行 · 只读）
                            </span>
                            <button type="button" className="rk-btn" onClick={handleDownloadAsset}>
                              {KnowledgeIcons.download!()} 下载原件
                            </button>
                          </div>
                          <div className="rk-doc-table-wrap">
                            <table className="rk-doc-table tabular-nums">
                              <thead>
                                <tr>
                                  {csvData.headers.map((h, idx) => (
                                    <th key={idx} className="font-mono">
                                      {h}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {csvData.rows.map((r, ri) => (
                                  <tr key={ri}>
                                    {csvData.headers.map((_, ci) => (
                                      <td key={ci} className="font-mono">
                                        {r[ci] ?? ''}
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      ) : rawKind === 'image' && assetContent?.dataBase64 ? (
                        <div className="rk-c-section">
                          <div className="rk-c-section-head">
                            <span className="rk-c-section-label">
                              图片原典直览（{formatBytes(asset.sizeBytes)}）
                            </span>
                            <button type="button" className="rk-btn" onClick={handleDownloadAsset}>
                              {KnowledgeIcons.download!()} 下载原图
                            </button>
                          </div>
                          <div className="rk-doc-img-frame">
                            <img
                              src={`data:${asset.mimeType};base64,${assetContent.dataBase64}`}
                              alt={asset.name}
                              style={{ maxWidth: '100%', borderRadius: 'var(--radius-sm)' }}
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="rk-doc-pdf-bar">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                            {KnowledgeIcons.file!()}
                            <div className="rk-truncate">
                              <div className="rk-truncate" style={{ fontSize: 13, fontWeight: 500 }}>
                                {asset.name}
                              </div>
                              <div className="rk-uk-meta-line tabular-nums">
                                <span>{asset.mimeType}</span>
                                <span className="rk-uk-meta-sep">·</span>
                                <span>{formatBytes(asset.sizeBytes)}</span>
                              </div>
                            </div>
                          </div>
                          <button type="button" className="rk-btn" onClick={handleDownloadAsset}>
                            {KnowledgeIcons.download!()} 下载原件
                          </button>
                        </div>
                      )}

                      {assetContent?.textContent && rawKind !== 'csv' && (
                        <MarkdownProse markdown={assetContent.textContent} onWikiLinkClick={handleClickWikiLink} />
                      )}
                    </>
                  )}

                  {/* Wiki Markdown Editorial Body */}
                  {page && <MarkdownProse markdown={page.content} onWikiLinkClick={handleClickWikiLink} />}
                </>
              )}
            </div>
          </div>

          {/* Collapsible 296px Context & Relation Rail */}
          {railOpen && (
            <aside className="rk-doc-rail" aria-label="文档知识关联栏">
              {(neighborhood?.rawSourceNodes.length ?? 0) > 0 && (
                <div className="rk-uk-rail-sec">
                  <div className="rk-uk-rail-title">
                    <span>来源原典（溯源）</span>
                    <span className="tabular-nums">{neighborhood!.rawSourceNodes.length}</span>
                  </div>
                  {neighborhood!.rawSourceNodes.map((r) => renderGraphLinkButton(r, 'raw/ 原件'))}
                </div>
              )}

              <div className="rk-uk-rail-sec">
                <div className="rk-uk-rail-title">
                  <span>双向关联（1-hop）</span>
                  <span className="tabular-nums">
                    {(neighborhood?.outboundNodes.length ?? 0) +
                      (neighborhood?.backlinkNodes.length ?? 0) +
                      (neighborhood?.compiledTargetNodes.length ?? 0)}
                  </span>
                </div>
                {neighborhood?.outboundNodes.map((o) => renderGraphLinkButton(o, '本文引用 →'))}
                {neighborhood?.backlinkNodes.map((b) => renderGraphLinkButton(b, '← 反向引用'))}
                {neighborhood?.compiledTargetNodes.map((c) => renderGraphLinkButton(c, '← 由此编译'))}
                {(neighborhood?.outboundNodes.length ?? 0) +
                  (neighborhood?.backlinkNodes.length ?? 0) +
                  (neighborhood?.compiledTargetNodes.length ?? 0) ===
                  0 && (
                  <span className="rk-uk-meta-line">
                    {isRaw ? '尚未编译，点击左侧「一键 Ingest 编译」。' : '暂无双向关联，可在正文插入 [[wikilink]]。'}
                  </span>
                )}
              </div>

              {!isRaw && sopBindings.length > 0 && (
                <div className="rk-uk-rail-sec">
                  <div className="rk-uk-rail-title">
                    <span>下游 SOP 节点消费</span>
                    <span style={{ fontWeight: 400 }}>{onToggleSopPin ? '点击切换' : ''}</span>
                  </div>
                  {sopBindings.map((b) => (
                    <button
                      key={`${b.workflowId}-${b.nodeId}`}
                      type="button"
                      className="rk-uk-rail-row"
                      disabled={!onToggleSopPin || busy}
                      onClick={() =>
                        page &&
                        void onToggleSopPin?.(b.workflowId, b.nodeId, page.path, b.pinned ? 'demote' : 'promote')
                      }
                    >
                      <span className="rk-truncate" style={{ fontSize: 12 }}>
                        {b.nodeLabel}
                      </span>
                      <span className={b.pinned ? 'rk-badge-accent' : 'rk-badge'}>
                        {b.pinned ? '必读全文' : '按需摘要'}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className="rk-uk-rail-sec">
                <div className="rk-uk-rail-title">
                  <span>Agent 实际上下文</span>
                  <button
                    type="button"
                    className="rk-btn-ghost-sm"
                    onClick={() => setShowAgentJson((v) => !v)}
                  >
                    {showAgentJson ? '收起' : '预览'}
                  </button>
                </div>
                {showAgentJson && neighborsResult ? (
                  <pre className="rk-uk-rail-json font-mono">
                    {JSON.stringify(
                      {
                        tool: 'wiki_neighbors',
                        targetPath: neighborsResult.targetPath,
                        summary: neighborsResult.targetSummary.slice(0, 80),
                        outbound: neighborsResult.outbound.map((x) => x.path),
                        backlinks: neighborsResult.backlinks.map((x) => x.path),
                      },
                      null,
                      2,
                    )}
                  </pre>
                ) : (
                  <span className="rk-uk-meta-line">
                    节点按预算分级注入，运行期 Agent 可调 wiki_neighbors 探索 1-hop 邻接。
                  </span>
                )}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
