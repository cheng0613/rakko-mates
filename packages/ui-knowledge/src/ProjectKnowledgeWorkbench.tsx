import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  classifyWikiSection,
  type ContextSnapshotDiff,
  type ContextSnapshotRecord,
  type ProjectAssetContent,
  type ProjectAssetRecord,
  type ProjectContextLocateHit,
  type ProjectContextLocateResult,
  type WikiDiffResult,
  type WikiGraphSnapshot,
  type WikiIngestResult,
  type WikiLintReport,
  type WikiNeighborsResult,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WorkflowRecord,
} from '@rakko/contracts';
import { KnowledgeGraphCanvas, type KnowledgeGraphFilter } from './KnowledgeGraphCanvas.js';
import {
  computeNodeNeighborhood,
  computeSopNodeContextSummary,
  mergeGraphWithWorkflows,
  type PositionedGraphNode,
} from './graph-model.js';

export type KnowledgeWorkbenchView = 'workflow' | 'tiers' | 'graph';
type InspectorTab = 'summary' | 'relations' | 'agent' | 'full' | 'history';

export interface ProjectKnowledgeWorkbenchProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  workingDir: string;
  initialSelectedPath?: string | undefined;
  initialPreviewAssetUri?: string | undefined;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  invokeWorkflowRpc?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onNotice?: (msg: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function classifyTier(path: string): 'L0' | 'L1' {
  const sec = classifyWikiSection(path);
  return sec === 'schema' || sec === 'navigation' ? 'L0' : 'L1';
}

export function ProjectKnowledgeWorkbench({
  connected,
  projectId,
  projectName,
  workingDir,
  initialSelectedPath,
  initialPreviewAssetUri,
  invokeKmRpc,
  invokeWorkflowRpc,
  onNotice,
}: ProjectKnowledgeWorkbenchProps) {
  const [view, setView] = useState<KnowledgeWorkbenchView>(
    initialPreviewAssetUri || initialSelectedPath ? 'tiers' : 'workflow',
  );
  const [pages, setPages] = useState<WikiPageRecord[]>([]);
  const [assets, setAssets] = useState<ProjectAssetRecord[]>([]);
  const [graphSnapshot, setGraphSnapshot] = useState<WikiGraphSnapshot | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [snapshots, setSnapshots] = useState<ContextSnapshotRecord[]>([]);
  const [lintReport, setLintReport] = useState<WikiLintReport | null>(null);

  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>('');
  const [selectedSopNodeId, setSelectedSopNodeId] = useState<string>('');
  const [tieredBudgetMode, setTieredBudgetMode] = useState<boolean>(true);

  const [tierFilter, setTierFilter] = useState<'all' | 'L0' | 'L1' | 'L2'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [locateHits, setLocateHits] = useState<ProjectContextLocateHit[] | null>(null);
  const [graphFilter, setGraphFilter] = useState<KnowledgeGraphFilter>('all');

  const [selectedGraphId, setSelectedGraphId] = useState<string>(
    initialPreviewAssetUri
      ? `raw:${initialPreviewAssetUri}`
      : initialSelectedPath
        ? `wiki:${initialSelectedPath}`
        : '',
  );
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('summary');

  const [neighborsResult, setNeighborsResult] = useState<WikiNeighborsResult | null>(null);
  const [previewAsset, setPreviewAsset] = useState<ProjectAssetContent | null>(null);
  const [revisions, setRevisions] = useState<WikiRevisionRecord[]>([]);
  const [activeDiff, setActiveDiff] = useState<WikiDiffResult | null>(null);
  const [snapshotDiff, setSnapshotDiff] = useState<ContextSnapshotDiff | null>(null);
  const [showSnapshotsModal, setShowSnapshotsModal] = useState(false);

  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftSummary, setDraftSummary] = useState('');
  const [draftContent, setDraftContent] = useState('');

  const [showNewPage, setShowNewPage] = useState(false);
  const [newPagePath, setNewPagePath] = useState('wiki/concepts/spec.md');
  const [newPageTitle, setNewPageTitle] = useState('');
  const [showPasteRaw, setShowPasteRaw] = useState(false);
  const [rawPasteName, setRawPasteName] = useState('');
  const [rawPasteContent, setRawPasteContent] = useState('');
  const [ingestingAssetId, setIngestingAssetId] = useState('');
  const [busy, setBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    if (!connected || !projectId) return;
    await invokeKmRpc('wikiEnsureIndex', { projectId, projectName }).catch(() => {});
    const [pgs, asts, graph, snaps, wfs] = await Promise.all([
      invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => []),
      invokeKmRpc<ProjectAssetRecord[]>('assetList', { projectId, limit: 150 }).catch(() => []),
      invokeKmRpc<WikiGraphSnapshot>('wikiGetGraphSnapshot', { projectId }).catch(() => null),
      invokeKmRpc<ContextSnapshotRecord[]>('contextSnapshotList', { projectId, limit: 30 }).catch(() => []),
      invokeWorkflowRpc
        ? invokeWorkflowRpc<WorkflowRecord[]>('listWorkflows', { projectId }).catch(() => [])
        : Promise.resolve([]),
    ]);
    const projectWfs = wfs.filter((w) => w.projectId === projectId || w.bindingKind === 'bound' || w.bindingKind === 'owned');
    setPages(pgs);
    setAssets(asts);
    setGraphSnapshot(graph);
    setSnapshots(snaps);
    setWorkflows(projectWfs);

    setSelectedWorkflowId((prev) =>
      projectWfs.some((w) => w.id === prev) ? prev : (projectWfs[0]?.id ?? ''),
    );
    if (projectWfs.length === 0) {
      setView((prev) => (prev === 'workflow' ? 'tiers' : prev));
    }
    setSelectedGraphId((prev) => {
      if (prev) return prev;
      const firstL1 = pgs.find((p) => classifyTier(p.path) === 'L1');
      if (firstL1) return `wiki:${firstL1.path}`;
      if (pgs[0]) return `wiki:${pgs[0].path}`;
      if (asts[0]) return `raw:${asts[0].uri}`;
      return '';
    });
  }, [connected, projectId, projectName, invokeKmRpc, invokeWorkflowRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (initialSelectedPath) {
      setSelectedGraphId(`wiki:${initialSelectedPath}`);
      setInspectorOpen(true);
      setView('tiers');
    }
  }, [initialSelectedPath, projectId]);

  useEffect(() => {
    if (initialPreviewAssetUri) {
      setSelectedGraphId(`raw:${initialPreviewAssetUri}`);
      setInspectorOpen(true);
      setView('tiers');
    }
  }, [initialPreviewAssetUri, projectId]);

  const activeWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? workflows[0] ?? null,
    [workflows, selectedWorkflowId],
  );

  useEffect(() => {
    if (!activeWorkflow) {
      setSelectedSopNodeId('');
      return;
    }
    const nodes = activeWorkflow.definition.nodes;
    setSelectedSopNodeId((prev) => (nodes.some((n) => n.id === prev) ? prev : (nodes[0]?.id ?? '')));
  }, [activeWorkflow]);

  const mergedGraph = useMemo(
    () => mergeGraphWithWorkflows(graphSnapshot, workflows, { hideMetaPages: true }),
    [graphSnapshot, workflows],
  );

  const selectedNeighborhood = useMemo(
    () => (selectedGraphId ? computeNodeNeighborhood(mergedGraph, selectedGraphId) : null),
    [mergedGraph, selectedGraphId],
  );

  const activeWikiPath = selectedGraphId.startsWith('wiki:') ? selectedGraphId.slice('wiki:'.length) : '';
  const activeRawUri = selectedGraphId.startsWith('raw:') ? selectedGraphId.slice('raw:'.length) : '';
  const activePage = useMemo(
    () => (activeWikiPath ? pages.find((p) => p.path === activeWikiPath) ?? null : null),
    [pages, activeWikiPath],
  );
  const activeAsset = useMemo(
    () => (activeRawUri ? assets.find((a) => a.uri === activeRawUri) ?? null : null),
    [assets, activeRawUri],
  );
  const activeGraphSopNode = useMemo(() => {
    if (!selectedGraphId.startsWith('sop:')) return null;
    const node = mergedGraph.nodes.find((n) => n.id === selectedGraphId);
    if (!node || !node.workflowId || !node.nodeId) return null;
    const wf = workflows.find((w) => w.id === node.workflowId);
    const wfNode = wf?.definition.nodes.find((n) => n.id === node.nodeId);
    return wf && wfNode ? computeSopNodeContextSummary(wf, wfNode, pages) : null;
  }, [selectedGraphId, mergedGraph.nodes, workflows, pages]);

  const selectedSopProjection = useMemo(() => {
    if (!activeWorkflow || !selectedSopNodeId) return null;
    const node = activeWorkflow.definition.nodes.find((n) => n.id === selectedSopNodeId);
    if (!node) return null;
    return computeSopNodeContextSummary(activeWorkflow, node, pages);
  }, [activeWorkflow, selectedSopNodeId, pages]);

  // Load Agent-perspective neighbors when a wiki page or raw asset is selected
  useEffect(() => {
    const target = activeWikiPath || activeRawUri;
    if (!connected || !projectId || !target) {
      setNeighborsResult(null);
      return;
    }
    void invokeKmRpc<WikiNeighborsResult>('wikiGetNeighbors', {
      projectId,
      path: target,
      depth: 1,
      includeBacklinks: true,
    })
      .then((res) => setNeighborsResult(res))
      .catch(() => setNeighborsResult(null));
  }, [connected, projectId, activeWikiPath, activeRawUri, activePage?.version, invokeKmRpc]);

  // Load revision history for active wiki page
  useEffect(() => {
    if (!connected || !projectId || !activeWikiPath) {
      setRevisions([]);
      setActiveDiff(null);
      return;
    }
    void invokeKmRpc<WikiRevisionRecord[]>('wikiHistory', { projectId, path: activeWikiPath, limit: 30 })
      .then((revs) => setRevisions(revs))
      .catch(() => setRevisions([]));
  }, [connected, projectId, activeWikiPath, activePage?.version, invokeKmRpc]);

  // Load raw asset text content on selection
  useEffect(() => {
    if (!connected || !activeRawUri) {
      setPreviewAsset(null);
      return;
    }
    void invokeKmRpc<ProjectAssetContent>('assetGet', { uriOrId: activeRawUri, includeContent: true })
      .then((res) => setPreviewAsset(res))
      .catch(() => setPreviewAsset(null));
  }, [connected, activeRawUri, invokeKmRpc]);

  useEffect(() => {
    if (activePage) {
      setDraftTitle(activePage.title);
      setDraftSummary(activePage.summary);
      setDraftContent(activePage.content);
      setEditing(false);
    }
  }, [activePage?.id, activePage?.version]);

  const ingestedAssetUris = useMemo(() => {
    const set = new Set<string>();
    for (const p of pages) {
      for (const uri of p.sourceAssetUris) set.add(uri);
    }
    return set;
  }, [pages]);

  const backlinkCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of mergedGraph.edges) {
      if (e.kind === 'wikilink' && e.target.startsWith('wiki:')) {
        const key = e.target.slice('wiki:'.length);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [mergedGraph.edges]);

  const readerCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of mergedGraph.edges) {
      if ((e.kind === 'pins' || e.kind === 'reads') && e.source.startsWith('wiki:')) {
        const key = e.source.slice('wiki:'.length);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [mergedGraph.edges]);

  const handleRunLocate = async () => {
    const q = searchQuery.trim();
    if (!connected || !q) {
      setLocateHits(null);
      return;
    }
    setBusy(true);
    try {
      const res = await invokeKmRpc<ProjectContextLocateResult>('projectContextLocate', {
        projectId,
        query: q,
        expandLinks: true,
        includeHistory: false,
        limit: 20,
      });
      setLocateHits(res.hits);
    } finally {
      setBusy(false);
    }
  };

  const handleIngestRaw = async (asset: ProjectAssetRecord) => {
    setIngestingAssetId(asset.id);
    setBusy(true);
    try {
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      await refreshAll();
      setSelectedGraphId(`wiki:${res.sourcePagePath}`);
      setInspectorOpen(true);
      setInspectorTab('summary');
      onNotice?.(
        `Ingest 完成（${res.compiledBy === 'llm_fast' ? 'Fast LLM' : '结构摘要'}）→ ${res.sourcePagePath}`,
      );
    } catch (err) {
      onNotice?.(`Ingest 失败：${err instanceof Error ? err.message : String(err)}`);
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
        setSelectedGraphId(`wiki:${res.sourcePagePath}`);
        setInspectorOpen(true);
        onNotice?.(`已保存原典并编译至 ${res.sourcePagePath}`);
      } else {
        await refreshAll();
        setSelectedGraphId(`raw:${asset.uri}`);
        setInspectorOpen(true);
        onNotice?.(`已归档不可变原典 raw/${asset.name}`);
      }
    } catch (err) {
      onNotice?.(`保存原典失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadFile = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const isText =
        file.type.startsWith('text/') ||
        /\.(md|txt|json|yaml|yml|ts|tsx|js|py|csv|sql|html|css)$/i.test(file.name);
      if (isText) {
        const textContent = await file.text();
        const saved = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
          projectId,
          name: file.name,
          kind: 'document',
          mimeType: file.type || 'text/plain',
          textContent,
          indexInKb: true,
        });
        await refreshAll();
        setSelectedGraphId(`raw:${saved.uri}`);
        onNotice?.(`已上传原典 raw/${saved.name}`);
      } else {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
        const saved = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
          projectId,
          name: file.name,
          kind: file.type.startsWith('image/') ? 'image' : 'file',
          mimeType: file.type || 'application/octet-stream',
          dataBase64: btoa(bin),
        });
        await refreshAll();
        setSelectedGraphId(`raw:${saved.uri}`);
        onNotice?.(`已上传原典 raw/${saved.name}`);
      }
    } catch (err) {
      onNotice?.(`上传失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePage = async () => {
    const p = newPagePath.trim();
    if (!p) return;
    const title = newPageTitle.trim() || p.split('/').pop()?.replace(/\.md$/i, '') || '新知识页';
    setBusy(true);
    try {
      await invokeKmRpc('wikiWrite', {
        projectId,
        path: p,
        title,
        summary: `${title} · 核心摘要`,
        content: `# ${title}\n\n- 核心结论：\n- 关联页面：[[index]]\n`,
        logSummary: `新建页面 ${p}`,
      });
      setShowNewPage(false);
      setNewPageTitle('');
      await refreshAll();
      setSelectedGraphId(`wiki:${p.startsWith('wiki/') || p.toLowerCase() === 'schema.md' ? p : `wiki/${p}`}`);
      setInspectorOpen(true);
      setInspectorTab('full');
      setEditing(true);
      onNotice?.(`已新建页面 ${p}`);
    } catch (err) {
      onNotice?.(`新建页面失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSavePage = async () => {
    if (!activePage) return;
    setBusy(true);
    try {
      await invokeKmRpc('wikiWrite', {
        projectId,
        path: activePage.path,
        title: draftTitle.trim() || activePage.title,
        summary: draftSummary.trim() || undefined,
        content: draftContent,
        logSummary: `人工更新「${draftTitle.trim() || activePage.title}」`,
      });
      setEditing(false);
      await refreshAll();
      onNotice?.(`已保存 ${activePage.path}`);
    } catch (err) {
      onNotice?.(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePage = async () => {
    if (!activePage) return;
    setBusy(true);
    try {
      await invokeKmRpc('wikiDelete', { projectId, path: activePage.path });
      setSelectedGraphId('');
      await refreshAll();
      onNotice?.(`已删除 ${activePage.path}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePromoteOrDemote = async (wikiPath: string, action: 'promote' | 'demote') => {
    if (!activeWorkflow || !selectedSopProjection || !invokeWorkflowRpc) {
      onNotice?.('当前独立视图未连接流程写权限');
      return;
    }
    const def = structuredClone(activeWorkflow.definition);
    const pinned = new Set(def.contextPolicy?.pinnedWikiPaths ?? []);
    const targetNode = def.nodes.find((n) => n.id === selectedSopProjection.nodeId);
    if (!targetNode) return;
    const cfg = (targetNode.config ?? {}) as Record<string, unknown>;
    const ctxCfg =
      cfg.contextConfig && typeof cfg.contextConfig === 'object'
        ? { ...(cfg.contextConfig as Record<string, unknown>) }
        : {};
    const reads = new Set<string>(Array.isArray(ctxCfg.readWikiPaths) ? ctxCfg.readWikiPaths.map(String) : []);

    if (action === 'promote') {
      pinned.add(wikiPath);
      reads.delete(wikiPath);
    } else {
      pinned.delete(wikiPath);
      reads.add(wikiPath);
    }

    def.contextPolicy = {
      snapshotMode: def.contextPolicy?.snapshotMode ?? 'live_latest',
      maxContextTokens: def.contextPolicy?.maxContextTokens ?? 6000,
      autoSnapshotOnComplete: def.contextPolicy?.autoSnapshotOnComplete ?? true,
      pinnedWikiPaths: [...pinned],
    };
    ctxCfg.readWikiPaths = [...reads];
    targetNode.config = { ...cfg, contextConfig: ctxCfg };

    setBusy(true);
    try {
      await invokeWorkflowRpc('saveWorkflow', {
        workflowId: activeWorkflow.id,
        slug: activeWorkflow.slug,
        name: activeWorkflow.name,
        projectId: activeWorkflow.projectId ?? projectId,
        definition: def,
      });
      await refreshAll();
      onNotice?.(action === 'promote' ? `已将 ${wikiPath} 升格为必读全文` : `已将 ${wikiPath} 降为按需摘要`);
    } catch (err) {
      onNotice?.(`更新流程配置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunLint = async () => {
    setBusy(true);
    try {
      const report = await invokeKmRpc<WikiLintReport>('wikiLint', { projectId });
      setLintReport(report);
      setView('graph');
      setGraphFilter('lint');
      const firstIssueNode = mergedGraph.nodes.find((n) => n.lintIssue);
      if (firstIssueNode) {
        setSelectedGraphId(firstIssueNode.id);
        setInspectorOpen(true);
        setInspectorTab('summary');
      }
      onNotice?.(
        report.issues.length === 0 ? 'Lint 体检通过：0 项异常' : `Lint 检出 ${report.issues.length} 项待处理`,
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSnapshot = async () => {
    setBusy(true);
    try {
      const label = `快照 · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
      await invokeKmRpc('contextSnapshotCreate', { projectId, label });
      await refreshAll();
      onNotice?.(`已固化知识库快照：${label}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExportWiki = async () => {
    if (!workingDir) return;
    setBusy(true);
    try {
      await invokeKmRpc('wikiExportToDir', { projectId, targetDir: workingDir });
      onNotice?.(`已导出至 ${workingDir}/.rakko/wiki/`);
    } catch (err) {
      onNotice?.(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const l0Pages = useMemo(() => pages.filter((p) => classifyTier(p.path) === 'L0'), [pages]);
  const l1Pages = useMemo(() => pages.filter((p) => classifyTier(p.path) === 'L1'), [pages]);
  const lintCount = lintReport ? lintReport.issues.length : mergedGraph.lintCount;

  const selectGraphNode = (node: PositionedGraphNode) => {
    setSelectedGraphId(node.id);
    setInspectorOpen(true);
    setInspectorTab('relations');
  };

  return (
    <div className="rk-uk-shell">
      {/* Top Quiet Bar */}
      <header className="rk-uk-topbar">
        <div className="rk-uk-topbar-left">
          <strong className="rk-uk-heading">{projectName}</strong>
          {activeWorkflow && <span className="rk-pill font-mono">@{activeWorkflow.slug}</span>}
        </div>

        <div className="rk-uk-segmented" role="tablist" aria-label="知识库视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'workflow'}
            className={`rk-uk-seg-btn${view === 'workflow' ? ' active' : ''}`}
            onClick={() => setView('workflow')}
          >
            按流程节点
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'tiers'}
            className={`rk-uk-seg-btn${view === 'tiers' ? ' active' : ''}`}
            onClick={() => setView('tiers')}
          >
            按摘要层级
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'graph'}
            className={`rk-uk-seg-btn${view === 'graph' ? ' active' : ''}`}
            onClick={() => setView('graph')}
          >
            关系图谱
          </button>
        </div>

        <div className="rk-uk-topbar-right">
          <button
            type="button"
            className={lintCount > 0 ? 'rk-pill-warn' : 'rk-btn-ghost'}
            disabled={busy}
            onClick={() => void handleRunLint()}
          >
            Lint ({lintCount})
          </button>
          <button type="button" className="rk-btn-ghost" onClick={() => setShowSnapshotsModal(true)}>
            快照 ({snapshots.length})
          </button>
          <button type="button" className="rk-btn-ghost" onClick={() => setShowNewPage(true)}>
            + 新建页
          </button>
          <button type="button" className="rk-btn-ghost" onClick={() => setShowPasteRaw(true)}>
            + 粘贴原典
          </button>
          <button type="button" className="rk-btn-ghost" disabled={busy || !workingDir} onClick={() => void handleExportWiki()}>
            导出
          </button>
        </div>
      </header>

      {/* Main Split: Workspace + Right Inspector */}
      <div className="rk-uk-body">
        <section className={`rk-uk-workspace${view === 'graph' ? ' graph-mode' : ''}`}>
          {/* VIEW 1: WORKFLOW / NODE VIEW */}
          {view === 'workflow' && (
            <>
              {workflows.length === 0 ? (
                <div className="rk-flat-card rk-uk-empty-box">
                  <strong style={{ fontSize: 14 }}>当前项目尚未绑定 SOP 流程</strong>
                  <p style={{ margin: '4px 0 10px', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    在「流程」菜单为本项目创建或绑定 SOP 后，此处将按节点展示每个 Agent 的必读全文、1-hop 关联摘要与写入产物。
                  </p>
                  <div className="rk-capsules">
                    <button type="button" className="rk-btn-solid" onClick={() => setView('tiers')}>
                      先看按摘要层级视图
                    </button>
                    <button type="button" className="rk-btn-ghost" onClick={() => setView('graph')}>
                      查看 Wiki 关系图谱
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="rk-uk-sop-header">
                    <div className="rk-capsules">
                      <strong style={{ fontSize: 13.5 }}>绑定流程：</strong>
                      {workflows.length > 1 ? (
                        <select
                          className="rk-field"
                          style={{ width: 'auto', padding: '4px 8px' }}
                          value={activeWorkflow?.id ?? ''}
                          onChange={(e) => setSelectedWorkflowId(e.target.value)}
                        >
                          {workflows.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.name} (@{w.slug})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span style={{ fontWeight: 600 }}>{activeWorkflow?.name}</span>
                      )}
                    </div>
                    {selectedSopProjection && (
                      <button
                        type="button"
                        className="rk-btn-ghost"
                        onClick={() => {
                          setSelectedGraphId(`sop:${selectedSopProjection.workflowId}:${selectedSopProjection.nodeId}`);
                          setGraphFilter('1hop');
                          setView('graph');
                          setInspectorOpen(true);
                        }}
                      >
                        在图谱中高亮该节点 ↗
                      </button>
                    )}
                  </div>

                  {/* Horizontal SOP Node Strip */}
                  <div className="rk-uk-sop-strip">
                    {(activeWorkflow?.definition.nodes ?? []).map((n, idx) => {
                      const proj = activeWorkflow ? computeSopNodeContextSummary(activeWorkflow, n, pages) : null;
                      const isActive = n.id === selectedSopNodeId;
                      return (
                        <div key={n.id} className="rk-uk-sop-step-wrap">
                          <button
                            type="button"
                            className={`rk-uk-sop-node${isActive ? ' active' : ''}`}
                            onClick={() => setSelectedSopNodeId(n.id)}
                          >
                            <div className="rk-uk-sop-node-meta tabular-nums">
                              <span>{String(idx + 1).padStart(2, '0')}</span>
                              <span className="font-mono">
                                {proj?.teammateSlug ? `@${proj.teammateSlug}` : n.type}
                              </span>
                            </div>
                            <div className="rk-uk-sop-node-title">{n.label?.trim() || n.id}</div>
                            {proj && (
                              <div className="rk-uk-sop-node-stats tabular-nums">
                                必读 {proj.pinnedPages.length} · 摘要 {proj.readPages.length + proj.oneHopNeighbors.length} · 写{' '}
                                {proj.writePaths.length}
                              </div>
                            )}
                          </button>
                          {idx < (activeWorkflow?.definition.nodes.length ?? 0) - 1 && (
                            <span className="rk-uk-sop-arrow">→</span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Token Budget Comparison Card */}
                  {selectedSopProjection && (() => {
                    const used = tieredBudgetMode
                      ? selectedSopProjection.estimatedTokensTiered
                      : selectedSopProjection.estimatedTokensLegacy;
                    const pct = Math.min(100, Math.round((used / selectedSopProjection.budgetTokens) * 100));
                    const over = used > selectedSopProjection.budgetTokens;
                    const pinPct = Math.round(pct * 0.52);
                    const readPct = Math.round(pct * 0.30);
                    const hopPct = tieredBudgetMode ? Math.max(0, pct - pinPct - readPct) : 0;
                    return (
                      <>
                        <div className="rk-flat-card rk-uk-budget-card">
                          <div className="rk-approval-head">
                            <div className="rk-capsules">
                              <strong style={{ fontSize: 13 }}>
                                {selectedSopProjection.nodeLabel} · 上下文注入预算
                              </strong>
                              <span className={`${over ? 'rk-pill-danger' : 'rk-pill-ok'} tabular-nums`}>
                                {used.toLocaleString()} / {selectedSopProjection.budgetTokens.toLocaleString()} tokens
                                {over
                                  ? ' · 超预算将截断'
                                  : selectedSopProjection.savedPercent > 0 && tieredBudgetMode
                                    ? ` · 省 ${selectedSopProjection.savedPercent}%`
                                    : ''}
                              </span>
                            </div>
                            <div className="rk-uk-segmented compact">
                              <button
                                type="button"
                                className={`rk-uk-seg-btn${tieredBudgetMode ? ' active' : ''}`}
                                onClick={() => setTieredBudgetMode(true)}
                              >
                                分级摘要 + 1-hop
                              </button>
                              <button
                                type="button"
                                className={`rk-uk-seg-btn${!tieredBudgetMode ? ' active' : ''}`}
                                onClick={() => setTieredBudgetMode(false)}
                              >
                                全文硬塞对比
                              </button>
                            </div>
                          </div>
                          <div className="rk-uk-budget-track">
                            {over ? (
                              <div className="rk-uk-budget-seg over" style={{ width: '100%' }} />
                            ) : (
                              <>
                                <div className="rk-uk-budget-seg pin" style={{ width: `${pinPct}%` }} />
                                <div className="rk-uk-budget-seg read" style={{ width: `${readPct}%` }} />
                                <div className="rk-uk-budget-seg hop" style={{ width: `${hopPct}%` }} />
                              </>
                            )}
                          </div>
                          <div className="rk-uk-budget-legend tabular-nums">
                            <span>Pinned 必读全文 ({selectedSopProjection.pinnedPages.length})</span>
                            <span>Read 按需摘要 ({selectedSopProjection.readPages.length})</span>
                            <span>1-hop 双向邻居摘要 ({tieredBudgetMode ? selectedSopProjection.oneHopNeighbors.length : 0})</span>
                          </div>
                        </div>

                        {/* 3 Context Buckets */}
                        <div className="rk-uk-buckets">
                          <div className="rk-uk-bucket">
                            <div className="rk-approval-head">
                              <strong>必读全文（Pinned）</strong>
                              <span className="rk-pill tabular-nums">{selectedSopProjection.pinnedPages.length}</span>
                            </div>
                            <div className="rk-uk-bucket-desc">节点启动时完整注入，确保硬约束不丢失</div>
                            {selectedSopProjection.pinnedPages.length === 0 ? (
                              <div className="rk-uk-empty-inline">暂未配置必读页（可从中间栏升格）</div>
                            ) : (
                              selectedSopProjection.pinnedPages.map((p) => (
                                <div
                                  key={p.id}
                                  className={`rk-uk-doc-card${selectedGraphId === `wiki:${p.path}` ? ' selected' : ''}`}
                                  onClick={() => {
                                    setSelectedGraphId(`wiki:${p.path}`);
                                    setInspectorOpen(true);
                                  }}
                                >
                                  <div className="rk-uk-doc-title">{p.title}</div>
                                  <div className="rk-uk-doc-summary">{p.summary || '（无摘要）'}</div>
                                  <div className="rk-uk-doc-foot">
                                    <span className="font-mono">{p.path} · v{p.version}</span>
                                    {invokeWorkflowRpc && (
                                      <button
                                        type="button"
                                        className="rk-uk-mini-link"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handlePromoteOrDemote(p.path, 'demote');
                                        }}
                                      >
                                        降为摘要
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))
                            )}
                          </div>

                          <div className="rk-uk-bucket">
                            <div className="rk-approval-head">
                              <strong>关联摘要（Read + 1-hop）</strong>
                              <span className="rk-pill tabular-nums">
                                {selectedSopProjection.readPages.length +
                                  (tieredBudgetMode ? selectedSopProjection.oneHopNeighbors.length : 0)}
                              </span>
                            </div>
                            <div className="rk-uk-bucket-desc">先注一句话摘要与图谱关系，命中再调 wiki_read 读全文</div>
                            {selectedSopProjection.readPages.map((p) => (
                              <div
                                key={p.id}
                                className={`rk-uk-doc-card${selectedGraphId === `wiki:${p.path}` ? ' selected' : ''}`}
                                onClick={() => {
                                  setSelectedGraphId(`wiki:${p.path}`);
                                  setInspectorOpen(true);
                                }}
                              >
                                <div className="rk-approval-head">
                                  <span className="rk-uk-doc-title">{p.title}</span>
                                  <span className="rk-pill">Read</span>
                                </div>
                                <div className="rk-uk-doc-summary">{p.summary || '（无摘要）'}</div>
                                <div className="rk-uk-doc-foot">
                                  <span className="font-mono">{p.path}</span>
                                  {invokeWorkflowRpc && (
                                    <button
                                      type="button"
                                      className="rk-uk-mini-link"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handlePromoteOrDemote(p.path, 'promote');
                                      }}
                                    >
                                      升为必读
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                            {tieredBudgetMode &&
                              selectedSopProjection.oneHopNeighbors.map((h) => (
                                <div
                                  key={`${h.page.id}-${h.relation}`}
                                  className={`rk-uk-doc-card${selectedGraphId === `wiki:${h.page.path}` ? ' selected' : ''}`}
                                  onClick={() => {
                                    setSelectedGraphId(`wiki:${h.page.path}`);
                                    setInspectorOpen(true);
                                    setInspectorTab('relations');
                                  }}
                                >
                                  <div className="rk-approval-head">
                                    <span className="rk-uk-doc-title">{h.page.title}</span>
                                    <span className="rk-pill-ok">
                                      {h.relation === 'backlink' ? '← 反链' : '→ 出链'}
                                    </span>
                                  </div>
                                  <div className="rk-uk-doc-summary">{h.page.summary || '（无摘要）'}</div>
                                  <div className="rk-uk-doc-foot">
                                    <span className="font-mono">via {h.viaPath}</span>
                                    {invokeWorkflowRpc && (
                                      <button
                                        type="button"
                                        className="rk-uk-mini-link"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handlePromoteOrDemote(h.page.path, 'promote');
                                        }}
                                      >
                                        固定为必读
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            {selectedSopProjection.readPages.length === 0 &&
                              selectedSopProjection.oneHopNeighbors.length === 0 && (
                                <div className="rk-uk-empty-inline">该节点暂无直读或 1-hop 关联页</div>
                              )}
                          </div>

                          <div className="rk-uk-bucket">
                            <div className="rk-approval-head">
                              <strong>写入与沉淀（Write）</strong>
                              <span className="rk-pill tabular-nums">{selectedSopProjection.writePaths.length}</span>
                            </div>
                            <div className="rk-uk-bucket-desc">节点产出回写至 Wiki 并同步归档 raw/ 原典</div>
                            {selectedSopProjection.writePaths.length === 0 ? (
                              <div className="rk-uk-empty-inline">只读/审批节点（运行摘要将自动沉淀至 wiki/outputs/）</div>
                            ) : (
                              selectedSopProjection.writePaths.map((wp) => {
                                const found = pages.find((p) => p.path === wp);
                                return (
                                  <div
                                    key={wp}
                                    className={`rk-uk-doc-card${selectedGraphId === `wiki:${wp}` ? ' selected' : ''}`}
                                    onClick={() => {
                                      if (found) {
                                        setSelectedGraphId(`wiki:${found.path}`);
                                        setInspectorOpen(true);
                                      }
                                    }}
                                  >
                                    <div className="rk-uk-doc-title">{found?.title ?? wp}</div>
                                    <div className="rk-uk-doc-summary">
                                      {found?.summary ?? '尚未生成，将在该节点首次运行后自动创建'}
                                    </div>
                                    <div className="rk-uk-doc-foot">
                                      <span className="font-mono">{wp}</span>
                                      <span className="rk-pill tabular-nums">
                                        下游 {readerCountByPath.get(wp) ?? 0} 节点消费
                                      </span>
                                    </div>
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </div>
                      </>
                    );
                  })()}
                </>
              )}
            </>
          )}

          {/* VIEW 2: SUMMARY TIERS VIEW */}
          {view === 'tiers' && (
            <>
              <div className="rk-uk-tier-toolbar">
                <div className="rk-capsules">
                  <button
                    type="button"
                    className={`rk-kg-pill${tierFilter === 'all' ? ' active' : ''}`}
                    onClick={() => setTierFilter('all')}
                  >
                    全部 ({pages.length + assets.length})
                  </button>
                  <button
                    type="button"
                    className={`rk-kg-pill${tierFilter === 'L0' ? ' active' : ''}`}
                    onClick={() => setTierFilter('L0')}
                  >
                    L0 索引与公约 ({l0Pages.length})
                  </button>
                  <button
                    type="button"
                    className={`rk-kg-pill${tierFilter === 'L1' ? ' active' : ''}`}
                    onClick={() => setTierFilter('L1')}
                  >
                    L1 编译摘要 ({l1Pages.length})
                  </button>
                  <button
                    type="button"
                    className={`rk-kg-pill${tierFilter === 'L2' ? ' active' : ''}`}
                    onClick={() => setTierFilter('L2')}
                  >
                    L2 不可变原典 ({assets.length})
                  </button>
                </div>

                <div className="rk-capsules">
                  <input
                    className="rk-field"
                    style={{ width: 220 }}
                    placeholder="定位摘要 / 反链 / 原典…"
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      if (!e.target.value.trim()) setLocateHits(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleRunLocate();
                    }}
                  />
                  <button type="button" className="rk-btn-ghost" onClick={() => void handleRunLocate()}>
                    搜索
                  </button>
                  <label className="rk-btn-ghost" style={{ cursor: 'pointer' }}>
                    上传原典
                    <input type="file" style={{ display: 'none' }} onChange={(e) => void handleUploadFile(e)} />
                  </label>
                </div>
              </div>

              {locateHits && (
                <div className="rk-flat-card" style={{ gap: 8 }}>
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12.5 }}>定位命中 ({locateHits.length})</strong>
                    <button type="button" className="rk-uk-mini-link" onClick={() => setLocateHits(null)}>
                      清除搜索
                    </button>
                  </div>
                  <div className="rk-uk-tier-grid">
                    {locateHits.map((h) => (
                      <div
                        key={h.coordinate}
                        className="rk-uk-summary-card"
                        onClick={() => {
                          if (h.source === 'asset') setSelectedGraphId(`raw:${h.coordinate}`);
                          else if (h.path) setSelectedGraphId(`wiki:${h.path}`);
                          setInspectorOpen(true);
                        }}
                      >
                        <div className="rk-approval-head">
                          <span className="font-mono rk-uk-card-path">{h.path ?? h.coordinate}</span>
                          {h.viaRelation && (
                            <span className="rk-pill-ok">
                              {h.viaRelation === 'backlink' ? '← 反链扩展' : '→ 出链扩展'}
                            </span>
                          )}
                        </div>
                        <div className="rk-uk-doc-title">{h.title}</div>
                        <div className="rk-uk-doc-summary">{h.snippet}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(tierFilter === 'all' || tierFilter === 'L0') && (
                <div className="rk-uk-tier-section">
                  <div className="rk-uk-tier-head">
                    <strong>L0 · 公约与路由总索引</strong>
                    <span>每次会话自动注入 ≤3KB，作为 Agent 全局知识地图</span>
                  </div>
                  <div className="rk-uk-tier-grid">
                    {l0Pages.map((p) => (
                      <div
                        key={p.id}
                        className={`rk-uk-summary-card${selectedGraphId === `wiki:${p.path}` ? ' selected' : ''}`}
                        onClick={() => {
                          setSelectedGraphId(`wiki:${p.path}`);
                          setInspectorOpen(true);
                        }}
                      >
                        <div className="rk-approval-head">
                          <span className="font-mono rk-uk-card-path">{p.path}</span>
                          <span className="rk-pill">v{p.version}</span>
                        </div>
                        <div className="rk-uk-doc-title">{p.title}</div>
                        <div className="rk-uk-doc-summary">{p.summary || '项目总索引与公约'}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(tierFilter === 'all' || tierFilter === 'L1') && (
                <div className="rk-uk-tier-section">
                  <div className="rk-uk-tier-head">
                    <strong>L1 · 编译摘要与主题页（wiki/）</strong>
                    <span>默认先看一句话摘要与引用关系，点击卡片在右侧下钻全文或 Diff</span>
                  </div>
                  <div className="rk-uk-tier-grid">
                    {l1Pages.map((p) => {
                      const sec = classifyWikiSection(p.path);
                      const bl = backlinkCountByPath.get(p.path) ?? 0;
                      const rd = readerCountByPath.get(p.path) ?? 0;
                      return (
                        <div
                          key={p.id}
                          className={`rk-uk-summary-card${selectedGraphId === `wiki:${p.path}` ? ' selected' : ''}`}
                          onClick={() => {
                            setSelectedGraphId(`wiki:${p.path}`);
                            setInspectorOpen(true);
                          }}
                        >
                          <div className="rk-approval-head">
                            <span className="font-mono rk-uk-card-path">{p.path}</span>
                            <span className="rk-pill">{sec}</span>
                          </div>
                          <div className="rk-uk-doc-title">{p.title}</div>
                          <div className="rk-uk-doc-summary">{p.summary || p.content.slice(0, 120)}</div>
                          <div className="rk-uk-doc-foot tabular-nums">
                            <span>反链 {bl} · 节点在读 {rd}</span>
                            <span className="font-mono">
                              {p.updatedByTeammate ? `@${p.updatedByTeammate} · ` : ''}v{p.version}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                    {l1Pages.length === 0 && (
                      <div className="rk-uk-empty-inline">暂无 L1 摘要页，可先投入原典并执行 Ingest 或新建页面。</div>
                    )}
                  </div>
                </div>
              )}

              {(tierFilter === 'all' || tierFilter === 'L2') && (
                <div className="rk-uk-tier-section">
                  <div className="rk-uk-tier-head">
                    <strong>L2 · 不可变原典区（raw/）</strong>
                    <span>原始文档、对话与产出只追加不改写，未编译项可一键 Ingest 生成摘要</span>
                  </div>
                  <div className="rk-uk-tier-grid">
                    {assets.map((a) => {
                      const compiled = ingestedAssetUris.has(a.uri);
                      return (
                        <div
                          key={a.id}
                          className={`rk-uk-summary-card${selectedGraphId === `raw:${a.uri}` ? ' selected' : ''}`}
                          onClick={() => {
                            setSelectedGraphId(`raw:${a.uri}`);
                            setInspectorOpen(true);
                          }}
                        >
                          <div className="rk-approval-head">
                            <span className="font-mono rk-uk-card-path">raw/{a.name}</span>
                            <span className={compiled ? 'rk-pill-ok' : 'rk-pill-warn'}>
                              {compiled ? '已编译' : '待 Ingest'}
                            </span>
                          </div>
                          <div className="rk-uk-doc-title">{a.name}</div>
                          <div className="rk-uk-doc-foot tabular-nums">
                            <span>{formatBytes(a.sizeBytes)} · {a.mimeType}</span>
                            {!compiled && (
                              <button
                                type="button"
                                className="rk-uk-mini-link"
                                disabled={ingestingAssetId === a.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleIngestRaw(a);
                                }}
                              >
                                {ingestingAssetId === a.id ? '编译中…' : '一键 Ingest'}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {assets.length === 0 && (
                      <div className="rk-uk-empty-inline">暂无原典资产，点击右上角「+ 粘贴原典」或「上传原典」。</div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* VIEW 3: INTERACTIVE KNOWLEDGE GRAPH */}
          {view === 'graph' && (
            <KnowledgeGraphCanvas
              graph={mergedGraph}
              selectedId={selectedGraphId}
              neighborhood={selectedNeighborhood}
              filter={graphFilter}
              onFilterChange={setGraphFilter}
              onSelectNode={selectGraphNode}
            />
          )}
        </section>

        {/* SHARED RIGHT INSPECTOR DRAWER */}
        {inspectorOpen && (activePage || activeAsset || activeGraphSopNode) && (
          <aside className="rk-uk-inspector" aria-label="知识检视抽屉">
            <div className="rk-uk-insp-head">
              <div style={{ minWidth: 0 }}>
                <div className="rk-uk-insp-title">
                  {activePage?.title ?? activeAsset?.name ?? activeGraphSopNode?.nodeLabel}
                </div>
                <div className="rk-uk-insp-path font-mono">
                  {activePage
                    ? `${activePage.path} · v${activePage.version}`
                    : activeAsset
                      ? `raw/${activeAsset.name} · ${formatBytes(activeAsset.sizeBytes)}`
                      : `SOP @${activeGraphSopNode?.workflowSlug} · ${activeGraphSopNode?.nodeId}`}
                </div>
              </div>
              <button type="button" className="rk-btn-ghost" onClick={() => setInspectorOpen(false)}>
                收起
              </button>
            </div>

            {activeGraphSopNode ? (
              <div className="rk-uk-insp-body">
                <div className="rk-uk-impact-box">
                  节点执行时优先注入 <strong>{activeGraphSopNode.pinnedPages.length} 篇必读全文</strong> +{' '}
                  <strong>
                    {activeGraphSopNode.readPages.length + activeGraphSopNode.oneHopNeighbors.length} 条摘要与 1-hop 邻接
                  </strong>
                  （约 {activeGraphSopNode.estimatedTokensTiered} tokens）。
                </div>
                <button
                  type="button"
                  className="rk-btn-solid"
                  onClick={() => {
                    setSelectedWorkflowId(activeGraphSopNode.workflowId);
                    setSelectedSopNodeId(activeGraphSopNode.nodeId);
                    setView('workflow');
                  }}
                >
                  切到流程视图调整该节点上下文
                </button>
              </div>
            ) : (
              <>
                <div className="rk-uk-insp-tabs">
                  <button
                    type="button"
                    className={`rk-uk-insp-tab${inspectorTab === 'summary' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('summary')}
                  >
                    摘要
                  </button>
                  <button
                    type="button"
                    className={`rk-uk-insp-tab${inspectorTab === 'relations' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('relations')}
                  >
                    关系
                  </button>
                  <button
                    type="button"
                    className={`rk-uk-insp-tab${inspectorTab === 'agent' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('agent')}
                  >
                    Agent 视角
                  </button>
                  <button
                    type="button"
                    className={`rk-uk-insp-tab${inspectorTab === 'full' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('full')}
                  >
                    {activePage ? '全文 / 编辑' : '原文'}
                  </button>
                  {activePage && (
                    <button
                      type="button"
                      className={`rk-uk-insp-tab${inspectorTab === 'history' ? ' active' : ''}`}
                      onClick={() => setInspectorTab('history')}
                    >
                      历史 ({revisions.length})
                    </button>
                  )}
                </div>

                <div className="rk-uk-insp-body">
                  {inspectorTab === 'summary' && (
                    <>
                      <div className="rk-uk-summary-box">
                        {activePage
                          ? activePage.summary || '（该页面暂未填写一句话摘要）'
                          : previewAsset?.textContent?.slice(0, 260) ||
                            `${activeAsset?.kind} · ${activeAsset?.mimeType}（不可变原典）`}
                      </div>
                      {activeAsset && !ingestedAssetUris.has(activeAsset.uri) && (
                        <div className="rk-uk-warn-box">
                          <strong>未编译原典：</strong>尚未通过 Ingest 生成摘要页，SOP 节点当前无法直接检索其摘要。
                          <div style={{ marginTop: 8 }}>
                            <button
                              type="button"
                              className="rk-btn-solid"
                              disabled={busy}
                              onClick={() => void handleIngestRaw(activeAsset)}
                            >
                              立即一键 Ingest 编译
                            </button>
                          </div>
                        </div>
                      )}
                      {activePage && selectedNeighborhood && (
                        <div className="rk-uk-impact-box">
                          <strong>反向影响分析：</strong>修改此页将影响{' '}
                          <strong>{selectedNeighborhood.backlinkNodes.length} 篇反链文档</strong> 与{' '}
                          <strong>{selectedNeighborhood.readingSopNodes.length} 个下游 SOP 节点</strong>
                          {selectedNeighborhood.readingSopNodes.length > 0
                            ? `（${selectedNeighborhood.readingSopNodes.map((n) => n.label).join('、')}）`
                            : ''}
                          。
                        </div>
                      )}
                      <div className="rk-capsules">
                        <button type="button" className="rk-btn-ghost" onClick={() => setInspectorTab('agent')}>
                          查看 Agent 摘要 JSON
                        </button>
                        <button type="button" className="rk-btn-ghost" onClick={() => setInspectorTab('full')}>
                          展开全文
                        </button>
                      </div>
                    </>
                  )}

                  {inspectorTab === 'relations' && selectedNeighborhood && (
                    <>
                      {selectedNeighborhood.rawSourceNodes.length > 0 && (
                        <div className="rk-uk-rel-group">
                          <div className="rk-section-label">溯源原典（compiled_from）</div>
                          {selectedNeighborhood.rawSourceNodes.map((n) => (
                            <button key={n.id} type="button" className="rk-uk-rel-row" onClick={() => selectGraphNode(n)}>
                              <span>{n.label}</span>
                              <span className="rk-pill-warn">raw/</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {selectedNeighborhood.compiledTargetNodes.length > 0 && (
                        <div className="rk-uk-rel-group">
                          <div className="rk-section-label">已编译摘要页</div>
                          {selectedNeighborhood.compiledTargetNodes.map((n) => (
                            <button key={n.id} type="button" className="rk-uk-rel-row" onClick={() => selectGraphNode(n)}>
                              <span>{n.label}</span>
                              <span className="rk-pill-ok">wiki/</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="rk-uk-rel-group">
                        <div className="rk-section-label">
                          被谁引用 · 反链 Backlinks ({selectedNeighborhood.backlinkNodes.length})
                        </div>
                        {selectedNeighborhood.backlinkNodes.length === 0 ? (
                          <div className="rk-uk-empty-inline">暂无反向引用</div>
                        ) : (
                          selectedNeighborhood.backlinkNodes.map((n) => (
                            <button key={n.id} type="button" className="rk-uk-rel-row" onClick={() => selectGraphNode(n)}>
                              <span>{n.label}</span>
                              <span className="rk-pill-ok">← 反链</span>
                            </button>
                          ))
                        )}
                      </div>
                      <div className="rk-uk-rel-group">
                        <div className="rk-section-label">
                          引用了 · 出链 Outbound ({selectedNeighborhood.outboundNodes.length})
                        </div>
                        {selectedNeighborhood.outboundNodes.length === 0 ? (
                          <div className="rk-uk-empty-inline">暂无出链</div>
                        ) : (
                          selectedNeighborhood.outboundNodes.map((n) => (
                            <button key={n.id} type="button" className="rk-uk-rel-row" onClick={() => selectGraphNode(n)}>
                              <span>{n.label}</span>
                              <span className="rk-pill">→ 引用</span>
                            </button>
                          ))
                        )}
                      </div>
                      <div className="rk-uk-rel-group">
                        <div className="rk-section-label">
                          关联 SOP 节点 ({selectedNeighborhood.readingSopNodes.length + selectedNeighborhood.writingSopNodes.length})
                        </div>
                        {selectedNeighborhood.readingSopNodes.map((n) => (
                          <button
                            key={n.id}
                            type="button"
                            className="rk-uk-rel-row"
                            onClick={() => {
                              if (n.workflowId) setSelectedWorkflowId(n.workflowId);
                              if (n.nodeId) setSelectedSopNodeId(n.nodeId);
                              setView('workflow');
                            }}
                          >
                            <span>{n.label}</span>
                            <span className="rk-pill">读取</span>
                          </button>
                        ))}
                        {selectedNeighborhood.writingSopNodes.map((n) => (
                          <button
                            key={n.id}
                            type="button"
                            className="rk-uk-rel-row"
                            onClick={() => {
                              if (n.workflowId) setSelectedWorkflowId(n.workflowId);
                              if (n.nodeId) setSelectedSopNodeId(n.nodeId);
                              setView('workflow');
                            }}
                          >
                            <span>{n.label}</span>
                            <span className="rk-pill-ok">写入</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {inspectorTab === 'agent' && (
                    <>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        Agent 运行时调用 <code className="font-mono">wiki_neighbors</code> 收到的结构化图谱摘要（省 Token 防盲读全文）：
                      </div>
                      <pre className="rk-uk-code-block font-mono">
                        {neighborsResult ? JSON.stringify(neighborsResult, null, 2) : '加载中…'}
                      </pre>
                    </>
                  )}

                  {inspectorTab === 'full' && (
                    <>
                      {activePage ? (
                        editing ? (
                          <div className="rk-rp-stack" style={{ gap: 8 }}>
                            <input
                              className="rk-field"
                              value={draftTitle}
                              onChange={(e) => setDraftTitle(e.target.value)}
                              placeholder="页面标题"
                            />
                            <input
                              className="rk-field"
                              value={draftSummary}
                              onChange={(e) => setDraftSummary(e.target.value)}
                              placeholder="一句话摘要（用于 L0/1-hop 节点查询）"
                            />
                            <textarea
                              className="rk-field font-mono"
                              rows={14}
                              value={draftContent}
                              onChange={(e) => setDraftContent(e.target.value)}
                            />
                            <div className="rk-capsules">
                              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSavePage()}>
                                保存新版本
                              </button>
                              <button type="button" className="rk-btn-ghost" onClick={() => setEditing(false)}>
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="rk-capsules">
                              <button type="button" className="rk-btn-ghost" onClick={() => setEditing(true)}>
                                编辑正文与摘要
                              </button>
                              {activePage.path !== 'wiki/index.md' && activePage.path !== 'SCHEMA.md' && (
                                <button type="button" className="rk-btn-ghost" disabled={busy} onClick={() => void handleDeletePage()}>
                                  删除页
                                </button>
                              )}
                            </div>
                            <pre className="rk-uk-code-block" style={{ whiteSpace: 'pre-wrap' }}>
                              {activePage.content}
                            </pre>
                          </>
                        )
                      ) : activeAsset ? (
                        <>
                          <div className="rk-capsules">
                            <span className="rk-pill font-mono">{activeAsset.uri}</span>
                            <button
                              type="button"
                              className="rk-btn-ghost"
                              disabled={busy}
                              onClick={() =>
                                void invokeKmRpc('assetDelete', { assetId: activeAsset.id }).then(() => {
                                  setSelectedGraphId('');
                                  void refreshAll();
                                  onNotice?.(`已删除原典 raw/${activeAsset.name}`);
                                })
                              }
                            >
                              删除原典
                            </button>
                          </div>
                          <pre className="rk-uk-code-block" style={{ whiteSpace: 'pre-wrap' }}>
                            {previewAsset?.textContent ?? '（二进制原典，无法以纯文本预览）'}
                          </pre>
                        </>
                      ) : null}
                    </>
                  )}

                  {inspectorTab === 'history' && activePage && (
                    <>
                      {activeDiff && (
                        <div className="rk-flat-card" style={{ gap: 6 }}>
                          <div className="rk-approval-head">
                            <strong className="font-mono" style={{ fontSize: 11.5 }}>
                              Diff v{activeDiff.fromVersion} → v{activeDiff.toVersion} (+{activeDiff.addedLines}/-{activeDiff.removedLines})
                            </strong>
                            <button type="button" className="rk-uk-mini-link" onClick={() => setActiveDiff(null)}>
                              关闭
                            </button>
                          </div>
                          <pre className="rk-uk-code-block font-mono">{activeDiff.unifiedText || '无文本差异'}</pre>
                        </div>
                      )}
                      {revisions.map((rev) => (
                        <div key={rev.id} className="rk-uk-rel-row" style={{ cursor: 'default' }}>
                          <div>
                            <div className="font-mono" style={{ fontWeight: 600 }}>
                              v{rev.version} {rev.teammateSlug ? `· @${rev.teammateSlug}` : ''}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                              {rev.commitMessage || '版本更新'}
                            </div>
                          </div>
                          <div className="rk-capsules">
                            {rev.version < activePage.version && (
                              <>
                                <button
                                  type="button"
                                  className="rk-uk-mini-link"
                                  onClick={() =>
                                    void invokeKmRpc<WikiDiffResult>('wikiDiff', {
                                      projectId,
                                      path: activePage.path,
                                      fromVersion: rev.version,
                                      toVersion: activePage.version,
                                    }).then((d) => setActiveDiff(d))
                                  }
                                >
                                  Diff
                                </button>
                                <button
                                  type="button"
                                  className="rk-uk-mini-link"
                                  onClick={() =>
                                    void invokeKmRpc('wikiRevert', {
                                      projectId,
                                      path: activePage.path,
                                      targetVersion: rev.version,
                                    }).then(() => {
                                      void refreshAll();
                                      onNotice?.(`已回滚 ${activePage.path} 至 v${rev.version}`);
                                    })
                                  }
                                >
                                  回滚
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </>
            )}
          </aside>
        )}
      </div>

      {/* Modal: Create New Wiki Page */}
      {showNewPage && (
        <div className="rk-modal-backdrop" onClick={() => setShowNewPage(false)}>
          <div className="rk-modal" onClick={(e) => e.stopPropagation()}>
            <strong>新建 Wiki 知识页</strong>
            <input
              className="rk-field font-mono"
              value={newPagePath}
              onChange={(e) => setNewPagePath(e.target.value)}
              placeholder="wiki/concepts/auth-design.md"
            />
            <input
              className="rk-field"
              value={newPageTitle}
              onChange={(e) => setNewPageTitle(e.target.value)}
              placeholder="页面标题"
            />
            <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rk-btn-ghost" onClick={() => setShowNewPage(false)}>
                取消
              </button>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleCreatePage()}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Paste Raw Context */}
      {showPasteRaw && (
        <div className="rk-modal-backdrop" onClick={() => setShowPasteRaw(false)}>
          <div className="rk-modal" onClick={(e) => e.stopPropagation()}>
            <strong>投入不可变原典（L2 raw/）</strong>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              原始内容只追加保存于 <code className="font-mono">raw/</code>（LLM 硬只读），支持保存后立即 Ingest 编译进知识图谱。
            </div>
            <input
              className="rk-field"
              value={rawPasteName}
              onChange={(e) => setRawPasteName(e.target.value)}
              placeholder="文件名（如：需求评审纪要.md）"
            />
            <textarea
              className="rk-field"
              rows={7}
              value={rawPasteContent}
              onChange={(e) => setRawPasteContent(e.target.value)}
              placeholder="粘贴原始需求、会议纪要、接口文档或日志…"
            />
            <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rk-btn-ghost" onClick={() => setShowPasteRaw(false)}>
                取消
              </button>
              <button
                type="button"
                className="rk-btn-ghost"
                disabled={busy || !rawPasteContent.trim()}
                onClick={() => void handleSavePastedRaw(false)}
              >
                仅保存原典
              </button>
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !rawPasteContent.trim()}
                onClick={() => void handleSavePastedRaw(true)}
              >
                保存并立即 Ingest
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Context Snapshots */}
      {showSnapshotsModal && (
        <div className="rk-modal-backdrop" onClick={() => setShowSnapshotsModal(false)}>
          <div className="rk-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rk-approval-head">
              <strong>知识库不可变快照 ({snapshots.length})</strong>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleCreateSnapshot()}>
                + 固化当前快照
              </button>
            </div>
            <div className="rk-rp-stack" style={{ maxHeight: 300, overflowY: 'auto', gap: 6 }}>
              {snapshots.length === 0 ? (
                <div className="rk-uk-empty-inline">暂无快照，固化后可供 SOP 锁版运行与跨版本对比。</div>
              ) : (
                snapshots.map((s, idx) => (
                  <div key={s.id} className="rk-uk-rel-row" style={{ cursor: 'default' }}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{s.label}</div>
                      <div className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                        {Object.keys(s.wikiManifest).length} 页 · {s.assetUris.length} 原典
                      </div>
                    </div>
                    {idx > 0 && snapshots[0] && (
                      <button
                        type="button"
                        className="rk-uk-mini-link"
                        onClick={() =>
                          void invokeKmRpc<ContextSnapshotDiff>('contextSnapshotDiff', {
                            projectId,
                            fromSnapshotId: s.id,
                            toSnapshotId: snapshots[0]!.id,
                          }).then((d) => setSnapshotDiff(d))
                        }
                      >
                        与最新对比
                      </button>
                    )}
                  </div>
                ))
              )}
              {snapshotDiff && (
                <div className="rk-uk-summary-box font-mono" style={{ fontSize: 11 }}>
                  变更页面 {snapshotDiff.wikiChanges.length} · 新增原典 {snapshotDiff.addedAssets.length} · 移除原典{' '}
                  {snapshotDiff.removedAssets.length}
                </div>
              )}
            </div>
            <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rk-btn-ghost" onClick={() => setShowSnapshotsModal(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
