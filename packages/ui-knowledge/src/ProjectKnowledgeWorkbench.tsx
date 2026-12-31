import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  classifyWikiSection,
  type ContextSnapshotDiff,
  type ContextSnapshotRecord,
  type KnowledgeVaultOrigin,
  type KnowledgeVaultScope,
  type ProjectAssetContent,
  type ProjectAssetRecord,
  type WikiDiffResult,
  type WikiGraphSnapshot,
  type WikiIngestResult,
  type WikiLintReport,
  type WikiNeighborsResult,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSectionId,
  type WorkflowRecord,
} from '@rakko/contracts';
import { DocumentDetailView, type DocumentDetailTab } from './DocumentDetailView.js';
import { KnowledgeGraphCanvas, type KnowledgeGraphFilter } from './KnowledgeGraphCanvas.js';
import {
  computeNodeNeighborhood,
  computeSopNodeContextSummary,
  mergeGraphWithWorkflows,
  type PositionedGraphNode,
} from './graph-model.js';
import { KnowledgeIcons } from './icons.js';

export type KnowledgeWorkbenchView = 'workflow' | 'tiers' | 'graph';

export interface ProjectKnowledgeWorkbenchProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  workingDir?: string;
  vaultScope?: KnowledgeVaultScope;
  vaultDescription?: string;
  storageOrigin?: KnowledgeVaultOrigin;
  readonly?: boolean;
  mountedProjectIds?: string[];
  allProjects?: Array<{ id: string; name: string }>;
  initialView?: KnowledgeWorkbenchView | undefined;
  initialSelectedPath?: string | undefined;
  initialPreviewAssetUri?: string | undefined;
  initialOpenEdit?: boolean | undefined;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  invokeWorkflowRpc?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onToggleSidebar?: () => void;
  onToggleMountProject?: (projectId: string) => Promise<void> | void;
  onOpenInSessionRail?: () => void;
  onInsertMention?: (path: string) => void;
  onVaultMutated?: () => void;
  onNotice?: (msg: string) => void;
}

type DetailTarget = { kind: 'wiki'; path: string; tab?: DocumentDetailTab } | { kind: 'raw'; assetUri: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function classifyTier(path: string): 'L0' | 'L1' {
  const sec = classifyWikiSection(path);
  return sec === 'schema' || sec === 'navigation' ? 'L0' : 'L1';
}

function formatOriginLabel(origin: KnowledgeVaultOrigin): string {
  if (origin === 'cloud') return '云端';
  if (origin === 'synced') return '双端同步';
  return '本机';
}

export function ProjectKnowledgeWorkbench({
  connected,
  projectId,
  projectName,
  workingDir = '',
  vaultScope = 'project',
  vaultDescription = '',
  storageOrigin = 'local',
  readonly = false,
  mountedProjectIds = [],
  allProjects = [],
  initialView,
  initialSelectedPath,
  initialPreviewAssetUri,
  initialOpenEdit = false,
  invokeKmRpc,
  invokeWorkflowRpc,
  onToggleSidebar,
  onToggleMountProject,
  onOpenInSessionRail,
  onInsertMention,
  onVaultMutated,
  onNotice,
}: ProjectKnowledgeWorkbenchProps) {
  const isProject = vaultScope === 'project';
  const [view, setView] = useState<KnowledgeWorkbenchView>(
    initialView ?? (isProject ? 'workflow' : 'tiers'),
  );
  const [pages, setPages] = useState<WikiPageRecord[]>([]);
  const [assets, setAssets] = useState<ProjectAssetRecord[]>([]);
  const [graphSnapshot, setGraphSnapshot] = useState<WikiGraphSnapshot | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [snapshots, setSnapshots] = useState<ContextSnapshotRecord[]>([]);
  const [lintReport, setLintReport] = useState<WikiLintReport | null>(null);

  const [selectedWorkflowId, setSelectedWorkflowId] = useState('');
  const [selectedSopNodeId, setSelectedSopNodeId] = useState('');
  const [tieredBudgetMode, setTieredBudgetMode] = useState(true);

  const [tierFilter, setTierFilter] = useState<'all' | 'L0' | 'L1' | 'L2' | 'pending'>('all');
  const [vaultSearch, setVaultSearch] = useState('');
  const [graphFilter, setGraphFilter] = useState<KnowledgeGraphFilter>('all');
  const [selectedGraphId, setSelectedGraphId] = useState('');

  // Document / Raw Asset Detail Drilldown + Back-stack
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(
    initialSelectedPath
      ? { kind: 'wiki', path: initialSelectedPath, tab: initialOpenEdit ? 'edit' : 'read' }
      : initialPreviewAssetUri
        ? { kind: 'raw', assetUri: initialPreviewAssetUri }
        : null,
  );
  const [detailHistory, setDetailHistory] = useState<DetailTarget[]>([]);
  const [neighborsResult, setNeighborsResult] = useState<WikiNeighborsResult | null>(null);
  const [previewAsset, setPreviewAsset] = useState<ProjectAssetContent | null>(null);
  const [revisions, setRevisions] = useState<WikiRevisionRecord[]>([]);
  const [activeDiff, setActiveDiff] = useState<WikiDiffResult | null>(null);
  const [snapshotDiff, setSnapshotDiff] = useState<ContextSnapshotDiff | null>(null);

  // Menus & Modals
  const [openMenu, setOpenMenu] = useState<'add' | 'more' | 'mount' | null>(null);
  const [modal, setModal] = useState<'paste_raw' | 'new_page' | 'snapshots' | 'lint' | null>(null);
  const [newPageTitle, setNewPageTitle] = useState('');
  const [newPageSection, setNewPageSection] = useState<WikiSectionId>('concepts');
  const [rawPasteName, setRawPasteName] = useState('');
  const [rawPasteContent, setRawPasteContent] = useState('');
  const [busy, setBusy] = useState(false);

  const uploadRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isProject && view === 'workflow') setView('tiers');
  }, [isProject, view]);

  useEffect(() => {
    if (initialView) setView(initialView);
  }, [initialView]);

  useEffect(() => {
    if (initialSelectedPath) {
      setDetailTarget({ kind: 'wiki', path: initialSelectedPath, tab: initialOpenEdit ? 'edit' : 'read' });
    } else if (initialPreviewAssetUri) {
      setDetailTarget({ kind: 'raw', assetUri: initialPreviewAssetUri });
    }
  }, [initialSelectedPath, initialPreviewAssetUri, initialOpenEdit]);

  const refreshAll = useCallback(async () => {
    if (!connected || !projectId) return;
    if (!readonly) {
      await invokeKmRpc('wikiEnsureIndex', { projectId, projectName }).catch(() => {});
    }
    const [pgs, asts, graph, snaps, wfs] = await Promise.all([
      invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => []),
      invokeKmRpc<ProjectAssetRecord[]>('assetList', { projectId, limit: 150 }).catch(() => []),
      invokeKmRpc<WikiGraphSnapshot>('wikiGetGraphSnapshot', { projectId }).catch(() => null),
      invokeKmRpc<ContextSnapshotRecord[]>('contextSnapshotList', { projectId, limit: 30 }).catch(() => []),
      isProject && invokeWorkflowRpc
        ? invokeWorkflowRpc<WorkflowRecord[]>('listWorkflows', { projectId }).catch(() => [])
        : Promise.resolve([]),
    ]);
    const projectWfs = isProject
      ? wfs.filter((w) => w.projectId === projectId || w.bindingKind === 'bound' || w.bindingKind === 'owned')
      : [];
    setPages(pgs);
    setAssets(asts);
    setGraphSnapshot(graph);
    setSnapshots(snaps);
    setWorkflows(projectWfs);

    setSelectedWorkflowId((prev) =>
      projectWfs.some((w) => w.id === prev) ? prev : (projectWfs[0]?.id ?? ''),
    );
    if (isProject && projectWfs.length === 0) {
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
  }, [connected, projectId, projectName, readonly, isProject, invokeKmRpc, invokeWorkflowRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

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

  const selectedGraphNeighborhood = useMemo(
    () => (selectedGraphId ? computeNodeNeighborhood(mergedGraph, selectedGraphId) : null),
    [mergedGraph, selectedGraphId],
  );

  const activeDetailGraphId = detailTarget
    ? detailTarget.kind === 'wiki'
      ? `wiki:${detailTarget.path}`
      : `raw:${detailTarget.assetUri}`
    : '';
  const detailNeighborhood = useMemo(
    () => (activeDetailGraphId ? computeNodeNeighborhood(mergedGraph, activeDetailGraphId) : null),
    [mergedGraph, activeDetailGraphId],
  );

  const activePage = useMemo(
    () =>
      detailTarget?.kind === 'wiki'
        ? pages.find((p) => p.path === detailTarget.path) ?? null
        : null,
    [detailTarget, pages],
  );
  const activeAsset = useMemo(
    () =>
      detailTarget?.kind === 'raw'
        ? assets.find((a) => a.uri === detailTarget.assetUri) ?? null
        : null,
    [detailTarget, assets],
  );

  const selectedSopProjection = useMemo(() => {
    if (!activeWorkflow || !selectedSopNodeId) return null;
    const node = activeWorkflow.definition.nodes.find((n) => n.id === selectedSopNodeId);
    return node ? computeSopNodeContextSummary(activeWorkflow, node, pages) : null;
  }, [activeWorkflow, selectedSopNodeId, pages]);

  // Fetch neighbors, revisions, raw asset content when inside Detail view
  useEffect(() => {
    if (!connected || !projectId || !detailTarget) {
      setNeighborsResult(null);
      setRevisions([]);
      setActiveDiff(null);
      setPreviewAsset(null);
      return;
    }
    const target = detailTarget.kind === 'wiki' ? detailTarget.path : detailTarget.assetUri;
    void invokeKmRpc<WikiNeighborsResult>('wikiGetNeighbors', {
      projectId,
      path: target,
      depth: 1,
      includeBacklinks: true,
    })
      .then(setNeighborsResult)
      .catch(() => setNeighborsResult(null));

    if (detailTarget.kind === 'wiki') {
      setPreviewAsset(null);
      void invokeKmRpc<WikiRevisionRecord[]>('wikiHistory', {
        projectId,
        path: detailTarget.path,
        limit: 30,
      })
        .then(setRevisions)
        .catch(() => setRevisions([]));
    } else {
      setRevisions([]);
      setActiveDiff(null);
      void invokeKmRpc<ProjectAssetContent>('assetGet', {
        uriOrId: detailTarget.assetUri,
        includeContent: true,
      })
        .then(setPreviewAsset)
        .catch(() => setPreviewAsset(null));
    }
  }, [connected, projectId, detailTarget, activePage?.version, invokeKmRpc]);

  const ingestedAssetUris = useMemo(() => {
    const s = new Set<string>();
    for (const p of pages) {
      for (const uri of p.sourceAssetUris) s.add(uri);
    }
    return s;
  }, [pages]);

  const backlinkCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of mergedGraph.edges) {
      if (e.kind === 'wikilink' && e.target.startsWith('wiki:')) {
        const key = e.target.slice(5);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [mergedGraph.edges]);

  // Unmounted L1 pages for selected SOP node (must stay above any early return to satisfy Rules of Hooks)
  const unmountedForSop = useMemo(() => {
    if (!selectedSopProjection) return [];
    const used = new Set([
      ...selectedSopProjection.pinnedPages.map((p) => p.path),
      ...selectedSopProjection.readPages.map((p) => p.path),
      ...selectedSopProjection.writePages.map((p) => p.path),
    ]);
    return pages.filter((p) => classifyTier(p.path) === 'L1' && !used.has(p.path));
  }, [selectedSopProjection, pages]);

  const openDetailTarget = (next: DetailTarget) => {
    if (detailTarget) {
      setDetailHistory((prev) => [...prev.slice(-15), detailTarget]);
    }
    setDetailTarget(next);
    setOpenMenu(null);
  };

  const handleBackFromDetail = () => {
    if (detailHistory.length > 0) {
      const prev = detailHistory[detailHistory.length - 1]!;
      setDetailHistory((h) => h.slice(0, -1));
      setDetailTarget(prev);
    } else {
      setDetailTarget(null);
    }
  };

  const handleIngestRaw = async (asset: ProjectAssetRecord) => {
    setBusy(true);
    try {
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      await refreshAll();
      onVaultMutated?.();
      openDetailTarget({ kind: 'wiki', path: res.sourcePagePath, tab: 'read' });
      onNotice?.(
        `Ingest 完成（${res.compiledBy === 'llm_fast' ? 'Fast LLM' : '结构摘要'}）→ ${res.sourcePagePath}`,
      );
    } catch (err) {
      onNotice?.(`Ingest 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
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
      setModal(null);
      if (autoIngest) {
        const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
          projectId,
          assetUriOrId: asset.uri,
          autoUpdateIndex: true,
        });
        await refreshAll();
        onVaultMutated?.();
        openDetailTarget({ kind: 'wiki', path: res.sourcePagePath, tab: 'read' });
        onNotice?.(`已保存原典并编译至 ${res.sourcePagePath}`);
      } else {
        await refreshAll();
        onVaultMutated?.();
        openDetailTarget({ kind: 'raw', assetUri: asset.uri });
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
      let saved: ProjectAssetRecord;
      if (isText) {
        saved = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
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
        saved = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
          projectId,
          name: file.name,
          kind: file.type.startsWith('image/') ? 'image' : 'file',
          mimeType: file.type || 'application/octet-stream',
          dataBase64: btoa(bin),
        });
      }
      await refreshAll();
      onVaultMutated?.();
      openDetailTarget({ kind: 'raw', assetUri: saved.uri });
      onNotice?.(`已上传原典 raw/${saved.name}`);
    } catch (err) {
      onNotice?.(`上传失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePage = async () => {
    const title = newPageTitle.trim() || '新知识页';
    const rawSlug = title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36);
    const slug = rawSlug && /[a-z0-9]/.test(rawSlug) ? rawSlug : `page-${String(Date.now()).slice(-4)}`;
    const path = `wiki/${newPageSection}/${slug}.md`;
    setBusy(true);
    try {
      await invokeKmRpc('wikiWrite', {
        projectId,
        path,
        title,
        summary: `${title} · 核心摘要`,
        content: `# ${title}\n\n## 核心结论\n\n- 待补充，键入 \`[[\` 可关联本空间其他知识页（如 [[index.md]]）。\n`,
        logSummary: `新建页面 ${path}`,
      });
      setModal(null);
      setNewPageTitle('');
      await refreshAll();
      onVaultMutated?.();
      openDetailTarget({ kind: 'wiki', path, tab: 'edit' });
      onNotice?.(`已新建页面 ${path}`);
    } catch (err) {
      onNotice?.(`新建页面失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveWikiPage = async (draft: {
    title: string;
    summary: string;
    section: WikiSectionId;
    content: string;
  }) => {
    if (!activePage) return;
    setBusy(true);
    try {
      const oldSec = classifyWikiSection(activePage.path);
      const isSpecial = oldSec === 'schema' || oldSec === 'navigation';
      const fileName = activePage.path.split('/').pop() || 'page.md';
      const nextPath = !isSpecial && draft.section !== oldSec ? `wiki/${draft.section}/${fileName}` : activePage.path;
      await invokeKmRpc('wikiWrite', {
        projectId,
        path: nextPath,
        title: draft.title || activePage.title,
        summary: draft.summary || undefined,
        content: draft.content,
        logSummary: `人工更新「${draft.title || activePage.title}」`,
      });
      if (nextPath !== activePage.path) {
        await invokeKmRpc('wikiDelete', { projectId, path: activePage.path }).catch(() => {});
        setDetailTarget({ kind: 'wiki', path: nextPath, tab: 'read' });
      }
      await refreshAll();
      onVaultMutated?.();
      onNotice?.(`已保存 ${nextPath}`);
    } catch (err) {
      onNotice?.(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteActiveWiki = async () => {
    if (!activePage) return;
    setBusy(true);
    try {
      await invokeKmRpc('wikiDelete', { projectId, path: activePage.path });
      setDetailTarget(null);
      setDetailHistory([]);
      await refreshAll();
      onVaultMutated?.();
      onNotice?.(`已删除 ${activePage.path}`);
    } finally {
      setBusy(false);
    }
  };

  const handleMutateSopContext = async (
    workflowId: string,
    nodeId: string,
    wikiPath: string,
    action: 'promote' | 'demote' | 'attach',
  ) => {
    const wf = workflows.find((w) => w.id === workflowId);
    if (!wf || !invokeWorkflowRpc) {
      onNotice?.('当前视图未连接流程写权限');
      return;
    }
    const def = structuredClone(wf.definition);
    const pinned = new Set(def.contextPolicy?.pinnedWikiPaths ?? []);
    const targetNode = def.nodes.find((n) => n.id === nodeId);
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
    } else if (action === 'demote') {
      pinned.delete(wikiPath);
      pinned.delete(wikiPath.replace(/^wiki\//, ''));
      reads.add(wikiPath);
    } else {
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
        workflowId: wf.id,
        slug: wf.slug,
        name: wf.name,
        projectId: wf.projectId ?? projectId,
        definition: def,
      });
      await refreshAll();
      onNotice?.(
        action === 'promote'
          ? `已将 ${wikiPath} 升格为必读全文`
          : action === 'demote'
            ? `已将 ${wikiPath} 降为按需摘要`
            : `已将 ${wikiPath} 挂载给当前节点读取`,
      );
    } catch (err) {
      onNotice?.(`更新流程配置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunLintModal = async () => {
    setOpenMenu(null);
    setBusy(true);
    try {
      const report = await invokeKmRpc<WikiLintReport>('wikiLint', { projectId });
      setLintReport(report);
      setModal('lint');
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
      onNotice?.(`已固化快照：${label}`);
    } finally {
      setBusy(false);
    }
  };

  const handleExportWiki = async () => {
    setOpenMenu(null);
    if (!workingDir) {
      onNotice?.('非本地代码项目暂不支持导出目录镜像');
      return;
    }
    setBusy(true);
    try {
      await invokeKmRpc('wikiExportToDir', { projectId, targetDir: workingDir });
      onNotice?.(`已导出标准 3 层镜像至 ${workingDir}/.rakko/wiki/`);
    } catch (err) {
      onNotice?.(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const lintCount = lintReport ? lintReport.issues.length : mergedGraph.lintCount;

  // Dedicated Document / Raw Detail View (keyed by target so tab/menu state resets cleanly on navigation)
  if (detailTarget && (activePage || activeAsset)) {
    return (
      <DocumentDetailView
        key={activeDetailGraphId}
        vaultTitle={projectName}
        storageOriginLabel={formatOriginLabel(storageOrigin)}
        readonly={readonly}
        canBackHistory={detailHistory.length > 0}
        page={activePage}
        asset={activeAsset}
        assetContent={previewAsset}
        assetCompiled={activeAsset ? ingestedAssetUris.has(activeAsset.uri) : false}
        allPages={pages}
        workflows={workflows}
        neighborhood={detailNeighborhood}
        neighborsResult={neighborsResult}
        revisions={revisions}
        activeDiff={activeDiff}
        {...(detailTarget.kind === 'wiki' && detailTarget.tab ? { initialTab: detailTarget.tab } : {})}
        busy={busy}
        {...(onToggleSidebar ? { onToggleSidebar } : {})}
        onBack={handleBackFromDetail}
        onNavigateWikiPath={(p) => openDetailTarget({ kind: 'wiki', path: p, tab: 'read' })}
        onNavigateAssetUri={(uri) => openDetailTarget({ kind: 'raw', assetUri: uri })}
        onSaveWiki={handleSaveWikiPage}
        onDeleteWiki={handleDeleteActiveWiki}
        onIngestAsset={handleIngestRaw}
        onLoadDiff={async (fromVersion, toVersion) => {
          if (!activePage) return;
          const diff = await invokeKmRpc<WikiDiffResult>('wikiDiff', {
            projectId,
            path: activePage.path,
            fromVersion,
            toVersion,
          }).catch(() => null);
          setActiveDiff(diff);
        }}
        onRevertVersion={async (targetVersion) => {
          if (!activePage) return;
          setBusy(true);
          try {
            await invokeKmRpc('wikiRevert', {
              projectId,
              path: activePage.path,
              targetVersion,
              reason: '知识库详情页人工回滚',
            });
            await refreshAll();
            onNotice?.(`已回滚至 v${targetVersion}`);
          } finally {
            setBusy(false);
          }
        }}
        {...(invokeWorkflowRpc
          ? {
              onToggleSopPin: (wfId, nId, wPath, act) => handleMutateSopContext(wfId, nId, wPath, act),
            }
          : {})}
        {...(onInsertMention ? { onInsertMention } : {})}
        {...(onNotice ? { onNotice } : {})}
      />
    );
  }

  // Filtered items for Summary Tiers view
  const vq = vaultSearch.trim().toLowerCase();
  const filteredL0 = pages.filter((p) => {
    if (classifyTier(p.path) !== 'L0') return false;
    if (tierFilter !== 'all' && tierFilter !== 'L0') return false;
    return !vq || `${p.title} ${p.path} ${p.summary}`.toLowerCase().includes(vq);
  });
  const filteredL1 = pages.filter((p) => {
    if (classifyTier(p.path) !== 'L1') return false;
    if (tierFilter !== 'all' && tierFilter !== 'L1') return false;
    return !vq || `${p.title} ${p.path} ${p.summary}`.toLowerCase().includes(vq);
  });
  const filteredRaw = assets.filter((a) => {
    const compiled = ingestedAssetUris.has(a.uri);
    if (tierFilter === 'L0' || tierFilter === 'L1') return false;
    if (tierFilter === 'pending' && compiled) return false;
    return !vq || `${a.name} ${a.mimeType}`.toLowerCase().includes(vq);
  });

  return (
    <div className="rk-uk-shell" onClick={() => openMenu && setOpenMenu(null)}>
      <input ref={uploadRef} type="file" style={{ display: 'none' }} onChange={(e) => void handleUploadFile(e)} />

      {/* 44px Cindy Topbar */}
      <header className="rk-kh-topbar">
        <div className="rk-uk-meta-line">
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
          <strong style={{ color: 'var(--text-primary)', fontSize: 13.5 }}>{projectName}</strong>
          <span className="rk-uk-meta-sep">·</span>
          <span>{formatOriginLabel(storageOrigin)}</span>
          {readonly && (
            <>
              <span className="rk-uk-meta-sep">·</span>
              <span>只读</span>
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
          <div className="rk-uk-pill-seg" role="tablist" aria-label="知识库视图">
            {isProject && (
              <button
                type="button"
                role="tab"
                aria-selected={view === 'workflow'}
                className={`rk-uk-pill-seg-btn${view === 'workflow' ? ' active' : ''}`}
                onClick={() => setView('workflow')}
              >
                按流程节点
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={view === 'tiers'}
              className={`rk-uk-pill-seg-btn${view === 'tiers' ? ' active' : ''}`}
              onClick={() => setView('tiers')}
            >
              按摘要层级
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'graph'}
              className={`rk-uk-pill-seg-btn${view === 'graph' ? ' active' : ''}`}
              onClick={() => setView('graph')}
            >
              关系图谱
            </button>
          </div>

          {!readonly && (
            <div className="rk-uk-menu-wrap" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="rk-btn-solid"
                style={{ height: 28, padding: '0 11px', borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                onClick={() => setOpenMenu((m) => (m === 'add' ? null : 'add'))}
              >
                {KnowledgeIcons.plus!()} 新建
              </button>
              {openMenu === 'add' && (
                <div className="rk-uk-menu-pop">
                  <button
                    type="button"
                    className="rk-uk-menu-item"
                    onClick={() => {
                      setOpenMenu(null);
                      setModal('paste_raw');
                    }}
                  >
                    <span className="rk-uk-menu-item-l">
                      {KnowledgeIcons.inbox!()} 粘贴原始上下文 (raw/)
                    </span>
                  </button>
                  <button
                    type="button"
                    className="rk-uk-menu-item"
                    onClick={() => {
                      setOpenMenu(null);
                      uploadRef.current?.click();
                    }}
                  >
                    <span className="rk-uk-menu-item-l">
                      {KnowledgeIcons.upload!()} 上传本地文件 (PDF/CSV/图)
                    </span>
                  </button>
                  <div className="rk-uk-menu-div" />
                  <button
                    type="button"
                    className="rk-uk-menu-item"
                    onClick={() => {
                      setOpenMenu(null);
                      setModal('new_page');
                    }}
                  >
                    <span className="rk-uk-menu-item-l">
                      {KnowledgeIcons.file!()} 新建 Wiki 知识页
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="rk-uk-menu-wrap" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="rk-icon-btn"
              title="空间维护（Lint / 快照 / 导出）"
              onClick={() => setOpenMenu((m) => (m === 'more' ? null : 'more'))}
            >
              {KnowledgeIcons.more!()}
            </button>
            {openMenu === 'more' && (
              <div className="rk-uk-menu-pop">
                <button type="button" className="rk-uk-menu-item" onClick={() => void handleRunLintModal()}>
                  <span className="rk-uk-menu-item-l">
                    {KnowledgeIcons.check!()} Lint 健康体检
                  </span>
                  <span className={lintCount > 0 ? 'rk-badge-warn tabular-nums' : 'rk-badge-ok tabular-nums'}>
                    {lintCount}
                  </span>
                </button>
                <button
                  type="button"
                  className="rk-uk-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setModal('snapshots');
                  }}
                >
                  <span className="rk-uk-menu-item-l">
                    {KnowledgeIcons.clock!()} 上下文快照与 Diff
                  </span>
                  <span className="rk-uk-meta-line tabular-nums">{snapshots.length}</span>
                </button>
                {workingDir && (
                  <button type="button" className="rk-uk-menu-item" onClick={() => void handleExportWiki()}>
                    <span className="rk-uk-menu-item-l">
                      {KnowledgeIcons.download!()} 导出 Markdown 镜像
                    </span>
                  </button>
                )}
                {isProject && onOpenInSessionRail && (
                  <>
                    <div className="rk-uk-menu-div" />
                    <button
                      type="button"
                      className="rk-uk-menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onOpenInSessionRail();
                      }}
                    >
                      <span className="rk-uk-menu-item-l">
                        {KnowledgeIcons.ext!()} 在会话右侧参考架打开
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* FULL-BLEED KNOWLEDGE GRAPH VIEW (100% width & height directly under topbar!) */}
      {view === 'graph' ? (
        <KnowledgeGraphCanvas
          graph={mergedGraph}
          selectedId={selectedGraphId}
          neighborhood={selectedGraphNeighborhood}
          filter={graphFilter}
          readonly={readonly}
          onFilterChange={setGraphFilter}
          onSelectNode={(n: PositionedGraphNode) => setSelectedGraphId(n.id)}
          onOpenDetail={(n: PositionedGraphNode, openEdit) => {
            if (n.kind === 'wiki_page' && n.path) {
              openDetailTarget({ kind: 'wiki', path: n.path, tab: openEdit ? 'edit' : 'read' });
            } else if (n.kind === 'raw_asset' && n.assetUri) {
              openDetailTarget({ kind: 'raw', assetUri: n.assetUri });
            }
          }}
          onOpenWorkflowNode={(wfId, nId) => {
            setSelectedWorkflowId(wfId);
            setSelectedSopNodeId(nId);
            setView('workflow');
          }}
        />
      ) : (
        <div className="rk-kh-scroll">
          <div className="rk-kh-container">
            <div className="rk-kh-page-head">
              <div>
                <h1 className="rk-kh-page-title">{projectName}</h1>
                <p className="rk-kh-page-sub">
                  {vaultDescription ||
                    (isProject
                      ? '遵循 3 层 LLM Wiki（SCHEMA.md + raw/ + wiki/），支持按流程节点、摘要层级与全屏关系图谱查看。'
                      : vaultScope === 'team'
                        ? '工作区共享规范库，可一键只读挂载到任意项目或 SOP 节点。'
                        : '仅本人可见的个人专题知识库（Orca Worker 硬隔离）。')}
                </p>
              </div>
              {vaultScope === 'team' && allProjects.length > 0 && onToggleMountProject && (
                <div className="rk-uk-menu-wrap" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="rk-btn"
                    style={{ borderRadius: 'var(--radius-pill)' }}
                    onClick={() => setOpenMenu((m) => (m === 'mount' ? null : 'mount'))}
                  >
                    已挂载 {mountedProjectIds.length} 个项目 {KnowledgeIcons.chevD!()}
                  </button>
                  {openMenu === 'mount' && (
                    <div className="rk-uk-menu-pop">
                      {allProjects.map((p) => {
                        const has = mountedProjectIds.includes(p.id);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className="rk-uk-menu-item"
                            onClick={() => void onToggleMountProject(p.id)}
                          >
                            <span className="rk-uk-menu-item-l rk-truncate">{p.name}</span>
                            <span style={{ fontSize: 11.5, color: has ? 'var(--accent)' : 'var(--text-tertiary)' }}>
                              {has ? '已挂载' : '挂载'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* VIEW 1: WORKFLOW / SOP NODES */}
            {view === 'workflow' && isProject && (
              <>
                {workflows.length === 0 ? (
                  <div className="rk-c-card">
                    <div className="rk-c-row">
                      <div className="rk-c-row-main">
                        <span className="rk-c-row-title">当前项目尚未绑定 SOP 流程</span>
                        <span className="rk-c-row-desc">
                          在项目会话或「流程」菜单创建 SOP 后，此处将按流程节点展示每个 Agent 的必读全文、按需摘要与写入产物。
                        </span>
                      </div>
                      <div className="rk-c-row-right">
                        <button type="button" className="rk-btn-solid" onClick={() => setView('tiers')}>
                          按摘要层级浏览
                        </button>
                        <button type="button" className="rk-btn" onClick={() => setView('graph')}>
                          关系图谱
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="rk-sop-bar-row">
                      <div className="rk-sop-strip">
                        {activeWorkflow?.definition.nodes.map((n, idx) => (
                          <div key={n.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <button
                              type="button"
                              className={`rk-sop-node-pill${selectedSopNodeId === n.id ? ' active' : ''}`}
                              onClick={() => setSelectedSopNodeId(n.id)}
                            >
                              <span>{n.label || n.id}</span>
                              <span style={{ opacity: 0.72, fontSize: 11.5 }}>{n.type}</span>
                            </button>
                            {idx < activeWorkflow.definition.nodes.length - 1 && (
                              <span className="rk-sop-arrow">→</span>
                            )}
                          </div>
                        ))}
                      </div>
                      {workflows.length > 1 && (
                        <select
                          className="rk-uk-select-pill"
                          aria-label="切换项目绑定的 SOP 流程"
                          value={selectedWorkflowId}
                          onChange={(e) => setSelectedWorkflowId(e.target.value)}
                        >
                          {workflows.map((wf) => (
                            <option key={wf.id} value={wf.id}>
                              {wf.name} (@{wf.slug})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    {selectedSopProjection && activeWorkflow && (
                      <>
                        {/* Budget Card */}
                        {(() => {
                          const used = tieredBudgetMode
                            ? selectedSopProjection.estimatedTokensTiered
                            : selectedSopProjection.estimatedTokensLegacy;
                          const pct = Math.min(100, Math.round((used / selectedSopProjection.budgetTokens) * 100));
                          return (
                            <div className="rk-c-card rk-budget-bar">
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <div style={{ fontSize: 13, fontWeight: 500 }}>
                                  {selectedSopProjection.nodeLabel} 上下文预算
                                </div>
                                <div className="rk-uk-meta-line tabular-nums">
                                  <span>
                                    已用 {used.toLocaleString()} / {selectedSopProjection.budgetTokens.toLocaleString()} tokens（{pct}%）
                                  </span>
                                  <span className="rk-uk-meta-sep">·</span>
                                  <span>
                                    {tieredBudgetMode
                                      ? `分级摘要 + 1-hop（省 ${selectedSopProjection.savedPercent}%）`
                                      : '旧版全文硬塞'}
                                  </span>
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                                <div className="rk-budget-track">
                                  <div className={`rk-budget-fill${pct > 85 ? ' over' : ''}`} style={{ width: `${pct}%` }} />
                                </div>
                                <div className="rk-uk-pill-seg">
                                  <button
                                    type="button"
                                    className={`rk-uk-pill-seg-btn${tieredBudgetMode ? ' active' : ''}`}
                                    onClick={() => setTieredBudgetMode(true)}
                                  >
                                    分级摘要
                                  </button>
                                  <button
                                    type="button"
                                    className={`rk-uk-pill-seg-btn${!tieredBudgetMode ? ' active' : ''}`}
                                    onClick={() => setTieredBudgetMode(false)}
                                  >
                                    旧版全文
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })()}

                        {/* Pinned Section */}
                        <div className="rk-c-section">
                          <div className="rk-c-section-head">
                            <span className="rk-c-section-label">
                              必读全文 · Pinned（{selectedSopProjection.pinnedPages.length}）
                            </span>
                            <span className="rk-c-section-hint">节点启动完整注入</span>
                          </div>
                          <div className="rk-c-card">
                            {selectedSopProjection.pinnedPages.length === 0 ? (
                              <div className="rk-c-row">
                                <span className="rk-c-row-desc">暂无必读页，可从下方按需摘要或未挂载资料一键升格。</span>
                              </div>
                            ) : (
                              selectedSopProjection.pinnedPages.map((p) => (
                                <div
                                  key={p.id}
                                  role="button"
                                  tabIndex={0}
                                  className="rk-c-row clickable"
                                  onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') openDetailTarget({ kind: 'wiki', path: p.path });
                                  }}
                                >
                                  <div className="rk-c-row-main">
                                    <div className="rk-c-row-title-line">
                                      <span className="rk-c-row-title">{p.title}</span>
                                      <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                        {p.path}
                                      </span>
                                    </div>
                                    <div className="rk-c-row-desc">{p.summary || '点击查看详情'}</div>
                                  </div>
                                  <div className="rk-c-row-right">
                                    {invokeWorkflowRpc && (
                                      <button
                                        type="button"
                                        className="rk-btn"
                                        style={{ height: 26, fontSize: 12, borderRadius: 'var(--radius-pill)' }}
                                        disabled={busy}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleMutateSopContext(
                                            activeWorkflow.id,
                                            selectedSopProjection.nodeId,
                                            p.path,
                                            'demote',
                                          );
                                        }}
                                      >
                                        降为摘要
                                      </button>
                                    )}
                                    <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        </div>

                        {/* Read + 1-Hop Section */}
                        <div className="rk-c-section">
                          <div className="rk-c-section-head">
                            <span className="rk-c-section-label">
                              按需摘要与 1-hop 邻接 · Read（{selectedSopProjection.readPages.length + selectedSopProjection.oneHopNeighbors.length}）
                            </span>
                            <span className="rk-c-section-hint">逼近预算优雅降级，Agent 可调 wiki_read 下钻</span>
                          </div>
                          <div className="rk-c-card">
                            {selectedSopProjection.readPages.length === 0 &&
                            selectedSopProjection.oneHopNeighbors.length === 0 ? (
                              <div className="rk-c-row">
                                <span className="rk-c-row-desc">当前节点未配置按需读取页。</span>
                              </div>
                            ) : (
                              <>
                                {selectedSopProjection.readPages.map((p) => (
                                  <div
                                    key={p.id}
                                    role="button"
                                    tabIndex={0}
                                    className="rk-c-row clickable"
                                    onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') openDetailTarget({ kind: 'wiki', path: p.path });
                                    }}
                                  >
                                    <div className="rk-c-row-main">
                                      <div className="rk-c-row-title-line">
                                        <span className="rk-c-row-title">{p.title}</span>
                                        <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                          {p.path}
                                        </span>
                                      </div>
                                      <div className="rk-c-row-desc">{p.summary || '点击查看详情'}</div>
                                    </div>
                                    <div className="rk-c-row-right">
                                      {invokeWorkflowRpc && (
                                        <button
                                          type="button"
                                          className="rk-btn"
                                          style={{ height: 26, fontSize: 12, borderRadius: 'var(--radius-pill)' }}
                                          disabled={busy}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void handleMutateSopContext(
                                              activeWorkflow.id,
                                              selectedSopProjection.nodeId,
                                              p.path,
                                              'promote',
                                            );
                                          }}
                                        >
                                          升为必读
                                        </button>
                                      )}
                                      <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                                    </div>
                                  </div>
                                ))}
                                {selectedSopProjection.oneHopNeighbors.map((nb) => (
                                  <button
                                    key={`nb-${nb.page.id}`}
                                    type="button"
                                    className="rk-c-row clickable"
                                    onClick={() => openDetailTarget({ kind: 'wiki', path: nb.page.path })}
                                  >
                                    <div className="rk-c-row-main">
                                      <div className="rk-c-row-title-line">
                                        <span className="rk-c-row-title">{nb.page.title}</span>
                                        <span className="rk-badge">
                                          {nb.relation === 'backlink' ? '← 1-hop 反链' : '→ 1-hop 出链'}
                                        </span>
                                      </div>
                                      <div className="rk-c-row-desc">{nb.page.summary || nb.viaPath}</div>
                                    </div>
                                    <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                                  </button>
                                ))}
                              </>
                            )}
                          </div>
                        </div>

                        {/* Writes Section */}
                        <div className="rk-c-section">
                          <div className="rk-c-section-head">
                            <span className="rk-c-section-label">
                              本节点写入产物 · Writes（{selectedSopProjection.writePages.length}）
                            </span>
                            <span className="rk-c-section-hint">节点完成后沉淀回写</span>
                          </div>
                          <div className="rk-c-card">
                            {selectedSopProjection.writePages.length === 0 ? (
                              <div className="rk-c-row">
                                <span className="rk-c-row-desc">当前节点为只读或未绑定写入目标页面。</span>
                              </div>
                            ) : (
                              selectedSopProjection.writePages.map((p) => (
                                <button
                                  key={p.id}
                                  type="button"
                                  className="rk-c-row clickable"
                                  onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                                >
                                  <div className="rk-c-row-main">
                                    <div className="rk-c-row-title-line">
                                      <span className="rk-c-row-title">{p.title}</span>
                                      <span className="rk-badge-ok">写入目标</span>
                                    </div>
                                    <div className="rk-c-row-desc">{p.summary || p.path}</div>
                                  </div>
                                  <div className="rk-c-row-right">
                                    <span className="rk-uk-meta-line tabular-nums">v{p.version}</span>
                                    <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                                  </div>
                                </button>
                              ))
                            )}
                          </div>
                        </div>

                        {/* Unmounted Docs Section */}
                        {unmountedForSop.length > 0 && (
                          <div className="rk-c-section">
                            <div className="rk-c-section-head">
                              <span className="rk-c-section-label">
                                未挂载到本节点的资料（{unmountedForSop.length}）
                              </span>
                              <span className="rk-c-section-hint">一键挂给当前节点读取</span>
                            </div>
                            <div className="rk-c-card">
                              {unmountedForSop.slice(0, 10).map((p) => (
                                <div
                                  key={p.id}
                                  role="button"
                                  tabIndex={0}
                                  className="rk-c-row clickable"
                                  onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') openDetailTarget({ kind: 'wiki', path: p.path });
                                  }}
                                >
                                  <div className="rk-c-row-main">
                                    <div className="rk-c-row-title-line">
                                      <span className="rk-c-row-title">{p.title}</span>
                                      <span className="rk-badge-warn">未挂载</span>
                                    </div>
                                    <div className="rk-c-row-desc">{p.summary || p.path}</div>
                                  </div>
                                  {invokeWorkflowRpc && (
                                    <button
                                      type="button"
                                      className="rk-btn"
                                      style={{ height: 26, fontSize: 12, borderRadius: 'var(--radius-pill)' }}
                                      disabled={busy}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleMutateSopContext(
                                          activeWorkflow.id,
                                          selectedSopProjection.nodeId,
                                          p.path,
                                          'attach',
                                        );
                                      }}
                                    >
                                      + 挂给本节点
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
              </>
            )}

            {/* VIEW 2: SUMMARY TIERS (L0 / L1 / L2 with Inline Filter Bar) */}
            {view === 'tiers' && (
              <>
                <div className="rk-filter-bar">
                  <div className="rk-uk-pill-seg">
                    {(
                      [
                        ['all', '全部'],
                        ['L0', 'L0 索引'],
                        ['L1', 'L1 摘要'],
                        ['L2', 'L2 原典'],
                        ['pending', '待编译'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={`rk-uk-pill-seg-btn${tierFilter === k ? ' active' : ''}`}
                        onClick={() => setTierFilter(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div className="rk-mini-search">
                    {KnowledgeIcons.search!()}
                    <input
                      type="text"
                      placeholder="过滤本空间页面…"
                      value={vaultSearch}
                      onChange={(e) => setVaultSearch(e.target.value)}
                    />
                  </div>
                </div>

                {filteredL0.length > 0 && (
                  <div className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">L0 总索引与公约（{filteredL0.length}）</span>
                      <span className="rk-c-section-hint">会话启动自动注入</span>
                    </div>
                    <div className="rk-c-card">
                      {filteredL0.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="rk-c-row clickable"
                          onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                        >
                          <div className="rk-c-row-main">
                            <div className="rk-c-row-title-line">
                              <span className="rk-c-row-title">{p.title}</span>
                              <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                {p.path}
                              </span>
                            </div>
                            <div className="rk-c-row-desc">{p.summary || '总览索引与编译公约'}</div>
                          </div>
                          <div className="rk-c-row-right">
                            <span className="rk-uk-meta-line tabular-nums">v{p.version}</span>
                            <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {filteredL1.length > 0 && (
                  <div className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">L1 编译摘要页（{filteredL1.length}）</span>
                      <span className="rk-c-section-hint">点击进入沉浸阅读、全屏 CodeMirror 6 编辑与 Diff</span>
                    </div>
                    <div className="rk-c-card">
                      {filteredL1.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="rk-c-row clickable"
                          onClick={() => openDetailTarget({ kind: 'wiki', path: p.path })}
                        >
                          <div className="rk-c-row-main">
                            <div className="rk-c-row-title-line">
                              <span className="rk-c-row-title">{p.title}</span>
                              <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                {p.path}
                              </span>
                            </div>
                            <div className="rk-c-row-desc">{p.summary || '点击查看正文'}</div>
                          </div>
                          <div className="rk-c-row-right">
                            <span className="rk-uk-meta-line tabular-nums">
                              v{p.version} · 反链 {backlinkCountByPath.get(p.path) ?? 0}
                            </span>
                            <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {filteredRaw.length > 0 && (
                  <div className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">L2 不可变原典 · raw/（{filteredRaw.length}）</span>
                      <span className="rk-c-section-hint">AI 硬只读，支持 PDF / CSV 表格 / 图片直览与编译</span>
                    </div>
                    <div className="rk-c-card">
                      {filteredRaw.map((a) => {
                        const compiled = ingestedAssetUris.has(a.uri);
                        return (
                          <div
                            key={a.id}
                            role="button"
                            tabIndex={0}
                            className="rk-c-row clickable"
                            onClick={() => openDetailTarget({ kind: 'raw', assetUri: a.uri })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') openDetailTarget({ kind: 'raw', assetUri: a.uri });
                            }}
                          >
                            <div className="rk-c-row-main">
                              <div className="rk-c-row-title-line">
                                <span className="rk-c-row-title font-mono" style={{ fontSize: 12.5 }}>
                                  raw/{a.name}
                                </span>
                                {!compiled && <span className="rk-badge-warn">待编译</span>}
                                <span className="rk-badge font-mono">{a.kind}</span>
                              </div>
                              <div className="rk-c-row-desc">
                                {formatBytes(a.sizeBytes)} · {a.mimeType}
                              </div>
                            </div>
                            <div className="rk-c-row-right">
                              {!compiled && !readonly && (
                                <button
                                  type="button"
                                  className="rk-btn-solid"
                                  style={{ height: 26, fontSize: 12, borderRadius: 'var(--radius-pill)' }}
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleIngestRaw(a);
                                  }}
                                >
                                  编译
                                </button>
                              )}
                              <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {filteredL0.length + filteredL1.length + filteredRaw.length === 0 && (
                  <div className="rk-c-card">
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">当前筛选条件下暂无文档，点击右上角「+ 新建」投入资料或新建知识页。</span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* CINDY MODALS (Paste Raw / New Page / Snapshots / Lint) */}
      {modal && (
        <div className="rk-uk-modal-backdrop" onClick={() => setModal(null)}>
          <div className="rk-uk-modal-card" onClick={(e) => e.stopPropagation()}>
            {modal === 'paste_raw' && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>粘贴原始上下文到 raw/</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">文件名</label>
                  <input
                    className="rk-field"
                    placeholder="例如：架构评审纪要.md"
                    value={rawPasteName}
                    onChange={(e) => setRawPasteName(e.target.value)}
                  />
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">原始内容（归档后 AI 硬只读）</label>
                  <textarea
                    className="rk-kr-ta"
                    rows={7}
                    placeholder="粘贴 PRD 节选、会议纪要、错误日志或外部规格…"
                    value={rawPasteContent}
                    onChange={(e) => setRawPasteContent(e.target.value)}
                  />
                </div>
                <div className="rk-uk-modal-foot">
                  <button
                    type="button"
                    className="rk-btn"
                    disabled={busy || !rawPasteContent.trim()}
                    onClick={() => void handleSavePastedRaw(false)}
                  >
                    仅归档 raw/
                  </button>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy || !rawPasteContent.trim()}
                    onClick={() => void handleSavePastedRaw(true)}
                  >
                    {busy ? '处理中…' : '归档并立即编译'}
                  </button>
                </div>
              </>
            )}

            {modal === 'new_page' && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>新建 Wiki 知识页</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">页面标题</label>
                  <input
                    className="rk-field"
                    placeholder="例如：灰度切流回滚手册"
                    value={newPageTitle}
                    onChange={(e) => setNewPageTitle(e.target.value)}
                  />
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">分类目录</label>
                  <select
                    className="rk-field"
                    value={newPageSection}
                    onChange={(e) => setNewPageSection(e.target.value as WikiSectionId)}
                  >
                    <option value="concepts">wiki/concepts/（主题与架构规格）</option>
                    <option value="entities">wiki/entities/（模块、表结构与分工）</option>
                    <option value="outputs">wiki/outputs/（阶段产出与总结）</option>
                  </select>
                </div>
                <div className="rk-uk-modal-foot">
                  <button type="button" className="rk-btn" onClick={() => setModal(null)}>
                    取消
                  </button>
                  <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleCreatePage()}>
                    创建并全屏编辑
                  </button>
                </div>
              </>
            )}

            {modal === 'snapshots' && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>上下文快照与版本对比</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-c-card">
                  {snapshots.length === 0 ? (
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">尚无快照，点击右下角「固化当前快照」保存此刻全部版本。</span>
                    </div>
                  ) : (
                    snapshots.map((s, idx) => (
                      <div key={s.id} className="rk-c-row" style={{ padding: '11px 14px' }}>
                        <div className="rk-c-row-main">
                          <div className="rk-c-row-title-line">
                            <span className="rk-c-row-title">{s.label}</span>
                            <span className="rk-badge tabular-nums">{Object.keys(s.wikiManifest).length} 页</span>
                          </div>
                          <span className="rk-uk-meta-line">{new Date(s.createdAtMs).toLocaleString()}</span>
                        </div>
                        {idx < snapshots.length - 1 && (
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() =>
                              void invokeKmRpc<ContextSnapshotDiff>('contextSnapshotDiff', {
                                projectId,
                                fromSnapshotId: snapshots[idx + 1]!.id,
                                toSnapshotId: s.id,
                              })
                                .then(setSnapshotDiff)
                                .catch(() => {})
                            }
                          >
                            对比上一版
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
                {snapshotDiff && (
                  <div className="rk-c-card" style={{ padding: '10px 14px', fontSize: 12 }}>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>
                      变更汇总：{snapshotDiff.wikiChanges.length} 页变化 · +{snapshotDiff.addedAssets.length} / -
                      {snapshotDiff.removedAssets.length} 原典
                    </div>
                    {snapshotDiff.wikiChanges.slice(0, 12).map((c) => (
                      <div key={c.path} className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                        [{c.change}] {c.path}
                      </div>
                    ))}
                  </div>
                )}
                <div className="rk-uk-modal-foot">
                  <button type="button" className="rk-btn" onClick={() => setModal(null)}>
                    关闭
                  </button>
                  {!readonly && (
                    <button
                      type="button"
                      className="rk-btn-solid"
                      disabled={busy}
                      onClick={() => void handleCreateSnapshot()}
                    >
                      固化当前快照
                    </button>
                  )}
                </div>
              </>
            )}

            {modal === 'lint' && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>知识库 Lint 健康体检</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-c-card">
                  {!lintReport || lintReport.issues.length === 0 ? (
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">体检通过：0 断链 · 0 孤立页 · 0 未编译原典。</span>
                    </div>
                  ) : (
                    lintReport.issues.map((iss, idx) => (
                      <div key={`${iss.kind}-${iss.pagePath}-${idx}`} className="rk-c-row" style={{ padding: '11px 14px' }}>
                        <div className="rk-c-row-main">
                          <div className="rk-c-row-title-line">
                            <span className="rk-c-row-title font-mono" style={{ fontSize: 12 }}>
                              {iss.pagePath}
                            </span>
                            <span className="rk-badge-warn">{iss.kind}</span>
                          </div>
                          <div className="rk-c-row-desc">{iss.message}</div>
                        </div>
                        {iss.kind !== 'missing_schema' && iss.kind !== 'missing_index' && (
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => {
                              setModal(null);
                              if (iss.kind === 'unreferenced_asset' && iss.target) {
                                openDetailTarget({ kind: 'raw', assetUri: iss.target });
                              } else {
                                openDetailTarget({ kind: 'wiki', path: iss.pagePath });
                              }
                            }}
                          >
                            查看
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
                <div className="rk-uk-modal-foot">
                  <button type="button" className="rk-btn" onClick={() => setModal(null)}>
                    关闭
                  </button>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    onClick={() => {
                      setModal(null);
                      setView('graph');
                      setGraphFilter('lint');
                    }}
                  >
                    在全屏图谱中高亮异常
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
