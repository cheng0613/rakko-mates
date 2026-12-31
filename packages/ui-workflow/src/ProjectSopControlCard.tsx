import { useCallback, useEffect, useMemo, useState } from 'react';
import { ICON_STROKE, Play, Square } from '@rakko/design-system/icons';
import type {
  HumanGateDecision,
  WorkflowGateEvidence,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowStepRunRecord,
} from '@rakko/contracts';
import type { StreamEventMessage } from '@rakko/ui-host-sdk';
import { GateEvidenceCard } from './GateEvidenceCard.js';

const STEP_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_human: '待人工审阅',
  retrying: '重试中',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已降级',
  cancelled: '已取消',
};

const RUN_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_human: '待人工审阅',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function microsToUsd(micros: number): number {
  return micros / 1_000_000;
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  const hint = obj.path ?? obj.command ?? obj.query ?? obj.url ?? obj.slug ?? obj.name;
  if (typeof hint === 'string' && hint.trim()) {
    const clean = hint.trim().replace(/\s+/g, ' ');
    return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
  }
  return '';
}

export interface LiveStepSessionTelemetryProps {
  sessionId: string;
  running: boolean;
  startedAtMs?: number | undefined;
  subscribeSession?: (sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onOpenSession?: (sessionId: string) => void;
}

/**
 * Real-time compact activity monitor for a running workflow node's underlying Pi session.
 * Eliminates black-box waiting by surfacing live tool calls, elapsed time, and streaming text tail.
 */
export function LiveStepSessionTelemetry({
  sessionId,
  running,
  startedAtMs,
  subscribeSession,
  onOpenSession,
}: LiveStepSessionTelemetryProps) {
  const [activeTool, setActiveTool] = useState<string>('');
  const [lastToolSummary, setLastToolSummary] = useState<string>('');
  const [toolCount, setToolCount] = useState<number>(0);
  const [streamTail, setStreamTail] = useState<string>('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  useEffect(() => {
    setActiveTool('');
    setLastToolSummary('');
    setToolCount(0);
    setStreamTail('');
    if (!subscribeSession || !sessionId) return;
    let seenTools = 0;
    return subscribeSession(sessionId, 0, (ev) => {
      const data = ev.data as Record<string, unknown> | undefined;
      if (!data) return;

      // Support both live ephemeral deltas ('session.delta') and persisted canonical events
      const evType = ev.topic === 'session.delta' ? String(data.type ?? '') : ev.topic;
      if (evType === 'tool.call.started') {
        const name = String(data.toolName ?? 'tool');
        const argHint = summarizeToolInput(data.input);
        seenTools += 1;
        setToolCount(seenTools);
        setActiveTool(argHint ? `${name} (${argHint})` : name);
        setLastToolSummary(argHint ? `${name}: ${argHint}` : name);
      } else if (evType === 'tool.call.completed') {
        const name = String(data.toolName ?? 'tool');
        const ok = data.ok !== false;
        setActiveTool('');
        setLastToolSummary((prev) => (ok ? prev || `${name} 完成` : `${name} 受限/失败`));
      } else if (evType === 'assistant.text.delta' && typeof data.text === 'string') {
        setStreamTail((prev) => {
          const next = prev + data.text;
          return next.length > 260 ? next.slice(-260) : next;
        });
      } else if (ev.topic === 'session.event.appended' && data.role === 'assistant' && typeof data.text === 'string') {
        const t = data.text.trim();
        if (t) setStreamTail(t.length > 260 ? t.slice(-260) : t);
      }
    });
  }, [sessionId, subscribeSession]);

  const elapsed = startedAtMs ? formatElapsed(nowMs - startedAtMs) : '';

  return (
    <div className="rk-wf-live-telemetry">
      <div className="rk-approval-head">
        <span className="rk-wf-live-line font-mono rk-truncate">
          {activeTool
            ? `正在调用: ${activeTool}`
            : lastToolSummary
              ? `最近动作: ${lastToolSummary}`
              : running
                ? '模型思考与上下文加载中…'
                : '节点会话已就绪'}
        </span>
        <div className="rk-capsules">
          {toolCount > 0 && <span className="rk-pill tabular-nums">{toolCount} 次工具</span>}
          {running && elapsed && <span className="rk-pill-warn tabular-nums">{elapsed}</span>}
          {onOpenSession && (
            <button
              type="button"
              className="rk-btn-ghost-sm"
              onClick={() => onOpenSession(sessionId)}
            >
              查看会话 ↗
            </button>
          )}
        </div>
      </div>
      {streamTail && (
        <div className="rk-wf-live-tail font-mono">
          {streamTail}
        </div>
      )}
    </div>
  );
}

export interface ProjectSopControlCardProps {
  connected: boolean;
  projectId: string;
  projectName?: string;
  workingDir: string;
  focusRunId?: string;
  variant?: 'dock' | 'rail';
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  subscribeWorkflowRun?: (runId: string, onEvent: (ev: StreamEventMessage) => void) => () => void;
  subscribeSession?: (sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkflowCanvas?: (runId?: string) => void;
  onOpenPreviewUrl?: (url: string) => void;
  onNotify?: (msg: string) => void;
}

/**
 * Project-level unified SOP control hub embedded inside the Project Control Session.
 * Manages all SOP runs, live node telemetry, true cancellation, and same-screen human gate approval in one place.
 */
export function ProjectSopControlCard({
  connected,
  projectId,
  projectName,
  workingDir,
  focusRunId,
  variant = 'dock',
  invokeRpc,
  subscribeWorkflowRun,
  subscribeSession,
  onOpenSession,
  onOpenWorkflowCanvas,
  onOpenPreviewUrl,
  onNotify,
}: ProjectSopControlCardProps) {
  const isRail = variant === 'rail';
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [detail, setDetail] = useState<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] } | null>(null);
  const [evidence, setEvidence] = useState<WorkflowGateEvidence | null>(null);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const [gateComment, setGateComment] = useState('');
  const [rejectTargetId, setRejectTargetId] = useState('');
  const [expanded, setExpanded] = useState(isRail);
  const [busy, setBusy] = useState(false);

  const loadEvidence = useCallback(
    async (runId: string, nodeId?: string) => {
      if (!connected) return;
      setLoadingEvidence(true);
      try {
        const ev = await invokeRpc<WorkflowGateEvidence>('workflow-orchestrator.getGateReviewEvidence', {
          runId,
          ...(nodeId ? { nodeId } : {}),
        });
        setEvidence(ev);
      } catch {
        setEvidence(null);
      } finally {
        setLoadingEvidence(false);
      }
    },
    [connected, invokeRpc],
  );

  const loadRunDetail = useCallback(
    async (runId: string) => {
      if (!connected || !runId) return;
      try {
        const d = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
          'workflow-orchestrator.getRun',
          { runId },
        );
        setDetail(d);
        setSelectedRunId(d.run.id);
        const firstNonGate = d.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
        if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
        if (d.run.status === 'waiting_human') {
          void loadEvidence(d.run.id, d.run.pendingGateNodeId);
        } else {
          setEvidence(null);
        }
      } catch {
        // Ignore stale run
      }
    },
    [connected, invokeRpc, loadEvidence],
  );

  const refreshProjectRuns = useCallback(async () => {
    if (!connected || !projectId) return;
    const [wfs, rns] = await Promise.all([
      invokeRpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', { projectId, includeGlobal: true }).catch(() => []),
      invokeRpc<WorkflowRunRecord[]>('workflow-orchestrator.listRuns', { projectId, limit: 12 }).catch(() => []),
    ]);
    setWorkflows(wfs);
    setRuns(rns);
    const active = rns.find((r) => r.status === 'running' || r.status === 'waiting_human');
    if (active) {
      setExpanded(true);
    }
    const targetId =
      focusRunId && rns.some((r) => r.id === focusRunId)
        ? focusRunId
        : selectedRunId && rns.some((r) => r.id === selectedRunId)
          ? selectedRunId
          : (active?.id ?? rns[0]?.id ?? '');
    if (targetId) {
      void loadRunDetail(targetId);
    } else {
      setDetail(null);
    }
  }, [connected, projectId, focusRunId, selectedRunId, invokeRpc, loadRunDetail]);

  useEffect(() => {
    setSelectedRunId('');
    setDetail(null);
    setEvidence(null);
    setExpanded(isRail);
    void refreshProjectRuns();
  }, [projectId, isRail]);

  useEffect(() => {
    if (!focusRunId || !connected) return;
    setExpanded(true);
    void loadRunDetail(focusRunId);
    void refreshProjectRuns();
  }, [focusRunId, connected]);

  // Live subscription to active run events (workflow.step.updated & workflow.run.updated)
  useEffect(() => {
    const rid = detail?.run.id;
    if (!connected || !subscribeWorkflowRun || !rid) return;
    return subscribeWorkflowRun(rid, (ev) => {
      if (ev.topic === 'workflow.step.updated') {
        const raw = ev.data as { step?: WorkflowStepRunRecord } | WorkflowStepRunRecord | undefined;
        const step = raw && typeof raw === 'object' && 'step' in raw ? raw.step : (raw as WorkflowStepRunRecord | undefined);
        if (!step?.id) return;
        setDetail((prev) => {
          if (!prev || prev.run.id !== rid) return prev;
          const idx = prev.steps.findIndex((s) => s.id === step.id);
          const nextSteps = idx >= 0 ? prev.steps.map((s, i) => (i === idx ? step : s)) : [...prev.steps, step];
          return { ...prev, steps: nextSteps };
        });
        return;
      }
      if (ev.topic === 'workflow.run.updated' || ev.topic === 'workflow.human_gate.waiting') {
        void loadRunDetail(rid);
        void refreshProjectRuns();
      }
    });
  }, [connected, subscribeWorkflowRun, detail?.run.id, loadRunDetail, refreshProjectRuns]);

  const handleStopRun = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      const next = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.cancelRun',
        { runId: detail.run.id, reason: '项目主控会话中止运行' },
      );
      setDetail(next);
      onNotify?.(`已中止 SOP 运行 ${detail.run.id.slice(-8)} 并中断在途 AI 会话`);
      void refreshProjectRuns();
    } catch (err) {
      onNotify?.(`中止失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleGateDecision = async (decision: HumanGateDecision) => {
    if (!detail) return;
    setBusy(true);
    try {
      const next = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.resolveHumanGate',
        {
          runId: detail.run.id,
          decision,
          ...(decision === 'reject_to_node' ? { targetNodeId: rejectTargetId } : {}),
          ...(gateComment.trim() ? { comment: gateComment.trim() } : {}),
        },
      );
      setDetail(next);
      setGateComment('');
      onNotify?.(
        decision === 'approve'
          ? '审批已通过，流水线继续执行'
          : decision === 'reject_to_node'
            ? `已打回至 ${rejectTargetId} 返工`
            : '已拒绝终止运行',
      );
      void refreshProjectRuns();
    } catch (err) {
      onNotify?.(`审批操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleQuickRun = async (wf: WorkflowRecord) => {
    setBusy(true);
    try {
      const started = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.startRun',
        {
          slugOrId: wf.slug,
          inputs: { requirement: `${projectName ?? '项目'} · ${wf.name}` },
          workingDir: workingDir || '.',
          projectId,
          async: true,
        },
      );
      setDetail(started);
      setSelectedRunId(started.run.id);
      setExpanded(true);
      onNotify?.(`已在项目主控启动 SOP「${wf.name}」(${started.run.id.slice(-8)})`);
      void refreshProjectRuns();
    } catch (err) {
      onNotify?.(`启动 SOP 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const runningCount = useMemo(() => runs.filter((r) => r.status === 'running').length, [runs]);
  const waitingCount = useMemo(() => runs.filter((r) => r.status === 'waiting_human').length, [runs]);
  const latestStepByNode = useMemo(() => {
    const map = new Map<string, WorkflowStepRunRecord>();
    for (const s of detail?.steps ?? []) {
      map.set(s.nodeId, s);
    }
    return map;
  }, [detail?.steps]);

  if (!projectId || runs.length === 0) return null;

  return (
    <section
      className={`rk-proj-sop-dock${isRail ? ' rail-mode' : ''}`}
      aria-label="项目 SOP 运行总控"
    >
      <div className="rk-proj-sop-dock-head">
        <button
          type="button"
          className="rk-proj-sop-dock-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="rk-proj-sop-dock-title">
            {isRail ? '最近运行' : `项目 SOP 总控${projectName ? ` · ${projectName}` : ''}`}
          </span>
          {runningCount > 0 && <span className="rk-pill-warn tabular-nums">运行中 {runningCount}</span>}
          {waitingCount > 0 && <span className="rk-pill-warn tabular-nums">待审批 {waitingCount}</span>}
          {runningCount === 0 && waitingCount === 0 && (
            <span className="rk-pill tabular-nums">{runs.length} 次</span>
          )}
        </button>

        <div className="rk-capsules">
          {detail?.run.status === 'running' && (
            <button type="button" className="rk-btn-danger" disabled={busy} onClick={() => void handleStopRun()}>
              <Square size={11} strokeWidth={ICON_STROKE} fill="currentColor" />
              <span>停止</span>
            </button>
          )}
          <button type="button" className="rk-btn-ghost-sm" onClick={() => void refreshProjectRuns()}>
            刷新
          </button>
          {!isRail && onOpenWorkflowCanvas && (
            <button
              type="button"
              className="rk-btn-ghost-sm"
              onClick={() => onOpenWorkflowCanvas(detail?.run.id)}
            >
              编排画布 ↗
            </button>
          )}
          <button type="button" className="rk-btn-ghost-sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : '展开'}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="rk-proj-sop-dock-body">
          {/* Quick launch & Run switcher strip */}
          <div className="rk-approval-head" style={{ flexWrap: 'wrap', gap: 6 }}>
            <div className="rk-capsules">
              {runs.slice(0, 5).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={detail?.run.id === r.id ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
                  onClick={() => void loadRunDetail(r.id)}
                >
                  <span>{r.workflowSlug}</span>
                  <span className="font-mono" style={{ opacity: 0.78 }}>
                    {r.id.slice(-5)}
                  </span>
                  <span>· {RUN_STATUS_LABELS[r.status] ?? r.status}</span>
                </button>
              ))}
            </div>
            {!isRail && workflows.length > 0 && (
              <div className="rk-capsules">
                {workflows.slice(0, 3).map((wf) => (
                  <button
                    key={wf.id}
                    type="button"
                    className="rk-btn-outline font-mono"
                    disabled={busy}
                    title={`立即在项目主控启动 @${wf.slug}`}
                    onClick={() => void handleQuickRun(wf)}
                  >
                    <Play size={11} strokeWidth={ICON_STROKE} />
                    <span>@{wf.slug}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {detail ? (
            <div className="rk-rp-stack" style={{ gap: 8 }}>
              <div className="rk-orca-worker-meta font-mono tabular-nums">
                <span>
                  {detail.run.workflowSlug} v{detail.run.workflowVersion}
                </span>
                <span>Run {detail.run.id.slice(-8)}</span>
                <span>状态: {RUN_STATUS_LABELS[detail.run.status] ?? detail.run.status}</span>
                <span>花费: ${microsToUsd(detail.run.spentMicros).toFixed(4)}</span>
                {detail.run.contextSnapshotId && <span>锁版: {detail.run.contextSnapshotId.slice(-6)}</span>}
              </div>

              {/* Unified multi-node timeline right inside the Project Control Session */}
              <div className="rk-proj-sop-nodes">
                {detail.run.definitionSnapshot.nodes.map((node) => {
                  const step = latestStepByNode.get(node.id);
                  const status = step?.status ?? 'queued';
                  return (
                    <div key={node.id} className={`rk-proj-sop-node st-${status}`}>
                      <div className="rk-approval-head">
                        <div className="rk-capsules">
                          <strong style={{ fontSize: 12 }}>{node.label ?? node.id}</strong>
                          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                            {node.id}
                          </span>
                        </div>
                        <div className="rk-capsules">
                          <span
                            className={
                              status === 'failed' || status === 'waiting_human' || status === 'running'
                                ? 'rk-pill-warn'
                                : status === 'succeeded'
                                  ? 'rk-pill-ok'
                                  : 'rk-pill'
                            }
                          >
                            {STEP_STATUS_LABELS[status] ?? status}
                          </span>
                          {step?.sessionId && status !== 'running' && onOpenSession && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => onOpenSession(step.sessionId!)}
                            >
                              原会话 ↗
                            </button>
                          )}
                        </div>
                      </div>

                      {step?.sessionId && status === 'running' && (
                        <LiveStepSessionTelemetry
                          sessionId={step.sessionId}
                          running
                          startedAtMs={step.startedAtMs}
                          {...(subscribeSession ? { subscribeSession } : {})}
                          {...(onOpenSession ? { onOpenSession } : {})}
                        />
                      )}

                      {step?.error && <div className="rk-orca-error-banner">{step.error}</div>}
                    </div>
                  );
                })}
              </div>

              {detail.run.status === 'waiting_human' && (
                <GateEvidenceCard
                  compact
                  run={detail.run}
                  resolvedApprovers={[]}
                  evidence={evidence}
                  loadingEvidence={loadingEvidence}
                  gateComment={gateComment}
                  onGateCommentChange={setGateComment}
                  rejectTargetId={rejectTargetId}
                  onRejectTargetChange={setRejectTargetId}
                  busy={busy}
                  onDecision={(d) => void handleGateDecision(d)}
                  onRefreshEvidence={() => void loadEvidence(detail.run.id, detail.run.pendingGateNodeId)}
                  {...(onOpenPreviewUrl ? { onOpenPreviewUrl } : {})}
                  onDrillChildRun={(cid) => void loadRunDetail(cid)}
                />
              )}
            </div>
          ) : (
            <div className="rk-sb-empty-hint">
              当前项目暂无 SOP 运行记录。点击上方「@slug」或在下方对话框输入 <code>@sop-slug 你的需求</code>，所有节点状态将统一汇总在此管控。
            </div>
          )}
        </div>
      )}
    </section>
  );
}
