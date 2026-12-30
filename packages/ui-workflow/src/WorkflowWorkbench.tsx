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
  type HostedAppSummary,
  type HumanGateDecision,
  type McpToolRosterEntry,
  type PermissionMode,
  type ProjectAssetRecord,
  type ProjectTeammateBinding,
  type RuntimeKind,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTriggerKind,
  type SkillListResult,
  type SkillSummary,
  type TeamBlueprintRecord,
  type TeammateKind,
  type TeammateRecord,
  type TeammateRoleCategory,
  type TeammateWorktreeMode,
  type WikiPageRecord,
  type WorkflowCapabilityOverlay,
  type WorkflowContextPolicy,
  type WorkflowDraftProposal,
  type WorkflowDslV1,
  type WorkflowGateEvidence,
  type WorkflowNode,
  type WorkflowNodeContextConfig,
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
  autoLayoutWorkflowDsl,
  createStarterLoopForgeDsl,
  dslToReactFlow,
  dslToYamlText,
  stableStringify,
  yamlTextToDsl,
  type WorkflowCanvasNodeData,
} from './graph-codec.js';
import { GateEvidenceCard } from './GateEvidenceCard.js';
import { LiveStepSessionTelemetry } from './ProjectSopControlCard.js';

export type WorkflowWorkbenchTab = 'designer' | 'runs' | 'teammates' | 'scheduler';

export interface WorkflowWorkbenchProps {
  connected: boolean;
  workingDir: string;
  projectId?: string;
  projectName?: string;
  modelGroups: string[];
  activeTabOverride?: WorkflowWorkbenchTab;
  onTabChange?: (tab: WorkflowWorkbenchTab) => void;
  initialRunId?: string;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  subscribeWorkflowRun?: (runId: string, onEvent: (ev: StreamEventMessage) => void) => () => void;
  subscribeSession?: (sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void) => () => void;
  onBorrowWorkspace?: (workingDir: string, runId: string) => void;
  onStartChatWithTeammate?: (teammate: TeammateRecord) => void;
  onLaunchBlueprintInOrca?: (blueprint: TeamBlueprintRecord) => void;
  onOpenPreviewUrl?: (url: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'proposal';
  text: string;
  proposal?: WorkflowDraftProposal;
  diffSummary?: { added: number; modified: number; removed: number };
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

function formatDurationMs(ms?: number): string {
  if (ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function WorkflowCanvasNode({ data, selected }: NodeProps<RfNode<WorkflowCanvasNodeData>>) {
  const cls = [
    'rk-wf-node',
    selected ? 'selected' : '',
    data.stepStatus ? `st-${data.stepStatus}` : '',
    data.highlighted ? 'highlighted' : '',
    data.pinned ? 'pinned' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const badges = data.overlayBadges ?? [];
  const hasMetrics = data.durationMs !== undefined || (data.costMicros !== undefined && data.costMicros > 0);
  return (
    <div className={cls}>
      <Handle type="target" position={Position.Left} className="rk-wf-handle" />
      <div className="rk-wf-node-head">
        <span className="rk-wf-node-kind">{NODE_TYPE_LABELS[data.nodeType]}</span>
        {data.stepStatus && (
          <span
            className={
              data.stepStatus === 'failed' || data.stepStatus === 'waiting_human' || data.stepStatus === 'running'
                ? 'rk-pill-warn'
                : 'rk-pill-ok'
            }
          >
            {data.reused ? '复用 $0' : (STEP_STATUS_LABELS[data.stepStatus] ?? data.stepStatus)}
          </span>
        )}
      </div>
      <div className="rk-wf-node-label">{data.label}</div>
      <div className="rk-wf-node-sub font-mono rk-truncate">{data.subtitle}</div>
      {(data.pinned || badges.length > 0) && (
        <div className="rk-wf-node-badges">
          {data.pinned && <span className="rk-wf-node-badge pin">Mock</span>}
          {badges.slice(0, 3).map((b) => (
            <span key={b} className="rk-wf-node-badge">
              {b}
            </span>
          ))}
        </div>
      )}
      {hasMetrics && (
        <div className="rk-wf-node-foot tabular-nums">
          <span>{data.durationMs !== undefined ? formatDurationMs(data.durationMs) : ''}</span>
          <span>
            {data.costMicros !== undefined && data.costMicros > 0 ? `$${microsToUsd(data.costMicros).toFixed(4)}` : ''}
          </span>
        </div>
      )}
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
    initialRunId,
    invokeRpc,
    subscribeWorkflowRun,
    subscribeSession,
    onBorrowWorkspace,
    onStartChatWithTeammate,
    onLaunchBlueprintInOrca,
    onOpenPreviewUrl,
    onOpenSession,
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
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);
  const [rightPane, setRightPane] = useState<'copilot' | 'inspector' | 'run' | null>('copilot');
  const [rfNodes, setRfNodes] = useState<Array<RfNode<WorkflowCanvasNodeData>>>(() => dslToReactFlow(createStarterLoopForgeDsl()).nodes);
  const [rfEdges, setRfEdges] = useState<RfEdge[]>(() => dslToReactFlow(createStarterLoopForgeDsl()).edges);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeIndex, setSelectedEdgeIndex] = useState<number | null>(null);
  const [leftSearch, setLeftSearch] = useState('');
  const [runInputText, setRunInputText] = useState('实现核心功能并通过单测验收');
  const [structuredInputs, setStructuredInputs] = useState<Record<string, string>>({});
  const [lastTestRun, setLastTestRun] = useState<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] } | null>(null);
  const [testRunning, setTestRunning] = useState(false);
  const [pinnedOutputs, setPinnedOutputs] = useState<Record<string, unknown>>({});
  const [pinJsonDraft, setPinJsonDraft] = useState('');
  const [pinJsonError, setPinJsonError] = useState('');
  const [highlightedNodeIds, setHighlightedNodeIds] = useState<Set<string>>(new Set());
  const [copilotFocusSelected, setCopilotFocusSelected] = useState(false);
  const [subWorkflowStack, setSubWorkflowStack] = useState<Array<{ dsl: WorkflowDslV1; workflow: WorkflowRecord | null }>>([]);
  const [workflowVersions, setWorkflowVersions] = useState<WorkflowRecord[]>([]);

  // Real capability & context catalogs (B2.6-B / B2.6-C)
  const [installedSkills, setInstalledSkills] = useState<SkillSummary[]>([]);
  const [approvedMcpTools, setApprovedMcpTools] = useState<McpToolRosterEntry[]>([]);
  const [hostedApps, setHostedApps] = useState<HostedAppSummary[]>([]);
  const [wikiPages, setWikiPages] = useState<WikiPageRecord[]>([]);
  const [projectAssets, setProjectAssets] = useState<ProjectAssetRecord[]>([]);
  const [gateEvidence, setGateEvidence] = useState<WorkflowGateEvidence | null>(null);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const [tmSelectedSkills, setTmSelectedSkills] = useState<string[]>([]);
  const [tmSelectedPlugins, setTmSelectedPlugins] = useState<string[]>([]);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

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

  const syncCanvasFromDsl = useCallback(
    (
      nextDsl: WorkflowDslV1,
      steps?: WorkflowStepRunRecord[],
      overrides?: { pinned?: Record<string, unknown>; highlighted?: ReadonlySet<string> },
    ) => {
      const latestMap = new Map<string, WorkflowStepRunRecord>();
      for (const s of steps ?? []) {
        const prev = latestMap.get(s.nodeId);
        if (!prev || s.attempt >= prev.attempt) latestMap.set(s.nodeId, s);
      }
      const pinSet = new Set(Object.keys(overrides?.pinned ?? pinnedOutputs));
      const { nodes, edges } = dslToReactFlow(nextDsl, {
        ...(steps ? { latestStepByNode: latestMap } : {}),
        pinnedNodeIds: pinSet,
        highlightedNodeIds: overrides?.highlighted ?? highlightedNodeIds,
      });
      setRfNodes(nodes);
      setRfEdges(edges);
      setYamlText(dslToYamlText(nextDsl));
      setYamlError('');
    },
    [pinnedOutputs, highlightedNodeIds],
  );

  const refreshAll = useCallback(async () => {
    if (!connected) return;
    const [wfs, rns, tms, projTms, bps, schs, schRns, skRes, mcpRes, appsRes, wikiRes, astRes] = await Promise.all([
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
      invokeRpc<SkillListResult>('knowledge-memory.listSkills', { workingDir: workingDir || '.' }).catch(() => ({
        skills: [],
      })),
      invokeRpc<McpToolRosterEntry[]>('knowledge-memory.mcpListTools', { includeDrifted: false }).catch(() => []),
      invokeRpc<HostedAppSummary[]>('app-hosting.listApps').catch(() => []),
      projectId
        ? invokeRpc<WikiPageRecord[]>('knowledge-memory.wikiList', { projectId }).catch(() => [])
        : Promise.resolve([]),
      projectId
        ? invokeRpc<ProjectAssetRecord[]>('knowledge-memory.assetList', { projectId, limit: 50 }).catch(() => [])
        : Promise.resolve([]),
    ]);
    setWorkflows(wfs);
    setRuns(rns);
    setTeammates(tms);
    setProjectTeammates(projTms);
    setBlueprints(bps);
    setSchedules(schs);
    setScheduleRuns(schRns);
    setInstalledSkills(skRes.skills ?? []);
    setApprovedMcpTools(mcpRes);
    setHostedApps(appsRes);
    setWikiPages(wikiRes);
    setProjectAssets(astRes);
  }, [connected, invokeRpc, projectId, workingDir]);

  // Load version history for active workflow slug
  useEffect(() => {
    if (!connected || !dsl.metadata.slug) {
      setWorkflowVersions([]);
      return;
    }
    void invokeRpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflowVersions', { slug: dsl.metadata.slug })
      .then((vs) => setWorkflowVersions(vs))
      .catch(() => setWorkflowVersions([]));
  }, [connected, invokeRpc, dsl.metadata.slug, workflows.length]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Reset Copilot & cross-project run/editor state when switching projects
  useEffect(() => {
    setCopilotSessionId('');
    setCopilotMessages([]);
    setCopilotStreaming('');
    setCopilotActiveTools([]);
    setLastTestRun(null);
    setActiveRunDetail(null);
    setGateEvidence(null);
    setPinnedOutputs({});
    setSubWorkflowStack([]);
    setSelectedNodeId(null);
    setSelectedEdgeIndex(null);
    setHighlightedNodeIds(new Set());
    setNotice('');
    seenProposalIdsRef.current.clear();
  }, [projectId]);

  // Auto-attach active running/waiting_human run on fresh mount or hard reload so running SOP state never vanishes
  useEffect(() => {
    if (!connected || activeRunDetail || runs.length === 0) return;
    const runningMatch = runs.find((r) => r.status === 'running' || r.status === 'queued');
    const waitingMatch = runs.find(
      (r) => r.workflowSlug === dsl.metadata.slug && r.status === 'waiting_human',
    );
    const match = runningMatch ?? waitingMatch;
    if (!match) return;
    void loadRunDetail(match.id, { hydrateSnapshot: Boolean(runningMatch) });
  }, [connected, activeRunDetail, dsl.metadata.slug, runs]);

  // Auto-load specific run when jumped from @sop-slug composer trigger or Inbox
  useEffect(() => {
    if (!connected || !initialRunId) return;
    void loadRunDetail(initialRunId);
  }, [connected, initialRunId]);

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
        const prevDsl = dslRef.current;
        const prevById = new Map(prevDsl.nodes.map((n) => [n.id, stableStringify({ l: n.label, t: n.type, c: n.config })]));
        const nextIds = new Set(proposal.dsl.nodes.map((n) => n.id));
        const changed = new Set<string>();
        let added = 0;
        let modified = 0;
        for (const n of proposal.dsl.nodes) {
          const sig = stableStringify({ l: n.label, t: n.type, c: n.config });
          if (!prevById.has(n.id)) {
            added += 1;
            changed.add(n.id);
          } else if (prevById.get(n.id) !== sig) {
            modified += 1;
            changed.add(n.id);
          }
        }
        const removed = prevDsl.nodes.filter((n) => !nextIds.has(n.id)).length;
        setHighlightedNodeIds(changed);
        setDslUndoStack((prev) => [...prev.slice(-9), prevDsl]);
        setDsl(proposal.dsl);
        syncCanvasFromDsl(proposal.dsl, undefined, { highlighted: changed });
        setLastTestRun(null);
        setNotice(`编排助手已更新画布：${proposal.summary}`);
        setCopilotMessages((prev) => [
          ...prev,
          {
            id: `prop_${proposal.proposalId}`,
            role: 'proposal',
            text: proposal.summary,
            proposal,
            diffSummary: { added, modified, removed },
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
          // Replace optimistic local user bubble instead of duplicating it once persisted (including [节点 xxx] focused prefix)
          if (role === 'user') {
            const dupIdx = prev.findIndex(
              (m) => m.id.startsWith('local_u_') && (m.text === text || m.text.endsWith(`] ${text}`)),
            );
            if (dupIdx >= 0) {
              const next = [...prev];
              next[dupIdx] = { id, role, text: prev[dupIdx]!.text };
              return next;
            }
          }
          return [...prev, { id, role, text }];
        });
      }
    });
  }, [connected, subscribeSession, copilotSessionId, syncCanvasFromDsl, refreshAll]);

  const loadGateEvidence = useCallback(
    async (runId: string, nodeId?: string) => {
      if (!connected) return;
      setLoadingEvidence(true);
      try {
        const ev = await invokeRpc<WorkflowGateEvidence>('workflow-orchestrator.getGateReviewEvidence', {
          runId,
          ...(nodeId ? { nodeId } : {}),
        });
        setGateEvidence(ev);
      } catch {
        setGateEvidence(null);
      } finally {
        setLoadingEvidence(false);
      }
    },
    [connected, invokeRpc],
  );

  const loadRunDetail = useCallback(
    async (runId: string, opts?: { hydrateSnapshot?: boolean }) => {
      if (!connected) return;
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.getRun',
        { runId },
      );
      setActiveRunDetail(detail);
      if (detail.run.isTestRun) {
        setLastTestRun(detail);
      }
      const isLive = detail.run.status === 'running' || detail.run.status === 'queued';
      setTestRunning(isLive);
      if (opts?.hydrateSnapshot && detail.run.definitionSnapshot) {
        dslRef.current = detail.run.definitionSnapshot;
        setDsl(detail.run.definitionSnapshot);
        syncCanvasFromDsl(detail.run.definitionSnapshot, detail.steps);
      } else if (detail.run.workflowSlug === dslRef.current.metadata.slug) {
        syncCanvasFromDsl(dslRef.current, detail.steps);
      }
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      if (detail.run.status === 'waiting_human') {
        void loadGateEvidence(detail.run.id, detail.run.pendingGateNodeId);
        setRightPane('run');
      } else if (isLive) {
        setGateEvidence(null);
        setRightPane('run');
      } else {
        setGateEvidence(null);
      }
    },
    [connected, invokeRpc, loadGateEvidence, syncCanvasFromDsl],
  );

  // Live WS subscription for active workflow run (real-time inline step tracking!)
  useEffect(() => {
    if (!connected || !subscribeWorkflowRun || !activeRunDetail?.run.id) return;
    const runId = activeRunDetail.run.id;
    return subscribeWorkflowRun(runId, (ev) => {
      if (ev.topic === 'workflow.step.updated') {
        const payload = ev.data as { step?: WorkflowStepRunRecord };
        if (payload?.step) {
          const updatedStep = payload.step;
          setActiveRunDetail((prev) => {
            if (!prev || prev.run.id !== runId) return prev;
            const idx = prev.steps.findIndex((s) => s.id === updatedStep.id);
            const nextSteps =
              idx >= 0 ? prev.steps.map((s, i) => (i === idx ? updatedStep : s)) : [...prev.steps, updatedStep];
            syncCanvasFromDsl(dslRef.current, nextSteps);
            const nextDetail = { ...prev, steps: nextSteps };
            if (prev.run.isTestRun) setLastTestRun(nextDetail);
            return nextDetail;
          });
          return;
        }
      }
      void loadRunDetail(runId);
      void refreshAll();
    });
  }, [connected, subscribeWorkflowRun, activeRunDetail?.run.id, loadRunDetail, refreshAll, syncCanvasFromDsl]);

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

  const selectedEdge = useMemo(
    () => (selectedEdgeIndex !== null ? dsl.edges[selectedEdgeIndex] ?? null : null),
    [dsl.edges, selectedEdgeIndex],
  );

  // Sync pin JSON editor when switching selected node
  useEffect(() => {
    if (!selectedNodeId) {
      setPinJsonDraft('');
      setPinJsonError('');
      return;
    }
    if (selectedNodeId in pinnedOutputs) {
      setPinJsonDraft(JSON.stringify(pinnedOutputs[selectedNodeId], null, 2));
    } else {
      setPinJsonDraft('{\n  "text": "mocked output"\n}');
    }
    setPinJsonError('');
  }, [selectedNodeId, pinnedOutputs]);

  const boundTeammateSlugSet = useMemo(
    () => new Set(projectTeammates.map((p) => p.teammate.slug)),
    [projectTeammates],
  );

  const aiTeammates = useMemo(() => teammates.filter((t) => (t.kind ?? 'ai') === 'ai'), [teammates]);
  const humanTeammates = useMemo(() => teammates.filter((t) => t.kind === 'human'), [teammates]);

  const filteredWorkflows = useMemo(() => {
    const q = leftSearch.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter((w) => `${w.name} ${w.slug}`.toLowerCase().includes(q));
  }, [workflows, leftSearch]);

  const filteredTeammates = useMemo(() => {
    const q = leftSearch.trim().toLowerCase();
    if (!q) return teammates;
    return teammates.filter((t) => `${t.displayName} ${t.slug} ${t.roleCategory}`.toLowerCase().includes(q));
  }, [teammates, leftSearch]);

  const buildCurrentInputs = (): Record<string, unknown> => {
    const out: Record<string, unknown> = { requirement: runInputText };
    for (const [k, spec] of Object.entries(dsl.inputs)) {
      if (k in structuredInputs) {
        out[k] = structuredInputs[k];
      } else if (k === 'requirement') {
        out[k] = runInputText;
      } else if (spec.default !== undefined) {
        out[k] = spec.default;
      }
    }
    return out;
  };

  const handleUpdateSelectedEdge = (condition: string) => {
    if (selectedEdgeIndex === null) return;
    const trimmed = condition.trim();
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      edges: dsl.edges.map((e, idx) =>
        idx === selectedEdgeIndex ? { from: e.from, to: e.to, ...(trimmed ? { condition: trimmed } : {}) } : e,
      ),
    };
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
  };

  const handleDeleteSelectedEdge = () => {
    if (selectedEdgeIndex === null) return;
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      edges: dsl.edges.filter((_e, idx) => idx !== selectedEdgeIndex),
    };
    setDslUndoStack((prev) => [...prev.slice(-9), dsl]);
    setSelectedEdgeIndex(null);
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
  };

  const handleAutoLayout = () => {
    const latest = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
    const laid = autoLayoutWorkflowDsl(latest);
    setDslUndoStack((prev) => [...prev.slice(-9), latest]);
    setDsl(laid);
    syncCanvasFromDsl(laid, activeRunDetail?.steps);
    setNotice('已按拓扑层次自动整理画布布局');
  };

  const handleAddSubWorkflowNode = (wf: WorkflowRecord) => {
    if (wf.slug === dsl.metadata.slug) {
      setNotice('不能把当前 SOP 嵌套为自身的子流程');
      return;
    }
    const idx = dsl.nodes.length + 1;
    const safeSlug = wf.slug.replace(/[^a-zA-Z0-9_]/g, '_');
    const id = `sub_${safeSlug.slice(0, 16)}_${idx}`;
    const prevLast = dsl.nodes[dsl.nodes.length - 1];
    const nextNode: WorkflowNode = {
      id,
      type: 'sub_workflow',
      label: `子流 · ${wf.name}`,
      config: {
        workflowSlug: wf.slug,
        versionPin: wf.version,
        requireVerified: Boolean(wf.lastVerifiedRunId),
        inputMapping: { requirement: '{{ inputs.requirement }}' },
      },
      ui: { x: 80 + ((idx - 1) % 4) * 268, y: 120 + Math.floor((idx - 1) / 4) * 145 },
    };
    const nextEdges = prevLast ? [...dsl.edges, { from: prevLast.id, to: id }] : dsl.edges;
    const nextDsl: WorkflowDslV1 = { ...dsl, nodes: [...dsl.nodes, nextNode], edges: nextEdges };
    setDslUndoStack((prev) => [...prev.slice(-9), dsl]);
    setDsl(nextDsl);
    setSelectedNodeId(id);
    setSelectedEdgeIndex(null);
    setRightPane('inspector');
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
    setNotice(`已引入子流程「${wf.name}」(${wf.slug} v${wf.version})`);
  };

  const handleDrillSubWorkflow = async (childSlug: string, versionPin?: number) => {
    try {
      const res = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.getWorkflow', {
        slugOrId: childSlug,
        ...(versionPin ? { version: versionPin } : {}),
      });
      setSubWorkflowStack((prev) => [...prev, { dsl: applyReactFlowToDsl(dsl, rfNodes, rfEdges), workflow: activeWorkflow }]);
      setActiveWorkflow(res.workflow);
      setDsl(res.workflow.definition);
      setSelectedNodeId(null);
      setSelectedEdgeIndex(null);
      syncCanvasFromDsl(res.workflow.definition);
      setNotice(`已下钻子流程：${res.workflow.name} (${res.workflow.slug} v${res.workflow.version})`);
    } catch (err) {
      setNotice(`无法打开子流程 ${childSlug}：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleReturnFromSubWorkflow = () => {
    if (subWorkflowStack.length === 0) return;
    const parent = subWorkflowStack[subWorkflowStack.length - 1]!;
    setSubWorkflowStack((prev) => prev.slice(0, -1));
    setActiveWorkflow(parent.workflow);
    setDsl(parent.dsl);
    setSelectedNodeId(null);
    setSelectedEdgeIndex(null);
    syncCanvasFromDsl(parent.dsl, activeRunDetail?.steps);
    setNotice(`已返回上层流程：${parent.dsl.metadata.name ?? parent.dsl.metadata.slug}`);
  };

  const updateSelectedNode = (patch: Partial<WorkflowNode>) => {
    if (!selectedNodeId) return;
    const curDsl = dslRef.current;
    const nextDsl: WorkflowDslV1 = {
      ...curDsl,
      nodes: curDsl.nodes.map((n) => (n.id === selectedNodeId ? { ...n, ...patch } : n)),
    };
    dslRef.current = nextDsl;
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
  };

  const updateSelectedNodeOverlay = (patch: Partial<WorkflowCapabilityOverlay>) => {
    if (!selectedNodeId) return;
    const curNode = dslRef.current.nodes.find((n) => n.id === selectedNodeId);
    if (!curNode) return;
    const cur = (curNode.config.capabilityOverlay as Partial<WorkflowCapabilityOverlay> | undefined) ?? {};
    const merged: WorkflowCapabilityOverlay = {
      extraSkills: patch.extraSkills ?? cur.extraSkills ?? [],
      disabledSkills: patch.disabledSkills ?? cur.disabledSkills ?? [],
      extraMcpTools: patch.extraMcpTools ?? cur.extraMcpTools ?? [],
      extraPlugins: patch.extraPlugins ?? cur.extraPlugins ?? [],
      ...(patch.permissionMode !== undefined
        ? patch.permissionMode
          ? { permissionMode: patch.permissionMode }
          : {}
        : cur.permissionMode
          ? { permissionMode: cur.permissionMode }
          : {}),
      ...(patch.worktreeMode !== undefined
        ? patch.worktreeMode
          ? { worktreeMode: patch.worktreeMode }
          : {}
        : cur.worktreeMode
          ? { worktreeMode: cur.worktreeMode }
          : {}),
      ...(patch.modelGroup !== undefined
        ? patch.modelGroup
          ? { modelGroup: patch.modelGroup }
          : {}
        : cur.modelGroup
          ? { modelGroup: cur.modelGroup }
          : {}),
      ...(patch.promptAppendix !== undefined
        ? patch.promptAppendix
          ? { promptAppendix: patch.promptAppendix }
          : {}
        : cur.promptAppendix
          ? { promptAppendix: cur.promptAppendix }
          : {}),
    };
    updateSelectedNode({ config: { ...curNode.config, capabilityOverlay: merged } });
  };

  const updateSelectedNodeContextConfig = (patch: Partial<WorkflowNodeContextConfig>) => {
    if (!selectedNodeId) return;
    const curNode = dslRef.current.nodes.find((n) => n.id === selectedNodeId);
    if (!curNode) return;
    const cur = (curNode.config.contextConfig as Partial<WorkflowNodeContextConfig> | undefined) ?? {};
    const merged: WorkflowNodeContextConfig = {
      readWikiPaths: patch.readWikiPaths ?? cur.readWikiPaths ?? [],
      upstreamMode: patch.upstreamMode ?? cur.upstreamMode ?? 'full',
      upstreamNodeIds: patch.upstreamNodeIds ?? cur.upstreamNodeIds ?? [],
      injectReworkLessons: patch.injectReworkLessons ?? cur.injectReworkLessons ?? true,
      ...(patch.writeWikiPath !== undefined
        ? patch.writeWikiPath
          ? { writeWikiPath: patch.writeWikiPath }
          : {}
        : cur.writeWikiPath
          ? { writeWikiPath: cur.writeWikiPath }
          : {}),
      ...(patch.maxContextTokens !== undefined
        ? { maxContextTokens: patch.maxContextTokens }
        : cur.maxContextTokens !== undefined
          ? { maxContextTokens: cur.maxContextTokens }
          : {}),
    };
    updateSelectedNode({ config: { ...curNode.config, contextConfig: merged } });
  };

  const updateWorkflowContextPolicy = (patch: Partial<WorkflowContextPolicy>) => {
    const cur = dsl.contextPolicy ?? {
      pinnedWikiPaths: [],
      snapshotMode: 'live_latest' as const,
      maxContextTokens: 6000,
      autoSnapshotOnComplete: true,
    };
    const nextDsl: WorkflowDslV1 = {
      ...dsl,
      contextPolicy: { ...cur, ...patch },
    };
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
  };

  const handleSyncOverlayToTeammate = async () => {
    if (!selectedNode || selectedNode.type !== 'teammate_agent') return;
    const slug = String(selectedNode.config.teammateSlug ?? '');
    const tm = teammates.find((t) => t.slug === slug);
    if (!tm) {
      setNotice('请先为该节点绑定一个 AI 伙伴再同步回写');
      return;
    }
    const ov = (selectedNode.config.capabilityOverlay as Partial<WorkflowCapabilityOverlay> | undefined) ?? {};
    const nextSkills = [...new Set([...tm.boundSkills, ...(ov.extraSkills ?? [])])].filter(
      (s) => !(ov.disabledSkills ?? []).includes(s),
    );
    const nextPlugins = [...new Set([...(tm.boundPlugins ?? []), ...(ov.extraPlugins ?? [])])];
    const nextMcp =
      tm.allowedMcpTools === '*'
        ? '*'
        : [...new Set([...tm.allowedMcpTools, ...(ov.extraMcpTools ?? [])])];
    setBusy(true);
    try {
      await invokeRpc('identity-team.upsertTeammate', {
        slug: tm.slug,
        displayName: tm.displayName,
        kind: tm.kind,
        roleCategory: tm.roleCategory,
        personaPrompt: tm.personaPrompt,
        defaultHarness: tm.defaultHarness,
        modelPolicy: {
          ...tm.modelPolicy,
          ...(ov.modelGroup ? { primaryRoute: ov.modelGroup } : {}),
        },
        permissionMode: ov.permissionMode ?? tm.permissionMode,
        worktreeMode: ov.worktreeMode ?? tm.worktreeMode,
        boundSkills: nextSkills,
        allowedMcpTools: nextMcp,
        boundPlugins: nextPlugins,
        wikiWritePaths: tm.wikiWritePaths,
      });
      setNotice(`已将节点增配的 Skills / MCP / Plugins 同步回写至伙伴 @${tm.slug}`);
      await refreshAll();
    } catch (err) {
      setNotice(`回写伙伴失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleInsertPromptVar = (token: string) => {
    if (!selectedNode) return;
    const cur = String(selectedNode.config.prompt ?? '');
    const el = promptInputRef.current;
    if (el) {
      const start = el.selectionStart ?? cur.length;
      const end = el.selectionEnd ?? cur.length;
      const next = `${cur.slice(0, start)}${token}${cur.slice(end)}`;
      updateSelectedNode({ config: { ...selectedNode.config, prompt: next } });
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
    } else {
      updateSelectedNode({ config: { ...selectedNode.config, prompt: `${cur}${cur ? ' ' : ''}${token}` } });
    }
  };

  const handleTogglePinSelectedNode = (forcePin?: boolean) => {
    if (!selectedNodeId) return;
    const currentlyPinned = selectedNodeId in pinnedOutputs;
    const shouldPin = forcePin ?? !currentlyPinned;
    if (!shouldPin) {
      const next = { ...pinnedOutputs };
      delete next[selectedNodeId];
      setPinnedOutputs(next);
      syncCanvasFromDsl(dsl, activeRunDetail?.steps, { pinned: next });
      setNotice(`已取消节点 ${selectedNodeId} 的 Pin Mock 冻结`);
      return;
    }
    try {
      const parsed = JSON.parse(pinJsonDraft || '{"text":"mocked output"}');
      const next = { ...pinnedOutputs, [selectedNodeId]: parsed };
      setPinnedOutputs(next);
      setPinJsonError('');
      syncCanvasFromDsl(dsl, activeRunDetail?.steps, { pinned: next });
      setNotice(`📌 已冻结节点 ${selectedNodeId} 为 Mock 输出（试跑 $0 跳过执行）`);
    } catch (err) {
      setPinJsonError(err instanceof Error ? err.message : 'JSON 格式无效');
    }
  };

  const handlePinRealStepOutput = (nodeId: string, output: unknown) => {
    const next = { ...pinnedOutputs, [nodeId]: output ?? { text: '' } };
    setPinnedOutputs(next);
    syncCanvasFromDsl(dsl, activeRunDetail?.steps, { pinned: next });
    setNotice(`📌 已将节点 ${nodeId} 的实测输出冻结为 Mock（后续调试可直接复用）`);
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
    setHighlightedNodeIds(new Set());
    setRightPane('run');
    setNotice('已启动非阻塞流式试跑，画布节点实时更新中…');
    try {
      const latestDsl = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.startTestRun',
        {
          definition: latestDsl,
          inputs: buildCurrentInputs(),
          ...(Object.keys(pinnedOutputs).length > 0 ? { pinnedOutputs } : {}),
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
          async: Boolean(subscribeWorkflowRun),
        },
      );
      setLastTestRun(detail);
      setActiveRunDetail(detail);
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      syncCanvasFromDsl(latestDsl, detail.steps);
      if (detail.run.status === 'succeeded') {
        setTestRunning(false);
        setNotice(`✅ 草稿试跑通过 (${detail.run.id.slice(-6)})！现在可点击「✓ 验真发布」`);
      } else if (detail.run.status === 'waiting_human') {
        setTestRunning(false);
        void loadGateEvidence(detail.run.id, detail.run.pendingGateNodeId);
        setNotice(`⏸ 试跑到达人工审阅关卡「${detail.run.pendingGateNodeId}」，可直接在右侧面板审核证据`);
      } else if (detail.run.status === 'failed' || detail.run.status === 'cancelled') {
        setTestRunning(false);
        setNotice(`❌ 试跑未通过（${detail.run.status}）：${detail.run.error ?? '请查看右侧执行日志或让编排助手修复'}`);
      }
      await refreshAll();
    } catch (err) {
      setTestRunning(false);
      setNotice(`试跑失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelActiveRun = async () => {
    if (!activeRunDetail) return;
    setBusy(true);
    try {
      const next = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.cancelRun',
        { runId: activeRunDetail.run.id, reason: '用户在画布主动停止运行' },
      );
      setActiveRunDetail(next);
      if (next.run.isTestRun) setLastTestRun(next);
      setTestRunning(false);
      syncCanvasFromDsl(dsl, next.steps);
      setNotice(`已停止运行 ${next.run.id.slice(-6)}`);
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleRunSingleNode = async (nodeId: string) => {
    setBusy(true);
    setNotice(`正在独立调试节点「${nodeId}」…`);
    try {
      const latestDsl = applyReactFlowToDsl(dsl, rfNodes, rfEdges);
      const res = await invokeRpc<{ run: WorkflowRunRecord; step: WorkflowStepRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.runSingleNode',
        {
          definition: latestDsl,
          nodeId,
          inputs: buildCurrentInputs(),
          ...(Object.keys(pinnedOutputs).length > 0 ? { pinnedOutputs } : {}),
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
        },
      );
      setActiveRunDetail({ run: res.run, steps: res.steps });
      syncCanvasFromDsl(latestDsl, res.steps);
      setRightPane('run');
      setNotice(
        `单步调试「${nodeId}」${res.step.status === 'succeeded' ? '成功' : res.step.status}（$${microsToUsd(res.step.costMicros).toFixed(4)}）`,
      );
      await refreshAll();
    } catch (err) {
      setNotice(`单步调试失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunWorkflow = async () => {
    setBusy(true);
    setTestRunning(true);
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
          inputs: buildCurrentInputs(),
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
          async: Boolean(subscribeWorkflowRun),
        },
      );
      setActiveRunDetail(detail);
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      if (detail.run.status !== 'running') setTestRunning(false);
      syncCanvasFromDsl(saved.workflow.definition, detail.steps);
      setRightPane('run');
      if (detail.run.status === 'waiting_human') {
        void loadGateEvidence(detail.run.id, detail.run.pendingGateNodeId);
      }
      setNotice(`已启动正式 SOP 运行 ${detail.run.id.slice(-8)}（画布实时追踪中）`);
      await refreshAll();
    } catch (err) {
      setTestRunning(false);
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
        contextPolicy: dsl.contextPolicy,
        nodes: dsl.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label, config: n.config })),
        edges: dsl.edges,
      });
      const focusLine =
        copilotFocusSelected && selectedNode
          ? `[定向修改焦点节点: ${selectedNode.id} (${selectedNode.label ?? selectedNode.id}) — 尽量保持其他节点不变]\n`
          : '';
      const wrappedPrompt = `[当前画布 DSL 快照]\n${currentDslSummary}\n${focusLine}\n[用户指令]\n${prompt}`;
      setCopilotMessages((prev) => [
        ...prev,
        {
          id: `local_u_${Date.now()}`,
          role: 'user',
          text: copilotFocusSelected && selectedNode ? `[节点 ${selectedNode.id}] ${prompt}` : prompt,
        },
      ]);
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
      }
      if (next.run.workflowSlug === dsl.metadata.slug) {
        syncCanvasFromDsl(dsl, next.steps);
      }
      if (next.run.status === 'waiting_human') {
        void loadGateEvidence(next.run.id, next.run.pendingGateNodeId);
      } else {
        setGateEvidence(null);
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
        boundSkills: [
          ...new Set([
            ...tmSelectedSkills,
            ...tmBoundSkills
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ]),
        ],
        boundPlugins: tmSelectedPlugins,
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

      {/* ================= TAB 1: VISUAL REACT FLOW DESIGNER + RIGHT FLOW COPILOT / INSPECTOR / LIVE RUN ================= */}
      {tab === 'designer' && (
        <div className="rk-wf-designer">
          {/* Left Rail: Search + Saved SOPs (Open or Embed as Sub-Workflow) + Reuse-First Teammates + Nodes */}
          <aside className="rk-wf-left-rail">
            <input
              className="rk-field"
              placeholder="搜索 SOP 或伙伴…"
              value={leftSearch}
              onChange={(e) => setLeftSearch(e.target.value)}
            />

            <div className="rk-approval-head">
              <strong style={{ fontSize: 12.5 }}>SOP 流程 ({filteredWorkflows.length})</strong>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  const fresh = createStarterLoopForgeDsl(`sop-${Date.now().toString().slice(-4)}`, '新项目 SOP');
                  setActiveWorkflow(null);
                  setSubWorkflowStack([]);
                  setSelectedNodeId(null);
                  setSelectedEdgeIndex(null);
                  setLastTestRun(null);
                  setHighlightedNodeIds(new Set());
                  setDsl(fresh);
                  syncCanvasFromDsl(fresh);
                }}
              >
                + 新建
              </button>
            </div>
            <div className="rk-wf-list">
              {filteredWorkflows.map((wf) => (
                <div key={wf.id} className="rk-subwf-row">
                  <button
                    type="button"
                    className={`rk-wf-list-item${activeWorkflow?.id === wf.id ? ' active' : ''}`}
                    onClick={() => {
                      setActiveWorkflow(wf);
                      setSubWorkflowStack([]);
                      setSelectedNodeId(null);
                      setSelectedEdgeIndex(null);
                      setLastTestRun(null);
                      setHighlightedNodeIds(new Set());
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
                      <span className="rk-truncate">{wf.slug}</span>
                      <span>v{wf.version}</span>
                    </div>
                  </button>
                  {wf.slug !== dsl.metadata.slug && (
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      title={`作为可复用子流程节点嵌入当前画布 (${wf.slug} v${wf.version})`}
                      onClick={() => handleAddSubWorkflowNode(wf)}
                    >
                      +子流
                    </button>
                  )}
                </div>
              ))}
              {filteredWorkflows.length === 0 && (
                <div className="rk-sb-empty-hint">暂无匹配 SOP，可在右侧「编排助手」描述你的流程。</div>
              )}
            </div>

            {/* Reuse-First Teammate Pool (no truncation!) */}
            <div className="rk-approval-head" style={{ marginTop: 6 }}>
              <span className="rk-section-label" style={{ margin: 0 }}>
                伙伴池 ({filteredTeammates.length})
              </span>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setTab('teammates')}>
                + 新建
              </button>
            </div>
            <div className="rk-wf-palette">
              {filteredTeammates.length === 0 ? (
                <div className="rk-sb-empty-hint">暂无匹配伙伴，可在右侧让编排助手按需创建。</div>
              ) : (
                filteredTeammates.map((tm) => (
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

            <div className="rk-section-label" style={{ marginTop: 6 }}>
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
            {/* Sub-Workflow Drill-Down Breadcrumb (B2.6-A) */}
            {subWorkflowStack.length > 0 && (
              <div className="rk-wf-breadcrumb">
                <div className="rk-capsules">
                  {subWorkflowStack.map((frame, i) => (
                    <span key={i}>
                      <strong>{frame.dsl.metadata.name ?? frame.dsl.metadata.slug}</strong>
                      <span style={{ margin: '0 6px' }}>›</span>
                    </span>
                  ))}
                  <span className="rk-pill font-mono">
                    子流程：{dsl.metadata.name ?? dsl.metadata.slug} (v{dsl.metadata.version})
                  </span>
                </div>
                <button type="button" className="rk-btn-outline" onClick={handleReturnFromSubWorkflow}>
                  ← 返回上层流程
                </button>
              </div>
            )}

            {/* Streamlined Enterprise Toolbar */}
            <div className="rk-wf-toolbar">
              <div className="rk-wf-toolbar-group">
                <input
                  className="rk-field"
                  style={{ width: 175 }}
                  value={dsl.metadata.name ?? ''}
                  onChange={(e) => {
                    const next = { ...dsl, metadata: { ...dsl.metadata, name: e.target.value } };
                    setDsl(next);
                    setYamlText(dslToYamlText(next));
                  }}
                  placeholder="SOP 流程名称"
                />
                <button
                  type="button"
                  className={showSettingsDrawer ? 'rk-btn-solid' : 'rk-btn-outline'}
                  title="配置入参、版本历史与项目上下文工程策略"
                  onClick={() => setShowSettingsDrawer((v) => !v)}
                >
                  参数·上下文·v{activeWorkflow?.version ?? dsl.metadata.version}
                  {activeWorkflow?.lastVerifiedRunId ? ' ✓' : ''} ▾
                </button>
                {dslUndoStack.length > 0 && (
                  <button type="button" className="rk-btn-ghost-sm" onClick={handleUndoDsl}>
                    撤销 ({dslUndoStack.length})
                  </button>
                )}
              </div>

              <div className="rk-wf-toolbar-group">
                <button type="button" className="rk-btn-ghost-sm" title="按拓扑层次自动整理画布节点" onClick={handleAutoLayout}>
                  整理布局
                </button>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => setShowYamlPane((v) => !v)}>
                  {showYamlPane ? '隐藏 YAML' : 'YAML'}
                </button>
                {testRunning && activeRunDetail ? (
                  <button type="button" className="rk-btn-danger" disabled={busy} onClick={() => void handleCancelActiveRun()}>
                    ■ 停止运行
                  </button>
                ) : (
                  <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleTestRunDraft()}>
                    ▶ 试跑测试
                  </button>
                )}
                <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(false)}>
                  存草稿
                </button>
                <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveWorkflow(true)}>
                  {lastTestRun?.run.status === 'succeeded' ? '✓ 验真发布' : '保存并发布'}
                </button>
                <button type="button" className="rk-btn-ghost-sm" disabled={busy} onClick={() => void handleRunWorkflow()}>
                  正式运行
                </button>
              </div>
            </div>

            {/* Collapsible SOP Settings: Slug / Structured Inputs / Context Policy / Version History (B2.6-A/C) */}
            {showSettingsDrawer && (
              <div className="rk-wf-settings-drawer">
                <div className="rk-rp-stack" style={{ gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>标识与运行入参</strong>
                  <label className="rk-wf-field-label">
                    <span>SOP Slug</span>
                    <input
                      className="rk-field font-mono"
                      value={dsl.metadata.slug}
                      onChange={(e) => {
                        const next = { ...dsl, metadata: { ...dsl.metadata, slug: e.target.value } };
                        setDsl(next);
                        setYamlText(dslToYamlText(next));
                      }}
                    />
                  </label>
                  <label className="rk-wf-field-label">
                    <span>默认入参 requirement</span>
                    <input
                      className="rk-field"
                      value={runInputText}
                      onChange={(e) => setRunInputText(e.target.value)}
                      placeholder="测试/正式运行的需求描述…"
                    />
                  </label>
                  {Object.entries(dsl.inputs)
                    .filter(([k]) => k !== 'requirement')
                    .map(([k, spec]) => (
                      <label key={k} className="rk-wf-field-label">
                        <span>
                          入参 {k} ({spec.type})
                        </span>
                        <input
                          className="rk-field"
                          value={structuredInputs[k] ?? String(spec.default ?? '')}
                          onChange={(e) => setStructuredInputs((prev) => ({ ...prev, [k]: e.target.value }))}
                          placeholder={spec.description ?? `输入 ${k}`}
                        />
                      </label>
                    ))}
                </div>

                <div className="rk-rp-stack" style={{ gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>SOP 上下文工程策略</strong>
                  <label className="rk-wf-field-label">
                    <span>文档版本一致性模式</span>
                    <select
                      className="rk-field"
                      value={dsl.contextPolicy?.snapshotMode ?? 'live_latest'}
                      onChange={(e) =>
                        updateWorkflowContextPolicy({
                          snapshotMode: e.target.value as 'live_latest' | 'pin_on_run_start',
                        })
                      }
                    >
                      <option value="live_latest">live_latest（实时读最新 Wiki）</option>
                      <option value="pin_on_run_start">pin_on_run_start（启动瞬间锁定 Wiki 快照防漂移）</option>
                    </select>
                  </label>
                  <label className="rk-capsules" style={{ fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={dsl.contextPolicy?.autoSnapshotOnComplete !== false}
                      onChange={(e) => updateWorkflowContextPolicy({ autoSnapshotOnComplete: e.target.checked })}
                    />
                    <span>SOP 正式运行完成后自动打上下文里程碑快照</span>
                  </label>
                  <div className="rk-wf-field-label">
                    <span>全局必读基线 Wiki（Pinned）</span>
                    <div className="rk-chip-picker">
                      {wikiPages.length === 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>当前项目尚无 Wiki 页面</span>
                      ) : (
                        wikiPages.slice(0, 10).map((wp) => {
                          const pinned = (dsl.contextPolicy?.pinnedWikiPaths ?? []).includes(wp.path);
                          return (
                            <button
                              key={wp.id}
                              type="button"
                              className={`rk-chip-toggle font-mono${pinned ? ' selected' : ''}`}
                              onClick={() => {
                                const cur = dsl.contextPolicy?.pinnedWikiPaths ?? [];
                                const next = pinned ? cur.filter((p) => p !== wp.path) : [...cur, wp.path];
                                updateWorkflowContextPolicy({ pinnedWikiPaths: next });
                              }}
                            >
                              {wp.path}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                <div className="rk-rp-stack" style={{ gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>SOP 版本历史与回滚 ({workflowVersions.length})</strong>
                  {workflowVersions.length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>保存后自动记录不可变版本序列。</span>
                  ) : (
                    <div className="rk-wf-list" style={{ maxHeight: 130, overflowY: 'auto' }}>
                      {workflowVersions.map((ver) => (
                        <div key={ver.id} className="rk-approval-head" style={{ fontSize: 11.5 }}>
                          <span className="font-mono">
                            v{ver.version} · {ver.status}
                            {ver.isDefault ? ' (当前)' : ''}
                            {ver.lastVerifiedRunId ? ' ✓' : ''}
                          </span>
                          {!ver.isDefault && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={async () => {
                                const rolled = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>(
                                  'workflow-orchestrator.rollbackWorkflowVersion',
                                  { slug: ver.slug, version: ver.version },
                                );
                                setActiveWorkflow(rolled.workflow);
                                setDsl(rolled.workflow.definition);
                                syncCanvasFromDsl(rolled.workflow.definition);
                                setNotice(`已回滚 ${ver.slug} 至 v${ver.version}`);
                                await refreshAll();
                              }}
                            >
                              回滚此版
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Live Inline Execution Status Banner right inside Designer */}
            {(testRunning || lastTestRun || activeRunDetail) && (
              <div className="rk-wf-testbar">
                {testRunning ? (
                  <div className="rk-capsules">
                    <span className="rk-pill-warn">运行追踪中…</span>
                    <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {activeRunDetail
                        ? `${activeRunDetail.run.id.slice(-8)} · 已产生 ${activeRunDetail.steps.length} 步 · $${microsToUsd(activeRunDetail.run.spentMicros).toFixed(4)}`
                        : '正在非阻塞执行画布节点…'}
                    </span>
                  </div>
                ) : (activeRunDetail ?? lastTestRun) ? (
                  <div className="rk-capsules">
                    <span
                      className={
                        (activeRunDetail ?? lastTestRun)!.run.status === 'succeeded'
                          ? 'rk-pill-ok'
                          : (activeRunDetail ?? lastTestRun)!.run.status === 'failed' ||
                              (activeRunDetail ?? lastTestRun)!.run.status === 'waiting_human'
                            ? 'rk-pill-warn'
                            : 'rk-pill'
                      }
                    >
                      状态：{STEP_STATUS_LABELS[(activeRunDetail ?? lastTestRun)!.run.status] ?? (activeRunDetail ?? lastTestRun)!.run.status}
                    </span>
                    <span className="font-mono tabular-nums" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      {(activeRunDetail ?? lastTestRun)!.run.id.slice(-8)} · {(activeRunDetail ?? lastTestRun)!.steps.length} 步 · $
                      {microsToUsd((activeRunDetail ?? lastTestRun)!.run.spentMicros).toFixed(4)}
                    </span>
                    {Object.keys(pinnedOutputs).length > 0 && (
                      <span className="rk-pill">📌 {Object.keys(pinnedOutputs).length} 节点已冻结 Mock</span>
                    )}
                    {(activeRunDetail ?? lastTestRun)!.run.error && (
                      <span className="rk-truncate" style={{ fontSize: 11.5, color: 'var(--status-danger)', maxWidth: 280 }}>
                        {(activeRunDetail ?? lastTestRun)!.run.error}
                      </span>
                    )}
                  </div>
                ) : null}

                <div className="rk-capsules">
                  {(activeRunDetail ?? lastTestRun)?.run.status === 'waiting_human' && (
                    <button type="button" className="rk-btn-solid" onClick={() => setRightPane('run')}>
                      同屏审阅审批 →
                    </button>
                  )}
                  {(activeRunDetail ?? lastTestRun)?.run.status === 'failed' && (
                    <button
                      type="button"
                      className="rk-btn-outline"
                      onClick={() =>
                        void handleSendCopilot(
                          `刚才运行失败了，错误为：${(activeRunDetail ?? lastTestRun)!.run.error ?? '未知错误'}。请帮我检查节点配置或伙伴设定并修复后重新推到画布。`,
                        )
                      }
                    >
                      让编排助手修复
                    </button>
                  )}
                  <button type="button" className="rk-btn-ghost-sm" onClick={() => setRightPane('run')}>
                    内联执行日志
                  </button>
                </div>
              </div>
            )}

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
                    setSelectedEdgeIndex(null);
                    setRightPane('inspector');
                  }}
                  onNodeDoubleClick={(_ev, node) => {
                    const target = dsl.nodes.find((n) => n.id === node.id);
                    if (target?.type === 'sub_workflow' && typeof target.config.workflowSlug === 'string' && target.config.workflowSlug) {
                      const vPin = typeof target.config.versionPin === 'number' ? target.config.versionPin : undefined;
                      void handleDrillSubWorkflow(target.config.workflowSlug, vPin);
                    }
                  }}
                  onEdgeClick={(_ev, edge) => {
                    const idx = dsl.edges.findIndex((e) => e.from === edge.source && e.to === edge.target);
                    if (idx >= 0) {
                      setSelectedEdgeIndex(idx);
                      setSelectedNodeId(null);
                      setRightPane('inspector');
                    }
                  }}
                  onPaneClick={() => {
                    setSelectedNodeId(null);
                    setSelectedEdgeIndex(null);
                  }}
                  fitView
                >
                  <Background gap={18} size={1} />
                  <Controls />
                </ReactFlow>
              </div>

              {showYamlPane && (
                <div className="rk-wf-yaml-pane">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12 }}>YAML 双向无损真源</strong>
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

          {/* Right Pane: 3 Clean Tabs — Flow Copilot | Node & Edge Inspector | Inline Run & Same-Screen Gate */}
          {rightPane && (
            <aside className="rk-wf-right-pane">
              <div className="rk-wf-right-tabs">
                <button
                  type="button"
                  className={`rk-wf-right-tab${rightPane === 'copilot' ? ' active' : ''}`}
                  onClick={() => setRightPane('copilot')}
                >
                  编排助手
                </button>
                <button
                  type="button"
                  className={`rk-wf-right-tab${rightPane === 'inspector' ? ' active' : ''}`}
                  onClick={() => setRightPane('inspector')}
                >
                  {selectedEdge ? '连线条件' : selectedNode ? '节点属性' : '属性'}
                </button>
                <button
                  type="button"
                  className={`rk-wf-right-tab${rightPane === 'run' ? ' active' : ''}`}
                  onClick={() => setRightPane('run')}
                >
                  执行与审批{activeRunDetail?.run.status === 'waiting_human' ? ' ●' : ''}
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
                          描述你的研发/交付流程：我会优先复用已有伙伴与已验真子流程（Sub-Workflow），按节点精准叠加 Skills / MCP / Plugin，生成画布并支持即时试跑。
                        </p>
                        <div className="rk-wf-copilot-chips">
                          {[
                            '按「需求拆解 → 编码实现 → 脚本单测 → 真人架构师审批」编排一条 SOP，优先复用现有伙伴和子流程',
                            '检查当前可用 Skills 和 MCP，给编码节点叠加合适的能力并开启启动锁版上下文策略',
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
                                {m.diffSummary && (
                                  <span className="rk-pill tabular-nums">
                                    +{m.diffSummary.added} 新增 · ~{m.diffSummary.modified} 修改
                                    {m.diffSummary.removed > 0 ? ` · -${m.diffSummary.removed}` : ''}
                                  </span>
                                )}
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
                    {selectedNode && (
                      <label className="rk-capsules" style={{ fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={copilotFocusSelected}
                          onChange={(e) => setCopilotFocusSelected(e.target.checked)}
                        />
                        <span>仅针对选中节点「{selectedNode.label ?? selectedNode.id}」定向修改</span>
                      </label>
                    )}
                    <textarea
                      className="rk-field"
                      rows={3}
                      placeholder="描述你要的节点、子流程复用、能力叠加或审批流（Ctrl+Enter 发送）…"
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
                        优先复用伙伴与子流程 · 变更高亮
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
              ) : rightPane === 'run' ? (
                <div className="rk-wf-inspector-body">
                  {activeRunDetail ? (
                    <>
                      <div className="rk-wf-section-card">
                        <div className="rk-approval-head">
                          <strong style={{ fontSize: 12.5 }}>
                            {activeRunDetail.run.isTestRun ? '草稿试跑' : '正式运行'} · {activeRunDetail.run.id.slice(-8)}
                          </strong>
                          <span
                            className={
                              activeRunDetail.run.status === 'succeeded'
                                ? 'rk-pill-ok'
                                : activeRunDetail.run.status === 'failed' || activeRunDetail.run.status === 'waiting_human'
                                  ? 'rk-pill-warn'
                                  : 'rk-pill'
                            }
                          >
                            {STEP_STATUS_LABELS[activeRunDetail.run.status] ?? activeRunDetail.run.status}
                          </span>
                        </div>
                        <div className="rk-orca-worker-meta font-mono tabular-nums">
                          <span>花费: ${microsToUsd(activeRunDetail.run.spentMicros).toFixed(4)}</span>
                          <span>步骤: {activeRunDetail.steps.length}</span>
                          {activeRunDetail.run.contextSnapshotId && (
                            <span>锁版: {activeRunDetail.run.contextSnapshotId.slice(-6)}</span>
                          )}
                        </div>
                        <div className="rk-capsules">
                          {activeRunDetail.run.status === 'running' && (
                            <button type="button" className="rk-btn-danger" disabled={busy} onClick={() => void handleCancelActiveRun()}>
                              ■ 停止
                            </button>
                          )}
                          {onBorrowWorkspace && (
                            <button
                              type="button"
                              className="rk-btn-outline"
                              onClick={() => onBorrowWorkspace(activeRunDetail.run.workingDir, activeRunDetail.run.id)}
                            >
                              借用工作区
                            </button>
                          )}
                          <button type="button" className="rk-btn-ghost-sm" onClick={() => setTab('runs')}>
                            完整记录 ↗
                          </button>
                        </div>
                      </div>

                      {activeRunDetail.run.status === 'waiting_human' && (
                        <GateEvidenceCard
                          compact
                          run={activeRunDetail.run}
                          resolvedApprovers={resolvedApprovers}
                          evidence={gateEvidence}
                          loadingEvidence={loadingEvidence}
                          gateComment={gateComment}
                          onGateCommentChange={setGateComment}
                          rejectTargetId={rejectTargetId}
                          onRejectTargetChange={setRejectTargetId}
                          busy={busy}
                          onDecision={(d) => void handleGateAction(d)}
                          onRefreshEvidence={() => void loadGateEvidence(activeRunDetail.run.id, activeRunDetail.run.pendingGateNodeId)}
                          {...(onOpenPreviewUrl ? { onOpenPreviewUrl } : {})}
                          onDrillChildRun={(cid) => void loadRunDetail(cid)}
                        />
                      )}

                      <div className="rk-section-label">节点检查点 ({activeRunDetail.steps.length})</div>
                      {activeRunDetail.steps.map((s) => (
                        <div key={s.id} className="rk-wf-section-card">
                          <div className="rk-approval-head">
                            <span className="font-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                              {s.nodeId}
                            </span>
                            <span className={s.status === 'failed' || s.status === 'waiting_human' ? 'rk-pill-warn' : 'rk-pill-ok'}>
                              {STEP_STATUS_LABELS[s.status] ?? s.status}
                            </span>
                          </div>
                          <div className="rk-orca-worker-meta font-mono tabular-nums">
                            <span>#{s.attempt}</span>
                            <span>${microsToUsd(s.costMicros).toFixed(4)}</span>
                            {s.startedAtMs && s.finishedAtMs && <span>{formatDurationMs(s.finishedAtMs - s.startedAtMs)}</span>}
                            {s.reusedFromStepId && <span>{s.reusedFromStepId === 'pin_mock' ? 'Mock' : '复用 $0'}</span>}
                          </div>
                          {s.sessionId && s.status === 'running' && (
                            <LiveStepSessionTelemetry
                              sessionId={s.sessionId}
                              running
                              startedAtMs={s.startedAtMs}
                              {...(subscribeSession ? { subscribeSession } : {})}
                              {...(onOpenSession ? { onOpenSession } : {})}
                            />
                          )}
                          {s.error && <div className="rk-orca-error-banner">{s.error}</div>}
                          {s.output !== undefined && (
                            <pre className="rk-diff-pre font-mono" style={{ maxHeight: 110 }}>
                              {typeof s.output === 'string' ? s.output : JSON.stringify(s.output, null, 2)}
                            </pre>
                          )}
                          <div className="rk-capsules">
                            {s.sessionId && s.status !== 'running' && onOpenSession && (
                              <button
                                type="button"
                                className="rk-btn-ghost-sm"
                                onClick={() => onOpenSession(s.sessionId!)}
                              >
                                查看会话 ↗
                              </button>
                            )}
                            {s.status === 'succeeded' && (
                              <button
                                type="button"
                                className="rk-btn-ghost-sm"
                                onClick={() => handlePinRealStepOutput(s.nodeId, s.output)}
                              >
                                📌 冻结为 Mock
                              </button>
                            )}
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              disabled={busy}
                              onClick={() => void handleReplayNode(s.nodeId)}
                            >
                              从此重跑 ($0)
                            </button>
                          </div>
                        </div>
                      ))}
                    </>
                  ) : (
                    <div className="rk-sb-empty-hint">点击顶栏「▶ 试跑测试」或选中节点点击「▶ 仅测此步」，可在此实时追踪执行与同屏审批。</div>
                  )}
                </div>
              ) : selectedEdge ? (
                <div className="rk-wf-inspector-body">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12.5 }}>
                      连线条件 · {selectedEdge.from} → {selectedEdge.to}
                    </strong>
                    <button type="button" className="rk-btn-danger" onClick={handleDeleteSelectedEdge}>
                      删除连线
                    </button>
                  </div>
                  <div className="rk-wf-field-label">
                    <span>常用条件预设</span>
                    <div className="rk-chip-picker">
                      {[
                        { label: '默认（成功通过）', val: '' },
                        { label: '成功通过', val: "status == 'succeeded'" },
                        { label: '脚本退出码 0', val: 'output.exitCode == 0' },
                        { label: '失败路由', val: "status == 'failed'" },
                        { label: '打回返工边', val: 'loop:rework' },
                      ].map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          className={`rk-chip-toggle${(selectedEdge.condition ?? '') === preset.val ? ' selected' : ''}`}
                          onClick={() => handleUpdateSelectedEdge(preset.val)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <label className="rk-wf-field-label">
                    <span>自定义条件表达式</span>
                    <input
                      className="rk-field font-mono"
                      placeholder="例如 output.exitCode == 0 或 loop:rework"
                      value={selectedEdge.condition ?? ''}
                      onChange={(e) => handleUpdateSelectedEdge(e.target.value)}
                    />
                  </label>
                </div>
              ) : selectedNode ? (
                <div className="rk-wf-inspector-body">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12.5 }}>
                      {NODE_TYPE_LABELS[selectedNode.type]} · {selectedNode.id}
                    </strong>
                    <button type="button" className="rk-btn-danger" onClick={handleDeleteSelectedNode}>
                      删除
                    </button>
                  </div>

                  {/* Single-Node Test / Pin Mock / Ask Copilot Quick Actions (B2.6-A/B) */}
                  <div className="rk-capsules">
                    <button
                      type="button"
                      className="rk-btn-solid"
                      disabled={busy}
                      title="仅独立运行此节点（复用已冻结的上游 Pin Mock，零等待）"
                      onClick={() => void handleRunSingleNode(selectedNode.id)}
                    >
                      ▶ 仅测此步
                    </button>
                    <button
                      type="button"
                      className={selectedNode.id in pinnedOutputs ? 'rk-btn-solid' : 'rk-btn-outline'}
                      onClick={() => handleTogglePinSelectedNode()}
                    >
                      {selectedNode.id in pinnedOutputs ? '取消 Mock' : '冻结 Mock'}
                    </button>
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={() => {
                        setCopilotFocusSelected(true);
                        setRightPane('copilot');
                      }}
                    >
                      问助手改此步
                    </button>
                  </div>

                  {/* Pin Mock Inline JSON Editor */}
                  {selectedNode.id in pinnedOutputs && (
                    <div className="rk-wf-section-card">
                      <div className="rk-approval-head">
                        <strong style={{ fontSize: 11.5 }}>📌 冻结 Mock 数据（仅调试态生效，$0）</strong>
                        <button type="button" className="rk-btn-ghost-sm" onClick={() => handleTogglePinSelectedNode(true)}>
                          应用 JSON
                        </button>
                      </div>
                      <textarea
                        className="rk-field font-mono"
                        rows={3}
                        value={pinJsonDraft}
                        onChange={(e) => setPinJsonDraft(e.target.value)}
                      />
                      {pinJsonError && <div className="rk-orca-error-banner">{pinJsonError}</div>}
                    </div>
                  )}

                  <label className="rk-wf-field-label">
                    <span>显示名称</span>
                    <input
                      className="rk-field"
                      value={selectedNode.label ?? ''}
                      onChange={(e) => updateSelectedNode({ label: e.target.value })}
                    />
                  </label>

                  {selectedNode.type === 'sub_workflow' && (
                    <>
                      <label className="rk-wf-field-label">
                        <span>嵌入已有 SOP 子流程（Reuse-First）</span>
                        <select
                          className="rk-field"
                          value={String(selectedNode.config.workflowSlug ?? '')}
                          onChange={(e) => {
                            const picked = workflows.find((w) => w.slug === e.target.value);
                            updateSelectedNode({
                              label: picked ? `子流 · ${picked.name}` : selectedNode.label,
                              config: {
                                ...selectedNode.config,
                                workflowSlug: e.target.value || undefined,
                                ...(picked ? { versionPin: picked.version } : {}),
                              },
                            });
                          }}
                        >
                          <option value="">请选择可复用 SOP…</option>
                          {workflows
                            .filter((w) => w.slug !== dsl.metadata.slug)
                            .map((w) => (
                              <option key={w.id} value={w.slug}>
                                {w.name} ({w.slug} v{w.version}
                                {w.lastVerifiedRunId ? ' · 已验真' : ''})
                              </option>
                            ))}
                        </select>
                      </label>
                      <div className="rk-form-row">
                        <label className="rk-wf-field-label" style={{ flex: 1 }}>
                          <span>锁定版本（留空跟最新）</span>
                          <input
                            className="rk-field font-mono"
                            type="number"
                            min={1}
                            value={selectedNode.config.versionPin ? String(selectedNode.config.versionPin) : ''}
                            onChange={(e) =>
                              updateSelectedNode({
                                config: {
                                  ...selectedNode.config,
                                  versionPin: e.target.value ? Number(e.target.value) : undefined,
                                },
                              })
                            }
                          />
                        </label>
                        <label className="rk-wf-field-label" style={{ flex: 1 }}>
                          <span>子流预算上限 (USD)</span>
                          <input
                            className="rk-field font-mono"
                            type="number"
                            min={0.1}
                            step={0.5}
                            value={selectedNode.config.budgetCapUsd ? String(selectedNode.config.budgetCapUsd) : ''}
                            onChange={(e) =>
                              updateSelectedNode({
                                config: {
                                  ...selectedNode.config,
                                  budgetCapUsd: e.target.value ? Number(e.target.value) : undefined,
                                },
                              })
                            }
                          />
                        </label>
                      </div>
                      <label className="rk-capsules" style={{ fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={Boolean(selectedNode.config.requireVerified)}
                          onChange={(e) =>
                            updateSelectedNode({
                              config: { ...selectedNode.config, requireVerified: e.target.checked },
                            })
                          }
                        />
                        <span>仅允许运行已试跑验真（Verified）的子流程版本</span>
                      </label>
                      {typeof selectedNode.config.workflowSlug === 'string' && selectedNode.config.workflowSlug && (
                        <button
                          type="button"
                          className="rk-btn-outline"
                          onClick={() =>
                            void handleDrillSubWorkflow(
                              String(selectedNode.config.workflowSlug),
                              typeof selectedNode.config.versionPin === 'number' ? selectedNode.config.versionPin : undefined,
                            )
                          }
                        >
                          下钻查看子流程画布 →
                        </button>
                      )}
                    </>
                  )}

                  {selectedNode.type === 'teammate_agent' && (
                    <>
                      <label className="rk-wf-field-label">
                        <span>绑定基础 AI 伙伴（底座定型）</span>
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
                        <span>上下文延续策略（Isolate）</span>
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
                          <option value="resume_on_rework">resume_on_rework（打回返工续接原会话）</option>
                          <option value="share_run_session">share_run_session（同 Run 串联节点共享上下文）</option>
                          <option value="fresh">fresh（每次新建干净上下文）</option>
                        </select>
                      </label>

                      {/* Prompt Editor + Context-Aware {{ Variable Picker Bar (B2.6-B) */}
                      <div className="rk-wf-field-label">
                        <span>Prompt 模板（点选下方变量芯片快速插入）</span>
                        <div className="rk-var-bar">
                          <button
                            type="button"
                            className="rk-var-chip font-mono"
                            onClick={() => handleInsertPromptVar('{{ inputs.requirement }}')}
                          >
                            inputs.requirement
                          </button>
                          {dsl.nodes
                            .filter((n) => n.id !== selectedNode.id)
                            .slice(0, 6)
                            .map((up) => (
                              <button
                                key={up.id}
                                type="button"
                                className="rk-var-chip font-mono"
                                onClick={() => handleInsertPromptVar(`{{ nodes.${up.id}.output.text }}`)}
                              >
                                {up.id}.output
                              </button>
                            ))}
                          {wikiPages.slice(0, 3).map((wp) => (
                            <button
                              key={wp.id}
                              type="button"
                              className="rk-var-chip font-mono"
                              onClick={() => handleInsertPromptVar(`wiki://${wp.path}`)}
                            >
                              {wp.path.replace(/^wiki\//, '')}
                            </button>
                          ))}
                          {projectAssets.slice(0, 2).map((a) => (
                            <button
                              key={a.id}
                              type="button"
                              className="rk-var-chip font-mono"
                              onClick={() => handleInsertPromptVar(a.uri)}
                            >
                              raw/{a.name}
                            </button>
                          ))}
                        </div>
                        <textarea
                          ref={promptInputRef}
                          className="rk-field"
                          rows={4}
                          value={String(selectedNode.config.prompt ?? '')}
                          onChange={(e) =>
                            updateSelectedNode({ config: { ...selectedNode.config, prompt: e.target.value } })
                          }
                        />
                      </div>

                      {/* Visual Capability Overlay: Extra Skills / MCP / Plugins (B2.6-B) */}
                      <div className="rk-wf-section-card">
                        <div className="rk-approval-head">
                          <strong style={{ fontSize: 12 }}>节点能力增量叠加（Overlay）</strong>
                          {Boolean(selectedNode.config.teammateSlug) && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              disabled={busy}
                              onClick={() => void handleSyncOverlayToTeammate()}
                            >
                              同步回伙伴
                            </button>
                          )}
                        </div>
                        {(() => {
                          const ov = (selectedNode.config.capabilityOverlay as Partial<WorkflowCapabilityOverlay> | undefined) ?? {};
                          const extraSkills = ov.extraSkills ?? [];
                          const extraMcp = ov.extraMcpTools ?? [];
                          const extraPlugins = ov.extraPlugins ?? [];
                          return (
                            <>
                              <div className="rk-wf-field-label">
                                <span>叠加 Skills ({extraSkills.length})</span>
                                <div className="rk-chip-picker">
                                  {installedSkills.length === 0 ? (
                                    <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>暂无已发现 Skill</span>
                                  ) : (
                                    installedSkills.map((sk) => {
                                      const on = extraSkills.includes(sk.slug);
                                      return (
                                        <button
                                          key={sk.slug}
                                          type="button"
                                          className={`rk-chip-toggle${on ? ' selected' : ''}`}
                                          title={sk.description}
                                          onClick={() =>
                                            updateSelectedNodeOverlay({
                                              extraSkills: on
                                                ? extraSkills.filter((s) => s !== sk.slug)
                                                : [...extraSkills, sk.slug],
                                            })
                                          }
                                        >
                                          {sk.slug}
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              </div>

                              <div className="rk-wf-field-label">
                                <span>叠加 MCP 工具 ({extraMcp.length})</span>
                                <div className="rk-chip-picker">
                                  {approvedMcpTools.length === 0 ? (
                                    <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>暂无已授权外部 MCP 工具</span>
                                  ) : (
                                    approvedMcpTools.slice(0, 16).map((t) => {
                                      const on = extraMcp.includes(t.qualifiedName);
                                      return (
                                        <button
                                          key={t.qualifiedName}
                                          type="button"
                                          className={`rk-chip-toggle font-mono${on ? ' selected' : ''}`}
                                          title={t.shortDescription}
                                          onClick={() =>
                                            updateSelectedNodeOverlay({
                                              extraMcpTools: on
                                                ? extraMcp.filter((x) => x !== t.qualifiedName)
                                                : [...extraMcp, t.qualifiedName],
                                            })
                                          }
                                        >
                                          {t.qualifiedName}
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              </div>

                              <div className="rk-wf-field-label">
                                <span>叠加 Plugins / 托管应用 ({extraPlugins.length})</span>
                                <div className="rk-chip-picker">
                                  {hostedApps.length === 0 ? (
                                    <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>暂无已托管应用插件</span>
                                  ) : (
                                    hostedApps.map((a) => {
                                      const on = extraPlugins.includes(a.slug);
                                      return (
                                        <button
                                          key={a.id}
                                          type="button"
                                          className={`rk-chip-toggle${on ? ' selected' : ''}`}
                                          onClick={() =>
                                            updateSelectedNodeOverlay({
                                              extraPlugins: on
                                                ? extraPlugins.filter((x) => x !== a.slug)
                                                : [...extraPlugins, a.slug],
                                            })
                                          }
                                        >
                                          {a.name}
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              </div>

                              <div className="rk-form-row">
                                <select
                                  className="rk-field"
                                  value={ov.modelGroup ?? ''}
                                  onChange={(e) =>
                                    updateSelectedNodeOverlay({ modelGroup: e.target.value || undefined })
                                  }
                                >
                                  <option value="">模型组：继承伙伴</option>
                                  {availableGroups.map((g) => (
                                    <option key={g} value={g}>
                                      覆写：{g}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  className="rk-field"
                                  value={ov.worktreeMode ?? ''}
                                  onChange={(e) =>
                                    updateSelectedNodeOverlay({
                                      worktreeMode: (e.target.value || undefined) as TeammateWorktreeMode | undefined,
                                    })
                                  }
                                >
                                  <option value="">工作区：继承伙伴</option>
                                  <option value="isolated_worktree">独立 Worktree</option>
                                  <option value="shared_root">共享目录</option>
                                </select>
                              </div>

                              <input
                                className="rk-field"
                                placeholder="节点专属补充规范（promptAppendix，可选）"
                                value={ov.promptAppendix ?? ''}
                                onChange={(e) => updateSelectedNodeOverlay({ promptAppendix: e.target.value })}
                              />
                            </>
                          );
                        })()}
                      </div>

                      {/* Node Context Engineering Config (B2.6-C: Select / Write) */}
                      <div className="rk-wf-section-card">
                        <strong style={{ fontSize: 12 }}>节点上下文工程（Select / Write）</strong>
                        {(() => {
                          const cc = (selectedNode.config.contextConfig as Partial<WorkflowNodeContextConfig> | undefined) ?? {};
                          const readWiki = cc.readWikiPaths ?? [];
                          return (
                            <>
                              <label className="rk-wf-field-label">
                                <span>上游输入注入模式</span>
                                <select
                                  className="rk-field"
                                  value={cc.upstreamMode ?? 'full'}
                                  onChange={(e) =>
                                    updateSelectedNodeContextConfig({
                                      upstreamMode: e.target.value as 'full' | 'summary_and_assets' | 'selected_nodes',
                                    })
                                  }
                                >
                                  <option value="full">full（完整模板传递）</option>
                                  <option value="summary_and_assets">summary_and_assets（精简摘要 + asset:// 防膨胀）</option>
                                  <option value="selected_nodes">selected_nodes（仅指定上游）</option>
                                </select>
                              </label>
                              {wikiPages.length > 0 && (
                                <div className="rk-wf-field-label">
                                  <span>定向注入项目 Wiki ({readWiki.length})</span>
                                  <div className="rk-chip-picker">
                                    {wikiPages.slice(0, 10).map((wp) => {
                                      const on = readWiki.includes(wp.path);
                                      return (
                                        <button
                                          key={wp.id}
                                          type="button"
                                          className={`rk-chip-toggle font-mono${on ? ' selected' : ''}`}
                                          onClick={() =>
                                            updateSelectedNodeContextConfig({
                                              readWikiPaths: on
                                                ? readWiki.filter((p) => p !== wp.path)
                                                : [...readWiki, wp.path],
                                            })
                                          }
                                        >
                                          {wp.path.replace(/^wiki\//, '')}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                              <label className="rk-capsules" style={{ fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={cc.injectReworkLessons !== false}
                                  onChange={(e) => updateSelectedNodeContextConfig({ injectReworkLessons: e.target.checked })}
                                />
                                <span>自动注入历史打回返工教训（Rework Lessons）</span>
                              </label>
                              <input
                                className="rk-field font-mono"
                                placeholder="产出自动写回 Wiki 路径（如 wiki/specs/feature.md）"
                                value={cc.writeWikiPath ?? ''}
                                onChange={(e) => updateSelectedNodeContextConfig({ writeWikiPath: e.target.value })}
                              />
                            </>
                          );
                        })()}
                      </div>

                      {/* Resilience & Asset Archive */}
                      <div className="rk-form-row">
                        <label className="rk-wf-field-label" style={{ flex: 1 }}>
                          <span>归档资产文件名</span>
                          <input
                            className="rk-field font-mono"
                            placeholder="design-spec.md"
                            value={String(selectedNode.config.saveAsAssetName ?? '')}
                            onChange={(e) =>
                              updateSelectedNode({
                                config: { ...selectedNode.config, saveAsAssetName: e.target.value || undefined },
                              })
                            }
                          />
                        </label>
                        <label className="rk-wf-field-label" style={{ width: 90 }}>
                          <span>失败重试次数</span>
                          <input
                            className="rk-field font-mono"
                            type="number"
                            min={1}
                            max={5}
                            value={String((selectedNode.config.retry as { maxAttempts?: number } | undefined)?.maxAttempts ?? 1)}
                            onChange={(e) =>
                              updateSelectedNode({
                                config: {
                                  ...selectedNode.config,
                                  retry: { maxAttempts: Math.max(1, Math.min(5, Number(e.target.value) || 1)) },
                                },
                              })
                            }
                          />
                        </label>
                      </div>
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

                {/* Same-Screen Human Gate Review Evidence + Approve / Reject-to-Node Card */}
                {activeRunDetail.run.status === 'waiting_human' && (
                  <GateEvidenceCard
                    run={activeRunDetail.run}
                    resolvedApprovers={resolvedApprovers}
                    evidence={gateEvidence}
                    loadingEvidence={loadingEvidence}
                    gateComment={gateComment}
                    onGateCommentChange={setGateComment}
                    rejectTargetId={rejectTargetId}
                    onRejectTargetChange={setRejectTargetId}
                    busy={busy}
                    onDecision={(d) => void handleGateAction(d)}
                    onRefreshEvidence={() => void loadGateEvidence(activeRunDetail.run.id, activeRunDetail.run.pendingGateNodeId)}
                    {...(onOpenPreviewUrl ? { onOpenPreviewUrl } : {})}
                    onDrillChildRun={(cid) => void loadRunDetail(cid)}
                  />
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
                        <div className="rk-capsules">
                          {s.sessionId && s.status !== 'running' && onOpenSession && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => onOpenSession(s.sessionId!)}
                            >
                              查看会话 ↗
                            </button>
                          )}
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            disabled={busy}
                            onClick={() => void handleReplayNode(s.nodeId)}
                          >
                            从此重跑 ($0 复用上游)
                          </button>
                        </div>
                      </div>
                      {s.sessionId && s.status === 'running' && (
                        <LiveStepSessionTelemetry
                          sessionId={s.sessionId}
                          running
                          startedAtMs={s.startedAtMs}
                          {...(subscribeSession ? { subscribeSession } : {})}
                          {...(onOpenSession ? { onOpenSession } : {})}
                        />
                      )}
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
                      placeholder="补充自定义 Skill slug（可选）"
                      value={tmBoundSkills}
                      onChange={(e) => setTmBoundSkills(e.target.value)}
                    />
                  </div>
                  {installedSkills.length > 0 && (
                    <div className="rk-wf-field-label">
                      <span>可视化勾选默认 Skills ({tmSelectedSkills.length})</span>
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
                                  on ? prev.filter((s) => s !== sk.slug) : [...prev, sk.slug],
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
                  {hostedApps.length > 0 && (
                    <div className="rk-wf-field-label">
                      <span>可视化勾选默认 Plugins / 托管应用 ({tmSelectedPlugins.length})</span>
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
                                  on ? prev.filter((s) => s !== app.slug) : [...prev, app.slug],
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
