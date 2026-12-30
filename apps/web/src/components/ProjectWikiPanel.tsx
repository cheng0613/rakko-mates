import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  WIKI_SECTION_META,
  classifyWikiSection,
  type ContextSnapshotDiff,
  type ContextSnapshotRecord,
  type ProjectAssetContent,
  type ProjectAssetKind,
  type ProjectAssetRecord,
  type ProjectContextLocateHit,
  type ProjectContextLocateResult,
  type WikiDiffResult,
  type WikiIngestResult,
  type WikiLintReport,
  type WikiLogEntry,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSectionId,
} from '@rakko/contracts';

export interface ProjectWikiPanelProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  workingDir: string;
  initialSelectedPath?: string | undefined;
  initialPreviewAssetUri?: string | undefined;
  defaultHistoryOpen?: boolean | undefined;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onNotice?: (msg: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Stage B2.5 Project LLM Wiki & Shared raw/ Static Assets Workbench.
 * Every AI Teammate and SOP node in this project shares this living knowledge base.
 */
export function ProjectWikiPanel({
  connected,
  projectId,
  projectName,
  workingDir,
  initialSelectedPath,
  initialPreviewAssetUri,
  defaultHistoryOpen = true,
  invokeKmRpc,
  onNotice,
}: ProjectWikiPanelProps) {
  const [pages, setPages] = useState<WikiPageRecord[]>([]);
  const [assets, setAssets] = useState<ProjectAssetRecord[]>([]);
  const [logs, setLogs] = useState<WikiLogEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>(initialSelectedPath || 'wiki/index.md');
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [includeHistorySearch, setIncludeHistorySearch] = useState(true);
  const [asOfSnapshotId, setAsOfSnapshotId] = useState('');
  const [locateHits, setLocateHits] = useState<ProjectContextLocateHit[] | null>(null);
  const [lintReport, setLintReport] = useState<WikiLintReport | null>(null);
  const [showNewPage, setShowNewPage] = useState(false);
  const [newPagePath, setNewPagePath] = useState('wiki/concepts/spec.md');
  const [newPageTitle, setNewPageTitle] = useState('');
  const [showPasteRaw, setShowPasteRaw] = useState(false);
  const [rawPasteName, setRawPasteName] = useState('');
  const [rawPasteContent, setRawPasteContent] = useState('');
  const [ingestingAssetId, setIngestingAssetId] = useState('');
  const [previewAsset, setPreviewAsset] = useState<ProjectAssetContent | null>(null);
  const [revisions, setRevisions] = useState<WikiRevisionRecord[]>([]);
  const [viewingRevision, setViewingRevision] = useState<WikiRevisionRecord | null>(null);
  const [activeDiff, setActiveDiff] = useState<WikiDiffResult | null>(null);
  const [snapshots, setSnapshots] = useState<ContextSnapshotRecord[]>([]);
  const [snapshotDiff, setSnapshotDiff] = useState<ContextSnapshotDiff | null>(null);
  const [rightTab, setRightTab] = useState<'history' | 'snapshots' | 'logs'>('history');
  const [showHistoryRail, setShowHistoryRail] = useState<boolean>(defaultHistoryOpen);
  const [busy, setBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    if (!connected || !projectId) return;
    await invokeKmRpc('wikiEnsureIndex', { projectId, projectName }).catch(() => {});
    const [pgs, asts, lgs, snaps] = await Promise.all([
      invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => []),
      invokeKmRpc<ProjectAssetRecord[]>('assetList', { projectId, limit: 100 }).catch(() => []),
      invokeKmRpc<WikiLogEntry[]>('wikiLog', { projectId, limit: 30 }).catch(() => []),
      invokeKmRpc<ContextSnapshotRecord[]>('contextSnapshotList', { projectId, limit: 30 }).catch(() => []),
    ]);
    setPages(pgs);
    setAssets(asts);
    setLogs(lgs);
    setSnapshots(snaps);
    setSelectedPath((prev) => (pgs.some((p) => p.path === prev) ? prev : (pgs[0]?.path ?? 'wiki/index.md')));
  }, [connected, projectId, projectName, invokeKmRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (initialSelectedPath) setSelectedPath(initialSelectedPath);
  }, [initialSelectedPath, projectId]);

  useEffect(() => {
    if (!connected || !initialPreviewAssetUri) return;
    void invokeKmRpc<ProjectAssetContent>('assetGet', {
      uriOrId: initialPreviewAssetUri,
      includeContent: true,
    })
      .then((c) => setPreviewAsset(c))
      .catch(() => {});
  }, [connected, initialPreviewAssetUri, invokeKmRpc]);

  const ingestedAssetUris = useMemo(() => {
    const set = new Set<string>();
    for (const p of pages) {
      for (const uri of p.sourceAssetUris) set.add(uri);
    }
    return set;
  }, [pages]);

  const handleIngestRawAsset = async (asset: ProjectAssetRecord) => {
    setIngestingAssetId(asset.id);
    setBusy(true);
    try {
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      await refreshAll();
      setSelectedPath(res.sourcePagePath);
      onNotice?.(
        `已完成 Ingest 编译（${res.compiledBy === 'llm_fast' ? 'Fast LLM' : '结构摘要'}）→ ${res.sourcePagePath}`,
      );
    } catch (err) {
      onNotice?.(`Ingest 编译失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIngestingAssetId('');
      setBusy(false);
    }
  };

  const handleSavePastedRaw = async (autoIngest: boolean) => {
    const text = rawPasteContent.trim();
    if (!text) return;
    const baseName = rawPasteName.trim() || `raw-note-${new Date().toISOString().slice(0, 10)}.md`;
    const fileName = /\.[a-z0-9]+$/i.test(baseName) ? baseName : `${baseName}.md`;
    setBusy(true);
    try {
      const asset = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
        projectId,
        name: fileName,
        kind: 'document',
        mimeType: 'text/markdown',
        textContent: text,
        tags: ['raw_context', 'manual'],
        indexInKb: true,
      });
      setRawPasteName('');
      setRawPasteContent('');
      setShowPasteRaw(false);
      if (autoIngest) {
        const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
          projectId,
          assetUriOrId: asset.uri,
          autoUpdateIndex: true,
        });
        await refreshAll();
        setSelectedPath(res.sourcePagePath);
        onNotice?.(`已保存原典 raw/${asset.name} 并 Ingest 编译至 ${res.sourcePagePath}`);
      } else {
        await refreshAll();
        onNotice?.(`已保存不可变原典 raw/${asset.name}（可随时点击 Ingest 编译）`);
      }
    } catch (err) {
      onNotice?.(`保存原始上下文失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const activePage = pages.find((p) => p.path === selectedPath) ?? null;

  useEffect(() => {
    if (!connected || !projectId || !selectedPath) {
      setRevisions([]);
      return;
    }
    void invokeKmRpc<WikiRevisionRecord[]>('wikiHistory', { projectId, path: selectedPath, limit: 30 })
      .then((revs) => setRevisions(revs))
      .catch(() => setRevisions([]));
  }, [connected, projectId, selectedPath, activePage?.version, invokeKmRpc]);

  useEffect(() => {
    if (activePage) {
      setDraftTitle(activePage.title);
      setDraftContent(activePage.content);
      setEditing(false);
      setViewingRevision(null);
      setActiveDiff(null);
    }
  }, [activePage?.id, activePage?.version]);

  const handleSavePage = async () => {
    if (!activePage) return;
    setBusy(true);
    try {
      await invokeKmRpc('wikiWrite', {
        projectId,
        path: activePage.path,
        title: draftTitle.trim() || activePage.title,
        content: draftContent,
        logSummary: `人工更新页面「${draftTitle.trim() || activePage.title}」`,
      });
      setEditing(false);
      onNotice?.(`已保存 Wiki 页面 ${activePage.path}`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePage = async (pathOverride?: string, titleOverride?: string) => {
    const rawPath = (pathOverride ?? newPagePath).trim();
    if (!rawPath) return;
    setBusy(true);
    try {
      const normalized = rawPath.startsWith('wiki/') ? rawPath : `wiki/${rawPath}`;
      const finalPath = normalized.endsWith('.md') ? normalized : `${normalized}.md`;
      const title = (titleOverride ?? newPageTitle).trim() || finalPath.replace(/^wiki\/|\.md$/g, '');
      const res = await invokeKmRpc<{ page: WikiPageRecord }>('wikiWrite', {
        projectId,
        path: finalPath,
        title,
        content: `# ${title}\n\n返回索引：[[index]]\n`,
      });
      setShowNewPage(false);
      setNewPagePath('wiki/features/new-module.md');
      setNewPageTitle('');
      await refreshAll();
      setSelectedPath(res.page.path);
      setEditing(true);
      onNotice?.(`已新建 Wiki 页面 ${res.page.path}`);
    } finally {
      setBusy(false);
    }
  };

  const handleJumpWikiLink = (target: string) => {
    const clean = target.trim().replace(/^\/+/, '');
    const expected = (clean.startsWith('wiki/') ? clean : `wiki/${clean}`).toLowerCase();
    const withMd = expected.endsWith('.md') ? expected : `${expected}.md`;
    const found = pages.find((p) => p.path.toLowerCase() === withMd);
    if (found) {
      setSelectedPath(found.path);
    } else {
      void handleCreatePage(withMd, clean);
    }
  };

  const handleSearch = async () => {
    const q = searchQuery.trim();
    if (!q && !asOfSnapshotId) {
      setLocateHits(null);
      return;
    }
    const res = await invokeKmRpc<ProjectContextLocateResult>('projectContextLocate', {
      projectId,
      query: q,
      includeHistory: includeHistorySearch,
      expandLinks: true,
      ...(asOfSnapshotId ? { asOfSnapshotId } : {}),
      limit: 20,
    });
    setLocateHits(res.hits);
  };

  const handleOpenDiff = async (fromVersion: number, toVersion: number) => {
    if (!activePage) return;
    setBusy(true);
    try {
      const diff = await invokeKmRpc<WikiDiffResult>('wikiDiff', {
        projectId,
        path: activePage.path,
        fromVersion,
        toVersion,
      });
      setActiveDiff(diff);
      setViewingRevision(null);
    } finally {
      setBusy(false);
    }
  };

  const handleRevertVersion = async (targetVersion: number) => {
    if (!activePage) return;
    setBusy(true);
    try {
      const res = await invokeKmRpc<{ page: WikiPageRecord; revertedFromVersion: number }>('wikiRevert', {
        projectId,
        path: activePage.path,
        targetVersion,
      });
      setActiveDiff(null);
      setViewingRevision(null);
      onNotice?.(`已安全回滚 ${activePage.path} 至 v${targetVersion}（生成新版本 v${res.page.version}）`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSnapshot = async () => {
    setBusy(true);
    try {
      const snap = await invokeKmRpc<ContextSnapshotRecord>('contextSnapshotCreate', {
        projectId,
        label: `milestone-${new Date().toISOString().slice(5, 16).replace('T', '-')}`,
        notes: '人工创建的项目上下文里程碑快照',
      });
      onNotice?.(`已创建项目上下文里程碑快照「${snap.label}」(${Object.keys(snap.wikiManifest).length} 页)`);
      setRightTab('snapshots');
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleCompareSnapshots = async (fromId: string, toId: string) => {
    setBusy(true);
    try {
      const diff = await invokeKmRpc<ContextSnapshotDiff>('contextSnapshotDiff', {
        projectId,
        fromSnapshotId: fromId,
        toSnapshotId: toId,
      });
      setSnapshotDiff(diff);
    } finally {
      setBusy(false);
    }
  };

  const handleLint = async () => {
    setBusy(true);
    try {
      const rep = await invokeKmRpc<WikiLintReport>('wikiLint', { projectId });
      setLintReport(rep);
      onNotice?.(`Wiki 体检完成：发现 ${rep.issues.length} 项待整理`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleExportToRepo = async () => {
    setBusy(true);
    try {
      const res = await invokeKmRpc<{ exportRoot: string; pagesWritten: number; assetsManifestCount: number }>(
        'wikiExportToDir',
        { projectId, targetDir: workingDir || '.' },
      );
      onNotice?.(`已镜像导出 ${res.pagesWritten} 页至 ${res.exportRoot}（可随 Git 同步上云）`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleUploadRawAsset = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const isText =
        file.type.startsWith('text/') ||
        /\.(md|txt|json|yaml|yml|ts|tsx|js|jsx|py|sql|html|css|svg)$/i.test(file.name);
      const kind: ProjectAssetKind = file.type.startsWith('image/')
        ? 'image'
        : isText
          ? 'document'
          : 'static';
      if (isText) {
        const textContent = await file.text();
        await invokeKmRpc('assetPut', {
          projectId,
          name: file.name,
          kind,
          mimeType: file.type || 'text/plain',
          textContent,
          indexInKb: true,
        });
      } else {
        const buf = await file.arrayBuffer();
        let bin = '';
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
        await invokeKmRpc('assetPut', {
          projectId,
          name: file.name,
          kind,
          mimeType: file.type || 'application/octet-stream',
          dataBase64: btoa(bin),
        });
      }
      onNotice?.(`已上传静态资源「${file.name}」至 raw/ 共享资产库`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rk-wiki-shell">
      {/* Left Navigation: wiki/ pages + raw/ static assets */}
      <aside className="rk-wiki-rail">
        <div className="rk-approval-head">
          <strong style={{ fontSize: 12.5 }}>LLM Wiki · wiki/ ({pages.length})</strong>
          <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowNewPage((v) => !v)}>
            + 新建页
          </button>
        </div>

        <div className="rk-capsules">
          <input
            className="rk-field"
            style={{ flex: 1 }}
            placeholder="统一上下文定位（Wiki/raw/Run/历史）…"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (!e.target.value.trim() && !asOfSnapshotId) setLocateHits(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSearch();
            }}
          />
          <button type="button" className="rk-btn-outline" onClick={() => void handleSearch()}>
            定位
          </button>
        </div>
        <div className="rk-capsules" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
          <label className="rk-capsules" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeHistorySearch}
              onChange={(e) => setIncludeHistorySearch(e.target.checked)}
            />
            <span>穿透历史版本</span>
          </label>
          {snapshots.length > 0 && (
            <select
              className="rk-field"
              style={{ flex: 1, fontSize: 11, height: 24, padding: '0 6px' }}
              value={asOfSnapshotId}
              onChange={(e) => setAsOfSnapshotId(e.target.value)}
              title="按项目里程碑快照时间旅行检索"
            >
              <option value="">实时最新版</option>
              {snapshots.map((s) => (
                <option key={s.id} value={s.id}>
                  快照: {s.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {showNewPage && (
          <div className="rk-flat-card" style={{ padding: 8 }}>
            <input
              className="rk-field font-mono"
              placeholder="wiki/features/auth.md"
              value={newPagePath}
              onChange={(e) => setNewPagePath(e.target.value)}
            />
            <input
              className="rk-field"
              placeholder="页面标题（可选）"
              value={newPageTitle}
              onChange={(e) => setNewPageTitle(e.target.value)}
            />
            <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleCreatePage()}>
              创建页面
            </button>
          </div>
        )}

        {locateHits ? (
          <div className="rk-wf-list">
            <div className="rk-approval-head">
              <span className="rk-section-label" style={{ margin: 0 }}>
                定位结果 ({locateHits.length})
              </span>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setLocateHits(null)}>
                清除
              </button>
            </div>
            {locateHits.map((h) => (
              <button
                key={h.coordinate}
                type="button"
                className="rk-wf-list-item"
                onClick={async () => {
                  if ((h.source === 'wiki' || h.source === 'wiki_history') && h.path) {
                    setSelectedPath(h.path);
                    if (h.version && (h.source === 'wiki_history' || asOfSnapshotId)) {
                      const rev = await invokeKmRpc<WikiRevisionRecord>('wikiReadVersion', {
                        projectId,
                        path: h.path,
                        version: h.version,
                      }).catch(() => null);
                      if (rev) setViewingRevision(rev);
                    }
                  } else if (h.source === 'asset') {
                    const content = await invokeKmRpc<ProjectAssetContent>('assetGet', {
                      uriOrId: h.coordinate,
                      includeContent: true,
                    }).catch(() => null);
                    if (content) setPreviewAsset(content);
                  }
                }}
              >
                <div className="rk-approval-head">
                  <span style={{ fontWeight: 500, fontSize: 12 }} className="rk-truncate">
                    {h.title}
                  </span>
                  <span className="rk-wf-node-badge font-mono">
                    {h.viaLinkFrom ? '[[双链]]' : h.source === 'wiki_history' ? `历史 v${h.version}` : h.source}
                  </span>
                </div>
                <div className="font-mono rk-truncate" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                  {h.coordinate}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{h.snippet}</div>
              </button>
            ))}
          </div>
        ) : (
          <div className="rk-wf-list">
            {(['schema', 'navigation', 'sources', 'concepts', 'entities', 'outputs'] as WikiSectionId[]).map(
              (sectionId) => {
                const group = pages.filter((p) => classifyWikiSection(p.path) === sectionId);
                if (group.length === 0) return null;
                const meta = WIKI_SECTION_META[sectionId];
                return (
                  <div key={sectionId} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 6 }}>
                    <div
                      className="rk-section-label"
                      style={{ margin: '2px 0 0', display: 'flex', justifyContent: 'space-between' }}
                      title={meta.description}
                    >
                      <span>{meta.label}</span>
                      <span className="tabular-nums">{group.length}</span>
                    </div>
                    {group.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`rk-wf-list-item${selectedPath === p.path ? ' active' : ''}`}
                        onClick={() => setSelectedPath(p.path)}
                      >
                        <div className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                          {p.title}
                        </div>
                        <div className="rk-orca-worker-meta font-mono">
                          <span className="rk-truncate">{p.path}</span>
                          <span>v{p.version}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                );
              },
            )}
          </div>
        )}

        {/* Immutable raw/ Sources Layer (Mainstream LLM Wiki) */}
        <div className="rk-approval-head" style={{ marginTop: 10 }}>
          <strong style={{ fontSize: 12.5 }}>raw/ 不可变原典 ({assets.length})</strong>
          <div className="rk-capsules" style={{ gap: 4 }}>
            <button
              type="button"
              className="rk-btn-ghost-sm"
              title="粘贴原始需求、会议纪要或对话原稿保存到 raw/"
              onClick={() => setShowPasteRaw((v) => !v)}
            >
              + 粘贴原文
            </button>
            <label className="rk-btn-ghost-sm" style={{ cursor: 'pointer' }}>
              + 上传
              <input type="file" hidden onChange={(e) => void handleUploadRawAsset(e)} />
            </label>
          </div>
        </div>
        {showPasteRaw && (
          <div className="rk-flat-card rk-rp-stack" style={{ padding: 8, gap: 6, marginBottom: 6 }}>
            <input
              className="rk-field font-mono"
              placeholder="文件名（如 meeting-notes.md）"
              value={rawPasteName}
              onChange={(e) => setRawPasteName(e.target.value)}
            />
            <textarea
              className="rk-field"
              rows={4}
              placeholder="粘贴原始需求、会议纪要、接口原稿或历史对话（存入不可变 raw/，可一键 Ingest 编译）…"
              value={rawPasteContent}
              onChange={(e) => setRawPasteContent(e.target.value)}
            />
            <div className="rk-capsules">
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !rawPasteContent.trim()}
                onClick={() => void handleSavePastedRaw(true)}
              >
                保存并 Ingest 编译
              </button>
              <button
                type="button"
                className="rk-btn-outline"
                disabled={busy || !rawPasteContent.trim()}
                onClick={() => void handleSavePastedRaw(false)}
              >
                仅存原典
              </button>
            </div>
          </div>
        )}
        <div className="rk-wf-list">
          {assets.length === 0 ? (
            <div className="rk-sb-empty-hint">
              放入原始需求、文档、图片或会话原稿后，点「Ingest」即可编译出 `wiki/sources/` 摘要并更新 `index.md`。
            </div>
          ) : (
            assets.map((a) => {
              const isIngested = ingestedAssetUris.has(a.uri);
              const isIngesting = ingestingAssetId === a.id;
              return (
                <div key={a.id} className="rk-wf-list-item">
                  <div className="rk-approval-head">
                    <button
                      type="button"
                      className="rk-btn-ghost-sm rk-truncate"
                      style={{ padding: 0, textAlign: 'left', fontWeight: 500 }}
                      onClick={async () => {
                        const content = await invokeKmRpc<ProjectAssetContent>('assetGet', {
                          uriOrId: a.id,
                          includeContent: true,
                        });
                        setPreviewAsset(content);
                      }}
                    >
                      {a.name}
                    </button>
                    <span className={isIngested ? 'rk-pill-ok' : 'rk-pill-warn'} style={{ fontSize: 10 }}>
                      {isIngested ? '已编译' : '待 Ingest'}
                    </span>
                  </div>
                  <div className="rk-approval-head" style={{ marginTop: 3 }}>
                    <span className="rk-orca-worker-meta font-mono tabular-nums">
                      <span>{a.kind}</span>
                      <span>{formatBytes(a.sizeBytes)}</span>
                    </span>
                    <div className="rk-capsules" style={{ gap: 4 }}>
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        disabled={busy}
                        title="执行标准 Ingest：编译摘要至 wiki/sources/ 并登记 index.md 与 log.md"
                        onClick={() => void handleIngestRawAsset(a)}
                      >
                        {isIngesting ? '编译中…' : isIngested ? '重编' : 'Ingest'}
                      </button>
                      <button
                        type="button"
                        className="rk-btn-ghost-sm font-mono"
                        title="复制 asset:// 引用"
                        onClick={() => {
                          void navigator.clipboard?.writeText(a.uri);
                          onNotice?.(`已复制引用 ${a.uri}`);
                        }}
                      >
                        URI
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Center Markdown Page Reader / Editor */}
      <main className="rk-wiki-main">
        <div className="rk-wiki-toolbar">
          <div>
            <strong style={{ fontSize: 14 }}>{activePage?.title ?? '项目 LLM Wiki'}</strong>
            {activePage && (
              <span className="rk-pill font-mono" style={{ marginLeft: 8 }}>
                {activePage.path} · v{activePage.version}
                {activePage.updatedByTeammate ? ` · @${activePage.updatedByTeammate}` : ''}
              </span>
            )}
          </div>
          <div className="rk-capsules">
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleCreateSnapshot()}>
              打上下文快照
            </button>
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleLint()}>
              Wiki 体检 (Lint)
            </button>
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleExportToRepo()}>
              导出 .rakko/wiki
            </button>
            <button
              type="button"
              className={showHistoryRail ? 'rk-btn-solid' : 'rk-btn-outline'}
              onClick={() => setShowHistoryRail((v) => !v)}
            >
              历史与日志 ({revisions.length})
            </button>
            {activePage && !editing && (
              <button type="button" className="rk-btn-solid" onClick={() => setEditing(true)}>
                编辑页面
              </button>
            )}
            {activePage && editing && (
              <>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => setEditing(false)}>
                  取消
                </button>
                <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSavePage()}>
                  保存
                </button>
              </>
            )}
          </div>
        </div>

        {lintReport && (
          <div className="rk-flat-card" style={{ margin: '0 14px 10px' }}>
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>
                Wiki 体检报告 · 检查 {lintReport.checkedPages} 页 / {lintReport.checkedAssets} 个资源
              </strong>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setLintReport(null)}>
                收起
              </button>
            </div>
            {lintReport.issues.length === 0 ? (
              <span className="rk-pill-ok">✓ 全部双链与资源引用健康，无断链或孤立页</span>
            ) : (
              <div className="rk-rp-stack" style={{ marginTop: 6 }}>
                {lintReport.issues.map((iss, idx) => (
                  <div key={idx} className="rk-approval-head" style={{ fontSize: 12 }}>
                    <span>
                      <span className="rk-pill-warn" style={{ marginRight: 6 }}>
                        {iss.kind}
                      </span>
                      {iss.message}
                    </span>
                    {iss.kind === 'broken_link' && iss.target && (
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        onClick={() => handleJumpWikiLink(iss.target!)}
                      >
                        一键补建
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {previewAsset && (
          <div className="rk-flat-card" style={{ margin: '0 14px 10px' }}>
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>
                raw/ 资源预览 · {previewAsset.asset.name} <span className="font-mono">({previewAsset.asset.uri})</span>
              </strong>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setPreviewAsset(null)}>
                关闭
              </button>
            </div>
            {previewAsset.textContent ? (
              <pre className="rk-diff-pre font-mono" style={{ maxHeight: 180 }}>
                {previewAsset.textContent}
              </pre>
            ) : previewAsset.dataBase64 && previewAsset.asset.mimeType.startsWith('image/') ? (
              <img
                src={`data:${previewAsset.asset.mimeType};base64,${previewAsset.dataBase64}`}
                alt={previewAsset.asset.name}
                style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 8 }}
              />
            ) : (
              <div className="rk-sb-empty-hint">二进制资源 ({previewAsset.asset.mimeType})</div>
            )}
          </div>
        )}

        {/* Active Version Diff Viewer (B2.6-C) */}
        {activeDiff && (
          <div className="rk-flat-card" style={{ margin: '0 14px 10px' }}>
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>
                版本差异 · <span className="font-mono">{activeDiff.path}</span> (v{activeDiff.fromVersion} → v{activeDiff.toVersion})
              </strong>
              <div className="rk-capsules tabular-nums">
                <span className="rk-pill-ok">+{activeDiff.addedLines}</span>
                <span className="rk-pill-warn">-{activeDiff.removedLines}</span>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => setActiveDiff(null)}>
                  关闭 Diff
                </button>
              </div>
            </div>
            <div className="rk-diff-lines font-mono" style={{ marginTop: 8 }}>
              {activeDiff.lines.map((ln, idx) => (
                <div key={idx} className={`rk-diff-line ${ln.kind}`}>
                  <span className="rk-diff-ln">{ln.kind === 'add' ? `+${ln.newLine ?? ''}` : ln.kind === 'remove' ? `-${ln.oldLine ?? ''}` : (ln.newLine ?? '')}</span>
                  <span>{ln.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Snapshot Diff Viewer */}
        {snapshotDiff && (
          <div className="rk-flat-card" style={{ margin: '0 14px 10px' }}>
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>
                里程碑快照对比 ({snapshotDiff.fromSnapshotId.slice(-6)} → {snapshotDiff.toSnapshotId.slice(-6)})
              </strong>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setSnapshotDiff(null)}>
                关闭
              </button>
            </div>
            {snapshotDiff.wikiChanges.length === 0 && snapshotDiff.addedAssets.length === 0 ? (
              <div className="rk-sb-empty-hint">两个快照间无 Wiki 或资产变更。</div>
            ) : (
              <div className="rk-rp-stack" style={{ marginTop: 6, gap: 4 }}>
                {snapshotDiff.wikiChanges.map((ch) => (
                  <div key={ch.path} className="rk-approval-head font-mono" style={{ fontSize: 11.5 }}>
                    <span>
                      [{ch.change}] {ch.path}
                    </span>
                    <span>
                      {ch.fromVersion ? `v${ch.fromVersion}` : '∅'} → {ch.toVersion ? `v${ch.toVersion}` : '∅'}
                    </span>
                  </div>
                ))}
                {snapshotDiff.addedAssets.map((u) => (
                  <div key={u} className="font-mono" style={{ fontSize: 11, color: 'var(--status-success)' }}>
                    + asset {u}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Historical Revision Read-Only Banner */}
        {viewingRevision && (
          <div className="rk-wf-testbar">
            <span className="rk-pill-warn font-mono">
              时间旅行预览：{viewingRevision.path}@v{viewingRevision.version}（只读历史快照）
            </span>
            <div className="rk-capsules">
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy}
                onClick={() => void handleRevertVersion(viewingRevision.version)}
              >
                安全回滚至此版本
              </button>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setViewingRevision(null)}>
                返回最新版
              </button>
            </div>
          </div>
        )}

        <div className="rk-wiki-content-wrap">
          {viewingRevision ? (
            <pre className="rk-wiki-markdown">{viewingRevision.content}</pre>
          ) : activePage ? (
            editing ? (
              <div className="rk-rp-stack" style={{ height: '100%' }}>
                <input
                  className="rk-field"
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  placeholder="页面标题"
                />
                <textarea
                  className="rk-wf-yaml-editor font-mono"
                  style={{ flex: 1, minHeight: 360 }}
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                  spellCheck={false}
                />
              </div>
            ) : (
              <>
                {(activePage.links.length > 0 || activePage.sourceAssetUris.length > 0) && (
                  <div className="rk-capsules" style={{ marginBottom: 10 }}>
                    {activePage.links.map((lk) => (
                      <button
                        key={lk}
                        type="button"
                        className="rk-btn-outline font-mono"
                        style={{ fontSize: 11.5 }}
                        onClick={() => handleJumpWikiLink(lk)}
                      >
                        [[{lk}]]
                      </button>
                    ))}
                    {activePage.sourceAssetUris.map((uri) => (
                      <span key={uri} className="rk-pill font-mono">
                        {uri}
                      </span>
                    ))}
                  </div>
                )}
                <pre className="rk-wiki-markdown">{activePage.content}</pre>
              </>
            )
          ) : (
            <div className="rk-sb-empty-hint">请选择或新建一个 Wiki 页面。</div>
          )}
        </div>
      </main>

      {/* Right Rail: Immutable Page Revisions + Context Snapshots + log.md (B2.6-C) */}
      {showHistoryRail && (
      <aside className="rk-wiki-log-rail">
        <div className="rk-capsules" style={{ marginBottom: 10 }}>
          <button
            type="button"
            className={rightTab === 'history' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setRightTab('history')}
          >
            版本 ({revisions.length})
          </button>
          <button
            type="button"
            className={rightTab === 'snapshots' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setRightTab('snapshots')}
          >
            里程碑 ({snapshots.length})
          </button>
          <button
            type="button"
            className={rightTab === 'logs' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setRightTab('logs')}
          >
            日志 ({logs.length})
          </button>
        </div>

        {rightTab === 'history' && (
          <div className="rk-rp-stack">
            {revisions.length === 0 ? (
              <div className="rk-sb-empty-hint">保存任意编辑后将在此保留不可变版本历史。</div>
            ) : (
              revisions.map((rev) => (
                <div key={rev.id} className="rk-flat-card" style={{ padding: 8 }}>
                  <div className="rk-approval-head">
                    <span className="rk-pill font-mono">v{rev.version}</span>
                    <span className="tabular-nums" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                      {new Date(rev.createdAtMs).toLocaleTimeString()}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>
                    {rev.commitMessage || rev.summary || '修订记录'}
                  </div>
                  {(rev.teammateSlug || rev.sourceRunId) && (
                    <div className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)', marginTop: 2 }}>
                      {rev.teammateSlug ? `@${rev.teammateSlug}` : ''}
                      {rev.sourceRunId ? ` · run:${rev.sourceRunId.slice(-6)}` : ''}
                    </div>
                  )}
                  <div className="rk-capsules" style={{ marginTop: 6 }}>
                    <button type="button" className="rk-btn-ghost-sm" onClick={() => setViewingRevision(rev)}>
                      查看
                    </button>
                    {rev.version > 1 && (
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        onClick={() => void handleOpenDiff(rev.version - 1, rev.version)}
                      >
                        对比上一版
                      </button>
                    )}
                    {activePage && rev.version !== activePage.version && (
                      <button
                        type="button"
                        className="rk-btn-outline"
                        disabled={busy}
                        onClick={() => void handleRevertVersion(rev.version)}
                      >
                        回滚
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {rightTab === 'snapshots' && (
          <div className="rk-rp-stack">
            {snapshots.length === 0 ? (
              <div className="rk-sb-empty-hint">点击上方「打上下文快照」或运行带锁版策略的 SOP 后自动生成项目里程碑。</div>
            ) : (
              snapshots.map((snap, idx) => (
                <div key={snap.id} className="rk-flat-card" style={{ padding: 8 }}>
                  <div className="rk-approval-head">
                    <strong className="rk-truncate" style={{ fontSize: 12 }}>
                      {snap.label}
                    </strong>
                    <span className="rk-pill tabular-nums">{Object.keys(snap.wikiManifest).length} 页</span>
                  </div>
                  <div className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)', marginTop: 3 }}>
                    {snap.id.slice(-8)}
                    {snap.gitHeadSha ? ` · git:${snap.gitHeadSha}` : ''}
                    {snap.sourceRunId ? ` · run:${snap.sourceRunId.slice(-6)}` : ''}
                  </div>
                  <div className="rk-capsules" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={() => {
                        setAsOfSnapshotId(snap.id);
                        onNotice?.(`已切换检索时间为快照「${snap.label}」`);
                      }}
                    >
                      时间旅行检索
                    </button>
                    {idx < snapshots.length - 1 && (
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        onClick={() => void handleCompareSnapshots(snapshots[idx + 1]!.id, snap.id)}
                      >
                        对比前快照
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {rightTab === 'logs' && (
          <div className="rk-rp-stack">
            {logs.map((l) => (
              <div key={l.id} className="rk-flat-card" style={{ padding: 8 }}>
                <div className="rk-approval-head">
                  <span className="rk-pill font-mono">{l.action}</span>
                  <span className="tabular-nums" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                    {new Date(l.createdAtMs).toLocaleTimeString()}
                  </span>
                </div>
                <div className="font-mono rk-truncate" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 4 }}>
                  {l.pagePath}
                  {l.teammateSlug ? ` · @${l.teammateSlug}` : ''}
                </div>
                <div style={{ fontSize: 12, marginTop: 2 }}>{l.summary}</div>
              </div>
            ))}
          </div>
        )}
      </aside>
      )}
    </div>
  );
}
