import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  classifyWikiSection,
  type KnowledgeVaultRecord,
  type ProjectAssetRecord,
  type WikiGraphSnapshot,
  type WikiIngestResult,
  type WikiPageRecord,
  type WorkflowRecord,
} from '@rakko/contracts';
import { computeNodeNeighborhood, computeSopNodeContextSummary, mergeGraphWithWorkflows } from './graph-model.js';
import { KnowledgeIcons } from './icons.js';
import { MarkdownProse } from './markdown-blocks.js';

export interface SessionWikiHitEntry {
  id: string;
  path: string;
  action: string;
  timeLabel: string;
  detail: string;
}

export interface ProjectKnowledgeRailProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  pages: WikiPageRecord[];
  workflows?: WorkflowRecord[];
  sessionHits?: SessionWikiHitEntry[];
  initialIngestOpenNonce?: number;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  invokeWorkflowRpc?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onPagesChanged: (pages: WikiPageRecord[]) => void;
  onWorkflowsChanged?: (workflows: WorkflowRecord[]) => void;
  onInsertMention?: (path: string) => void;
  onExpandFull: (opts?: { view?: 'workflow' | 'tiers' | 'graph'; path?: string; assetUri?: string; edit?: boolean }) => void;
  onNotify: (msg: string) => void;
}

type RailTab = 'list' | 'hits' | 'hop';

/**
 * 360px Cindy Project Session Copilot Rail (B2.10-3 · @rakko/ui-knowledge).
 * Replaces the legacy split panel with Live Context status, inline + quick ingest,
 * single-pane drilldown detail, 1-click @mention, in-place Pinned toggle, session hits & 1-hop chain.
 */
export function ProjectKnowledgeRail({
  connected,
  projectId,
  projectName,
  pages,
  workflows = [],
  sessionHits = [],
  initialIngestOpenNonce = 0,
  invokeKmRpc,
  invokeWorkflowRpc,
  onPagesChanged,
  onWorkflowsChanged,
  onInsertMention,
  onExpandFull,
  onNotify,
}: ProjectKnowledgeRailProps) {
  const [subTab, setSubTab] = useState<RailTab>('list');
  const [drillPath, setDrillPath] = useState<string>('');
  const [drillContent, setDrillContent] = useState<string>('');
  const [loadingDrill, setLoadingDrill] = useState(false);
  const [centerPath, setCenterPath] = useState<string>('');

  const [assets, setAssets] = useState<ProjectAssetRecord[]>([]);
  const [graphSnapshot, setGraphSnapshot] = useState<WikiGraphSnapshot | null>(null);
  const [mountVaults, setMountVaults] = useState<KnowledgeVaultRecord[]>([]);
  const [mountOpen, setMountOpen] = useState(false);

  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestTitle, setIngestTitle] = useState('');
  const [ingestBody, setIngestBody] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialIngestOpenNonce > 0) setIngestOpen(true);
  }, [initialIngestOpenNonce]);

  const refreshRailData = useCallback(async () => {
    if (!connected || !projectId) return;
    const [asts, snap, vaults] = await Promise.all([
      invokeKmRpc<ProjectAssetRecord[]>('assetList', { projectId, limit: 80 }).catch(() => []),
      invokeKmRpc<WikiGraphSnapshot>('wikiGetGraphSnapshot', { projectId }).catch(() => null),
      invokeKmRpc<KnowledgeVaultRecord[]>('vaultList').catch(() => []),
    ]);
    setAssets(asts);
    setGraphSnapshot(snap);
    setMountVaults(vaults.filter((v) => v.scope === 'team' || v.scope === 'personal'));
  }, [connected, projectId, invokeKmRpc]);

  useEffect(() => {
    setDrillPath('');
    setCenterPath('');
    void refreshRailData();
  }, [refreshRailData]);

  const l1Pages = useMemo(() => {
    const nonMeta = pages.filter((p) => {
      const sec = classifyWikiSection(p.path);
      return sec !== 'schema' && sec !== 'navigation';
    });
    return nonMeta.length > 0 ? nonMeta : pages;
  }, [pages]);

  useEffect(() => {
    if (!centerPath && l1Pages[0]) {
      setCenterPath(l1Pages[0].path);
    } else if (centerPath && !pages.some((p) => p.path === centerPath)) {
      setCenterPath(l1Pages[0]?.path ?? '');
    }
  }, [l1Pages, pages, centerPath]);

  useEffect(() => {
    if (!connected || !projectId || !drillPath) {
      setDrillContent('');
      return;
    }
    let cancelled = false;
    setLoadingDrill(true);
    void invokeKmRpc<WikiPageRecord | null>('wikiRead', { projectId, path: drillPath })
      .then((res) => {
        if (!cancelled) setDrillContent(res?.content ?? '');
      })
      .catch(() => {
        if (!cancelled) setDrillContent('');
      })
      .finally(() => {
        if (!cancelled) setLoadingDrill(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connected, projectId, drillPath, invokeKmRpc]);

  const activeWorkflow = workflows[0] ?? null;
  const activeSopNode = activeWorkflow?.definition.nodes[0] ?? null;
  const sopProjection = useMemo(
    () => (activeWorkflow && activeSopNode ? computeSopNodeContextSummary(activeWorkflow, activeSopNode, pages) : null),
    [activeWorkflow, activeSopNode, pages],
  );
  const pinnedPathSet = useMemo(() => {
    const set = new Set<string>();
    for (const p of activeWorkflow?.definition.contextPolicy?.pinnedWikiPaths ?? []) {
      set.add(p.trim().toLowerCase());
    }
    return set;
  }, [activeWorkflow]);

  const mergedGraph = useMemo(
    () => mergeGraphWithWorkflows(graphSnapshot, workflows, { hideMetaPages: true }),
    [graphSnapshot, workflows],
  );
  const centerNeighborhood = useMemo(
    () => (centerPath ? computeNodeNeighborhood(mergedGraph, `wiki:${centerPath}`) : null),
    [mergedGraph, centerPath],
  );
  const backlinkCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of mergedGraph.edges) {
      if (e.kind === 'wikilink' && e.target.startsWith('wiki:')) {
        const key = e.target.slice(5);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [mergedGraph.edges]);

  const compiledAssetUris = useMemo(() => {
    const s = new Set<string>();
    for (const p of pages) {
      for (const u of p.sourceAssetUris) s.add(u);
    }
    return s;
  }, [pages]);
  const pendingRawAssets = useMemo(
    () => assets.filter((a) => !compiledAssetUris.has(a.uri)),
    [assets, compiledAssetUris],
  );
  const mountedRefVaults = useMemo(
    () => mountVaults.filter((v) => v.mountedProjectIds.includes(projectId)),
    [mountVaults, projectId],
  );

  const isPathPinned = (wikiPath: string): boolean => {
    const lower = wikiPath.toLowerCase();
    return pinnedPathSet.has(lower) || pinnedPathSet.has(lower.replace(/^wiki\//, ''));
  };

  const handleTogglePinPath = async (wikiPath: string) => {
    if (!activeWorkflow || !invokeWorkflowRpc) {
      onNotify('当前项目尚未绑定 SOP 流程，可先生成 SOP 后配置必读策略');
      return;
    }
    const def = structuredClone(activeWorkflow.definition);
    const pinned = new Set(def.contextPolicy?.pinnedWikiPaths ?? []);
    const currentlyPinned = isPathPinned(wikiPath);
    if (currentlyPinned) {
      pinned.delete(wikiPath);
      pinned.delete(wikiPath.replace(/^wiki\//, ''));
    } else {
      pinned.add(wikiPath);
    }
    def.contextPolicy = {
      snapshotMode: def.contextPolicy?.snapshotMode ?? 'live_latest',
      maxContextTokens: def.contextPolicy?.maxContextTokens ?? 6000,
      autoSnapshotOnComplete: def.contextPolicy?.autoSnapshotOnComplete ?? true,
      pinnedWikiPaths: [...pinned],
    };
    setBusy(true);
    try {
      await invokeWorkflowRpc('saveWorkflow', {
        workflowId: activeWorkflow.id,
        slug: activeWorkflow.slug,
        name: activeWorkflow.name,
        projectId: activeWorkflow.projectId ?? projectId,
        definition: def,
      });
      if (onWorkflowsChanged) {
        const refreshed = await invokeWorkflowRpc<WorkflowRecord[]>('listWorkflows', { projectId }).catch(
          () => workflows,
        );
        onWorkflowsChanged(refreshed);
      }
      onNotify(currentlyPinned ? `已将 ${wikiPath} 切为按需摘要` : `已将 ${wikiPath} 设为必读全文`);
    } catch (err) {
      onNotify(`更新必读策略失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMountVault = async (vault: KnowledgeVaultRecord) => {
    const mounted = vault.mountedProjectIds.includes(projectId);
    const nextIds = mounted
      ? vault.mountedProjectIds.filter((id) => id !== projectId)
      : [...vault.mountedProjectIds, projectId];
    setBusy(true);
    try {
      const updated = await invokeKmRpc<KnowledgeVaultRecord>('vaultUpdate', {
        vaultId: vault.id,
        mountedProjectIds: nextIds,
      });
      setMountVaults((prev) => prev.map((v) => (v.id === updated.id ? { ...v, mountedProjectIds: updated.mountedProjectIds } : v)));
      onNotify(mounted ? `已卸载参考库「${vault.title}」` : `已只读挂载「${vault.title}」到本项目`);
    } catch (err) {
      onNotify(`挂载失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleIngestAsset = async (asset: ProjectAssetRecord) => {
    setBusy(true);
    try {
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      const updated = await invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => pages);
      onPagesChanged(updated);
      await refreshRailData();
      onNotify(`已编译 raw/${asset.name} → ${res.sourcePagePath}`);
    } catch (err) {
      onNotify(`编译失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleQuickIngest = async () => {
    const content = ingestBody.trim();
    if (!connected || !projectId || !content) return;
    const rawName = ingestTitle.trim() || `note-${new Date().toISOString().slice(0, 10)}.md`;
    const fileName = /\.[a-z0-9]+$/i.test(rawName) ? rawName : `${rawName}.md`;
    setBusy(true);
    try {
      const asset = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
        projectId,
        name: fileName,
        kind: 'document',
        mimeType: 'text/markdown',
        textContent: content,
        tags: ['raw_context', 'quick_ingest'],
        indexInKb: true,
      });
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      const updated = await invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => pages);
      onPagesChanged(updated);
      await refreshRailData();
      setIngestTitle('');
      setIngestBody('');
      setIngestOpen(false);
      setDrillPath(res.sourcePagePath);
      onNotify(`已归档并编译至 ${res.sourcePagePath}`);
    } catch (err) {
      onNotify(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadFile = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !connected) return;
    setBusy(true);
    try {
      const isText =
        file.type.startsWith('text/') || /\.(md|txt|json|yaml|yml|csv|sql|ts|js|py)$/i.test(file.name);
      let asset: ProjectAssetRecord;
      if (isText) {
        asset = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
          projectId,
          name: file.name,
          kind: 'document',
          mimeType: file.type || 'text/plain',
          textContent: await file.text(),
          indexInKb: true,
        });
      } else {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
        asset = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
          projectId,
          name: file.name,
          kind: file.type.startsWith('image/') ? 'image' : 'file',
          mimeType: file.type || 'application/octet-stream',
          dataBase64: btoa(bin),
        });
      }
      await refreshRailData();
      setIngestOpen(false);
      onNotify(`已归档原典 raw/${asset.name}`);
    } catch (err) {
      onNotify(`上传失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const drillPage = drillPath ? pages.find((p) => p.path === drillPath) ?? null : null;
  const centerPage = centerPath ? pages.find((p) => p.path === centerPath) ?? null : null;
  const totalEstTokens = useMemo(
    () =>
      sopProjection
        ? sopProjection.estimatedTokensTiered
        : pages.reduce((acc, p) => acc + Math.ceil((p.summary?.length || 120) / 4), 0),
    [sopProjection, pages],
  );

  return (
    <div className="rk-kr-shell">
      {/* Compact Header Action Strip */}
      <div className="rk-kr-head">
        <span className="rk-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
          {projectName} · 知识参考架
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            className={`rk-icon-btn${ingestOpen ? ' active' : ''}`}
            title="快速入库资料到 raw/"
            onClick={() => setIngestOpen((v) => !v)}
          >
            {KnowledgeIcons.plus!()}
          </button>
          <button
            type="button"
            className="rk-icon-btn"
            title="全屏打开知识库总书房"
            onClick={() => onExpandFull()}
          >
            {KnowledgeIcons.ext!()}
          </button>
        </div>
      </div>

      {/* Inline Quick Ingest Drawer */}
      {ingestOpen && (
        <div className="rk-kr-card">
          <div className="rk-kr-ctx-body">
            <div className="rk-kr-item-head">
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>快速投入原典（raw/）</span>
              <button type="button" className="rk-icon-btn" onClick={() => setIngestOpen(false)}>
                {KnowledgeIcons.x!()}
              </button>
            </div>
            <input
              className="rk-field"
              style={{ height: 30, fontSize: 12 }}
              placeholder="文件名，例如：需求补充.md"
              value={ingestTitle}
              onChange={(e) => setIngestTitle(e.target.value)}
            />
            <textarea
              className="rk-kr-ta"
              rows={3}
              placeholder="粘贴会议纪要、PRD 节选或接口约束，自动归档 raw/ 并编译摘要…"
              value={ingestBody}
              onChange={(e) => setIngestBody(e.target.value)}
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={(e) => void handleUploadFile(e)} />
              <button
                type="button"
                className="rk-kr-action"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                {KnowledgeIcons.upload!()} 上传文件
              </button>
              <button
                type="button"
                className="rk-btn-solid"
                style={{ height: 26, fontSize: 12, padding: '0 10px' }}
                disabled={busy || !ingestBody.trim()}
                onClick={() => void handleQuickIngest()}
              >
                {busy ? '编译中…' : '写入并编译'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Always-on Live Context Status Card */}
      <div className="rk-kr-card">
        <div className="rk-kr-ctx-body">
          <div className="rk-kr-item-head">
            <span style={{ fontSize: 12.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="rk-uk-dot ok" />
              本轮生效上下文
            </span>
            <span className="rk-uk-meta-line tabular-nums" style={{ fontSize: 11.5 }}>
              {totalEstTokens >= 1000 ? `${(totalEstTokens / 1000).toFixed(1)}k` : totalEstTokens} /{' '}
              {((sopProjection?.budgetTokens ?? 6000) / 1000).toFixed(0)}k tok
            </span>
          </div>
          <div className="rk-uk-meta-line tabular-nums" style={{ fontSize: 11.5 }}>
            <span>{sopProjection ? `${sopProjection.nodeLabel}` : '项目主控会话'}</span>
            <span className="rk-uk-meta-sep">·</span>
            <span>
              必读 {sopProjection?.pinnedPages.length ?? pinnedPathSet.size} · 页面 {pages.length}
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              paddingTop: 6,
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <span className="rk-uk-meta-line rk-truncate" style={{ fontSize: 11.5 }}>
              已挂载：{mountedRefVaults.map((v) => v.title).join('、') || '无外部参考库'}
            </span>
            <button
              type="button"
              className="rk-kr-action"
              onClick={() => setMountOpen((v) => !v)}
            >
              {mountOpen ? '完成' : '+ 挂载'}
            </button>
          </div>
          {mountOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 4 }}>
              {mountVaults.length === 0 ? (
                <span className="rk-uk-meta-line">暂无可挂载的个人/团队参考库</span>
              ) : (
                mountVaults.map((v) => {
                  const has = v.mountedProjectIds.includes(projectId);
                  return (
                    <button
                      key={v.id}
                      type="button"
                      className="rk-uk-rail-row"
                      style={{ padding: '6px 9px' }}
                      disabled={busy}
                      onClick={() => void handleToggleMountVault(v)}
                    >
                      <span className="rk-truncate" style={{ fontSize: 11.5 }}>
                        {v.title}（{v.scope === 'team' ? '团队' : '个人'}）
                      </span>
                      <span style={{ fontSize: 11, color: has ? 'var(--accent)' : 'var(--text-tertiary)' }}>
                        {has ? '已挂载' : '挂载'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>

      {/* Conditional 1-line Pending Raw Banner */}
      {pendingRawAssets.length > 0 && (
        <div className="rk-kr-card" style={{ padding: '9px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span className="rk-uk-meta-line" style={{ color: 'var(--text-primary)' }}>
            <span className="rk-uk-dot warn" />
            {pendingRawAssets.length} 份原典待编译
          </span>
          <button
            type="button"
            className="rk-kr-action primary"
            disabled={busy}
            onClick={() => void handleIngestAsset(pendingRawAssets[0]!)}
          >
            一键编译
          </button>
        </div>
      )}

      {/* 3 Compact Pill Sub-tabs */}
      <div className="rk-uk-pill-seg" style={{ width: '100%' }}>
        <button
          type="button"
          className={`rk-uk-pill-seg-btn${subTab === 'list' && !drillPage ? ' active' : ''}`}
          style={{ flex: 1 }}
          onClick={() => {
            setDrillPath('');
            setSubTab('list');
          }}
        >
          摘要
        </button>
        <button
          type="button"
          className={`rk-uk-pill-seg-btn${subTab === 'hits' && !drillPage ? ' active' : ''}`}
          style={{ flex: 1 }}
          onClick={() => {
            setDrillPath('');
            setSubTab('hits');
          }}
        >
          命中 ({sessionHits.length})
        </button>
        <button
          type="button"
          className={`rk-uk-pill-seg-btn${subTab === 'hop' && !drillPage ? ' active' : ''}`}
          style={{ flex: 1 }}
          onClick={() => {
            setDrillPath('');
            setSubTab('hop');
          }}
        >
          1 跳关系
        </button>
      </div>

      {/* Single-Pane Drilldown Detail View (No Cramped Split!) */}
      {drillPage ? (
        <div className="rk-kr-drill">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
            <button type="button" className="rk-btn-ghost-sm" onClick={() => setDrillPath('')}>
              {KnowledgeIcons.back!()} 返回
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              <button
                type="button"
                className={`rk-kr-action${isPathPinned(drillPage.path) ? ' pinned' : ''}`}
                disabled={busy}
                onClick={() => void handleTogglePinPath(drillPage.path)}
              >
                {isPathPinned(drillPage.path) ? '已必读' : '设必读'}
              </button>
              {onInsertMention && (
                <button
                  type="button"
                  className="rk-kr-action primary"
                  onClick={() => onInsertMention(drillPage.path)}
                >
                  @引用
                </button>
              )}
              <button
                type="button"
                className="rk-kr-action"
                onClick={() => onExpandFull({ view: 'tiers', path: drillPage.path })}
              >
                详情 {KnowledgeIcons.ext!()}
              </button>
            </div>
          </div>

          <div className="rk-kr-card">
            <div className="rk-kr-ctx-body">
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>{drillPage.title}</div>
              <div className="rk-uk-meta-line font-mono" style={{ fontSize: 11 }}>
                {drillPage.path} · v{drillPage.version}
              </div>
              {drillPage.summary && (
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--text-description)',
                    lineHeight: 1.55,
                    paddingTop: 6,
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  {drillPage.summary}
                </div>
              )}
            </div>
            <div className="rk-kr-drill-prose">
              {loadingDrill ? (
                <span className="rk-uk-meta-line">加载正文…</span>
              ) : (
                <MarkdownProse markdown={drillContent || drillPage.content} />
              )}
            </div>
          </div>
        </div>
      ) : subTab === 'list' ? (
        <>
          <div className="rk-kr-card">
            {l1Pages.length === 0 ? (
              <div className="rk-kr-item">
                <span className="rk-uk-meta-line">尚无编译摘要页，点右上角「+」投入首批资料。</span>
              </div>
            ) : (
              l1Pages.map((p) => {
                const pinned = isPathPinned(p.path);
                const blCount = backlinkCountMap.get(p.path) ?? 0;
                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    className="rk-kr-item clickable"
                    onClick={() => setDrillPath(p.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') setDrillPath(p.path);
                    }}
                  >
                    <div className="rk-kr-item-head">
                      <span className="rk-kr-item-title rk-truncate">{p.title}</span>
                      <span className="rk-uk-meta-line tabular-nums" style={{ fontSize: 11 }}>
                        {pinned ? '必读 · ' : ''}v{p.version}
                      </span>
                    </div>
                    {p.summary && <div className="rk-kr-item-sum">{p.summary}</div>}
                    <div className="rk-kr-item-foot">
                      <span className="rk-uk-meta-line tabular-nums" style={{ fontSize: 11 }}>
                        反链 {blCount}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                        <button
                          type="button"
                          className={`rk-kr-action${pinned ? ' pinned' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleTogglePinPath(p.path);
                          }}
                        >
                          {pinned ? '已必读' : '设必读'}
                        </button>
                        {onInsertMention && (
                          <button
                            type="button"
                            className="rk-kr-action primary"
                            onClick={(e) => {
                              e.stopPropagation();
                              onInsertMention(p.path);
                            }}
                          >
                            @引用
                          </button>
                        )}
                        <button
                          type="button"
                          className="rk-kr-action"
                          onClick={(e) => {
                            e.stopPropagation();
                            onExpandFull({ view: 'tiers', path: p.path });
                          }}
                        >
                          详情
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {assets.length > 0 && (
            <div className="rk-uk-rail-sec">
              <div className="rk-uk-rail-title">
                <span>不可变原典（raw/）</span>
                <span className="tabular-nums">{assets.length}</span>
              </div>
              <div className="rk-kr-card">
                {assets.slice(0, 12).map((a) => {
                  const compiled = compiledAssetUris.has(a.uri);
                  return (
                    <div
                      key={a.id}
                      role="button"
                      tabIndex={0}
                      className="rk-kr-item clickable"
                      style={{ padding: '9px 12px' }}
                      onClick={() => onExpandFull({ view: 'tiers', assetUri: a.uri })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') onExpandFull({ view: 'tiers', assetUri: a.uri });
                      }}
                    >
                      <div className="rk-kr-item-head">
                        <span className="font-mono rk-truncate" style={{ fontSize: 11.5 }}>
                          {a.name}
                        </span>
                        {compiled ? (
                          <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                            已编译
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="rk-kr-action primary"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleIngestAsset(a);
                            }}
                          >
                            编译
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      ) : subTab === 'hits' ? (
        <div className="rk-kr-card">
          {sessionHits.length === 0 ? (
            <div className="rk-kr-item">
              <span className="rk-uk-meta-line" style={{ lineHeight: 1.55 }}>
                本轮会话暂未捕获到 Agent 主动调用 wiki_read / wiki_neighbors / project_context_locate 记录；发送任务或使用「@引用」后将实时追踪。
              </span>
            </div>
          ) : (
            sessionHits.map((h) => (
              <div
                key={h.id}
                role="button"
                tabIndex={0}
                className="rk-kr-item clickable"
                onClick={() => {
                  if (pages.some((p) => p.path === h.path)) setDrillPath(h.path);
                  else onExpandFull({ view: 'tiers', path: h.path });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') setDrillPath(h.path);
                }}
              >
                <div className="rk-kr-item-head">
                  <span className="rk-kr-item-title font-mono rk-truncate" style={{ fontSize: 12 }}>
                    {h.path}
                  </span>
                  <span className="rk-uk-meta-line tabular-nums" style={{ fontSize: 11 }}>
                    {h.timeLabel}
                  </span>
                </div>
                <span className="rk-uk-meta-line" style={{ fontSize: 11.5 }}>
                  {h.action} · {h.detail}
                </span>
              </div>
            ))
          )}
        </div>
      ) : (
        /* Vertical 1-Hop Causal Chain optimized for 360px Rail */
        <div className="rk-kr-hop">
          {!centerPage ? (
            <div className="rk-kr-card">
              <div className="rk-kr-item">
                <span className="rk-uk-meta-line">当前项目尚无图谱页面。</span>
              </div>
            </div>
          ) : (
            <>
              <div className="rk-uk-rail-sec">
                <div className="rk-uk-rail-title">
                  <span>↑ 上游来源与引用</span>
                  <span className="tabular-nums">
                    {(centerNeighborhood?.rawSourceNodes.length ?? 0) + (centerNeighborhood?.outboundNodes.length ?? 0)}
                  </span>
                </div>
                {centerNeighborhood?.rawSourceNodes.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className="rk-uk-rail-row"
                    onClick={() => r.assetUri && onExpandFull({ view: 'tiers', assetUri: r.assetUri })}
                  >
                    <span className="font-mono rk-truncate" style={{ fontSize: 11.5 }}>
                      raw/{r.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      原典
                    </span>
                  </button>
                ))}
                {centerNeighborhood?.outboundNodes.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    className="rk-uk-rail-row"
                    onClick={() => o.path && setCenterPath(o.path)}
                  >
                    <span className="rk-truncate" style={{ fontSize: 12 }}>
                      {o.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      引用
                    </span>
                  </button>
                ))}
                {(centerNeighborhood?.rawSourceNodes.length ?? 0) + (centerNeighborhood?.outboundNodes.length ?? 0) ===
                  0 && <span className="rk-uk-meta-line">无上游来源</span>}
              </div>

              <div className="rk-kr-card" style={{ borderColor: 'var(--border-strong)' }}>
                <div className="rk-kr-ctx-body">
                  <div className="rk-kr-item-head">
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{centerPage.title}</span>
                    <button
                      type="button"
                      className="rk-kr-action primary"
                      onClick={() => onExpandFull({ view: 'tiers', path: centerPage.path })}
                    >
                      详情 {KnowledgeIcons.ext!()}
                    </button>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    {centerPage.summary || centerPage.path}
                  </div>
                </div>
              </div>

              <div className="rk-uk-rail-sec">
                <div className="rk-uk-rail-title">
                  <span>↓ 反向引用与下游 SOP 消费</span>
                  <span className="tabular-nums">
                    {(centerNeighborhood?.backlinkNodes.length ?? 0) + (centerNeighborhood?.readingSopNodes.length ?? 0)}
                  </span>
                </div>
                {centerNeighborhood?.backlinkNodes.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    className="rk-uk-rail-row"
                    onClick={() => b.path && setCenterPath(b.path)}
                  >
                    <span className="rk-truncate" style={{ fontSize: 12 }}>
                      {b.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      反链
                    </span>
                  </button>
                ))}
                {centerNeighborhood?.readingSopNodes.map((s) => (
                  <div key={s.id} className="rk-uk-rail-row">
                    <span className="rk-truncate" style={{ fontSize: 12 }}>
                      {s.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      SOP
                    </span>
                  </div>
                ))}
                {(centerNeighborhood?.backlinkNodes.length ?? 0) + (centerNeighborhood?.readingSopNodes.length ?? 0) ===
                  0 && <span className="rk-uk-meta-line">暂无反向引用或下游 SOP 消费</span>}
                <button
                  type="button"
                  className="rk-btn"
                  style={{ width: '100%', justifyContent: 'center', marginTop: 4 }}
                  onClick={() => onExpandFull({ view: 'graph', path: centerPage.path })}
                >
                  展开全屏关系图谱 {KnowledgeIcons.ext!()}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
