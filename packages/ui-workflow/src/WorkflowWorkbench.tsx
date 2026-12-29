import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  type ProjectTeammateBinding,
  type RuntimeKind,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTriggerKind,
  type TeamBlueprintRecord,
  type TeammateKind,
  type TeammateRecord,
  type TeammateRoleCategory,
  type TeammateWorktreeMode,
  type WorkflowDraftProposal,
  type WorkflowDslV1,
  type WorkflowNode,
  type WorkflowNodeContextMode,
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
  projectName?: string;
  modelGroups: string[];
  activeTabOverride?: WorkflowWorkbenchTab;
  onTabChange?: (tab: WorkflowWorkbenchTab) => void;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  subscribeWorkflowRun?: (runId: string, onEvent: (ev: StreamEventMessage) => void) => () => void;
  subscribeSession?: (sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onBorrowWorkspace?: (workingDir: string, runId: string) => void;
  onStartChatWithTeammate?: (teammate: TeammateRecord) => void;
  onLaunchBlueprintInOrca?: (blueprint: TeamBlueprintRecord) => void;
  onOpenPreviewUrl?: (url: string) => void;
}

interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'proposal';
  text: string;
  proposal?: WorkflowDraftProposal;
}

interface ProjectTeammateEntry {
  binding: ProjectTeammateBinding;
  teammate: TeammateRecord;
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
  {
    type: 'teammate_agent',
    label: '+ 通用 AI 节点',
    defaultConfig: { prompt: '请处理输入：{{ inputs.requirement }}', contextMode: 'resume_on_rework' },
  },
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
    projectName,
    modelGroups,
    activeTabOverride,
    onTabChange,
    invokeRpc,
    subscribeWorkflowRun,
    subscribeSession,
    onBorrowWorkspace,
    onStartChatWithTeammate,
    onLaunchBlueprintInOrca,
    onOpenPreviewUrl,
  } = props;

  const availableGroups = modelGroups.length > 0 ? modelGroups : ['standard', 'fast', 'expert'];

  const [internalTab, setInternalTab] = useState<WorkflowWorkbenchTab>(activeTabOverride ?? 'designer');
  const tab = activeTabOverride ?? internalTab;
  const setTab = useCallback(
    (next: WorkflowWorkbenchTab) => {
      setInternalTab(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Workflows & Designer state
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowRecord | null>(null);
  const [dsl, setDsl] = useState<WorkflowDslV1>(() => createStarterLoopForgeDsl());
  const [dslUndoStack, setDslUndoStack] = useState<WorkflowDslV1[]>([]);
  const [yamlText, setYamlText] = useState<string>(() => dslToYamlText(createStarterLoopForgeDsl()));
  const [yamlError, setYamlError] = useState('');
  const [showYamlPane, setShowYamlPane] = useState(false);
  const [rightPane, setRightPane] = useState<'copilot' | 'inspector' | null>('copilot');
  const [rfNodes, setRfNodes] = useState<Array<RfNode<WorkflowCanvasNodeData>>>(() => dslToReactFlow(createStarterLoopForgeDsl()).nodes);
  const [rfEdges, setRfEdges] = useState<RfEdge[]>(() => dslToReactFlow(createStarterLoopForgeDsl()).edges);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [runInputText, setRunInputText] = useState('实现核心功能并通过单测验收');
  const [lastTestRun, setLastTestRun] = useState<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] } | null>(null);
  const [testRunning, setTestRunning] = useState(false);

  // Flow Copilot right-pane chat state (B2.5)
  const [copilotSessionId, setCopilotSessionId] = useState<string>('');
  const [copilotMessages, setCopilotMessages] = useState<CopilotMessage[]>([]);
  const [copilotInput, setCopilotInput] = useState('');
  const [copilotStreaming, setCopilotStreaming] = useState('');
  const [copilotActiveTools, setCopilotActiveTools] = useState<string[]>([]);
  const [copilotSending, setCopilotSending] = useState(false);
  const copilotEndRef = useRef<HTMLDivElement | null>(null);
  const dslRef = useRef(dsl);
  dslRef.current = dsl;
  const seenProposalIdsRef = useRef<Set<string>>(new Set());

  // Runs state
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [activeRunDetail, setActiveRunDetail] = useState<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] } | null>(
    null,
  );
  const [gateComment, setGateComment] = useState('');
  const [rejectTargetId, setRejectTargetId] = useState('');

  // Teammates (AI + Human) & Project Bindings & TeamBlueprints state
  const [teammates, setTeammates] = useState<TeammateRecord[]>([]);
  const [projectTeammates, setProjectTeammates] = useState<ProjectTeammateEntry[]>([]);
  const [blueprints, setBlueprints] = useState<TeamBlueprintRecord[]>([]);
  const [tmKind, setTmKind] = useState<TeammateKind>('ai');
  const [tmSlug, setTmSlug] = useState('tech-lead');
  const [tmName, setTmName] = useState('技术架构伙伴');
  const [tmRole, setTmRole] = useState<TeammateRoleCategory>('lead');
  const [tmHarness, setTmHarness] = useState<RuntimeKind>('pi');
  const [tmRoute, setTmRoute] = useState(availableGroups[0] ?? 'standard');
  const [tmFallbacks, setTmFallbacks] = useState('fast');
  const [tmPerm, setTmPerm] = useState<PermissionMode>('workspace-write');
  const [tmWorktreeMode, setTmWorktreeMode] = useState<TeammateWorktreeMode>('isolated_worktree');
  const [tmWikiPaths, setTmWikiPaths] = useState('wiki/**');
  const [tmBoundSkills, setTmBoundSkills] = useState('');
  const [tmPrompt, setTmPrompt] = useState('你是一名严谨的全栈研发伙伴，输出清晰可验证的技术方案与最小改动代码，并同步更新项目 Wiki。');
  const [tmHumanTitle, setTmHumanTitle] = useState('架构审批人');
  const [tmHumanEmail, setTmHumanEmail] = useState('');
  const [tmHumanChannel, setTmHumanChannel] = useState<'inbox' | 'im' | 'email'>('inbox');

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
    const [wfs, rns, tms, projTms, bps, schs, schRns] = await Promise.all([
      invokeRpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', {
        ...(projectId ? { projectId, includeGlobal: true } : {}),
      }).catch(() => []),
      invokeRpc<WorkflowRunRecord[]>('workflow-orchestrator.listRuns', {
        ...(projectId ? { projectId } : {}),
        limit: 30,
      }).catch(() => []),
      invokeRpc<TeammateRecord[]>('identity-team.listTeammates').catch(() => []),
      projectId
        ? invokeRpc<ProjectTeammateEntry[]>('identity-team.listProjectTeammates', { projectId }).catch(() => [])
        : Promise.resolve([]),
      invokeRpc<TeamBlueprintRecord[]>('identity-team.listTeamBlueprints').catch(() => []),
      invokeRpc<ScheduleRecord[]>('knowledge-memory.scheduleList').catch(() => []),
      invokeRpc<ScheduleRunRecord[]>('knowledge-memory.scheduleListRuns', { limit: 30 }).catch(() => []),
    ]);
    setWorkflows(wfs);
    setRuns(rns);
    setTeammates(tms);
    setProjectTeammates(projTms);
    setBlueprints(bps);
    setSchedules(schs);
    setScheduleRuns(schRns);
  }, [connected, invokeRpc, projectId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Reset Copilot session when switching projects
  useEffect(() => {
    setCopilotSessionId('');
    setCopilotMessages([]);
    setCopilotStreaming('');
    setCopilotActiveTools([]);
    setLastTestRun(null);
    seenProposalIdsRef.current.clear();
  }, [projectId]);

  // Auto-scroll copilot chat
  useEffect(() => {
    copilotEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [copilotMessages.length, copilotStreaming]);

  // Subscribe to Flow Copilot session stream (including real-time workflow.draft.proposed updates!)
  useEffect(() => {
    if (!connected || !subscribeSession || !copilotSessionId) return;
    return subscribeSession(copilotSessionId, 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as { type?: string; text?: string; toolName?: string };
        if (chunk.type === 'assistant.text.delta' && chunk.text) {
          setCopilotStreaming((prev) => prev + chunk.text);
        } else if (chunk.type === 'tool.call.started' && chunk.toolName) {
          setCopilotActiveTools((prev) => (prev.includes(chunk.toolName!) ? prev : [...prev, chunk.toolName!]));
        } else if (chunk.type === 'tool.call.completed' && chunk.toolName) {
          setCopilotActiveTools((prev) => prev.filter((t) => t !== chunk.toolName));
        } else if (chunk.type === 'turn.completed' || chunk.type === 'turn.failed' || chunk.type === 'turn.interrupted') {
          setCopilotSending(false);
          setCopilotActiveTools([]);
          setCopilotStreaming('');
        }
        return;
      }
      if (ev.topic === 'workflow.draft.proposed') {
        const proposal = ev.data as WorkflowDraftProposal;
        if (!proposal?.proposalId || seenProposalIdsRef.current.has(proposal.proposalId)) return;
        seenProposalIdsRef.current.add(proposal.proposalId);
        setDslUndoStack((prev) => [...prev.slice(-9), dslRef.current]);
        setDsl(proposal.dsl);
        syncCanvasFromDsl(proposal.dsl);
        setLastTestRun(null);
        setNotice(`编排助手已更新画布：${proposal.summary}`);
        setCopilotMessages((prev) => [
          ...prev,
          {
            id: `prop_${proposal.proposalId}`,
            role: 'proposal',
            text: proposal.summary,
            proposal,
          },
        ]);
        void refreshAll();
        return;
      }
      if (ev.topic === 'session.event.appended') {
        const data = ev.data as { role?: string; text?: string; error?: string };
        let text = (data.text || data.error || '').trim();
        if (!text) return;
        const role = data.role === 'user' ? 'user' : data.role === 'assistant' ? 'assistant' : 'system';
        if (role === 'user' && text.includes('[用户指令]\n')) {
          text = text.slice(text.indexOf('[用户指令]\n') + '[用户指令]\n'.length).trim();
        }
        setCopilotStreaming('');
        setCopilotMessages((prev) => {
          const id = `ev_${ev.seq ?? Date.now()}`;
          if (prev.some((m) => m.id === id)) return prev;
          // Replace optimistic local user bubble instead of duplicating it once persisted
          if (role === 'user') {
            const dupIdx = prev.findIndex((m) => m.id.startsWith('local_u_') && m.text === text);
            if (dupIdx >= 0) {
              const next = [...prev];
              next[dupIdx] = { id, role, text };
              return next;
            }
          }
          return [...prev, { id, role, text }];
        });
      }
    });
  }, [connected, subscribeSession, copilotSessionId, syncCanvasFromDsl, refreshAll]);

  const loadRunDetail = useCallback(
    async (runId: string) => {
      if (!connected) return;
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.getRun',
        { runId },
      );
      setActiveRunDetail(detail);
      if (detail.run.isTestRun) {
        setLastTestRun(detail);
      }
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

  const onNodesChange: OnNodesChange<RfNode<WorkflowCanvasNodeData>> = useCallback((changes) => {
    setRfNodes((prev) => changes.applyTo(prev));
  }, []);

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

  const boundTeammateSlugSet = useMemo(
    () => new Set(projectTeammates.map((p) => p.teammate.slug)),
    [projectTeammates],
  );

  const aiTeammates = useMemo(() => teammates.filter((t) => (t.kind ?? 'ai') === 'ai'), [teammates]);
  const humanTeammates = useMemo(() => teammates.filter((t) => t.kind === 'human'), [teammates]);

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
      ui: { x: 80 + ((idx - 1) % 4) * 260, y: 120 + Math.floor((idx - 1) / 4) * 145 },
    };
    const nextDsl: WorkflowDslV1 = { ...dsl, nodes: [...dsl.nodes, nextNode] };
    setDslUndoStack((prev) => [...prev.slice(-9), dsl]);
    setDsl(nextDsl);
    setSelectedNodeId(id);
    setRightPane('inspector');
    syncCanvasFromDsl(nextDsl);
  };

  /** Add an existing AI or Human teammate directly onto the canvas as a functional/approval node (Reuse-First). */
  const handleAddTeammateNode = async (tm: TeammateRecord) => {
    const idx = dsl.nodes.length + 1;
    const safeSlug = tm.slug.replace(/[^a-zA-Z0-9_]/g, '_');
    const id = `${safeSlug.slice(0, 18)}_${idx}`;
    const isHuman = tm.kind === 'human';
    const nextNode: WorkflowNode = isHuman
      ? {
          id,
          type: 'human_gate',
          label: `${tm.displayName} 审批`,
          config: {
            mode: 'diff_review',
            approverTeammateSlugs: [tm.slug],
            approverRoles: ['owner', 'admin'],
            reviewTarget: 'diff',
          },
          ui: { x: 80 + ((idx - 1) % 4) * 260, y: 120 + Math.floor((idx - 1) / 4) * 145 },
        }
      : {
          id,
          type: 'teammate_agent',
          label: tm.displayName,
          config: {
            teammateSlug: tm.slug,
            prompt: `由 @${tm.slug} 负责本环节任务：{{ inputs.requirement }}`,
            contextMode: 'resume_on_rework',
          },
          ui: { x: 80 + ((idx - 1) % 4) * 260, y: 120 + Math.floor((idx - 1) / 4) * 145 },
        };
    // Auto-connect from previous last node for smooth authoring
    const prevLast = dsl.nodes[dsl.nodes.length - 1];
    const nextEdges = prevLast ? [...dsl.edges, { from: prevLast.id, to: id }] : dsl.edges;
    const nextDsl: WorkflowDslV1 = { ...dsl, nodes: [...dsl.nodes, nextNode], edges: nextEdges };
    setDslUndoStack((prev) => [...prev.slice(-9), dsl]);
    setDsl(nextDsl);
    setSelectedNodeId(id);
    syncCanvasFromDsl(nextDsl);
    if (projectId && !boundTeammateSlugSet.has(tm.slug)) {
      await invokeRpc('identity-team.bindProjectTeammate', { projectId, teammateSlugOrId: tm.slug }).catch(() => {});
      void refreshAll();
    }
    setNotice(`已复用伙伴「${tm.displayName}」添加节点 ${id}`);
  };

  const handleUndoDsl = () => {
    if (dslUndoStack.length === 0) return;
    const prevDsl = dslUndoStack[dslUndoStack.length - 1]!;
    setDslUndoStack((s) => s.slice(0, -1));
    setDsl(prevDsl);
    syncCanvasFromDsl(prevDsl);
    setNotice('已撤销画布至上一版本');
  };

  const handleDeleteSelectedNode = () => {
    if (!selectedNodeId || dsl.nodes.length <= 1) return;
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      nodes: dsl.nodes.filter((n) => n.id !== selectedNodeId),
      edges: dsl.edges.filter((e) => e.from !== selectedNodeId && e.to !== selectedNodeId),
    };
    setDslUndoStack((prev) => [...prev.slice(-9), dsl]);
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
      const verifiedRunId = lastTestRun?.run.status === 'succeeded' ? lastTestRun.run.id : undefined;
      const res = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.saveWorkflow', {
        definition: latestDsl,
        ...(projectId ? { projectId } : {}),
        ...(verifiedRunId ? { verifiedRunId } : {}),
        publish,
      });
      setActiveWorkflow(res.workflow);
      setDsl(res.workflow.definition);
      syncCanvasFromDsl(res.workflow.definition);
      setNotice(
        `已${publish ? '保存并发布' : '保存草稿'} ${res.workflow.slug} v${res.workflow.version}${verifiedRunId ? '（已试跑验真）' : ''}`,
      );
      await refreshAll();
    } catch (err) {
      setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleTestRunDraft = async () => {
    setBusy(true);
    setTestRunning(true);
    setNotice('正在试跑当前草稿…');
    try {
      const latestDsl = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.startTestRun',
        {
          definition: latestDsl,
          inputs: { requirement: runInputText },
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
        },
      );
      setLastTestRun(detail);
      setActiveRunDetail(detail);
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      syncCanvasFromDsl(latestDsl, detail.steps);
      if (detail.run.status === 'succeeded') {
        setNotice(`✅ 草稿试跑通过 (${detail.run.id.slice(-6)})！现在可点击「✓ 验真保存」`);
      } else if (detail.run.status === 'waiting_human') {
        setNotice(`⏸ 试跑到达人工审批节点「${detail.run.pendingGateNodeId}」，可切换「运行与审批」继续`);
      } else {
        setNotice(`❌ 试跑未通过（${detail.run.status}）：${detail.run.error ?? '请查看节点详情或让右侧编排助手修复'}`);
      }
      await refreshAll();
    } catch (err) {
      setNotice(`试跑失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTestRunning(false);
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
        ...(projectId ? { projectId } : {}),
        ...(lastTestRun?.run.status === 'succeeded' ? { verifiedRunId: lastTestRun.run.id } : {}),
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
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      setTab('runs');
      setNotice(`已启动 SOP 运行 ${detail.run.id}（状态：${detail.run.status}）`);
      await refreshAll();
    } catch (err) {
      setNotice(`运行失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  /** Send a natural-language instruction to the right-side Flow Copilot Pi session. */
  const handleSendCopilot = async (overrideText?: string) => {
    const prompt = (overrideText ?? copilotInput).trim();
    if (!prompt || !connected || copilotSending) return;
    setCopilotInput('');
    setCopilotSending(true);
    setCopilotStreaming('');
    setRightPane('copilot');
    try {
      let sid = copilotSessionId;
      if (!sid) {
        const created = await invokeRpc<{ id: string }>('session-runtime.createSession', {
          title: projectName ? `编排助手 · ${projectName}` : 'SOP 编排助手',
          harness: 'pi',
          modelGroup: availableGroups[0] ?? 'standard',
          permissionMode: 'workspace-write',
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
          sessionKind: 'flow_copilot',
        });
        sid = created.id;
        setCopilotSessionId(sid);
      }
      const currentDslSummary = JSON.stringify({
        slug: dsl.metadata.slug,
        name: dsl.metadata.name,
        nodes: dsl.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label, config: n.config })),
        edges: dsl.edges,
      });
      const wrappedPrompt = `[当前画布 DSL 快照]\n${currentDslSummary}\n\n[用户指令]\n${prompt}`;
      setCopilotMessages((prev) => [...prev, { id: `local_u_${Date.now()}`, role: 'user', text: prompt }]);
      const turn = await invokeRpc<{ text?: string }>('session-runtime.sendTurn', {
        sessionId: sid,
        prompt: wrappedPrompt,
      });
      if (turn?.text && !subscribeSession) {
        setCopilotMessages((prev) => [...prev, { id: `local_a_${Date.now()}`, role: 'assistant', text: turn.text! }]);
      }
    } catch (err) {
      setCopilotMessages((prev) => [
        ...prev,
        { id: `err_${Date.now()}`, role: 'system', text: `编排助手异常：${err instanceof Error ? err.message : String(err)}` },
      ]);
    } finally {
      setCopilotSending(false);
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
      if (next.run.isTestRun) {
        setLastTestRun(next);
        syncCanvasFromDsl(dsl, next.steps);
      }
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
        kind: tmKind,
        roleCategory: tmKind === 'human' ? 'reviewer' : tmRole,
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
        boundSkills: tmBoundSkills
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        wikiWritePaths: tmWikiPaths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        ...(tmKind === 'human'
          ? {
              humanProfile: {
                ...(tmHumanTitle.trim() ? { title: tmHumanTitle.trim() } : {}),
                ...(tmHumanEmail.trim() ? { email: tmHumanEmail.trim() } : {}),
                notifyChannel: tmHumanChannel,
              },
            }
          : {}),
        ...(projectId ? { bindProjectId: projectId } : {}),
      });
      setNotice(
        `已保存${saved.kind === 'human' ? '真人审批伙伴' : 'AI 功能伙伴'}「${saved.displayName}」v${saved.version}${projectId ? '（已加入本项目）' : ''}`,
      );
      await refreshAll();
    } catch (err) {
      setNotice(`保存伙伴失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleBindToProject = async (slug: string) => {
    if (!projectId) return;
    await invokeRpc('identity-team.bindProjectTeammate', { projectId, teammateSlugOrId: slug });
    setNotice(`已将伙伴 @${slug} 引入当前项目`);
    await refreshAll();
  };

  const handleUnbindFromProject = async (slug: string) => {
    if (!projectId) return;
    await invokeRpc('identity-team.unbindProjectTeammate', { projectId, teammateSlugOrId: slug });
    setNotice(`已将伙伴 @${slug} 移出当前项目（仍保留在工作区伙伴池）`);
    await refreshAll();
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

  // Extract resolved human approvers for active waiting gate
  const pendingGateStep =
    activeRunDetail?.run.pendingGateNodeId
      ? [...activeRunDetail.steps]
          .reverse()
          .find((s) => s.nodeId === activeRunDetail.run.pendingGateNodeId && s.status === 'waiting_human')
      : undefined;
  const resolvedApprovers = Array.isArray(
    (pendingGateStep?.input as { resolvedApprovers?: unknown } | undefined)?.resolvedApprovers,
  )
    ? ((pendingGateStep?.input as { resolvedApprovers: Array<{ slug: string; displayName: string; title?: string; email?: string }> })
        .resolvedApprovers)
    : [];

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
            编排画布 ({workflows.length})
          </button>
          <button
            type="button"
            className={tab === 'runs' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('runs')}
          >
            运行与审批 ({runs.length})
          </button>
          <button
            type="button"
            className={tab === 'teammates' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('teammates')}
          >
            伙伴与班底 ({teammates.length})
          </button>
          <button
            type="button"
            className={tab === 'scheduler' ? 'rk-btn-solid' : 'rk-btn-outline'}
            onClick={() => setTab('scheduler')}
          >
            定时触发 ({schedules.length})
          </button>
          {projectId && (
            <span className="rk-pill font-mono" title={`项目绑定：${projectId}`}>
              项目: {projectName || projectId.slice(-6)}
            </span>
          )}
        </div>
        {notice && <span className="rk-wf-notice rk-truncate">{notice}</span>}
      </div>

      {/* ================= TAB 1: VISUAL REACT FLOW DESIGNER + RIGHT FLOW COPILOT ================= */}
      {tab === 'designer' && (
        <div className="rk-wf-designer">
          {/* Left Saved SOPs + Reuse-First Teammate Pool + Standard Nodes */}
          <aside className="rk-wf-left-rail">
            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>SOP 流程</strong>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  const fresh = createStarterLoopForgeDsl(`sop-${Date.now().toString().slice(-4)}`, '新项目 SOP');
                  setActiveWorkflow(null);
                  setSelectedNodeId(null);
                  setLastTestRun(null);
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
                    setLastTestRun(null);
                    setDsl(wf.definition);
                    syncCanvasFromDsl(wf.definition);
                  }}
                >
                  <div className="rk-approval-head">
                    <span className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                      {wf.name}
                    </span>
                    {wf.lastVerifiedRunId && <span className="rk-pill-ok">已验真</span>}
                  </div>
                  <div className="rk-orca-worker-meta font-mono">
                    <span>{wf.slug}</span>
                    <span>v{wf.version}</span>
                    <span>{wf.projectId === projectId && projectId ? '本项目' : wf.status}</span>
                  </div>
                </button>
              ))}
              {workflows.length === 0 && (
                <div className="rk-sb-empty-hint">在右侧「编排助手」描述你的流程，或从下方点选伙伴拼装。</div>
              )}
            </div>

            {/* Reuse-First Teammate Pool */}
            <div className="rk-approval-head" style={{ marginTop: 8 }}>
              <span className="rk-section-label" style={{ margin: 0 }}>
                伙伴池（优先复用）
              </span>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setTab('teammates')}>
                + 新建
              </button>
            </div>
            <div className="rk-wf-palette">
              {teammates.length === 0 ? (
                <div className="rk-sb-empty-hint">暂无伙伴，可在右侧让编排助手按需创建，或点「+ 新建」。</div>
              ) : (
                teammates.slice(0, 12).map((tm) => (
                  <button
                    key={tm.id}
                    type="button"
                    className="rk-btn-outline"
                    style={{ justifyContent: 'space-between', fontSize: 12 }}
                    title={tm.kind === 'human' ? `点击添加为真人审批节点 (@${tm.slug})` : `点击添加为 AI 伙伴节点 (@${tm.slug})`}
                    onClick={() => void handleAddTeammateNode(tm)}
                  >
                    <span className="rk-truncate">
                      {tm.kind === 'human' ? '👤 ' : '🤖 '}
                      {tm.displayName}
                    </span>
                    <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                      {boundTeammateSlugSet.has(tm.slug) ? '本项目' : tm.kind === 'human' ? '审批' : tm.roleCategory}
                    </span>
                  </button>
                ))
              )}
            </div>

            <div className="rk-section-label" style={{ marginTop: 8 }}>
              基础控制与卡关节点
            </div>
            <div className="rk-wf-palette">
              {PALETTE_ITEMS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="rk-btn-outline"
                  style={{ justifyContent: 'flex-start', fontSize: 12 }}
                  onClick={() => handleAddNode(item)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </aside>

          {/* Center React Flow Interactive Canvas + Optional Split YAML Editor */}
          <div className="rk-wf-canvas-col">
            <div className="rk-wf-toolbar">
              <input
                className="rk-field font-mono"
                style={{ width: 150 }}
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
                style={{ width: 160 }}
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
                style={{ flex: 1, minWidth: 140 }}
                value={runInputText}
                onChange={(e) => setRunInputText(e.target.value)}
                placeholder="测试/运行入参 requirement…"
              />
              {dslUndoStack.length > 0 && (
                <button type="button" className="rk-btn-ghost-sm" onClick={handleUndoDsl}>
                  撤销 ({dslUndoStack.length})
                </button>
              )}
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowYamlPane((v) => !v)}>
                {showYamlPane ? '隐藏 YAML' : 'YAML'}
              </button>
              <button
                type="button"
                className={rightPane === 'copilot' ? 'rk-btn-solid' : 'rk-btn-outline'}
                onClick={() => setRightPane((prev) => (prev === 'copilot' ? null : 'copilot'))}
              >
                编排助手
              </button>
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleTestRunDraft()}>
                试跑测试
              </button>
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(false)}>
                存草稿
              </button>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveWorkflow(true)}>
                {lastTestRun?.run.status === 'succeeded' ? '✓ 验真保存' : '保存并发布'}
              </button>
              <button type="button" className="rk-btn-ghost-sm" disabled={busy} onClick={() => void handleRunWorkflow()}>
                ▶ 正式运行
              </button>
            </div>

            {/* Live Test Run Progress / Status Banner right inside Designer */}
            {testRunning ? (
              <div className="rk-wf-testbar">
                <div className="rk-capsules">
                  <span className="rk-pill-warn">试跑进行中…</span>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    正在执行画布中的 AI 伙伴与脚本节点（隔离 Worktree / 共享 LLM Wiki），请稍候…
                  </span>
                </div>
              </div>
            ) : lastTestRun ? (
              <div className="rk-wf-testbar">
                <div className="rk-capsules">
                  <span
                    className={
                      lastTestRun.run.status === 'succeeded'
                        ? 'rk-pill-ok'
                        : lastTestRun.run.status === 'failed' || lastTestRun.run.status === 'waiting_human'
                          ? 'rk-pill-warn'
                          : 'rk-pill'
                    }
                  >
                    试跑状态：{STEP_STATUS_LABELS[lastTestRun.run.status] ?? lastTestRun.run.status}
                  </span>
                  <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    {lastTestRun.run.id.slice(-8)} · {lastTestRun.steps.length} 步
                  </span>
                  {lastTestRun.run.error && (
                    <span className="rk-truncate" style={{ fontSize: 11.5, color: 'var(--status-danger)', maxWidth: 320 }}>
                      {lastTestRun.run.error}
                    </span>
                  )}
                </div>
                <div className="rk-capsules">
                  {lastTestRun.run.status === 'waiting_human' && (
                    <button type="button" className="rk-btn-outline" onClick={() => setTab('runs')}>
                      前往人工审批 →
                    </button>
                  )}
                  {lastTestRun.run.status === 'failed' && (
                    <button
                      type="button"
                      className="rk-btn-outline"
                      onClick={() =>
                        void handleSendCopilot(
                          `刚才试跑失败了，错误为：${lastTestRun.run.error ?? '未知错误'}。请帮我检查节点配置或伙伴设定并修复后重新推到画布。`,
                        )
                      }
                    >
                      让编排助手修复
                    </button>
                  )}
                  <button type="button" className="rk-btn-ghost-sm" onClick={() => setTab('runs')}>
                    查看步骤日志
                  </button>
                </div>
              </div>
            ) : null}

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
                  onNodeClick={(_ev, node) => {
                    setSelectedNodeId(node.id);
                    setRightPane('inspector');
                  }}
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
                    {yamlError ? <span className="rk-pill-warn">校验未通过</span> : <span className="rk-pill-ok">已同步</span>}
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

          {/* Right Pane: Flow Copilot Architect Chat <-> Selected Node Property Inspector */}
          {rightPane && (
            <aside className="rk-wf-right-pane">
              <div className="rk-wf-right-tabs">
                <button
                  type="button"
                  className={`rk-wf-right-tab${rightPane === 'copilot' ? ' active' : ''}`}
                  onClick={() => setRightPane('copilot')}
                >
                  编排助手 Agent
                </button>
                <button
                  type="button"
                  className={`rk-wf-right-tab${rightPane === 'inspector' ? ' active' : ''}`}
                  onClick={() => setRightPane('inspector')}
                >
                  节点属性{selectedNode ? ` (${selectedNode.id})` : ''}
                </button>
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  aria-label="折叠右侧面板"
                  onClick={() => setRightPane(null)}
                >
                  ×
                </button>
              </div>

              {rightPane === 'copilot' ? (
                <div className="rk-wf-copilot">
                  <div className="rk-wf-copilot-feed">
                    {copilotMessages.length === 0 && !copilotStreaming ? (
                      <div className="rk-wf-copilot-welcome">
                        <strong style={{ fontSize: 13 }}>系统编排助手（Flow Copilot）</strong>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '6px 0 10px' }}>
                          直接描述你希望这个项目怎么流转：我会先搜索并优先复用已有伙伴，缺少的自动帮你新建，生成节点与连线推送到画布并支持试跑验真。
                        </p>
                        <div className="rk-wf-copilot-chips">
                          {[
                            '按「需求拆解 → 编码实现 → 脚本单测 → 真人架构师审批」编排一条 SOP，优先复用现有伙伴',
                            '在当前流程末尾增加一位真人审批伙伴「张工」用于发布前代码与 Wiki 审核',
                            '帮我试跑当前画布流程，检查是否能跑通',
                          ].map((sample) => (
                            <button
                              key={sample}
                              type="button"
                              className="rk-wf-copilot-chip"
                              onClick={() => void handleSendCopilot(sample)}
                            >
                              {sample}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      copilotMessages.map((m) => (
                        <div key={m.id} className={`rk-wf-cp-msg rk-wf-cp-${m.role}`}>
                          <div className="rk-wf-cp-role font-mono">
                            {m.role === 'user'
                              ? '你'
                              : m.role === 'proposal'
                                ? '画布已更新'
                                : m.role === 'assistant'
                                  ? '编排助手'
                                  : '系统'}
                          </div>
                          <div className="rk-wf-cp-body">{m.text}</div>
                          {m.proposal && (
                            <div className="rk-wf-cp-proposal-meta">
                              <div className="rk-capsules">
                                <span className="rk-pill tabular-nums">
                                  {m.proposal.dsl.nodes.length} 节点 · {m.proposal.dsl.edges.length} 连线
                                </span>
                                {m.proposal.reusedTeammateSlugs.length > 0 && (
                                  <span className="rk-pill-ok">复用: {m.proposal.reusedTeammateSlugs.join(', ')}</span>
                                )}
                                {m.proposal.createdTeammateSlugs.length > 0 && (
                                  <span className="rk-pill-warn">新建: {m.proposal.createdTeammateSlugs.join(', ')}</span>
                                )}
                              </div>
                              <div className="rk-capsules" style={{ marginTop: 6 }}>
                                <button
                                  type="button"
                                  className="rk-btn-solid"
                                  disabled={busy}
                                  onClick={() => void handleTestRunDraft()}
                                >
                                  立即试跑
                                </button>
                                {dslUndoStack.length > 0 && (
                                  <button type="button" className="rk-btn-ghost-sm" onClick={handleUndoDsl}>
                                    撤销
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                    {copilotActiveTools.length > 0 && (
                      <div className="rk-wf-cp-msg rk-wf-cp-system">
                        <div className="rk-wf-cp-role font-mono">调用编排工具</div>
                        <div className="rk-wf-cp-body font-mono">{copilotActiveTools.join(', ')}</div>
                      </div>
                    )}
                    {copilotStreaming && (
                      <div className="rk-wf-cp-msg rk-wf-cp-assistant">
                        <div className="rk-wf-cp-role font-mono">编排助手 · 思考中</div>
                        <div className="rk-wf-cp-body">{copilotStreaming}</div>
                      </div>
                    )}
                    <div ref={copilotEndRef} />
                  </div>

                  <div className="rk-wf-copilot-composer">
                    <textarea
                      className="rk-field"
                      rows={3}
                      placeholder="描述你要的节点、分工伙伴或审批流（Ctrl+Enter 发送）…"
                      value={copilotInput}
                      onChange={(e) => setCopilotInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          void handleSendCopilot();
                        }
                      }}
                    />
                    <div className="rk-approval-head">
                      <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                        优先复用现有伙伴 · 实时同步画布
                      </span>
                      <button
                        type="button"
                        className="rk-btn-solid"
                        disabled={copilotSending || !copilotInput.trim()}
                        onClick={() => void handleSendCopilot()}
                      >
                        {copilotSending ? '编排中…' : '发送'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : selectedNode ? (
                <div className="rk-wf-inspector-body">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12.5 }}>节点 · {selectedNode.id}</strong>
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
                        <span>绑定 AI 伙伴（优先复用已有伙伴）</span>
                        <select
                          className="rk-field"
                          value={String(selectedNode.config.teammateSlug ?? '')}
                          onChange={(e) =>
                            updateSelectedNode({
                              config: { ...selectedNode.config, teammateSlug: e.target.value || undefined },
                            })
                          }
                        >
                          <option value="">默认 Pi 引擎</option>
                          {aiTeammates.map((t) => (
                            <option key={t.id} value={t.slug}>
                              🤖 {t.displayName} (@{t.slug})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="rk-wf-field-label">
                        <span>上下文延续策略</span>
                        <select
                          className="rk-field"
                          value={String(selectedNode.config.contextMode ?? 'resume_on_rework')}
                          onChange={(e) =>
                            updateSelectedNode({
                              config: {
                                ...selectedNode.config,
                                contextMode: e.target.value as WorkflowNodeContextMode,
                              },
                            })
                          }
                        >
                          <option value="resume_on_rework">resume_on_rework（打回返工续接原上下文）</option>
                          <option value="fresh">fresh（每次新建独立上下文）</option>
                        </select>
                      </label>
                      <label className="rk-wf-field-label">
                        <span>Prompt 模板（支持 {`{{ inputs.* }} / {{ nodes.*.output.* }}`}）</span>
                        <textarea
                          className="rk-field"
                          rows={4}
                          value={String(selectedNode.config.prompt ?? '')}
                          onChange={(e) =>
                            updateSelectedNode({ config: { ...selectedNode.config, prompt: e.target.value } })
                          }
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
                          onChange={(e) =>
                            updateSelectedNode({ config: { ...selectedNode.config, goal: e.target.value } })
                          }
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
                          onChange={(e) =>
                            updateSelectedNode({ config: { ...selectedNode.config, kind: e.target.value } })
                          }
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
                            onChange={(e) =>
                              updateSelectedNode({ config: { ...selectedNode.config, command: e.target.value } })
                            }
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
                    <>
                      <label className="rk-wf-field-label">
                        <span>指派真人伙伴（上云后路由至本人审批）</span>
                        <select
                          className="rk-field"
                          value={
                            Array.isArray(selectedNode.config.approverTeammateSlugs)
                              ? String(selectedNode.config.approverTeammateSlugs[0] ?? '')
                              : String(selectedNode.config.approverTeammateSlug ?? '')
                          }
                          onChange={(e) => {
                            const slug = e.target.value;
                            updateSelectedNode({
                              config: {
                                ...selectedNode.config,
                                approverTeammateSlugs: slug ? [slug] : [],
                                approverTeammateSlug: slug || undefined,
                              },
                            });
                          }}
                        >
                          <option value="">按角色（Owner / Admin）</option>
                          {humanTeammates.map((ht) => (
                            <option key={ht.id} value={ht.slug}>
                              👤 {ht.displayName} (@{ht.slug})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="rk-wf-field-label">
                        <span>审阅模式</span>
                        <select
                          className="rk-field"
                          value={String(selectedNode.config.mode ?? 'diff_review')}
                          onChange={(e) =>
                            updateSelectedNode({ config: { ...selectedNode.config, mode: e.target.value } })
                          }
                        >
                          <option value="diff_review">diff_review（代码与预览审阅）</option>
                          <option value="wiki_review">wiki_review（项目 Wiki 文档审阅）</option>
                          <option value="approve_reject">approve_reject（通过/打回）</option>
                          <option value="form_input">form_input（表单补充）</option>
                        </select>
                      </label>
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        onClick={() => {
                          setTmKind('human');
                          setTmSlug(`approver-${Date.now().toString().slice(-3)}`);
                          setTmName('新真人审批伙伴');
                          setTab('teammates');
                        }}
                      >
                        + 新建真人审批伙伴
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <div className="rk-sb-empty-hint" style={{ padding: 16 }}>
                  点击画布中的任意节点查看和编辑属性，或切换到「编排助手 Agent」用自然语言修改流程。
                </div>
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
                      {r.isTestRun ? '[试跑] ' : ''}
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
              {runs.length === 0 && <div className="rk-sb-empty-hint">暂无运行记录，请先在画布中「试跑测试」或正式运行。</div>}
            </div>
          </aside>

          <div className="rk-wf-run-detail">
            {activeRunDetail ? (
              <>
                <div className="rk-flat-card">
                  <div className="rk-approval-head">
                    <div>
                      <strong>
                        {activeRunDetail.run.isTestRun ? '[草稿试跑] ' : ''}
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

                {/* Human Gate Approve / Reject-to-Node Card */}
                {activeRunDetail.run.status === 'waiting_human' && (
                  <div className="rk-flat-card">
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 13 }}>
                        人工审阅关卡 · {activeRunDetail.run.pendingGateNodeId ?? '预算追加确认'}
                      </strong>
                      <span className="rk-pill-warn">等待裁决</span>
                    </div>
                    {resolvedApprovers.length > 0 && (
                      <div className="rk-capsules" style={{ margin: '4px 0' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>指派审批伙伴：</span>
                        {resolvedApprovers.map((ap) => (
                          <span key={ap.slug} className="rk-pill">
                            👤 {ap.displayName} (@{ap.slug}
                            {ap.title ? ` · ${ap.title}` : ''})
                          </span>
                        ))}
                        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                          （Solo 本地研发态可由机主代审测通；上云后路由至对应真人）
                        </span>
                      </div>
                    )}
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
                        打回返工（续接原上下文）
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
                            {s.sessionId ? ` · ${s.sessionId.slice(-6)}` : ''}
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

      {/* ================= TAB 3: UNIFIED AI & HUMAN TEAMMATES + PROJECT BINDINGS + BLUEPRINTS ================= */}
      {tab === 'teammates' && (
        <div className="rk-wf-two-col">
          <div className="rk-rp-stack">
            <div className="rk-flat-card">
              <div className="rk-approval-head">
                <strong style={{ fontSize: 13 }}>创建 / 更新伙伴（AI 功能伙伴 · 真人审批伙伴）</strong>
                <div className="rk-capsules">
                  <button
                    type="button"
                    className={tmKind === 'ai' ? 'rk-btn-solid' : 'rk-btn-outline'}
                    onClick={() => setTmKind('ai')}
                  >
                    🤖 AI 伙伴
                  </button>
                  <button
                    type="button"
                    className={tmKind === 'human' ? 'rk-btn-solid' : 'rk-btn-outline'}
                    onClick={() => setTmKind('human')}
                  >
                    👤 真人伙伴
                  </button>
                </div>
              </div>
              <div className="rk-form-row">
                <input
                  className="rk-field font-mono"
                  placeholder={tmKind === 'human' ? 'slug (如 zhang-approver)' : 'slug (如 backend-dev)'}
                  value={tmSlug}
                  onChange={(e) => setTmSlug(e.target.value)}
                />
                <input
                  className="rk-field"
                  placeholder={tmKind === 'human' ? '姓名 / 审批称呼' : '伙伴名称'}
                  value={tmName}
                  onChange={(e) => setTmName(e.target.value)}
                />
              </div>

              {tmKind === 'ai' ? (
                <>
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
                    <select
                      className="rk-field"
                      value={tmWorktreeMode}
                      onChange={(e) => setTmWorktreeMode(e.target.value as TeammateWorktreeMode)}
                    >
                      <option value="isolated_worktree">独立 Worktree</option>
                      <option value="shared_root">共享项目目录</option>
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
                      placeholder="降级链 (如 fast)"
                      value={tmFallbacks}
                      onChange={(e) => setTmFallbacks(e.target.value)}
                    />
                    <select className="rk-field" value={tmPerm} onChange={(e) => setTmPerm(e.target.value as PermissionMode)}>
                      <option value="workspace-write">workspace-write</option>
                      <option value="read-only">read-only</option>
                      <option value="full-access">full-access</option>
                    </select>
                  </div>
                  <div className="rk-form-row">
                    <input
                      className="rk-field font-mono"
                      placeholder="Wiki 可写路径 (如 wiki/**, wiki/api/**)"
                      value={tmWikiPaths}
                      onChange={(e) => setTmWikiPaths(e.target.value)}
                    />
                    <input
                      className="rk-field font-mono"
                      placeholder="绑定 Skills slug（逗号分隔，可选）"
                      value={tmBoundSkills}
                      onChange={(e) => setTmBoundSkills(e.target.value)}
                    />
                  </div>
                  <textarea
                    className="rk-field"
                    rows={3}
                    placeholder="伙伴人设、职责范围与输出要求 Prompt…"
                    value={tmPrompt}
                    onChange={(e) => setTmPrompt(e.target.value)}
                  />
                </>
              ) : (
                <>
                  <div className="rk-form-row">
                    <input
                      className="rk-field"
                      placeholder="岗位/审批职责（如 架构师 / 产品经理）"
                      value={tmHumanTitle}
                      onChange={(e) => setTmHumanTitle(e.target.value)}
                    />
                    <input
                      className="rk-field font-mono"
                      placeholder="成员邮箱或账号（上云后自动绑定）"
                      value={tmHumanEmail}
                      onChange={(e) => setTmHumanEmail(e.target.value)}
                    />
                    <select
                      className="rk-field"
                      value={tmHumanChannel}
                      onChange={(e) => setTmHumanChannel(e.target.value as 'inbox' | 'im' | 'email')}
                    >
                      <option value="inbox">Web/桌面收件箱</option>
                      <option value="im">企业 IM（Stage D）</option>
                      <option value="email">邮件提醒</option>
                    </select>
                  </div>
                  <textarea
                    className="rk-field"
                    rows={2}
                    placeholder="该真人审批节点的关注清单或验收标准…"
                    value={tmPrompt}
                    onChange={(e) => setTmPrompt(e.target.value)}
                  />
                </>
              )}
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveTeammate()}>
                {projectId ? '保存并绑定到当前项目' : '保存到工作区伙伴池'}
              </button>
            </div>

            {projectId && (
              <>
                <div className="rk-section-label">本项目参与伙伴 ({projectTeammates.length})</div>
                {projectTeammates.length === 0 ? (
                  <div className="rk-sb-empty-hint">当前项目尚未绑定伙伴，可从下方「工作区伙伴池」一键引入或新建。</div>
                ) : (
                  projectTeammates.map(({ teammate: t }) => (
                    <div key={`proj-${t.id}`} className="rk-flat-card">
                      <div className="rk-approval-head">
                        <div>
                          <strong>
                            {t.kind === 'human' ? '👤 ' : '🤖 '}
                            {t.displayName}
                          </strong>{' '}
                          <span className="rk-pill font-mono">@{t.slug}</span>
                          <span className="rk-pill-ok" style={{ marginLeft: 4 }}>
                            {t.kind === 'human' ? '真人审批' : 'AI 伙伴'}
                          </span>
                        </div>
                        <div className="rk-capsules">
                          <button
                            type="button"
                            className="rk-btn-outline"
                            onClick={() => {
                              void handleAddTeammateNode(t);
                              setTab('designer');
                            }}
                          >
                            + 加入画布
                          </button>
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => void handleUnbindFromProject(t.slug)}
                          >
                            移出项目
                          </button>
                        </div>
                      </div>
                      <div className="rk-orca-worker-meta font-mono">
                        <span>{t.kind === 'human' ? (t.humanProfile?.title ?? '审批人') : `${t.defaultHarness}/${t.modelPolicy.primaryRoute}`}</span>
                        {t.kind === 'ai' && <span>Wiki写: {t.wikiWritePaths.join(', ')}</span>}
                        {t.kind === 'human' && t.humanProfile?.email && <span>{t.humanProfile.email}</span>}
                      </div>
                    </div>
                  ))
                )}
              </>
            )}

            <div className="rk-section-label">工作区全部伙伴池 ({teammates.length})</div>
            {teammates.map((t) => (
              <div key={t.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <div>
                    <strong>
                      {t.kind === 'human' ? '👤 ' : '🤖 '}
                      {t.displayName}
                    </strong>{' '}
                    <span className="rk-pill font-mono">@{t.slug} v{t.version}</span>
                  </div>
                  <div className="rk-capsules">
                    {projectId && !boundTeammateSlugSet.has(t.slug) && (
                      <button type="button" className="rk-btn-solid" onClick={() => void handleBindToProject(t.slug)}>
                        + 引入本项目
                      </button>
                    )}
                    {t.kind !== 'human' && onStartChatWithTeammate && (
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
                  <span>{t.kind === 'human' ? 'human' : t.roleCategory}</span>
                  {t.kind !== 'human' ? (
                    <>
                      <span>{t.defaultHarness}/{t.modelPolicy.primaryRoute}</span>
                      <span>Wiki: {t.wikiWritePaths.join(', ')}</span>
                    </>
                  ) : (
                    <span>{t.humanProfile?.email || '本地代审 · 上云自动路由'}</span>
                  )}
                </div>
                {t.personaPrompt && <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{t.personaPrompt}</div>}
              </div>
            ))}
          </div>

          <div className="rk-rp-stack">
            <div className="rk-flat-card">
              <strong style={{ fontSize: 13 }}>创建 / 更新 Orca 班底蓝图（TeamBlueprint）</strong>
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
                <select
                  className="rk-field"
                  value={schPolicy}
                  onChange={(e) => setSchPolicy(e.target.value as ScheduleConcurrencyPolicy)}
                >
                  <option value="skip">防重入：skip（跳过）</option>
                  <option value="queue">防重入：queue（排队）</option>
                  <option value="replace">防重入：replace（替换旧跑）</option>
                </select>
              </div>
              {schTrigger === 'cron' && (
                <input className="rk-field font-mono" placeholder="Cron 表达式（如 0 9 * * 1-5）" value={schCron} onChange={(e) => setSchCron(e.target.value)} />
              )}
              {schTrigger === 'interval' && (
                <input className="rk-field font-mono" placeholder="间隔秒数（≥60）" value={schIntervalSec} onChange={(e) => setSchIntervalSec(e.target.value)} />
              )}
              {schTrigger === 'webhook' && (
                <input
                  className="rk-field font-mono"
                  type="password"
                  placeholder="Webhook HMAC Secret（加密存储）"
                  value={schWebhookSecret}
                  onChange={(e) => setSchWebhookSecret(e.target.value)}
                />
              )}
              <div className="rk-form-row">
                <select className="rk-field" value={schAction} onChange={(e) => setSchAction(e.target.value as ScheduleActionKind)}>
                  <option value="run_workflow">触发 SOP Workflow</option>
                  <option value="run_agent_turn">触发 Agent 对话巡检</option>
                  <option value="run_orca_blueprint">触发 Orca 班底</option>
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
                    <span className={s.enabled ? 'rk-pill-ok' : 'rk-pill'}>{s.enabled ? '启用中' : '已停用'}</span>
                  </div>
                  <div className="rk-capsules">
                    <button
                      type="button"
                      className="rk-btn-outline"
                      onClick={async () => {
                        const res = await invokeRpc<{ fired: boolean; skippedReason?: string }>('knowledge-memory.scheduleTriggerManual', {
                          scheduleId: s.id,
                        });
                        setNotice(res.fired ? `已手动触发调度「${s.name}」` : `触发被跳过：${res.skippedReason ?? 'duplicate'}`);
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
                  <span>{s.triggerKind}{s.cronExpr ? `: ${s.cronExpr}` : s.intervalSec ? `: ${s.intervalSec}s` : ''}</span>
                  <span>policy: {s.concurrencyPolicy}</span>
                  <span>action: {s.actionKind}</span>
                </div>
                {s.triggerKind === 'webhook' && (
                  <div className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                    Endpoint: POST /hooks/schedule/{s.id} (X-Rakko-Signature: sha256=...)
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="rk-rp-stack">
            <div className="rk-section-label">最近调度触发日志 ({scheduleRuns.length})</div>
            {scheduleRuns.map((sr) => (
              <div key={sr.id} className="rk-flat-card">
                <div className="rk-approval-head">
                  <span className="font-mono" style={{ fontSize: 12 }}>{sr.fireKey}</span>
                  <span className={sr.status === 'failed' ? 'rk-pill-warn' : 'rk-pill-ok'}>{sr.status}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {sr.error || sr.resultSummary || sr.triggerSource}
                </div>
              </div>
            ))}
            {scheduleRuns.length === 0 && <div className="rk-sb-empty-hint">暂无触发记录，可点击左侧「立即试跑」验证。</div>}
          </div>
        </div>
      )}
    </div>
  );
}
