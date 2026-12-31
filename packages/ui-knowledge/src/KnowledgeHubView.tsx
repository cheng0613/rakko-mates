import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CrossProjectSearchHit,
  KnowledgeInboxSummary,
  KnowledgeVaultOrigin,
  KnowledgeVaultRecord,
  MemoryCategory,
  MemoryEntryRecord,
} from '@rakko/contracts';
import { KnowledgeIcons } from './icons.js';
import { ProjectKnowledgeWorkbench, type KnowledgeWorkbenchView } from './ProjectKnowledgeWorkbench.js';

export interface KnowledgeHubProjectItem {
  id: string;
  name: string;
  rootPath: string;
  archivedAtMs?: number;
  updatedAtMs?: number;
}

export interface KnowledgeHubJumpRequest {
  nonce: number;
  projectId?: string;
  view?: KnowledgeWorkbenchView;
  path?: string;
  assetUri?: string;
  edit?: boolean;
}

export interface KnowledgeHubViewProps {
  connected: boolean;
  projects: KnowledgeHubProjectItem[];
  activeProjectId?: string;
  isCloudConnected?: boolean;
  jumpRequest?: KnowledgeHubJumpRequest | null;
  onBack?: () => void;
  onSelectProject: (projectId: string) => void;
  onOpenProjectInSessionRail?: (projectId: string) => void;
  onInsertMentionInChat?: (projectId: string, path: string) => void;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  invokeWorkflowRpc?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onNotice?: (msg: string) => void;
}

type HubSelection = 'inbox' | 'personal_memory' | { kind: 'vault'; id: string };

const MEMORY_CATEGORIES: MemoryCategory[] = ['user', 'feedback', 'project', 'reference'];

function originLabel(origin: KnowledgeVaultOrigin): string {
  if (origin === 'cloud') return '云端';
  if (origin === 'synced') return '同步';
  return '本机';
}

/**
 * Cindy Settings-like Seamless 2-Column Multi-Vault Knowledge Hub (B2.10-2 · @rakko/ui-knowledge).
 * Unifies Global Cross-Vault Search, Unified Inbox, Personal Memory CRUD, Personal/Project/Team Vaults.
 */
export function KnowledgeHubView({
  connected,
  projects,
  activeProjectId,
  isCloudConnected = false,
  jumpRequest,
  onBack,
  onSelectProject,
  onOpenProjectInSessionRail,
  onInsertMentionInChat,
  invokeKmRpc,
  invokeWorkflowRpc,
  onNotice,
}: KnowledgeHubViewProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [locFilter, setLocFilter] = useState<'all' | 'local' | 'cloud'>('all');
  const [globalQuery, setGlobalQuery] = useState('');
  const [globalHits, setGlobalHits] = useState<CrossProjectSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const [vaults, setVaults] = useState<KnowledgeVaultRecord[]>([]);
  const [inbox, setInbox] = useState<KnowledgeInboxSummary>({
    totalCount: 0,
    uncompiledRawCount: 0,
    lintIssueCount: 0,
    items: [],
  });
  const [memories, setMemories] = useState<MemoryEntryRecord[]>([]);
  const [memFilter, setMemFilter] = useState<'all' | MemoryCategory>('all');

  const [selection, setSelection] = useState<HubSelection>(
    activeProjectId ? { kind: 'vault', id: activeProjectId } : projects[0] ? { kind: 'vault', id: projects[0].id } : 'inbox',
  );
  const [jumpTarget, setJumpTarget] = useState<{
    view?: KnowledgeWorkbenchView;
    path?: string;
    assetUri?: string;
    edit?: boolean;
  }>({});

  const [showMoreProjects, setShowMoreProjects] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  // Modals: New Personal/Team Vault & Memory CRUD
  const [modal, setModal] = useState<'new_personal' | 'new_team' | 'memory' | null>(null);
  const [newVaultTitle, setNewVaultTitle] = useState('');
  const [newVaultOrigin, setNewVaultOrigin] = useState<KnowledgeVaultOrigin>('local');
  const [editingMem, setEditingMem] = useState<MemoryEntryRecord | null>(null);
  const [memCat, setMemCat] = useState<MemoryCategory>('user');
  const [memTitle, setMemTitle] = useState('');
  const [memDesc, setMemDesc] = useState('');
  const [memBody, setMemBody] = useState('');
  const [busy, setBusy] = useState(false);

  const prevActiveProjectRef = useRef<string | undefined>(activeProjectId);

  useEffect(() => {
    if (
      activeProjectId &&
      activeProjectId !== prevActiveProjectRef.current &&
      projects.some((p) => p.id === activeProjectId)
    ) {
      setSelection({ kind: 'vault', id: activeProjectId });
      setJumpTarget({});
    }
    prevActiveProjectRef.current = activeProjectId;
  }, [activeProjectId, projects]);

  useEffect(() => {
    if (!jumpRequest) return;
    if (jumpRequest.projectId) {
      setSelection({ kind: 'vault', id: jumpRequest.projectId });
    }
    setJumpTarget({
      ...(jumpRequest.view ? { view: jumpRequest.view } : {}),
      ...(jumpRequest.path ? { path: jumpRequest.path } : {}),
      ...(jumpRequest.assetUri ? { assetUri: jumpRequest.assetUri } : {}),
      ...(jumpRequest.edit ? { edit: jumpRequest.edit } : {}),
    });
  }, [jumpRequest]);

  const refreshHub = useCallback(async () => {
    if (!connected) return;
    const knownProjects = projects.map((p) => ({
      id: p.id,
      name: p.name,
      storageOrigin: 'local' as const,
    }));
    const [vList, inboxRes, memList] = await Promise.all([
      invokeKmRpc<KnowledgeVaultRecord[]>('vaultList').catch(() => []),
      invokeKmRpc<KnowledgeInboxSummary>('vaultInboxSummary', { knownProjects }).catch(() => ({
        totalCount: 0,
        uncompiledRawCount: 0,
        lintIssueCount: 0,
        items: [],
      })),
      invokeKmRpc<MemoryEntryRecord[]>('memoryList', { scope: 'user' }).catch(() => []),
    ]);
    setVaults(vList);
    setInbox(inboxRes);
    setMemories(memList);
  }, [connected, projects, invokeKmRpc]);

  useEffect(() => {
    void refreshHub();
  }, [refreshHub]);

  // Live debounced cross-vault search
  useEffect(() => {
    const q = globalQuery.trim();
    if (!connected || !q) {
      setGlobalHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void invokeKmRpc<CrossProjectSearchHit[]>('wikiSearchAcrossProjects', { query: q, limit: 40 })
        .then((hits) => {
          if (!cancelled) setGlobalHits(hits);
        })
        .catch(() => {
          if (!cancelled) setGlobalHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connected, globalQuery, invokeKmRpc]);

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const matchesLoc = (origin: KnowledgeVaultOrigin): boolean => {
    if (locFilter === 'all') return true;
    if (locFilter === 'cloud') return origin === 'cloud' || origin === 'synced';
    return origin === 'local' || origin === 'synced';
  };

  const personalVaults = useMemo(
    () => vaults.filter((v) => v.scope === 'personal' && matchesLoc(v.storageOrigin)),
    [vaults, locFilter],
  );
  const teamVaults = useMemo(
    () => vaults.filter((v) => v.scope === 'team' && matchesLoc(v.storageOrigin)),
    [vaults, locFilter],
  );

  const activeProjects = useMemo(() => {
    return projects
      .filter((p) => !p.archivedAtMs)
      .map((p) => {
        const meta = vaultById.get(p.id);
        return {
          ...p,
          pinned: Boolean(meta?.pinned),
          storageOrigin: meta?.storageOrigin ?? ('local' as KnowledgeVaultOrigin),
          pendingRawCount: meta?.pendingRawCount ?? 0,
        };
      })
      .filter((p) => matchesLoc(p.storageOrigin))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
  }, [projects, vaultById, locFilter]);

  const archivedProjects = useMemo(
    () => projects.filter((p) => Boolean(p.archivedAtMs)),
    [projects],
  );

  const visibleProjects = showMoreProjects ? activeProjects : activeProjects.slice(0, 5);
  const hiddenProjectCount = Math.max(0, activeProjects.length - visibleProjects.length);

  const handleToggleProjectPin = async (proj: { id: string; name: string; pinned: boolean }) => {
    setBusy(true);
    try {
      await invokeKmRpc('vaultUpdate', {
        vaultId: proj.id,
        pinned: !proj.pinned,
        upsertProjectTitle: proj.name,
      });
      await refreshHub();
      onNotice?.(!proj.pinned ? `已置顶「${proj.name}」` : `已取消置顶「${proj.name}」`);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateVault = async (scope: 'personal' | 'team') => {
    const title = newVaultTitle.trim();
    if (!title) return;
    setBusy(true);
    try {
      const created = await invokeKmRpc<KnowledgeVaultRecord>('vaultCreate', {
        scope,
        title,
        storageOrigin: scope === 'team' ? (isCloudConnected ? 'cloud' : 'local') : newVaultOrigin,
      });
      setModal(null);
      setNewVaultTitle('');
      await refreshHub();
      setSelection({ kind: 'vault', id: created.id });
      setJumpTarget({});
      onNotice?.(`已创建${scope === 'team' ? '团队共享' : '个人专题'}空间「${created.title}」`);
    } catch (err) {
      onNotice?.(`创建空间失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTeamMount = async (vault: KnowledgeVaultRecord, projectId: string) => {
    const has = vault.mountedProjectIds.includes(projectId);
    const nextIds = has
      ? vault.mountedProjectIds.filter((id) => id !== projectId)
      : [...vault.mountedProjectIds, projectId];
    await invokeKmRpc('vaultUpdate', { vaultId: vault.id, mountedProjectIds: nextIds });
    await refreshHub();
    const pName = projectById.get(projectId)?.name ?? projectId;
    onNotice?.(has ? `已从「${pName}」取消挂载` : `已只读挂载到「${pName}」`);
  };

  const handleOpenMemoryModal = (entry: MemoryEntryRecord | null) => {
    setEditingMem(entry);
    setMemCat(entry?.category ?? 'user');
    setMemTitle(entry?.title ?? '');
    setMemDesc(entry?.description ?? '');
    setMemBody(entry?.body ?? '');
    setModal('memory');
  };

  const handleSaveMemory = async () => {
    const title = memTitle.trim();
    const desc = memDesc.trim() || title;
    if (!title) return;
    const slug =
      editingMem?.name ??
      (title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || `mem-${String(Date.now()).slice(-6)}`);
    setBusy(true);
    try {
      await invokeKmRpc('memoryWrite', {
        scope: 'user',
        category: memCat,
        name: slug,
        title,
        description: desc,
        body: memBody.trim() || desc,
        mode: editingMem ? 'update' : 'upsert',
      });
      setModal(null);
      await refreshHub();
      onNotice?.(editingMem ? '已更新个人长期记忆' : '已新增个人长期记忆');
    } catch (err) {
      onNotice?.(`保存记忆失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMemory = async (entry: MemoryEntryRecord) => {
    setBusy(true);
    try {
      await invokeKmRpc('memoryDelete', { scope: 'user', name: entry.name });
      setModal(null);
      await refreshHub();
      onNotice?.(`已删除记忆「${entry.title}」`);
    } finally {
      setBusy(false);
    }
  };

  const handleInboxIngest = async (vaultId: string, assetUri: string) => {
    setBusy(true);
    try {
      const res = await invokeKmRpc<{ sourcePagePath: string }>('wikiIngestRaw', {
        projectId: vaultId,
        assetUriOrId: assetUri,
        autoUpdateIndex: true,
      });
      await refreshHub();
      onNotice?.(`已完成 Ingest 编译 → ${res.sourcePagePath}`);
    } catch (err) {
      onNotice?.(`编译失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const matchedMemories = useMemo(() => {
    const q = globalQuery.trim().toLowerCase();
    if (!q) return [];
    return memories.filter((m) => `${m.title} ${m.description} ${m.body} ${m.category}`.toLowerCase().includes(q));
  }, [memories, globalQuery]);

  const groupedGlobalHits = useMemo(() => {
    const map = new Map<string, { label: string; hits: CrossProjectSearchHit[] }>();
    for (const h of globalHits) {
      const v = vaultById.get(h.projectId);
      const p = projectById.get(h.projectId);
      const label = v ? `${v.title} · ${originLabel(v.storageOrigin)}` : p ? `${p.name} · 本机` : h.projectId;
      const cur = map.get(h.projectId) ?? { label, hits: [] };
      cur.hits.push(h);
      map.set(h.projectId, cur);
    }
    return [...map.entries()];
  }, [globalHits, vaultById, projectById]);

  const activeVaultObj =
    typeof selection === 'object' && selection.kind === 'vault'
      ? (() => {
          const v = vaultById.get(selection.id);
          const p = projectById.get(selection.id);
          if (p) {
            return {
              id: p.id,
              title: p.name,
              scope: 'project' as const,
              workingDir: p.rootPath,
              storageOrigin: v?.storageOrigin ?? ('local' as const),
              readonly: Boolean(p.archivedAtMs),
              description: p.archivedAtMs ? '已归档只读快照，可供其他项目只读挂载溯源。' : '',
              mountedProjectIds: v?.mountedProjectIds ?? [],
            };
          }
          if (v) {
            return {
              id: v.id,
              title: v.title,
              scope: v.scope,
              workingDir: '',
              storageOrigin: v.storageOrigin,
              readonly: v.readonly,
              description: v.description,
              mountedProjectIds: v.mountedProjectIds,
            };
          }
          return null;
        })()
      : null;

  const filteredMemories = useMemo(
    () => memories.filter((m) => memFilter === 'all' || m.category === memFilter),
    [memories, memFilter],
  );

  return (
    <div className="rk-kh-shell">
      {/* Seamless Cindy Settings-style Left Vault Navigation */}
      {sidebarOpen && (
        <aside className="rk-kh-sb" aria-label="知识库多空间导航">
          <button type="button" className="rk-kh-back" onClick={() => onBack?.()}>
            {onBack && KnowledgeIcons.back!()}
            <span>知识库</span>
          </button>

          <div className="rk-kh-search">
            {KnowledgeIcons.search!()}
            <input
              type="text"
              placeholder="跨库搜索摘要或原典…"
              value={globalQuery}
              onChange={(e) => setGlobalQuery(e.target.value)}
            />
            {globalQuery && (
              <button type="button" className="rk-icon-btn" style={{ width: 20, height: 20 }} onClick={() => setGlobalQuery('')}>
                {KnowledgeIcons.x!()}
              </button>
            )}
          </div>

          <div className="rk-kh-loc-row">
            {(
              [
                ['all', '全部'],
                ['local', '本机'],
                ['cloud', '云端'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`rk-kh-loc-btn${locFilter === k ? ' active' : ''}`}
                onClick={() => setLocFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* Unified Inbox */}
          <div className="rk-kh-nav-group">
            <button
              type="button"
              className={`rk-kh-nav-item${selection === 'inbox' && !globalQuery ? ' active' : ''}`}
              onClick={() => {
                setGlobalQuery('');
                setSelection('inbox');
              }}
            >
              {KnowledgeIcons.inbox!()}
              <span className="rk-truncate">待编译收集箱</span>
              <span className="rk-kh-nav-right tabular-nums">
                {inbox.totalCount > 0 ? (
                  <>
                    <span className="rk-uk-dot warn" />
                    {inbox.totalCount}
                  </>
                ) : (
                  '0'
                )}
              </span>
            </button>
          </div>

          {/* Personal Space */}
          <div className="rk-kh-nav-group">
            <div className="rk-kh-group-head">
              <span>个人空间</span>
              <button
                type="button"
                className="rk-kh-group-act"
                onClick={() => {
                  setNewVaultTitle('');
                  setNewVaultOrigin('local');
                  setModal('new_personal');
                }}
              >
                + 新建
              </button>
            </div>
            <button
              type="button"
              className={`rk-kh-nav-item${selection === 'personal_memory' && !globalQuery ? ' active' : ''}`}
              onClick={() => {
                setGlobalQuery('');
                setSelection('personal_memory');
              }}
            >
              {KnowledgeIcons.brain!()}
              <span className="rk-truncate">个人长期记忆</span>
              <span className="rk-kh-nav-right tabular-nums">{memories.length}</span>
            </button>
            {personalVaults.map((v) => (
              <button
                key={v.id}
                type="button"
                className={`rk-kh-nav-item${typeof selection === 'object' && selection.id === v.id && !globalQuery ? ' active' : ''}`}
                onClick={() => {
                  setGlobalQuery('');
                  setSelection({ kind: 'vault', id: v.id });
                  setJumpTarget({});
                }}
              >
                {KnowledgeIcons.book!()}
                <span className="rk-truncate">{v.title}</span>
                <span className="rk-kh-nav-right">
                  {(v.pendingRawCount ?? 0) > 0 && <span className="rk-uk-dot warn" />}
                  {originLabel(v.storageOrigin)}
                </span>
              </button>
            ))}
          </div>

          {/* Project Knowledge Vaults */}
          <div className="rk-kh-nav-group">
            <div className="rk-kh-group-head">
              <span>项目知识库</span>
              <span className="tabular-nums">{activeProjects.length}</span>
            </div>
            {visibleProjects.length === 0 ? (
              <span className="rk-sb-empty-hint">暂无匹配的项目知识库</span>
            ) : (
              visibleProjects.map((p) => (
                <div key={p.id} className="rk-kh-nav-row">
                  <button
                    type="button"
                    className={`rk-kh-nav-item${typeof selection === 'object' && selection.id === p.id && !globalQuery ? ' active' : ''}`}
                    onClick={() => {
                      setGlobalQuery('');
                      setSelection({ kind: 'vault', id: p.id });
                      setJumpTarget({});
                      onSelectProject(p.id);
                    }}
                  >
                    {KnowledgeIcons.folder!()}
                    <span className="rk-truncate">{p.name}</span>
                    <span className="rk-kh-nav-right">
                      <span
                        role="button"
                        tabIndex={0}
                        className={`rk-kh-pin-hover${p.pinned ? ' pinned' : ''}`}
                        title={p.pinned ? '取消置顶' : '置顶项目'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleProjectPin(p);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.stopPropagation();
                            void handleToggleProjectPin(p);
                          }
                        }}
                      >
                        {KnowledgeIcons.pin!()}
                      </span>
                      {p.pendingRawCount > 0 && <span className="rk-uk-dot warn" />}
                      {originLabel(p.storageOrigin)}
                    </span>
                  </button>
                </div>
              ))
            )}
            {hiddenProjectCount > 0 && (
              <button
                type="button"
                className="rk-kh-collapse-btn"
                onClick={() => setShowMoreProjects(true)}
              >
                {KnowledgeIcons.chevR!()} 展开其余 {hiddenProjectCount} 个项目
              </button>
            )}
            {showMoreProjects && activeProjects.length > 5 && (
              <button
                type="button"
                className="rk-kh-collapse-btn"
                onClick={() => setShowMoreProjects(false)}
              >
                {KnowledgeIcons.chevD!()} 收起
              </button>
            )}
            {archivedProjects.length > 0 && (
              <>
                <button
                  type="button"
                  className="rk-kh-collapse-btn"
                  onClick={() => setShowArchived((v) => !v)}
                >
                  {showArchived ? KnowledgeIcons.chevD!() : KnowledgeIcons.chevR!()} 已归档只读（{archivedProjects.length}）
                </button>
                {showArchived &&
                  archivedProjects.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`rk-kh-nav-item${typeof selection === 'object' && selection.id === p.id && !globalQuery ? ' active' : ''}`}
                      onClick={() => {
                        setGlobalQuery('');
                        setSelection({ kind: 'vault', id: p.id });
                        setJumpTarget({});
                      }}
                    >
                      {KnowledgeIcons.folder!()}
                      <span className="rk-truncate">{p.name}</span>
                      <span className="rk-kh-nav-right">只读</span>
                    </button>
                  ))}
              </>
            )}
          </div>

          {/* Team & Shared Spaces */}
          <div className="rk-kh-nav-group">
            <div className="rk-kh-group-head">
              <span>团队与共享</span>
              <button
                type="button"
                className="rk-kh-group-act"
                onClick={() => {
                  setNewVaultTitle('');
                  setModal('new_team');
                }}
              >
                + 新建
              </button>
            </div>
            {teamVaults.length === 0 ? (
              <div className="rk-kh-solo-note">
                <span>
                  {isCloudConnected
                    ? '当前筛选下暂无团队公共库，可点右上角「+ 新建」沉淀跨项目规范。'
                    : '当前为 Solo 本机模式，可新建本地共享规范库，或在连入云端团队后自动同步公共库。'}
                </span>
              </div>
            ) : (
              teamVaults.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className={`rk-kh-nav-item${typeof selection === 'object' && selection.id === v.id && !globalQuery ? ' active' : ''}`}
                  onClick={() => {
                    setGlobalQuery('');
                    setSelection({ kind: 'vault', id: v.id });
                    setJumpTarget({});
                  }}
                >
                  {KnowledgeIcons.users!()}
                  <span className="rk-truncate">{v.title}</span>
                  <span className="rk-kh-nav-right">{v.readonly ? '只读' : originLabel(v.storageOrigin)}</span>
                </button>
              ))
            )}
          </div>
        </aside>
      )}

      {/* Main Content Area */}
      <main className="rk-kh-main">
        {globalQuery.trim() ? (
          <>
            <header className="rk-kh-topbar">
              <div className="rk-uk-meta-line">
                {!sidebarOpen && (
                  <button type="button" className="rk-icon-btn" onClick={() => setSidebarOpen(true)}>
                    {KnowledgeIcons.sidebar!()}
                  </button>
                )}
                <strong style={{ color: 'var(--text-primary)', fontSize: 13.5 }}>跨库检索</strong>
                <span className="rk-uk-meta-sep">·</span>
                <span className="tabular-nums">
                  {searching ? '检索中…' : `命中 ${matchedMemories.length + globalHits.length} 条`}
                </span>
              </div>
              <button
                type="button"
                className="rk-btn"
                style={{ height: 26, borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                onClick={() => setGlobalQuery('')}
              >
                清除搜索
              </button>
            </header>
            <div className="rk-kh-scroll">
              <div className="rk-kh-container">
                <div>
                  <h1 className="rk-kh-page-title">“{globalQuery}” 的跨库检索结果</h1>
                  <p className="rk-kh-page-sub">
                    同步检索个人长期记忆、个人专题库、活跃与归档项目（wiki/ 与 raw/）及团队共享库。
                  </p>
                </div>

                {matchedMemories.length > 0 && (
                  <div className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">个人长期记忆（{matchedMemories.length}）</span>
                    </div>
                    <div className="rk-c-card">
                      {matchedMemories.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="rk-c-row clickable"
                          onClick={() => {
                            setGlobalQuery('');
                            setSelection('personal_memory');
                            handleOpenMemoryModal(m);
                          }}
                        >
                          <div className="rk-c-row-main">
                            <div className="rk-c-row-title-line">
                              <span className="rk-c-row-title">{m.title}</span>
                              <span className="rk-badge">{m.category}</span>
                            </div>
                            <div className="rk-c-row-desc">{m.description}</div>
                          </div>
                          <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {groupedGlobalHits.map(([pid, group]) => (
                  <div key={pid} className="rk-c-section">
                    <div className="rk-c-section-head">
                      <span className="rk-c-section-label">
                        {group.label}（{group.hits.length}）
                      </span>
                    </div>
                    <div className="rk-c-card">
                      {group.hits.map((h, idx) => (
                        <button
                          key={`${h.projectId}-${h.path}-${idx}`}
                          type="button"
                          className="rk-c-row clickable"
                          onClick={() => {
                            setGlobalQuery('');
                            setSelection({ kind: 'vault', id: h.projectId });
                            setJumpTarget(
                              h.source === 'raw_source' && h.assetUri
                                ? { view: 'tiers', assetUri: h.assetUri }
                                : { view: 'tiers', path: h.path },
                            );
                            if (projectById.has(h.projectId)) onSelectProject(h.projectId);
                          }}
                        >
                          <div className="rk-c-row-main">
                            <div className="rk-c-row-title-line">
                              <span className="rk-c-row-title">{h.title}</span>
                              <span className="rk-badge">{h.source === 'raw_source' ? 'raw/' : 'wiki/'}</span>
                              <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                {h.path}
                              </span>
                            </div>
                            <div className="rk-c-row-desc">{h.snippet}</div>
                          </div>
                          <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}

                {!searching && matchedMemories.length + globalHits.length === 0 && (
                  <div className="rk-c-card">
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">未找到匹配的知识页、原典或长期记忆。</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        ) : selection === 'inbox' ? (
          <>
            <header className="rk-kh-topbar">
              <div className="rk-uk-meta-line">
                {!sidebarOpen && (
                  <button type="button" className="rk-icon-btn" onClick={() => setSidebarOpen(true)}>
                    {KnowledgeIcons.sidebar!()}
                  </button>
                )}
                <strong style={{ color: 'var(--text-primary)', fontSize: 13.5 }}>待编译收集箱</strong>
                <span className="rk-uk-meta-sep">·</span>
                <span className="tabular-nums">
                  {inbox.uncompiledRawCount} 待编译原典 · {inbox.lintIssueCount} Lint 异常
                </span>
              </div>
              <button
                type="button"
                className="rk-btn"
                style={{ height: 26, borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                onClick={() => void refreshHub()}
              >
                {KnowledgeIcons.refresh!()} 刷新
              </button>
            </header>
            <div className="rk-kh-scroll">
              <div className="rk-kh-container">
                <div>
                  <h1 className="rk-kh-page-title">待编译收集箱</h1>
                  <p className="rk-kh-page-sub">
                    聚合个人空间、活跃项目与团队库中尚未 Ingest 的不可变 raw/ 原典及断链/孤立页，处理后自动归入对应知识图谱。
                  </p>
                </div>
                <div className="rk-c-card">
                  {inbox.items.length === 0 ? (
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">收集箱已清空，所有知识空间均处于健康状态。</span>
                    </div>
                  ) : (
                    inbox.items.map((it) => (
                      <div key={it.id} className="rk-c-row">
                        <div
                          className="rk-c-row-main"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            setSelection({ kind: 'vault', id: it.vaultId });
                            setJumpTarget(
                              it.assetUri
                                ? { view: 'tiers', assetUri: it.assetUri }
                                : { view: 'tiers', path: it.path },
                            );
                          }}
                        >
                          <div className="rk-c-row-title-line">
                            <span className="rk-c-row-title font-mono" style={{ fontSize: 12.5 }}>
                              {it.path}
                            </span>
                            <span className="rk-badge-warn">
                              {it.kind === 'uncompiled_raw'
                                ? '未编译原典'
                                : it.kind === 'broken_link'
                                  ? '断链'
                                  : '孤立页'}
                            </span>
                            <span className="rk-uk-meta-line">
                              {it.vaultTitle} · {originLabel(it.storageOrigin)}
                            </span>
                          </div>
                          <div className="rk-c-row-desc">{it.summary}</div>
                        </div>
                        <div className="rk-c-row-right">
                          <button
                            type="button"
                            className="rk-btn"
                            style={{ height: 26, borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                            onClick={() => {
                              setSelection({ kind: 'vault', id: it.vaultId });
                              setJumpTarget(
                                it.assetUri
                                  ? { view: 'tiers', assetUri: it.assetUri }
                                  : { view: 'tiers', path: it.path },
                              );
                            }}
                          >
                            查看
                          </button>
                          {it.kind === 'uncompiled_raw' && it.assetUri && (
                            <button
                              type="button"
                              className="rk-btn-solid"
                              style={{ height: 26, borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                              disabled={busy}
                              onClick={() => void handleInboxIngest(it.vaultId, it.assetUri!)}
                            >
                              编译
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </>
        ) : selection === 'personal_memory' ? (
          <>
            <header className="rk-kh-topbar">
              <div className="rk-uk-meta-line">
                {!sidebarOpen && (
                  <button type="button" className="rk-icon-btn" onClick={() => setSidebarOpen(true)}>
                    {KnowledgeIcons.sidebar!()}
                  </button>
                )}
                <strong style={{ color: 'var(--text-primary)', fontSize: 13.5 }}>个人长期记忆</strong>
                <span className="rk-uk-meta-sep">·</span>
                <span>仅自己可见 · Worker 硬只读</span>
              </div>
              <button
                type="button"
                className="rk-btn-solid"
                style={{ height: 28, borderRadius: 'var(--radius-pill)', fontSize: 12 }}
                onClick={() => handleOpenMemoryModal(null)}
              >
                {KnowledgeIcons.plus!()} 新增记忆
              </button>
            </header>
            <div className="rk-kh-scroll">
              <div className="rk-kh-container">
                <div>
                  <h1 className="rk-kh-page-title">个人长期记忆（User Memory）</h1>
                  <p className="rk-kh-page-sub">
                    跨项目持久生效的个人偏好、避坑纠正与外部参考（对应 MEMORY.md 索引）；点击任意条目可编辑或删除。
                  </p>
                </div>

                <div className="rk-uk-pill-seg" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    className={`rk-uk-pill-seg-btn${memFilter === 'all' ? ' active' : ''}`}
                    onClick={() => setMemFilter('all')}
                  >
                    全部 ({memories.length})
                  </button>
                  {MEMORY_CATEGORIES.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      className={`rk-uk-pill-seg-btn${memFilter === cat ? ' active' : ''}`}
                      onClick={() => setMemFilter(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>

                <div className="rk-c-card">
                  {filteredMemories.length === 0 ? (
                    <div className="rk-c-row">
                      <span className="rk-c-row-desc">暂无匹配的个人记忆，点击右上角「+ 新增记忆」记录跨项目偏好或规范。</span>
                    </div>
                  ) : (
                    filteredMemories.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className="rk-c-row clickable"
                        onClick={() => handleOpenMemoryModal(m)}
                      >
                        <div className="rk-c-row-main">
                          <div className="rk-c-row-title-line">
                            <span className="rk-c-row-title">{m.title}</span>
                            <span className="rk-badge">{m.category}</span>
                          </div>
                          <div className="rk-c-row-desc">{m.description}</div>
                        </div>
                        <div className="rk-c-row-right">
                          <span className="rk-uk-meta-line tabular-nums">{m.updatedDay}</span>
                          <span style={{ color: 'var(--text-tertiary)' }}>{KnowledgeIcons.chevR!()}</span>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
            </div>
          </>
        ) : activeVaultObj ? (
          <ProjectKnowledgeWorkbench
            key={activeVaultObj.id}
            connected={connected}
            projectId={activeVaultObj.id}
            projectName={activeVaultObj.title}
            workingDir={activeVaultObj.workingDir}
            vaultScope={activeVaultObj.scope}
            vaultDescription={activeVaultObj.description}
            storageOrigin={activeVaultObj.storageOrigin}
            readonly={activeVaultObj.readonly}
            mountedProjectIds={activeVaultObj.mountedProjectIds}
            allProjects={projects.filter((p) => !p.archivedAtMs).map((p) => ({ id: p.id, name: p.name }))}
            {...(jumpTarget.view ? { initialView: jumpTarget.view } : {})}
            {...(jumpTarget.path ? { initialSelectedPath: jumpTarget.path } : {})}
            {...(jumpTarget.assetUri ? { initialPreviewAssetUri: jumpTarget.assetUri } : {})}
            {...(jumpTarget.edit ? { initialOpenEdit: jumpTarget.edit } : {})}
            invokeKmRpc={invokeKmRpc}
            {...(invokeWorkflowRpc ? { invokeWorkflowRpc } : {})}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            {...(activeVaultObj.scope === 'team'
              ? {
                  onToggleMountProject: (pid) => {
                    const v = vaultById.get(activeVaultObj.id);
                    if (v) return handleToggleTeamMount(v, pid);
                  },
                }
              : {})}
            {...(activeVaultObj.scope === 'project' && onOpenProjectInSessionRail
              ? { onOpenInSessionRail: () => onOpenProjectInSessionRail(activeVaultObj.id) }
              : {})}
            {...(onInsertMentionInChat
              ? { onInsertMention: (p) => onInsertMentionInChat(activeVaultObj.id, p) }
              : {})}
            onVaultMutated={() => void refreshHub()}
            {...(onNotice ? { onNotice } : {})}
          />
        ) : (
          <div className="rk-kh-scroll">
            <div className="rk-kh-container">
              <div className="rk-c-card">
                <div className="rk-c-row">
                  <span className="rk-c-row-desc">请从左侧选择一个个人库、项目知识库或待编译收集箱。</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Modals: New Personal / Team Vault & Memory CRUD */}
      {modal && (
        <div className="rk-uk-modal-backdrop" onClick={() => setModal(null)}>
          <div className="rk-uk-modal-card" onClick={(e) => e.stopPropagation()}>
            {(modal === 'new_personal' || modal === 'new_team') && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>{modal === 'new_team' ? '新建团队共享知识库' : '新建个人专题知识库'}</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">空间名称</label>
                  <input
                    className="rk-field"
                    placeholder={modal === 'new_team' ? '例如：研发架构规范库 / 安全基线' : '例如：AI 架构雷达 / 技术调研笔记'}
                    value={newVaultTitle}
                    onChange={(e) => setNewVaultTitle(e.target.value)}
                  />
                </div>
                {modal === 'new_personal' && (
                  <div className="rk-uk-form-col">
                    <label className="rk-uk-form-label">存储位置</label>
                    <select
                      className="rk-field"
                      value={newVaultOrigin}
                      onChange={(e) => setNewVaultOrigin(e.target.value as KnowledgeVaultOrigin)}
                    >
                      <option value="local">本机私有（仅存本机 SQLite）</option>
                      <option value="cloud">云端同步（跨设备可用）</option>
                    </select>
                  </div>
                )}
                <span className="rk-uk-meta-line">
                  将自动初始化标准 3 层 LLM Wiki（SCHEMA.md + raw/ + wiki/index.md）
                  {modal === 'new_personal' ? '，并对 Orca Worker 硬隔离。' : '，支持一键只读挂载到任意项目。'}
                </span>
                <div className="rk-uk-modal-foot">
                  <button type="button" className="rk-btn" onClick={() => setModal(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy || !newVaultTitle.trim()}
                    onClick={() => void handleCreateVault(modal === 'new_team' ? 'team' : 'personal')}
                  >
                    创建空间
                  </button>
                </div>
              </>
            )}

            {modal === 'memory' && (
              <>
                <div className="rk-uk-modal-head">
                  <h3>{editingMem ? '编辑个人长期记忆' : '新增个人长期记忆'}</h3>
                  <button type="button" className="rk-icon-btn" onClick={() => setModal(null)}>
                    {KnowledgeIcons.x!()}
                  </button>
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">记忆分类</label>
                  <select
                    className="rk-field"
                    value={memCat}
                    onChange={(e) => setMemCat(e.target.value as MemoryCategory)}
                  >
                    {MEMORY_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">标题</label>
                  <input
                    className="rk-field"
                    placeholder="例如：优先使用 Cindy 语义 Token，不硬编码色值"
                    value={memTitle}
                    onChange={(e) => setMemTitle(e.target.value)}
                  />
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">一句话索引摘要</label>
                  <input
                    className="rk-field"
                    placeholder="将写入 MEMORY.md 索引供每次会话召回"
                    value={memDesc}
                    onChange={(e) => setMemDesc(e.target.value)}
                  />
                </div>
                <div className="rk-uk-form-col">
                  <label className="rk-uk-form-label">正文详情（Why & How to apply）</label>
                  <textarea
                    className="rk-kr-ta"
                    rows={4}
                    value={memBody}
                    onChange={(e) => setMemBody(e.target.value)}
                  />
                </div>
                <div className="rk-uk-modal-foot">
                  {editingMem && (
                    <button
                      type="button"
                      className="rk-btn-danger"
                      style={{ marginRight: 'auto' }}
                      disabled={busy}
                      onClick={() => void handleDeleteMemory(editingMem)}
                    >
                      删除
                    </button>
                  )}
                  <button type="button" className="rk-btn" onClick={() => setModal(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy || !memTitle.trim()}
                    onClick={() => void handleSaveMemory()}
                  >
                    保存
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
