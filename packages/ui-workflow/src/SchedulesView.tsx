import { useMemo, useState } from 'react';
import type {
  ScheduleActionKind,
  ScheduleConcurrencyPolicy,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTriggerKind,
  ScheduleTriggerSource,
  WorkflowRecord,
} from '@rakko/contracts';

export interface SchedulesViewProps {
  schedules: ScheduleRecord[];
  scheduleRuns: ScheduleRunRecord[];
  workflows: WorkflowRecord[];
  workingDir: string;
  projectId?: string;
  busy: boolean;
  notice?: string;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string) => void;
}

const ACTION_LABELS: Record<ScheduleActionKind, string> = {
  run_workflow: '运行流程',
  start_orca_team: '拉起 Orca 小队',
  create_session: '新建任务会话',
  send_to_session: '向会话发指令',
};

const SOURCE_LABELS: Record<ScheduleTriggerSource, string> = {
  timer: '定时触发',
  webhook: 'Webhook',
  event: '领域事件',
  manual: '手动触发',
};

const RUN_STATUS_LABELS: Record<ScheduleRunRecord['status'], string> = {
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  skipped: '已跳过',
};

function formatDateTime(ms?: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toLocalDateTimeInput(ms?: number): string {
  const d = new Date(ms && ms > 0 ? ms : Date.now() + 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTriggerSummary(s: ScheduleRecord): string {
  if (s.triggerKind === 'cron') return `Cron · ${s.cronExpr || '0 9 * * 1-5'} (${s.timezone || 'UTC'})`;
  if (s.triggerKind === 'interval') return `每 ${s.intervalSec ?? 300}s 轮询`;
  if (s.triggerKind === 'one_shot') return `一次性 · ${formatDateTime(s.runAtMs)}`;
  if (s.triggerKind === 'webhook') return `Webhook · /hooks/schedule/${s.id.slice(-8)}`;
  return `事件 · ${s.eventTopic || 'domain.event'}`;
}

function extractTargetFromConfig(cfg: Record<string, unknown>): string {
  const candidate =
    cfg.workflowSlug ?? cfg.blueprintSlug ?? cfg.sessionId ?? cfg.target ?? '';
  return typeof candidate === 'string' ? candidate : '';
}

function extractPromptFromConfig(cfg: Record<string, unknown>): string {
  const candidate = cfg.prompt ?? cfg.instruction ?? cfg.inputsText ?? '';
  return typeof candidate === 'string' ? candidate : '';
}

export function SchedulesView(props: SchedulesViewProps) {
  const {
    schedules,
    scheduleRuns,
    workflows,
    workingDir,
    projectId,
    busy,
    notice,
    invokeRpc,
    onRefresh,
    onNotice,
  } = props;

  const [subtab, setSubtab] = useState<'list' | 'history'>('list');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'paused'>('all');
  const [submitting, setSubmitting] = useState(false);

  // Slide-over drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<ScheduleRecord | null>(null);
  const [schName, setSchName] = useState('');
  const [schTrigger, setSchTrigger] = useState<ScheduleTriggerKind>('cron');
  const [schCron, setSchCron] = useState('0 9 * * 1-5');
  const [schTz, setSchTz] = useState('Asia/Shanghai');
  const [schIntervalSec, setSchIntervalSec] = useState('1800');
  const [schOneShotLocal, setSchOneShotLocal] = useState(() => toLocalDateTimeInput());
  const [schWebhookSecret, setSchWebhookSecret] = useState('');
  const [schEventTopic, setSchEventTopic] = useState('git.push.main');
  const [schPolicy, setSchPolicy] = useState<ScheduleConcurrencyPolicy>('skip');
  const [schAction, setSchAction] = useState<ScheduleActionKind>('run_workflow');
  const [schTarget, setSchTarget] = useState('');
  const [schPayload, setSchPayload] = useState('');
  const [schExactTiming, setSchExactTiming] = useState(false);
  const [schEnabled, setSchEnabled] = useState(true);

  const [deleteTarget, setDeleteTarget] = useState<ScheduleRecord | null>(null);

  const scheduleNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of schedules) map.set(s.id, s.name);
    return map;
  }, [schedules]);

  const latestRunByScheduleId = useMemo(() => {
    const map = new Map<string, ScheduleRunRecord>();
    for (const r of scheduleRuns) {
      const prev = map.get(r.scheduleId);
      if (!prev || r.startedAtMs > prev.startedAtMs) map.set(r.scheduleId, r);
    }
    return map;
  }, [scheduleRuns]);

  const filteredSchedules = useMemo(() => {
    const q = search.trim().toLowerCase();
    return schedules.filter((s) => {
      if (statusFilter === 'enabled' && !s.enabled) return false;
      if (statusFilter === 'paused' && s.enabled) return false;
      if (!q) return true;
      const target = extractTargetFromConfig(s.actionConfig).toLowerCase();
      return (
        s.name.toLowerCase().includes(q) ||
        target.includes(q) ||
        (s.cronExpr ?? '').toLowerCase().includes(q) ||
        (s.eventTopic ?? '').toLowerCase().includes(q)
      );
    });
  }, [schedules, search, statusFilter]);

  const openDrawer = (sch: ScheduleRecord | null) => {
    setEditingSchedule(sch);
    if (sch) {
      setSchName(sch.name);
      setSchTrigger(sch.triggerKind);
      setSchCron(sch.cronExpr ?? '0 9 * * 1-5');
      setSchTz(sch.timezone || 'Asia/Shanghai');
      setSchIntervalSec(String(sch.intervalSec ?? 1800));
      setSchOneShotLocal(toLocalDateTimeInput(sch.runAtMs));
      setSchWebhookSecret('');
      setSchEventTopic(sch.eventTopic ?? 'git.push.main');
      setSchPolicy(sch.concurrencyPolicy);
      setSchAction(sch.actionKind);
      setSchTarget(extractTargetFromConfig(sch.actionConfig));
      setSchPayload(extractPromptFromConfig(sch.actionConfig));
      setSchExactTiming(sch.exactTiming);
      setSchEnabled(sch.enabled);
    } else {
      setSchName('');
      setSchTrigger('cron');
      setSchCron('0 9 * * 1-5');
      setSchTz('Asia/Shanghai');
      setSchIntervalSec('1800');
      setSchOneShotLocal(toLocalDateTimeInput());
      setSchWebhookSecret('');
      setSchEventTopic('git.push.main');
      setSchPolicy('skip');
      setSchAction('run_workflow');
      setSchTarget(workflows[0]?.slug ?? '');
      setSchPayload('');
      setSchExactTiming(false);
      setSchEnabled(true);
    }
    setDrawerOpen(true);
  };

  const handleSave = async () => {
    const finalName = schName.trim();
    if (!finalName) {
      onNotice('请填写定时任务名称');
      return;
    }
    let parsedRunAtMs: number | undefined;
    if (schTrigger === 'one_shot') {
      parsedRunAtMs = Date.parse(schOneShotLocal);
      if (!Number.isFinite(parsedRunAtMs) || parsedRunAtMs <= 0) {
        onNotice('请填写有效的一次性执行时间');
        return;
      }
    }
    const targetVal = schTarget.trim();
    const actionConfig: Record<string, unknown> = {
      workingDir: workingDir || '.',
      ...(projectId ? { projectId } : {}),
      ...(schAction === 'run_workflow' && targetVal ? { workflowSlug: targetVal } : {}),
      ...(schAction === 'start_orca_team' && targetVal ? { blueprintSlug: targetVal } : {}),
      ...(schAction === 'send_to_session' && targetVal ? { sessionId: targetVal } : {}),
      ...(schAction === 'create_session' && targetVal ? { target: targetVal } : {}),
      ...(schPayload.trim() ? { prompt: schPayload.trim() } : {}),
    };

    setSubmitting(true);
    try {
      const saved = await invokeRpc<ScheduleRecord>('knowledge-memory.scheduleUpsert', {
        ...(editingSchedule ? { scheduleId: editingSchedule.id } : {}),
        name: finalName,
        enabled: schEnabled,
        triggerKind: schTrigger,
        ...(schTrigger === 'cron' ? { cronExpr: schCron.trim() || '0 9 * * 1-5', timezone: schTz } : {}),
        ...(schTrigger === 'interval' ? { intervalSec: Math.max(60, Number(schIntervalSec) || 60) } : {}),
        ...(schTrigger === 'one_shot' && parsedRunAtMs ? { runAtMs: parsedRunAtMs } : {}),
        ...(schTrigger === 'webhook' && schWebhookSecret.trim() ? { webhookSecret: schWebhookSecret.trim() } : {}),
        ...(schTrigger === 'domain_event' ? { eventTopic: schEventTopic.trim() || 'git.push.main' } : {}),
        exactTiming: schExactTiming,
        concurrencyPolicy: schPolicy,
        actionKind: schAction,
        actionConfig,
      });
      setDrawerOpen(false);
      onNotice(`已保存定时任务「${saved.name}」`);
      await onRefresh();
    } catch (err) {
      onNotice(`保存定时任务失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (s: ScheduleRecord) => {
    setSubmitting(true);
    try {
      await invokeRpc('knowledge-memory.scheduleToggle', { scheduleId: s.id, enabled: !s.enabled });
      onNotice(`${!s.enabled ? '已启用' : '已暂停'}定时任务「${s.name}」`);
      await onRefresh();
    } catch (err) {
      onNotice(`切换状态失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleTriggerNow = async (s: ScheduleRecord) => {
    setSubmitting(true);
    try {
      const res = await invokeRpc<{ fired: boolean; skippedReason?: string }>('knowledge-memory.scheduleTriggerManual', {
        scheduleId: s.id,
      });
      onNotice(res.fired ? `已手动触发「${s.name}」` : `触发被跳过：${res.skippedReason ?? 'duplicate'}`);
      await onRefresh();
    } catch (err) {
      onNotice(`手动触发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    try {
      await invokeRpc('knowledge-memory.scheduleDelete', { scheduleId: deleteTarget.id });
      onNotice(`已删除定时任务「${deleteTarget.name}」`);
      setDeleteTarget(null);
      await onRefresh();
    } catch (err) {
      onNotice(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rk-flow-view">
      <div className="rk-flow-list-page">
        <div className="rk-flow-list-inner">
          <div className="rk-flow-page-head">
            <div>
              <h1 className="rk-flow-page-title">定时任务</h1>
              <p className="rk-flow-page-sub">
                配置 Cron 表达式、周期轮询、一次性定时或 Webhook 触发器，自动驱动流程、Orca 小队或会话巡检
              </p>
            </div>
            <div className="rk-flow-subtabs" role="tablist">
              <button
                type="button"
                className={`rk-flow-subtab${subtab === 'list' ? ' active' : ''}`}
                onClick={() => setSubtab('list')}
              >
                <span>任务列表</span>
                <span className="tabular-nums">{schedules.length}</span>
              </button>
              <button
                type="button"
                className={`rk-flow-subtab${subtab === 'history' ? ' active' : ''}`}
                onClick={() => setSubtab('history')}
              >
                <span>触发历史</span>
                <span className="tabular-nums">{scheduleRuns.length}</span>
              </button>
            </div>
          </div>

          {notice && <div className="rk-notice">{notice}</div>}

          {subtab === 'list' && (
            <>
              <div className="rk-flow-toolbar">
                <div className="rk-flow-toolbar-left">
                  <div className="rk-flow-search-box">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                    <input
                      placeholder="搜索定时任务名称或目标流程…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <div className="rk-flow-filter-pills">
                    {(
                      [
                        ['all', '全部'],
                        ['enabled', '已启用'],
                        ['paused', '已暂停'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={`rk-flow-filter-pill${statusFilter === k ? ' active' : ''}`}
                        onClick={() => setStatusFilter(k)}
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
                  onClick={() => openDrawer(null)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>新建定时任务</span>
                </button>
              </div>

              <div className="rk-flow-table-card">
                <div className="rk-sch-table-head">
                  <span>启停</span>
                  <span>任务名称 / 执行动作</span>
                  <span className="rk-col-hide-sm">触发规则</span>
                  <span className="rk-col-hide-sm">下次执行</span>
                  <span className="rk-col-hide-sm">上次状态</span>
                  <span style={{ textAlign: 'right' }}>操作</span>
                </div>

                {filteredSchedules.length === 0 ? (
                  <div className="rk-flow-empty">
                    <div>
                      {schedules.length === 0
                        ? '暂无定时任务，点击右上角「新建定时任务」配置 Cron / 轮询 / Webhook 触发器。'
                        : '没有匹配的定时任务。'}
                    </div>
                  </div>
                ) : (
                  filteredSchedules.map((s) => {
                    const lastRun = latestRunByScheduleId.get(s.id);
                    const target = extractTargetFromConfig(s.actionConfig);
                    return (
                      <div key={s.id} className={`rk-sch-row${s.enabled ? '' : ' is-paused'}`}>
                        <div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={s.enabled}
                            aria-label={`${s.enabled ? '暂停' : '启用'} ${s.name}`}
                            className={`rk-switch${s.enabled ? ' on' : ''}`}
                            disabled={busy || submitting}
                            onClick={() => void handleToggle(s)}
                          />
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div className="rk-flow-row-name">
                            <span className="rk-truncate">{s.name}</span>
                            {s.exactTiming && <span className="rk-pill">准点</span>}
                          </div>
                          <div className="rk-flow-row-meta">
                            <span>{ACTION_LABELS[s.actionKind]}</span>
                            {target && <span className="font-mono rk-truncate">→ {target}</span>}
                          </div>
                        </div>
                        <div className="rk-col-hide-sm" style={{ minWidth: 0 }}>
                          <div className="font-mono rk-truncate" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                            {formatTriggerSummary(s)}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                            并发：{s.concurrencyPolicy}
                            {s.triggerKind === 'webhook' && s.webhookSecretSet ? ' · HMAC 已配' : ''}
                          </div>
                        </div>
                        <div className="rk-col-hide-sm tabular-nums" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {s.enabled ? formatDateTime(s.nextRunAtMs) : '已暂停'}
                        </div>
                        <div className="rk-col-hide-sm">
                          {lastRun ? (
                            <span
                              className={
                                lastRun.status === 'failed'
                                  ? 'rk-badge-danger'
                                  : lastRun.status === 'running' || lastRun.status === 'skipped'
                                    ? 'rk-pill-warn'
                                    : 'rk-pill-ok'
                              }
                            >
                              {RUN_STATUS_LABELS[lastRun.status]}
                            </span>
                          ) : (
                            <span className="rk-pill">尚未执行</span>
                          )}
                        </div>
                        <div className="rk-flow-row-actions">
                          <button
                            type="button"
                            className="rk-flow-act-btn"
                            disabled={busy || submitting}
                            onClick={() => void handleTriggerNow(s)}
                          >
                            立即触发
                          </button>
                          <button type="button" className="rk-flow-act-btn" onClick={() => openDrawer(s)}>
                            编辑
                          </button>
                          <button
                            type="button"
                            className="rk-flow-act-btn rk-flow-act-icon danger"
                            title="删除定时任务"
                            aria-label={`删除定时任务 ${s.name}`}
                            onClick={() => setDeleteTarget(s)}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}

          {subtab === 'history' && (
            <div className="rk-flow-table-card">
              <div className="rk-sch-hist-head">
                <span>定时任务 / Fire Key</span>
                <span>触发来源</span>
                <span>执行状态</span>
                <span className="rk-col-hide-sm">结果摘要</span>
                <span style={{ textAlign: 'right' }}>触发时间</span>
              </div>
              {scheduleRuns.length === 0 ? (
                <div className="rk-flow-empty">
                  <div>暂无触发记录，可在「任务列表」中点击「立即触发」验证执行效果。</div>
                </div>
              ) : (
                scheduleRuns.map((sr) => (
                  <div key={sr.id} className="rk-sch-hist-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="rk-truncate" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                        {scheduleNameById.get(sr.scheduleId) ?? sr.scheduleId}
                      </div>
                      <div className="font-mono rk-truncate" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {sr.fireKey}
                      </div>
                    </div>
                    <div>
                      <span className="rk-pill">{SOURCE_LABELS[sr.triggerSource]}</span>
                    </div>
                    <div>
                      <span
                        className={
                          sr.status === 'failed'
                            ? 'rk-badge-danger'
                            : sr.status === 'running' || sr.status === 'skipped'
                              ? 'rk-pill-warn'
                              : 'rk-pill-ok'
                        }
                      >
                        {RUN_STATUS_LABELS[sr.status]}
                      </span>
                    </div>
                    <div className="rk-col-hide-sm rk-truncate" style={{ color: sr.error ? 'var(--status-danger)' : 'var(--text-secondary)' }}>
                      {sr.error || sr.resultSummary || '执行已提交'}
                    </div>
                    <div className="tabular-nums" style={{ textAlign: 'right', color: 'var(--text-secondary)', fontSize: 12 }}>
                      {formatDateTime(sr.startedAtMs)}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      {/* Schedule Create / Edit Slide-Over Drawer */}
      {drawerOpen && (
        <div className="rk-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <div className="rk-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="rk-drawer-head">
              <strong style={{ fontSize: 15, color: 'var(--text-primary)' }}>
                {editingSchedule ? `编辑定时任务 · ${editingSchedule.name}` : '新建定时任务'}
              </strong>
              <button type="button" className="rk-icon-btn" aria-label="关闭抽屉" onClick={() => setDrawerOpen(false)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="rk-drawer-body">
              <div>
                <label className="rk-field-label" htmlFor="rk-sf-name">任务名称</label>
                <input
                  id="rk-sf-name"
                  className="rk-field"
                  placeholder="例如：工作日晨间依赖与安全巡检"
                  value={schName}
                  onChange={(e) => setSchName(e.target.value)}
                />
              </div>

              <div className="rk-form-2col">
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-trigger">触发方式</label>
                  <select
                    id="rk-sf-trigger"
                    className="rk-field"
                    value={schTrigger}
                    onChange={(e) => setSchTrigger(e.target.value as ScheduleTriggerKind)}
                  >
                    <option value="cron">Cron 定时表达式</option>
                    <option value="interval">固定间隔轮询 (Interval)</option>
                    <option value="one_shot">一次性定时 (One-Shot)</option>
                    <option value="webhook">Webhook 外部触发</option>
                    <option value="domain_event">平台领域事件触发</option>
                  </select>
                </div>
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-policy">并发冲突策略</label>
                  <select
                    id="rk-sf-policy"
                    className="rk-field"
                    value={schPolicy}
                    onChange={(e) => setSchPolicy(e.target.value as ScheduleConcurrencyPolicy)}
                  >
                    <option value="skip">跳过本次 (skip)</option>
                    <option value="queue">排队等待 (queue)</option>
                    <option value="replace">中止旧实例并替换 (replace)</option>
                  </select>
                </div>
              </div>

              {schTrigger === 'cron' && (
                <div className="rk-form-2col">
                  <div>
                    <label className="rk-field-label" htmlFor="rk-sf-cron">Cron 表达式 (5 段)</label>
                    <input
                      id="rk-sf-cron"
                      className="rk-field font-mono"
                      placeholder="0 9 * * 1-5"
                      value={schCron}
                      onChange={(e) => setSchCron(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="rk-field-label" htmlFor="rk-sf-tz">时区</label>
                    <select id="rk-sf-tz" className="rk-field font-mono" value={schTz} onChange={(e) => setSchTz(e.target.value)}>
                      <option value="Asia/Shanghai">Asia/Shanghai</option>
                      <option value="UTC">UTC</option>
                    </select>
                  </div>
                </div>
              )}

              {schTrigger === 'interval' && (
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-interval">轮询间隔（秒，最小 60s）</label>
                  <input
                    id="rk-sf-interval"
                    className="rk-field tabular-nums"
                    type="number"
                    min={60}
                    value={schIntervalSec}
                    onChange={(e) => setSchIntervalSec(e.target.value)}
                  />
                </div>
              )}

              {schTrigger === 'one_shot' && (
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-oneshot">指定执行时间</label>
                  <input
                    id="rk-sf-oneshot"
                    className="rk-field font-mono"
                    type="datetime-local"
                    value={schOneShotLocal}
                    onChange={(e) => setSchOneShotLocal(e.target.value)}
                  />
                </div>
              )}

              {schTrigger === 'webhook' && (
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-secret">
                    Webhook HMAC-SHA256 签名密钥{editingSchedule?.webhookSecretSet ? '（留空保持不变）' : ''}
                  </label>
                  <input
                    id="rk-sf-secret"
                    className="rk-field font-mono"
                    type="password"
                    placeholder="whsec_••••••••••••••••"
                    value={schWebhookSecret}
                    onChange={(e) => setSchWebhookSecret(e.target.value)}
                  />
                  {editingSchedule && (
                    <div className="rk-section-label font-mono" style={{ marginTop: 4 }}>
                      Endpoint: POST /hooks/schedule/{editingSchedule.id} (X-Rakko-Signature: sha256=…)
                    </div>
                  )}
                </div>
              )}

              {schTrigger === 'domain_event' && (
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-topic">监听事件 Topic</label>
                  <input
                    id="rk-sf-topic"
                    className="rk-field font-mono"
                    placeholder="git.push.main"
                    value={schEventTopic}
                    onChange={(e) => setSchEventTopic(e.target.value)}
                  />
                </div>
              )}

              <div className="rk-form-2col">
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-action">执行动作</label>
                  <select
                    id="rk-sf-action"
                    className="rk-field"
                    value={schAction}
                    onChange={(e) => setSchAction(e.target.value as ScheduleActionKind)}
                  >
                    <option value="run_workflow">运行流程 (run_workflow)</option>
                    <option value="start_orca_team">拉起 Orca 小队 (start_orca_team)</option>
                    <option value="create_session">新建任务会话 (create_session)</option>
                    <option value="send_to_session">向指定会话发指令 (send_to_session)</option>
                  </select>
                </div>
                <div>
                  <label className="rk-field-label" htmlFor="rk-sf-target">
                    {schAction === 'run_workflow'
                      ? '目标流程 Slug'
                      : schAction === 'start_orca_team'
                        ? '目标班底 Slug'
                        : '目标会话 ID / 标题'}
                  </label>
                  <input
                    id="rk-sf-target"
                    className="rk-field font-mono"
                    list={schAction === 'run_workflow' ? 'rk-wf-slug-suggestions' : undefined}
                    placeholder={schAction === 'run_workflow' ? 'feature-delivery-sop' : '输入目标标识'}
                    value={schTarget}
                    onChange={(e) => setSchTarget(e.target.value)}
                  />
                  {schAction === 'run_workflow' && workflows.length > 0 && (
                    <datalist id="rk-wf-slug-suggestions">
                      {workflows.map((wf) => (
                        <option key={wf.id} value={wf.slug}>
                          {wf.name}
                        </option>
                      ))}
                    </datalist>
                  )}
                </div>
              </div>

              <div>
                <label className="rk-field-label" htmlFor="rk-sf-payload">附加指令或入参</label>
                <textarea
                  id="rk-sf-payload"
                  className="rk-textarea"
                  style={{ minHeight: 76 }}
                  placeholder="例如：巡检最近 24 小时合并的 PR 与单测状态，有异常发待办提醒"
                  value={schPayload}
                  onChange={(e) => setSchPayload(e.target.value)}
                />
              </div>

              <label className="rk-toggle-row">
                <span>精确准点触发（禁用防峰值随机抖动 ExactTiming）</span>
                <input
                  type="checkbox"
                  checked={schExactTiming}
                  onChange={(e) => setSchExactTiming(e.target.checked)}
                />
              </label>
              <label className="rk-toggle-row">
                <span>保存后立即启用调度</span>
                <input type="checkbox" checked={schEnabled} onChange={(e) => setSchEnabled(e.target.checked)} />
              </label>
            </div>

            <div className="rk-drawer-foot">
              <button type="button" className="rk-btn" onClick={() => setDrawerOpen(false)}>
                取消
              </button>
              <button type="button" className="rk-btn-solid" disabled={submitting} onClick={() => void handleSave()}>
                保存定时任务
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteTarget && (
        <div className="rk-modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="rk-flow-dialog" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-flow-dialog-title">确认删除定时任务</div>
            <p className="rk-section-label">
              确定要删除定时任务「{deleteTarget.name}」吗？删除后将不再按计划自动触发。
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
