import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  addEdge,
  type Connection,
  type Edge as RfEdge,
  type Node as RfNode,
  type NodeProps,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';
import {
  microsToUsd,
  type HumanGateDecision,
  type PermissionMode,
  type RuntimeKind,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTriggerKind,
  type TeamBlueprintRecord,
  type TeammateRecord,
  type TeammateRoleCategory,
  type WorkflowDslV1,
  type WorkflowNode,
  type WorkflowNodeType,
  type WorkflowRecord,
  type WorkflowRunRecord,
  type WorkflowStepRunRecord,
} from '@rakko/contracts';
import type { StreamEventMessage } from '@rakko/ui-host-sdk';
import {
  NODE_TYPE_LABELS,
  applyReactFlowToDsl,
  createStarterLoopForgeDsl,
  dslToReactFlow,
  dslToYamlText,
  yamlTextToDsl,
  type WorkflowCanvasNodeData,
} from './graph-codec.js';

export type WorkflowWorkbenchTab = 'designer' | 'runs' | 'teammates' | 'scheduler';

export interface WorkflowWorkbenchProps {
  connected: boolean;
  workingDir: string;
  projectId?: string;
  modelGroups: string[];
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  subscribeWorkflowRun?: (runId: string, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onBorrowWorkspace?: (workingDir: string, runId: string) => void;
  onStartChatWithTeammate?: (teammate: TeammateRecord) => void;
  onLaunchBlueprintInOrca?: (blueprint: TeamBlueprintRecord) => void;
  onOpenPreviewUrl?: (url: string) => void;
}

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

function WorkflowCanvasNode({ data, selected }: NodeProps<RfNode<WorkflowCanvasNodeData>>) {
  return (
    <div className={`rk-wf-node${selected ? ' selected' : ''}${data.stepStatus ? ` st-${data.stepStatus}` : ''}`}>
      <Handle type="target" position={Position.Left} className="rk-wf-handle" />
      <div className="rk-wf-node-head">
        <span className="rk-wf-node-kind">{NODE_TYPE_LABELS[data.nodeType]}</span>
        {data.stepStatus && (
          <span className={data.stepStatus === 'failed' || data.stepStatus === 'waiting_human' ? 'rk-pill-warn' : 'rk-pill-ok'}>
            {data.reused ? '复用 $0' : (STEP_STATUS_LABELS[data.stepStatus] ?? data.stepStatus)}
          </span>
        )}
      </div>
      <div className="rk-wf-node-label">{data.label}</div>
      <div className="rk-wf-node-sub font-mono rk-truncate">{data.subtitle}</div>
      <Handle type="source" position={Position.Right} className="rk-wf-handle" />
    </div>
  );
}

const NODE_TYPES = { workflowNode: WorkflowCanvasNode };

const PALETTE_ITEMS: ReadonlyArray<{ type: WorkflowNodeType; label: string; defaultConfig: Record<string, unknown> }> = [
  { type: 'teammate_agent', label: '+ AI 伙伴', defaultConfig: { prompt: '请处理输入：{{ inputs.requirement }}' } },
  { type: 'orca_team', label: '+ Orca 小队', defaultConfig: { goal: '协同实现目标', budgetCapUsd: 5 } },
  { type: 'deterministic', label: '+ 脚本卡关', defaultConfig: { kind: 'script', command: 'echo "ok"' } },
  {
    type: 'deterministic',
    label: '+ 预览提取',
    defaultConfig: { kind: 'preview_extract', title: 'SOP 预览', htmlContent: '<h1>Preview Ready</h1>' },
  },
  { type: 'control', label: '+ 控制分支', defaultConfig: { kind: 'pass' } },
  { type: 'human_gate', label: '+ 人工审核卡', defaultConfig: { mode: 'diff_review', approverRoles: ['owner', 'admin'] } },
  { type: 'cua_action', label: '+ 视觉验收', defaultConfig: { prompt: '检查页面核心路径' } },
];

export function WorkflowWorkbench(props: WorkflowWorkbenchProps) {
  const {
    connected,
    workingDir,
    projectId,
    modelGroups,
    invokeRpc,
    subscribeWorkflowRun,
    onBorrowWorkspace,
    onStartChatWithTeammate,
    onLaunchBlueprintInOrca,
    onOpenPreviewUrl,
  } = props;

  const availableGroups = modelGroups.length > 0 ? modelGroups : ['standard', 'fast', 'expert'];

  const [tab, setTab] = useState<WorkflowWorkbenchTab>('designer');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Workflows & Designer state
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowRecord | null>(null);
  const [dsl, setDsl] = useState<WorkflowDslV1>(() => createStarterLoopForgeDsl());
  const [yamlText, setYamlText] = useState<string>(() => dslToYamlText(createStarterLoopForgeDsl()));
  const [yamlError, setYamlError] = useState('');
  const [showYamlPane, setShowYamlPane] = useState(true);
  const [rfNodes, setRfNodes] = useState<Array<RfNode<WorkflowCanvasNodeData>>>(() => dslToReactFlow(createStarterLoopForgeDsl()).nodes);
  const [rfEdges, setRfEdges] = useState<RfEdge[]>(() => dslToReactFlow(createStarterLoopForgeDsl()).edges);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [runInputText, setRunInputText] = useState('实现核心功能并通过单测验收');

  // Runs state
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [activeRunDetail, setActiveRunDetail] = useState<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] } | null>(
    null,
  );
  const [gateComment, setGateComment] = useState('');
  const [rejectTargetId, setRejectTargetId] = useState('');

  // Teammates & TeamBlueprints state (B2-02)
  const [teammates, setTeammates] = useState<TeammateRecord[]>([]);
  const [blueprints, setBlueprints] = useState<TeamBlueprintRecord[]>([]);
  const [tmSlug, setTmSlug] = useState('tech-lead');
  const [tmName, setTmName] = useState('技术架构伙伴');
  const [tmRole, setTmRole] = useState<TeammateRoleCategory>('lead');
  const [tmHarness, setTmHarness] = useState<RuntimeKind>('pi');
  const [tmRoute, setTmRoute] = useState(availableGroups[0] ?? 'standard');
  const [tmFallbacks, setTmFallbacks] = useState('fast');
  const [tmPerm, setTmPerm] = useState<PermissionMode>('workspace-write');
  const [tmPrompt, setTmPrompt] = useState('你是一名严谨的全栈研发伙伴，输出清晰可验证的技术方案与最小改动代码。');

  const [bpSlug, setBpSlug] = useState('core-delivery-squad');
  const [bpName, setBpName] = useState('核心交付班底');
  const [bpLeadSlug, setBpLeadSlug] = useState('');
  const [bpMembersText, setBpMembersText] = useState('developer:1:isolated_worktree, reviewer:1:shared_root');

  // Scheduler state (B2-03)
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<ScheduleRunRecord[]>([]);
  const [schName, setSchName] = useState('每日巡检 SOP');
  const [schTrigger, setSchTrigger] = useState<ScheduleTriggerKind>('cron');
  const [schCron, setSchCron] = useState('0 9 * * 1-5');
  const [schIntervalSec, setSchIntervalSec] = useState('300');
  const [schWebhookSecret, setSchWebhookSecret] = useState('');
  const [schPolicy, setSchPolicy] = useState<ScheduleConcurrencyPolicy>('skip');
  const [schAction, setSchAction] = useState<ScheduleActionKind>('run_workflow');
  const [schTargetSlug, setSchTargetSlug] = useState('feature-delivery-sop');

  const syncCanvasFromDsl = useCallback((nextDsl: WorkflowDslV1, steps?: WorkflowStepRunRecord[]) => {
    const latestMap = new Map<string, WorkflowStepRunRecord>();
    for (const s of steps ?? []) {
      const prev = latestMap.get(s.nodeId);
      if (!prev || s.attempt >= prev.attempt) latestMap.set(s.nodeId, s);
    }
    const { nodes, edges } = dslToReactFlow(nextDsl, steps ? latestMap : undefined);
    setRfNodes(nodes);
    setRfEdges(edges);
    setYamlText(dslToYamlText(nextDsl));
    setYamlError('');
  }, []);

  const refreshAll = useCallback(async () => {
    if (!connected) return;
    const [wfs, rns, tms, bps, schs, schRns] = await Promise.all([
      invokeRpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows').catch(() => []),
      invokeRpc<WorkflowRunRecord[]>('workflow-orchestrator.listRuns', { limit: 30 }).catch(() => []),
      invokeRpc<TeammateRecord[]>('identity-team.listTeammates').catch(() => []),
      invokeRpc<TeamBlueprintRecord[]>('identity-team.listTeamBlueprints').catch(() => []),
      invokeRpc<ScheduleRecord[]>('knowledge-memory.scheduleList').catch(() => []),
      invokeRpc<ScheduleRunRecord[]>('knowledge-memory.scheduleListRuns', { limit: 30 }).catch(() => []),
    ]);
    setWorkflows(wfs);
    setRuns(rns);
    setTeammates(tms);
    setBlueprints(bps);
    setSchedules(schs);
    setScheduleRuns(schRns);
  }, [connected, invokeRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const loadRunDetail = useCallback(
    async (runId: string) => {
      if (!connected) return;
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.getRun',
        { runId },
      );
      setActiveRunDetail(detail);
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
    },
    [connected, invokeRpc],
  );

  // Live WS subscription for active workflow run
  useEffect(() => {
    if (!connected || !subscribeWorkflowRun || !activeRunDetail?.run.id) return;
    const runId = activeRunDetail.run.id;
    return subscribeWorkflowRun(runId, () => {
      void loadRunDetail(runId);
      void refreshAll();
    });
  }, [connected, subscribeWorkflowRun, activeRunDetail?.run.id, loadRunDetail, refreshAll]);

  const onNodesChange: OnNodesChange<RfNode<WorkflowCanvasNodeData>> = useCallback(
    (changes) => {
      setRfNodes((prev) => changes.applyTo(prev));
    },
    [],
  );

  const onNodeDragStop = useCallback(
    (_ev: unknown, _node: RfNode<WorkflowCanvasNodeData>, currentNodes: RfNode<WorkflowCanvasNodeData>[]) => {
      const mergedNodes = rfNodes.map((n) => currentNodes.find((u) => u.id === n.id) ?? n);
      const updated = applyReactFlowToDsl(dsl, mergedNodes, rfEdges);
      setDsl(updated);
      setYamlText(dslToYamlText(updated));
    },
    [dsl, rfNodes, rfEdges],
  );

  const onEdgesChange: OnEdgesChange<RfEdge> = useCallback(
    (changes) => {
      const next = changes.applyTo(rfEdges);
      setRfEdges(next);
      if (next.length !== rfEdges.length) {
        const updated = applyReactFlowToDsl(dsl, rfNodes, next);
        setDsl(updated);
        setYamlText(dslToYamlText(updated));
      }
    },
    [dsl, rfNodes, rfEdges],
  );

  const onConnect = useCallback(
    (conn: Connection) => {
      const next = addEdge(conn, rfEdges);
      setRfEdges(next);
      const updated = applyReactFlowToDsl(dsl, rfNodes, next);
      setDsl(updated);
      setYamlText(dslToYamlText(updated));
    },
    [dsl, rfNodes, rfEdges],
  );

  const selectedNode: WorkflowNode | null = useMemo(
    () => (selectedNodeId ? dsl.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [dsl.nodes, selectedNodeId],
  );

  const updateSelectedNode = (patch: Partial<WorkflowNode>) => {
    if (!selectedNodeId) return;
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      nodes: dsl.nodes.map((n) => (n.id === selectedNodeId ? { ...n, ...patch } : n)),
    };
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl);
  };

  const handleAddNode = (item: (typeof PALETTE_ITEMS)[number]) => {
    const idx = dsl.nodes.length + 1;
    const id = `${item.type.slice(0, 4)}_${idx}`;
    const nextNode: WorkflowNode = {
      id,
      type: item.type,
      label: item.label.replace(/^\+\s*/, ''),
      config: { ...item.defaultConfig },
      ui: { x: 80 + ((idx - 1) % 4) * 240, y: 120 + Math.floor((idx - 1) / 4) * 140 },
    };
    const nextDsl: WorkflowDslV1 = { ...dsl, nodes: [...dsl.nodes, nextNode] };
    setDsl(nextDsl);
    setSelectedNodeId(id);
    syncCanvasFromDsl(nextDsl);
  };

  const handleDeleteSelectedNode = () => {
    if (!selectedNodeId || dsl.nodes.length <= 1) return;
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      nodes: dsl.nodes.filter((n) => n.id !== selectedNodeId),
      edges: dsl.edges.filter((e) => e.from !== selectedNodeId && e.to !== selectedNodeId),
    };
    setSelectedNodeId(null);
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl);
  };

  const handleYamlEdit = (text: string) => {
    setYamlText(text);
    try {
      const parsed = yamlTextToDsl(text);
      setDsl(parsed);
      const { nodes, edges } = dslToReactFlow(parsed);
      setRfNodes(nodes);
      setRfEdges(edges);
      setYamlError('');
    } catch (err) {
      setYamlError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveWorkflow = async (publish: boolean) => {
    setBusy(true);
    setNotice('');
    try {
      const latestDsl = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
      const res = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.saveWorkflow', {
        definition: latestDsl,
        publish,
      });
      setActiveWorkflow(res.workflow);
      setDsl(res.workflow.definition);
      syncCanvasFromDsl(res.workflow.definition);
      setNotice(`已${publish ? '发布' : '保存草稿'} ${res.workflow.slug} v${res.workflow.version}`);
      await refreshAll();
    } catch (err) {
      setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunWorkflow = async () => {
    setBusy(true);
    setNotice('');
    try {
      const latestDsl = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
      const saved = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.saveWorkflow', {
        definition: latestDsl,
        publish: true,
      });
      setActiveWorkflow(saved.workflow);
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.startRun',
        {
          slugOrId: saved.workflow.id,
          inputs: { requirement: runInputText },
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
        },
      );
      setActiveRunDetail(detail);
      setTab('runs');
      setNotice(`已启动 SOP 运行 ${detail.run.id}（状态：${detail.run.status}）`);
      await refreshAll();
    } catch (err) {
      setNotice(`运行失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleGateAction = async (decision: HumanGateDecision) => {
    if (!activeRunDetail) return;
    setBusy(true);
    setNotice('');
    try {
      const next = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.resolveHumanGate',
        {
          runId: activeRunDetail.run.id,
          decision,
          ...(decision === 'reject_to_node' ? { targetNodeId: rejectTargetId } : {}),
          ...(gateComment.trim() ? { comment: gateComment.trim() } : {}),
        },
      );
      setActiveRunDetail(next);
      setGateComment('');
      setNotice(`人工关卡已处理（${decision}）→ 当前状态 ${next.run.status}`);
      await refreshAll();
    } catch (err) {
      setNotice(`关卡处理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleReplayNode = async (nodeId: string) => {
    if (!activeRunDetail) return;
    setBusy(true);
    setNotice('');
    try {
      const replayed = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.replayFromNode',
        {
          parentRunId: activeRunDetail.run.id,
          fromNodeId: nodeId,
        },
      );
      setActiveRunDetail(replayed);
      setNotice(`已从节点 ${nodeId} 分支重跑（新运行 ${replayed.run.id}，上游 $0 复用）`);
      await refreshAll();
    } catch (err) {
      setNotice(`Replay 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTeammate = async () => {
    setBusy(true);
    setNotice('');
    try {
      const saved = await invokeRpc<TeammateRecord>('identity-team.upsertTeammate', {
        slug: tmSlug.trim(),
        displayName: tmName.trim(),
        roleCategory: tmRole,
        personaPrompt: tmPrompt.trim(),
        defaultHarness: tmHarness,
        modelPolicy: {
          primaryRoute: tmRoute,
          fallbackRoutes: tmFallbacks
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        permissionMode: tmPerm,
      });
      setNotice(`已保存 AI 伙伴「${saved.displayName}」v${saved.version}`);
      await refreshAll();
    } catch (err) {
      setNotice(`保存伙伴失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBlueprint = async () => {
    setBusy(true);
    setNotice('');
    try {
      const members = bpMembersText
        .split(',')
        .map((chunk) => chunk.trim())
        .filter(Boolean)
        .map((chunk) => {
          const [slugPart, countRaw, wtRaw] = chunk.split(':').map((s) => s.trim());
          return {
            teammateSlug: slugPart || 'developer',
            count: Math.max(1, Number(countRaw || '1') || 1),
            worktreeMode: wtRaw === 'shared_root' ? 'shared_root' : 'isolated_worktree',
          };
        });
      const saved = await invokeRpc<TeamBlueprintRecord>('identity-team.upsertTeamBlueprint', {
        slug: bpSlug.trim(),
        name: bpName.trim(),
        ...(bpLeadSlug.trim() ? { leadTeammateSlug: bpLeadSlug.trim() } : {}),
        members,
      });
      setNotice(`已保存班底蓝图「${saved.name}」v${saved.version}`);
      await refreshAll();
    } catch (err) {
      setNotice(`保存班底失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSchedule = async () => {
    setBusy(true);
    setNotice('');
    try {
      const saved = await invokeRpc<ScheduleRecord>('knowledge-memory.scheduleUpsert', {
        name: schName.trim(),
        triggerKind: schTrigger,
        ...(schTrigger === 'cron' ? { cronExpr: schCron.trim() } : {}),
        ...(schTrigger === 'interval' ? { intervalSec: Math.max(60, Number(schIntervalSec) || 60) } : {}),
        ...(schTrigger === 'webhook' && schWebhookSecret.trim() ? { webhookSecret: schWebhookSecret.trim() } : {}),
        concurrencyPolicy: schPolicy,
        actionKind: schAction,
        actionConfig: {
          workflowSlug: schTargetSlug.trim(),
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
        },
      });
      setNotice(`已保存调度任务「${saved.name}」（${saved.id}）`);
      setSchWebhookSecret('');
      await refreshAll();
    } catch (err) {
      setNotice(`保存调度失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!connected) {
    return (
      <div className="rk-wf-shell">
        <div className="rk-sb-empty-hint" style={{ padding: 24 }}>
          请先连接本机 Solo Daemon 后使用 SOP 可视化编排、AI 伙伴与定时调度工作台。
        </div>
      </div>
    );
  }

  return (
    <div className="rk-wf-shell">
      {/* Top Sub-Navigation */}
      <div className="rk-wf-topbar">
        <div className="rk-capsules">
          <button
            type="button"
            className={tab === 'designer' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('designer')}
          >
            可视化编排画布 ({workflows.length})
          </button>
          <button
            type="button"
            className={tab === 'runs' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('runs')}
          >
            运行监控与打回 ({runs.length})
          </button>
          <button
            type="button"
            className={tab === 'teammates' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('teammates')}
          >
            AI 伙伴与班底 ({teammates.length} / {blueprints.length})
          </button>
          <button
            type="button"
            className={tab === 'scheduler' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('scheduler')}
          >
            定时与 Webhook ({schedules.length})
          </button>
        </div>
        {notice && <span className="rk-wf-notice rk-truncate">{notice}</span>}
      </div>

      {/* ================= TAB 1: VISUAL REACT FLOW DESIGNER <-> LOSSLESS YAML ================= */}
      {tab === 'designer' && (
        <div className="rk-wf-designer">
          {/* Left Saved SOPs + Node Palette */}
          <aside className="rk-wf-left-rail">
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>SOP 流水线</strong>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  const fresh = createStarterLoopForgeDsl(`sop-${Date.now().toString().slice(-4)}`, '新研发 SOP');
                  setActiveWorkflow(null);
                  setSelectedNodeId(null);
                  setDsl(fresh);
                  syncCanvasFromDsl(fresh);
                }}
              >
                + 新建
              </button>
            </div>
            <div className="rk-wf-list">
              {workflows.map((wf) => (
                <button
                  key={wf.id}
                  type="button"
                  className={`rk-wf-list-item${activeWorkflow?.id === wf.id ? ' active' : ''}`}
                  onClick={() => {
                    setActiveWorkflow(wf);
                    setSelectedNodeId(null);
                    setDsl(wf.definition);
                    syncCanvasFromDsl(wf.definition);
                  }}
                >
                  <div className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                    {wf.name}
                  </div>
                  <div className="rk-orca-worker-meta font-mono">
                    <span>{wf.slug}</span>
                    <span>v{wf.version}</span>
                    <span>{wf.status}</span>
                  </div>
                </button>
              ))}
              {workflows.length === 0 && (
                <div className="rk-sb-empty-hint">已加载 LoopForge 模板，点右侧「保存 / 发布」落库。</div>
              )}
            </div>

            <div className="rk-section-label" style={{ marginTop: 8 }}>
              添加节点到画布
            </div>
            <div className="rk-wf-palette">
              {PALETTE_ITEMS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="rk-btn-outline"
                  style={{ justifyContent: 'flex-start' }}
                  onClick={() => handleAddNode(item)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </aside>

          {/* Center React Flow Interactive Canvas + Split YAML Editor */}
          <div className="rk-wf-canvas-col">
            <div className="rk-wf-toolbar">
              <input
                className="rk-field font-mono"
                style={{ width: 170 }}
                value={dsl.metadata.slug}
                onChange={(e) => {
                  const next = { ...dsl, metadata: { ...dsl.metadata, slug: e.target.value } };
                  setDsl(next);
                  setYamlText(dslToYamlText(next));
                }}
                placeholder="slug"
              />
              <input
                className="rk-field"
                style={{ width: 180 }}
                value={dsl.metadata.name ?? ''}
                onChange={(e) => {
                  const next = { ...dsl, metadata: { ...dsl.metadata, name: e.target.value } };
                  setDsl(next);
                  setYamlText(dslToYamlText(next));
                }}
                placeholder="SOP 名称"
              />
              <input
                className="rk-field"
                style={{ flex: 1, minWidth: 160 }}
                value={runInputText}
                onChange={(e) => setRunInputText(e.target.value)}
                placeholder="运行入参 requirement…"
              />
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowYamlPane((v) => !v)}>
                {showYamlPane ? '隐藏 YAML' : 'YAML 双向编辑'}
              </button>
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(false)}>
                存草稿
              </button>
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(true)}>
                发布
              </button>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleRunWorkflow()}>
                ▶ 运行 SOP
              </button>
            </div>

            <div className="rk-wf-canvas-split">
              <div className="rk-wf-flow-wrap">
                <ReactFlow
                  nodes={rfNodes}
                  edges={rfEdges}
                  nodeTypes={NODE_TYPES}
                  onNodesChange={onNodesChange}
                  onNodeDragStop={onNodeDragStop}
                  onEdgesChange={onEdgesChange}
                  onConnect={onConnect}
                  onNodeClick={(_ev, node) => setSelectedNodeId(node.id)}
                  onPaneClick={() => setSelectedNodeId(null)}
                  fitView
                >
                  <Background gap={18} size={1} />
                  <Controls />
                </ReactFlow>
              </div>

              {showYamlPane && (
                <div className="rk-wf-yaml-pane">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12 }}>YAML 双向无损真源 (UX-04)</strong>
                    {yamlError ? (
                      <span className="rk-pill-warn">校验未通过</span>
                    ) : (
                      <span className="rk-pill-ok">已同步</span>
                    )}
                  </div>
                  <textarea
                    className="rk-wf-yaml-editor font-mono"
                    value={yamlText}
                    onChange={(e) => handleYamlEdit(e.target.value)}
                    spellCheck={false}
                  />
                  {yamlError && <div className="rk-orca-error-banner">{yamlError}</div>}
                </div>
              )}
            </div>
          </div>

          {/* Right Selected Node Property Inspector */}
          {selectedNode && (
            <aside className="rk-wf-inspector">
              <div className="rk-approval-head">
                <strong style={{ fontSize: 12.5 }}>节点属性 · {selectedNode.id}</strong>
                <button type="button" className="rk-btn-danger" onClick={handleDeleteSelectedNode}>
                  删除
                </button>
              </div>
              <label className="rk-wf-field-label">
                <span>显示名称</span>
                <input
                  className="rk-field"
                  value={selectedNode.label ?? ''}
                  onChange={(e) => updateSelectedNode({ label: e.target.value })}
                />
              </label>

              {selectedNode.type === 'teammate_agent' && (
                <>
                  <label className="rk-wf-field-label">
                    <span>绑定 AI 伙伴（Teammate）</span>
                    <select
                      className="rk-field"
                      value={String(selectedNode.config.teammateSlug ?? '')}
                      onChange={(e) =>
                        updateSelectedNode({ config: { ...selectedNode.config, teammateSlug: e.target.value || undefined } })
                      }
                    >
                      <option value="">默认 Pi 引擎</option>
                      {teammates.map((t) => (
                        <option key={t.id} value={t.slug}>
                          {t.displayName} (@{t.slug})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="rk-wf-field-label">
                    <span>Prompt 模板（支持 {`{{ inputs.* }} / {{ nodes.*.output.* }}`}）</span>
                    <textarea
                      className="rk-field"
                      rows={4}
                      value={String(selectedNode.config.prompt ?? '')}
                      onChange={(e) => updateSelectedNode({ config: { ...selectedNode.config, prompt: e.target.value } })}
                    />
                  </label>
                  <label className="rk-wf-field-label">
                    <span>归档为项目资产文件名（可选）</span>
                    <input
                      className="rk-field font-mono"
                      placeholder="例如 design-spec.md"
                      value={String(selectedNode.config.saveAsAssetName ?? '')}
                      onChange={(e) =>
                        updateSelectedNode({
                          config: { ...selectedNode.config, saveAsAssetName: e.target.value || undefined },
                        })
                      }
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'orca_team' && (
                <>
                  <label className="rk-wf-field-label">
                    <span>绑定班底蓝图（TeamBlueprint）</span>
                    <select
                      className="rk-field"
                      value={String(selectedNode.config.teamBlueprintSlug ?? '')}
                      onChange={(e) =>
                        updateSelectedNode({
                          config: { ...selectedNode.config, teamBlueprintSlug: e.target.value || undefined },
                        })
                      }
                    >
                      <option value="">默认 Pi Worker</option>
                      {blueprints.map((bp) => (
                        <option key={bp.id} value={bp.slug}>
                          {bp.name} ({bp.slug})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="rk-wf-field-label">
                    <span>小队协作目标</span>
                    <textarea
                      className="rk-field"
                      rows={3}
                      value={String(selectedNode.config.goal ?? '')}
                      onChange={(e) => updateSelectedNode({ config: { ...selectedNode.config, goal: e.target.value } })}
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'deterministic' && (
                <>
                  <label className="rk-wf-field-label">
                    <span>动作类型</span>
                    <select
                      className="rk-field"
                      value={String(selectedNode.config.kind ?? 'script')}
                      onChange={(e) => updateSelectedNode({ config: { ...selectedNode.config, kind: e.target.value } })}
                    >
                      <option value="script">script（退出码非 0 即卡关）</option>
                      <option value="preview_extract">preview_extract（提取 HTML 直通应用沙箱）</option>
                      <option value="asset_put">asset_put（写入项目资产）</option>
                      <option value="http">http（确定性接口调用）</option>
                    </select>
                  </label>
                  {(selectedNode.config.kind ?? 'script') === 'script' && (
                    <label className="rk-wf-field-label">
                      <span>Shell 命令</span>
                      <textarea
                        className="rk-field font-mono"
                        rows={3}
                        value={String(selectedNode.config.command ?? '')}
                        onChange={(e) => updateSelectedNode({ config: { ...selectedNode.config, command: e.target.value } })}
                      />
                    </label>
                  )}
                  {selectedNode.config.kind === 'preview_extract' && (
                    <label className="rk-wf-field-label">
                      <span>Preview HTML</span>
                      <textarea
                        className="rk-field font-mono"
                        rows={4}
                        value={String(selectedNode.config.htmlContent ?? '')}
                        onChange={(e) =>
                          updateSelectedNode({ config: { ...selectedNode.config, htmlContent: e.target.value } })
                        }
                      />
                    </label>
                  )}
                </>
              )}

              {selectedNode.type === 'human_gate' && (
                <label className="rk-wf-field-label">
                  <span>审阅模式</span>
                  <select
                    className="rk-field"
                    value={String(selectedNode.config.mode ?? 'diff_review')}
                    onChange={(e) => updateSelectedNode({ config: { ...selectedNode.config, mode: e.target.value } })}
                  >
                    <option value="diff_review">diff_review（代码与预览审阅）</option>
                    <option value="approve_reject">approve_reject（通过/打回）</option>
                    <option value="form_input">form_input（表单补充）</option>
                  </select>
                </label>
              )}
            </aside>
          )}
        </div>
      )}

      {/* ================= TAB 2: LIVE RUNS, HUMAN GATE REJECT-TO-NODE & REPLAY ================= */}
      {tab === 'runs' && (
        <div className="rk-wf-runs-layout">
          <aside className="rk-wf-left-rail">
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>运行记录 ({runs.length})</strong>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => void refreshAll()}>
                刷新
              </button>
            </div>
            <div className="rk-wf-list">
              {runs.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={`rk-wf-list-item${activeRunDetail?.run.id === r.id ? ' active' : ''}`}
                  onClick={() => void loadRunDetail(r.id)}
                >
                  <div className="rk-approval-head">
                    <span className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                      {r.workflowSlug} v{r.workflowVersion}
                    </span>
                    <span className={r.status === 'failed' || r.status === 'waiting_human' ? 'rk-pill-warn' : 'rk-pill-ok'}>
                      {STEP_STATUS_LABELS[r.status] ?? r.status}
                    </span>
                  </div>
                  <div className="rk-orca-worker-meta font-mono tabular-nums">
                    <span>{r.id.slice(-8)}</span>
                    <span>${microsToUsd(r.spentMicros).toFixed(4)}</span>
                    {r.parentRunId && <span>Replay</span>}
                  </div>
                </button>
              ))}
              {runs.length === 0 && <div className="rk-sb-empty-hint">暂无运行记录，请先在画布中运行一条 SOP。</div>}
            </div>
          </aside>

          <div className="rk-wf-run-detail">
            {activeRunDetail ? (
              <>
                <div className="rk-flat-card">
                  <div className="rk-approval-head">
                    <div>
                      <strong>
                        {activeRunDetail.run.workflowSlug} v{activeRunDetail.run.workflowVersion}
                      </strong>
                      <span className="rk-pill font-mono" style={{ marginLeft: 8 }}>
                        {activeRunDetail.run.id}
                      </span>
                    </div>
                    <div className="rk-capsules">
                      {onBorrowWorkspace && (
                        <button
                          type="button"
                          className="rk-btn-outline"
                          onClick={() => onBorrowWorkspace(activeRunDetail.run.workingDir, activeRunDetail.run.id)}
                        >
                          借用工作区微调
                        </button>
                      )}
                      {(activeRunDetail.run.status === 'failed' || activeRunDetail.run.status === 'cancelled') && (
                        <button
                          type="button"
                          className="rk-btn-solid"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              const next = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
                                'workflow-orchestrator.resumeRun',
                                { runId: activeRunDetail.run.id, recoverCancelledSiblings: true },
                              );
                              setActiveRunDetail(next);
                              await refreshAll();
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          断点续跑
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="rk-orca-worker-meta font-mono tabular-nums">
                    <span>状态: {activeRunDetail.run.status}</span>
                    <span>花费: ${microsToUsd(activeRunDetail.run.spentMicros).toFixed(4)}</span>
                    <span>工作区: {activeRunDetail.run.workingDir}</span>
                    {activeRunDetail.run.parentRunId && <span>父运行: {activeRunDetail.run.parentRunId}</span>}
                  </div>
                  {activeRunDetail.run.error && <div className="rk-orca-error-banner">{activeRunDetail.run.error}</div>}
                  {activeRunDetail.run.previewUrls.length > 0 && (
                    <div className="rk-capsules">
                      <span className="rk-section-label" style={{ margin: 0 }}>
                        Preview 产物直通沙箱：
                      </span>
                      {activeRunDetail.run.previewUrls.map((url) => (
                        <button
                          key={url}
                          type="button"
                          className="rk-btn-outline font-mono"
                          onClick={() => (onOpenPreviewUrl ? onOpenPreviewUrl(url) : window.open(url, '_blank', 'noopener'))}
                        >
                          打开预览 ↗
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Human Gate Approve / Reject-to-Node Card (LoopForge signature!) */}
                {activeRunDetail.run.status === 'waiting_human' && (
                  <div className="rk-flat-card">
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 13 }}>
                        人工审阅关卡 · {activeRunDetail.run.pendingGateNodeId ?? '预算追加确认'}
                      </strong>
                      <span className="rk-pill-warn">等待裁决</span>
                    </div>
                    <textarea
                      className="rk-field"
                      rows={2}
                      placeholder="审批备注或打回返工意见…"
                      value={gateComment}
                      onChange={(e) => setGateComment(e.target.value)}
                    />
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-btn-solid"
                        disabled={busy}
                        onClick={() => void handleGateAction('approve')}
                      >
                        审批通过
                      </button>
                      <select
                        className="rk-field"
                        style={{ width: 180 }}
                        value={rejectTargetId}
                        onChange={(e) => setRejectTargetId(e.target.value)}
                      >
                        {activeRunDetail.run.definitionSnapshot.nodes
                          .filter((n) => n.id !== activeRunDetail.run.pendingGateNodeId)
                          .map((n) => (
                            <option key={n.id} value={n.id}>
                              打回至：{n.label ?? n.id}
                            </option>
                          ))}
                      </select>
                      <button
                        type="button"
                        className="rk-btn-outline"
                        disabled={busy || !rejectTargetId}
                        onClick={() => void handleGateAction('reject_to_node')}
                      >
                        打回返工（保留工作区）
                      </button>
                      <button
                        type="button"
                        className="rk-btn-danger"
                        disabled={busy}
                        onClick={() => void handleGateAction('reject_fail')}
                      >
                        拒绝终止
                      </button>
                    </div>
                  </div>
                )}

                {/* Step Checkpoints + $0 Replay-from-Node */}
                <div className="rk-section-label">节点检查点时间线 ({activeRunDetail.steps.length})</div>
                <div className="rk-rp-stack">
                  {activeRunDetail.steps.map((s) => (
                    <div key={s.id} className="rk-flat-card">
                      <div className="rk-approval-head">
                        <div className="rk-capsules">
                          <strong>{s.nodeId}</strong>
                          <span className="rk-pill">{NODE_TYPE_LABELS[s.nodeType]}</span>
                          <span className={s.status === 'failed' || s.status === 'waiting_human' ? 'rk-pill-warn' : 'rk-pill-ok'}>
                            {STEP_STATUS_LABELS[s.status] ?? s.status}
                          </span>
                          <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                            attempt {s.attempt} · ${microsToUsd(s.costMicros).toFixed(4)}
                            {s.reusedFromStepId ? ' (复用 Checkpoint $0)' : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          disabled={busy}
                          onClick={() => void handleReplayNode(s.nodeId)}
                        >
                          从此重跑 ($0 复用上游)
                        </button>
                      </div>
                      {s.error && <div className="rk-orca-error-banner">{s.error}</div>}
                      {s.output !== undefined && (
                        <pre className="rk-diff-pre font-mono" style={{ maxHeight: 140 }}>
                          {typeof s.output === 'string' ? s.output : JSON.stringify(s.output, null, 2)}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="rk-sb-empty-hint" style={{ padding: 24 }}>
                从左侧选择一条运行记录查看各节点检查点、Preview 预览与打回/Replay 控制。
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= TAB 3: AI DIGITAL TEAMMATES & BLUEPRINTS (B2-02) ================= */}
      {tab === 'teammates' && (
        <div className="rk-wf-two-col">
          <div className="rk-rp-stack">
            <div className="rk-flat-card">
              <strong style={{ fontSize: 13 }}>创建 / 更新 AI 数字伙伴（Teammate）</strong>
              <div className="rk-form-row">
                <input className="rk-field font-mono" placeholder="slug (如 tech-lead)" value={tmSlug} onChange={(e) => setTmSlug(e.target.value)} />
                <input className="rk-field" placeholder="展示名称" value={tmName} onChange={(e) => setTmName(e.target.value)} />
              </div>
              <div className="rk-form-row">
                <select className="rk-field" value={tmRole} onChange={(e) => setTmRole(e.target.value as TeammateRoleCategory)}>
                  <option value="lead">lead（架构统筹）</option>
                  <option value="developer">developer（开发）</option>
                  <option value="reviewer">reviewer（审查）</option>
                  <option value="tester">tester（测试）</option>
                  <option value="analyst">analyst（分析）</option>
                  <option value="cua">cua（视觉验收）</option>
                  <option value="custom">custom（自定义）</option>
                </select>
                <select className="rk-field" value={tmHarness} onChange={(e) => setTmHarness(e.target.value as RuntimeKind)}>
                  <option value="pi">Pi（默认）</option>
                  <option value="claude-code">Claude Code</option>
                  <option value="codex">Codex</option>
                  <option value="opencode">OpenCode</option>
                </select>
              </div>
              <div className="rk-form-row">
                <select className="rk-field" value={tmRoute} onChange={(e) => setTmRoute(e.target.value)}>
                  {availableGroups.map((g) => (
                    <option key={g} value={g}>
                      主路由：{g}
                    </option>
                  ))}
                </select>
                <input
                  className="rk-field font-mono"
                  placeholder="降级链 (逗号分隔, 如 fast)"
                  value={tmFallbacks}
                  onChange={(e) => setTmFallbacks(e.target.value)}
                />
                <select className="rk-field" value={tmPerm} onChange={(e) => setTmPerm(e.target.value as PermissionMode)}>
                  <option value="workspace-write">workspace-write</option>
                  <option value="read-only">read-only</option>
                  <option value="full-access">full-access</option>
                </select>
              </div>
              <textarea
                className="rk-field"
                rows={3}
                placeholder="伙伴人设与职责 Prompt…"
                value={tmPrompt}
                onChange={(e) => setTmPrompt(e.target.value)}
              />
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveTeammate()}>
                保存伙伴版本
              </button>
            </div>

            <div className="rk-section-label">已注册 AI 伙伴 ({teammates.length})</div>
            {teammates.map((t) => (
              <div key={t.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <div>
                    <strong>{t.displayName}</strong>{' '}
                    <span className="rk-pill font-mono">@{t.slug} v{t.version}</span>
                  </div>
                  <div className="rk-capsules">
                    {onStartChatWithTeammate && (
                      <button type="button" className="rk-btn-outline" onClick={() => onStartChatWithTeammate(t)}>
                        1v1 对话
                      </button>
                    )}
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={async () => {
                        await invokeRpc('identity-team.deleteTeammate', { slugOrId: t.slug });
                        await refreshAll();
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div className="rk-orca-worker-meta font-mono">
                  <span>{t.roleCategory}</span>
                  <span>{t.defaultHarness}/{t.modelPolicy.primaryRoute}</span>
                  {t.modelPolicy.fallbackRoutes.length > 0 && <span>降级: {t.modelPolicy.fallbackRoutes.join('→')}</span>}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t.personaPrompt}</div>
              </div>
            ))}
          </div>

          <div className="rk-rp-stack">
            <div className="rk-flat-card">
              <strong style={{ fontSize: 13 }}>创建 / 更新班底蓝图（TeamBlueprint）</strong>
              <div className="rk-form-row">
                <input className="rk-field font-mono" placeholder="slug" value={bpSlug} onChange={(e) => setBpSlug(e.target.value)} />
                <input className="rk-field" placeholder="班底名称" value={bpName} onChange={(e) => setBpName(e.target.value)} />
              </div>
              <input
                className="rk-field font-mono"
                placeholder="Lead 伙伴 slug（可选）"
                value={bpLeadSlug}
                onChange={(e) => setBpLeadSlug(e.target.value)}
              />
              <input
                className="rk-field font-mono"
                placeholder="成员配置：slug:数量:worktreeMode（逗号分隔）"
                value={bpMembersText}
                onChange={(e) => setBpMembersText(e.target.value)}
              />
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveBlueprint()}>
                保存班底蓝图
              </button>
            </div>

            <div className="rk-section-label">可复用班底蓝图 ({blueprints.length})</div>
            {blueprints.map((bp) => (
              <div key={bp.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <div>
                    <strong>{bp.name}</strong>{' '}
                    <span className="rk-pill font-mono">{bp.slug} v{bp.version}</span>
                  </div>
                  <div className="rk-capsules">
                    {onLaunchBlueprintInOrca && (
                      <button type="button" className="rk-btn-solid" onClick={() => onLaunchBlueprintInOrca(bp)}>
                        一键拉起 Orca
                      </button>
                    )}
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={async () => {
                        await invokeRpc('identity-team.deleteTeamBlueprint', { slugOrId: bp.slug });
                        await refreshAll();
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div className="rk-orca-worker-meta font-mono">
                  {bp.members.map((m, idx) => (
                    <span key={idx} className="rk-pill">
                      {m.teammateSlug} ×{m.count} ({m.worktreeMode ?? 'isolated_worktree'})
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ================= TAB 4: SCHEDULER & WEBHOOK TRIGGERS (B2-03) ================= */}
      {tab === 'scheduler' && (
        <div className="rk-wf-two-col">
          <div className="rk-rp-stack">
            <div className="rk-flat-card">
              <strong style={{ fontSize: 13 }}>新建定时调度 / Webhook 触发器</strong>
              <input className="rk-field" placeholder="调度名称" value={schName} onChange={(e) => setSchName(e.target.value)} />
              <div className="rk-form-row">
                <select className="rk-field" value={schTrigger} onChange={(e) => setSchTrigger(e.target.value as ScheduleTriggerKind)}>
                  <option value="cron">Cron 定时</option>
                  <option value="interval">固定间隔（秒）</option>
                  <option value="webhook">Webhook（HMAC-SHA256）</option>
                  <option value="domain_event">领域事件触发</option>
                </select>
                <select className="rk-field" value={schPolicy} onChange={(e) => setSchPolicy(e.target.value as ScheduleConcurrencyPolicy)}>
                  <option value="skip">防重入：skip（跳过重叠）</option>
                  <option value="queue">防重入：queue（排队）</option>
                  <option value="replace">防重入：replace（替换旧跑）</option>
                </select>
              </div>
              {schTrigger === 'cron' && (
                <input className="rk-field font-mono" placeholder="5 字段 Cron (如 0 9 * * 1-5)" value={schCron} onChange={(e) => setSchCron(e.target.value)} />
              )}
              {schTrigger === 'interval' && (
                <input className="rk-field font-mono tabular-nums" placeholder="间隔秒数 (≥60)" value={schIntervalSec} onChange={(e) => setSchIntervalSec(e.target.value)} />
              )}
              {schTrigger === 'webhook' && (
                <input
                  className="rk-field font-mono"
                  type="password"
                  placeholder="Webhook HMAC Signing Secret（加密存储）"
                  value={schWebhookSecret}
                  onChange={(e) => setSchWebhookSecret(e.target.value)}
                />
              )}
              <div className="rk-form-row">
                <select className="rk-field" value={schAction} onChange={(e) => setSchAction(e.target.value as ScheduleActionKind)}>
                  <option value="run_workflow">触发 SOP（run_workflow）</option>
                  <option value="create_session">创建单会话（create_session）</option>
                </select>
                <input
                  className="rk-field font-mono"
                  placeholder="目标 workflowSlug"
                  value={schTargetSlug}
                  onChange={(e) => setSchTargetSlug(e.target.value)}
                />
              </div>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveSchedule()}>
                保存调度规则
              </button>
            </div>

            <div className="rk-section-label">已配置调度 ({schedules.length})</div>
            {schedules.map((s) => (
              <div key={s.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <div>
                    <strong>{s.name}</strong>{' '}
                    <span className={s.enabled ? 'rk-pill-ok' : 'rk-pill'}>{s.enabled ? '启用' : '已停用'}</span>
                  </div>
                  <div className="rk-capsules">
                    <button
                      type="button"
                      className="rk-btn-outline"
                      onClick={async () => {
                        await invokeRpc('knowledge-memory.scheduleTriggerManual', { scheduleId: s.id });
                        await refreshAll();
                      }}
                    >
                      立即试跑
                    </button>
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={async () => {
                        await invokeRpc('knowledge-memory.scheduleToggle', { scheduleId: s.id, enabled: !s.enabled });
                        await refreshAll();
                      }}
                    >
                      {s.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={async () => {
                        await invokeRpc('knowledge-memory.scheduleDelete', { scheduleId: s.id });
                        await refreshAll();
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div className="rk-orca-worker-meta font-mono">
                  <span>{s.triggerKind}</span>
                  {s.cronExpr && <span>{s.cronExpr}</span>}
                  {s.triggerKind === 'webhook' && <span>POST /hooks/schedule/{s.id}</span>}
                  <span>→ {s.actionKind}</span>
                </div>
              </div>
            ))}
          </div>

          <div className="rk-rp-stack">
            <div className="rk-section-label">触发审计与幂等记录 ({scheduleRuns.length})</div>
            {scheduleRuns.map((sr) => (
              <div key={sr.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <span className="font-mono" style={{ fontSize: 11.5 }}>{sr.fireKey}</span>
                  <span className={sr.status === 'failed' ? 'rk-pill-warn' : 'rk-pill-ok'}>{sr.status}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {sr.error || sr.resultSummary || sr.triggerSource}
                </div>
              </div>
            ))}
            {scheduleRuns.length === 0 && <div className="rk-sb-empty-hint">暂无调度触发记录。</div>}
          </div>
        </div>
      )}
    </div>
  );
}
