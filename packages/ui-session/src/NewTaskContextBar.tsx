import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GitWorkspaceInspection,
  ProjectDeploymentTarget,
  ProjectSourceKind,
  WorktreeCreationPolicy,
  WorktreePolicyState,
} from '@rakko/contracts';

export interface ContextProjectItem {
  id: string;
  name: string;
  rootPath: string;
  repoUrl?: string;
  sourceKind?: ProjectSourceKind;
  deploymentTarget?: ProjectDeploymentTarget;
  isGit: boolean;
  defaultBranch?: string;
}

export type ProjectLocationFilter = 'all' | 'local' | 'remote';

export function isRemoteProjectItem(project: Pick<ContextProjectItem, 'sourceKind' | 'deploymentTarget'>): boolean {
  return project.sourceKind === 'git_repo' || project.deploymentTarget === 'cloud_ready';
}

export function filterContextProjects(
  projects: readonly ContextProjectItem[],
  query: string,
  location: ProjectLocationFilter,
): ContextProjectItem[] {
  const q = query.trim().toLowerCase();
  return projects.filter((p) => {
    const remote = isRemoteProjectItem(p);
    if (location === 'local' && remote) return false;
    if (location === 'remote' && !remote) return false;
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.rootPath.toLowerCase().includes(q) ||
      (p.repoUrl?.toLowerCase().includes(q) ?? false)
    );
  });
}

export function formatWorktreePolicyLabel(policy: WorktreeCreationPolicy): string {
  if (policy === 'on_demand') return '按需创建';
  if (policy === 'eager') return '立即创建';
  return '直接在主目录';
}

export interface NewTaskContextBarProps {
  projects: ContextProjectItem[];
  selectedProjectId: string | null;
  newProjectMode: boolean;
  newProjectName: string;
  onSelectProject: (projectId: string | null) => void;
  onOpenNewProject: () => void;
  gitInspection: GitWorkspaceInspection | null;
  gitInspectLoading?: boolean;
  gitFetching?: boolean;
  onFetchGitRemote?: () => Promise<void>;
  worktreePolicyState: WorktreePolicyState;
  selectedBaseRef: string;
  onSelectBaseRef: (ref: string) => void;
  onChangeWorktreePolicy: (patch: {
    globalDefault?: WorktreeCreationPolicy;
    projectOverride?: WorktreeCreationPolicy | null;
    defaultBaseRef?: string | null;
  }) => Promise<void>;
  /** Optional local override when in unsaved newProjectMode before a projectId exists */
  draftPolicy: WorktreeCreationPolicy;
  onDraftPolicyChange: (policy: WorktreeCreationPolicy) => void;
}

type CtxMenuKind = 'device' | 'project' | 'worktree' | null;

export function NewTaskContextBar({
  projects,
  selectedProjectId,
  newProjectMode,
  newProjectName,
  onSelectProject,
  onOpenNewProject,
  gitInspection,
  gitInspectLoading = false,
  gitFetching = false,
  onFetchGitRemote,
  worktreePolicyState,
  selectedBaseRef,
  onSelectBaseRef,
  onChangeWorktreePolicy,
  draftPolicy,
  onDraftPolicyChange,
}: NewTaskContextBarProps) {
  const [openMenu, setOpenMenu] = useState<CtxMenuKind>(null);
  const [projectSearch, setProjectSearch] = useState('');
  const [projectFilter, setProjectFilter] = useState<ProjectLocationFilter>('all');
  const [branchSearch, setBranchSearch] = useState('');
  const [modesHelpOpen, setModesHelpOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onDocDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId],
  );

  const filteredProjects = useMemo(
    () => filterContextProjects(projects, projectSearch, projectFilter),
    [projects, projectSearch, projectFilter],
  );

  const showWorktreePill = Boolean(selectedProject || newProjectMode);
  const effectivePolicy: WorktreeCreationPolicy = selectedProject
    ? worktreePolicyState.effectivePolicy
    : draftPolicy;
  const worktreeEnabled = effectivePolicy !== 'direct';
  const worktreeModeSeg: 'on_demand' | 'eager' = effectivePolicy === 'eager' ? 'eager' : 'on_demand';
  const hasProjectOverride = Boolean(selectedProject && worktreePolicyState.projectOverride !== null);

  const effectiveBranchLabel =
    selectedBaseRef ||
    gitInspection?.defaultRemoteRef ||
    gitInspection?.currentBranch ||
    selectedProject?.defaultBranch ||
    'main';

  const branchQuery = branchSearch.trim().toLowerCase();
  const filteredExistingWts = useMemo(
    () =>
      (gitInspection?.existingWorktrees ?? []).filter(
        (w) =>
          !branchQuery ||
          w.branch.toLowerCase().includes(branchQuery) ||
          w.relPath.toLowerCase().includes(branchQuery),
      ),
    [gitInspection?.existingWorktrees, branchQuery],
  );
  const filteredRemoteBranches = useMemo(
    () =>
      (gitInspection?.remoteBranches ?? []).filter(
        (b) => !branchQuery || b.name.toLowerCase().includes(branchQuery),
      ),
    [gitInspection?.remoteBranches, branchQuery],
  );
  const filteredLocalBranches = useMemo(
    () =>
      (gitInspection?.localBranches ?? []).filter(
        (b) => !branchQuery || b.name.toLowerCase().includes(branchQuery),
      ),
    [gitInspection?.localBranches, branchQuery],
  );

  const applyEffectivePolicy = (next: WorktreeCreationPolicy) => {
    if (selectedProject) {
      void onChangeWorktreePolicy({ projectOverride: next });
    } else {
      onDraftPolicyChange(next);
    }
  };

  const handleToggleWorktree = () => {
    if (worktreeEnabled) {
      applyEffectivePolicy('direct');
    } else {
      const restoreTarget: WorktreeCreationPolicy =
        worktreePolicyState.globalDefault === 'eager' ? 'eager' : 'on_demand';
      applyEffectivePolicy(restoreTarget);
    }
  };

  const renderSyncBanner = () => {
    if (gitInspectLoading) {
      return <div className="rk-wt-sync muted">正在检查仓库与分支状态…</div>;
    }
    if (newProjectMode && (!gitInspection || !gitInspection.isGit)) {
      return <div className="rk-wt-sync ok">✓ 新建项目将自动初始化 Git（默认分支 main）并应用所选策略</div>;
    }
    if (!gitInspection || !gitInspection.isGit) {
      return <div className="rk-wt-sync muted">当前目录不是 Git 仓库，将直接在项目目录运行</div>;
    }
    const usingRemoteRef = Boolean(
      gitInspection.defaultRemoteRef && selectedBaseRef === gitInspection.defaultRemoteRef,
    );
    if (usingRemoteRef || gitInspection.syncStatus === 'up_to_date') {
      return <div className="rk-wt-sync ok">✓ 已选用云端最新版本，无需额外同步</div>;
    }
    if (gitInspection.syncStatus === 'behind') {
      return (
        <div className="rk-wt-sync warn">
          <span>!</span>
          <span>
            当前本地分支落后云端 {gitInspection.behindCount} 个提交
            {gitInspection.defaultRemoteRef ? `，建议选用 ${gitInspection.defaultRemoteRef}` : ''}
          </span>
        </div>
      );
    }
    if (gitInspection.syncStatus === 'ahead') {
      return <div className="rk-wt-sync muted">当前本地分支领先云端 {gitInspection.aheadCount} 个提交</div>;
    }
    if (gitInspection.syncStatus === 'diverged') {
      return (
        <div className="rk-wt-sync warn">
          <span>!</span>
          <span>
            与云端有分叉（领先 {gitInspection.aheadCount} / 落后 {gitInspection.behindCount}）
          </span>
        </div>
      );
    }
    return <div className="rk-wt-sync muted">本机仓库暂未关联远程 origin，将基于本地分支创建副本</div>;
  };

  return (
    <div ref={rootRef} className="rk-new-context-pills">
      {/* 1. Device Pill ("本机 ⌄", Cindy Image 2) */}
      <div className={`rk-new-pill-wrap${openMenu === 'device' ? ' open' : ''}`}>
        <button
          type="button"
          className="rk-new-ctx-pill"
          title="选择任务运行设备"
          onClick={() => setOpenMenu((m) => (m === 'device' ? null : 'device'))}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="4" width="20" height="13" rx="2" />
            <path d="M2 20h20" />
          </svg>
          <span>本机</span>
          <svg className="rk-pill-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        {openMenu === 'device' && (
          <div className="rk-cindy-ctx-pop rk-cindy-device-pop" role="menu" aria-label="设备选择">
            <div className="rk-ctx-section-label">设备</div>
            <button
              type="button"
              className="rk-ctx-device-row active"
              onClick={() => setOpenMenu(null)}
            >
              <span className="rk-ctx-device-ic">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="4" width="20" height="13" rx="2" />
                  <path d="M2 20h20" />
                </svg>
              </span>
              <span className="rk-ctx-device-text">
                <span className="rk-ctx-device-title">本机</span>
                <span className="rk-ctx-device-sub">在这台电脑上运行</span>
              </span>
              <svg className="rk-ctx-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </button>
            <div className="rk-ctx-divider" />
            <button
              type="button"
              className="rk-ctx-device-row disabled"
              disabled
              title="远端设备与云端执行节点将在 Stage D 开放"
            >
              <span className="rk-ctx-device-ic">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="4" width="20" height="13" rx="2" />
                  <path d="M2 20h20" />
                </svg>
              </span>
              <span className="rk-ctx-device-text">
                <span className="rk-ctx-device-title">
                  <span className="rk-ctx-offline-dot" />
                  <span>远端设备</span>
                </span>
                <span className="rk-ctx-device-sub">离线 · 连上后可用</span>
              </span>
            </button>
          </div>
        )}
      </div>

      {/* 2. Conversation / Project Switcher Pill ("对话 ⌄" <-> "rakko-mates ⌄", Cindy Image 3) */}
      <div className={`rk-new-pill-wrap${openMenu === 'project' ? ' open' : ''}`}>
        <button
          type="button"
          className="rk-new-ctx-pill"
          title="在纯对话与项目工作区之间切换"
          onClick={() => setOpenMenu((m) => (m === 'project' ? null : 'project'))}
        >
          {selectedProject ? (
            <>
              <span className="rk-ctx-proj-mini-badge">
                {selectedProject.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="rk-truncate" style={{ maxWidth: 140 }}>
                {selectedProject.name}
              </span>
            </>
          ) : newProjectMode ? (
            <>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                <path d="M12 11v6M9 14h6" />
              </svg>
              <span className="rk-truncate" style={{ maxWidth: 140 }}>
                {newProjectName.trim() || '新建项目'}
              </span>
            </>
          ) : (
            <>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              <span>对话</span>
            </>
          )}
          <svg className="rk-pill-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        {openMenu === 'project' && (
          <div className="rk-cindy-ctx-pop rk-cindy-proj-pop" role="menu" aria-label="对话或选择项目">
            <div className="rk-ctx-section-label">对话或选择项目</div>
            <button
              type="button"
              className={`rk-ctx-chat-row${!selectedProject && !newProjectMode ? ' active' : ''}`}
              onClick={() => {
                onSelectProject(null);
                setOpenMenu(null);
              }}
            >
              <span className="rk-ctx-chat-left">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
                <span>对话</span>
              </span>
              {!selectedProject && !newProjectMode && (
                <svg className="rk-ctx-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              )}
            </button>

            <div className="rk-ctx-proj-head">
              <span className="rk-ctx-section-label" style={{ padding: 0 }}>项目</span>
              <div className="rk-ctx-filter-tabs" role="tablist" aria-label="筛选本地或远端项目">
                {(
                  [
                    { id: 'all', label: '全部' },
                    { id: 'local', label: '本地' },
                    { id: 'remote', label: '远端' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={projectFilter === tab.id}
                    className={`rk-ctx-filter-tab${projectFilter === tab.id ? ' active' : ''}`}
                    onClick={() => setProjectFilter(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="rk-ctx-search">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                autoFocus
                value={projectSearch}
                onChange={(e) => setProjectSearch(e.target.value)}
                placeholder="搜索项目"
                aria-label="搜索项目"
              />
            </div>

            <div className="rk-ctx-proj-list">
              {filteredProjects.length === 0 ? (
                <div className="rk-ctx-empty">
                  {projects.length === 0
                    ? '暂无项目，点击下方新建项目'
                    : projectFilter === 'remote'
                      ? '暂无远端项目'
                      : projectFilter === 'local'
                        ? '暂无本地项目'
                        : '没有匹配的项目'}
                </div>
              ) : (
                filteredProjects.map((p) => {
                  const remote = isRemoteProjectItem(p);
                  const active = selectedProject?.id === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`rk-ctx-proj-row${active ? ' active' : ''}`}
                      onClick={() => {
                        onSelectProject(p.id);
                        setOpenMenu(null);
                      }}
                    >
                      <span className={`rk-ctx-proj-avatar${remote ? ' remote' : ''}`}>
                        {p.name.slice(0, 2).toUpperCase()}
                      </span>
                      <span className="rk-ctx-proj-body">
                        <span className="rk-ctx-proj-title-row">
                          <span className="rk-ctx-proj-name rk-truncate">{p.name}</span>
                          <span className={`rk-ctx-loc-tag${remote ? ' remote' : ' local'}`}>
                            {remote ? '远端' : '本地'}
                          </span>
                        </span>
                        <span className="rk-ctx-proj-path font-mono rk-truncate">
                          {remote && p.repoUrl ? p.repoUrl : p.rootPath}
                        </span>
                      </span>
                      {active && (
                        <svg className="rk-ctx-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            <div className="rk-ctx-divider" />
            <button
              type="button"
              className="rk-ctx-new-proj-btn"
              onClick={() => {
                setOpenMenu(null);
                onOpenNewProject();
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                <path d="M12 11v6M9 14h6" />
              </svg>
              <span>新建项目</span>
            </button>
          </div>
        )}
      </div>

      {/* 3. Worktree / Task Workspace Pill ("origin/main | ● worktree ⌄", Cindy Image 4) */}
      {showWorktreePill && (
        <div className={`rk-new-pill-wrap${openMenu === 'worktree' ? ' open' : ''}`}>
          <button
            type="button"
            className="rk-new-ctx-pill rk-new-wt-pill"
            title="配置任务工作区、Worktree 模式与起点分支"
            onClick={() => setOpenMenu((m) => (m === 'worktree' ? null : 'worktree'))}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span className="rk-truncate" style={{ maxWidth: 136 }}>
              {effectiveBranchLabel}
            </span>
            <span className="rk-wt-pill-sep" aria-hidden="true" />
            <span className={`rk-wt-pill-dot${worktreeEnabled ? ' on' : ''}`} aria-hidden="true" />
            <span className="rk-wt-pill-mode">{worktreeEnabled ? 'worktree' : '主目录'}</span>
            <svg className="rk-pill-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          {openMenu === 'worktree' && (
            <div className="rk-cindy-ctx-pop rk-cindy-wt-pop" role="dialog" aria-label="任务工作区设置">
              {/* Top Header */}
              <div className="rk-wt-pop-head">
                <strong className="rk-wt-pop-title">任务工作区</strong>
                <div className="rk-wt-pop-actions">
                  {onFetchGitRemote && gitInspection?.isGit && (
                    <button
                      type="button"
                      className="rk-wt-head-btn"
                      disabled={gitFetching}
                      onClick={() => void onFetchGitRemote()}
                    >
                      <svg className={gitFetching ? 'rk-spin' : undefined} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                        <polyline points="21 3 21 9 15 9" />
                      </svg>
                      <span>{gitFetching ? '检查中…' : '检查更新'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="rk-wt-help-ic"
                    title="了解任务工作区与 Worktree"
                    aria-label="帮助"
                    onClick={() => setGuideOpen((v) => !v)}
                  >
                    ?
                  </button>
                </div>
              </div>

              {/* Isolated Worktree Toggle + On-Demand / Eager Segmented Control */}
              <div className="rk-wt-section">
                <div className="rk-wt-toggle-row">
                  <div className="rk-wt-toggle-copy">
                    <div className="rk-wt-toggle-title">
                      <span>新建独立副本</span>
                      <span className="rk-wt-inline-tag font-mono">worktree</span>
                    </div>
                    <div className="rk-wt-toggle-sub">单独建一个副本，不动主目录</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={worktreeEnabled}
                    aria-label="新建独立副本 worktree"
                    className={`rk-cindy-switch${worktreeEnabled ? ' on' : ''}`}
                    onClick={handleToggleWorktree}
                  />
                </div>

                {worktreeEnabled && (
                  <>
                    <div className="rk-st-seg rk-wt-seg" role="radiogroup" aria-label="Worktree 创建时机">
                      <span
                        className="rk-st-seg-thumb"
                        aria-hidden="true"
                        style={{
                          transform: worktreeModeSeg === 'eager' ? 'translateX(100%)' : 'translateX(0%)',
                        }}
                      />
                      <button
                        type="button"
                        role="radio"
                        aria-checked={worktreeModeSeg === 'on_demand'}
                        className={`rk-st-seg-btn${worktreeModeSeg === 'on_demand' ? ' active' : ''}`}
                        onClick={() => applyEffectivePolicy('on_demand')}
                      >
                        按需创建
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={worktreeModeSeg === 'eager'}
                        className={`rk-st-seg-btn${worktreeModeSeg === 'eager' ? ' active' : ''}`}
                        onClick={() => applyEffectivePolicy('eager')}
                      >
                        立即创建
                      </button>
                    </div>
                    <div className="rk-wt-mode-desc">
                      {worktreeModeSeg === 'on_demand'
                        ? '先用只读快照。编辑、构建、测试、部分查询和桌面操作可能需要创建工作区。'
                        : '发起首条消息时立即拉起独立副本 worktree，整个任务都在隔离分支中执行。'}
                    </div>
                  </>
                )}

                {/* Global Default & Project Override */}
                <div className="rk-wt-global-row">
                  <div className="rk-wt-global-copy">
                    <div className="rk-wt-global-title">全局默认</div>
                    <div className="rk-wt-global-sub">
                      {hasProjectOverride ? (
                        <>
                          <span>此项目已单独设置</span>
                          <button
                            type="button"
                            className="rk-wt-reset-link"
                            onClick={() => void onChangeWorktreePolicy({ projectOverride: null })}
                          >
                            恢复跟随
                          </button>
                        </>
                      ) : (
                        <span>当前项目跟随全局默认</span>
                      )}
                    </div>
                  </div>
                  <select
                    className="rk-wt-global-select"
                    aria-label="全局默认 Worktree 模式"
                    value={worktreePolicyState.globalDefault}
                    onChange={(e) => {
                      const val = e.target.value as WorktreeCreationPolicy;
                      void onChangeWorktreePolicy({ globalDefault: val });
                      if (!selectedProject) onDraftPolicyChange(val);
                    }}
                  >
                    <option value="on_demand">{formatWorktreePolicyLabel('on_demand')}</option>
                    <option value="eager">{formatWorktreePolicyLabel('eager')}</option>
                    <option value="direct">{formatWorktreePolicyLabel('direct')}</option>
                  </select>
                </div>

                <button
                  type="button"
                  className="rk-wt-disclosure"
                  onClick={() => setModesHelpOpen((v) => !v)}
                >
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.1"
                    style={{ transform: modesHelpOpen ? 'rotate(90deg)' : undefined, transition: 'transform 140ms ease' }}
                  >
                    <polyline points="9 6 15 12 9 18" />
                  </svg>
                  <span>三种模式有什么区别？</span>
                </button>
                {modesHelpOpen && (
                  <div className="rk-wt-help-box">
                    <div>
                      <strong>按需创建</strong>：先读主目录做分析/问答，零磁盘开销；首次触发写文件或构建命令时自动切入隔离副本。
                    </div>
                    <div>
                      <strong>立即创建</strong>：发送任务时立即基于所选分支拉起独立 worktree，适合明确要改代码的研发任务。
                    </div>
                    <div>
                      <strong>直接在主目录</strong>：不建副本，所有改动直接落盘在当前项目目录。
                    </div>
                  </div>
                )}
              </div>

              <div className="rk-ctx-divider" />

              {/* Remote Sync Banner */}
              <div className="rk-wt-sync-wrap">{renderSyncBanner()}</div>

              {/* Branch & Existing Worktree Selector */}
              {gitInspection?.isGit && (
                <>
                  <div className="rk-ctx-divider" />
                  <div className="rk-wt-branches-wrap">
                    <div className="rk-ctx-search">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                        <circle cx="11" cy="11" r="7" />
                        <path d="m20 20-3.5-3.5" />
                      </svg>
                      <input
                        value={branchSearch}
                        onChange={(e) => setBranchSearch(e.target.value)}
                        placeholder="搜索分支"
                        aria-label="搜索分支"
                      />
                    </div>

                    <div className="rk-wt-branch-scroll">
                      {filteredExistingWts.length > 0 && (
                        <div className="rk-wt-branch-group">
                          <div className="rk-wt-group-head">
                            <span>已有 worktree</span>
                            <span>点击选为起点</span>
                          </div>
                          {filteredExistingWts.map((wt) => {
                            const active = selectedBaseRef === wt.branch;
                            return (
                              <button
                                key={wt.path}
                                type="button"
                                className={`rk-wt-branch-row${active ? ' active' : ''}`}
                                onClick={() => {
                                  onSelectBaseRef(wt.branch);
                                  if (selectedProject) {
                                    void onChangeWorktreePolicy({ defaultBaseRef: wt.branch });
                                  }
                                }}
                              >
                                <div className="rk-wt-branch-body">
                                  <div className="rk-wt-branch-title-row">
                                    <span className="rk-wt-branch-name rk-truncate">{wt.branch}</span>
                                    <span className="rk-wt-badge-wt">已有 worktree</span>
                                  </div>
                                  <div className="rk-wt-branch-sub rk-truncate">
                                    <span className="font-mono">{wt.relPath}</span>
                                    {wt.dirtyCount > 0 && (
                                      <span className="rk-wt-dirty-note tabular-nums">
                                        {' '}
                                        · {wt.dirtyCount} 个未提交 · 新建不带入
                                      </span>
                                    )}
                                  </div>
                                </div>
                                {active && (
                                  <svg className="rk-ctx-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {filteredRemoteBranches.length > 0 && (
                        <div className="rk-wt-branch-group">
                          <div className="rk-wt-group-head">
                            <span>远程</span>
                            <span>团队最新合并版本</span>
                          </div>
                          {filteredRemoteBranches.map((rb) => {
                            const active = selectedBaseRef === rb.name;
                            return (
                              <button
                                key={rb.name}
                                type="button"
                                className={`rk-wt-branch-row${active ? ' active' : ''}`}
                                onClick={() => {
                                  onSelectBaseRef(rb.name);
                                  if (selectedProject) {
                                    void onChangeWorktreePolicy({ defaultBaseRef: rb.name });
                                  }
                                }}
                              >
                                <div className="rk-wt-branch-body">
                                  <div className="rk-wt-branch-title-row">
                                    <span className="rk-wt-branch-name rk-truncate">{rb.name}</span>
                                    {rb.isRecommended && <span className="rk-wt-badge-rec">推荐</span>}
                                  </div>
                                  {rb.isRecommended && (
                                    <div className="rk-wt-branch-sub">基于云端最新代码开始</div>
                                  )}
                                </div>
                                {active && (
                                  <svg className="rk-ctx-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {filteredLocalBranches.length > 0 && (
                        <div className="rk-wt-branch-group">
                          <div className="rk-wt-group-head">
                            <span>本地分支</span>
                            <span>本机已有分支</span>
                          </div>
                          {filteredLocalBranches.map((lb) => {
                            const active = selectedBaseRef === lb.name;
                            return (
                              <button
                                key={lb.name}
                                type="button"
                                className={`rk-wt-branch-row${active ? ' active' : ''}`}
                                onClick={() => {
                                  onSelectBaseRef(lb.name);
                                  if (selectedProject) {
                                    void onChangeWorktreePolicy({ defaultBaseRef: lb.name });
                                  }
                                }}
                              >
                                <div className="rk-wt-branch-body">
                                  <div className="rk-wt-branch-title-row">
                                    <span className="rk-wt-branch-name rk-truncate">{lb.name}</span>
                                    {lb.isCurrent && <span className="rk-wt-inline-tag">当前</span>}
                                  </div>
                                </div>
                                {active && (
                                  <svg className="rk-ctx-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {filteredExistingWts.length === 0 &&
                        filteredRemoteBranches.length === 0 &&
                        filteredLocalBranches.length === 0 && (
                          <div className="rk-ctx-empty">没有匹配的分支</div>
                        )}
                    </div>
                  </div>
                </>
              )}

              {/* Bottom 30s Visual Guide */}
              <div className="rk-ctx-divider" />
              <button
                type="button"
                className="rk-wt-guide-foot"
                onClick={() => setGuideOpen((v) => !v)}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
                  <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
                </svg>
                <span>不熟悉分支与 worktree? 30 秒图解</span>
              </button>
              {guideOpen && (
                <div className="rk-wt-guide-panel">
                  <div className="rk-wt-guide-diagram font-mono">
                    <div>主目录 (main) ──── 保持干净，随时继续你的开发</div>
                    <div>  └─ worktree (rakko/task-x) ── AI 独立副本</div>
                    <div>        └─ 审阅 Diff ──▶ 一键「合回主分支」或「清理」</div>
                  </div>
                  <div className="rk-wt-guide-note">
                    提示：worktree 共享同一个 Git 仓库历史，秒级创建且只占极少空间；多个任务可并行改代码互不干扰。
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
