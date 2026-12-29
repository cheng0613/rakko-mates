import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import type {
  ProjectAssetContent,
  ProjectAssetKind,
  ProjectAssetRecord,
  WikiLintReport,
  WikiLogEntry,
  WikiPageRecord,
  WikiSearchHit,
} from '@rakko/contracts';

export interface ProjectWikiPanelProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  workingDir: string;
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
  invokeKmRpc,
  onNotice,
}: ProjectWikiPanelProps) {
  const [pages, setPages] = useState<WikiPageRecord[]>([]);
  const [assets, setAssets] = useState<ProjectAssetRecord[]>([]);
  const [logs, setLogs] = useState<WikiLogEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('wiki/index.md');
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<WikiSearchHit[] | null>(null);
  const [lintReport, setLintReport] = useState<WikiLintReport | null>(null);
  const [showNewPage, setShowNewPage] = useState(false);
  const [newPagePath, setNewPagePath] = useState('wiki/architecture.md');
  const [newPageTitle, setNewPageTitle] = useState('');
  const [previewAsset, setPreviewAsset] = useState<ProjectAssetContent | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    if (!connected || !projectId) return;
    await invokeKmRpc('wikiEnsureIndex', { projectId, projectName }).catch(() => {});
    const [pgs, asts, lgs] = await Promise.all([
      invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => []),
      invokeKmRpc<ProjectAssetRecord[]>('assetList', { projectId, limit: 100 }).catch(() => []),
      invokeKmRpc<WikiLogEntry[]>('wikiLog', { projectId, limit: 30 }).catch(() => []),
    ]);
    setPages(pgs);
    setAssets(asts);
    setLogs(lgs);
    setSelectedPath((prev) => (pgs.some((p) => p.path === prev) ? prev : (pgs[0]?.path ?? 'wiki/index.md')));
  }, [connected, projectId, projectName, invokeKmRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const activePage = pages.find((p) => p.path === selectedPath) ?? null;

  useEffect(() => {
    if (activePage) {
      setDraftTitle(activePage.title);
      setDraftContent(activePage.content);
      setEditing(false);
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
    if (!q) {
      setSearchHits(null);
      return;
    }
    const hits = await invokeKmRpc<WikiSearchHit[]>('wikiSearch', { projectId, query: q, limit: 20 });
    setSearchHits(hits);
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
          <strong style={{ fontSize: 12.5 }}>wiki/ 活文档 ({pages.length})</strong>
          <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowNewPage((v) => !v)}>
            + 新建页
          </button>
        </div>

        <div className="rk-capsules">
          <input
            className="rk-field"
            style={{ flex: 1 }}
            placeholder="FTS5 搜索 Wiki…"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (!e.target.value.trim()) setSearchHits(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSearch();
            }}
          />
          <button type="button" className="rk-btn-outline" onClick={() => void handleSearch()}>
            搜
          </button>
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

        {searchHits ? (
          <div className="rk-wf-list">
            <div className="rk-approval-head">
              <span className="rk-section-label" style={{ margin: 0 }}>
                搜索结果 ({searchHits.length})
              </span>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setSearchHits(null)}>
                清除
              </button>
            </div>
            {searchHits.map((h) => (
              <button
                key={h.pageId}
                type="button"
                className="rk-wf-list-item"
                onClick={() => {
                  setSelectedPath(h.path);
                  setSearchHits(null);
                }}
              >
                <div style={{ fontWeight: 500, fontSize: 12.5 }}>{h.title}</div>
                <div className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                  {h.path}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{h.snippet}</div>
              </button>
            ))}
          </div>
        ) : (
          <div className="rk-wf-list">
            {pages.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`rk-wf-list-item${selectedPath === p.path ? ' active' : ''}`}
                onClick={() => setSelectedPath(p.path)}
              >
                <div className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                  {p.path === 'wiki/index.md' ? '📌 ' : '📄 '}
                  {p.title}
                </div>
                <div className="rk-orca-worker-meta font-mono">
                  <span className="rk-truncate">{p.path}</span>
                  <span>v{p.version}</span>
                </div>
              </button>
            ))}
          </div>
        )}

        {/* raw/ Static Assets */}
        <div className="rk-approval-head" style={{ marginTop: 10 }}>
          <strong style={{ fontSize: 12.5 }}>raw/ 静态资源 ({assets.length})</strong>
          <label className="rk-btn-ghost-sm" style={{ cursor: 'pointer' }}>
            + 上传
            <input type="file" hidden onChange={(e) => void handleUploadRawAsset(e)} />
          </label>
        </div>
        <div className="rk-wf-list">
          {assets.length === 0 ? (
            <div className="rk-sb-empty-hint">上传原型、规范文档或图片后，全项目伙伴共享 `asset://` 引用。</div>
          ) : (
            assets.map((a) => (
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
                  <button
                    type="button"
                    className="rk-btn-ghost-sm font-mono"
                    title="复制 asset:// 引用"
                    onClick={() => {
                      void navigator.clipboard?.writeText(a.uri);
                      onNotice?.(`已复制引用 ${a.uri}`);
                    }}
                  >
                    复制URI
                  </button>
                </div>
                <div className="rk-orca-worker-meta font-mono tabular-nums">
                  <span>{a.kind}</span>
                  <span>{formatBytes(a.sizeBytes)}</span>
                </div>
              </div>
            ))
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
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleLint()}>
              Wiki 体检 (Lint)
            </button>
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleExportToRepo()}>
              导出 .rakko/wiki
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

        <div className="rk-wiki-content-wrap">
          {activePage ? (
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

      {/* Right Timeline: log.md Evolution History */}
      <aside className="rk-wiki-log-rail">
        <div className="rk-section-label" style={{ marginTop: 0 }}>
          log.md 演进日志 ({logs.length})
        </div>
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
      </aside>
    </div>
  );
}
