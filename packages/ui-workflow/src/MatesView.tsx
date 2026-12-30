import { useMemo, useState } from 'react';
import {
  microsToUsd,
  usdToMicros,
  type ExternalWikiRef,
  type HostedAppSummary,
  type PermissionMode,
  type RuntimeKind,
  type SkillSummary,
  type TeamBlueprintRecord,
  type TeammateKind,
  type TeammateRecord,
  type TeammateRoleCategory,
  type TeammateWorktreeMode,
  type WorkflowVisibility,
} from '@rakko/contracts';
import { CrossProjectWikiPicker } from './CrossProjectWikiPicker.js';

export interface MatesViewProps {
  teammates: TeammateRecord[];
  blueprints: TeamBlueprintRecord[];
  boundTeammateSlugs: ReadonlySet<string>;
  projectId?: string;
  projectName?: string;
  availableGroups: string[];
  installedSkills: SkillSummary[];
  hostedApps: HostedAppSummary[];
  busy: boolean;
  notice?: string;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
  onStartChatWithTeammate?: (teammate: TeammateRecord) => void;
  onLaunchBlueprintInOrca?: (blueprint: TeamBlueprintRecord) => void;
  onAddTeammateToCanvas?: (teammate: TeammateRecord) => void;
}

const ROLE_LABELS: Record<TeammateRoleCategory, string> = {
  lead: '架构 Lead',
  developer: '研发',
  reviewer: '审阅',
  tester: '测试',
  cua: '视觉验收',
  analyst: '分析',
  custom: '自定义',
};

const WORKTREE_LABELS: Record<TeammateWorktreeMode, string> = {
  isolated_worktree: '独立 Worktree',
  shared_root: '共享工作目录',
  cua_sandbox: 'CUA 沙箱',
};

const NOTIFY_LABELS: Record<'inbox' | 'im' | 'email', string> = {
  inbox: '工作台收件箱',
  im: '企业 IM',
  email: '邮件通知',
};

function avatarInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'AI';
  return trimmed.slice(0, 2).toUpperCase();
}

function slugify(input: string, fallbackPrefix: string): string {
  const clean = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean.length >= 2 ? clean.slice(0, 60) : `${fallbackPrefix}-${Date.now().toString().slice(-4)}`;
}

export function MatesView(props: MatesViewProps) {
  const {
    teammates,
    blueprints,
    boundTeammateSlugs,
    projectId,
    projectName,
    availableGroups,
    installedSkills,
    hostedApps,
    busy,
    notice,
    invokeRpc,
    onRefresh,
    onNotice,
    onStartChatWithTeammate,
    onLaunchBlueprintInOrca,
    onAddTeammateToCanvas,
  } = props;

  const [subtab, setSubtab] = useState<'roster' | 'blueprints'>('roster');
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'ai' | 'human'>('all');
  const [submitting, setSubmitting] = useState(false);

  // Mate Slide-Over Drawer state
  const [mateDrawerOpen, setMateDrawerOpen] = useState(false);
  const [editingMate, setEditingMate] = useState<TeammateRecord | null>(null);
  const [tmKind, setTmKind] = useState<TeammateKind>('ai');
  const [tmName, setTmName] = useState('');
  const [tmSlug, setTmSlug] = useState('');
  const [tmRole, setTmRole] = useState<TeammateRoleCategory>('developer');
  const [tmVis, setTmVis] = useState<WorkflowVisibility>('workspace');
  const [tmHarness, setTmHarness] = useState<RuntimeKind>('pi');
  const [tmRoute, setTmRoute] = useState(availableGroups[0] ?? 'standard');
  const [tmFallbacks, setTmFallbacks] = useState('fast');
  const [tmPerm, setTmPerm] = useState<PermissionMode>('workspace-write');
  const [tmWorktreeMode, setTmWorktreeMode] = useState<TeammateWorktreeMode>('isolated_worktree');
  const [tmWikiPaths, setTmWikiPaths] = useState('wiki/**');
  const [tmExternalWikiRefs, setTmExternalWikiRefs] = useState<ExternalWikiRef[]>([]);
  const [tmSelectedSkills, setTmSelectedSkills] = useState<string[]>([]);
  const [tmExtraSkills, setTmExtraSkills] = useState('');
  const [tmSelectedPlugins, setTmSelectedPlugins] = useState<string[]>([]);
  const [tmPrompt, setTmPrompt] = useState('');
  const [tmReadMem, setTmReadMem] = useState(true);
  const [tmCua, setTmCua] = useState(false);
  const [tmHumanTitle, setTmHumanTitle] = useState('');
  const [tmHumanEmail, setTmHumanEmail] = useState('');
  const [tmHumanChannel, setTmHumanChannel] = useState<'inbox' | 'im' | 'email'>('inbox');

  // Blueprint Create/Edit Modal state
  const [bpModalOpen, setBpModalOpen] = useState(false);
  const [editingBp, setEditingBp] = useState<TeamBlueprintRecord | null>(null);
  const [bpName, setBpName] = useState('');
  const [bpSlug, setBpSlug] = useState('');
  const [bpLeadSlug, setBpLeadSlug] = useState('');
  const [bpBudgetUsd, setBpBudgetUsd] = useState('12');
  const [bpMembersText, setBpMembersText] = useState('');
  const [bpRules, setBpRules] = useState('');

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'mate'; slug: string; label: string } | { kind: 'blueprint'; slug: string; label: string } | null
  >(null);

  const filteredTeammates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return teammates.filter((t) => {
      if (kindFilter !== 'all' && t.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        t.displayName.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.roleCategory.toLowerCase().includes(q) ||
        t.personaPrompt.toLowerCase().includes(q) ||
        t.boundSkills.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [teammates, search, kindFilter]);

  const openMateDrawer = (mate: TeammateRecord | null) => {
    setEditingMate(mate);
    if (mate) {
      setTmKind(mate.kind);
      setTmName(mate.displayName);
      setTmSlug(mate.slug);
      setTmRole(mate.roleCategory);
      setTmVis(mate.visibility);
      setTmHarness(mate.defaultHarness);
      setTmRoute(mate.modelPolicy.primaryRoute || availableGroups[0] || 'standard');
      setTmFallbacks(mate.modelPolicy.fallbackRoutes.join(', '));
      setTmPerm(mate.permissionMode);
      setTmWorktreeMode(mate.worktreeMode);
      setTmWikiPaths(mate.wikiWritePaths.join(', '));
      setTmExternalWikiRefs(mate.externalWikiRefs ?? []);
      const installedSet = new Set(installedSkills.map((s) => s.slug));
      setTmSelectedSkills(mate.boundSkills.filter((s) => installedSet.has(s)));
      setTmExtraSkills(mate.boundSkills.filter((s) => !installedSet.has(s)).join(', '));
      setTmSelectedPlugins(mate.boundPlugins);
      setTmPrompt(mate.personaPrompt);
      setTmReadMem(mate.readProjectMemory);
      setTmCua(mate.cuaEnabled);
      setTmHumanTitle(mate.humanProfile?.title ?? '');
      setTmHumanEmail(mate.humanProfile?.email ?? '');
      setTmHumanChannel(mate.humanProfile?.notifyChannel ?? 'inbox');
    } else {
      setTmKind('ai');
      setTmName('');
      setTmSlug('');
      setTmRole('developer');
      setTmVis('workspace');
      setTmHarness('pi');
      setTmRoute(availableGroups[0] ?? 'standard');
      setTmFallbacks('fast');
      setTmPerm('workspace-write');
      setTmWorktreeMode('isolated_worktree');
      setTmWikiPaths('wiki/**');
      setTmExternalWikiRefs([]);
      setTmSelectedSkills([]);
      setTmExtraSkills('');
      setTmSelectedPlugins([]);
      setTmPrompt('');
      setTmReadMem(true);
      setTmCua(false);
      setTmHumanTitle('');
      setTmHumanEmail('');
      setTmHumanChannel('inbox');
    }
    setMateDrawerOpen(true);
  };

  const handleSaveMate = async () => {
    const finalName = tmName.trim();
    if (!finalName) {
      onNotice('请填写伙伴显示名称');
      return;
    }
    const finalSlug = tmSlug.trim() ? slugify(tmSlug, 'mate') : slugify(finalName, 'mate');
    setSubmitting(true);
    try {
      const saved = await invokeRpc<TeammateRecord>('identity-team.upsertTeammate', {
        slug: finalSlug,
        displayName: finalName,
        kind: tmKind,
        roleCategory: tmKind === 'human' ? 'reviewer' : tmRole,
        visibility: tmVis,
        personaPrompt: tmPrompt.trim(),
        defaultHarness: tmHarness,
        modelPolicy: {
          primaryRoute: tmRoute,
          fallbackRoutes: tmFallbacks
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        permissionMode: tmKind === 'human' ? 'read-only' : tmPerm,
        worktreeMode: tmKind === 'human' ? 'shared_root' : tmWorktreeMode,
        boundSkills: [
          ...new Set([
            ...tmSelectedSkills,
            ...tmExtraSkills
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ]),
        ],
        boundPlugins: tmSelectedPlugins,
        readProjectMemory: tmReadMem,
        cuaEnabled: tmCua,
        wikiWritePaths: tmWikiPaths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        externalWikiRefs: tmExternalWikiRefs,
        ...(tmKind === 'human'
          ? {
              humanProfile: {
                ...(tmHumanTitle.trim() ? { title: tmHumanTitle.trim() } : {}),
                ...(tmHumanEmail.trim() ? { email: tmHumanEmail.trim() } : {}),
                notifyChannel: tmHumanChannel,
              },
            }
          : {}),
        ...(projectId && !editingMate ? { bindProjectId: projectId } : {}),
      });
      setMateDrawerOpen(false);
      onNotice(`已保存${saved.kind === 'human' ? '真人成员' : 'AI 伙伴'}「${saved.displayName}」v${saved.version}`);
      await onRefresh();
    } catch (err) {
      onNotice(`保存伙伴失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const openBpModal = (bp: TeamBlueprintRecord | null) => {
    setEditingBp(bp);
    if (bp) {
      setBpName(bp.name);
      setBpSlug(bp.slug);
      setBpLeadSlug(bp.leadTeammateSlug ?? '');
      setBpBudgetUsd(
        bp.defaultBudgetCapMicros !== undefined ? String(Math.max(1, Math.round(microsToUsd(bp.defaultBudgetCapMicros)))) : '12',
      );
      setBpMembersText(
        bp.members.map((m) => `${m.teammateSlug}:${m.count}:${m.worktreeMode ?? 'isolated_worktree'}`).join(', '),
      );
      setBpRules(bp.collaborationRules ?? '');
    } else {
      const firstAi = teammates.find((t) => t.kind === 'ai');
      setBpName('');
      setBpSlug('');
      setBpLeadSlug(firstAi?.slug ?? '');
      setBpBudgetUsd('12');
      setBpMembersText(
        firstAi ? `${firstAi.slug}:1:isolated_worktree` : 'developer:1:isolated_worktree, reviewer:1:shared_root',
      );
      setBpRules('');
    }
    setBpModalOpen(true);
  };

  const handleSaveBp = async () => {
    const finalName = bpName.trim();
    if (!finalName) {
      onNotice('请填写班底名称');
      return;
    }
    const finalSlug = bpSlug.trim() ? slugify(bpSlug, 'squad') : slugify(finalName, 'squad');
    const members = bpMembersText
      .split(',')
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .map((chunk) => {
        const [slugPart, countRaw, wtRaw] = chunk.split(':').map((s) => s.trim());
        return {
          teammateSlug: slugPart || 'developer',
          count: Math.max(1, Math.min(8, Number(countRaw || '1') || 1)),
          worktreeMode: wtRaw === 'shared_root' ? 'shared_root' : 'isolated_worktree',
        };
      });
    if (members.length === 0) {
      onNotice('请至少配置 1 个成员编组');
      return;
    }
    const parsedBudget = Number(bpBudgetUsd);
    setSubmitting(true);
    try {
      const saved = await invokeRpc<TeamBlueprintRecord>('identity-team.upsertTeamBlueprint', {
        slug: finalSlug,
        name: finalName,
        ...(bpLeadSlug.trim() ? { leadTeammateSlug: bpLeadSlug.trim() } : {}),
        members,
        ...(Number.isFinite(parsedBudget) && parsedBudget > 0
          ? { defaultBudgetCapMicros: usdToMicros(parsedBudget) }
          : {}),
        ...(bpRules.trim() ? { collaborationRules: bpRules.trim() } : {}),
      });
      setBpModalOpen(false);
      onNotice(`已保存协作班底「${saved.name}」v${saved.version}`);
      await onRefresh();
    } catch (err) {
      onNotice(`保存班底失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    try {
      if (deleteTarget.kind === 'mate') {
        await invokeRpc('identity-team.deleteTeammate', { slugOrId: deleteTarget.slug });
        onNotice(`已删除伙伴「${deleteTarget.label}」`);
      } else {
        await invokeRpc('identity-team.deleteTeamBlueprint', { slugOrId: deleteTarget.slug });
        onNotice(`已删除协作班底「${deleteTarget.label}」`);
      }
      setDeleteTarget(null);
      await onRefresh();
    } catch (err) {
      onNotice(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleProjectBind = async (slug: string, bound: boolean) => {
    if (!projectId) return;
    setSubmitting(true);
    try {
      if (bound) {
        await invokeRpc('identity-team.unbindProjectTeammate', { projectId, teammateSlugOrId: slug });
        onNotice(`已将 @${slug} 移出当前项目`);
      } else {
        await invokeRpc('identity-team.bindProjectTeammate', { projectId, teammateSlugOrId: slug });
        onNotice(`已将 @${slug} 引入项目「${projectName || projectId}」`);
      }
      await onRefresh();
    } catch (err) {
      onNotice(`项目绑定操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const aiMates = useMemo(() => teammates.filter((t) => t.kind === 'ai'), [teammates]);

  return (
    <div className="rk-flow-view">
      <div className="rk-flow-list-page">
        <div className="rk-flow-list-inner">
          <div className="rk-flow-page-head">
            <div>
              <h1 className="rk-flow-page-title">伙伴</h1>
              <p className="rk-flow-page-sub">
                管理可复用的 AI 数字同事、真人审批成员与 Orca 协作班底，供对话、Orca 与流程节点直接调用
              </p>
            </div>
            <div className="rk-flow-subtabs" role="tablist">
              <button
                type="button"
                className={`rk-flow-subtab${subtab === 'roster' ? ' active' : ''}`}
                onClick={() => setSubtab('roster')}
              >
                <span>伙伴花名册</span>
                <span className="tabular-nums">{teammates.length}</span>
              </button>
              <button
                type="button"
                className={`rk-flow-subtab${subtab === 'blueprints' ? ' active' : ''}`}
                onClick={() => setSubtab('blueprints')}
              >
                <span>协作班底</span>
                <span className="tabular-nums">{blueprints.length}</span>
              </button>
            </div>
          </div>

          {notice && <div className="rk-notice">{notice}</div>}

          {subtab === 'roster' && (
            <>
              <div className="rk-flow-toolbar">
                <div className="rk-flow-toolbar-left">
                  <div className="rk-flow-search-box">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                    <input
                      placeholder="搜索伙伴名称、slug 或技能…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <div className="rk-flow-filter-pills">
                    {(
                      [
                        ['all', '全部'],
                        ['ai', 'AI 伙伴'],
                        ['human', '真人成员'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={`rk-flow-filter-pill${kindFilter === k ? ' active' : ''}`}
                        onClick={() => setKindFilter(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  className="rk-btn-solid"
                  style={{ height: 34, padding: '0 14px' }}
                  disabled={busy || submitting}
                  onClick={() => openMateDrawer(null)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>新建伙伴</span>
                </button>
              </div>

              {filteredTeammates.length === 0 ? (
                <div className="rk-flow-table-card">
                  <div className="rk-flow-empty">
                    <div>{teammates.length === 0 ? '暂无伙伴，点击右上角「新建伙伴」创建 AI 数字同事或真人审批成员。' : '没有匹配的伙伴。'}</div>
                  </div>
                </div>
              ) : (
                <div className="rk-mate-grid">
                  {filteredTeammates.map((m) => {
                    const isHuman = m.kind === 'human';
                    const isBound = boundTeammateSlugs.has(m.slug);
                    return (
                      <div key={m.id} className="rk-mate-card">
                        <div className="rk-mate-card-top">
                          <div className="rk-mate-identity">
                            <div className={`rk-mate-avatar${isHuman ? ' is-human' : ''}`}>
                              {avatarInitials(m.displayName)}
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div className="rk-mate-name-row">
                                <span className="rk-mate-name">{m.displayName}</span>
                                <span className={isHuman ? 'rk-pill-warn' : 'rk-pill-ok'}>
                                  {isHuman ? '真人成员' : ROLE_LABELS[m.roleCategory]}
                                </span>
                                {projectId && isBound && <span className="rk-pill">本项目</span>}
                              </div>
                              <div className="rk-mate-slug font-mono">@{m.slug}</div>
                            </div>
                          </div>
                          <span className="rk-mate-version font-mono tabular-nums">v{m.version}</span>
                        </div>

                        <div className="rk-mate-desc">
                          {m.personaPrompt || (isHuman ? '参与流程人工关卡审批、Diff 复核与发布放行。' : '可复用的 AI 专业伙伴，支持 1v1 对话与流程节点编排。')}
                        </div>

                        <div className="rk-mate-chips">
                          {isHuman ? (
                            <>
                              {m.humanProfile?.title && <span className="rk-mate-chip">{m.humanProfile.title}</span>}
                              <span className="rk-mate-chip">
                                通知：{NOTIFY_LABELS[m.humanProfile?.notifyChannel ?? 'inbox']}
                              </span>
                              {m.humanProfile?.email && <span className="rk-mate-chip font-mono">{m.humanProfile.email}</span>}
                            </>
                          ) : (
                            <>
                              <span className="rk-mate-chip font-mono">
                                {m.defaultHarness} · {m.modelPolicy.primaryRoute}
                              </span>
                              <span className="rk-mate-chip font-mono">{m.permissionMode}</span>
                              <span className="rk-mate-chip">{WORKTREE_LABELS[m.worktreeMode]}</span>
                              {m.boundSkills.length > 0 && (
                                <span className="rk-mate-chip tabular-nums">{m.boundSkills.length} Skills</span>
                              )}
                              {m.cuaEnabled && <span className="rk-mate-chip">CUA 视觉</span>}
                            </>
                          )}
                        </div>

                        <div className="rk-mate-card-foot">
                          <div className="rk-mate-actions">
                            {projectId && (
                              <button
                                type="button"
                                className="rk-flow-act-btn"
                                disabled={busy || submitting}
                                onClick={() => void handleToggleProjectBind(m.slug, isBound)}
                              >
                                {isBound ? '移出项目' : '+ 引入项目'}
                              </button>
                            )}
                            {onAddTeammateToCanvas && (
                              <button
                                type="button"
                                className="rk-flow-act-btn"
                                onClick={() => onAddTeammateToCanvas(m)}
                              >
                                加入流程
                              </button>
                            )}
                          </div>
                          <div className="rk-mate-actions">
                            {!isHuman && onStartChatWithTeammate && (
                              <button
                                type="button"
                                className="rk-flow-act-btn"
                                onClick={() => onStartChatWithTeammate(m)}
                              >
                                发起对话
                              </button>
                            )}
                            <button
                              type="button"
                              className="rk-flow-act-btn"
                              onClick={() => openMateDrawer(m)}
                            >
                              配置
                            </button>
                            <button
                              type="button"
                              className="rk-flow-act-btn rk-flow-act-icon danger"
                              title="删除伙伴"
                              aria-label={`删除伙伴 ${m.displayName}`}
                              onClick={() => setDeleteTarget({ kind: 'mate', slug: m.slug, label: m.displayName })}
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                <polyline points="3 6 5 6 21 6" />
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {subtab === 'blueprints' && (
            <>
              <div className="rk-flow-toolbar">
                <div className="rk-flow-toolbar-left">
                  <span className="rk-section-label">
                    将高频多 Agent 阵容固化为班底模板，一键拉起 Orca 并行协同或在流程「Orca 小队」节点直接引用。
                  </span>
                </div>
                <button
                  type="button"
                  className="rk-btn-solid"
                  style={{ height: 34, padding: '0 14px' }}
                  disabled={busy || submitting}
                  onClick={() => openBpModal(null)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>新建班底</span>
                </button>
              </div>

              {blueprints.length === 0 ? (
                <div className="rk-flow-table-card">
                  <div className="rk-flow-empty">
                    <div>暂无协作班底模板，点击右上角「新建班底」组合多个 AI 伙伴。</div>
                  </div>
                </div>
              ) : (
                <div className="rk-bp-list">
                  {blueprints.map((bp) => (
                    <div key={bp.id} className="rk-bp-card">
                      <div className="rk-bp-card-head">
                        <div>
                          <div className="rk-mate-name-row">
                            <span className="rk-mate-name">{bp.name}</span>
                            <span className="rk-pill font-mono">
                              {bp.slug} · v{bp.version}
                            </span>
                            {bp.defaultBudgetCapMicros !== undefined && (
                              <span className="rk-pill tabular-nums">
                                预算上限 ${microsToUsd(bp.defaultBudgetCapMicros).toFixed(0)}
                              </span>
                            )}
                          </div>
                          {bp.collaborationRules && (
                            <p className="rk-section-label" style={{ marginTop: 4 }}>
                              {bp.collaborationRules}
                            </p>
                          )}
                        </div>
                        <div className="rk-mate-actions">
                          {onLaunchBlueprintInOrca && (
                            <button
                              type="button"
                              className="rk-btn-solid"
                              disabled={busy || submitting}
                              onClick={() => onLaunchBlueprintInOrca(bp)}
                            >
                              在 Orca 中拉起
                            </button>
                          )}
                          <button type="button" className="rk-flow-act-btn" onClick={() => openBpModal(bp)}>
                            编辑
                          </button>
                          <button
                            type="button"
                            className="rk-flow-act-btn rk-flow-act-icon danger"
                            title="删除班底"
                            aria-label={`删除班底 ${bp.name}`}
                            onClick={() => setDeleteTarget({ kind: 'blueprint', slug: bp.slug, label: bp.name })}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                          </button>
                        </div>
                      </div>

                      <div className="rk-bp-roster-strip">
                        {bp.leadTeammateSlug && (
                          <span className="rk-bp-member-pill is-lead font-mono">
                            Lead · @{bp.leadTeammateSlug}
                          </span>
                        )}
                        {bp.members.map((mem, idx) => (
                          <span key={`${mem.teammateSlug}-${idx}`} className="rk-bp-member-pill font-mono tabular-nums">
                            @{mem.teammateSlug} ×{mem.count}
                            <span style={{ color: 'var(--text-secondary)', fontSize: 11.5 }}>
                              {mem.worktreeMode === 'shared_root' ? '共享目录' : '独立 Worktree'}
                            </span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Mate Create / Edit Slide-Over Drawer */}
      {mateDrawerOpen && (
        <div className="rk-drawer-backdrop" onClick={() => setMateDrawerOpen(false)}>
          <div className="rk-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="rk-drawer-head">
              <strong style={{ fontSize: 15, color: 'var(--text-primary)' }}>
                {editingMate ? `配置伙伴 · ${editingMate.displayName}` : '新建伙伴'}
              </strong>
              <button type="button" className="rk-icon-btn" aria-label="关闭抽屉" onClick={() => setMateDrawerOpen(false)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="rk-drawer-body">
              <div>
                <span className="rk-field-label">伙伴形态</span>
                <div className="rk-kind-switch">
                  <button
                    type="button"
                    className={`rk-kind-btn${tmKind === 'ai' ? ' active' : ''}`}
                    onClick={() => setTmKind('ai')}
                  >
                    <strong style={{ fontSize: 13 }}>AI 数字伙伴</strong>
                    <span className="rk-section-label">可执行代码、工具、SOP 节点与 Orca 任务</span>
                  </button>
                  <button
                    type="button"
                    className={`rk-kind-btn${tmKind === 'human' ? ' active' : ''}`}
                    onClick={() => setTmKind('human')}
                  >
                    <strong style={{ fontSize: 13 }}>真人审批成员</strong>
                    <span className="rk-section-label">参与人工关卡审阅与通知提醒</span>
                  </button>
                </div>
              </div>

              <div className="rk-form-2col">
                <div>
                  <label className="rk-field-label" htmlFor="rk-mf-name">显示名称</label>
                  <input
                    id="rk-mf-name"
                    className="rk-field"
                    placeholder={tmKind === 'human' ? '例如：张工 · 架构审批' : '例如：资深后端架构师'}
                    value={tmName}
                    onChange={(e) => setTmName(e.target.value)}
                  />
                </div>
                <div>
                  <label className="rk-field-label" htmlFor="rk-mf-slug">唯一标识 (Slug)</label>
                  <input
                    id="rk-mf-slug"
                    className="rk-field font-mono"
                    placeholder={tmKind === 'human' ? 'zhang-approver' : 'senior-backend'}
                    value={tmSlug}
                    disabled={Boolean(editingMate)}
                    onChange={(e) => setTmSlug(e.target.value)}
                  />
                </div>
              </div>

              <div className="rk-form-2col">
                <div>
                  <label className="rk-field-label" htmlFor="rk-mf-role">角色分类</label>
                  <select
                    id="rk-mf-role"
                    className="rk-field"
                    value={tmRole}
                    disabled={tmKind === 'human'}
                    onChange={(e) => setTmRole(e.target.value as TeammateRoleCategory)}
                  >
                    <option value="lead">架构 Lead</option>
                    <option value="developer">研发 Developer</option>
                    <option value="reviewer">审阅 Reviewer</option>
                    <option value="tester">测试 Tester</option>
                    <option value="cua">视觉验收 CUA</option>
                    <option value="analyst">分析 Analyst</option>
                    <option value="custom">自定义 Custom</option>
                  </select>
                </div>
                <div>
                  <label className="rk-field-label" htmlFor="rk-mf-vis">可见范围</label>
                  <select
                    id="rk-mf-vis"
                    className="rk-field"
                    value={tmVis}
                    onChange={(e) => setTmVis(e.target.value as WorkflowVisibility)}
                  >
                    <option value="workspace">当前工作区 (Workspace)</option>
                    <option value="personal">仅个人 (Personal)</option>
                    <option value="org">全组织共享 (Org)</option>
                  </select>
                </div>
              </div>

              {tmKind === 'ai' ? (
                <>
                  <div className="rk-form-2col">
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-harness">默认执行引擎</label>
                      <select
                        id="rk-mf-harness"
                        className="rk-field"
                        value={tmHarness}
                        onChange={(e) => setTmHarness(e.target.value as RuntimeKind)}
                      >
                        <option value="pi">Pi (受管主内核)</option>
                        <option value="claude-code">Claude Code</option>
                        <option value="codex">Codex CLI</option>
                        <option value="opencode">OpenCode</option>
                      </select>
                    </div>
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-model">模型路由组</label>
                      <select
                        id="rk-mf-model"
                        className="rk-field"
                        value={tmRoute}
                        onChange={(e) => setTmRoute(e.target.value)}
                      >
                        {availableGroups.map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="rk-form-2col">
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-perm">默认权限档位</label>
                      <select
                        id="rk-mf-perm"
                        className="rk-field"
                        value={tmPerm}
                        onChange={(e) => setTmPerm(e.target.value as PermissionMode)}
                      >
                        <option value="workspace-write">工作区读写 (workspace-write)</option>
                        <option value="read-only">只读审阅 (read-only)</option>
                        <option value="full-access">完全访问 (full-access)</option>
                      </select>
                    </div>
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-wt">工作区隔离模式</label>
                      <select
                        id="rk-mf-wt"
                        className="rk-field"
                        value={tmWorktreeMode}
                        onChange={(e) => setTmWorktreeMode(e.target.value as TeammateWorktreeMode)}
                      >
                        <option value="isolated_worktree">独立 Worktree</option>
                        <option value="shared_root">共享工作目录</option>
                        <option value="cua_sandbox">Docker / CUA 沙箱</option>
                      </select>
                    </div>
                  </div>

                  <div className="rk-form-2col">
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-fb">模型降级链</label>
                      <input
                        id="rk-mf-fb"
                        className="rk-field font-mono"
                        placeholder="fast"
                        value={tmFallbacks}
                        onChange={(e) => setTmFallbacks(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-wiki">Wiki 可写路径</label>
                      <input
                        id="rk-mf-wiki"
                        className="rk-field font-mono"
                        placeholder="wiki/**"
                        value={tmWikiPaths}
                        onChange={(e) => setTmWikiPaths(e.target.value)}
                      />
                    </div>
                  </div>

                  {installedSkills.length > 0 && (
                    <div>
                      <span className="rk-field-label">绑定 Skills（点击勾选 · 已选 {tmSelectedSkills.length}）</span>
                      <div className="rk-chip-picker">
                        {installedSkills.map((sk) => {
                          const on = tmSelectedSkills.includes(sk.slug);
                          return (
                            <button
                              key={sk.slug}
                              type="button"
                              className={`rk-chip-toggle${on ? ' selected' : ''}`}
                              onClick={() =>
                                setTmSelectedSkills((prev) =>
                                  on ? prev.filter((x) => x !== sk.slug) : [...prev, sk.slug],
                                )
                              }
                            >
                              {sk.slug}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="rk-field-label" htmlFor="rk-mf-extra-skills">补充自定义 Skill Slug（逗号分隔）</label>
                    <input
                      id="rk-mf-extra-skills"
                      className="rk-field font-mono"
                      placeholder="可选，如 architecture-review, sql-tuning"
                      value={tmExtraSkills}
                      onChange={(e) => setTmExtraSkills(e.target.value)}
                    />
                  </div>

                  {hostedApps.length > 0 && (
                    <div>
                      <span className="rk-field-label">绑定托管微应用 Plugins（已选 {tmSelectedPlugins.length}）</span>
                      <div className="rk-chip-picker">
                        {hostedApps.map((app) => {
                          const on = tmSelectedPlugins.includes(app.slug);
                          return (
                            <button
                              key={app.id}
                              type="button"
                              className={`rk-chip-toggle${on ? ' selected' : ''}`}
                              onClick={() =>
                                setTmSelectedPlugins((prev) =>
                                  on ? prev.filter((x) => x !== app.slug) : [...prev, app.slug],
                                )
                              }
                            >
                              {app.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="rk-field-label" htmlFor="rk-mf-prompt">角色人设与工程纪律 (Persona Prompt)</label>
                    <textarea
                      id="rk-mf-prompt"
                      className="rk-textarea"
                      placeholder="描述该伙伴的职责边界、输出格式与验收标准…"
                      value={tmPrompt}
                      onChange={(e) => setTmPrompt(e.target.value)}
                    />
                  </div>

                  <label className="rk-toggle-row">
                    <span>允许读取项目长期记忆与 Wiki</span>
                    <input type="checkbox" checked={tmReadMem} onChange={(e) => setTmReadMem(e.target.checked)} />
                  </label>
                  <label className="rk-toggle-row">
                    <span>启用浏览器 CDP / 视觉验收能力 (CUA)</span>
                    <input type="checkbox" checked={tmCua} onChange={(e) => setTmCua(e.target.checked)} />
                  </label>
                  <CrossProjectWikiPicker
                    currentProjectId={projectId}
                    value={tmExternalWikiRefs}
                    onChange={setTmExternalWikiRefs}
                    invokeRpc={invokeRpc}
                  />
                </>
              ) : (
                <>
                  <div className="rk-form-2col">
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-htitle">职位 / 职责头衔</label>
                      <input
                        id="rk-mf-htitle"
                        className="rk-field"
                        placeholder="例如：研发负责人 · 发布审批"
                        value={tmHumanTitle}
                        onChange={(e) => setTmHumanTitle(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="rk-field-label" htmlFor="rk-mf-hnotify">审批通知渠道</label>
                      <select
                        id="rk-mf-hnotify"
                        className="rk-field"
                        value={tmHumanChannel}
                        onChange={(e) => setTmHumanChannel(e.target.value as 'inbox' | 'im' | 'email')}
                      >
                        <option value="inbox">工作台待办收件箱 (Inbox)</option>
                        <option value="im">企业 IM（飞书 / 企微）</option>
                        <option value="email">邮件通知</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="rk-field-label" htmlFor="rk-mf-hemail">邮箱 / 成员账号</label>
                    <input
                      id="rk-mf-hemail"
                      className="rk-field font-mono"
                      placeholder="zhang@company.dev"
                      value={tmHumanEmail}
                      onChange={(e) => setTmHumanEmail(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="rk-field-label" htmlFor="rk-mf-hbio">协作说明 / 审阅清单</label>
                    <textarea
                      id="rk-mf-hbio"
                      className="rk-textarea"
                      placeholder="负责生产发布前 Diff 审阅、安全高危审批等人工关卡…"
                      value={tmPrompt}
                      onChange={(e) => setTmPrompt(e.target.value)}
                    />
                  </div>
                </>
              )}
            </div>

            <div className="rk-drawer-foot">
              <button type="button" className="rk-btn" onClick={() => setMateDrawerOpen(false)}>
                取消
              </button>
              <button type="button" className="rk-btn-solid" disabled={submitting} onClick={() => void handleSaveMate()}>
                保存伙伴
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TeamBlueprint Create / Edit Modal */}
      {bpModalOpen && (
        <div className="rk-modal-backdrop" onClick={() => setBpModalOpen(false)}>
          <div className="rk-flow-dialog" style={{ width: 490 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-flow-dialog-title">
              {editingBp ? `编辑协作班底 · ${editingBp.name}` : '新建协作班底'}
            </div>
            <div className="rk-form-2col">
              <div>
                <label className="rk-field-label" htmlFor="rk-bp-name">班底名称</label>
                <input
                  id="rk-bp-name"
                  className="rk-field"
                  placeholder="例如：全栈交付小队"
                  value={bpName}
                  onChange={(e) => setBpName(e.target.value)}
                />
              </div>
              <div>
                <label className="rk-field-label" htmlFor="rk-bp-slug">唯一标识 (Slug)</label>
                <input
                  id="rk-bp-slug"
                  className="rk-field font-mono"
                  placeholder="core-dev-squad"
                  disabled={Boolean(editingBp)}
                  value={bpSlug}
                  onChange={(e) => setBpSlug(e.target.value)}
                />
              </div>
            </div>
            <div className="rk-form-2col">
              <div>
                <label className="rk-field-label" htmlFor="rk-bp-lead">主导 Lead 伙伴</label>
                <select
                  id="rk-bp-lead"
                  className="rk-field"
                  value={bpLeadSlug}
                  onChange={(e) => setBpLeadSlug(e.target.value)}
                >
                  <option value="">不指定固定 Lead</option>
                  {aiMates.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.displayName} (@{m.slug})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="rk-field-label" htmlFor="rk-bp-budget">默认预算上限 (USD)</label>
                <input
                  id="rk-bp-budget"
                  className="rk-field tabular-nums"
                  type="number"
                  min={1}
                  step={1}
                  value={bpBudgetUsd}
                  onChange={(e) => setBpBudgetUsd(e.target.value)}
                />
              </div>
            </div>
            <div>
              <label className="rk-field-label" htmlFor="rk-bp-members">
                成员编组（格式：slug:人数:isolated_worktree|shared_root，逗号分隔）
              </label>
              <input
                id="rk-bp-members"
                className="rk-field font-mono"
                placeholder="fullstack-dev:2:isolated_worktree, security-reviewer:1:shared_root"
                value={bpMembersText}
                onChange={(e) => setBpMembersText(e.target.value)}
              />
            </div>
            <div>
              <label className="rk-field-label" htmlFor="rk-bp-rules">协作纪律摘要</label>
              <textarea
                id="rk-bp-rules"
                className="rk-textarea"
                style={{ minHeight: 72 }}
                placeholder="例如：Worker 各自在独立 Worktree 开发并自测，提交后由 Reviewer 只读复核…"
                value={bpRules}
                onChange={(e) => setBpRules(e.target.value)}
              />
            </div>
            <div className="rk-flow-dialog-foot">
              <button type="button" className="rk-btn" onClick={() => setBpModalOpen(false)}>
                取消
              </button>
              <button type="button" className="rk-btn-solid" disabled={submitting} onClick={() => void handleSaveBp()}>
                保存班底
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteTarget && (
        <div className="rk-modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="rk-flow-dialog" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-flow-dialog-title">
              确认删除{deleteTarget.kind === 'mate' ? '伙伴' : '协作班底'}
            </div>
            <p className="rk-section-label">
              确定要删除「{deleteTarget.label}」（<span className="font-mono">{deleteTarget.slug}</span>）吗？该操作不可恢复。
            </p>
            <div className="rk-flow-dialog-foot">
              <button type="button" className="rk-btn" onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="rk-btn-danger"
                disabled={submitting}
                onClick={() => void handleConfirmDelete()}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
