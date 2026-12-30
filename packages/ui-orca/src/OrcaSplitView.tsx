import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  OrcaDiffDisposition,
  OrcaSavedTeamRecord,
  OrcaTeamRecord,
  OrcaWorkerQueueSnapshot,
  OrcaWorkerRecord,
  OrcaWorkerStatus,
  OrcaWorktreeMode,
  PermissionMode,
  RuntimeKind,
} from '@rakko/contracts';
import type { StreamEventMessage } from '@rakko/ui-host-sdk';

export interface OrcaFeedItem {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  seq?: number;
}

export function formatWorkerStatusLabel(status: OrcaWorkerStatus): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'idle':
      return '待命';
    case 'created':
      return '就绪';
    case 'error':
      return '异常';
    case 'hibernated':
      return '休眠';
    case 'archived':
      return '已归档';
  }
}

export function getWorkerStatusPillClass(status: OrcaWorkerStatus): string {
  switch (status) {
    case 'running':
      return 'rk-pill-ok';
    case 'error':
      return 'rk-pill-warn';
    default:
      return 'rk-pill';
  }
}

const STATUS_SORT_RANK: Record<OrcaWorkerStatus, number> = {
  error: 0,
  running: 1,
  idle: 2,
  created: 3,
  hibernated: 4,
  archived: 5,
};

export function sortWorkersForRail(workers: OrcaWorkerRecord[], focusedWorkerId?: string): OrcaWorkerRecord[] {
  return [...workers].sort((a, b) => {
    if (a.status === 'archived' && b.status !== 'archived') return 1;
    if (a.status !== 'archived' && b.status === 'archived') return -1;
    if (focusedWorkerId && a.id === focusedWorkerId && b.id !== focusedWorkerId) return -1;
    if (focusedWorkerId && b.id === focusedWorkerId && a.id !== focusedWorkerId) return 1;
    const rankDiff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return a.createdAtMs - b.createdAtMs;
  });
}

export function summarizeWorkerFeed(events: StreamEventMessage[]): OrcaFeedItem[] {
  const items: OrcaFeedItem[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    const key = ev.seq !== undefined ? `seq-${ev.seq}` : `idx-${i}`;
    if (ev.topic === 'session.event.appended') {
      if (data.role === 'user' && typeof data.prompt === 'string') {
        items.push({ id: key, role: 'user', text: data.prompt, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) });
      } else if (data.role === 'assistant' && typeof data.text === 'string' && data.text.trim()) {
        items.push({ id: key, role: 'assistant', text: data.text, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) });
      } else if (data.role === 'system') {
        const msg =
          typeof data.error === 'string'
            ? data.error
            : typeof data.message === 'string'
              ? data.message
              : typeof data.text === 'string'
                ? data.text
                : '';
        if (msg) {
          items.push({ id: key, role: 'system', text: msg, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) });
        }
      }
    } else if (ev.topic === 'tool.call.started') {
      const name = typeof data.toolName === 'string' ? data.toolName : 'tool';
      items.push({ id: key, role: 'tool', text: `调用工具 ${name}`, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) });
    }
  }
  return items;
}

export interface OrcaSplitViewProps {
  connected: boolean;
  leadSessionId: string;
  workingDir: string;
  projectId?: string;
  team: OrcaTeamRecord | null;
  workers: OrcaWorkerRecord[];
  savedTeams: OrcaSavedTeamRecord[];
  modelGroups?: string[];
  invokeOrcaRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  subscribeSession: (sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onTeamChanged?: () => void;
  onOpenWorkerDiff?: (workingDir: string) => void;
  onOpenWorkerSession?: (sessionId: string) => void;
}

const HARNESS_OPTIONS: ReadonlyArray<{ value: RuntimeKind; label: string }> = [
  { value: 'pi', label: 'Pi (默认主内核)' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'acp', label: 'ACP' },
];

export function OrcaSplitView(props: OrcaSplitViewProps) {
  const {
    connected,
    leadSessionId,
    workingDir,
    projectId,
    team,
    workers,
    savedTeams,
    modelGroups,
    invokeOrcaRpc,
    subscribeSession,
    onTeamChanged,
    onOpenWorkerDiff,
    onOpenWorkerSession,
  } = props;

  const availableGroups = modelGroups && modelGroups.length > 0 ? modelGroups : ['standard', 'fast', 'expert'];

  // Start team form state
  const [teamTitle, setTeamTitle] = useState('Orca 协同小队');
  const [defaultPerm, setDefaultPerm] = useState<PermissionMode>('workspace-write');
  const [selectedSavedTeamId, setSelectedSavedTeamId] = useState('');
  const [useDefaultPiPair, setUseDefaultPiPair] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  // Add worker form state
  const [addingWorker, setAddingWorker] = useState(false);
  const [newRole, setNewRole] = useState('developer');
  const [newLabel, setNewLabel] = useState('');
  const [newHarness, setNewHarness] = useState<RuntimeKind>('pi');
  const [newModelGroup, setNewModelGroup] = useState(availableGroups[0] ?? 'standard');
  const [newWorktreeMode, setNewWorktreeMode] = useState<OrcaWorktreeMode>('isolated_worktree');
  const [newInitialTask, setNewInitialTask] = useState('');

  // Worker rail & detail state
  const [showArchived, setShowArchived] = useState(false);
  const [localFocusId, setLocalFocusId] = useState<string>('');
  const [workerEvents, setWorkerEvents] = useState<StreamEventMessage[]>([]);
  const [workerStreamText, setWorkerStreamText] = useState('');
  const [workerActiveTools, setWorkerActiveTools] = useState<string[]>([]);
  const [queueSnap, setQueueSnap] = useState<OrcaWorkerQueueSnapshot | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');

  // Human intervention input
  const [humanText, setHumanText] = useState('');

  // Runtime switch & archive / end-team diff disposition prompts
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [editHarness, setEditHarness] = useState<RuntimeKind>('pi');
  const [editModelGroup, setEditModelGroup] = useState('standard');
  const [archiveNeedDisposition, setArchiveNeedDisposition] = useState(false);
  const [endTeamBlocked, setEndTeamBlocked] = useState<Array<{ workerId: string; label: string; reason: string }>>([]);

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const visibleWorkers = useMemo(() => {
    const sorted = sortWorkersForRail(workers, team?.focusedWorkerId);
    return showArchived ? sorted : sorted.filter((w) => w.status !== 'archived');
  }, [workers, team?.focusedWorkerId, showArchived]);

  const focusedWorker = useMemo(() => {
    const preferredId = localFocusId || team?.focusedWorkerId;
    if (preferredId) {
      const match = workers.find((w) => w.id === preferredId);
      if (match) return match;
    }
    return visibleWorkers[0] ?? workers[0] ?? null;
  }, [localFocusId, team?.focusedWorkerId, workers, visibleWorkers]);

  useEffect(() => {
    if (team?.focusedWorkerId) {
      setLocalFocusId(team.focusedWorkerId);
    }
  }, [team?.focusedWorkerId]);

  useEffect(() => {
    setArchiveNeedDisposition(false);
    setRuntimeOpen(false);
    if (focusedWorker) {
      setEditHarness(focusedWorker.harness);
      setEditModelGroup(focusedWorker.modelGroup);
    }
  }, [focusedWorker?.id, focusedWorker?.harness, focusedWorker?.modelGroup]);

  // Subscribe to focused worker's canonical session stream
  useEffect(() => {
    if (!connected || !focusedWorker) {
      setWorkerEvents([]);
      setWorkerStreamText('');
      setWorkerActiveTools([]);
      return;
    }
    setWorkerEvents([]);
    setWorkerStreamText('');
    setWorkerActiveTools([]);

    const unsub = subscribeSession(focusedWorker.sessionId, 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as { kind?: string; text?: string; toolName?: string };
        if (chunk.kind === 'text_delta' && chunk.text) {
          setWorkerStreamText((prev) => prev + chunk.text);
        } else if (chunk.kind === 'tool_start' && chunk.toolName) {
          setWorkerActiveTools((prev) => (prev.includes(chunk.toolName!) ? prev : [...prev, chunk.toolName!]));
        } else if (chunk.kind === 'tool_end' && chunk.toolName) {
          setWorkerActiveTools((prev) => prev.filter((t) => t !== chunk.toolName));
        }
        return;
      }
      if (ev.topic === 'session.event.appended') {
        setWorkerStreamText('');
        setWorkerActiveTools([]);
      }
      setWorkerEvents((prev) => [...prev, ev]);
    });
    return unsub;
  }, [connected, focusedWorker?.sessionId, subscribeSession]);

  const refreshQueue = useCallback(async () => {
    if (!connected || !team || !focusedWorker) {
      setQueueSnap(null);
      return;
    }
    try {
      const snap = await invokeOrcaRpc<OrcaWorkerQueueSnapshot>('queueGet', {
        teamId: team.id,
        workerRef: focusedWorker.id,
      });
      setQueueSnap(snap);
    } catch {
      setQueueSnap(null);
    }
  }, [connected, team?.id, focusedWorker?.id, invokeOrcaRpc]);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue, focusedWorker?.pendingQueueCount, focusedWorker?.queuePaused, focusedWorker?.status]);

  const feedItems = useMemo(() => summarizeWorkerFeed(workerEvents), [workerEvents]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [feedItems.length, workerStreamText]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNotice('');
    try {
      await fn();
      onTeamChanged?.();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartTeam = () =>
    void runAction(async () => {
      const started = await invokeOrcaRpc<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[] }>('startTeam', {
        leadSessionId,
        title: teamTitle.trim() || 'Orca 协同小队',
        workingDir: workingDir || '.',
        ...(projectId ? { projectId } : {}),
        ...(selectedSavedTeamId ? { savedTeamId: selectedSavedTeamId } : {}),
        defaultPermissionMode: defaultPerm,
      });
      if (!selectedSavedTeamId && useDefaultPiPair && started.workers.length === 0) {
        await invokeOrcaRpc('createWorkers', {
          teamId: started.team.id,
          workers: [
            {
              role: 'developer',
              label: 'dev-pi',
              harness: 'pi',
              modelGroup: availableGroups[0] ?? 'standard',
              worktreeMode: 'isolated_worktree',
            },
            {
              role: 'reviewer',
              label: 'review-pi',
              harness: 'pi',
              modelGroup: availableGroups[0] ?? 'standard',
              worktreeMode: 'isolated_worktree',
            },
          ],
        });
      }
      setNotice('已启动 Orca 协同小队');
    });

  const handleAddWorker = () =>
    void runAction(async () => {
      if (!team || !newRole.trim()) return;
      const res = await invokeOrcaRpc<{ created: unknown[]; failed: Array<{ error: string }> }>('createWorkers', {
        teamId: team.id,
        workers: [
          {
            role: newRole.trim(),
            ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
            harness: newHarness,
            modelGroup: newModelGroup,
            worktreeMode: newWorktreeMode,
            ...(newInitialTask.trim() ? { initialTask: newInitialTask.trim() } : {}),
          },
        ],
      });
      if (res.failed.length > 0) {
        setNotice(`创建失败：${res.failed[0]?.error}`);
      } else {
        setAddingWorker(false);
        setNewLabel('');
        setNewInitialTask('');
        setNotice('已创建并接入新 Worker');
      }
    });

  const handleFocusWorker = (worker: OrcaWorkerRecord) => {
    setLocalFocusId(worker.id);
    if (!team) return;
    void invokeOrcaRpc('switchFocus', { teamId: team.id, workerRef: worker.id }).catch(() => {});
  };

  const handleHumanSend = (mode: 'queue' | 'steer' | 'interrupt') => {
    if (!team || !focusedWorker || !humanText.trim()) return;
    const msg = humanText.trim();
    setHumanText('');
    void runAction(async () => {
      if (mode === 'interrupt') {
        await invokeOrcaRpc('recordHumanIntervention', {
          teamId: team.id,
          workerRef: focusedWorker.id,
          message: `打断并改派：${msg}`,
          sendToWorker: false,
        });
        await invokeOrcaRpc('interruptWorker', {
          teamId: team.id,
          workerRef: focusedWorker.id,
          message: msg,
        });
      } else {
        await invokeOrcaRpc('recordHumanIntervention', {
          teamId: team.id,
          workerRef: focusedWorker.id,
          message: msg,
          sendToWorker: true,
          delivery: mode,
        });
      }
      await refreshQueue();
    });
  };

  const handleArchiveWorker = (disposition?: OrcaDiffDisposition) => {
    if (!team || !focusedWorker) return;
    void runAction(async () => {
      try {
        await invokeOrcaRpc('archiveWorker', {
          teamId: team.id,
          workerRef: focusedWorker.id,
          ...(disposition ? { diffDisposition: disposition } : {}),
        });
        setArchiveNeedDisposition(false);
        setNotice(`已归档 ${focusedWorker.label}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('diffDisposition') || msg.includes('uncommitted')) {
          setArchiveNeedDisposition(true);
          setNotice('该 Worker 的独立 Worktree 存在未提交代码，请显式选择合并、保留分支或丢弃。');
        } else {
          throw err;
        }
      }
    });
  };

  const handleEndTeam = (disposition?: OrcaDiffDisposition) => {
    if (!team) return;
    void runAction(async () => {
      const res = await invokeOrcaRpc<{
        team: OrcaTeamRecord;
        archivedWorkerIds: string[];
        blockedWorkers: Array<{ workerId: string; label: string; reason: string }>;
      }>('endTeam', {
        teamId: team.id,
        archiveWorkers: true,
        ...(disposition ? { diffDisposition: disposition } : {}),
      });
      if (res.blockedWorkers.length > 0) {
        setEndTeamBlocked(res.blockedWorkers);
        setNotice(`有 ${res.blockedWorkers.length} 个 Worker 存在未提交改动，请确认处理方式。`);
      } else {
        setEndTeamBlocked([]);
        setNotice('已结束 Orca 团队');
      }
    });
  };

  const handleSaveTeam = () => {
    if (!team) return;
    const activeMembers = workers
      .filter((w) => w.status !== 'archived')
      .map((w) => ({
        role: w.role,
        label: w.label,
        harness: w.harness,
        modelGroup: w.modelGroup,
        permissionMode: w.permissionMode,
        worktreeMode: w.worktreeMode,
      }));
    void runAction(async () => {
      await invokeOrcaRpc('saveTeam', {
        name: team.title,
        defaultPermissionMode: team.defaultPermissionMode,
        members: activeMembers,
      });
      setNotice(`已保存团队模板「${team.title}」`);
    });
  };

  if (!connected) {
    return (
      <div className="rk-rp-stack">
        <div className="rk-sb-empty-hint">请先连接本机 Solo Daemon 后使用 Orca 多 Agent 协同。</div>
      </div>
    );
  }

  if (!leadSessionId) {
    return (
      <div className="rk-rp-stack">
        <div className="rk-flat-card">
          <strong style={{ fontSize: 13 }}>Orca 多 Agent 协同 (Pi 主内核)</strong>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            请先在左侧发送一条消息创建或选择一个 Lead 会话，然后在此开启 Orca 团队，或直接在对话中让 Pi Lead 调用{' '}
            <span className="font-mono">start_team</span> 与 <span className="font-mono">create_workers</span>。
          </div>
        </div>
      </div>
    );
  }

  if (!team || team.status === 'ended') {
    return (
      <div className="rk-rp-stack">
        <div className="rk-flat-card">
          <div className="rk-approval-head">
            <strong style={{ fontSize: 13 }}>启动 Orca 协同小队</strong>
            <span className="rk-pill">Pi-first · 独立 Worktree</span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            当前会话将作为 Lead 统筹派单，所有 Worker 默认运行在独立 Git Worktree 中，并禁止修改长期记忆。
          </div>
          <input
            className="rk-field"
            placeholder="团队名称"
            value={teamTitle}
            onChange={(e) => setTeamTitle(e.target.value)}
          />
          <div className="rk-capsules">
            <select
              className="rk-field"
              value={defaultPerm}
              onChange={(e) => setDefaultPerm(e.target.value as PermissionMode)}
            >
              <option value="workspace-write">workspace-write（推荐）</option>
              <option value="read-only">read-only（只读审查）</option>
              <option value="full-access">full-access（完全权限）</option>
            </select>
            {savedTeams.length > 0 && (
              <select
                className="rk-field"
                value={selectedSavedTeamId}
                onChange={(e) => setSelectedSavedTeamId(e.target.value)}
              >
                <option value="">新建配置</option>
                {savedTeams.map((st) => (
                  <option key={st.id} value={st.id}>
                    模板：{st.name} ({st.members.length} 人)
                  </option>
                ))}
              </select>
            )}
          </div>
          {!selectedSavedTeamId && (
            <label className="rk-rewind-check">
              <input
                type="checkbox"
                checked={useDefaultPiPair}
                onChange={(e) => setUseDefaultPiPair(e.target.checked)}
              />
              <span>预置 2 名 Pi Worker（developer + reviewer，各自独立 Worktree）</span>
            </label>
          )}
          <div className="rk-capsules">
            <button type="button" className="rk-btn-solid" disabled={busy} onClick={handleStartTeam}>
              {busy ? '启动中…' : '启动 Orca 团队'}
            </button>
          </div>
          {notice && <div className="rk-section-label">{notice}</div>}
        </div>

        {savedTeams.length > 0 && (
          <div className="rk-flat-card">
            <div className="rk-section-label">已保存的团队模板 ({savedTeams.length})</div>
            {savedTeams.map((st) => (
              <div key={st.id} className="rk-stream-row">
                <span className="rk-truncate" style={{ fontWeight: 500 }}>
                  {st.name}
                </span>
                <span className="rk-stream-body tabular-nums">
                  {st.members.length} 人 · rev {st.revision}
                </span>
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  onClick={() =>
                    void runAction(async () => {
                      await invokeOrcaRpc('deleteSavedTeam', { savedTeamId: st.id });
                    })
                  }
                >
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const runningCount = workers.filter((w) => w.status === 'running').length;
  const activeCount = workers.filter((w) => w.status !== 'archived').length;

  return (
    <div className="rk-orca-root">
      {/* Header */}
      <div className="rk-orca-header">
        <div className="rk-orca-head-main">
          <strong className="rk-truncate" style={{ fontSize: 13 }}>
            {team.title}
          </strong>
          <span className="rk-pill tabular-nums">
            运行 {runningCount} / 活跃 {activeCount}
          </span>
        </div>
        <div className="rk-capsules">
          <button
            type="button"
            className="rk-btn-outline"
            onClick={() => setAddingWorker((v) => !v)}
          >
            {addingWorker ? '收起' : '+ Worker'}
          </button>
          <button type="button" className="rk-btn-ghost-sm" disabled={busy} onClick={handleSaveTeam}>
            存为模板
          </button>
          <button type="button" className="rk-btn-danger" disabled={busy} onClick={() => handleEndTeam()}>
            结束团队
          </button>
        </div>
      </div>

      {notice && <div className="rk-orca-notice">{notice}</div>}

      {/* Dirty Worktree End-Team Guard */}
      {endTeamBlocked.length > 0 && (
        <div className="rk-flat-card">
          <div style={{ fontSize: 12, fontWeight: 600 }}>以下 Worker 存在未提交代码，请选择结束处置方式：</div>
          {endTeamBlocked.map((b) => (
            <div key={b.workerId} className="rk-stream-row">
              <span className="font-mono">{b.label}</span>
              <span className="rk-stream-body rk-truncate">{b.reason}</span>
            </div>
          ))}
          <div className="rk-capsules">
            <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => handleEndTeam('merge')}>
              合并并结束
            </button>
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => handleEndTeam('keep_branch')}>
              保留分支并结束
            </button>
            <button type="button" className="rk-btn-danger" disabled={busy} onClick={() => handleEndTeam('discard')}>
              丢弃改动并结束
            </button>
          </div>
        </div>
      )}

      {/* Inline Add Worker Form */}
      {addingWorker && (
        <div className="rk-flat-card">
          <div className="rk-form-row">
            <input
              className="rk-field"
              placeholder="角色 (如 developer / tester)"
              value={newRole}
              onChange={(e) => setNewRole(e.target.value)}
            />
            <input
              className="rk-field"
              placeholder="展示名 (可选)"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
          </div>
          <div className="rk-form-row">
            <select
              className="rk-field"
              value={newHarness}
              onChange={(e) => setNewHarness(e.target.value as RuntimeKind)}
            >
              {HARNESS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <select
              className="rk-field"
              value={newModelGroup}
              onChange={(e) => setNewModelGroup(e.target.value)}
            >
              {availableGroups.map((g) => (
                <option key={g} value={g}>
                  模型组：{g}
                </option>
              ))}
            </select>
          </div>
          <select
            className="rk-field"
            value={newWorktreeMode}
            onChange={(e) => setNewWorktreeMode(e.target.value as OrcaWorktreeMode)}
          >
            <option value="isolated_worktree">独立 Git Worktree 隔离（推荐）</option>
            <option value="shared_root">共享工作目录（只读调研）</option>
          </select>
          <textarea
            className="rk-field"
            rows={2}
            placeholder="初始任务说明（可选，填了会立即派发）"
            value={newInitialTask}
            onChange={(e) => setNewInitialTask(e.target.value)}
          />
          <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="rk-btn-outline" onClick={() => setAddingWorker(false)}>
              取消
            </button>
            <button type="button" className="rk-btn-solid" disabled={busy || !newRole.trim()} onClick={handleAddWorker}>
              创建 Worker
            </button>
          </div>
        </div>
      )}

      {/* Worker Rail */}
      <div className="rk-orca-rail">
        <div className="rk-orca-rail-head">
          <span className="rk-section-label" style={{ margin: 0 }}>
            Workers ({visibleWorkers.length})
          </span>
          {workers.some((w) => w.status === 'archived') && (
            <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? '隐藏已归档' : '显示已归档'}
            </button>
          )}
        </div>
        <div className="rk-orca-rail-list">
          {visibleWorkers.map((w) => {
            const isSelected = focusedWorker?.id === w.id;
            return (
              <button
                key={w.id}
                type="button"
                className={`rk-orca-worker-card${isSelected ? ' active' : ''}`}
                onClick={() => handleFocusWorker(w)}
              >
                <div className="rk-orca-worker-top">
                  <span className="rk-orca-worker-name rk-truncate">
                    {w.status === 'running' && <span className="rk-task-dot running" />}
                    {w.label}
                  </span>
                  <span className={getWorkerStatusPillClass(w.status)}>{formatWorkerStatusLabel(w.status)}</span>
                </div>
                <div className="rk-orca-worker-meta font-mono">
                  <span>{w.role}</span>
                  <span>
                    {w.harness}/{w.modelGroup}
                  </span>
                  {w.pendingQueueCount > 0 && <span className="rk-pill tabular-nums">队列 {w.pendingQueueCount}</span>}
                  {w.diffStat?.dirty && <span className="rk-pill-warn tabular-nums">Δ{w.diffStat.files}</span>}
                  {w.humanIntervenedAtMs && <span className="rk-pill">已人工介入</span>}
                </div>
              </button>
            );
          })}
          {visibleWorkers.length === 0 && (
            <div className="rk-sb-empty-hint">暂无活跃 Worker，点击上方「+ Worker」或让 Lead 自动派单。</div>
          )}
        </div>
      </div>

      {/* Focused Worker Live Detail Pane */}
      {focusedWorker && (
        <div className="rk-orca-detail">
          <div className="rk-orca-detail-head">
            <div style={{ minWidth: 0 }}>
              <div className="rk-orca-detail-title">
                <strong>{focusedWorker.label}</strong>
                <span className="rk-pill font-mono">{focusedWorker.role}</span>
                <span className="rk-pill font-mono tabular-nums">Epoch {focusedWorker.activeDispatchEpoch}</span>
              </div>
              <div className="rk-orca-detail-sub font-mono rk-truncate">
                {focusedWorker.worktreeBranch ? `${focusedWorker.worktreeBranch} · ` : ''}
                {focusedWorker.workingDir}
              </div>
            </div>
            <div className="rk-capsules">
              {onOpenWorkerDiff && (
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  onClick={() => onOpenWorkerDiff(focusedWorker.workingDir)}
                >
                  Diff
                </button>
              )}
              {onOpenWorkerSession && (
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  onClick={() => onOpenWorkerSession(focusedWorker.sessionId)}
                >
                  会话
                </button>
              )}
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => setRuntimeOpen((v) => !v)}
              >
                模型
              </button>
              {focusedWorker.status === 'running' && (
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await invokeOrcaRpc('idleWorker', {
                        teamId: team.id,
                        workerRef: focusedWorker.id,
                        reason: 'manual_idle',
                      });
                    })
                  }
                >
                  待命
                </button>
              )}
              {focusedWorker.status !== 'archived' && (
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  disabled={busy}
                  onClick={() => handleArchiveWorker()}
                >
                  归档
                </button>
              )}
            </div>
          </div>

          {runtimeOpen && (
            <div className="rk-flat-card" style={{ padding: 8 }}>
              <div className="rk-capsules">
                <select
                  className="rk-field"
                  value={editHarness}
                  onChange={(e) => setEditHarness(e.target.value as RuntimeKind)}
                >
                  {HARNESS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  className="rk-field"
                  value={editModelGroup}
                  onChange={(e) => setEditModelGroup(e.target.value)}
                >
                  {availableGroups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await invokeOrcaRpc('setWorkerRuntime', {
                        teamId: team.id,
                        workerRef: focusedWorker.id,
                        harness: editHarness,
                        modelGroup: editModelGroup,
                      });
                      setRuntimeOpen(false);
                    })
                  }
                >
                  切换
                </button>
              </div>
            </div>
          )}

          {archiveNeedDisposition && (
            <div className="rk-flat-card" style={{ padding: 8 }}>
              <div style={{ fontSize: 12 }}>独立 Worktree 有未提交改动，请选择归档处置：</div>
              <div className="rk-capsules">
                <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => handleArchiveWorker('merge')}>
                  Merge 回主干
                </button>
                <button
                  type="button"
                  className="rk-btn-outline"
                  disabled={busy}
                  onClick={() => handleArchiveWorker('keep_branch')}
                >
                  保留分支
                </button>
                <button
                  type="button"
                  className="rk-btn-danger"
                  disabled={busy}
                  onClick={() => handleArchiveWorker('discard')}
                >
                  丢弃改动
                </button>
              </div>
            </div>
          )}

          {focusedWorker.lastError && (
            <div className="rk-orca-error-banner">异常：{focusedWorker.lastError}</div>
          )}

          {/* Live Feed */}
          <div className="rk-orca-feed">
            {feedItems.length === 0 && !workerStreamText && (
              <div className="rk-sb-empty-hint">暂无消息流，等待 Lead 派单或直接从下方输入指令。</div>
            )}
            {feedItems.map((item) => (
              <div key={item.id} className={`rk-orca-msg rk-orca-msg-${item.role}`}>
                <div className="rk-orca-msg-role font-mono">
                  {item.role === 'user'
                    ? '指令'
                    : item.role === 'assistant'
                      ? focusedWorker.label
                      : item.role === 'tool'
                        ? '工具'
                        : '系统'}
                </div>
                <div className="rk-orca-msg-body">{item.text}</div>
              </div>
            ))}
            {workerActiveTools.length > 0 && (
              <div className="rk-orca-msg rk-orca-msg-tool">
                <div className="rk-orca-msg-role font-mono">执行中</div>
                <div className="rk-orca-msg-body font-mono">{workerActiveTools.join(', ')}</div>
              </div>
            )}
            {workerStreamText && (
              <div className="rk-orca-msg rk-orca-msg-assistant">
                <div className="rk-orca-msg-role font-mono">{focusedWorker.label} · 输出中</div>
                <div className="rk-orca-msg-body">{workerStreamText}</div>
              </div>
            )}
            <div ref={feedEndRef} />
          </div>

          {/* Direct Human Intervention Composer (CT-09) */}
          {focusedWorker.status !== 'archived' && (
            <div className="rk-orca-composer">
              <textarea
                className="rk-field"
                rows={2}
                placeholder={`直接向 ${focusedWorker.label} 发送消息（将自动同步 Lead）…`}
                value={humanText}
                onChange={(e) => setHumanText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    handleHumanSend('queue');
                  }
                }}
              />
              <div className="rk-capsules" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                  人工介入会同步至 Lead
                </span>
                <div className="rk-capsules">
                  <button
                    type="button"
                    className="rk-btn-ghost-sm"
                    disabled={busy || !humanText.trim()}
                    onClick={() => handleHumanSend('interrupt')}
                  >
                    打断改派
                  </button>
                  <button
                    type="button"
                    className="rk-btn-outline"
                    disabled={busy || !humanText.trim()}
                    onClick={() => handleHumanSend('steer')}
                  >
                    Steer
                  </button>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy || !humanText.trim()}
                    onClick={() => handleHumanSend('queue')}
                  >
                    发送
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Queue Inspector (CT-05 + Cindy Hold/Release) */}
          <div className="rk-orca-queue">
            <div className="rk-orca-rail-head">
              <span className="rk-section-label tabular-nums" style={{ margin: 0 }}>
                消息队列 ({queueSnap?.messages.length ?? 0}) · v{queueSnap?.version ?? 0}
              </span>
              <div className="rk-capsules">
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await invokeOrcaRpc('setWorkerQueuePaused', {
                        teamId: team.id,
                        workerRef: focusedWorker.id,
                        paused: !focusedWorker.queuePaused,
                      });
                      await refreshQueue();
                    })
                  }
                >
                  {focusedWorker.queuePaused ? '恢复队列' : '暂停队列'}
                </button>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => void refreshQueue()}>
                  刷新
                </button>
              </div>
            </div>
            {queueSnap && queueSnap.messages.length > 0 ? (
              <div className="rk-orca-queue-list">
                {queueSnap.messages.map((m, idx) => (
                  <div key={m.id} className="rk-queue-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div className="rk-approval-head">
                      <span className={m.status === 'paused' ? 'rk-pill-warn' : 'rk-pill'}>
                        {m.status === 'paused' ? '已暂挂 (Hold)' : `排队 ${idx + 1}`}
                      </span>
                      <div className="rk-queue-actions">
                        {m.status === 'paused' ? (
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() =>
                              void runAction(async () => {
                                await invokeOrcaRpc('queueRelease', {
                                  teamId: team.id,
                                  workerRef: focusedWorker.id,
                                  queuedMessageId: m.id,
                                  expectedVersion: queueSnap.version,
                                });
                                await refreshQueue();
                              })
                            }
                          >
                            放行
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() =>
                              void runAction(async () => {
                                await invokeOrcaRpc('queueHold', {
                                  teamId: team.id,
                                  workerRef: focusedWorker.id,
                                  queuedMessageId: m.id,
                                  expectedVersion: queueSnap.version,
                                });
                                await refreshQueue();
                              })
                            }
                          >
                            暂挂
                          </button>
                        )}
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() =>
                            void runAction(async () => {
                              await invokeOrcaRpc('queueSteer', {
                                teamId: team.id,
                                workerRef: focusedWorker.id,
                                queuedMessageId: m.id,
                              });
                              await refreshQueue();
                            })
                          }
                        >
                          Steer
                        </button>
                        {idx > 0 && (
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() =>
                              void runAction(async () => {
                                await invokeOrcaRpc('queueMove', {
                                  teamId: team.id,
                                  workerRef: focusedWorker.id,
                                  queuedMessageId: m.id,
                                  position: 0,
                                  expectedVersion: queueSnap.version,
                                });
                                await refreshQueue();
                              })
                            }
                          >
                            置顶
                          </button>
                        )}
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() => {
                            setEditingQueueId(m.id);
                            setEditingQueueText(m.content);
                          }}
                        >
                          改
                        </button>
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() =>
                            void runAction(async () => {
                              await invokeOrcaRpc('queueCancel', {
                                teamId: team.id,
                                workerRef: focusedWorker.id,
                                queuedMessageId: m.id,
                                expectedVersion: queueSnap.version,
                              });
                              await refreshQueue();
                            })
                          }
                        >
                          删
                        </button>
                      </div>
                    </div>
                    {editingQueueId === m.id ? (
                      <div className="rk-capsules" style={{ marginTop: 4 }}>
                        <input
                          className="rk-field"
                          value={editingQueueText}
                          onChange={(e) => setEditingQueueText(e.target.value)}
                        />
                        <button
                          type="button"
                          className="rk-btn-solid"
                          onClick={() =>
                            void runAction(async () => {
                              await invokeOrcaRpc('queueUpdate', {
                                teamId: team.id,
                                workerRef: focusedWorker.id,
                                queuedMessageId: m.id,
                                message: editingQueueText.trim(),
                                expectedVersion: queueSnap.version,
                              });
                              setEditingQueueId(null);
                              await refreshQueue();
                            })
                          }
                        >
                          存
                        </button>
                        <button type="button" className="rk-btn-ghost-sm" onClick={() => setEditingQueueId(null)}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <div className="rk-queue-text">{m.content}</div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="rk-sb-empty-hint" style={{ padding: '4px 0' }}>
                队列空闲
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
