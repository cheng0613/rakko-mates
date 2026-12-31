import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type MouseEvent } from 'react';
import {
  microsToUsd,
  type GitWorkspaceInspection,
  type PermissionMode,
  type ProjectSourceKind,
  type QueuedTurnRecord,
  type ReasoningEffort,
  type RuntimeKind,
  type SessionCheckpointRecord,
  type SessionKind,
  type SessionWorkLedger,
  type SidebarTagColor,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
  type WorktreeCreationPolicy,
  type WorktreePolicyState,
} from '@rakko/contracts';
import type { HostShellBridge, StreamEventMessage } from '@rakko/ui-host-sdk';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  Blocks,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Code2,
  Columns2,
  FileText,
  Folder,
  ICON_STROKE,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  ListChecks,
  Lock,
  LockOpen,
  Mic,
  Monitor,
  Newspaper,
  Paperclip,
  Plus,
  Puzzle,
  Scissors,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Users,
  Wrench,
  X,
} from '@rakko/design-system/icons';
import { MarkdownView } from './MarkdownView.js';
import { NewTaskContextBar, type ContextProjectItem } from './NewTaskContextBar.js';
import { TurnScrubber, type ScrubberTurnItem } from './TurnScrubber.js';

export interface SessionSummary {
  id: string;
  title: string;
  harness: RuntimeKind;
  modelGroup: string;
  reasoningEffort?: ReasoningEffort;
  workingDir: string;
  worktreeId?: string;
  workspaceDriver?: WorkspaceDriverKind;
  projectId?: string;
  sessionKind?: SessionKind;
  teammateSlug?: string;
  isPinned?: boolean;
  archivedAtMs?: number;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor;
  permissionMode: PermissionMode;
  status: string;
  lastMessagePreview?: string;
  updatedAtMs?: number;
}

export interface HarnessOption {
  kind: RuntimeKind;
  installed: boolean;
  source: 'managed' | 'path' | 'unavailable';
  version?: string;
  binaryPath?: string;
  capabilities?: {
    supportsSteer?: boolean;
    supportsResume?: boolean;
    supportsNativeMcp?: boolean;
    supportsPolicyHook?: boolean;
    supportsCompact?: boolean;
  };
}

export interface ModelCatalogEntry {
  providerId: string;
  protocol: string;
  modelId: string;
  modelGroup: string;
}

export interface HostedAppRefItem {
  appId: string;
  slug: string;
  name: string;
  version: string;
  channel?: string;
}

export interface PendingApprovalItem {
  id: string;
  sessionId: string;
  toolName: string;
  inputJson?: string;
  riskLevel: string;
  reason: string;
}

export interface AsyncQuestionItem {
  id: string;
  sessionId: string;
  prompt: string;
  options: string[];
  status: 'pending' | 'answered';
  answer?: string;
}

export interface SessionStatsSummary {
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  contextWindow: number;
  messageCount: number;
}

export interface PromptAttachment {
  name: string;
  mimeType: string;
  dataUrl?: string;
  textExcerpt?: string;
}

export type OnboardingCardAction = 'generate_flow' | 'ingest_wiki' | 'open_wiki' | 'open_flows' | 'start_orca';

export interface SessionOnboardingCardMeta {
  variant: 'project_onboarding' | 'subtask_context';
  projectName: string;
  rootPath: string;
  isGit: boolean;
  branch?: string;
  worktreePolicyLabel: string;
  wikiPageCount: number;
  wikiPagesPreview?: string[];
  flowCount: number;
  flowNames?: string[];
  teammateCount?: number;
}

export interface SessionWorkbenchProps {
  bridge: HostShellBridge;
  connected: boolean;
  activeSession: SessionSummary | null;
  defaultWorkingDir?: string;
  defaultIsGit?: boolean;
  defaultSourceKind?: ProjectSourceKind;
  defaultDriver?: WorkspaceDriverKind;
  defaultRepoUrl?: string;
  driverCapabilities?: WorkspaceDriverCapability[];
  activeProjectName?: string;
  activeProjectId?: string | null;
  availableProjects?: ContextProjectItem[];
  onSelectProject?: (projectId: string | null) => void;
  onOpenNewProject?: () => void;
  gitInspection?: GitWorkspaceInspection | null;
  gitInspectLoading?: boolean;
  gitFetching?: boolean;
  onFetchGitRemote?: () => Promise<void>;
  worktreePolicyState?: WorktreePolicyState;
  selectedBaseRef?: string;
  onSelectBaseRef?: (ref: string) => void;
  onChangeWorktreePolicy?: (patch: {
    globalDefault?: WorktreeCreationPolicy;
    projectOverride?: WorktreeCreationPolicy | null;
    defaultBaseRef?: string | null;
  }) => Promise<void>;
  onDraftWorkingDirChange?: (dir: string) => void;
  worktreeBranch?: string;
  /** B2.7-3: Dialog-first New Project mode + bottom-right local/remote selector + unified @mention roster */
  newProjectMode?: boolean;
  newProjectName?: string;
  onNewProjectNameChange?: (name: string) => void;
  newProjectDeployment?: 'local' | 'cloud_ready';
  onNewProjectDeploymentChange?: (target: 'local' | 'cloud_ready') => void;
  onCancelNewProjectMode?: () => void;
  onPickWorkingDir?: (currentDir?: string) => Promise<string | null>;
  mentionWorkflows?: Array<{ id: string; slug: string; name: string; bindingKind?: string }>;
  mentionTeammates?: Array<{ slug: string; displayName: string; kind: 'ai' | 'human'; roleCategory: string }>;
  mentionWikiPages?: Array<{ path: string; title: string }>;
  onReadWikiExcerpt?: (path: string) => Promise<string | null>;
  availableHarnesses: HarnessOption[];
  modelGroups: string[];
  modelCatalog?: ModelCatalogEntry[];
  recentSessions?: Array<{ id: string; title: string }>;
  installedApps?: HostedAppRefItem[];
  budgetSummary?: { spentMicros: number; dailyLimitMicros?: number };
  events: StreamEventMessage[];
  streamingText: string;
  streamingThinking?: string;
  lastStreamKind?: LiveStreamChunkKind;
  activeTools?: Array<{ toolCallId: string; toolName: string }>;
  isStreaming: boolean;
  pendingApprovals: PendingApprovalItem[];
  pendingQuestions?: AsyncQuestionItem[];
  sessionStats?: SessionStatsSummary | null;
  workLedger?: SessionWorkLedger | null;
  queuedTurns?: QueuedTurnRecord[];
  checkpoints?: SessionCheckpointRecord[];
  pendingExternalAttachments?: PromptAttachment[];
  onConsumeExternalAttachments?: () => void;
  onSendPrompt: (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    reasoningEffort?: ReasoningEffort;
    workingDir: string;
    useWorktree: boolean;
    worktreePolicy?: WorktreeCreationPolicy;
    baseRef?: string;
    workspaceDriver?: WorkspaceDriverKind;
    permissionMode: PermissionMode;
    attachments: PromptAttachment[];
  }) => Promise<void>;
  onEnqueueTurn?: (prompt: string, attachments: PromptAttachment[]) => Promise<void>;
  onUpdateQueuedTurn?: (queueItemId: string, prompt: string) => Promise<void>;
  onCancelQueuedTurn?: (queueItemId: string) => Promise<void>;
  onPromoteQueuedTurnToSteer?: (queueItemId: string) => Promise<void>;
  onRewindToCheckpoint?: (
    checkpointId: string,
    opts: { restoreFiles: boolean; editedPrompt?: string },
  ) => Promise<void>;
  onUpdateSession?: (patch: {
    title?: string;
    modelGroup?: string;
    reasoningEffort?: ReasoningEffort;
    permissionMode?: PermissionMode;
  }) => Promise<void>;
  onCompactSession?: () => Promise<void>;
  onSteerTurn?: (message: string) => Promise<void>;
  onInterruptTurn?: () => Promise<void>;
  onSwitchHarness: (toHarness: RuntimeKind, toModelGroup?: string) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: 'approved' | 'denied',
    opts?: { scope?: 'once' | 'session'; reason?: string },
  ) => Promise<void>;
  onAnswerQuestion?: (questionId: string, answer: string) => Promise<void>;
  onSearchFiles?: (workingDir: string, query: string) => Promise<string[]>;
  onReadFileExcerpt?: (workingDir: string, relPath: string) => Promise<string | null>;
  onOpenHostedApp?: (appId: string) => void;
  onOpenModelSettings?: () => void;
  onSelectSessionRef?: (sessionId: string) => void;
  onNewTask?: () => void;
  onOnboardingAction?: (action: OnboardingCardAction) => void;
  externalDraftRequest?: { nonce: number; text: string } | null;
  orcaMode?: {
    pendingEnabled: boolean;
    teamActive: boolean;
    workerCount: number;
    runningCount: number;
    splitOpen: boolean;
    savedTeams: Array<{ id: string; name: string; memberCount: number }>;
    selectedSavedTeamId: string;
    onSelectPendingOrca: (enabled: boolean, savedTeamId?: string) => void;
    onStartNow?: (savedTeamId?: string) => Promise<void>;
    onToggleSplit: () => void;
  };
}

interface ToolStepItem {
  toolCallId: string;
  toolName: string;
  input?: unknown;
  output?: unknown;
  status: 'running' | 'ok' | 'error';
}

export type TimelineDividerMeta =
  | {
      type: 'model_switch';
      fromModelGroup: string;
      toModelGroup: string;
      harness?: string;
    }
  | {
      type: 'handover';
      fromHarness: string;
      toHarness: string;
      modelGroup?: string;
      atSeq?: number;
      layer2Degraded?: boolean;
      ledgerItemCount: number;
      filesTouched: string[];
      commandsRun: string[];
      conclusions: string[];
      previewText?: string;
    }
  | {
      type: 'compaction';
      autoCompacted: boolean;
      tokensBefore?: number;
      tokensAfter?: number;
      compactedCount?: number;
      summary?: string;
      ledgerItemCount: number;
      filesTouched: string[];
      commandsRun: string[];
      conclusions: string[];
      fallbackText: string;
    };

interface RenderedTurn {
  id: string;
  turnId?: string;
  kind: 'user' | 'assistant' | 'system';
  harness?: string;
  text: string;
  thinking?: string;
  error?: string;
  costMicros?: number;
  createdAtMs?: number;
  attachments?: Array<{ name: string; mimeType: string; dataUrl?: string }>;
  tools: ToolStepItem[];
  timeline?: TimelineDividerMeta;
  onboardingCard?: SessionOnboardingCardMeta;
}

const EFFORT_STEPS: ReadonlyArray<{ key: ReasoningEffort; label: string; rec: string; pct: number }> = [
  { key: 'low', label: '低', rec: '', pct: 0 },
  { key: 'medium', label: '中', rec: '', pct: 33.3 },
  { key: 'high', label: '高', rec: '· 推荐', pct: 66.6 },
  { key: 'xhigh', label: '极高', rec: '· 深度', pct: 100 },
];

const HARNESS_DISPLAY: Record<RuntimeKind, { name: string; letter: string }> = {
  pi: { name: 'Pi', letter: 'P' },
  opencode: { name: 'OpenCode', letter: 'O' },
  'claude-code': { name: 'Claude Code', letter: 'C' },
  codex: { name: 'Codex', letter: 'X' },
  acp: { name: 'ACP', letter: 'A' },
  'cua-external': { name: 'CUA', letter: 'U' },
};

const GROUP_DESCRIPTIONS: Record<string, { label: string; hint: string; effort: string }> = {
  fast: { label: 'fast · 极速轻量', hint: '低延迟补全与轻量问答', effort: '低' },
  standard: { label: 'standard · 默认均衡', hint: '日常编码、重构与工具编排', effort: '高' },
  expert: { label: 'expert · 深度推理', hint: '复杂架构设计与疑难排错', effort: '极高' },
  'vision-cua': { label: 'vision-cua · 多模态视觉', hint: '截图识别与界面分析', effort: '中' },
};

function extractForgePreviewCard(output: unknown): {
  appId: string;
  slug: string;
  version: string;
  releaseId?: string;
  previewUrl?: string;
  preflightOk?: boolean;
} | null {
  if (!output || typeof output !== 'object') return null;
  const rec = output as Record<string, unknown>;
  let candidate: Record<string, unknown> | null = null;
  if (rec.details && typeof rec.details === 'object') {
    candidate = rec.details as Record<string, unknown>;
  } else if (typeof rec.appId === 'string' && typeof rec.slug === 'string') {
    candidate = rec;
  } else if (Array.isArray(rec.content)) {
    for (const part of rec.content as Array<Record<string, unknown>>) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text) as Record<string, unknown>;
          if (parsed && typeof parsed.appId === 'string' && typeof parsed.slug === 'string') {
            candidate = parsed;
            break;
          }
        } catch {
          // Ignore non-JSON text
        }
      }
    }
  }
  if (!candidate || typeof candidate.appId !== 'string' || typeof candidate.slug !== 'string') return null;
  const preflight = candidate.preflight as { ok?: boolean } | undefined;
  return {
    appId: candidate.appId,
    slug: candidate.slug,
    version: typeof candidate.version === 'string' ? candidate.version : 'draft',
    ...(typeof candidate.releaseId === 'string' ? { releaseId: candidate.releaseId } : {}),
    ...(typeof candidate.previewUrl === 'string' && candidate.previewUrl ? { previewUrl: candidate.previewUrl } : {}),
    ...(preflight && typeof preflight.ok === 'boolean' ? { preflightOk: preflight.ok } : {}),
  };
}

function formatCompactJson(value: unknown, maxLen = 220): string {
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!raw) return '';
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw;
  } catch {
    return String(value);
  }
}

function formatClock(ms?: number): string {
  if (!ms) return '刚刚';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatDurationMinSec(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}k tok`;
  return `${safe} tok`;
}

/** Compact token number without unit suffix, matching Cindy's `518.9k → 70.5k tokens` pill. */
export function formatTokenCountShort(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}k`;
  return `${safe}`;
}

const PROVIDER_PRETTY_NAMES: Record<string, string> = {
  google: 'Google Gemini',
  gemini: 'Google Gemini',
  'google-gemini': 'Google Gemini',
  anthropic: 'Anthropic',
  claude: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

/** Resolves a modelGroup or modelId into Cindy's `Provider · model-id` display label. */
export function formatModelSwitchLabel(
  modelGroup: string,
  catalog: readonly ModelCatalogEntry[],
): string {
  const trimmed = modelGroup.trim();
  if (!trimmed) return 'default';
  const entry =
    catalog.find((m) => m.modelGroup === trimmed) ?? catalog.find((m) => m.modelId === trimmed);
  if (!entry) return trimmed;
  const provKey = entry.providerId.trim().toLowerCase();
  const provLabel =
    PROVIDER_PRETTY_NAMES[provKey] ??
    (entry.providerId && entry.providerId !== 'primary-provider' ? entry.providerId : '');
  return provLabel ? `${provLabel} · ${entry.modelId}` : entry.modelId;
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
}

const LEGACY_COMPACTION_PREFIX = /^(上下文使用率达|上下文已压缩|会话上下文已压缩)/;

export function formatTpsCompact(tps: number): string {
  const safe = Math.max(0, tps);
  return safe >= 10 ? `${Math.round(safe)} tok/s` : `${safe.toFixed(1)} tok/s`;
}

export function buildSparklineSvgPaths(
  samples: readonly number[],
  width = 112,
  height = 46,
): { linePoints: string; areaPoints: string } {
  const list = samples.length >= 2 ? samples : [0, ...samples, samples[0] ?? 0];
  const maxVal = Math.max(10, ...list);
  const padX = 2;
  const topY = 8;
  const baseY = height - 3;
  const spanX = width - padX * 2;
  const spanY = baseY - topY;
  const coords = list.map((v, i) => {
    const x = padX + (i / Math.max(1, list.length - 1)) * spanX;
    const y = baseY - (Math.max(0, v) / maxVal) * spanY;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const linePoints = coords.join(' ');
  const areaPoints = `${linePoints} ${(width - padX).toFixed(1)},${baseY} ${padX},${baseY}`;
  return { linePoints, areaPoints };
}

export function computeAnchoredPopoverPos(
  anchor: { left: number; right: number; top: number; bottom: number },
  pop: { width: number; height: number },
  viewport: { width: number; height: number },
  opts: { align: 'left' | 'right'; preferSide: 'above' | 'below'; gap?: number; margin?: number },
): { left: number; top: number; maxHeight: number; side: 'above' | 'below' } {
  const gap = opts.gap ?? 8;
  const margin = opts.margin ?? 12;
  const spaceAbove = Math.max(0, anchor.top - margin - gap);
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - margin - gap);

  let side: 'above' | 'below';
  if (opts.preferSide === 'below') {
    side = spaceBelow >= pop.height || spaceBelow >= spaceAbove ? 'below' : 'above';
  } else {
    side = spaceAbove >= pop.height || spaceAbove >= spaceBelow ? 'above' : 'below';
  }

  const availH = side === 'below' ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(180, Math.min(Math.floor(availH), Math.max(180, viewport.height - margin * 2)));
  const effectiveH = Math.min(pop.height, maxHeight);
  const rawTop = side === 'below' ? anchor.bottom + gap : anchor.top - gap - effectiveH;
  const top = Math.max(margin, Math.min(rawTop, Math.max(margin, viewport.height - effectiveH - margin)));

  const effectiveW = Math.min(pop.width, Math.max(180, viewport.width - margin * 2));
  const rawLeft = opts.align === 'right' ? anchor.right - effectiveW : anchor.left;
  const left = Math.max(margin, Math.min(rawLeft, Math.max(margin, viewport.width - effectiveW - margin)));

  return { left: Math.round(left), top: Math.round(top), maxHeight, side };
}

export type ToolActionKind = 'file_write' | 'file_read' | 'command' | 'search' | 'tool';

export interface ToolActionSummary {
  kind: ToolActionKind;
  verb: string;
  target: string;
  detail?: string;
  isFileWrite: boolean;
  addedLines?: number;
  removedLines?: number;
}

export interface ChecklistStepItem {
  title: string;
  status: 'done' | 'in_progress' | 'pending' | 'skipped' | 'failed';
}

export interface ActiveStepSummary {
  steps: ChecklistStepItem[];
  total: number;
  doneCount: number;
  currentStepNumber: number;
  progressRatio: number;
  shouldShowPill: boolean;
}

export type LiveStreamChunkKind = 'idle' | 'thinking' | 'text' | 'tool';

export interface LiveActivityPhase {
  label: string;
  sidebarHint: string;
  tone: 'amber' | 'waiting';
}

export interface TraceDisplayWindow<T> {
  visible: T[];
  hiddenCount: number;
  hiddenSummary: string;
}

function countTextLines(text: unknown): number {
  if (typeof text !== 'string' || !text.length) return 0;
  return text.split('\n').length;
}

/** Strips boilerplate leading `cd <dir> &&` / `Set-Location <dir>;` so shell steps show the real command cleanly. */
export function summarizeShellCommand(rawCommand: string, maxLen = 56): string {
  let cmd = rawCommand.replace(/\s+/g, ' ').trim();
  const cdPrefixRe = /^(?:(?:cd|chdir|pushd|set-location|sl)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*)+/i;
  const stripped = cmd.replace(cdPrefixRe, '').trim();
  if (stripped) cmd = stripped;
  return cmd.length > maxLen ? `${cmd.slice(0, maxLen - 1)}…` : cmd;
}

export function describeToolAction(toolName: string, input?: unknown): ToolActionSummary {
  const lower = toolName.toLowerCase();
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
  const rawCommand =
    (typeof obj?.command === 'string' && obj.command) ||
    (typeof obj?.CommandLine === 'string' && obj.CommandLine) ||
    (typeof obj?.cmd === 'string' && obj.cmd) ||
    '';
  const rawPath =
    (typeof obj?.path === 'string' && obj.path) ||
    (typeof obj?.Path === 'string' && obj.Path) ||
    (typeof obj?.filePath === 'string' && obj.filePath) ||
    (typeof obj?.file === 'string' && obj.file) ||
    '';
  const rawQuery =
    (typeof obj?.query === 'string' && obj.query) ||
    (typeof obj?.pattern === 'string' && obj.pattern) ||
    (typeof obj?.Query === 'string' && obj.Query) ||
    '';

  const isCommand =
    lower.includes('bash') ||
    lower.includes('exec') ||
    lower.includes('shell') ||
    lower.includes('run_command') ||
    (lower === 'run' && Boolean(rawCommand)) ||
    (Boolean(rawCommand) && !rawPath);
  if (isCommand) {
    const cleanCmd = rawCommand ? summarizeShellCommand(rawCommand) : toolName;
    return {
      kind: 'command',
      verb: '运行',
      target: cleanCmd,
      ...(rawCommand ? { detail: rawCommand } : {}),
      isFileWrite: false,
    };
  }

  const shortFile = rawPath ? rawPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || rawPath : toolName;
  const isWrite = lower.includes('write') || lower.includes('create');
  const isEdit = lower.includes('edit') || lower.includes('patch') || lower.includes('replace');

  if (isWrite || isEdit) {
    let addedLines: number | undefined;
    let removedLines: number | undefined;
    if (isWrite) {
      const content = obj?.content ?? obj?.Content;
      if (typeof content === 'string') {
        addedLines = countTextLines(content);
        removedLines = 0;
      }
    } else if (obj) {
      const edits = Array.isArray(obj.edits ?? obj.Edits)
        ? ((obj.edits ?? obj.Edits) as Array<Record<string, unknown>>)
        : null;
      if (edits && edits.length > 0) {
        let add = 0;
        let del = 0;
        for (const ed of edits) {
          add += countTextLines(ed.replacement ?? ed.Replacement ?? ed.newText ?? ed.new_string);
          del += countTextLines(ed.target ?? ed.Target ?? ed.oldText ?? ed.old_string);
        }
        addedLines = add;
        removedLines = del;
      } else {
        const rep = obj.replacement ?? obj.Replacement ?? obj.newText ?? obj.new_string;
        const tgt = obj.target ?? obj.Target ?? obj.oldText ?? obj.old_string;
        if (typeof rep === 'string' || typeof tgt === 'string') {
          addedLines = countTextLines(rep);
          removedLines = countTextLines(tgt);
        }
      }
    }
    return {
      kind: 'file_write',
      verb: isWrite ? '创建' : '编辑',
      target: shortFile,
      ...(rawPath ? { detail: rawPath } : {}),
      isFileWrite: Boolean(rawPath),
      ...(addedLines !== undefined ? { addedLines } : {}),
      ...(removedLines !== undefined ? { removedLines } : {}),
    };
  }

  if (lower.includes('grep') || lower.includes('search') || lower.includes('find') || lower.includes('glob')) {
    const qTarget = rawQuery
      ? rawQuery.length > 42
        ? `${rawQuery.slice(0, 41)}…`
        : rawQuery
      : shortFile;
    return {
      kind: 'search',
      verb: '搜索',
      target: qTarget,
      ...(rawQuery || rawPath ? { detail: rawQuery || rawPath } : {}),
      isFileWrite: false,
    };
  }

  if (lower.includes('read') || lower.includes('view') || lower.includes('list')) {
    return {
      kind: 'file_read',
      verb: '读取',
      target: shortFile,
      ...(rawPath ? { detail: rawPath } : {}),
      isFileWrite: false,
    };
  }

  return {
    kind: 'tool',
    verb: '调用',
    target: rawPath ? shortFile : toolName,
    ...(rawPath ? { detail: rawPath } : {}),
    isFileWrite: false,
  };
}

function formatTraceCountsSummary(tools: ReadonlyArray<{ toolName: string; input?: unknown }>): string {
  let writes = 0;
  let cmds = 0;
  let reads = 0;
  let searches = 0;
  let others = 0;
  for (const t of tools) {
    const k = describeToolAction(t.toolName, t.input).kind;
    if (k === 'file_write') writes += 1;
    else if (k === 'command') cmds += 1;
    else if (k === 'file_read') reads += 1;
    else if (k === 'search') searches += 1;
    else others += 1;
  }
  const parts: string[] = [];
  if (writes > 0) parts.push(`${writes} 次文件修改`);
  if (cmds > 0) parts.push(`${cmds} 次命令`);
  if (reads > 0) parts.push(`${reads} 次读取`);
  if (searches > 0) parts.push(`${searches} 次搜索`);
  if (others > 0) parts.push(`${others} 次工具调用`);
  return parts.join(' · ');
}

/** Keeps the Cindy working trace compact (<= maxVisible steps) while prioritizing file writes + latest activity. */
export function buildTraceDisplayWindow<T extends { toolName: string; input?: unknown }>(
  tools: ReadonlyArray<T>,
  opts?: { maxVisible?: number; expandedAll?: boolean },
): TraceDisplayWindow<T> {
  const maxVisible = opts?.maxVisible ?? 4;
  if (opts?.expandedAll || tools.length <= maxVisible) {
    return { visible: [...tools], hiddenCount: 0, hiddenSummary: '' };
  }
  const keepIndices = new Set<number>();
  // Always keep the latest 2 active steps
  const tailKeep = Math.min(2, maxVisible);
  for (let i = tools.length - tailKeep; i < tools.length; i += 1) {
    keepIndices.add(i);
  }
  // Prioritize most recent file_write steps (Cindy-style highlight of created/edited files)
  for (let i = tools.length - 1; i >= 0 && keepIndices.size < maxVisible; i -= 1) {
    if (!keepIndices.has(i) && describeToolAction(tools[i]!.toolName, tools[i]!.input).isFileWrite) {
      keepIndices.add(i);
    }
  }
  // Fill remaining slots from the tail
  for (let i = tools.length - 1; i >= 0 && keepIndices.size < maxVisible; i -= 1) {
    keepIndices.add(i);
  }
  const visible: T[] = [];
  const hidden: T[] = [];
  for (let i = 0; i < tools.length; i += 1) {
    if (keepIndices.has(i)) visible.push(tools[i]!);
    else hidden.push(tools[i]!);
  }
  return {
    visible,
    hiddenCount: hidden.length,
    hiddenSummary: formatTraceCountsSummary(hidden),
  };
}

export function summarizeWorkHeadline(tools: ReadonlyArray<{ toolName: string; input?: unknown }>): string {
  const detail = formatTraceCountsSummary(tools);
  return detail ? `已工作 · ${detail}` : `已工作 ${tools.length} 步`;
}

export function extractGeneratedFiles(tools: ReadonlyArray<{ toolName: string; input?: unknown; status: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tools) {
    if (t.status === 'error') continue;
    const desc = describeToolAction(t.toolName, t.input);
    if (desc.isFileWrite && desc.target && !seen.has(desc.target)) {
      seen.add(desc.target);
      out.push(desc.target);
    }
  }
  return out;
}

export function extractChecklistSteps(tools: ReadonlyArray<{ toolName: string; input?: unknown }>): ChecklistStepItem[] {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const t = tools[i]!;
    const lower = t.toolName.toLowerCase();
    if (!lower.includes('step') && !lower.includes('todo') && !lower.includes('plan')) continue;
    const obj = t.input && typeof t.input === 'object' ? (t.input as Record<string, unknown>) : undefined;
    const rawList = obj?.steps ?? obj?.todos ?? obj?.items;
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const parsed: ChecklistStepItem[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = String(rec.title ?? rec.content ?? rec.label ?? '').trim();
      if (!title) continue;
      const st = String(rec.status ?? 'pending').toLowerCase();
      parsed.push({
        title,
        status:
          st === 'done' || st === 'completed'
            ? 'done'
            : st === 'in_progress' || st === 'running' || st === 'active'
              ? 'in_progress'
              : st === 'skipped'
                ? 'skipped'
                : st === 'failed' || st === 'error'
                  ? 'failed'
                  : 'pending',
      });
    }
    if (parsed.length > 0) return parsed;
  }
  return [];
}

/** Computes Cindy's composer-top `第 X / N 步` progress summary and auto-hide visibility. */
export function computeActiveStepSummary(
  steps: ReadonlyArray<ChecklistStepItem>,
  isStreaming: boolean,
): ActiveStepSummary {
  const total = steps.length;
  if (total === 0) {
    return {
      steps: [],
      total: 0,
      doneCount: 0,
      currentStepNumber: 0,
      progressRatio: 0,
      shouldShowPill: false,
    };
  }
  const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const hasUnfinished = steps.some((s) => s.status === 'in_progress' || s.status === 'pending');
  const activeIdx = steps.findIndex((s) => s.status === 'in_progress');
  const currentStepNumber =
    activeIdx >= 0
      ? activeIdx + 1
      : doneCount >= total
        ? total
        : Math.min(total, doneCount + 1);
  return {
    steps: [...steps],
    total,
    doneCount,
    currentStepNumber,
    progressRatio: total > 0 ? Math.min(1, Math.max(0, doneCount / total)) : 0,
    shouldShowPill: isStreaming || hasUnfinished,
  };
}

/** Derives Cindy's fine-grained live activity phase for composer top-left + sidebar running subtitle. */
export function deriveLiveActivityPhase(input: {
  isStreaming: boolean;
  pendingApprovalCount: number;
  pendingQuestionCount: number;
  activeTools: ReadonlyArray<{ toolName: string; input?: unknown }>;
  lastStreamKind?: LiveStreamChunkKind;
  hasThinking: boolean;
  hasText: boolean;
}): LiveActivityPhase | null {
  if (input.pendingApprovalCount > 0) {
    return { label: '等待确认权限...', sidebarHint: '等待审批...', tone: 'waiting' };
  }
  if (input.pendingQuestionCount > 0) {
    return { label: '等待你的回复...', sidebarHint: '等待回复...', tone: 'waiting' };
  }
  if (!input.isStreaming) {
    return null;
  }
  if (input.activeTools.length > 0) {
    const nonChecklist = [...input.activeTools]
      .reverse()
      .find((t) => {
        const l = t.toolName.toLowerCase();
        return !l.includes('step') && !l.includes('todo');
      });
    const activeTool = nonChecklist ?? input.activeTools[input.activeTools.length - 1]!;
    const activeLower = activeTool.toolName.toLowerCase();
    if (activeLower.includes('step') || activeLower.includes('todo')) {
      return { label: '正在更新进度...', sidebarHint: '规划中...', tone: 'amber' };
    }
    const desc = describeToolAction(activeTool.toolName, activeTool.input);
    if (desc.kind === 'command') {
      return { label: '运行命令中...', sidebarHint: '运行命令...', tone: 'amber' };
    }
    if (desc.kind === 'file_write') {
      return { label: '正在修改文件...', sidebarHint: '修改文件...', tone: 'amber' };
    }
    if (desc.kind === 'file_read') {
      return { label: '正在读取文件...', sidebarHint: '探索...', tone: 'amber' };
    }
    if (desc.kind === 'search') {
      return { label: '正在搜索...', sidebarHint: '探索...', tone: 'amber' };
    }
    return { label: '运行中...', sidebarHint: '执行中...', tone: 'amber' };
  }
  if (
    input.lastStreamKind === 'thinking' ||
    (input.hasThinking && !input.hasText && input.lastStreamKind !== 'text')
  ) {
    return { label: '正在思考...', sidebarHint: '思考中...', tone: 'amber' };
  }
  if (input.lastStreamKind === 'text' || input.hasText) {
    return { label: '正在回复...', sidebarHint: '回复中...', tone: 'amber' };
  }
  return { label: '等待模型响应...', sidebarHint: '等待响应...', tone: 'amber' };
}

const PERMISSION_LABELS: Record<PermissionMode, string> = {
  'read-only': '只读模式',
  'workspace-write': '工作区写入',
  'full-access': '完全访问',
};

export function groupEventsIntoTurns(events: StreamEventMessage[]): RenderedTurn[] {
  const turns: RenderedTurn[] = [];
  let pendingTools: ToolStepItem[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const createdAtMs = typeof d.createdAtMs === 'number' ? d.createdAtMs : undefined;

    if (ev.topic === 'tool.call.started') {
      const id = String(d.toolCallId ?? '').trim();
      const existing = id ? pendingTools.find((t) => t.toolCallId === id) : undefined;
      if (existing) {
        if (d.input !== undefined) existing.input = d.input;
        if (typeof d.toolName === 'string' && d.toolName) existing.toolName = d.toolName;
      } else {
        pendingTools.push({
          toolCallId: id || `tc_${i}`,
          toolName: String(d.toolName ?? 'tool'),
          input: d.input,
          status: 'running',
        });
      }
      continue;
    }

    if (ev.topic === 'tool.call.completed') {
      const id = String(d.toolCallId ?? '');
      const existing = pendingTools.find((t) => t.toolCallId === id && id !== '');
      if (existing) {
        existing.status = d.ok === false ? 'error' : 'ok';
        existing.output = d.output;
      } else {
        pendingTools.push({
          toolCallId: id || `tc_${i}`,
          toolName: String(d.toolName ?? 'tool'),
          output: d.output,
          status: d.ok === false ? 'error' : 'ok',
        });
      }
      continue;
    }

    if (ev.topic === 'session.model.switched') {
      const fromModelGroup = String(d.fromModelGroup ?? '');
      const toModelGroup = String(d.toModelGroup ?? '');
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: `${fromModelGroup} → ${toModelGroup}`,
        tools: [],
        timeline: {
          type: 'model_switch',
          fromModelGroup,
          toModelGroup,
          ...(typeof d.harness === 'string' ? { harness: d.harness } : {}),
        },
      });
      continue;
    }

    if (ev.topic === 'session.handover.completed') {
      const fromHarness = String(d.fromHarness ?? '');
      const toHarness = String(d.toHarness ?? '');
      const filesTouched = toStringList(d.filesTouched);
      const commandsRun = toStringList(d.commandsRun);
      const conclusions = toStringList(d.conclusions);
      const rawCount = typeof d.ledgerItemCount === 'number' ? d.ledgerItemCount : 0;
      const derivedCount = filesTouched.length + commandsRun.length + conclusions.length;
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: `已从 ${fromHarness} 切换到 ${toHarness}`,
        tools: [],
        timeline: {
          type: 'handover',
          fromHarness,
          toHarness,
          ...(typeof d.modelGroup === 'string' && d.modelGroup ? { modelGroup: d.modelGroup } : {}),
          ...(typeof d.atSeq === 'number' ? { atSeq: d.atSeq } : {}),
          ...(typeof d.layer2Degraded === 'boolean' ? { layer2Degraded: d.layer2Degraded } : {}),
          ledgerItemCount: rawCount > 0 ? rawCount : derivedCount,
          filesTouched,
          commandsRun,
          conclusions,
          ...(typeof d.handoverPreview === 'string' && d.handoverPreview ? { previewText: d.handoverPreview } : {}),
        },
      });
      continue;
    }

    if (ev.topic === 'session.workspace_materialized') {
      const branchLabel = typeof d.branch === 'string' && d.branch ? d.branch : String(d.workingDir ?? '');
      const rawTool = typeof d.triggeredByTool === 'string' ? d.triggeredByTool : typeof d.triggerTool === 'string' ? d.triggerTool : '';
      const triggerTool = rawTool ? `（由 ${rawTool} 触发）` : '';
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: `已按需创建独立副本 worktree：${branchLabel}${triggerTool}`,
        tools: [],
      });
      continue;
    }

    if (ev.topic === 'turn.interrupted') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: '当前执行已由用户停止。',
        tools: pendingTools,
      });
      pendingTools = [];
      continue;
    }

    if (ev.topic === 'approval.requested' || ev.topic === 'approval.resolved') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text:
          ev.topic === 'approval.requested'
            ? `安全门禁拦截：${String(d.toolName ?? '')} — ${String(d.reason ?? '')}`
            : `权限审批结果：${String(d.toolName ?? '')} → ${d.status === 'approved' ? '已批准' : '已拒绝'}${d.scope === 'session' ? '（本会话放行）' : ''}`,
        tools: [],
      });
      continue;
    }

    if (ev.topic === 'question.async.created' || ev.topic === 'question.async.answered') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text:
          ev.topic === 'question.async.created'
            ? `Agent 提问：${String(d.prompt ?? '')}`
            : `已回复提问：${String(d.answer ?? '')}`,
        tools: [],
      });
      continue;
    }

    const role = String(d.role ?? 'system');
    if (role === 'user') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        ...(typeof d.turnId === 'string' && d.turnId ? { turnId: d.turnId } : {}),
        kind: 'user',
        text: String(d.text ?? ''),
        ...(createdAtMs ? { createdAtMs } : {}),
        ...(Array.isArray(d.attachments)
          ? {
              attachments: (d.attachments as Array<Record<string, unknown>>)
                .filter((a) => a && typeof a === 'object')
                .map((a) => ({
                  name: String(a.name ?? ''),
                  mimeType: String(a.mimeType ?? 'application/octet-stream'),
                  ...(typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/') ? { dataUrl: a.dataUrl } : {}),
                })),
            }
          : {}),
        tools: [],
      });
      continue;
    }

    if (role === 'assistant') {
      const rawOnboarding =
        d.onboardingCard && typeof d.onboardingCard === 'object'
          ? (d.onboardingCard as Record<string, unknown>)
          : null;
      const onboardingCard: SessionOnboardingCardMeta | undefined =
        rawOnboarding &&
        (rawOnboarding.variant === 'project_onboarding' || rawOnboarding.variant === 'subtask_context') &&
        typeof rawOnboarding.projectName === 'string'
          ? {
              variant: rawOnboarding.variant,
              projectName: rawOnboarding.projectName,
              rootPath: typeof rawOnboarding.rootPath === 'string' ? rawOnboarding.rootPath : '.',
              isGit: rawOnboarding.isGit === true,
              ...(typeof rawOnboarding.branch === 'string' && rawOnboarding.branch
                ? { branch: rawOnboarding.branch }
                : {}),
              worktreePolicyLabel:
                typeof rawOnboarding.worktreePolicyLabel === 'string'
                  ? rawOnboarding.worktreePolicyLabel
                  : '按需隔离',
              wikiPageCount: typeof rawOnboarding.wikiPageCount === 'number' ? rawOnboarding.wikiPageCount : 0,
              ...(Array.isArray(rawOnboarding.wikiPagesPreview)
                ? { wikiPagesPreview: rawOnboarding.wikiPagesPreview.map(String).slice(0, 4) }
                : {}),
              flowCount: typeof rawOnboarding.flowCount === 'number' ? rawOnboarding.flowCount : 0,
              ...(Array.isArray(rawOnboarding.flowNames)
                ? { flowNames: rawOnboarding.flowNames.map(String).slice(0, 4) }
                : {}),
              ...(typeof rawOnboarding.teammateCount === 'number'
                ? { teammateCount: rawOnboarding.teammateCount }
                : {}),
            }
          : undefined;
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'assistant',
        ...(typeof d.harness === 'string' ? { harness: d.harness } : {}),
        text: String(d.text ?? ''),
        ...(typeof d.thinking === 'string' && d.thinking ? { thinking: d.thinking } : {}),
        ...(typeof d.error === 'string' && d.error ? { error: d.error } : {}),
        ...(typeof d.costMicros === 'number' ? { costMicros: d.costMicros } : {}),
        ...(createdAtMs ? { createdAtMs } : {}),
        ...(onboardingCard ? { onboardingCard } : {}),
        tools: pendingTools,
      });
      pendingTools = [];
      continue;
    }

    const rawSystemText = typeof d.error === 'string' ? '' : String(d.text ?? '');
    const isCompactionEvent =
      ev.topic === 'session.compacted' ||
      d.eventKind === 'compaction' ||
      d.autoCompacted === true ||
      LEGACY_COMPACTION_PREFIX.test(rawSystemText);

    if (isCompactionEvent && typeof d.error !== 'string') {
      const filesTouched = toStringList(d.filesTouched);
      const commandsRun = toStringList(d.commandsRun);
      const conclusions = toStringList(d.conclusions);
      const rawCount = typeof d.ledgerItemCount === 'number' ? d.ledgerItemCount : 0;
      const derivedCount = filesTouched.length + commandsRun.length + conclusions.length;
      const autoCompacted =
        d.autoCompacted === true || rawSystemText.startsWith('上下文使用率达');
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: rawSystemText,
        tools: pendingTools,
        timeline: {
          type: 'compaction',
          autoCompacted,
          ...(typeof d.tokensBefore === 'number' && d.tokensBefore > 0 ? { tokensBefore: d.tokensBefore } : {}),
          ...(typeof d.tokensAfter === 'number' && d.tokensAfter >= 0 ? { tokensAfter: d.tokensAfter } : {}),
          ...(typeof d.compactedCount === 'number' && d.compactedCount > 0
            ? { compactedCount: d.compactedCount }
            : {}),
          ...(typeof d.summary === 'string' && d.summary.trim() ? { summary: d.summary.trim() } : {}),
          ledgerItemCount: rawCount > 0 ? rawCount : derivedCount,
          filesTouched,
          commandsRun,
          conclusions,
          fallbackText: rawSystemText,
        },
      });
      pendingTools = [];
      continue;
    }

    turns.push({
      id: `ev_${ev.seq ?? i}`,
      kind: 'system',
      text: rawSystemText,
      ...(typeof d.error === 'string' ? { error: d.error } : {}),
      tools: pendingTools,
    });
    pendingTools = [];
  }

  if (pendingTools.length > 0) {
    turns.push({
      id: 'pending_tools',
      kind: 'assistant',
      text: '',
      tools: pendingTools,
    });
  }
  return turns;
}

/** Build turn-level entries for Cindy's left-edge quick-jump ruler (user prompt + paired assistant excerpt). */
export function buildScrubberItems(turns: readonly RenderedTurn[], fallbackHarness = '本机工作台'): ScrubberTurnItem[] {
  const items: ScrubberTurnItem[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i]!;
    if (t.kind !== 'user') continue;
    let reply = '';
    for (let j = i + 1; j < turns.length; j += 1) {
      const next = turns[j]!;
      if (next.kind === 'user') break;
      if (next.kind === 'assistant' && next.text.trim()) {
        reply = next.text.replace(/\s+/g, ' ').trim();
        break;
      }
    }
    items.push({
      id: t.id,
      index: items.length,
      prompt: t.text.replace(/\s+/g, ' ').trim() || '（附件消息）',
      reply,
      timeLabel: formatClock(t.createdAtMs),
      sourceLabel: fallbackHarness,
    });
  }
  return items;
}

type OpenPopover = 'plus' | 'perm' | 'collab' | 'model' | 'effort' | 'ws' | 'ledger' | null;

interface LiveRunTelemetry {
  startedAtMs: number;
  elapsedSec: number;
  currentTps: number;
  lastTps: number;
  avgTps: number;
  peakTps: number;
  outputTokens: number;
  samples: number[];
}

/**
 * Cindy-style autonomous single-session workbench UI (UX-08 / SVC-08 compliant).
 * Strictly uses @rakko/design-system CSS tokens and @rakko/ui-host-sdk HostShellBridge.
 */
export function SessionWorkbench(props: SessionWorkbenchProps) {
  const {
    bridge,
    connected,
    activeSession,
    defaultWorkingDir = '',
    defaultSourceKind = 'local_dir',
    defaultDriver = 'local_worktree',
    activeProjectName,
    activeProjectId = null,
    availableProjects = [],
    onSelectProject,
    onOpenNewProject,
    gitInspection = null,
    gitInspectLoading = false,
    gitFetching = false,
    onFetchGitRemote,
    worktreePolicyState = {
      globalDefault: 'on_demand',
      projectOverride: null,
      effectivePolicy: 'on_demand',
      defaultBaseRef: null,
    },
    selectedBaseRef = '',
    onSelectBaseRef,
    onChangeWorktreePolicy,
    onDraftWorkingDirChange,
    worktreeBranch,
    newProjectMode = false,
    newProjectName = '',
    onNewProjectNameChange,
    newProjectDeployment = 'local',
    onNewProjectDeploymentChange,
    onCancelNewProjectMode,
    onPickWorkingDir,
    mentionWorkflows = [],
    mentionTeammates = [],
    mentionWikiPages = [],
    onReadWikiExcerpt,
    availableHarnesses,
    modelGroups,
    modelCatalog = [],
    recentSessions = [],
    installedApps = [],
    budgetSummary,
    events,
    streamingText,
    streamingThinking = '',
    lastStreamKind = 'idle',
    activeTools = [],
    isStreaming,
    pendingApprovals,
    pendingQuestions = [],
    sessionStats,
    workLedger = null,
    queuedTurns = [],
    checkpoints = [],
    pendingExternalAttachments = [],
    onConsumeExternalAttachments,
    onSendPrompt,
    onEnqueueTurn,
    onUpdateQueuedTurn,
    onCancelQueuedTurn,
    onPromoteQueuedTurnToSteer,
    onRewindToCheckpoint,
    onUpdateSession,
    onCompactSession,
    onSteerTurn,
    onInterruptTurn,
    onSwitchHarness,
    onResolveApproval,
    onAnswerQuestion,
    onSearchFiles,
    onReadFileExcerpt,
    onOpenHostedApp,
    onOpenModelSettings,
    onSelectSessionRef,
    onNewTask,
    onOnboardingAction,
    externalDraftRequest,
    orcaMode,
  } = props;

  const [draft, setDraft] = useState('');
  useEffect(() => {
    if (externalDraftRequest?.text) {
      setDraft(externalDraftRequest.text);
    }
  }, [externalDraftRequest?.nonce, externalDraftRequest?.text]);
  const [harness, setHarness] = useState<RuntimeKind>(activeSession?.harness ?? 'pi');
  const [modelGroup, setModelGroup] = useState<string>(activeSession?.modelGroup ?? 'standard');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(activeSession?.reasoningEffort ?? 'high');
  const [workingDir, setWorkingDir] = useState<string>(activeSession?.workingDir ?? defaultWorkingDir);
  const [draftWorktreePolicyOverride, setDraftWorktreePolicyOverride] = useState<WorktreeCreationPolicy | null>(null);
  const draftWorktreePolicy: WorktreeCreationPolicy = draftWorktreePolicyOverride ?? worktreePolicyState.globalDefault;
  useEffect(() => {
    if (!newProjectMode) setDraftWorktreePolicyOverride(null);
  }, [newProjectMode]);
  const [workspaceDriver, setWorkspaceDriver] = useState<WorkspaceDriverKind>(
    activeSession?.workspaceDriver ?? defaultDriver,
  );
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    activeSession?.permissionMode ?? 'workspace-write',
  );
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [denyReasons, setDenyReasons] = useState<Record<string, string>>({});
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [atSuggestions, setAtSuggestions] = useState<string[]>([]);
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);

  // Cindy Composer Popovers & Search State
  const [openPop, setOpenPop] = useState<OpenPopover>(null);
  const [popPos, setPopPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  const popAnchorRef = useRef<HTMLElement | null>(null);
  const activePopRef = useRef<HTMLDivElement | null>(null);
  const [plusQuery, setPlusQuery] = useState('');
  const [plusFileHits, setPlusFileHits] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState('');
  const [modelRailFilter, setModelRailFilter] = useState<'all' | RuntimeKind>('pi');
  const [micActive, setMicActive] = useState(false);
  const [micNotice, setMicNotice] = useState('');
  const [activeScrubberIdx, setActiveScrubberIdx] = useState(0);
  const [flashedTurnId, setFlashedTurnId] = useState<string | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [rewindTargetId, setRewindTargetId] = useState<string | null>(null);
  const [rewindPromptDraft, setRewindPromptDraft] = useState('');
  const [rewindRestoreFiles, setRewindRestoreFiles] = useState(true);
  const [rewindBusy, setRewindBusy] = useState(false);

  // Cindy Live Working Trace + Telemetry Card + New-Task Mode State
  const [traceCollapsed, setTraceCollapsed] = useState(false);
  const [expandedThinkingIds, setExpandedThinkingIds] = useState<Record<string, boolean>>({});
  const [expandedWorkIds, setExpandedWorkIds] = useState<Record<string, boolean>>({});
  const [expandedAllTraceKeys, setExpandedAllTraceKeys] = useState<Record<string, boolean>>({});
  const [expandedStepKeys, setExpandedStepKeys] = useState<Record<string, boolean>>({});
  const [expandedUserMetaIds, setExpandedUserMetaIds] = useState<Record<string, boolean>>({});
  const [expandedTimelineIds, setExpandedTimelineIds] = useState<Record<string, boolean>>({});
  const [expandedTimelineDetailIds, setExpandedTimelineDetailIds] = useState<Record<string, boolean>>({});
  const [telemetryPinned, setTelemetryPinned] = useState(false);
  const [telemetry, setTelemetry] = useState<LiveRunTelemetry | null>(null);
  const [stepPopoverOpen, setStepPopoverOpen] = useState(false);
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  const [unreadScrollCount, setUnreadScrollCount] = useState(0);
  const prevTurnCountRef = useRef(0);
  const streamMetricsRef = useRef<{
    startedAtMs: number;
    lastSampleMs: number;
    lastCharCount: number;
    baseOutputTokens: number;
    peakTps: number;
    samples: number[];
  }>({
    startedAtMs: 0,
    lastSampleMs: 0,
    lastCharCount: 0,
    baseOutputTokens: 0,
    peakTps: 0,
    samples: [],
  });
  const streamTextLenRef = useRef(0);
  streamTextLenRef.current = streamingText.length + streamingThinking.length;
  const sessionOutputTokRef = useRef(0);
  sessionOutputTokRef.current = sessionStats?.outputTokens ?? 0;

  // Reset telemetry when switching sessions
  useEffect(() => {
    setTelemetry(null);
    setTelemetryPinned(false);
    setTraceCollapsed(false);
    setExpandedWorkIds({});
    setExpandedAllTraceKeys({});
    setExpandedStepKeys({});
    setExpandedUserMetaIds({});
    setExpandedTimelineIds({});
    setExpandedTimelineDetailIds({});
    setStepPopoverOpen(false);
    setIsAwayFromBottom(false);
    setUnreadScrollCount(0);
    stickToBottomRef.current = true;
  }, [activeSession?.id]);

  // Live elapsed timer & rolling tok/s telemetry while streaming (never resets mid-turn on stats refresh)
  useEffect(() => {
    if (!isStreaming) {
      if (streamMetricsRef.current.startedAtMs > 0) {
        const now = Date.now();
        const elapsedSec = Math.max(1, Math.round((now - streamMetricsRef.current.startedAtMs) / 1000));
        const estTok = Math.max(
          Math.round(streamTextLenRef.current / 3.2),
          Math.max(0, sessionOutputTokRef.current - streamMetricsRef.current.baseOutputTokens),
        );
        const avg = Math.round((estTok / elapsedSec) * 10) / 10;
        const peak = Math.max(streamMetricsRef.current.peakTps, avg);
        const totalTok = Math.max(sessionOutputTokRef.current, streamMetricsRef.current.baseOutputTokens + estTok);
        setTelemetry((prev) => ({
          startedAtMs: streamMetricsRef.current.startedAtMs,
          elapsedSec,
          currentTps: avg,
          lastTps: prev?.currentTps ?? avg,
          avgTps: avg,
          peakTps: peak,
          outputTokens: totalTok,
          samples: streamMetricsRef.current.samples.length >= 2 ? [...streamMetricsRef.current.samples] : [avg, avg],
        }));
        streamMetricsRef.current.startedAtMs = 0;
      }
      return;
    }

    const now = Date.now();
    streamMetricsRef.current = {
      startedAtMs: now,
      lastSampleMs: now,
      lastCharCount: 0,
      baseOutputTokens: sessionOutputTokRef.current,
      peakTps: 0,
      samples: [],
    };
    setTraceCollapsed(false);
    setTelemetry({
      startedAtMs: now,
      elapsedSec: 0,
      currentTps: 0,
      lastTps: 0,
      avgTps: 0,
      peakTps: 0,
      outputTokens: sessionOutputTokRef.current,
      samples: [0, 0],
    });

    const timer = setInterval(() => {
      const m = streamMetricsRef.current;
      if (!m.startedAtMs) return;
      const tickNow = Date.now();
      const elapsedFloat = Math.max(0.3, (tickNow - m.startedAtMs) / 1000);
      const dtSec = Math.max(0.25, (tickNow - m.lastSampleMs) / 1000);
      const totalChars = streamTextLenRef.current;
      const deltaChars = Math.max(0, totalChars - m.lastCharCount);
      const instTps = deltaChars > 0 ? Math.round((deltaChars / 3.2 / dtSec) * 10) / 10 : 0;
      const elapsedSec = Math.max(1, Math.floor((tickNow - m.startedAtMs) / 1000));
      const turnTok = totalChars > 0 ? Math.max(1, Math.round(totalChars / 3.2)) : 0;
      const avgTps = turnTok > 0 ? Math.round((turnTok / elapsedFloat) * 10) / 10 : 0;
      const liveTps = instTps > 0 ? instTps : avgTps;
      const peakTps = Math.max(m.peakTps, liveTps, avgTps);
      const nextSamples = [...m.samples, liveTps].slice(-14);
      m.lastSampleMs = tickNow;
      m.lastCharCount = totalChars;
      m.peakTps = peakTps;
      m.samples = nextSamples;
      setTelemetry({
        startedAtMs: m.startedAtMs,
        elapsedSec,
        currentTps: liveTps,
        lastTps: liveTps,
        avgTps,
        peakTps,
        outputTokens: m.baseOutputTokens + turnTok,
        samples: nextSamples,
      });
    }, 800);
    return () => clearInterval(timer);
  }, [isStreaming]);

  // React immediately as first streaming tokens arrive so tok/s never lags at 0.0
  useEffect(() => {
    if (!isStreaming) return;
    const m = streamMetricsRef.current;
    if (!m.startedAtMs) return;
    const totalChars = streamingText.length + streamingThinking.length;
    if (totalChars <= 0) return;
    const now = Date.now();
    const elapsedFloat = Math.max(0.25, (now - m.startedAtMs) / 1000);
    const turnTok = Math.max(1, Math.round(totalChars / 3.2));
    const avgTps = Math.round((turnTok / elapsedFloat) * 10) / 10;
    const peakTps = Math.max(m.peakTps, avgTps);
    m.peakTps = peakTps;
    setTelemetry((prev) => ({
      startedAtMs: m.startedAtMs,
      elapsedSec: Math.max(prev?.elapsedSec ?? 0, Math.floor((now - m.startedAtMs) / 1000)),
      currentTps: prev && prev.currentTps > 0 ? prev.currentTps : avgTps,
      lastTps: prev && prev.lastTps > 0 ? prev.lastTps : avgTps,
      avgTps,
      peakTps,
      outputTokens: m.baseOutputTokens + turnTok,
      samples: prev && prev.samples.length >= 2 ? prev.samples : [0, avgTps],
    }));
  }, [isStreaming, streamingText.length, streamingThinking.length]);

  const canvasRef = useRef<HTMLElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const speechRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    if (!activeSession) {
      setWorkingDir(defaultWorkingDir);
      setWorkspaceDriver(defaultDriver);
    }
  }, [defaultWorkingDir, defaultDriver, activeSession]);

  useEffect(() => {
    if (pendingExternalAttachments.length > 0) {
      setAttachments((prev) => [...prev, ...pendingExternalAttachments]);
      onConsumeExternalAttachments?.();
    }
  }, [pendingExternalAttachments, onConsumeExternalAttachments]);

  // Close popovers on outside click or Escape
  useEffect(() => {
    const onDocClick = (e: globalThis.MouseEvent) => {
      if (composerWrapRef.current && !composerWrapRef.current.contains(e.target as Node)) {
        setOpenPop(null);
        setStepPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenPop(null);
        setStepPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const getAnchoredPopConfig = (kind: 'plus' | 'perm' | 'collab' | 'model' | 'effort') => {
    const estSize: Record<'plus' | 'perm' | 'collab' | 'model' | 'effort', { width: number; height: number; align: 'left' | 'right' }> = {
      plus: { width: 344, height: 340, align: 'left' },
      perm: { width: 268, height: 170, align: 'left' },
      collab: { width: 288, height: 220, align: 'left' },
      model: { width: 416, height: 410, align: 'right' },
      effort: { width: 292, height: 145, align: 'right' },
    };
    return {
      ...estSize[kind],
      preferSide: (activeSession ? 'above' : 'below') as 'above' | 'below',
    };
  };

  const toggleAnchoredPop = (kind: 'plus' | 'perm' | 'collab' | 'model' | 'effort', anchorEl: HTMLElement) => {
    if (openPop === kind) {
      setOpenPop(null);
      setPopPos(null);
      popAnchorRef.current = null;
      return;
    }
    popAnchorRef.current = anchorEl;
    const cfg = getAnchoredPopConfig(kind);
    const r = anchorEl.getBoundingClientRect();
    const pos = computeAnchoredPopoverPos(
      { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      { width: cfg.width, height: cfg.height },
      { width: window.innerWidth, height: window.innerHeight },
      { align: cfg.align, preferSide: cfg.preferSide },
    );
    setPopPos({ left: pos.left, top: pos.top, maxHeight: pos.maxHeight });
    setOpenPop(kind);
  };

  // Re-measure anchored composer popover after DOM layout & on window resize so it never clips or drifts
  useLayoutEffect(() => {
    if (openPop !== 'plus' && openPop !== 'perm' && openPop !== 'collab' && openPop !== 'model' && openPop !== 'effort') {
      return;
    }
    const recompute = () => {
      const anchor = popAnchorRef.current;
      const pop = activePopRef.current;
      if (!anchor || !pop) return;
      const cfg = getAnchoredPopConfig(openPop);
      const ar = anchor.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      const targetH = openPop === 'model' ? Math.max(cfg.height, pr.height) : pr.height || cfg.height;
      const targetW = pr.width || cfg.width;
      const next = computeAnchoredPopoverPos(
        { left: ar.left, right: ar.right, top: ar.top, bottom: ar.bottom },
        { width: targetW, height: targetH },
        { width: window.innerWidth, height: window.innerHeight },
        { align: cfg.align, preferSide: cfg.preferSide },
      );
      setPopPos((prev) =>
        prev && prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight
          ? prev
          : { left: next.left, top: next.top, maxHeight: next.maxHeight },
      );
    };
    recompute();
    window.addEventListener('resize', recompute);
    return () => window.removeEventListener('resize', recompute);
  }, [openPop, activeSession?.id, plusQuery, modelSearch]);

  const effectiveHarness = activeSession?.harness ?? harness;
  const effectiveModelGroup = activeSession?.modelGroup ?? modelGroup;
  const effectiveEffort = activeSession?.reasoningEffort ?? reasoningEffort;
  const effectivePermission = activeSession?.permissionMode ?? permissionMode;
  const effectiveWorkingDir = activeSession?.workingDir ?? workingDir;

  const harnessOptions: HarnessOption[] =
    availableHarnesses.length > 0
      ? availableHarnesses
      : [
          { kind: 'pi', installed: true, source: 'managed' },
          { kind: 'opencode', installed: false, source: 'unavailable' },
          { kind: 'claude-code', installed: false, source: 'unavailable' },
          { kind: 'codex', installed: false, source: 'unavailable' },
          { kind: 'acp', installed: false, source: 'unavailable' },
        ];
  const activeHarnessMeta = harnessOptions.find((h) => h.kind === effectiveHarness);
  const groupOptions = modelGroups.length > 0 ? modelGroups : ['fast', 'standard', 'expert', 'vision-cua'];

  const turns = useMemo(() => groupEventsIntoTurns(events), [events]);
  const checkpointsByTurnId = useMemo(() => {
    const map = new Map<string, SessionCheckpointRecord>();
    for (const cp of checkpoints) {
      map.set(cp.turnId, cp);
    }
    return map;
  }, [checkpoints]);
  const scrubberItems = useMemo(
    () => buildScrubberItems(turns, `${HARNESS_DISPLAY[effectiveHarness]?.name ?? effectiveHarness} · 本机`),
    [turns, effectiveHarness],
  );

  const lastUserPrompt = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]?.kind === 'user' && turns[i]!.text.trim()) return turns[i]!.text;
    }
    return '';
  }, [turns]);

  // Live workspace file lookup when typing inside "+" menu search box
  useEffect(() => {
    if (openPop !== 'plus' || !plusQuery.trim() || !onSearchFiles || !connected) {
      setPlusFileHits([]);
      return;
    }
    let cancelled = false;
    void onSearchFiles(effectiveWorkingDir || '.', plusQuery.trim())
      .then((files) => {
        if (!cancelled) setPlusFileHits(files.slice(0, 6));
      })
      .catch(() => {
        if (!cancelled) setPlusFileHits([]);
      });
    return () => {
      cancelled = true;
    };
  }, [openPop, plusQuery, onSearchFiles, connected, effectiveWorkingDir]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      if (scrubberItems.length > 0) setActiveScrubberIdx(scrubberItems.length - 1);
      prevTurnCountRef.current = turns.length;
      return;
    }
    const deltaTurns = Math.max(0, turns.length - prevTurnCountRef.current);
    prevTurnCountRef.current = turns.length;
    if (deltaTurns > 0) {
      setUnreadScrollCount((prev) => prev + deltaTurns);
    } else if (isStreaming && (streamingText.length > 0 || activeTools.length > 0)) {
      setUnreadScrollCount((prev) => (prev === 0 ? 1 : prev));
    }
  }, [turns.length, streamingText, streamingThinking, activeTools.length, isStreaming, scrubberItems.length]);

  const scrollToBottomSmooth = () => {
    const el = canvasRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setIsAwayFromBottom(false);
    setUnreadScrollCount(0);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const handleCanvasScroll = () => {
    const el = canvasRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    stickToBottomRef.current = atBottom;
    setIsAwayFromBottom(!atBottom);
    if (atBottom) setUnreadScrollCount(0);

    if (scrubberItems.length > 0) {
      const rect = el.getBoundingClientRect();
      const focusY = rect.top + rect.height * 0.35;
      let best = 0;
      let bestDist = Infinity;
      scrubberItems.forEach((item, idx) => {
        const node = el.querySelector<HTMLElement>(`[data-turn-anchor="${item.id}"]`);
        if (!node) return;
        const d = Math.abs(node.getBoundingClientRect().top - focusY);
        if (d < bestDist) {
          bestDist = d;
          best = idx;
        }
      });
      setActiveScrubberIdx(best);
    }
  };

  const handleJumpToTurn = (turnId: string, idx: number) => {
    const el = canvasRef.current;
    if (!el) return;
    const node = el.querySelector<HTMLElement>(`[data-turn-anchor="${turnId}"]`);
    if (node) {
      stickToBottomRef.current = false;
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveScrubberIdx(idx);
      setFlashedTurnId(turnId);
      setTimeout(() => setFlashedTurnId((cur) => (cur === turnId ? null : cur)), 1100);
    }
  };

  const handleDraftChange = (val: string) => {
    setDraft(val);
    const m = val.match(/(?:^|\s)@([^\s@]{0,64})$/);
    if (m) {
      const q = m[1] ?? '';
      setAtQuery(q);
      if (q.length >= 1 && onSearchFiles && connected) {
        void onSearchFiles(effectiveWorkingDir || '.', q).then(setAtSuggestions).catch(() => setAtSuggestions([]));
      } else {
        setAtSuggestions([]);
      }
    } else {
      if (atQuery !== null) setAtQuery(null);
      if (atSuggestions.length > 0) setAtSuggestions([]);
    }
  };

  const insertAtMentionToken = (token: string) => {
    setDraft((prev) => prev.replace(/@[^\s@]{0,64}$/, `@${token} `));
    setAtQuery(null);
    setAtSuggestions([]);
  };

  const attachWikiMention = async (wikiPath: string) => {
    insertAtMentionToken(`wiki:${wikiPath}`);
    if (onReadWikiExcerpt) {
      const excerpt = await onReadWikiExcerpt(wikiPath).catch(() => null);
      if (excerpt) {
        setAttachments((prev) =>
          prev.some((a) => a.name === wikiPath)
            ? prev
            : [...prev, { name: wikiPath, mimeType: 'text/markdown', textExcerpt: excerpt.slice(0, 8000) }],
        );
      }
    }
  };

  const attachWorkspaceFile = async (relPath: string, insertMention = false) => {
    if (insertMention) {
      setDraft((prev) => prev.replace(/@[^\s@]{0,64}$/, `@${relPath} `));
      setAtQuery(null);
      setAtSuggestions([]);
    }
    if (onReadFileExcerpt) {
      const excerpt = await onReadFileExcerpt(effectiveWorkingDir || '.', relPath);
      if (excerpt !== null) {
        setAttachments((prev) =>
          prev.some((a) => a.name === relPath)
            ? prev
            : [...prev, { name: relPath, mimeType: 'text/plain', textExcerpt: excerpt.slice(0, 8000) }],
        );
      }
    }
  };

  const readFileAsAttachment = (file: File) => {
    const reader = new FileReader();
    if (file.type.startsWith('image/')) {
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          { name: file.name || 'pasted-image.png', mimeType: file.type, dataUrl: String(reader.result ?? '') },
        ]);
      };
      reader.readAsDataURL(file);
    } else {
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          {
            name: file.name,
            mimeType: file.type || 'text/plain',
            textExcerpt: String(reader.result ?? '').slice(0, 12_000),
          },
        ]);
      };
      reader.readAsText(file);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          readFileAsAttachment(file);
        }
      }
    }
  };

  const handleFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    for (const f of files) readFileAsAttachment(f);
    e.target.value = '';
  };

  const handleScreenCapture = async () => {
    setOpenPop(null);
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setMicNotice('当前浏览器不支持直接截屏，可使用 Ctrl+V 粘贴截图');
      setTimeout(() => setMicNotice(''), 3000);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const video = document.createElement('video');
      video.srcObject = stream;
      await video.play();
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(video.videoWidth || 1280, 1600);
      canvas.height = Math.round((canvas.width / (video.videoWidth || 1280)) * (video.videoHeight || 720));
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(video, 0, 0, canvas.width, canvas.height);
      stream.getTracks().forEach((t) => t.stop());
      const dataUrl = canvas.toDataURL('image/png');
      setAttachments((prev) => [...prev, { name: `screenshot-${Date.now()}.png`, mimeType: 'image/png', dataUrl }]);
    } catch {
      // User cancelled capture dialog
    }
  };

  const toggleVoiceInput = () => {
    if (micActive && speechRef.current) {
      speechRef.current.stop();
      speechRef.current = null;
      setMicActive(false);
      return;
    }
    const win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    const SpeechCtor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!SpeechCtor) {
      setMicNotice('当前浏览器未提供 Web Speech 语音识别接口');
      setTimeout(() => setMicNotice(''), 2800);
      return;
    }
    const rec = new SpeechCtor();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const last = ev.results[ev.results.length - 1]?.[0]?.transcript ?? '';
      if (last) setDraft((prev) => (prev ? `${prev} ${last}` : last));
    };
    rec.onerror = () => {
      setMicActive(false);
      speechRef.current = null;
    };
    rec.onend = () => {
      setMicActive(false);
      speechRef.current = null;
    };
    speechRef.current = rec;
    setMicActive(true);
    rec.start();
  };

  const handleSubmit = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? draft).trim();
    if (!text) return;

    if (!overridePrompt && text.startsWith('/')) {
      const cmd = text.toLowerCase();
      setDraft('');
      setAtSuggestions([]);
      if (cmd === '/compact' && onCompactSession) {
        await onCompactSession();
        return;
      }
      if (cmd === '/clear' && onNewTask) {
        onNewTask();
        return;
      }
      if (cmd === '/diff') {
        bridge.openRightSidebar('diff');
        return;
      }
      if (cmd === '/terminal') {
        bridge.openRightSidebar('terminal');
        return;
      }
      if (cmd === '/files') {
        bridge.openRightSidebar('files');
        return;
      }
    }

    if (!overridePrompt) setDraft('');
    setAtSuggestions([]);
    setOpenPop(null);
    stickToBottomRef.current = true;

    if (isStreaming) {
      const toSend = [...attachments];
      setAttachments([]);
      if (onEnqueueTurn) {
        await onEnqueueTurn(text, toSend);
        return;
      }
      if (onSteerTurn) {
        await onSteerTurn(text);
        return;
      }
      return;
    }
    const toSend = [...attachments];
    setAttachments([]);
    const resolvedPolicy: WorktreeCreationPolicy = activeProjectId
      ? worktreePolicyState.effectivePolicy
      : newProjectMode
        ? draftWorktreePolicy
        : defaultSourceKind === 'git_repo'
          ? 'eager'
          : 'direct';
    const resolvedBaseRef =
      selectedBaseRef || gitInspection?.defaultRemoteRef || gitInspection?.currentBranch || undefined;
    await onSendPrompt({
      prompt: text,
      harness: effectiveHarness,
      modelGroup: effectiveModelGroup,
      reasoningEffort: effectiveEffort,
      workingDir: effectiveWorkingDir.trim(),
      useWorktree: !activeSession && resolvedPolicy !== 'direct',
      worktreePolicy: resolvedPolicy,
      ...(resolvedBaseRef ? { baseRef: resolvedBaseRef } : {}),
      workspaceDriver: activeSession?.workspaceDriver ?? workspaceDriver,
      permissionMode: effectivePermission,
      attachments: toSend,
    });
  };

  const handleSelectHarnessModel = async (nextHarness: RuntimeKind, nextGroup: string) => {
    setHarness(nextHarness);
    setModelGroup(nextGroup);
    setOpenPop(null);
    if (activeSession && connected) {
      if (nextHarness !== activeSession.harness) {
        await onSwitchHarness(nextHarness, nextGroup !== activeSession.modelGroup ? nextGroup : undefined);
      } else if (onUpdateSession && nextGroup !== activeSession.modelGroup) {
        await onUpdateSession({ modelGroup: nextGroup });
      }
    }
  };

  const handlePermissionChange = async (nextPerm: PermissionMode) => {
    setPermissionMode(nextPerm);
    setOpenPop(null);
    if (activeSession && connected && onUpdateSession && nextPerm !== activeSession.permissionMode) {
      await onUpdateSession({ permissionMode: nextPerm });
    }
  };

  const handleEffortChange = async (nextEffort: ReasoningEffort) => {
    setReasoningEffort(nextEffort);
    if (activeSession && connected && onUpdateSession && nextEffort !== activeSession.reasoningEffort) {
      await onUpdateSession({ reasoningEffort: nextEffort });
    }
  };

  const handleEffortSliderClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (EFFORT_STEPS.length - 1));
    const chosen = EFFORT_STEPS[idx];
    if (chosen) void handleEffortChange(chosen.key);
  };

  const contextPct =
    sessionStats && sessionStats.contextWindow > 0
      ? Math.min(100, Math.round((sessionStats.contextTokens / sessionStats.contextWindow) * 100))
      : 0;
  const ringCircumference = 44;
  const ringOffset = ringCircumference * (1 - contextPct / 100);

  const activeEffortMeta = EFFORT_STEPS.find((s) => s.key === effectiveEffort) ?? EFFORT_STEPS[2]!;
  const matchedCatalogModel = modelCatalog.find((m) => m.modelGroup === effectiveModelGroup);
  const compactModelLabel = `${HARNESS_DISPLAY[effectiveHarness]?.name ?? effectiveHarness} · ${
    matchedCatalogModel ? matchedCatalogModel.modelId.split('/').pop() : effectiveModelGroup
  }`;

  const workspaceShortName = (() => {
    const cleaned = (effectiveWorkingDir || '').replace(/[\\/]+$/, '');
    const dirLabel =
      !cleaned || cleaned === '.'
        ? activeProjectName || '自动隔离目录'
        : cleaned.split(/[\\/]/).pop() || cleaned;
    if (worktreeBranch) return `${dirLabel} (${worktreeBranch})`;
    return dirLabel;
  })();

  const budgetRemainingPct =
    budgetSummary?.dailyLimitMicros && budgetSummary.dailyLimitMicros > 0
      ? Math.max(0, Math.min(100, ((budgetSummary.dailyLimitMicros - budgetSummary.spentMicros) / budgetSummary.dailyLimitMicros) * 100))
      : null;

  const isLockedPerm = effectivePermission !== 'full-access';

  const filteredSessionsForPlus = useMemo(() => {
    const q = plusQuery.trim().toLowerCase();
    if (!q) return [];
    return recentSessions.filter((s) => s.title.toLowerCase().includes(q)).slice(0, 4);
  }, [plusQuery, recentSessions]);

  const filteredAppsForPlus = useMemo(() => {
    const q = plusQuery.trim().toLowerCase();
    return installedApps.filter(
      (a) => !q || a.name.toLowerCase().includes(q) || a.slug.toLowerCase().includes(q),
    );
  }, [plusQuery, installedApps]);

  // Build two-pane model list filtered by left rail harness + search box
  const visibleHarnessGroups = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const targets = modelRailFilter === 'all' ? harnessOptions : harnessOptions.filter((h) => h.kind === modelRailFilter);
    return targets
      .map((h) => {
        const rows = groupOptions
          .map((g) => {
            const cat = modelCatalog.find((c) => c.modelGroup === g);
            const meta = GROUP_DESCRIPTIONS[g] ?? { label: g, hint: '', effort: '高' };
            const title = cat ? `${cat.modelId.split('/').pop()} (${g})` : meta.label;
            const sub = cat ? `${cat.providerId} · ${cat.protocol}` : meta.hint;
            return { group: g, title, sub, effort: meta.effort };
          })
          .filter(
            (r) =>
              !q ||
              r.title.toLowerCase().includes(q) ||
              r.sub.toLowerCase().includes(q) ||
              h.kind.toLowerCase().includes(q),
          );
        return { harness: h, rows };
      })
      .filter((entry) => entry.rows.length > 0);
  }, [harnessOptions, modelRailFilter, groupOptions, modelCatalog, modelSearch]);

  // Derive live trace steps (from pending_tools turn + activeTools)
  const pendingToolsTurn = turns.length > 0 && turns[turns.length - 1]?.id === 'pending_tools' ? turns[turns.length - 1] : null;
  const visibleTurns = isStreaming && pendingToolsTurn ? turns.slice(0, -1) : turns;
  const liveTraceTools: ToolStepItem[] = useMemo(() => {
    const merged: ToolStepItem[] = pendingToolsTurn ? [...pendingToolsTurn.tools] : [];
    for (const at of activeTools) {
      if (!merged.some((t) => t.toolCallId === at.toolCallId)) {
        merged.push({ toolCallId: at.toolCallId, toolName: at.toolName, status: 'running' });
      }
    }
    return merged;
  }, [pendingToolsTurn, activeTools]);

  const liveThoughtLine = useMemo(() => {
    const lines = streamingThinking
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines[lines.length - 1] ?? '';
  }, [streamingThinking]);

  const sparklinePaths = useMemo(
    () => buildSparklineSvgPaths(telemetry?.samples ?? [0, 0]),
    [telemetry?.samples],
  );

  // Cindy composer-top active step checklist + fine-grained live activity phase
  const composerActiveSteps = useMemo(() => {
    if (isStreaming) {
      const liveSteps = extractChecklistSteps(liveTraceTools);
      if (liveSteps.length > 0) return liveSteps;
    }
    for (let i = visibleTurns.length - 1; i >= 0; i -= 1) {
      const t = visibleTurns[i]!;
      if (t.kind === 'user') break;
      if (t.kind === 'assistant' && t.tools.length > 0) {
        const steps = extractChecklistSteps(t.tools);
        if (steps.length > 0) return steps;
      }
    }
    return [];
  }, [isStreaming, liveTraceTools, visibleTurns]);

  const stepSummary = useMemo(
    () => computeActiveStepSummary(composerActiveSteps, isStreaming),
    [composerActiveSteps, isStreaming],
  );

  useEffect(() => {
    if (!stepSummary.shouldShowPill && stepPopoverOpen) {
      setStepPopoverOpen(false);
    }
  }, [stepSummary.shouldShowPill, stepPopoverOpen]);

  const runningToolWithInputs = useMemo(() => {
    const runningFromTrace = liveTraceTools.filter((t) => t.status === 'running');
    if (runningFromTrace.length > 0) return runningFromTrace;
    return activeTools;
  }, [liveTraceTools, activeTools]);

  const livePhase = useMemo(
    () =>
      deriveLiveActivityPhase({
        isStreaming,
        pendingApprovalCount: pendingApprovals.length,
        pendingQuestionCount: pendingQuestions.length,
        activeTools: runningToolWithInputs,
        lastStreamKind,
        hasThinking: streamingThinking.length > 0,
        hasText: streamingText.length > 0,
      }),
    [
      isStreaming,
      pendingApprovals.length,
      pendingQuestions.length,
      runningToolWithInputs,
      lastStreamKind,
      streamingThinking.length,
      streamingText.length,
    ],
  );

  const atQueryLower = (atQuery ?? '').toLowerCase();
  const filteredAtWorkflows =
    atQuery !== null
      ? mentionWorkflows
          .filter(
            (w) =>
              !atQueryLower ||
              w.slug.toLowerCase().includes(atQueryLower) ||
              w.name.toLowerCase().includes(atQueryLower),
          )
          .slice(0, 5)
      : [];
  const filteredAtTeammates =
    atQuery !== null
      ? mentionTeammates
          .filter(
            (t) =>
              !atQueryLower ||
              t.slug.toLowerCase().includes(atQueryLower) ||
              t.displayName.toLowerCase().includes(atQueryLower),
          )
          .slice(0, 5)
      : [];
  const filteredAtWiki =
    atQuery !== null
      ? mentionWikiPages
          .filter(
            (p) =>
              !atQueryLower ||
              p.path.toLowerCase().includes(atQueryLower) ||
              p.title.toLowerCase().includes(atQueryLower),
          )
          .slice(0, 5)
      : [];
  const hasAnyAtMenu =
    atQuery !== null &&
    (filteredAtWorkflows.length > 0 ||
      filteredAtTeammates.length > 0 ||
      filteredAtWiki.length > 0 ||
      atSuggestions.length > 0);

  const composerBoxNode = (
    <div className={activeSession ? 'rk-composer-box' : 'rk-new-composer-box'}>
      {hasAnyAtMenu && (
        <div className="rk-at-menu" role="listbox" aria-label="引用流程、伙伴、知识库与文件">
          {filteredAtWorkflows.length > 0 && (
            <>
              <div className="rk-pop-group-label">流程 SOP（@slug 触发执行）</div>
              {filteredAtWorkflows.map((wf) => (
                <button
                  key={`wf-${wf.id}`}
                  type="button"
                  className="rk-pop-item"
                  onClick={() => insertAtMentionToken(wf.slug)}
                >
                  <span className="font-mono">@{wf.slug}</span>
                  <span className="rk-pop-badge rk-truncate" style={{ maxWidth: 160 }}>
                    {wf.name}
                  </span>
                </button>
              ))}
            </>
          )}
          {filteredAtTeammates.length > 0 && (
            <>
              <div className="rk-pop-group-label">伙伴（@slug 唤起分析 / 协作）</div>
              {filteredAtTeammates.map((tm) => (
                <button
                  key={`tm-${tm.slug}`}
                  type="button"
                  className="rk-pop-item"
                  onClick={() => insertAtMentionToken(tm.slug)}
                >
                  <span className="font-mono">@{tm.slug}</span>
                  <span className="rk-pop-badge">
                    {tm.displayName} · {tm.kind === 'human' ? '真人' : tm.roleCategory}
                  </span>
                </button>
              ))}
            </>
          )}
          {filteredAtWiki.length > 0 && (
            <>
              <div className="rk-pop-group-label">项目 LLM Wiki（只读附入上下文）</div>
              {filteredAtWiki.map((wp) => (
                <button
                  key={`wk-${wp.path}`}
                  type="button"
                  className="rk-pop-item font-mono"
                  onClick={() => void attachWikiMention(wp.path)}
                >
                  <span className="rk-truncate">@{wp.path}</span>
                  <span className="rk-pop-badge">{wp.title}</span>
                </button>
              ))}
            </>
          )}
          {atSuggestions.length > 0 && (
            <>
              <div className="rk-pop-group-label">工作区文件</div>
              {atSuggestions.slice(0, 6).map((file) => (
                <button
                  key={file}
                  type="button"
                  className="rk-pop-item font-mono"
                  onClick={() => void attachWorkspaceFile(file, true)}
                >
                  @{file}
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="rk-composer-chips">
          {attachments.map((att, idx) =>
            att.mimeType.startsWith('image/') && att.dataUrl ? (
              <div key={`${att.name}-${idx}`} className="rk-attach-thumb" title={att.name}>
                <img src={att.dataUrl} alt={att.name} />
                <button
                  type="button"
                  className="rk-attach-thumb-x"
                  aria-label={`移除 ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== idx))}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </div>
            ) : (
              <span key={`${att.name}-${idx}`} className="rk-ctx-chip font-mono">
                <FileText size={12} strokeWidth={ICON_STROKE} />
                <span>{att.name}</span>
                <button
                  type="button"
                  aria-label={`移除 ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== idx))}
                >
                  ×
                </button>
              </span>
            ),
          )}
        </div>
      )}

      {/* POPOVER 1: "+" Universal Context / Search / Plugins Menu */}
      {openPop === 'plus' && (
        <div
          ref={activePopRef}
          className="rk-popover rk-popover-anchored rk-plus-popover"
          role="menu"
          style={popPos ? { left: `${popPos.left}px`, top: `${popPos.top}px`, maxHeight: `${popPos.maxHeight}px` } : undefined}
        >
          <div className="rk-pop-search-wrap">
            <Search size={14} strokeWidth={ICON_STROKE} />
            <input
              className="rk-pop-search-input"
              autoFocus
              placeholder="输入关键字搜索文件和任务"
              value={plusQuery}
              onChange={(e) => setPlusQuery(e.target.value)}
            />
          </div>

          {plusFileHits.length > 0 && (
            <>
              <div className="rk-pop-group-label">工作区文件</div>
              <div className="rk-plus-list">
                {plusFileHits.map((f) => (
                  <button
                    key={f}
                    type="button"
                    className="rk-plus-item font-mono"
                    onClick={() => {
                      void attachWorkspaceFile(f, false);
                      setOpenPop(null);
                      setPlusQuery('');
                    }}
                  >
                    <FileText size={13} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                    <span className="rk-truncate">{f}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {filteredSessionsForPlus.length > 0 && (
            <>
              <div className="rk-pop-group-label">匹配的历史会话</div>
              <div className="rk-plus-list">
                {filteredSessionsForPlus.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="rk-plus-item"
                    onClick={() => {
                      onSelectSessionRef?.(s.id);
                      setOpenPop(null);
                      setPlusQuery('');
                    }}
                  >
                    <span className="rk-truncate">{s.title}</span>
                    <span className="rk-plus-hint">跳转</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {!plusQuery.trim() && (
            <>
              <div className="rk-pop-group-label">添加</div>
              <div className="rk-plus-list">
                <button
                  type="button"
                  className="rk-plus-item"
                  onClick={() => {
                    setOpenPop(null);
                    fileInputRef.current?.click();
                  }}
                >
                  <Paperclip size={15} strokeWidth={ICON_STROKE} />
                  <span>添加文件、图片或文本...</span>
                </button>
                <button type="button" className="rk-plus-item" onClick={() => void handleScreenCapture()}>
                  <Scissors size={15} strokeWidth={ICON_STROKE} />
                  <span>截图...</span>
                </button>
                <button
                  type="button"
                  className="rk-plus-item"
                  onClick={() => {
                    setOpenPop(null);
                    setMicNotice('Orca 多 Agent 协同模式将在 Stage B (module/orca/main) 接入');
                    setTimeout(() => setMicNotice(''), 3000);
                  }}
                >
                  <Users size={15} strokeWidth={ICON_STROKE} />
                  <span>协同模式</span>
                  <span className="rk-plus-hint">Orca · Stage B</span>
                </button>
                <button
                  type="button"
                  className="rk-plus-item"
                  onClick={() => {
                    setOpenPop(null);
                    bridge.openRightSidebar('files');
                  }}
                >
                  <Folder size={15} strokeWidth={ICON_STROKE} />
                  <span>浏览工作区文件</span>
                  <span className="rk-plus-hint">右侧栏</span>
                </button>
              </div>
            </>
          )}

          {filteredAppsForPlus.length > 0 && (
            <>
              <div className="rk-plus-divider" />
              <div className="rk-pop-group-label">已安装的托管应用</div>
              <div className="rk-plus-list">
                {filteredAppsForPlus.map((app) => (
                  <button
                    key={app.appId}
                    type="button"
                    className="rk-plus-item"
                    onClick={() => {
                      setDraft((prev) => `${prev ? `${prev} ` : ''}$${app.slug} `);
                      onOpenHostedApp?.(app.appId);
                      setOpenPop(null);
                    }}
                  >
                    <span className="rk-plugin-sq">
                      <Blocks size={13} strokeWidth={ICON_STROKE} />
                    </span>
                    <span className="rk-truncate">{app.name}</span>
                    <span className="rk-plus-hint font-mono">v{app.version}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* POPOVER 2: Permission Lock Popover */}
      {openPop === 'perm' && (
        <div
          ref={activePopRef}
          className="rk-popover rk-popover-anchored rk-perm-popover"
          role="menu"
          style={popPos ? { left: `${popPos.left}px`, top: `${popPos.top}px`, maxHeight: `${popPos.maxHeight}px` } : undefined}
        >
          <div className="rk-pop-group-label">会话执行权限（宿主硬门禁）</div>
          {(
            [
              { mode: 'read-only', label: '只读模式', badge: '禁写', open: false },
              { mode: 'workspace-write', label: '工作区写入', badge: '推荐 · 高危审批', open: false },
              { mode: 'full-access', label: '完全访问 (Full Access)', badge: '无拦截', open: true },
            ] as const
          ).map((item) => (
            <button
              key={item.mode}
              type="button"
              className={`rk-pop-item${effectivePermission === item.mode ? ' selected' : ''}`}
              onClick={() => void handlePermissionChange(item.mode)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                {item.open ? (
                  <LockOpen size={13} strokeWidth={ICON_STROKE} />
                ) : (
                  <Lock size={13} strokeWidth={ICON_STROKE} />
                )}
                <span>{item.label}</span>
              </span>
              <span className="rk-pop-badge">{item.badge}</span>
            </button>
          ))}
        </div>
      )}

      {/* POPOVER 3: Two-Pane Harness/Provider + Model Picker */}
      {openPop === 'model' && (
        <div
          ref={activePopRef}
          className="rk-popover rk-popover-anchored rk-model-popover"
          role="dialog"
          aria-label="选择执行引擎与模型"
          style={popPos ? { left: `${popPos.left}px`, top: `${popPos.top}px`, maxHeight: `${popPos.maxHeight}px` } : undefined}
        >
          <div className="rk-mp-body">
            <div className="rk-mp-rail">
              <button
                type="button"
                className={`rk-mp-rail-btn${modelRailFilter === 'all' ? ' active' : ''}`}
                title="全部引擎与模型"
                onClick={() => setModelRailFilter('all')}
              >
                <LayoutGrid size={15} strokeWidth={ICON_STROKE} />
              </button>
              {harnessOptions.map((h) => {
                const disp = HARNESS_DISPLAY[h.kind] ?? { name: h.kind, letter: h.kind[0]?.toUpperCase() ?? 'H' };
                return (
                  <button
                    key={h.kind}
                    type="button"
                    className={`rk-mp-rail-btn${modelRailFilter === h.kind ? ' active' : ''}`}
                    title={`${disp.name} (${h.installed ? (h.source === 'managed' ? '受管' : '本机') : '未安装'})`}
                    onClick={() => setModelRailFilter(h.kind)}
                  >
                    {h.kind === 'pi' ? (
                      <Sparkles size={14} strokeWidth={ICON_STROKE} />
                    ) : (
                      <span className="rk-mp-rail-letter">{disp.letter}</span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="rk-mp-main">
              <div className="rk-pop-search-wrap" style={{ height: 34 }}>
                <Search size={14} strokeWidth={ICON_STROKE} />
                <input
                  className="rk-pop-search-input"
                  autoFocus
                  placeholder="搜索模型或引擎..."
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                />
              </div>
              <div className="rk-mp-list">
                {visibleHarnessGroups.map(({ harness: h, rows }) => (
                  <div key={h.kind}>
                    <div className="rk-mp-group-head">
                      <span>{HARNESS_DISPLAY[h.kind]?.name ?? h.kind}</span>
                      <span className="rk-mp-group-quota">
                        {h.source === 'managed' ? `受管 ${h.version ?? ''}` : h.installed ? `本机 ${h.version ?? ''}` : '未安装'}
                      </span>
                    </div>
                    {rows.map((r) => {
                      const isSelected = effectiveHarness === h.kind && effectiveModelGroup === r.group;
                      return (
                        <button
                          key={`${h.kind}-${r.group}`}
                          type="button"
                          className={`rk-mp-model-row${isSelected ? ' selected' : ''}`}
                          onClick={() => void handleSelectHarnessModel(h.kind, r.group)}
                        >
                          <div className="rk-mp-model-left">
                            <Sparkles size={12} strokeWidth={ICON_STROKE} style={{ marginTop: 3, flexShrink: 0 }} />
                            <div>
                              <div className="rk-mp-model-name">{r.title}</div>
                              {r.sub && <div className="rk-mp-model-sub">{r.sub}</div>}
                            </div>
                          </div>
                          <span className="rk-mp-model-tag">{r.effort}</span>
                        </button>
                      );
                    })}
                  </div>
                ))}
                {visibleHarnessGroups.length === 0 && <div className="rk-empty-muted">未找到匹配的模型</div>}
              </div>
            </div>
          </div>
          <div className="rk-mp-footer">
            <button
              type="button"
              className="rk-mp-config-btn"
              onClick={() => {
                setOpenPop(null);
                if (onOpenModelSettings) onOpenModelSettings();
                else bridge.openRightSidebar('gateway');
              }}
            >
              + 配置模型供应商与路由
            </button>
          </div>
        </div>
      )}

      {/* POPOVER 4B: Collaboration Mode (Single Agent vs Orca Multi-Agent Team) */}
      {openPop === 'collab' && orcaMode && (
        <div
          ref={activePopRef}
          className="rk-popover rk-popover-anchored rk-perm-popover"
          role="dialog"
          aria-label="选择协作模式"
          style={popPos ? { left: `${popPos.left}px`, top: `${popPos.top}px`, maxHeight: `${popPos.maxHeight}px` } : undefined}
        >
          <div className="rk-pop-group-label">执行协作模式</div>
          {!orcaMode.teamActive ? (
            <>
              <button
                type="button"
                className={`rk-perm-option${!orcaMode.pendingEnabled ? ' selected' : ''}`}
                onClick={() => {
                  orcaMode.onSelectPendingOrca(false, '');
                  setOpenPop(null);
                }}
              >
                <div className="rk-perm-opt-title">单 Agent 模式</div>
                <div className="rk-perm-opt-desc">当前会话由单个引擎直接执行任务</div>
              </button>
              <button
                type="button"
                className={`rk-perm-option${orcaMode.pendingEnabled && !orcaMode.selectedSavedTeamId ? ' selected' : ''}`}
                onClick={() => {
                  setOpenPop(null);
                  if (activeSession && orcaMode.onStartNow) {
                    void orcaMode.onStartNow('');
                  } else {
                    orcaMode.onSelectPendingOrca(true, '');
                  }
                }}
              >
                <div className="rk-perm-opt-title">
                  {activeSession ? '立即开启 Orca 多 Agent 协同' : 'Orca 多 Agent 协同（Pi 默认双人班底）'}
                </div>
                <div className="rk-perm-opt-desc">
                  发送后自动建 Lead + 独立 Worktree Workers 并展开主分屏
                </div>
              </button>
              {orcaMode.savedTeams.length > 0 && (
                <>
                  <div className="rk-pop-group-label" style={{ marginTop: 4 }}>
                    按已保存班底启动 Orca
                  </div>
                  {orcaMode.savedTeams.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      className={`rk-perm-option${orcaMode.pendingEnabled && orcaMode.selectedSavedTeamId === st.id ? ' selected' : ''}`}
                      onClick={() => {
                        setOpenPop(null);
                        if (activeSession && orcaMode.onStartNow) {
                          void orcaMode.onStartNow(st.id);
                        } else {
                          orcaMode.onSelectPendingOrca(true, st.id);
                        }
                      }}
                    >
                      <div className="rk-perm-opt-title">
                        {st.name} ({st.memberCount} 人)
                      </div>
                      <div className="rk-perm-opt-desc">复用团队模板拉起并行 Worker</div>
                    </button>
                  ))}
                </>
              )}
            </>
          ) : (
            <button
              type="button"
              className="rk-perm-option selected"
              onClick={() => {
                orcaMode.onToggleSplit();
                setOpenPop(null);
              }}
            >
              <div className="rk-perm-opt-title">
                {orcaMode.splitOpen ? '折叠 Orca 协同分屏' : '展开 Orca 协同分屏'}（{orcaMode.workerCount} Worker）
              </div>
              <div className="rk-perm-opt-desc">当前会话已处于 Orca Lead 协作模式</div>
            </button>
          )}
        </div>
      )}

      {/* POPOVER 4: Reasoning Effort 4-Step Slider Card */}
      {openPop === 'effort' && (
        <div
          ref={activePopRef}
          className="rk-popover rk-popover-anchored rk-effort-popover"
          role="dialog"
          aria-label="调节推理强度"
          style={popPos ? { left: `${popPos.left}px`, top: `${popPos.top}px`, maxHeight: `${popPos.maxHeight}px` } : undefined}
        >
          <div className="rk-eff-head">
            <span className="rk-eff-label">推理强度</span>
            <span className="rk-eff-value">
              <span className="rk-eff-dot" />
              <span>{activeEffortMeta.label}</span>
              {activeEffortMeta.rec && <span className="rk-eff-rec">{activeEffortMeta.rec}</span>}
            </span>
          </div>
          <div className="rk-eff-slider-wrap" onClick={handleEffortSliderClick}>
            <div className="rk-eff-track">
              <div className="rk-eff-fill" style={{ width: `${activeEffortMeta.pct}%` }} />
              <div className="rk-eff-ticks">
                {EFFORT_STEPS.map((st) => (
                  <span key={st.key} className="rk-eff-tick-dot" />
                ))}
              </div>
              <div className="rk-eff-thumb" style={{ left: `${activeEffortMeta.pct}%` }} />
            </div>
          </div>
          <div className="rk-eff-foot">
            <span>更快</span>
            <span>更智能</span>
          </div>
        </div>
      )}

      <textarea
        className={activeSession ? 'rk-composer-input' : 'rk-new-composer-input'}
        rows={activeSession ? 1 : 2}
        placeholder={
          micActive
            ? '正在聆听语音输入…（再次点击麦克风停止）'
            : !activeSession
              ? '你好，Rakko!'
              : '继续聊一聊...'
        }
        value={draft}
        onChange={(e) => handleDraftChange(e.target.value)}
        onPaste={handlePaste}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />

      <input ref={fileInputRef} type="file" multiple hidden onChange={handleFilePick} />

      <div className="rk-composer-bar">
        <div className="rk-composer-left">
          <button
            type="button"
            className={`rk-c-icon-btn${openPop === 'plus' ? ' active' : ''}`}
            title="添加文件、截图、搜索任务或引用托管应用"
            aria-label="添加上下文或插件"
            onClick={(e) => toggleAnchoredPop('plus', e.currentTarget)}
          >
            <Plus size={17} strokeWidth={ICON_STROKE} />
          </button>

          {activeSession ? (
            <button
              type="button"
              className={`rk-c-icon-btn${openPop === 'perm' ? ' active' : ''}`}
              title={`会话权限档位：${PERMISSION_LABELS[effectivePermission]}`}
              aria-label="权限档位选择"
              onClick={(e) => toggleAnchoredPop('perm', e.currentTarget)}
            >
              {isLockedPerm ? (
                <Lock size={15} strokeWidth={ICON_STROKE} />
              ) : (
                <LockOpen size={15} strokeWidth={ICON_STROKE} />
              )}
            </button>
          ) : (
            <button
              type="button"
              className={`rk-new-perm-btn${openPop === 'perm' ? ' active' : ''}`}
              title={`会话权限档位：${PERMISSION_LABELS[effectivePermission]}`}
              aria-label="权限档位选择"
              onClick={(e) => toggleAnchoredPop('perm', e.currentTarget)}
            >
              {isLockedPerm ? (
                <Lock size={14} strokeWidth={ICON_STROKE} />
              ) : (
                <LockOpen size={14} strokeWidth={ICON_STROKE} />
              )}
              <span>{PERMISSION_LABELS[effectivePermission]}</span>
              <ChevronDown size={11} strokeWidth={ICON_STROKE} />
            </button>
          )}

          {orcaMode && (
            <button
              type="button"
              className={`rk-collab-pill${orcaMode.teamActive || orcaMode.pendingEnabled ? ' active' : ''}`}
              title={
                orcaMode.teamActive
                  ? '展开/折叠 Orca 多 Agent 主舞台分屏'
                  : orcaMode.pendingEnabled
                    ? '已选择 Orca 多 Agent 协同模式，发送即自动拉起小队'
                    : '切换单 Agent / Orca 多 Agent 协同模式'
              }
              aria-label="协作模式"
              onClick={(e) => {
                if (orcaMode.teamActive) {
                  orcaMode.onToggleSplit();
                } else {
                  toggleAnchoredPop('collab', e.currentTarget);
                }
              }}
            >
              <Columns2 size={13} strokeWidth={ICON_STROKE} />
              <span>
                {orcaMode.teamActive
                  ? `Orca · ${orcaMode.workerCount}${orcaMode.runningCount > 0 ? ` (${orcaMode.runningCount}运行)` : ''}`
                  : orcaMode.pendingEnabled
                    ? 'Orca 协同'
                    : '单 Agent'}
              </span>
            </button>
          )}
        </div>

        <div className="rk-composer-right">
          <div className={`rk-me-pill${openPop === 'model' || openPop === 'effort' ? ' open' : ''}`}>
            <button
              type="button"
              className="rk-me-model-btn"
              title="切换执行引擎与模型"
              aria-label="Harness 与模型选择"
              onClick={(e) => {
                setModelRailFilter(effectiveHarness);
                toggleAnchoredPop('model', e.currentTarget);
              }}
            >
              {activeSession ? (
                <Sparkles size={13} strokeWidth={ICON_STROKE} />
              ) : (
                <span className="rk-new-model-tag-sq">M</span>
              )}
              <span className="rk-truncate" style={{ maxWidth: 180 }}>
                {compactModelLabel}
              </span>
              <ChevronDown size={12} strokeWidth={ICON_STROKE} />
            </button>
            {activeSession && <span className="rk-me-dot">·</span>}
            <button
              type="button"
              className={`rk-me-effort-btn${openPop === 'effort' ? ' active' : ''}`}
              title="调节推理强度"
              aria-label="推理强度"
              onClick={(e) => toggleAnchoredPop('effort', e.currentTarget)}
            >
              {!activeSession && <span className="rk-new-effort-pi">π</span>}
              <span>{activeEffortMeta.label}</span>
            </button>
          </div>

          {newProjectMode && onNewProjectDeploymentChange && (
            <div className="rk-capsules" style={{ gap: 2 }} role="group" aria-label="项目创建位置">
              <button
                type="button"
                className={newProjectDeployment === 'local' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
                style={{ padding: '3px 9px', fontSize: 11.5 }}
                onClick={() => onNewProjectDeploymentChange('local')}
              >
                本机
              </button>
              <button
                type="button"
                className={newProjectDeployment === 'cloud_ready' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
                style={{ padding: '3px 9px', fontSize: 11.5 }}
                title="本地先研，结构与多租户云端完全兼容，后期可一键切远端节点或绑定 GitLab"
                onClick={() => onNewProjectDeploymentChange('cloud_ready')}
              >
                远端
              </button>
            </div>
          )}

          <button
            type="button"
            className={`rk-mic-circle${micActive ? ' recording' : ''}`}
            title={micActive ? '停止语音输入' : '语音输入'}
            aria-label="语音输入"
            onClick={toggleVoiceInput}
          >
            <Mic size={15} strokeWidth={ICON_STROKE} />
          </button>

          {isStreaming &&
            draft.trim() &&
            onEnqueueTurn &&
            onSteerTurn &&
            activeHarnessMeta?.capabilities?.supportsSteer !== false && (
              <button
                type="button"
                className="rk-steer-pill"
                title="不排队，立即注入正在运行的 Agent 进行纠偏 (Steer)"
                onClick={() => {
                  const msg = draft.trim();
                  if (!msg) return;
                  setDraft('');
                  void onSteerTurn(msg);
                }}
              >
                插话
              </button>
            )}

          {isStreaming && onInterruptTurn && !draft.trim() ? (
            <button
              type="button"
              className="rk-send-circle is-running"
              title="停止当前执行"
              aria-label="停止"
              onClick={() => void onInterruptTurn()}
            >
              <span className="rk-send-inner-cap">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
                  <rect x="2" y="2" width="12" height="12" rx="2.5" />
                </svg>
              </span>
            </button>
          ) : (
            <button
              type="button"
              className={`rk-send-circle${!activeSession && !draft.trim() ? ' muted-ready' : ''}`}
              title={isStreaming ? (onEnqueueTurn ? '排入队列 (Enter)' : '插话 (Steer)') : '发送 (Enter)'}
              aria-label={isStreaming ? (onEnqueueTurn ? '排入队列' : '插话') : '发送'}
              disabled={
                isStreaming &&
                !onEnqueueTurn &&
                (!onSteerTurn || activeHarnessMeta?.capabilities?.supportsSteer === false || !draft.trim())
              }
              onClick={() => void handleSubmit()}
            >
              <span className="rk-send-inner-cap">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M3.4 20.4 21.85 12.5a.55.55 0 0 0 0-1L3.4 3.6a.55.55 0 0 0-.77.56l1.4 6.23a.55.55 0 0 0 .48.43L14.2 12l-9.69 1.18a.55.55 0 0 0-.48.43l-1.4 6.23a.55.55 0 0 0 .77.56z" />
                </svg>
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  const renderTraceTimeline = (
    scopeKey: string,
    tools: ReadonlyArray<ToolStepItem>,
    opts?: { maxVisible?: number; showThoughtLine?: boolean },
  ) => {
    const expandedAll = Boolean(expandedAllTraceKeys[scopeKey]);
    const win = buildTraceDisplayWindow(tools, {
      maxVisible: opts?.maxVisible ?? 4,
      expandedAll,
    });
    const renderKindIcon = (kind: ToolActionKind) => {
      if (kind === 'command') return <Terminal size={12} strokeWidth={ICON_STROKE} />;
      if (kind === 'search') return <Search size={12} strokeWidth={ICON_STROKE} />;
      if (kind === 'tool') return <Wrench size={12} strokeWidth={ICON_STROKE} />;
      return <FileText size={12} strokeWidth={ICON_STROKE} />;
    };

    return (
      <div className="rk-wt-steps">
        {win.hiddenCount > 0 && (
          <div className="rk-wt-step rk-wt-step-collapsed">
            <button
              type="button"
              className="rk-wt-collapsed-btn tabular-nums"
              onClick={() =>
                setExpandedAllTraceKeys((prev) => ({ ...prev, [scopeKey]: true }))
              }
            >
              <span>
                已折叠前 {win.hiddenCount} 步{win.hiddenSummary ? `（${win.hiddenSummary}）` : ''}
              </span>
              <span className="rk-wt-collapsed-link">展开全部</span>
            </button>
          </div>
        )}
        {expandedAll && tools.length > (opts?.maxVisible ?? 4) && (
          <div className="rk-wt-step rk-wt-step-collapsed">
            <button
              type="button"
              className="rk-wt-collapsed-btn tabular-nums"
              onClick={() =>
                setExpandedAllTraceKeys((prev) => ({ ...prev, [scopeKey]: false }))
              }
            >
              <span>正在显示全部 {tools.length} 步</span>
              <span className="rk-wt-collapsed-link">收起为精简视图</span>
            </button>
          </div>
        )}
        {win.visible.map((tool, ti) => {
          const desc = describeToolAction(tool.toolName, tool.input);
          const stepKey = `${scopeKey}:${tool.toolCallId}:${ti}`;
          const isDetailOpen = Boolean(expandedStepKeys[stepKey]);
          const isFileNav = desc.kind === 'file_write' || desc.kind === 'file_read';
          const isCommandStep = desc.kind === 'command';
          const rawDetailText =
            desc.detail || formatCompactJson(tool.input, 500) || tool.toolName;
          const outputText =
            tool.output !== undefined ? formatCompactJson(tool.output, 1200) : '';
          const toggleDetail = () =>
            setExpandedStepKeys((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }));
          return (
            <div key={stepKey} className={`rk-wt-step-wrap${tool.status === 'error' ? ' is-error' : ''}`}>
              <div className={`rk-wt-step${tool.status === 'running' ? ' is-running' : tool.status === 'error' ? ' is-error' : ''}`}>
                <span className="rk-wt-verb">{isCommandStep ? '运行命令' : desc.verb}</span>
                {!isCommandStep && (
                  <button
                    type="button"
                    className="rk-wt-file-chip font-mono"
                    onClick={() => {
                      if (isFileNav) {
                        bridge.openRightSidebar(desc.isFileWrite ? 'diff' : 'files');
                      } else {
                        toggleDetail();
                      }
                    }}
                    title={isFileNav ? rawDetailText : `${rawDetailText}（点击查看详情）`}
                  >
                    {renderKindIcon(desc.kind)}
                    <span className="rk-truncate" style={{ maxWidth: 260 }}>
                      {desc.target}
                    </span>
                  </button>
                )}
                {desc.addedLines !== undefined && (
                  <span className="rk-wt-diff-stat tabular-nums">
                    <span className="rk-wt-diff-add">+{desc.addedLines}</span>
                    <span className="rk-wt-diff-del">-{desc.removedLines ?? 0}</span>
                  </span>
                )}
                {tool.status === 'error' && (
                  <span className="rk-step-icon-err" title="执行失败">
                    <X size={12} strokeWidth={2} />
                  </span>
                )}
              </div>
              {isCommandStep && (
                <button
                  type="button"
                  className="rk-wt-cmd-line font-mono"
                  onClick={toggleDetail}
                  title={`${rawDetailText}（点击展开完整命令与输出）`}
                >
                  {rawDetailText.replace(/\s+/g, ' ').trim()}
                </button>
              )}
              {!isCommandStep && outputText && (
                <button
                  type="button"
                  className="rk-wt-expand-res"
                  onClick={toggleDetail}
                >
                  {isDetailOpen ? '收起结果' : '展开结果'}
                </button>
              )}
              {isDetailOpen && (
                <div className="rk-wt-step-detail">
                  {isCommandStep && (
                    <pre className="rk-wt-detail-pre font-mono">{rawDetailText}</pre>
                  )}
                  {outputText && (
                    <pre className={`rk-wt-detail-pre${isCommandStep ? ' rk-wt-detail-out' : ''} font-mono`}>
                      {outputText}
                    </pre>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {opts?.showThoughtLine && (
          <div className="rk-wt-step thinking">
            <span className="rk-wt-thought-text">
              {liveThoughtLine || 'Analyzing workspace context and reasoning through next steps...'}
            </span>
          </div>
        )}
      </div>
    );
  };

  // ================= VIEW A: CINDY-EXACT CENTERED NEW-TASK CANVAS =================
  if (!activeSession) {
    return (
      <div className="rk-session-stage">
        <div className="rk-empty-stage">
          <div ref={composerWrapRef} className="rk-new-center-col">
            {micNotice && <div className="rk-inline-toast" style={{ marginBottom: 8 }}>{micNotice}</div>}

            {newProjectMode && (
              <div className="rk-flat-card" style={{ marginBottom: 10, padding: '10px 12px', gap: 8 }}>
                <div className="rk-approval-head">
                  <div className="rk-capsules">
                    <strong style={{ fontSize: 13 }}>新建项目 · 对话式启动</strong>
                    <span className="rk-pill">自动初始化 3 层 LLM Wiki</span>
                  </div>
                  {onCancelNewProjectMode && (
                    <button type="button" className="rk-btn-ghost-sm" onClick={onCancelNewProjectMode}>
                      取消
                    </button>
                  )}
                </div>
                <div className="rk-form-row" style={{ gap: 8 }}>
                  <input
                    className="rk-field"
                    style={{ flex: 1 }}
                    placeholder="项目名称（可选，留空将根据首条需求自动命名）"
                    value={newProjectName}
                    onChange={(e) => onNewProjectNameChange?.(e.target.value)}
                  />
                  <div style={{ display: 'flex', flex: 1, gap: 6, minWidth: 0 }}>
                    <input
                      className="rk-field font-mono"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder="留空自动在默认项目根目录创建独立文件夹并初始化 Git"
                      value={workingDir === '.' ? '' : workingDir}
                      onChange={(e) => {
                        setWorkingDir(e.target.value);
                        onDraftWorkingDirChange?.(e.target.value);
                      }}
                    />
                    {onPickWorkingDir && (
                      <button
                        type="button"
                        className="rk-btn-outline"
                        onClick={() => {
                          void onPickWorkingDir(workingDir).then((picked) => {
                            if (picked) {
                              setWorkingDir(picked);
                              onDraftWorkingDirChange?.(picked);
                            }
                          });
                        }}
                      >
                        浏览…
                      </button>
                    )}
                  </div>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                  先在对话框右下角选择「本机 / 远端」，直接输入项目目标或键入 <code className="font-mono">@</code> 提及已有流程 / 伙伴即可创建并启动。
                </div>
              </div>
            )}

            <div className="rk-new-brand-row">
              <div className="rk-new-brand-mark">
                <span className="rk-new-brand-avatar" aria-hidden="true">
                  RK
                </span>
                <span className="rk-new-brand-wordmark">
                  RAKKO<span className="rk-new-brand-dot" />
                </span>
              </div>

              <NewTaskContextBar
                projects={availableProjects}
                selectedProjectId={activeProjectId}
                newProjectMode={newProjectMode}
                newProjectName={newProjectName}
                onSelectProject={(pid) => onSelectProject?.(pid)}
                onOpenNewProject={() => onOpenNewProject?.()}
                gitInspection={gitInspection}
                gitInspectLoading={gitInspectLoading}
                gitFetching={gitFetching}
                {...(onFetchGitRemote ? { onFetchGitRemote } : {})}
                worktreePolicyState={worktreePolicyState}
                selectedBaseRef={selectedBaseRef}
                onSelectBaseRef={(ref) => onSelectBaseRef?.(ref)}
                onChangeWorktreePolicy={async (patch) => {
                  await onChangeWorktreePolicy?.(patch);
                }}
                draftPolicy={draftWorktreePolicy}
                onDraftPolicyChange={setDraftWorktreePolicyOverride}
              />
            </div>

            {composerBoxNode}

            {/* 4 Minimalist Borderless Quick Prompt Suggestions (Exact Cindy New-Task Screen) */}
            <div className="rk-new-quick-list">
              <button
                type="button"
                className="rk-new-quick-row"
                onClick={() => setDraft('看看当前项目的核心源码结构，帮我梳理模块边界并检查最近改动')}
              >
                <Code2 size={15} strokeWidth={ICON_STROKE} />
                <span>看看 {activeProjectName || 'rakko-mates'} 自己的源码</span>
              </button>
              <button
                type="button"
                className="rk-new-quick-row"
                onClick={() => setDraft('帮我用 rakko_app_forge 创建一个零构建微应用草稿并完成清单自检')}
              >
                <ImageIcon size={15} strokeWidth={ICON_STROKE} />
                <span>把这批想法做成可托管的微应用</span>
              </button>
              <button
                type="button"
                className="rk-new-quick-row"
                onClick={() => setDraft('审查当前工作区的 Git Diff、运行单元测试并总结风险点')}
              >
                <Newspaper size={15} strokeWidth={ICON_STROKE} />
                <span>审查当前仓库改动并跑回归测试</span>
              </button>
              <button
                type="button"
                className="rk-new-quick-row"
                onClick={() => setDraft('找出当前仓库还没处理的待办项和潜在架构违规')}
              >
                <Puzzle size={15} strokeWidth={ICON_STROKE} />
                <span>找出当前仓库还没处理的待办与架构边界问题</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rk-session-stage">
      <div className="rk-chat-body-wrap">
        {scrubberItems.length > 0 && (
          <TurnScrubber items={scrubberItems} activeIndex={activeScrubberIdx} onJumpTo={handleJumpToTurn} />
        )}

        <section ref={canvasRef} className="rk-canvas" onScroll={handleCanvasScroll}>
          <div className="rk-canvas-inner">

            {pendingApprovals.length > 0 && (
              <div className="rk-approval-card">
                <div className="rk-approval-head">
                  <span className="rk-approval-title">
                    <Shield size={15} strokeWidth={ICON_STROKE} />
                    权限门禁确认（执行已暂停等待裁决）
                  </span>
                  <span className="rk-pill-warn tabular-nums">{pendingApprovals.length} 项待处理</span>
                </div>
                {pendingApprovals.map((apr) => (
                  <div key={apr.id} className="rk-approval-row">
                    <div className="rk-approval-meta">
                      <span className="font-mono">{apr.toolName}</span>
                      <span className="rk-pill-warn">[{apr.riskLevel}]</span>
                      <span>{apr.reason}</span>
                    </div>
                    {apr.inputJson && (
                      <code className="rk-approval-cmd font-mono">{formatCompactJson(apr.inputJson, 260)}</code>
                    )}
                    <input
                      className="rk-field"
                      placeholder="可选：填写拒绝理由或给 Agent 的替代建议..."
                      value={denyReasons[apr.id] ?? ''}
                      onChange={(e) => setDenyReasons((prev) => ({ ...prev, [apr.id]: e.target.value }))}
                    />
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-btn-solid"
                        onClick={() => void onResolveApproval(apr.id, 'approved', { scope: 'once' })}
                      >
                        允许本次
                      </button>
                      <button
                        type="button"
                        className="rk-btn-outline"
                        onClick={() => void onResolveApproval(apr.id, 'approved', { scope: 'session' })}
                      >
                        本会话允许
                      </button>
                      <button
                        type="button"
                        className="rk-btn-danger"
                        onClick={() =>
                          void onResolveApproval(apr.id, 'denied', {
                            reason: denyReasons[apr.id]?.trim() || 'Denied by user',
                          })
                        }
                      >
                        拒绝
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {pendingQuestions.length > 0 && onAnswerQuestion && (
              <div className="rk-approval-card" data-kind="question">
                <div className="rk-approval-head">
                  <strong className="rk-card-title">Agent 需要你的决策输入</strong>
                  <span className="rk-pill tabular-nums">{pendingQuestions.length} 项</span>
                </div>
                {pendingQuestions.map((q) => (
                  <div key={q.id} className="rk-approval-row">
                    <div>{q.prompt}</div>
                    {q.options.length > 0 && (
                      <div className="rk-capsules">
                        {q.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            className="rk-btn-outline"
                            onClick={() => void onAnswerQuestion(q.id, opt)}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="rk-capsules">
                      <input
                        className="rk-field"
                        placeholder="或输入自定义回复..."
                        value={questionDrafts[q.id] ?? ''}
                        onChange={(e) => setQuestionDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="rk-btn-solid"
                        onClick={() => {
                          const ans = (questionDrafts[q.id] ?? '').trim();
                          if (ans) void onAnswerQuestion(q.id, ans);
                        }}
                      >
                        回复
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="rk-thread">
              {visibleTurns.map((turn) => {
                if (turn.kind === 'user') {
                  const cp = turn.turnId ? checkpointsByTurnId.get(turn.turnId) : undefined;
                  const isRewindOpen = Boolean(cp && rewindTargetId === cp.id);
                  return (
                    <div
                      key={turn.id}
                      data-turn-anchor={turn.id}
                      className={`rk-msg-user-wrap${flashedTurnId === turn.id ? ' rk-flash-target' : ''}`}
                    >
                      <article className="rk-msg-user">
                        {(() => {
                          const atts = turn.attachments ?? [];
                          const imgAtts = atts.filter((a) => a.mimeType.startsWith('image/') && a.dataUrl);
                          const fileAtts = atts.filter((a) => !(a.mimeType.startsWith('image/') && a.dataUrl));
                          const metaOpen = Boolean(expandedUserMetaIds[turn.id]);
                          return (
                            <>
                              {fileAtts.length > 0 && (
                                <div className="rk-msg-user-meta">
                                  <button
                                    type="button"
                                    className="rk-msg-user-meta-btn"
                                    aria-expanded={metaOpen}
                                    onClick={() =>
                                      setExpandedUserMetaIds((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                                    }
                                  >
                                    <Paperclip size={12} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                                    <span className="rk-truncate">
                                      {fileAtts.map((a) => a.name).join('、')}
                                    </span>
                                    <span className="rk-msg-user-meta-tag">
                                      {fileAtts.length > 1 ? `已附加 ${fileAtts.length} 项` : '已附加'}
                                    </span>
                                    <ChevronDown
                                      size={12}
                                      strokeWidth={ICON_STROKE}
                                      style={{
                                        flexShrink: 0,
                                        transform: metaOpen ? 'rotate(180deg)' : 'none',
                                        transition: 'transform 140ms ease',
                                      }}
                                    />
                                  </button>
                                  {metaOpen && (
                                    <div className="rk-msg-user-meta-list">
                                      {fileAtts.map((a, idx) => (
                                        <span key={`${a.name}-${idx}`} className="rk-msg-user-meta-chip font-mono">
                                          <FileText size={11} strokeWidth={ICON_STROKE} />
                                          <span>{a.name}</span>
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                              {imgAtts.length > 0 && (
                                <div className="rk-msg-user-thumbs">
                                  {imgAtts.map((a, idx) => (
                                    <img
                                      key={`${a.name}-${idx}`}
                                      src={a.dataUrl}
                                      alt={a.name}
                                      title={a.name}
                                      className="rk-msg-user-thumb"
                                    />
                                  ))}
                                </div>
                              )}
                            </>
                          );
                        })()}
                        <div className="rk-msg-body">{turn.text}</div>
                      </article>
                      {!isStreaming && cp && onRewindToCheckpoint && (
                        <div className="rk-turn-rewind-bar">
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            title="回溯到此轮之前（可编辑重跑并还原工作区代码快照）"
                            onClick={() => {
                              if (isRewindOpen) {
                                setRewindTargetId(null);
                              } else {
                                setRewindTargetId(cp.id);
                                setRewindPromptDraft(turn.text);
                                setRewindRestoreFiles(Boolean(cp.gitRef));
                              }
                            }}
                          >
                            {isRewindOpen ? '收起回溯' : cp.gitRef ? '回溯 / 编辑重跑 (含快照)' : '回溯 / 编辑重跑'}
                          </button>
                        </div>
                      )}
                      {isRewindOpen && cp && onRewindToCheckpoint && (
                        <div className="rk-rewind-box">
                          <div className="rk-approval-head">
                            <strong style={{ fontSize: 12 }}>从该轮检查点回溯</strong>
                            <span className="rk-pill font-mono">seq ≤ {cp.seq}</span>
                          </div>
                          <textarea
                            className="rk-field"
                            rows={2}
                            value={rewindPromptDraft}
                            onChange={(e) => setRewindPromptDraft(e.target.value)}
                          />
                          {cp.gitRef && (
                            <label className="rk-rewind-check">
                              <input
                                type="checkbox"
                                checked={rewindRestoreFiles}
                                onChange={(e) => setRewindRestoreFiles(e.target.checked)}
                              />
                              <span>同时还原该轮前的代码文件快照 ({cp.gitRef.slice(0, 7)})</span>
                            </label>
                          )}
                          <div className="rk-capsules">
                            <button
                              type="button"
                              className="rk-btn-solid"
                              disabled={rewindBusy || !rewindPromptDraft.trim()}
                              onClick={async () => {
                                setRewindBusy(true);
                                try {
                                  const nextPrompt = rewindPromptDraft.trim();
                                  setRewindTargetId(null);
                                  await onRewindToCheckpoint(cp.id, {
                                    restoreFiles: Boolean(cp.gitRef) && rewindRestoreFiles,
                                    editedPrompt: nextPrompt,
                                  });
                                } finally {
                                  setRewindBusy(false);
                                }
                              }}
                            >
                              回溯并重发
                            </button>
                            <button
                              type="button"
                              className="rk-btn-outline"
                              disabled={rewindBusy}
                              onClick={async () => {
                                setRewindBusy(true);
                                try {
                                  setDraft(rewindPromptDraft);
                                  setRewindTargetId(null);
                                  await onRewindToCheckpoint(cp.id, {
                                    restoreFiles: Boolean(cp.gitRef) && rewindRestoreFiles,
                                  });
                                } finally {
                                  setRewindBusy(false);
                                }
                              }}
                            >
                              仅回溯并填回输入框
                            </button>
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => setRewindTargetId(null)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }

                if (turn.kind === 'system') {
                  if (turn.timeline) {
                    const tl = turn.timeline;

                    if (tl.type === 'model_switch') {
                      const fromLabel = formatModelSwitchLabel(tl.fromModelGroup, modelCatalog);
                      const toLabel = formatModelSwitchLabel(tl.toModelGroup, modelCatalog);
                      return (
                        <div key={turn.id} className="rk-timeline-block" role="status">
                          <div className="rk-timeline-divider">
                            <span className="rk-timeline-line" aria-hidden="true" />
                            <span className="rk-timeline-pill">
                              <ArrowLeftRight size={13} strokeWidth={ICON_STROKE} className="rk-timeline-pill-ic" />
                              <span>
                                {fromLabel} → {toLabel}
                              </span>
                            </span>
                            <span className="rk-timeline-line" aria-hidden="true" />
                          </div>
                        </div>
                      );
                    }

                    if (tl.type === 'handover') {
                      const isOpen = Boolean(expandedTimelineIds[turn.id]);
                      const isDetailOpen = Boolean(expandedTimelineDetailIds[turn.id]);
                      const fromName =
                        HARNESS_DISPLAY[tl.fromHarness as RuntimeKind]?.name ?? tl.fromHarness;
                      const toName =
                        HARNESS_DISPLAY[tl.toHarness as RuntimeKind]?.name ?? tl.toHarness;
                      const modelEntry = tl.modelGroup
                        ? modelCatalog.find((m) => m.modelGroup === tl.modelGroup)
                        : undefined;
                      const modelShort = modelEntry?.modelId ?? tl.modelGroup ?? '';
                      const files = tl.filesTouched.length > 0 ? tl.filesTouched : workLedger?.filesTouched ?? [];
                      const cmds = tl.commandsRun.length > 0 ? tl.commandsRun : workLedger?.commandsRun ?? [];
                      const notes = tl.conclusions.length > 0 ? tl.conclusions : workLedger?.conclusions ?? [];
                      const itemCount =
                        tl.ledgerItemCount > 0 ? tl.ledgerItemCount : files.length + cmds.length + notes.length;

                      return (
                        <div key={turn.id} className="rk-timeline-block" role="region" aria-label="引擎交接记录">
                          <div className="rk-timeline-divider">
                            <span className="rk-timeline-line" aria-hidden="true" />
                            <button
                              type="button"
                              className={`rk-timeline-pill clickable${isOpen ? ' open' : ''}`}
                              aria-expanded={isOpen}
                              onClick={() =>
                                setExpandedTimelineIds((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                              }
                            >
                              <ArrowLeftRight size={13} strokeWidth={ICON_STROKE} className="rk-timeline-pill-ic" />
                              <span>
                                已从 {fromName} 切换到 {toName}
                                {modelShort ? (
                                  <>
                                    {' '}
                                    · <span className="font-mono">{modelShort}</span>
                                  </>
                                ) : null}
                                {' · '}已续接原任务，期间记录已压缩
                              </span>
                              <ChevronDown size={12} strokeWidth={ICON_STROKE} className="rk-timeline-pill-chev" />
                            </button>
                            <span className="rk-timeline-line" aria-hidden="true" />
                          </div>

                          {isOpen && (
                            <div className="rk-timeline-preview-card">
                              <div className="rk-timeline-preview-head">
                                <span className="rk-timeline-preview-title tabular-nums">
                                  工作记录 · {itemCount} 项
                                </span>
                                {tl.atSeq !== undefined && (
                                  <span className="rk-timeline-preview-meta font-mono">
                                    seq #{tl.atSeq}
                                    {tl.layer2Degraded ? ' · L1 快速交接' : ''}
                                  </span>
                                )}
                              </div>

                              <button
                                type="button"
                                className={`rk-timeline-disclosure${isDetailOpen ? ' open' : ''}`}
                                aria-expanded={isDetailOpen}
                                onClick={() =>
                                  setExpandedTimelineDetailIds((prev) => ({
                                    ...prev,
                                    [turn.id]: !prev[turn.id],
                                  }))
                                }
                              >
                                <span className="rk-timeline-disclosure-tri" aria-hidden="true">
                                  <ChevronRight size={12} strokeWidth={ICON_STROKE} />
                                </span>
                                <span>用于接续对话的交接内容</span>
                              </button>

                              {isDetailOpen && (
                                <div className="rk-timeline-detail-body">
                                  {files.length > 0 && (
                                    <div className="rk-timeline-detail-group">
                                      <div className="rk-timeline-detail-label">涉及文件 ({files.length})</div>
                                      <div className="rk-timeline-detail-chips">
                                        {files.slice(0, 8).map((fp) => (
                                          <span key={fp} className="rk-timeline-chip font-mono">
                                            {fp}
                                          </span>
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                  {cmds.length > 0 && (
                                    <div className="rk-timeline-detail-group">
                                      <div className="rk-timeline-detail-label">执行命令 ({cmds.length})</div>
                                      <ul className="rk-timeline-detail-list font-mono">
                                        {cmds.slice(0, 5).map((cmd) => (
                                          <li key={cmd}>{cmd}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                  {notes.length > 0 && (
                                    <div className="rk-timeline-detail-group">
                                      <div className="rk-timeline-detail-label">关键结论</div>
                                      <ul className="rk-timeline-detail-list">
                                        {notes.slice(0, 4).map((note) => (
                                          <li key={note}>{note}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                  {tl.previewText ? (
                                    <pre className="rk-timeline-detail-pre font-mono">{tl.previewText}</pre>
                                  ) : (
                                    files.length === 0 &&
                                    cmds.length === 0 &&
                                    notes.length === 0 && (
                                      <div className="rk-timeline-preview-brief">
                                        已完成 {fromName} → {toName} 上下文交接，后续轮次将继续沿用此工作记录。
                                      </div>
                                    )
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    }

                    // Compaction divider pill (Image 3) + Image-2-style simple expandable preview card
                    const isOpen = Boolean(expandedTimelineIds[turn.id]);
                    const isDetailOpen = Boolean(expandedTimelineDetailIds[turn.id]);
                    const modeTitle = tl.autoCompacted ? '自动压缩' : '手动压缩';
                    const hasTokenDelta =
                      typeof tl.tokensBefore === 'number' &&
                      tl.tokensBefore > 0 &&
                      typeof tl.tokensAfter === 'number';
                    const savedTokens =
                      hasTokenDelta && tl.tokensBefore! > tl.tokensAfter!
                        ? tl.tokensBefore! - tl.tokensAfter!
                        : 0;
                    const files = tl.filesTouched.length > 0 ? tl.filesTouched : workLedger?.filesTouched ?? [];
                    const cmds = tl.commandsRun.length > 0 ? tl.commandsRun : workLedger?.commandsRun ?? [];
                    const notes = tl.conclusions.length > 0 ? tl.conclusions : workLedger?.conclusions ?? [];
                    const itemCount =
                      tl.ledgerItemCount > 0 ? tl.ledgerItemCount : files.length + cmds.length + notes.length;
                    const briefPreview = tl.summary
                      ? tl.summary.length > 160
                        ? `${tl.summary.slice(0, 160)}…`
                        : tl.summary
                      : tl.fallbackText;

                    return (
                      <div key={turn.id} className="rk-timeline-block" role="region" aria-label="上下文压缩记录">
                        <div className="rk-timeline-divider">
                          <span className="rk-timeline-line" aria-hidden="true" />
                          <button
                            type="button"
                            className={`rk-timeline-pill clickable${isOpen ? ' open' : ''}`}
                            aria-expanded={isOpen}
                            title="点击展开压缩摘要与工作记录预览"
                            onClick={() =>
                              setExpandedTimelineIds((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                            }
                          >
                            <Layers size={13} strokeWidth={ICON_STROKE} className="rk-timeline-pill-ic" />
                            <span className="tabular-nums">
                              {modeTitle}
                              {hasTokenDelta
                                ? ` · ${formatTokenCountShort(tl.tokensBefore!)} → ${formatTokenCountShort(tl.tokensAfter!)} tokens`
                                : tl.compactedCount
                                  ? ` · 第 ${tl.compactedCount} 次`
                                  : ' · 上下文已压缩'}
                            </span>
                            <ChevronDown size={12} strokeWidth={ICON_STROKE} className="rk-timeline-pill-chev" />
                          </button>
                          <span className="rk-timeline-line" aria-hidden="true" />
                        </div>

                        {isOpen && (
                          <div className="rk-timeline-preview-card">
                            <div className="rk-timeline-preview-head">
                              <span className="rk-timeline-preview-title tabular-nums">
                                工作记录 · {itemCount} 项
                              </span>
                              <span className="rk-timeline-preview-meta tabular-nums">
                                {tl.compactedCount ? `第 ${tl.compactedCount} 次压缩` : modeTitle}
                                {savedTokens > 0 ? ` · 释放 ${formatTokenCountShort(savedTokens)} tokens` : ''}
                              </span>
                            </div>

                            {briefPreview && (
                              <div className="rk-timeline-preview-brief">{briefPreview}</div>
                            )}

                            <button
                              type="button"
                              className={`rk-timeline-disclosure${isDetailOpen ? ' open' : ''}`}
                              aria-expanded={isDetailOpen}
                              onClick={() =>
                                setExpandedTimelineDetailIds((prev) => ({
                                  ...prev,
                                  [turn.id]: !prev[turn.id],
                                }))
                              }
                            >
                              <span className="rk-timeline-disclosure-tri" aria-hidden="true">
                                <ChevronRight size={12} strokeWidth={ICON_STROKE} />
                              </span>
                              <span>用于接续对话的压缩内容</span>
                            </button>

                            {isDetailOpen && (
                              <div className="rk-timeline-detail-body">
                                {tl.summary && (
                                  <div className="rk-timeline-detail-group">
                                    <div className="rk-timeline-detail-label">压缩摘要</div>
                                    <pre className="rk-timeline-detail-pre">{tl.summary}</pre>
                                  </div>
                                )}
                                {files.length > 0 && (
                                  <div className="rk-timeline-detail-group">
                                    <div className="rk-timeline-detail-label">保留文件台账 ({files.length})</div>
                                    <div className="rk-timeline-detail-chips">
                                      {files.slice(0, 10).map((fp) => (
                                        <span key={fp} className="rk-timeline-chip font-mono">
                                          {fp}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {cmds.length > 0 && (
                                  <div className="rk-timeline-detail-group">
                                    <div className="rk-timeline-detail-label">近期命令 ({cmds.length})</div>
                                    <ul className="rk-timeline-detail-list font-mono">
                                      {cmds.slice(0, 6).map((cmd) => (
                                        <li key={cmd}>{cmd}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}
                                {notes.length > 0 && (
                                  <div className="rk-timeline-detail-group">
                                    <div className="rk-timeline-detail-label">关键结论</div>
                                    <ul className="rk-timeline-detail-list">
                                      {notes.slice(0, 5).map((note) => (
                                        <li key={note}>{note}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}
                                {!tl.summary && files.length === 0 && cmds.length === 0 && notes.length === 0 && (
                                  <div className="rk-timeline-preview-brief">
                                    {tl.fallbackText || '本次压缩已将历史对话整理为精简上下文。'}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }

                  return (
                    <div key={turn.id} className={turn.error ? 'rk-notice rk-notice-error' : 'rk-notice'}>
                      <span>{turn.error ? `执行失败：${turn.error}` : turn.text}</span>
                      {turn.error && lastUserPrompt && !isStreaming && (
                        <button
                          type="button"
                          className="rk-btn-outline"
                          onClick={() => void handleSubmit(lastUserPrompt)}
                        >
                          重试上一轮
                        </button>
                      )}
                    </div>
                  );
                }

                const checklistSteps = extractChecklistSteps(turn.tools);
                const generatedFiles = extractGeneratedFiles(turn.tools);
                const workExpanded = Boolean(expandedWorkIds[turn.id]);
                const completedChecklist = checklistSteps.filter((st) => st.status === 'done').length;
                const activeChecklistStep =
                  checklistSteps.find((st) => st.status === 'in_progress') ?? checklistSteps[checklistSteps.length - 1];
                const forgeCards = turn.tools
                  .filter((t) => t.toolName === 'app_pack_draft' && t.status === 'ok')
                  .map((t) => extractForgePreviewCard(t.output))
                  .filter((c): c is NonNullable<ReturnType<typeof extractForgePreviewCard>> => c !== null);

                return (
                  <article key={turn.id} className="rk-msg-assistant">
                    {turn.thinking && (
                      <div>
                        <button
                          type="button"
                          className="rk-work-summary-btn"
                          onClick={() =>
                            setExpandedThinkingIds((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                          }
                        >
                          <span className="rk-work-dot" />
                          <span>思考过程</span>
                          <ChevronRight size={12} strokeWidth={ICON_STROKE} className="rk-wt-chev" />
                        </button>
                        {expandedThinkingIds[turn.id] && (
                          <div className="rk-thinking-text">{turn.thinking}</div>
                        )}
                      </div>
                    )}

                    {checklistSteps.length > 0 && (
                      <details
                        className="rk-checklist-card"
                        open={checklistSteps.some((st) => st.status === 'in_progress')}
                      >
                        <summary className="rk-checklist-head tabular-nums">
                          <ChevronRight size={14} strokeWidth={ICON_STROKE} className="rk-checklist-chev" />
                          <ListChecks size={15} strokeWidth={ICON_STROKE} className="rk-checklist-ic" />
                          <span className="rk-step-count">
                            {completedChecklist}/{checklistSteps.length}
                          </span>
                          {activeChecklistStep && (
                            <>
                              <span className="rk-step-sep">·</span>
                              <span className="rk-truncate">{activeChecklistStep.title}</span>
                            </>
                          )}
                        </summary>
                        <div className="rk-checklist-body">
                          {checklistSteps.map((st, si) => (
                            <div key={`${st.title}-${si}`} className={`rk-checklist-item is-${st.status}`}>
                              {st.status === 'done' ? (
                                <CheckCircle2 size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic done" />
                              ) : st.status === 'in_progress' ? (
                                <CircleDot size={16} strokeWidth={2} className="rk-cl-ic active" />
                              ) : (
                                <Circle size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic pending" />
                              )}
                              <span>{st.title}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {turn.tools.length > 0 && (
                      <div className="rk-work-history">
                        <button
                          type="button"
                          className={`rk-work-summary-btn tabular-nums${workExpanded ? ' open' : ''}`}
                          aria-expanded={workExpanded}
                          onClick={() =>
                            setExpandedWorkIds((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                          }
                        >
                          <span className="rk-work-dot" />
                          <span>{summarizeWorkHeadline(turn.tools)}</span>
                          <ChevronRight size={12} strokeWidth={ICON_STROKE} className="rk-wt-chev" />
                        </button>
                        {workExpanded && (
                          <div style={{ marginTop: 6 }}>
                            {renderTraceTimeline(`turn_${turn.id}`, turn.tools, { maxVisible: 5 })}
                          </div>
                        )}
                      </div>
                    )}

                    {generatedFiles.length > 0 && (
                      <div className="rk-gen-files" aria-label="本条消息生成的文件">
                        <div className="rk-gen-files-label">本条消息生成的文件</div>
                        <div className="rk-gen-files-row">
                          {generatedFiles.map((fname) => (
                            <button
                              key={fname}
                              type="button"
                              className="rk-gen-file-chip font-mono"
                              onClick={() => bridge.openRightSidebar('diff')}
                              title={`在右侧栏查看 ${fname} 变更`}
                            >
                              <FileText size={12} strokeWidth={ICON_STROKE} />
                              <span>{fname}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {forgeCards.length > 0 && (
                      <div className="rk-approval-card" data-kind="app-preview">
                        {forgeCards.map((card) => (
                          <div key={`${card.appId}-${card.version}`} className="rk-approval-row">
                            <div className="rk-approval-head">
                              <strong className="rk-card-title">
                                微应用草稿已打包 · <span className="font-mono">{card.slug}</span>
                              </strong>
                              <span className="rk-pill-ok tabular-nums">v{card.version}</span>
                            </div>
                            <div className="rk-approval-meta">
                              <span>{card.preflightOk === false ? '自检存在告警' : 'Pre-flight 清单自检通过'}</span>
                              {card.releaseId && <span className="font-mono">{card.releaseId}</span>}
                            </div>
                            <div className="rk-capsules">
                              {onOpenHostedApp && (
                                <button
                                  type="button"
                                  className="rk-btn-solid"
                                  onClick={() => onOpenHostedApp(card.appId)}
                                >
                                  在右侧栏预览 / 安装
                                </button>
                              )}
                              {card.previewUrl && (
                                <a
                                  href={card.previewUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="rk-btn-outline"
                                >
                                  隔离沙箱新窗打开
                                </a>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {turn.error && (
                      <div className="rk-notice rk-notice-error">
                        <span>{turn.error}</span>
                        {lastUserPrompt && !isStreaming && (
                          <button
                            type="button"
                            className="rk-btn-outline"
                            onClick={() => void handleSubmit(lastUserPrompt)}
                          >
                            重试
                          </button>
                        )}
                      </div>
                    )}

                    {turn.onboardingCard?.variant === 'subtask_context' ? (
                      <div className="rk-ctx-inherit-bar" role="status" aria-label="项目上下文继承">
                        <div className="rk-ctx-inherit-left">
                          <span>
                            已继承 <strong>{turn.onboardingCard.projectName}</strong> 上下文
                          </span>
                          <span className="rk-ctx-dot">·</span>
                          <span>
                            知识库 <strong className="tabular-nums">{turn.onboardingCard.wikiPageCount}</strong> 页
                          </span>
                          <span className="rk-ctx-dot">·</span>
                          <span>
                            流程 <strong className="tabular-nums">{turn.onboardingCard.flowCount}</strong> 个
                          </span>
                          <span className="rk-ctx-dot">·</span>
                          <span>
                            Worktree {turn.onboardingCard.worktreePolicyLabel}
                            {turn.onboardingCard.branch ? (
                              <>
                                {' '}
                                (<code className="rk-inline-code font-mono">{turn.onboardingCard.branch}</code>)
                              </>
                            ) : null}
                          </span>
                        </div>
                        <div className="rk-ctx-inherit-acts">
                          <button
                            type="button"
                            className="rk-link-btn"
                            onClick={() => onOnboardingAction?.('open_wiki')}
                          >
                            知识库
                          </button>
                          <button
                            type="button"
                            className="rk-link-btn"
                            onClick={() => onOnboardingAction?.('open_flows')}
                          >
                            流程
                          </button>
                        </div>
                      </div>
                    ) : turn.onboardingCard?.variant === 'project_onboarding' ? (
                      <div className="rk-onboard-block" aria-label="项目启动规范简报">
                        <div className="rk-onboard-meta">
                          <span>项目主控会话</span>
                          <span>·</span>
                          <span>自动初始化</span>
                        </div>
                        <p className="rk-onboard-lead">
                          项目 <strong>「{turn.onboardingCard.projectName}」</strong> 已创建就绪，已为你自动进入默认主控会话并完成以下关联：
                        </p>

                        <div className="rk-brief-card">
                          <div className="rk-brief-row">
                            <span className="rk-brief-label">代码工作区</span>
                            <div className="rk-brief-val">
                              <span className="font-mono rk-brief-path">{turn.onboardingCard.rootPath}</span>
                              <span className="rk-brief-sub">
                                {turn.onboardingCard.isGit ? (
                                  <>
                                    Git 分支{' '}
                                    <code className="rk-inline-code font-mono">
                                      {turn.onboardingCard.branch || 'main'}
                                    </code>{' '}
                                    · Worktree 策略：{turn.onboardingCard.worktreePolicyLabel}
                                  </>
                                ) : (
                                  <>本地目录 · 非 Git 仓库</>
                                )}
                              </span>
                            </div>
                            <span className={turn.onboardingCard.isGit ? 'rk-pill-ok' : 'rk-pill'}>
                              {turn.onboardingCard.isGit ? 'Git 就绪' : '本地目录'}
                            </span>
                          </div>

                          <div className="rk-brief-row">
                            <span className="rk-brief-label">关联知识库</span>
                            <div className="rk-brief-val">
                              <span>{turn.onboardingCard.projectName} · LLM Wiki</span>
                              <span className="rk-brief-sub">
                                已初始化{' '}
                                <span className="tabular-nums">{turn.onboardingCard.wikiPageCount}</span> 页
                                {turn.onboardingCard.wikiPagesPreview &&
                                turn.onboardingCard.wikiPagesPreview.length > 0 ? (
                                  <>
                                    （
                                    {turn.onboardingCard.wikiPagesPreview.map((p, idx) => (
                                      <span key={p}>
                                        {idx > 0 ? ' / ' : ''}
                                        <code className="rk-inline-code font-mono">{p}</code>
                                      </span>
                                    ))}
                                    ）
                                  </>
                                ) : null}
                                ，已固定在右侧栏
                              </span>
                            </div>
                            <button
                              type="button"
                              className="rk-link-btn"
                              onClick={() => onOnboardingAction?.('open_wiki')}
                            >
                              查看
                            </button>
                          </div>

                          <div className="rk-brief-row">
                            <span className="rk-brief-label">流程与伙伴</span>
                            <div className="rk-brief-val">
                              <span>
                                {turn.onboardingCard.flowCount > 0 ? (
                                  <>
                                    已绑定{' '}
                                    <strong className="tabular-nums">{turn.onboardingCard.flowCount}</strong> 个 SOP 流程
                                    {turn.onboardingCard.flowNames && turn.onboardingCard.flowNames.length > 0
                                      ? `（${turn.onboardingCard.flowNames.join('、')}）`
                                      : ''}
                                  </>
                                ) : (
                                  <>
                                    尚未配置项目 SOP 流程
                                    {typeof turn.onboardingCard.teammateCount === 'number' &&
                                    turn.onboardingCard.teammateCount > 0 ? (
                                      <>
                                        {' '}
                                        · 工作区已有{' '}
                                        <strong className="tabular-nums">
                                          {turn.onboardingCard.teammateCount} 位
                                        </strong>
                                        可复用伙伴
                                      </>
                                    ) : null}
                                  </>
                                )}
                              </span>
                              <span className="rk-brief-sub">
                                可在对话中直接描述步骤生成 SOP，或切到右侧固定「流程」标签查看
                              </span>
                            </div>
                            <span className={turn.onboardingCard.flowCount > 0 ? 'rk-pill-ok' : 'rk-pill'}>
                              {turn.onboardingCard.flowCount > 0 ? `已绑定 ${turn.onboardingCard.flowCount}` : '未绑定'}
                            </span>
                          </div>
                        </div>

                        <div className="rk-onboard-steps-wrap">
                          <p className="rk-onboard-steps-title">建议接下来的第一步（或直接描述你的目标）：</p>
                          <ul className="rk-guide-steps">
                            <li>
                              <span className="rk-step-num tabular-nums">1</span>
                              <span>
                                <strong>归档首批需求到知识库</strong>：发送 PRD、原型或文档，自动整理写入{' '}
                                <code className="rk-inline-code font-mono">raw/</code> 并更新总索引。
                              </span>
                            </li>
                            <li>
                              <span className="rk-step-num tabular-nums">2</span>
                              <span>
                                <strong>规划项目 SOP 编排流程</strong>：描述交付与审批环节，自动生成可视化 DAG 流程并匹配已有伙伴。
                              </span>
                            </li>
                            <li>
                              <span className="rk-step-num tabular-nums">3</span>
                              <span>
                                <strong>启动 Orca 多 Agent 协同</strong>：适合探索性需求，由主控拆解任务并在隔离 Worktree 并行实现。
                              </span>
                            </li>
                          </ul>
                        </div>

                        <div className="rk-onboarding-actions">
                          <button
                            type="button"
                            className="rk-act-pill primary"
                            onClick={() => onOnboardingAction?.('generate_flow')}
                          >
                            <Sparkles size={13} strokeWidth={ICON_STROKE} />
                            <span>对话生成 SOP 流程</span>
                          </button>
                          <button
                            type="button"
                            className="rk-act-pill"
                            onClick={() => onOnboardingAction?.('ingest_wiki')}
                          >
                            导入资料到知识库
                          </button>
                          <button
                            type="button"
                            className="rk-act-pill"
                            onClick={() => onOnboardingAction?.('open_wiki')}
                          >
                            查看知识库
                          </button>
                          <button
                            type="button"
                            className="rk-act-pill"
                            onClick={() => onOnboardingAction?.('start_orca')}
                          >
                            启动 Orca 协同
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {turn.text && <MarkdownView content={turn.text} />}

                        {turn.text && (
                          <div className="rk-msg-footer">
                            <span className="font-mono">{turn.harness ?? effectiveHarness}</span>
                            {turn.costMicros !== undefined && (
                              <span className="tabular-nums">${microsToUsd(turn.costMicros).toFixed(5)}</span>
                            )}
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => {
                                void navigator.clipboard?.writeText(turn.text).then(() => {
                                  setCopiedTurnId(turn.id);
                                  setTimeout(() => setCopiedTurnId(null), 1500);
                                });
                              }}
                            >
                              {copiedTurnId === turn.id ? '已复制' : '复制'}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </article>
                );
              })}

              {isStreaming && (() => {
                const liveGenFiles = extractGeneratedFiles(liveTraceTools);
                const liveChecklist = extractChecklistSteps(liveTraceTools);
                const liveDoneCount = liveChecklist.filter((s) => s.status === 'done').length;
                const liveActiveStep =
                  liveChecklist.find((s) => s.status === 'in_progress') ?? liveChecklist[liveChecklist.length - 1];
                return (
                  <article className="rk-msg-assistant rk-msg-live">
                    {liveChecklist.length > 0 && (
                      <details className="rk-checklist-card" open>
                        <summary className="rk-checklist-head tabular-nums">
                          <ChevronRight size={14} strokeWidth={ICON_STROKE} className="rk-checklist-chev" />
                          <ListChecks size={15} strokeWidth={ICON_STROKE} className="rk-checklist-ic" />
                          <span className="rk-step-count">
                            {liveDoneCount}/{liveChecklist.length}
                          </span>
                          {liveActiveStep && (
                            <>
                              <span className="rk-step-sep">·</span>
                              <span className="rk-truncate">{liveActiveStep.title}</span>
                            </>
                          )}
                        </summary>
                        <div className="rk-checklist-body">
                          {liveChecklist.map((st, si) => (
                            <div key={`${st.title}-${si}`} className={`rk-checklist-item is-${st.status}`}>
                              {st.status === 'done' ? (
                                <CheckCircle2 size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic done" />
                              ) : st.status === 'in_progress' ? (
                                <CircleDot size={16} strokeWidth={2} className="rk-cl-ic active" />
                              ) : (
                                <Circle size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic pending" />
                              )}
                              <span>{st.title}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {/* Cindy Compact Live Working Trace Timeline */}
                    <div className={`rk-working-trace${traceCollapsed ? ' collapsed' : ''}`}>
                      <button
                        type="button"
                        className={`rk-wt-head tabular-nums${!traceCollapsed ? ' open' : ''}`}
                        onClick={() => setTraceCollapsed((c) => !c)}
                        title="展开 / 收起实时工作步骤与思考摘要"
                      >
                        <span className="rk-wt-spinner" />
                        <span className="rk-wt-head-label">正在工作...</span>
                        <span className="rk-wt-head-time">{formatDurationMinSec(telemetry?.elapsedSec ?? 0)}</span>
                        <ChevronRight size={13} strokeWidth={ICON_STROKE} className="rk-wt-chev" />
                      </button>

                      {!traceCollapsed &&
                        renderTraceTimeline('live_trace', liveTraceTools, {
                          maxVisible: 4,
                          showThoughtLine: true,
                        })}
                    </div>

                    {liveGenFiles.length > 0 && (
                      <div className="rk-gen-files" aria-label="本条消息生成的文件">
                        <div className="rk-gen-files-label">本条消息生成的文件</div>
                        <div className="rk-gen-files-row">
                          {liveGenFiles.map((fname) => (
                            <button
                              key={fname}
                              type="button"
                              className="rk-gen-file-chip font-mono"
                              onClick={() => bridge.openRightSidebar('diff')}
                              title={`在右侧栏查看 ${fname} 变更`}
                            >
                              <FileText size={12} strokeWidth={ICON_STROKE} />
                              <span>{fname}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {streamingText && <MarkdownView content={streamingText} />}
                  </article>
                );
              })()}
            </div>
          </div>
        </section>
      </div>

      {/* ================= CINDY-EXACT COMPOSER DOCK ================= */}
      <div className="rk-composer-dock">
        <div ref={composerWrapRef} className="rk-composer-wrap">
          {micNotice && <div className="rk-inline-toast">{micNotice}</div>}

          {/* Cindy 3-Zone Command Bar: Left Live Phase · Center Step Pill / Jump-Bottom · Right Telemetry */}
          {(livePhase || stepSummary.shouldShowPill || isAwayFromBottom || (telemetry && (isStreaming || telemetryPinned))) && (
            <div className="rk-composer-running-bar">
              <div className={`rk-cr-left${livePhase ? (livePhase.tone === 'waiting' ? ' waiting' : '') : ' idle'}`}>
                {livePhase && (
                  <>
                    <Sparkles size={14} strokeWidth={ICON_STROKE} className="rk-cr-spark" />
                    <span>{livePhase.label}</span>
                  </>
                )}
              </div>

              {(stepSummary.shouldShowPill || isAwayFromBottom) && (
                <div className="rk-cr-center">
                  {stepPopoverOpen && stepSummary.shouldShowPill && (
                    <div className="rk-step-popover" role="dialog" aria-label="当前执行步骤清单">
                      <button
                        type="button"
                        className="rk-step-popover-close"
                        aria-label="关闭步骤浮层"
                        onClick={() => setStepPopoverOpen(false)}
                      >
                        <X size={14} strokeWidth={ICON_STROKE} />
                      </button>
                      <div className="rk-step-popover-list">
                        {stepSummary.steps.map((st, si) => (
                          <div key={`${st.title}-${si}`} className={`rk-checklist-item is-${st.status}`}>
                            {st.status === 'done' || st.status === 'skipped' ? (
                              <CheckCircle2 size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic done" />
                            ) : st.status === 'in_progress' ? (
                              <CircleDot size={16} strokeWidth={2} className="rk-cl-ic active" />
                            ) : st.status === 'failed' ? (
                              <AlertCircle size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic failed" />
                            ) : (
                              <Circle size={16} strokeWidth={ICON_STROKE} className="rk-cl-ic pending" />
                            )}
                            <span className="rk-truncate">{st.title}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {isAwayFromBottom && (
                    <button
                      type="button"
                      className="rk-jump-bottom-pill tabular-nums"
                      onClick={scrollToBottomSmooth}
                    >
                      <ArrowDown size={13} strokeWidth={ICON_STROKE} />
                      <span>{unreadScrollCount > 0 ? `${unreadScrollCount} 条新消息` : '回到底部'}</span>
                    </button>
                  )}

                  {stepSummary.shouldShowPill && (
                    <button
                      type="button"
                      className={`rk-step-pill tabular-nums${stepPopoverOpen ? ' open' : ''}`}
                      aria-expanded={stepPopoverOpen}
                      onClick={() => setStepPopoverOpen((v) => !v)}
                    >
                      <svg className="rk-step-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
                        <circle className="rk-step-ring-bg" cx="9" cy="9" r="6.5" strokeWidth="2.1" fill="none" />
                        <circle
                          className="rk-step-ring-fg"
                          cx="9"
                          cy="9"
                          r="6.5"
                          strokeWidth="2.1"
                          fill="none"
                          strokeLinecap="round"
                          strokeDasharray={40.84}
                          strokeDashoffset={40.84 * (1 - Math.max(0.12, stepSummary.progressRatio))}
                        />
                      </svg>
                      <span>
                        第 {stepSummary.currentStepNumber} / {stepSummary.total} 步
                      </span>
                    </button>
                  )}
                </div>
              )}

              {telemetry && (isStreaming || telemetryPinned) && (
                <div className={`rk-cr-telemetry-wrap${telemetryPinned ? ' open' : ''}`}>
                  <button
                    type="button"
                    className="rk-cr-telemetry-btn tabular-nums"
                    title="悬停或点击查看吞吐速率与累计输出用量明细"
                    onClick={() => setTelemetryPinned((v) => !v)}
                  >
                    <span>{formatDurationMinSec(telemetry.elapsedSec)}</span>
                    <span className="rk-cr-telemetry-dot">·</span>
                    <span>{formatTpsCompact(telemetry.currentTps)}</span>
                  </button>

                  <div className="rk-telemetry-popover" role="tooltip">
                    <div className="rk-tp-top">
                      <div>
                        <div className="rk-tp-main-label">
                          <Activity size={14} strokeWidth={ICON_STROKE} />
                          <span>上次请求均速</span>
                        </div>
                        <div className="rk-tp-big-row tabular-nums">
                          <span className="rk-tp-big-val">{telemetry.lastTps.toFixed(1)}</span>
                          <span className="rk-tp-big-unit">tok/s</span>
                        </div>
                      </div>
                      <svg className="rk-tp-sparkline" viewBox="0 0 112 46" aria-label="Token 吞吐趋势图">
                        <polygon className="rk-tp-spark-area" points={sparklinePaths.areaPoints} />
                        <polyline className="rk-tp-spark-line" points={sparklinePaths.linePoints} />
                        <line className="rk-tp-spark-base" x1="2" y1="43" x2="110" y2="43" />
                      </svg>
                    </div>
                    <div className="rk-tp-metrics tabular-nums">
                      <div className="rk-tp-metric">
                        <span className="rk-tp-metric-label">本轮平均</span>
                        <span className="rk-tp-metric-val">{Math.round(telemetry.avgTps)} tok/s</span>
                      </div>
                      <div className="rk-tp-metric">
                        <span className="rk-tp-metric-label">累计输出</span>
                        <span className="rk-tp-metric-val">{formatCompactTokens(telemetry.outputTokens)}</span>
                      </div>
                      <div className="rk-tp-metric">
                        <span className="rk-tp-metric-label">峰值</span>
                        <span className="rk-tp-metric-val">{Math.round(telemetry.peakTps)} tok/s</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {queuedTurns.length > 0 && (
            <div className="rk-queue-dock" aria-label="排队中的后续指令">
              <div className="rk-queue-head tabular-nums">
                <span>排队队列（{queuedTurns.length} 条 · 当前轮结束后自动顺序执行）</span>
              </div>
              {queuedTurns.map((qItem, qIdx) => {
                const isEditing = editingQueueId === qItem.id;
                return (
                  <div key={qItem.id} className="rk-queue-row">
                    <span className="rk-pill font-mono">#{qIdx + 1}</span>
                    {isEditing ? (
                      <input
                        className="rk-field"
                        style={{ flex: 1 }}
                        value={editingQueueText}
                        onChange={(e) => setEditingQueueText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && editingQueueText.trim() && onUpdateQueuedTurn) {
                            void onUpdateQueuedTurn(qItem.id, editingQueueText.trim()).then(() => setEditingQueueId(null));
                          }
                        }}
                      />
                    ) : (
                      <span className="rk-queue-text rk-truncate">{qItem.prompt}</span>
                    )}
                    <div className="rk-queue-actions">
                      {isEditing ? (
                        <>
                          <button
                            type="button"
                            className="rk-btn-solid"
                            onClick={() => {
                              if (editingQueueText.trim() && onUpdateQueuedTurn) {
                                void onUpdateQueuedTurn(qItem.id, editingQueueText.trim()).then(() =>
                                  setEditingQueueId(null),
                                );
                              }
                            }}
                          >
                            保存
                          </button>
                          <button type="button" className="rk-btn-ghost-sm" onClick={() => setEditingQueueId(null)}>
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          {isStreaming &&
                            onPromoteQueuedTurnToSteer &&
                            activeHarnessMeta?.capabilities?.supportsSteer !== false && (
                              <button
                                type="button"
                                className="rk-btn-outline"
                                title="提前出队并以 Steer 立即纠偏"
                                onClick={() => void onPromoteQueuedTurnToSteer(qItem.id)}
                              >
                                插话
                              </button>
                            )}
                          {onUpdateQueuedTurn && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => {
                                setEditingQueueId(qItem.id);
                                setEditingQueueText(qItem.prompt);
                              }}
                            >
                              编辑
                            </button>
                          )}
                          {onCancelQueuedTurn && (
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              onClick={() => void onCancelQueuedTurn(qItem.id)}
                            >
                              移除
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {composerBoxNode}

          {/* Bottom Strip: Active Session Status Strip */}
          <div className="rk-status-strip tabular-nums">
              {openPop === 'ws' && (
                <div className="rk-popover rk-ws-popover" role="dialog">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 13 }}>当前会话工作区</strong>
                    <span
                      className={
                        activeSession.workspaceDriver === 'docker_sandbox' || activeSession.worktreeId
                          ? 'rk-pill-ok'
                          : 'rk-pill'
                      }
                    >
                      {activeSession.workspaceDriver === 'docker_sandbox'
                        ? 'Docker 容器沙箱'
                        : activeSession.worktreeId
                          ? 'Git Worktree 隔离'
                          : '本地目录'}
                    </span>
                  </div>
                  <div className="rk-ws-path-box font-mono">
                    {worktreeBranch && <div>分支：{worktreeBranch}</div>}
                    <div>目录：{activeSession.workingDir}</div>
                  </div>
                  <div className="rk-capsules">
                    <button
                      type="button"
                      className="rk-btn-outline"
                      style={{ flex: 1, justifyContent: 'center' }}
                      onClick={() => {
                        setOpenPop(null);
                        bridge.openRightSidebar('diff');
                      }}
                    >
                      查看改动 Diff
                    </button>
                    {onNewTask && (
                      <button
                        type="button"
                        className="rk-btn-solid"
                        style={{ flex: 1, justifyContent: 'center' }}
                        onClick={() => {
                          setOpenPop(null);
                          onNewTask();
                        }}
                      >
                        新建隔离任务
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="rk-status-group">
                <button
                  type="button"
                  className="rk-status-chip"
                  title="查看当前会话绑定的工作目录与 Worktree 状态"
                  onClick={() => setOpenPop((p) => (p === 'ws' ? null : 'ws'))}
                >
                  <Monitor size={13} strokeWidth={ICON_STROKE} />
                  <span className="font-mono rk-truncate" style={{ maxWidth: 220 }}>
                    {workspaceShortName}
                  </span>
                </button>
              </div>

              <div className="rk-status-group">
                {openPop === 'ledger' && workLedger && (
                  <div className="rk-popover rk-ledger-popover" role="dialog" aria-label="会话工作台账">
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 13 }}>工作台账（跨压缩自动保持）</strong>
                      <span className="rk-pill tabular-nums">压缩 {workLedger.compactedCount} 次</span>
                    </div>
                    {workLedger.filesTouched.length > 0 && (
                      <div className="rk-ledger-section">
                        <div className="rk-pop-group-label">涉及文件 ({workLedger.filesTouched.length})</div>
                        <div className="rk-ledger-list font-mono">
                          {workLedger.filesTouched.slice(-8).map((f) => (
                            <div key={f} className="rk-truncate">
                              {f}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {workLedger.commandsRun.length > 0 && (
                      <div className="rk-ledger-section">
                        <div className="rk-pop-group-label">最近命令 ({workLedger.commandsRun.length})</div>
                        <div className="rk-ledger-list font-mono">
                          {workLedger.commandsRun.slice(-5).map((c) => (
                            <div key={c} className="rk-truncate">
                              $ {c}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {workLedger.conclusions.length > 0 && (
                      <div className="rk-ledger-section">
                        <div className="rk-pop-group-label">阶段进展</div>
                        <div className="rk-ledger-list">
                          {workLedger.conclusions.slice(-4).map((c, idx) => (
                            <div key={idx} className="rk-truncate">
                              • {c}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {workLedger &&
                  (workLedger.filesTouched.length > 0 ||
                    workLedger.commandsRun.length > 0 ||
                    workLedger.compactedCount > 0) && (
                    <button
                      type="button"
                      className="rk-status-chip"
                      title="查看自动维护的工作台账（文件/命令/压缩次数）"
                      onClick={() => setOpenPop((p) => (p === 'ledger' ? null : 'ledger'))}
                    >
                      台账 · {workLedger.filesTouched.length}文件
                      {workLedger.compactedCount > 0 ? ` · ${workLedger.compactedCount}压` : ''}
                    </button>
                  )}

                <button
                  type="button"
                  className="rk-status-chip"
                  onClick={() => (onOpenModelSettings ? onOpenModelSettings() : bridge.openRightSidebar('gateway'))}
                >
                  {budgetSummary
                    ? budgetRemainingPct !== null
                      ? `今日余量 ${budgetRemainingPct.toFixed(1)}% ($${microsToUsd(budgetSummary.spentMicros).toFixed(4)})`
                      : `已消费 $${microsToUsd(budgetSummary.spentMicros).toFixed(4)}`
                    : '预算未限制'}
                </button>
                <button
                  type="button"
                  className="rk-status-chip rk-ctx-ring"
                  title={
                    sessionStats
                      ? `上下文 ${Math.round(sessionStats.contextTokens / 1000)}k / ${Math.round(sessionStats.contextWindow / 1000)}k · 点击压缩 (/compact)`
                      : '点击压缩上下文 (/compact)'
                  }
                  onClick={() => {
                    if (onCompactSession && !isStreaming) void onCompactSession();
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 20 20">
                    <circle cx="10" cy="10" r="7" fill="none" stroke="var(--border-default)" strokeWidth="2.5" />
                    <circle
                      cx="10"
                      cy="10"
                      r="7"
                      fill="none"
                      stroke="var(--text-primary)"
                      strokeWidth="2.5"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringOffset}
                      strokeLinecap="round"
                    />
                  </svg>
                  <span>{contextPct}%</span>
                </button>
              </div>
          </div>
        </div>
      </div>
    </div>
  );
}
