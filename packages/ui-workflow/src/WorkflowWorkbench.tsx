import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react';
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
import { Bot, Check, ChevronDown, ICON_STROKE, Pin, Play, Square, User } from '@rakko/design-system/icons';
import {
  WorkflowDslV1Schema,
  microsToUsd,
  type ExternalWikiRef,
  type HostedAppSummary,
  type HumanGateDecision,
  type McpToolRosterEntry,
  type MissingTeammateDraft,
  type ProjectAssetRecord,
  type ProjectTeammateBinding,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type SkillListResult,
  type SkillSummary,
  type TeamBlueprintRecord,
  type TeammateRecord,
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
import { CrossProjectWikiPicker } from './CrossProjectWikiPicker.js';
import { GateEvidenceCard } from './GateEvidenceCard.js';
import { LiveStepSessionTelemetry } from './ProjectSopControlCard.js';
import { MatesView } from './MatesView.js';
import { SchedulesView } from './SchedulesView.js';

export type WorkflowWorkbenchTab = 'designer' | 'runs' | 'teammates' | 'scheduler';
export type WorkflowWorkbenchSection = 'flows' | 'mates' | 'schedules';

export interface WorkflowWorkbenchCounts {
  flows: number;
  mates: number;
  enabledSchedules: number;
  waitingRuns: number;
}

export interface WorkflowWorkbenchProps {
  connected: boolean;
  workingDir: string;
  projectId?: string;
  projectName?: string;
  modelGroups: string[];
  /** Top-level split menu mode aligned with new design: 流程 | 伙伴 | 定时任务 */
  section?: WorkflowWorkbenchSection;
  activeTabOverride?: WorkflowWorkbenchTab;
  onTabChange?: (tab: WorkflowWorkbenchTab) => void;
  onRequestSection?: (section: WorkflowWorkbenchSection) => void;
  onCountsChange?: (counts: WorkflowWorkbenchCounts) => void;
  /** Incrementing token to jump directly into the Flow Canvas from external controls (e.g. ProjectSopControlCard). */
  openCanvasNonce?: number;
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

function formatShortTime(ms?: number): string {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function slugifyFlow(input: string): string {
  const clean = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean.length >= 2 ? clean.slice(0, 60) : `flow-${Date.now().toString().slice(-4)}`;
}

function createTemplateFlowDsl(kind: 'starter' | 'blank' | 'review', slug: string, name: string): WorkflowDslV1 {
  if (kind === 'blank') {
    return WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug, name, version: 1, visibility: 'workspace' },
      triggers: [{ type: 'manual' }],
      limits: { maxCallDepth: 3, maxSteps: 20, maxDurationSec: 1800, maxBudgetUsd: 10 },
      inputs: { requirement: { type: 'string', description: '任务输入' } },
      nodes: [
        {
          id: 'step_1',
          type: 'teammate_agent',
          label: 'AI 执行节点',
          config: { prompt: '请根据需求处理任务：{{ inputs.requirement }}', contextMode: 'resume_on_rework' },
          ui: { x: 120, y: 140 },
        },
      ],
      edges: [],
    });
  }
  if (kind === 'review') {
    return WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug, name, version: 1, visibility: 'workspace' },
      triggers: [{ type: 'manual' }],
      limits: { maxCallDepth: 3, maxSteps: 24, maxDurationSec: 1800, maxBudgetUsd: 10 },
      inputs: { requirement: { type: 'string', description: '巡检目标' } },
      nodes: [
        {
          id: 'check_script',
          type: 'deterministic',
          label: '脚本巡检',
          config: { kind: 'script', command: 'echo "check ok"' },
          ui: { x: 80, y: 140 },
        },
        {
          id: 'ai_audit',
          type: 'teammate_agent',
          label: 'AI 诊断总结',
          config: { prompt: '结合巡检输出生成风险结论与修复建议：{{ inputs.requirement }}' },
          ui: { x: 360, y: 140 },
        },
        {
          id: 'human_review',
          type: 'human_gate',
          label: '人工审阅放行',
          config: { mode: 'diff_review', approverRoles: ['owner', 'admin'] },
          ui: { x: 640, y: 140 },
        },
      ],
      edges: [
        { from: 'check_script', to: 'ai_audit' },
        { from: 'ai_audit', to: 'human_review' },
      ],
    });
  }
  return createStarterLoopForgeDsl(slug, name);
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
    section,
    activeTabOverride,
    onTabChange,
    onRequestSection,
    onCountsChange,
    openCanvasNonce,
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
  const effectiveSection: WorkflowWorkbenchSection =
    section ??
    ((activeTabOverride ?? internalTab) === 'teammates'
      ? 'mates'
      : (activeTabOverride ?? internalTab) === 'scheduler'
        ? 'schedules'
        : 'flows');
  const setTab = useCallback(
    (next: WorkflowWorkbenchTab) => {
      setInternalTab(next);
      onTabChange?.(next);
      if (next === 'teammates') {
        onRequestSection?.('mates');
      } else if (next === 'scheduler') {
        onRequestSection?.('schedules');
      } else {
        onRequestSection?.('flows');
        if (next === 'runs') {
          setFlowStage('list');
          setFlowSubtab('runs');
        } else {
          setFlowStage('canvas');
        }
      }
    },
    [onTabChange, onRequestSection],
  );

  // Two-level Flows navigation: Level 1 (list / runs) -> Level 2 (full-width canvas)
  const [flowStage, setFlowStage] = useState<'list' | 'canvas'>('list');
  const [flowSubtab, setFlowSubtab] = useState<'list' | 'runs'>(activeTabOverride === 'runs' ? 'runs' : 'list');
  const [flowListSearch, setFlowListSearch] = useState('');
  const [flowStatusFilter, setFlowStatusFilter] = useState<'all' | 'published' | 'draft'>('all');
  const [createFlowOpen, setCreateFlowOpen] = useState(false);
  const [createFlowName, setCreateFlowName] = useState('');
  const [createFlowSlug, setCreateFlowSlug] = useState('');
  const [createFlowTpl, setCreateFlowTpl] = useState<'starter' | 'blank' | 'review'>('starter');
  const [deleteFlowTarget, setDeleteFlowTarget] = useState<WorkflowRecord | null>(null);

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
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

  // Flow Copilot right-pane chat state (B2.5)
  const [copilotSessionId, setCopilotSessionId] = useState<string>('');
  const [copilotMessages, setCopilotMessages] = useState<CopilotMessage[]>([]);
  const [copilotInput, setCopilotInput] = useState('');
  const [copilotImages, setCopilotImages] = useState<
    Array<{ name: string; mimeType: string; dataBase64: string; previewUrl: string }>
  >([]);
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

  // Scheduler state (B2-03)
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<ScheduleRunRecord[]>([]);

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
    onCountsChange?.({
      flows: wfs.length,
      mates: tms.length,
      enabledSchedules: schs.filter((s) => s.enabled).length,
      waitingRuns: rns.filter((r) => r.status === 'waiting_human').length,
    });
  }, [connected, invokeRpc, onCountsChange, projectId, workingDir]);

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
    setFlowStage('list');
    setFlowSubtab('runs');
    void loadRunDetail(initialRunId);
  }, [connected, initialRunId]);

  // Honor external request to jump straight into Flow Canvas (e.g. ProjectSopControlCard)
  useEffect(() => {
    if (!openCanvasNonce) return;
    setFlowStage('canvas');
  }, [openCanvasNonce]);

  useEffect(() => {
    if (activeTabOverride === 'runs') {
      setFlowStage('list');
      setFlowSubtab('runs');
    }
  }, [activeTabOverride]);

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
    const nextExternalRefs = patch.externalWikiRefs ?? cur.externalWikiRefs;
    const merged: WorkflowNodeContextConfig = {
      readWikiPaths: patch.readWikiPaths ?? cur.readWikiPaths ?? [],
      ...(nextExternalRefs && nextExternalRefs.length > 0 ? { externalWikiRefs: nextExternalRefs } : {}),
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
      setNotice(`已冻结节点 ${selectedNodeId} 为 Mock 输出（试跑 $0 跳过执行）`);
    } catch (err) {
      setPinJsonError(err instanceof Error ? err.message : 'JSON 格式无效');
    }
  };

  const handlePinRealStepOutput = (nodeId: string, output: unknown) => {
    const next = { ...pinnedOutputs, [nodeId]: output ?? { text: '' } };
    setPinnedOutputs(next);
    syncCanvasFromDsl(dsl, activeRunDetail?.steps, { pinned: next });
    setNotice(`已将节点 ${nodeId} 的实测输出冻结为 Mock（后续调试可直接复用）`);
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
        setNotice(`草稿试跑通过 (${detail.run.id.slice(-6)})！现在可点击「验真发布」`);
      } else if (detail.run.status === 'waiting_human') {
        setTestRunning(false);
        void loadGateEvidence(detail.run.id, detail.run.pendingGateNodeId);
        setNotice(`试跑到达人工审阅关卡「${detail.run.pendingGateNodeId}」，可直接在右侧面板审核证据`);
      } else if (detail.run.status === 'failed' || detail.run.status === 'cancelled') {
        setTestRunning(false);
        setNotice(`试跑未通过（${detail.run.status}）：${detail.run.error ?? '请查看右侧执行日志或让编排助手修复'}`);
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

  const appendCopilotImageFile = useCallback(async (file: File) => {
    if (!file.type.startsWith('image/')) return;
    if (file.size > 8 * 1024 * 1024) {
      setNotice(`图片 ${file.name} 超过 8MB 限制`);
      return;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
    setCopilotImages((prev) => [
      ...prev.slice(0, 3),
      { name: file.name || `diagram-${Date.now()}.png`, mimeType: file.type, dataBase64: base64, previewUrl: dataUrl },
    ]);
  }, []);

  const handleCopilotImageInput = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    for (const f of files) void appendCopilotImageFile(f);
  };

  const handleCopilotPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          void appendCopilotImageFile(f);
        }
      }
    }
  };

  const handleCreateMissingTeammate = async (draft: MissingTeammateDraft) => {
    setBusy(true);
    try {
      await invokeRpc<TeammateRecord>('identity-team.upsertTeammate', {
        slug: draft.slug,
        displayName: draft.displayName,
        kind: draft.kind,
        roleCategory: draft.roleCategory,
        personaPrompt: draft.personaPrompt || `负责 ${draft.displayName} 相关任务`,
        permissionMode: draft.permissionMode,
        boundSkills: draft.boundSkills,
        ...(projectId ? { bindProjectId: projectId } : {}),
      });
      await refreshAll();
      setNotice(`已新建并绑定伙伴 @${draft.slug} (${draft.displayName})`);
    } catch (err) {
      setNotice(`创建伙伴 @${draft.slug} 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleReassignMissingTeammate = (oldSlug: string, newSlug: string) => {
    if (!newSlug || oldSlug === newSlug) return;
    const nextDsl: WorkflowDslV1 = {
      ...dslRef.current,
      nodes: dslRef.current.nodes.map((n) => {
        const cfg = { ...n.config };
        let changed = false;
        if (cfg.teammateSlug === oldSlug) {
          cfg.teammateSlug = newSlug;
          changed = true;
        }
        if (cfg.approverTeammateSlug === oldSlug) {
          cfg.approverTeammateSlug = newSlug;
          changed = true;
        }
        if (Array.isArray(cfg.approverTeammateSlugs) && cfg.approverTeammateSlugs.includes(oldSlug)) {
          cfg.approverTeammateSlugs = cfg.approverTeammateSlugs.map((s) => (s === oldSlug ? newSlug : s));
          changed = true;
        }
        return changed ? { ...n, config: cfg } : n;
      }),
    };
    setDsl(nextDsl);
    syncCanvasFromDsl(nextDsl, activeRunDetail?.steps);
    setNotice(`已将节点引用 @${oldSlug} 替换为已有伙伴 @${newSlug}`);
  };

  /** Send a natural-language (and optional multimodal image) instruction to the right-side Flow Copilot Pi session. */
  const handleSendCopilot = async (overrideText?: string) => {
    const prompt = (overrideText ?? copilotInput).trim();
    const attachedImgs = overrideText ? [] : copilotImages;
    if ((!prompt && attachedImgs.length === 0) || !connected || copilotSending) return;
    setCopilotInput('');
    if (!overrideText) setCopilotImages([]);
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
      // Archive uploaded prototype/diagram images into Project L1 raw/ assets automatically
      const archivedAssetUris: string[] = [];
      if (projectId && attachedImgs.length > 0) {
        for (const img of attachedImgs) {
          const put = await invokeRpc<{ uri?: string; asset?: { uri?: string } }>('knowledge-memory.assetPut', {
            projectId,
            name: img.name,
            kind: 'image',
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
            tags: ['copilot', 'diagram'],
          }).catch(() => null);
          const putUri = put?.uri ?? put?.asset?.uri;
          if (putUri) archivedAssetUris.push(putUri);
        }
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
      const assetLine =
        archivedAssetUris.length > 0
          ? `[已同步归档至项目 raw/ 不可变原典：${archivedAssetUris.join(', ')}]\n`
          : '';
      const effectivePrompt = prompt || '请结合上传的原型/流程图设计对应的可执行 SOP 工作流 DAG。';
      const wrappedPrompt = `[当前画布 DSL 快照]\n${currentDslSummary}\n${focusLine}${assetLine}\n[用户指令]\n${effectivePrompt}`;
      const imgSummary = attachedImgs.length > 0 ? ` [附图 ${attachedImgs.map((i) => i.name).join(', ')}]` : '';
      setCopilotMessages((prev) => [
        ...prev,
        {
          id: `local_u_${Date.now()}`,
          role: 'user',
          text: `${copilotFocusSelected && selectedNode ? `[节点 ${selectedNode.id}] ` : ''}${effectivePrompt}${imgSummary}`,
        },
      ]);
      const turn = await invokeRpc<{ text?: string }>('session-runtime.sendTurn', {
        sessionId: sid,
        prompt: wrappedPrompt,
        ...(attachedImgs.length > 0
          ? {
              attachments: attachedImgs.map((i) => ({
                name: i.name,
                mimeType: i.mimeType,
                dataUrl: `data:${i.mimeType};base64,${i.dataBase64}`,
              })),
            }
          : {}),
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

  const openWorkflowInCanvas = useCallback(
    (wf: WorkflowRecord) => {
      setActiveWorkflow(wf);
      setSubWorkflowStack([]);
      setSelectedNodeId(null);
      setSelectedEdgeIndex(null);
      setLastTestRun(null);
      setHighlightedNodeIds(new Set());
      setDsl(wf.definition);
      syncCanvasFromDsl(wf.definition);
      setFlowStage('canvas');
    },
    [syncCanvasFromDsl],
  );

  const openCreateFlowModal = () => {
    setCreateFlowName('');
    setCreateFlowSlug('');
    setCreateFlowTpl('starter');
    setCreateFlowOpen(true);
  };

  const handleConfirmCreateFlow = async () => {
    const finalName = createFlowName.trim() || '新建业务流程';
    const finalSlug = createFlowSlug.trim() ? slugifyFlow(createFlowSlug) : slugifyFlow(finalName);
    const fresh = createTemplateFlowDsl(createFlowTpl, finalSlug, finalName);
    setCreateFlowOpen(false);
    setActiveWorkflow(null);
    setSubWorkflowStack([]);
    setSelectedNodeId(null);
    setSelectedEdgeIndex(null);
    setLastTestRun(null);
    setHighlightedNodeIds(new Set());
    setDsl(fresh);
    syncCanvasFromDsl(fresh);
    setFlowStage('canvas');
    setBusy(true);
    try {
      const saved = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.saveWorkflow', {
        definition: fresh,
        ...(projectId ? { projectId } : {}),
        publish: false,
      });
      setActiveWorkflow(saved.workflow);
      setDsl(saved.workflow.definition);
      syncCanvasFromDsl(saved.workflow.definition);
      setNotice(`已新建草稿流程「${saved.workflow.name}」，可直接拖拽编排`);
      await refreshAll();
    } catch (err) {
      setNotice(`已进入新流程画布（暂未落库：${err instanceof Error ? err.message : String(err)}）`);
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicateWorkflow = async (wf: WorkflowRecord) => {
    const copySlug = slugifyFlow(`${wf.slug}-copy-${Date.now().toString().slice(-3)}`);
    const copyName = `${wf.name}（副本）`;
    const copyDsl: WorkflowDslV1 = {
      ...wf.definition,
      metadata: { ...wf.definition.metadata, slug: copySlug, name: copyName, version: 1 },
    };
    setBusy(true);
    try {
      const saved = await invokeRpc<{ workflow: WorkflowRecord; yaml: string }>('workflow-orchestrator.saveWorkflow', {
        definition: copyDsl,
        ...(projectId ? { projectId } : {}),
        publish: false,
      });
      setNotice(`已复制流程「${saved.workflow.name}」`);
      await refreshAll();
    } catch (err) {
      setNotice(`复制流程失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWorkflowConfirm = async () => {
    if (!deleteFlowTarget) return;
    setBusy(true);
    try {
      await invokeRpc('workflow-orchestrator.deleteWorkflow', { slugOrId: deleteFlowTarget.slug });
      if (activeWorkflow?.slug === deleteFlowTarget.slug) {
        setActiveWorkflow(null);
      }
      setNotice(`已删除流程「${deleteFlowTarget.name}」`);
      setDeleteFlowTarget(null);
      await refreshAll();
    } catch (err) {
      setNotice(`删除流程失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunWorkflowFromList = async (wf: WorkflowRecord) => {
    openWorkflowInCanvas(wf);
    setBusy(true);
    setTestRunning(true);
    setNotice(`正在启动流程「${wf.name}」…`);
    try {
      const detail = await invokeRpc<{ run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] }>(
        'workflow-orchestrator.startRun',
        {
          slugOrId: wf.id,
          inputs: { requirement: runInputText },
          workingDir: workingDir || '.',
          ...(projectId ? { projectId } : {}),
          async: Boolean(subscribeWorkflowRun),
        },
      );
      setActiveRunDetail(detail);
      const firstNonGate = detail.run.definitionSnapshot.nodes.find((n) => n.type !== 'human_gate');
      if (firstNonGate) setRejectTargetId((prev) => prev || firstNonGate.id);
      if (detail.run.status !== 'running') setTestRunning(false);
      syncCanvasFromDsl(wf.definition, detail.steps);
      setRightPane('run');
      if (detail.run.status === 'waiting_human') {
        void loadGateEvidence(detail.run.id, detail.run.pendingGateNodeId);
      }
      setNotice(`已启动流程「${wf.name}」运行 ${detail.run.id.slice(-8)}`);
      await refreshAll();
    } catch (err) {
      setTestRunning(false);
      setNotice(`启动流程失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!connected) {
    return (
      <div className="rk-flow-view">
        <div className="rk-sb-empty-hint" style={{ padding: 24 }}>
          请先连接本机 Solo Daemon 后使用流程、伙伴与定时任务工作台。
        </div>
      </div>
    );
  }

  // Dedicated top-level views: 伙伴 (mates) & 定时任务 (schedules)
  if (effectiveSection === 'mates') {
    return (
      <MatesView
        teammates={teammates}
        blueprints={blueprints}
        boundTeammateSlugs={boundTeammateSlugSet}
        {...(projectId ? { projectId } : {})}
        {...(projectName ? { projectName } : {})}
        availableGroups={availableGroups}
        installedSkills={installedSkills}
        hostedApps={hostedApps}
        busy={busy}
        notice={notice}
        invokeRpc={invokeRpc}
        onRefresh={refreshAll}
        onNotice={setNotice}
        {...(onStartChatWithTeammate ? { onStartChatWithTeammate } : {})}
        {...(onLaunchBlueprintInOrca ? { onLaunchBlueprintInOrca } : {})}
        onAddTeammateToCanvas={(tm) => {
          void handleAddTeammateNode(tm);
          onRequestSection?.('flows');
          setFlowStage('canvas');
        }}
      />
    );
  }

  if (effectiveSection === 'schedules') {
    return (
      <SchedulesView
        schedules={schedules}
        scheduleRuns={scheduleRuns}
        workflows={workflows}
        workingDir={workingDir}
        {...(projectId ? { projectId } : {})}
        busy={busy}
        notice={notice}
        invokeRpc={invokeRpc}
        onRefresh={refreshAll}
        onNotice={setNotice}
      />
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
    ? ((
        pendingGateStep?.input as
          | { resolvedApprovers?: Array<{ slug: string; displayName: string; title?: string; email?: string }> }
          | undefined
      )?.resolvedApprovers ?? [])
    : [];

  const waitingRunCount = runs.filter((r) => r.status === 'waiting_human').length;
  const latestRunBySlug = new Map<string, WorkflowRunRecord>();
  for (const r of runs) {
    const prev = latestRunBySlug.get(r.workflowSlug);
    if (!prev || r.startedAtMs > prev.startedAtMs) latestRunBySlug.set(r.workflowSlug, r);
  }
  const listVisibleWorkflows = workflows.filter((wf) => {
    if (flowStatusFilter === 'published' && wf.status !== 'published') return false;
    if (flowStatusFilter === 'draft' && wf.status !== 'draft') return false;
    const q = flowListSearch.trim().toLowerCase();
    if (!q) return true;
    return wf.name.toLowerCase().includes(q) || wf.slug.toLowerCase().includes(q);
  });

  return (
    <div className="rk-wf-shell">
      {/* ================= FLOWS LEVEL 1: 流程列表 CRUD + 运行记录 ================= */}
      {flowStage === 'list' && (
        <div className="rk-flow-view">
          <div className="rk-flow-list-page">
            <div className="rk-flow-list-inner">
              <div className="rk-flow-page-head">
                <div>
                  <h1 className="rk-flow-page-title">流程</h1>
                  <p className="rk-flow-page-sub">
                    以确定性步骤、AI 伙伴节点与人工审核关卡编排可复用的 SOP 流水线；点击新增或编辑进入全宽画布
                  </p>
                </div>
                <div className="rk-flow-subtabs" role="tablist">
                  <button
                    type="button"
                    className={`rk-flow-subtab${flowSubtab === 'list' ? ' active' : ''}`}
                    onClick={() => setFlowSubtab('list')}
                  >
                    <span>流程列表</span>
                    <span className="tabular-nums">{workflows.length}</span>
                  </button>
                  <button
                    type="button"
                    className={`rk-flow-subtab${flowSubtab === 'runs' ? ' active' : ''}`}
                    onClick={() => setFlowSubtab('runs')}
                  >
                    <span>运行记录</span>
                    {waitingRunCount > 0 ? (
                      <span className="rk-pill-warn tabular-nums">{waitingRunCount} 待审</span>
                    ) : (
                      <span className="tabular-nums">{runs.length}</span>
                    )}
                  </button>
                </div>
              </div>

              {notice && <div className="rk-notice">{notice}</div>}

              {flowSubtab === 'list' && (
                <>
                  <div className="rk-flow-toolbar">
                    <div className="rk-flow-toolbar-left">
                      <div className="rk-flow-search-box">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                          <circle cx="11" cy="11" r="7" />
                          <path d="m20 20-3.5-3.5" />
                        </svg>
                        <input
                          placeholder="搜索流程名称或 slug…"
                          value={flowListSearch}
                          onChange={(e) => setFlowListSearch(e.target.value)}
                        />
                      </div>
                      <div className="rk-flow-filter-pills">
                        {(
                          [
                            ['all', '全部'],
                            ['published', '已发布'],
                            ['draft', '草稿'],
                          ] as const
                        ).map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            className={`rk-flow-filter-pill${flowStatusFilter === k ? ' active' : ''}`}
                            onClick={() => setFlowStatusFilter(k)}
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
                      disabled={busy}
                      onClick={openCreateFlowModal}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      <span>新建流程</span>
                    </button>
                  </div>

                  <div className="rk-flow-table-card">
                    <div className="rk-flow-table-head">
                      <span>流程名称 / Slug</span>
                      <span>状态</span>
                      <span className="rk-col-hide-sm">节点数</span>
                      <span className="rk-col-hide-sm">最近运行</span>
                      <span className="rk-col-hide-sm">更新时间</span>
                      <span style={{ textAlign: 'right' }}>操作</span>
                    </div>

                    {listVisibleWorkflows.length === 0 ? (
                      <div className="rk-flow-empty">
                        <div>
                          {workflows.length === 0
                            ? '还没有编排流程，点击右上角「新建流程」进入可视化画布创建第一条流水线。'
                            : '没有匹配的流程。'}
                        </div>
                        {workflows.length === 0 && (
                          <button type="button" className="rk-btn-solid" onClick={openCreateFlowModal}>
                            + 新建流程
                          </button>
                        )}
                      </div>
                    ) : (
                      listVisibleWorkflows.map((wf) => {
                        const lastRun = latestRunBySlug.get(wf.slug);
                        return (
                          <div key={wf.id} className="rk-flow-row">
                            <button
                              type="button"
                              className="rk-flow-row-main"
                              onClick={() => openWorkflowInCanvas(wf)}
                            >
                              <div className="rk-flow-row-name">
                                <span className="rk-flow-row-name-text rk-truncate">{wf.name}</span>
                                {wf.lastVerifiedRunId && <span className="rk-pill-ok">已验真</span>}
                                {projectId && wf.bindingKind === 'owned' && <span className="rk-pill">项目专属</span>}
                                {projectId && wf.bindingKind === 'bound' && <span className="rk-pill-ok">已绑定项目</span>}
                              </div>
                              <div className="rk-flow-row-meta font-mono tabular-nums">
                                <span className="rk-truncate">{wf.slug}</span>
                                <span>{wf.id.slice(-8)}</span>
                                <span>v{wf.version}</span>
                              </div>
                            </button>
                            <div>
                              <span className={wf.status === 'published' ? 'rk-pill-ok' : 'rk-pill'}>
                                {wf.status === 'published' ? '已发布' : wf.status === 'draft' ? '草稿' : wf.status}
                              </span>
                            </div>
                            <div className="rk-col-hide-sm tabular-nums" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                              {wf.definition.nodes.length} 节点
                            </div>
                            <div className="rk-col-hide-sm">
                              {lastRun ? (
                                <button
                                  type="button"
                                  className="rk-btn-ghost-sm"
                                  style={{ padding: '0 4px' }}
                                  onClick={() => {
                                    setFlowSubtab('runs');
                                    void loadRunDetail(lastRun.id);
                                  }}
                                >
                                  <span
                                    className={
                                      lastRun.status === 'failed' || lastRun.status === 'waiting_human'
                                        ? 'rk-pill-warn'
                                        : 'rk-pill-ok'
                                    }
                                  >
                                    {STEP_STATUS_LABELS[lastRun.status] ?? lastRun.status}
                                  </span>
                                </button>
                              ) : (
                                <span className="rk-section-label">未运行</span>
                              )}
                            </div>
                            <div className="rk-col-hide-sm tabular-nums" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              {formatShortTime(wf.updatedAtMs)}
                            </div>
                            <div className="rk-flow-row-actions">
                              <button
                                type="button"
                                className="rk-flow-act-btn"
                                onClick={() => openWorkflowInCanvas(wf)}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="rk-flow-act-btn"
                                disabled={busy}
                                onClick={() => void handleRunWorkflowFromList(wf)}
                              >
                                运行
                              </button>
                              {projectId && wf.bindingKind !== 'owned' && (
                                <button
                                  type="button"
                                  className="rk-flow-act-btn"
                                  disabled={busy}
                                  title={wf.bindingKind === 'bound' ? '解绑此流程与当前项目' : '按独立 ID 关联绑定到当前项目'}
                                  onClick={async () => {
                                    setBusy(true);
                                    try {
                                      if (wf.bindingKind === 'bound') {
                                        await invokeRpc('workflow-orchestrator.unbindWorkflowFromProject', {
                                          projectId,
                                          workflowIdOrSlug: wf.id,
                                        });
                                        setNotice(`已解绑流程 @${wf.slug}`);
                                      } else {
                                        await invokeRpc('workflow-orchestrator.bindWorkflowToProject', {
                                          projectId,
                                          workflowIdOrSlug: wf.id,
                                        });
                                        setNotice(`已按独立 ID (${wf.id.slice(-8)}) 绑定流程 @${wf.slug} 至当前项目`);
                                      }
                                      await refreshAll();
                                    } finally {
                                      setBusy(false);
                                    }
                                  }}
                                >
                                  {wf.bindingKind === 'bound' ? '解绑' : '绑定'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="rk-flow-act-btn rk-flow-act-icon"
                                title="复制流程"
                                aria-label={`复制流程 ${wf.name}`}
                                disabled={busy}
                                onClick={() => void handleDuplicateWorkflow(wf)}
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                  <rect x="9" y="9" width="13" height="13" rx="2" />
                                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                </svg>
                              </button>
                              <button
                                type="button"
                                className="rk-flow-act-btn rk-flow-act-icon danger"
                                title="删除流程"
                                aria-label={`删除流程 ${wf.name}`}
                                disabled={busy}
                                onClick={() => setDeleteFlowTarget(wf)}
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

              {flowSubtab === 'runs' && (
                <div className="rk-wf-runs-layout" style={{ border: '1px solid var(--border-default)', borderRadius: 13, background: 'var(--surface-elevated)', minHeight: 480 }}>
                  <aside className="rk-wf-left-rail">
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 13 }}>运行记录 ({runs.length})</strong>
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
                      {runs.length === 0 && <div className="rk-sb-empty-hint">暂无运行记录，请从流程列表或画布启动运行。</div>}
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
                              <button
                                type="button"
                                className="rk-btn-outline"
                                onClick={() => {
                                  const match = workflows.find((w) => w.slug === activeRunDetail.run.workflowSlug);
                                  if (match) openWorkflowInCanvas(match);
                                  else {
                                    setDsl(activeRunDetail.run.definitionSnapshot);
                                    syncCanvasFromDsl(activeRunDetail.run.definitionSnapshot, activeRunDetail.steps);
                                    setFlowStage('canvas');
                                  }
                                }}
                              >
                                在画布中查看
                              </button>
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
                              <span className="rk-section-label">Preview 产物直通沙箱：</span>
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
                                  <span className="font-mono tabular-nums" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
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
            </div>
          </div>

          {/* Create Flow Modal */}
          {createFlowOpen && (
            <div className="rk-modal-backdrop" onClick={() => setCreateFlowOpen(false)}>
              <div className="rk-flow-dialog" onClick={(e) => e.stopPropagation()}>
                <div className="rk-flow-dialog-title">新建流程</div>
                <div className="rk-form-2col">
                  <div>
                    <label className="rk-field-label" htmlFor="rk-cf-name">流程名称</label>
                    <input
                      id="rk-cf-name"
                      autoFocus
                      className="rk-field"
                      placeholder="例如：全栈需求交付流水线"
                      value={createFlowName}
                      onChange={(e) => setCreateFlowName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="rk-field-label" htmlFor="rk-cf-slug">唯一标识 (Slug)</label>
                    <input
                      id="rk-cf-slug"
                      className="rk-field font-mono"
                      placeholder="留空自动生成"
                      value={createFlowSlug}
                      onChange={(e) => setCreateFlowSlug(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <span className="rk-field-label">选择起步模板</span>
                  <div className="rk-flow-tpl-grid">
                    {(
                      [
                        ['starter', '标准研发流水线', '需求分析 → Orca 实现 → 脚本卡关 → 人工审阅'],
                        ['review', '巡检审阅流', '脚本采集 → AI 诊断总结 → 人工放行'],
                        ['blank', '空白流程画布', '从单个 AI 节点起步自由编排'],
                      ] as const
                    ).map(([tplKey, title, desc]) => (
                      <button
                        key={tplKey}
                        type="button"
                        className={`rk-flow-tpl-card${createFlowTpl === tplKey ? ' active' : ''}`}
                        onClick={() => setCreateFlowTpl(tplKey)}
                      >
                        <strong style={{ fontSize: 13 }}>{title}</strong>
                        <span className="rk-section-label">{desc}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="rk-flow-dialog-foot">
                  <button type="button" className="rk-btn" onClick={() => setCreateFlowOpen(false)}>
                    取消
                  </button>
                  <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleConfirmCreateFlow()}>
                    创建并进入画布
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Delete Flow Confirmation Modal */}
          {deleteFlowTarget && (
            <div className="rk-modal-backdrop" onClick={() => setDeleteFlowTarget(null)}>
              <div className="rk-flow-dialog" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
                <div className="rk-flow-dialog-title">确认删除流程</div>
                <p className="rk-section-label">
                  确定要删除流程「{deleteFlowTarget.name}」（<span className="font-mono">{deleteFlowTarget.slug}</span>）吗？已保存的版本定义将被移除且不可恢复。
                </p>
                <div className="rk-flow-dialog-foot">
                  <button type="button" className="rk-btn" onClick={() => setDeleteFlowTarget(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="rk-btn-danger"
                    disabled={busy}
                    onClick={() => void handleDeleteWorkflowConfirm()}
                  >
                    确认删除
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================= FLOWS LEVEL 2: FULL-WIDTH REACT FLOW CANVAS ================= */}
      {flowStage === 'canvas' && (
        <>
          <div className="rk-flow-canvas-bar">
            <div className="rk-flow-canvas-bar-left">
              <button
                type="button"
                className="rk-flow-back-btn"
                onClick={() => {
                  setFlowStage('list');
                  setFlowSubtab('list');
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M19 12H5m6-6-6 6 6 6" />
                </svg>
                <span>流程列表</span>
              </button>
              <input
                className="rk-flow-name-inline"
                value={dsl.metadata.name ?? ''}
                aria-label="流程名称"
                onChange={(e) => {
                  const next = { ...dsl, metadata: { ...dsl.metadata, name: e.target.value } };
                  setDsl(next);
                  setYamlText(dslToYamlText(next));
                }}
                placeholder="流程名称"
              />
              <span className="font-mono rk-truncate" style={{ fontSize: 12, color: 'var(--text-secondary)', maxWidth: 160 }}>
                {dsl.metadata.slug}
              </span>
              <span className={activeWorkflow?.status === 'published' ? 'rk-pill-ok' : 'rk-pill'}>
                {activeWorkflow?.status === 'published' ? '已发布' : '草稿'} · v{activeWorkflow?.version ?? dsl.metadata.version}
              </span>
              <button
                type="button"
                className={showSettingsDrawer ? 'rk-btn-solid' : 'rk-btn-outline'}
                title="配置入参、版本历史与项目上下文工程策略"
                onClick={() => setShowSettingsDrawer((v) => !v)}
              >
                <span>参数·上下文</span>
                <ChevronDown size={12} strokeWidth={ICON_STROKE} />
              </button>
              {dslUndoStack.length > 0 && (
                <button type="button" className="rk-btn-ghost-sm" onClick={handleUndoDsl}>
                  撤销 ({dslUndoStack.length})
                </button>
              )}
              {notice && <span className="rk-wf-notice rk-truncate">{notice}</span>}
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
                  <Square size={11} strokeWidth={ICON_STROKE} fill="currentColor" />
                  <span>停止</span>
                </button>
              ) : (
                <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleTestRunDraft()}>
                  <Play size={12} strokeWidth={ICON_STROKE} />
                  <span>试跑</span>
                </button>
              )}
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(false)}>
                保存草稿
              </button>
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSaveWorkflow(true)}>
                {lastTestRun?.run.status === 'succeeded' ? (
                  <>
                    <Check size={13} strokeWidth={ICON_STROKE} />
                    <span>验真发布</span>
                  </>
                ) : (
                  '发布'
                )}
              </button>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleRunWorkflow()}>
                运行
              </button>
            </div>
          </div>

          <div className="rk-wf-designer">
            {/* Left Palette: Reusable Sub-Flows + Teammate Pool + Standard Nodes */}
            <aside className="rk-wf-left-rail">
              <input
                className="rk-field"
                placeholder="搜索节点或伙伴…"
                value={leftSearch}
                onChange={(e) => setLeftSearch(e.target.value)}
              />

              <div className="rk-section-label">基础控制与卡关节点</div>
              <div className="rk-wf-palette">
                {PALETTE_ITEMS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="rk-btn-outline"
                    style={{ justifyContent: 'flex-start', fontSize: 12.5 }}
                    onClick={() => handleAddNode(item)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="rk-approval-head" style={{ marginTop: 6 }}>
                <span className="rk-section-label">伙伴池 ({filteredTeammates.length})</span>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => onRequestSection?.('mates')}>
                  管理
                </button>
              </div>
              <div className="rk-wf-palette">
                {filteredTeammates.length === 0 ? (
                  <div className="rk-sb-empty-hint">暂无伙伴，可在「伙伴」菜单新建。</div>
                ) : (
                  filteredTeammates.map((tm) => (
                    <button
                      key={tm.id}
                      type="button"
                      className="rk-btn-outline"
                      style={{ justifyContent: 'space-between', fontSize: 12.5 }}
                      title={tm.kind === 'human' ? `点击添加为真人审批节点 (@${tm.slug})` : `点击添加为 AI 伙伴节点 (@${tm.slug})`}
                      onClick={() => void handleAddTeammateNode(tm)}
                    >
                      <span className="rk-truncate" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        {tm.kind === 'human' ? (
                          <User size={13} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                        ) : (
                          <Bot size={13} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                        )}
                        <span className="rk-truncate">{tm.displayName}</span>
                      </span>
                      <span className="font-mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {boundTeammateSlugSet.has(tm.slug) ? '本项目' : tm.kind === 'human' ? '审批' : tm.roleCategory}
                      </span>
                    </button>
                  ))
                )}
              </div>

              {filteredWorkflows.some((wf) => wf.slug !== dsl.metadata.slug) && (
                <>
                  <div className="rk-section-label" style={{ marginTop: 6 }}>
                    嵌入可复用子流程
                  </div>
                  <div className="rk-wf-palette">
                    {filteredWorkflows
                      .filter((wf) => wf.slug !== dsl.metadata.slug)
                      .map((wf) => (
                        <button
                          key={wf.id}
                          type="button"
                          className="rk-btn-outline"
                          style={{ justifyContent: 'space-between', fontSize: 12 }}
                          title={`作为子流程节点嵌入 (${wf.slug} v${wf.version})`}
                          onClick={() => handleAddSubWorkflowNode(wf)}
                        >
                          <span className="rk-truncate">+ {wf.name}</span>
                          <span className="font-mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                            v{wf.version}
                          </span>
                        </button>
                      ))}
                  </div>
                </>
              )}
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
                      <span className="rk-pill">
                        <Pin size={11} strokeWidth={ICON_STROKE} />
                        <span>{Object.keys(pinnedOutputs).length} 节点已冻结 Mock</span>
                      </span>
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
                              {m.proposal.missingTeammates && m.proposal.missingTeammates.length > 0 && (
                                <div className="rk-rp-stack" style={{ marginTop: 8, gap: 6 }}>
                                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--status-warning)' }}>
                                    检测到 {m.proposal.missingTeammates.length} 个缺失伙伴（外部伙伴库尚未存在）：
                                  </div>
                                  {m.proposal.missingTeammates.map((mt) => {
                                    const nowExists = teammates.some((t) => t.slug === mt.slug);
                                    return (
                                      <div key={mt.slug} className="rk-flat-card" style={{ padding: '6px 8px', gap: 5 }}>
                                        <div className="rk-approval-head">
                                          <span style={{ fontSize: 11.5, fontWeight: 500 }}>
                                            @{mt.slug} · {mt.displayName} ({mt.kind === 'human' ? '真人' : 'AI'})
                                          </span>
                                          {nowExists ? (
                                            <span className="rk-pill-ok">已创建</span>
                                          ) : (
                                            <button
                                              type="button"
                                              className="rk-btn-solid"
                                              style={{ padding: '2px 8px', fontSize: 11 }}
                                              disabled={busy}
                                              onClick={() => void handleCreateMissingTeammate(mt)}
                                            >
                                              一键创建并绑定
                                            </button>
                                          )}
                                        </div>
                                        {mt.reason && (
                                          <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{mt.reason}</div>
                                        )}
                                        {!nowExists && teammates.length > 0 && (
                                          <div className="rk-capsules">
                                            <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>或改用已有：</span>
                                            <select
                                              className="rk-field"
                                              style={{ fontSize: 11, padding: '2px 6px', height: 'auto' }}
                                              defaultValue=""
                                              onChange={(e) => {
                                                if (e.target.value) handleReassignMissingTeammate(mt.slug, e.target.value);
                                              }}
                                            >
                                              <option value="">选择已有伙伴替换…</option>
                                              {teammates.map((ex) => (
                                                <option key={ex.id} value={ex.slug}>
                                                  @{ex.slug} ({ex.displayName})
                                                </option>
                                              ))}
                                            </select>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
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
                    {copilotImages.length > 0 && (
                      <div className="rk-capsules" style={{ flexWrap: 'wrap', gap: 6 }}>
                        {copilotImages.map((img, idx) => (
                          <div key={`${img.name}-${idx}`} className="rk-ctx-chip" style={{ gap: 5, padding: '2px 6px' }}>
                            <img
                              src={img.previewUrl}
                              alt={img.name}
                              style={{ width: 22, height: 22, objectFit: 'cover', borderRadius: 4 }}
                            />
                            <span className="font-mono rk-truncate" style={{ maxWidth: 110, fontSize: 11 }}>
                              {img.name}
                            </span>
                            <button
                              type="button"
                              aria-label={`移除附图 ${img.name}`}
                              onClick={() => setCopilotImages((prev) => prev.filter((_, j) => j !== idx))}
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <textarea
                      className="rk-field"
                      rows={3}
                      placeholder="描述需求、直接粘贴原型/流程图截图，或要求复用伙伴与子流程（Ctrl+Enter 发送）…"
                      value={copilotInput}
                      onChange={(e) => setCopilotInput(e.target.value)}
                      onPaste={handleCopilotPaste}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          void handleSendCopilot();
                        }
                      }}
                    />
                    <div className="rk-approval-head">
                      <div className="rk-capsules">
                        <label className="rk-btn-ghost-sm" style={{ cursor: 'pointer' }} title="上传原型图、架构图或流程图截图（同步归档 raw/ 原典）">
                          + 附图
                          <input
                            type="file"
                            accept="image/*"
                            multiple
                            style={{ display: 'none' }}
                            onChange={handleCopilotImageInput}
                          />
                        </label>
                        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                          支持贴图 · 复用伙伴优先
                        </span>
                      </div>
                      <button
                        type="button"
                        className="rk-btn-solid"
                        disabled={copilotSending || (!copilotInput.trim() && copilotImages.length === 0)}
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
                              <Square size={11} strokeWidth={ICON_STROKE} fill="currentColor" />
                              <span>停止</span>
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
                                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                                onClick={() => handlePinRealStepOutput(s.nodeId, s.output)}
                              >
                                <Pin size={12} strokeWidth={ICON_STROKE} />
                                <span>冻结为 Mock</span>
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
                    <div className="rk-sb-empty-hint">点击顶栏「试跑」或选中节点点击「仅测此步」，可在此实时追踪执行与同屏审批。</div>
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
                      <Play size={12} strokeWidth={ICON_STROKE} />
                      <span>仅测此步</span>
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
                        <strong style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Pin size={12} strokeWidth={ICON_STROKE} />
                          <span>冻结 Mock 数据（仅调试态生效，$0）</span>
                        </strong>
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
                              [AI] {t.displayName} (@{t.slug})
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
                              <CrossProjectWikiPicker
                                currentProjectId={projectId}
                                value={cc.externalWikiRefs ?? []}
                                onChange={(refs: ExternalWikiRef[]) =>
                                  updateSelectedNodeContextConfig({ externalWikiRefs: refs })
                                }
                                invokeRpc={invokeRpc}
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
                              [真人] {ht.displayName} (@{ht.slug})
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
                        onClick={() => setTab('teammates')}
                      >
                        + 前往伙伴页管理真人审批成员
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
        </>
      )}
    </div>
  );
}
