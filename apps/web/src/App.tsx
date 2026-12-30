import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import '@xyflow/react/dist/style.css';
import {
  microsToUsd,
  type AttentionInboxItem,
  type DesktopBootstrap,
  type GitWorkspaceInspection,
  type HostedAppInstallSummary,
  type OrcaSavedTeamRecord,
  type OrcaTeamRecord,
  type OrcaWorkerRecord,
  type PermissionMode,
  type ProjectAssetRecord,
  type ProjectDeploymentTarget,
  type ProjectPreferredMode,
  type ProjectSourceKind,
  type QueuedTurnRecord,
  type ReasoningEffort,
  type RuntimeKind,
  type SessionCheckpointRecord,
  type SessionSearchHit,
  type SessionWorkLedger,
  type SidebarTagColor,
  type TeamBlueprintRecord,
  type TeammateRecord,
  type TeammateRoleCategory,
  type WikiPageRecord,
  type WorkflowRecord,
  type WorkflowRunRecord,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
  type WorkspaceStorageOverview,
  type WorktreeCreationPolicy,
  type WorktreePolicyState,
} from '@rakko/contracts';
import type { ThemeMode } from '@rakko/design-system';
import {
  getDesktopBridge,
  RakkoWsClient,
  type HostShellBridge,
  type StreamEventMessage,
  type WsConnectionState,
} from '@rakko/ui-host-sdk';
import { AppHostingWorkbench, HostedAppSidePanelRunner } from '@rakko/ui-app-hosting';
import { OrcaSplitView } from '@rakko/ui-orca';
import {
  ProjectSopControlCard,
  WorkflowWorkbench,
  type WorkflowWorkbenchSection,
  type WorkflowWorkbenchTab,
} from '@rakko/ui-workflow';
import {
  SessionWorkbench,
  type AsyncQuestionItem,
  type HarnessOption,
  type ModelCatalogEntry,
  type PendingApprovalItem,
  type PromptAttachment,
  type SessionStatsSummary,
  type SessionSummary,
} from '@rakko/ui-session';
import { XtermPane } from './components/XtermPane.js';
import { EcosystemPanel } from './components/EcosystemPanel.js';
import { KnowledgeHubView } from './components/KnowledgeHubView.js';
import { WindowControls } from './components/WindowControls.js';
import {
  filterStandaloneSessions,
  normalizePathKey,
  sessionMatchesProject,
} from './sidebar-grouping.js';
import {
  SettingsView,
  type SettingsProviderItem,
  type SettingsRouteSummary,
} from './SettingsView.js';

interface RouteSummary {
  group: string;
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
}

type ProviderSummary = SettingsProviderItem;

interface LedgerSummary {
  id: string;
  providerId: string;
  modelId: string;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
}

interface BudgetRecord {
  limitMicros: number;
  spentMicros: number;
}

interface AuditLogEntry {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string;
  createdAtMs: number;
}

interface ProjectSummary {
  id: string;
  name: string;
  sourceKind?: ProjectSourceKind;
  nodeId?: string;
  rootPath: string;
  repoUrl?: string;
  defaultDriver?: WorkspaceDriverKind;
  preferredMode?: ProjectPreferredMode;
  defaultWorkflowSlug?: string;
  deploymentTarget?: ProjectDeploymentTarget;
  isGit: boolean;
  defaultBranch?: string;
  worktreePolicyOverride?: WorktreeCreationPolicy;
  defaultBaseRef?: string;
  isPinned?: boolean;
  archivedAtMs?: number;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor;
}

const SIDEBAR_TAG_SWATCHES: ReadonlyArray<{ key: SidebarTagColor; label: string; cssVar: string }> = [
  { key: 'red', label: '红', cssVar: 'var(--tag-red)' },
  { key: 'orange', label: '橙', cssVar: 'var(--tag-orange)' },
  { key: 'yellow', label: '黄', cssVar: 'var(--tag-yellow)' },
  { key: 'green', label: '绿', cssVar: 'var(--tag-green)' },
  { key: 'blue', label: '蓝', cssVar: 'var(--tag-blue)' },
  { key: 'purple', label: '紫', cssVar: 'var(--tag-purple)' },
  { key: 'terracotta', label: '陶土', cssVar: 'var(--tag-terracotta)' },
];

function getTagCssVar(color?: SidebarTagColor): string | undefined {
  return color ? `var(--tag-${color})` : undefined;
}

interface WorktreeSummary {
  id: string;
  repoRoot: string;
  branch: string;
  path: string;
  status: string;
}

interface DirectoryEntry {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
}

interface DiffSummary {
  worktreePath: string;
  totalFiles: number;
  truncatedFiles: number;
  files: Array<{ path: string; status: string; bytes: number; binary?: boolean; statOnly: boolean; patch?: string }>;
}

interface LiveRunState {
  running: boolean;
  turnId?: string;
  streamingText: string;
  streamingThinking: string;
  activeTools: Array<{ toolCallId: string; toolName: string; startedAtMs: number }>;
}

type InspectorTabId = 'launcher' | 'inbox' | 'gateway' | 'ecosystem' | 'files' | 'diff' | 'terminal';
type RightPanelTabId = InspectorTabId | `app:${string}`;

interface OpenRightTab {
  id: Exclude<RightPanelTabId, 'launcher'>;
  label: string;
  isApp: boolean;
}

const SB_MIN_EXPANDED = 210;
const SB_MAX_WIDTH = 380;
const SB_SNAP_MINI_THRESHOLD = 150;

const RP_MIN_WIDTH = 300;
const RP_MAX_WIDTH = 780;
const RP_SNAP_CLOSE_THRESHOLD = 160;

const DEFAULT_WS_URL = (() => {
  if (window.location.port && window.location.port !== '5173') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  return 'ws://127.0.0.1:3741/ws';
})();

const INITIAL_URL_TOKEN = (() => {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') ?? '';
  if (token) {
    params.delete('token');
    const nextSearch = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
    try {
      sessionStorage.setItem('rakko_solo_token', token);
    } catch {
      // Ignore storage errors
    }
    return token;
  }
  try {
    return sessionStorage.getItem('rakko_solo_token') ?? '';
  } catch {
    return '';
  }
})();

const INITIAL_URL_SESSION_ID = (() => {
  const params = new URLSearchParams(window.location.search);
  return params.get('session') ?? '';
})();

function formatRelativeTime(ms?: number): string {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时`;
  return `${Math.floor(hr / 24)} 天`;
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [mainView, setMainView] = useState<'session' | 'mates' | 'flows' | 'schedules' | 'project_wiki' | 'apps' | 'settings'>('session');
  const [settingsReturnView, setSettingsReturnView] = useState<'session' | 'mates' | 'flows' | 'schedules' | 'project_wiki' | 'apps'>('session');
  const [avatarMenuPos, setAvatarMenuPos] = useState<{ left: number; bottom: number } | null>(null);
  const avatarMenuRef = useRef<HTMLDivElement | null>(null);
  const [workflowWorkbenchTab, setWorkflowWorkbenchTab] = useState<WorkflowWorkbenchTab>('designer');
  const [workflowTargetRunId, setWorkflowTargetRunId] = useState<string>('');
  const [workflowOpenCanvasNonce, setWorkflowOpenCanvasNonce] = useState<number>(0);
  const [workflowsMounted, setWorkflowsMounted] = useState<boolean>(false);

  const isWorkflowSectionView = mainView === 'mates' || mainView === 'flows' || mainView === 'schedules';
  const isNoRightPanelView = isWorkflowSectionView || mainView === 'project_wiki';

  useEffect(() => {
    if (isWorkflowSectionView) {
      setWorkflowsMounted(true);
      setRpOpen(false);
    } else if (mainView === 'project_wiki') {
      setRpOpen(false);
    }
  }, [isWorkflowSectionView, mainView]);
  const [waitingWfRuns, setWaitingWfRuns] = useState<WorkflowRunRecord[]>([]);
  const [appWorkbenchTab, setAppWorkbenchTab] = useState<'market' | 'space' | 'publish' | 'manage'>('market');
  const [sandboxOrigin, setSandboxOrigin] = useState('');
  const [hostedInstalls, setHostedInstalls] = useState<HostedAppInstallSummary[]>([]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [cmdSearchHits, setCmdSearchHits] = useState<SessionSearchHit[]>([]);

  // Left Sidebar Resizable + Mini Rail (210..380px, snap <150px -> 64px)
  const [sbWidth, setSbWidth] = useState(280);
  const [sbMini, setSbMini] = useState(false);
  const [sbResizing, setSbResizing] = useState(false);
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({ archived: true });

  // Sidebar Item Context Menu, Rename/Settings Modals & Toast Feedback
  const [ctxMenu, setCtxMenu] = useState<{
    kind: 'session' | 'project';
    id: string;
    left: number;
    top: number;
    moveOpen?: boolean;
  } | null>(null);
  const [renameModal, setRenameModal] = useState<{
    kind: 'session' | 'project';
    id: string;
    value: string;
  } | null>(null);
  const [settingsProject, setSettingsProject] = useState<{
    id: string;
    name: string;
    rootPath: string;
    repoUrl?: string;
    sourceKind?: ProjectSourceKind;
    defaultDriver: WorkspaceDriverKind;
    defaultBranch: string;
  } | null>(null);
  const [toastMsg, setToastMsg] = useState('');
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const activeSessionIdRef = useRef('');
  const initialDeepLinkDoneRef = useRef(false);

  // Mini Rail Hover Flyout (Projects & Sessions)
  const [miniFlyout, setMiniFlyout] = useState<{
    mode: 'projects' | 'sessions';
    top: number;
    projectId: string | null;
  } | null>(null);
  const miniFlyoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Right Side Panel: Multi-tab (Hosted Apps + Inspector Tools) + Resizable (300..780px)
  const [rpOpen, setRpOpen] = useState(false);
  const [rpWidth, setRpWidth] = useState(360);
  const [rpResizing, setRpResizing] = useState(false);
  const [rpActiveTab, setRpActiveTab] = useState<RightPanelTabId>('launcher');
  const [rpOpenTabs, setRpOpenTabs] = useState<OpenRightTab[]>([]);

  // WS, Daemon & Native Desktop Shell State (Stage C)
  const desktopBridge = useMemo(() => getDesktopBridge(), []);
  const [desktopBoot, setDesktopBoot] = useState<DesktopBootstrap | null>(null);
  const [storageOverview, setStorageOverview] = useState<WorkspaceStorageOverview | null>(null);
  const [worktreeActionBusy, setWorktreeActionBusy] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<
    'general' | 'providers' | 'shortcuts' | 'storage' | 'about'
  >('general');
  const seenDesktopNotifIdsRef = useRef<Set<string>>(new Set());
  const [wsUrl, setWsUrl] = useState(DEFAULT_WS_URL);
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');

  // Workspace projects & worktrees
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [driverCapabilities, setDriverCapabilities] = useState<WorkspaceDriverCapability[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [newProjectTab, setNewProjectTab] = useState<ProjectSourceKind>('local_dir');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectPath, setNewProjectPath] = useState('');
  const [newProjectRepoUrl, setNewProjectRepoUrl] = useState('');
  const [newProjectBranch, setNewProjectBranch] = useState('main');
  const [newProjectDriver, setNewProjectDriver] = useState<WorkspaceDriverKind>('local_worktree');
  const [newProjectDeployment, setNewProjectDeployment] = useState<ProjectDeploymentTarget>('local');
  const [newProjectDraftMode, setNewProjectDraftMode] = useState(false);
  const [gitInspection, setGitInspection] = useState<GitWorkspaceInspection | null>(null);
  const [gitInspectLoading, setGitInspectLoading] = useState(false);
  const [gitFetching, setGitFetching] = useState(false);
  const [worktreePolicyState, setWorktreePolicyState] = useState<WorktreePolicyState>({
    globalDefault: 'on_demand',
    projectOverride: null,
    effectivePolicy: 'on_demand',
    defaultBaseRef: null,
  });
  const [selectedBaseRef, setSelectedBaseRef] = useState('');
  const [draftProjectDir, setDraftProjectDir] = useState('');
  const [addingProject, setAddingProject] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
  const [wizardBusy, setWizardBusy] = useState(false);
  // B2.7-2 / B2.7-5: Late-binding Project Settings (GitLab / local-cloud / workflow bindings) & L5 Archival Modal
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  const [projEditName, setProjEditName] = useState('');
  const [projEditRepoUrl, setProjEditRepoUrl] = useState('');
  const [projEditBranch, setProjEditBranch] = useState('main');
  const [projEditDeployment, setProjEditDeployment] = useState<ProjectDeploymentTarget>('local');
  const [projEditDriver, setProjEditDriver] = useState<WorkspaceDriverKind>('local_worktree');
  const [projBoundWorkflowIds, setProjBoundWorkflowIds] = useState<string[]>([]);
  const [projSettingsBusy, setProjSettingsBusy] = useState(false);
  const [archiveProjectTarget, setArchiveProjectTarget] = useState<ProjectSummary | null>(null);
  const [archiveSummaryNote, setArchiveSummaryNote] = useState('');
  const [archiveCreateL5Snapshot, setArchiveCreateL5Snapshot] = useState(true);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [recentWfRuns, setRecentWfRuns] = useState<WorkflowRunRecord[]>([]);
  const [mentionWorkflows, setMentionWorkflows] = useState<WorkflowRecord[]>([]);
  const [mentionTeammates, setMentionTeammates] = useState<TeammateRecord[]>([]);
  const [mentionWikiPages, setMentionWikiPages] = useState<WikiPageRecord[]>([]);

  useEffect(() => {
    const pid = activeProjectId;
    if (!clientRef.current || wsState !== 'connected' || !pid) {
      setMentionWikiPages([]);
      return;
    }
    void clientRef.current
      .rpc<WikiPageRecord[]>('knowledge-memory.wikiList', { projectId: pid })
      .then((pgs) => setMentionWikiPages(pgs))
      .catch(() => setMentionWikiPages([]));
  }, [activeProjectId, wsState]);
  const [saveTmOpen, setSaveTmOpen] = useState(false);
  const [saveTmSlug, setSaveTmSlug] = useState('');
  const [saveTmName, setSaveTmName] = useState('');
  const [saveTmRole, setSaveTmRole] = useState<TeammateRoleCategory>('developer');
  const [saveTmPrompt, setSaveTmPrompt] = useState('');
  const [saveTmBusy, setSaveTmBusy] = useState(false);
  const [worktrees, setWorktrees] = useState<WorktreeSummary[]>([]);

  // File explorer state
  const [dirSubpath, setDirSubpath] = useState('');
  const [dirEntries, setDirEntries] = useState<DirectoryEntry[]>([]);
  const [filePreview, setFilePreview] = useState<{ path: string; content: string; truncated: boolean } | null>(null);
  const [externalAttachments, setExternalAttachments] = useState<PromptAttachment[]>([]);

  // Sessions & live execution state
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [availableHarnesses, setAvailableHarnesses] = useState<HarnessOption[]>([]);
  const [events, setEvents] = useState<StreamEventMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [activeTools, setActiveTools] = useState<Array<{ toolCallId: string; toolName: string }>>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [sessionStats, setSessionStats] = useState<SessionStatsSummary | null>(null);
  const [workLedger, setWorkLedger] = useState<SessionWorkLedger | null>(null);
  const [queuedTurns, setQueuedTurns] = useState<QueuedTurnRecord[]>([]);
  const [checkpoints, setCheckpoints] = useState<SessionCheckpointRecord[]>([]);

  // Approvals, questions, audits
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [questions, setQuestions] = useState<AsyncQuestionItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Model Gateway & Provider settings
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [savedProviders, setSavedProviders] = useState<ProviderSummary[]>([]);
  const [activeEnvProvider, setActiveEnvProvider] = useState<ProviderSummary | null>(null);
  const [providerIdInput, setProviderIdInput] = useState('primary-provider');
  const [providerGroup, setProviderGroup] = useState<'all' | 'fast' | 'standard' | 'expert' | 'vision-cua'>('all');
  const [providerProtocol, setProviderProtocol] = useState<'openai-chat' | 'anthropic-messages' | 'gemini-native'>(
    'openai-chat',
  );
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerModelId, setProviderModelId] = useState('');
  const [providerApiKey, setProviderApiKey] = useState('');
  const [providerNotice, setProviderNotice] = useState('');
  const [dailyBudgetUsd, setDailyBudgetUsd] = useState('');
  const [dailyBudgetLimitMicros, setDailyBudgetLimitMicros] = useState<number | undefined>(undefined);
  const [ledger, setLedger] = useState<LedgerSummary[]>([]);

  // Diff state
  const [diffSummary, setDiffSummary] = useState<DiffSummary | null>(null);
  const [diffNotice, setDiffNotice] = useState('');

  // Stage B1: Orca multi-agent collaboration state (main-stage split + composer mode)
  const [orcaTeam, setOrcaTeam] = useState<OrcaTeamRecord | null>(null);
  const [orcaWorkers, setOrcaWorkers] = useState<OrcaWorkerRecord[]>([]);
  const [orcaSavedTeams, setOrcaSavedTeams] = useState<OrcaSavedTeamRecord[]>([]);
  const [orcaSplitOpen, setOrcaSplitOpen] = useState(false);
  const [pendingOrcaMode, setPendingOrcaMode] = useState(false);
  const [pendingOrcaSavedTeamId, setPendingOrcaSavedTeamId] = useState('');
  const [activeOrcaLeadIds, setActiveOrcaLeadIds] = useState<Record<string, boolean>>({});

  const clientRef = useRef<RakkoWsClient | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const unsubOrcaTeamRef = useRef<(() => void) | null>(null);
  const pendingEventsRef = useRef<StreamEventMessage[]>([]);
  const flushEventsRafRef = useRef<number | null>(null);
  const statsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const approvalsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(''), 2300);
  }, []);

  // Dismiss sidebar context menu on outside click
  useEffect(() => {
    if (!ctxMenu) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.rk-ctx-menu') || target?.closest('.rk-sb-row-act-btn')) return;
      setCtxMenu(null);
    };
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [ctxMenu]);

  // Clamp context menu strictly inside viewport after real DOM layout (guarantees 归档/删除 never clip on 720p)
  useLayoutEffect(() => {
    if (!ctxMenu || !ctxMenuRef.current) return;
    const rect = ctxMenuRef.current.getBoundingClientRect();
    const maxTop = Math.max(12, window.innerHeight - rect.height - 12);
    const maxLeft = Math.max(12, window.innerWidth - rect.width - 12);
    const clampedTop = Math.max(12, Math.min(ctxMenu.top, maxTop));
    const clampedLeft = Math.max(12, Math.min(ctxMenu.left, maxLeft));
    if (clampedTop !== ctxMenu.top || clampedLeft !== ctxMenu.left) {
      setCtxMenu((prev) => (prev ? { ...prev, top: clampedTop, left: clampedLeft } : null));
    }
  }, [ctxMenu]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeProject = activeProjectId ? (projects.find((p) => p.id === activeProjectId) ?? null) : null;
  const defaultWorkspaceRoot = storageOverview?.defaultProjectsDir ?? '';
  const currentWorkingDir = activeSession?.workingDir ?? activeProject?.rootPath ?? (defaultWorkspaceRoot || '.');
  const activeWorktree = activeSession?.worktreeId
    ? worktrees.find((w) => w.id === activeSession.worktreeId) ?? null
    : null;

  const getRightPanelMaxAllowed = useCallback(() => {
    const leftW = sbMini ? 64 : sbWidth;
    return Math.min(RP_MAX_WIDTH, Math.max(RP_MIN_WIDTH, window.innerWidth - leftW - 340));
  }, [sbMini, sbWidth]);

  // Clamp right panel width when window resizes
  useEffect(() => {
    const onResize = () => {
      if (rpOpen) {
        setRpWidth((prev) => Math.max(RP_MIN_WIDTH, Math.min(getRightPanelMaxAllowed(), prev)));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [rpOpen, getRightPanelMaxAllowed]);

  const loadDirectory = useCallback(
    async (rootDir: string, subdir = '') => {
      if (!clientRef.current || wsState !== 'connected') return;
      try {
        const res = await clientRef.current.rpc<{ rootDir: string; currentDir: string; entries: DirectoryEntry[] }>(
          'workspace-node.listDirectory',
          { rootDir, relSubdir: subdir },
        );
        setDirSubpath(res.currentDir);
        setDirEntries(res.entries);
      } catch {
        setDirEntries([]);
      }
    },
    [wsState],
  );

  const refreshDiff = useCallback(
    async (dirOverride?: string) => {
      if (!clientRef.current || wsState !== 'connected') return;
      setDiffNotice('');
      try {
        const diff = await clientRef.current.rpc<DiffSummary>('workspace-node.getWorktreeDiff', {
          path: dirOverride ?? currentWorkingDir,
        });
        setDiffSummary(diff);
      } catch {
        setDiffSummary(null);
      }
    },
    [wsState, currentWorkingDir],
  );

  const openRightTab = useCallback(
    (tabId: RightPanelTabId, customLabel?: string) => {
      if (tabId !== 'launcher') {
        const isApp = tabId.startsWith('app:');
        const defaultLabels: Record<Exclude<InspectorTabId, 'launcher'>, string> = {
          inbox: '审批与通知',
          gateway: '模型与账本',
          ecosystem: '记忆与生态',
          files: '文件',
          diff: '审查',
          terminal: '终端',
        };
        const label = customLabel ?? (isApp ? '托管应用' : defaultLabels[tabId as Exclude<InspectorTabId, 'launcher'>]);
        setRpOpenTabs((prev) => (prev.some((t) => t.id === tabId) ? prev : [...prev, { id: tabId, label, isApp }]));
        if (isApp) {
          setRpWidth((prev) => Math.max(prev, Math.min(480, getRightPanelMaxAllowed())));
        }
      }
      if (window.innerWidth < 1020 && !sbMini) {
        setSbMini(true);
      }
      // Full-width split menus (伙伴 / 流程 / 定时任务) have no global right sidebar; switch back to session if user explicitly opens a right tool
      setMainView((cur) => (cur === 'mates' || cur === 'flows' || cur === 'schedules' ? 'session' : cur));
      setRpActiveTab(tabId);
      setRpOpen(true);
      if (tabId === 'diff') void refreshDiff();
      if (tabId === 'files') {
        setFilePreview(null);
        void loadDirectory(currentWorkingDir, '');
      }
    },
    [currentWorkingDir, getRightPanelMaxAllowed, loadDirectory, refreshDiff, sbMini],
  );

  const closeRightTab = (tabId: Exclude<RightPanelTabId, 'launcher'>) => {
    setRpOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (rpActiveTab === tabId) {
        const fallback = next[idx] ?? next[idx - 1];
        setRpActiveTab(fallback ? fallback.id : 'launcher');
      }
      return next;
    });
  };

  const openHostedAppInSidePanel = useCallback(
    (appId: string) => {
      const ins = hostedInstalls.find((i) => i.appId === appId);
      if (!ins) {
        // Draft/uninstalled app from Pi rakko_app_forge: navigate to App Hosting workbench for permission review & install (APP-04)
        setMainView('apps');
        setAppWorkbenchTab('market');
        if (clientRef.current && wsState === 'connected') {
          void refreshMetadata(clientRef.current);
        }
        return;
      }
      const label = ins.appName ?? ins.appSlug ?? '托管应用';
      openRightTab(`app:${appId}`, label);
    },
    [hostedInstalls, openRightTab, wsState],
  );

  // Global keyboard shortcuts: Ctrl+K (Cmd Palette), Ctrl+D (Diff), Ctrl+` (Terminal)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setCmdQuery('');
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        openRightTab('diff');
      } else if ((e.metaKey || e.ctrlKey) && e.key === '`') {
        e.preventDefault();
        openRightTab('terminal');
      } else if (e.key === 'Escape') {
        setCmdOpen(false);
        setCtxMenu(null);
        setRenameModal(null);
        setSettingsProject(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openRightTab]);

  // Left Sidebar Drag-to-Resize
  const handleLeftResizerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setSbResizing(true);
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: PointerEvent) => {
      if (ev.clientX < SB_SNAP_MINI_THRESHOLD) {
        setSbMini(true);
      } else {
        setSbMini(false);
        setSbWidth(Math.max(SB_MIN_EXPANDED, Math.min(SB_MAX_WIDTH, Math.round(ev.clientX))));
      }
    };
    const onUp = () => {
      setSbResizing(false);
      document.body.style.cursor = '';
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  // Right Side Panel Drag-to-Resize
  const handleRightResizerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setRpResizing(true);
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: PointerEvent) => {
      const desired = window.innerWidth - ev.clientX;
      if (desired < RP_SNAP_CLOSE_THRESHOLD) {
        setRpOpen(false);
      } else {
        setRpOpen(true);
        setRpWidth(Math.max(RP_MIN_WIDTH, Math.min(getRightPanelMaxAllowed(), Math.round(desired))));
      }
    };
    const onUp = () => {
      setRpResizing(false);
      document.body.style.cursor = '';
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const patchSessionOrg = useCallback(
    async (
      sessionId: string,
      patch: {
        title?: string;
        projectId?: string | null;
        isPinned?: boolean;
        archivedAtMs?: number | null;
        isUnread?: boolean;
        isMuted?: boolean;
        tagColor?: SidebarTagColor | null;
      },
      toast?: string,
    ) => {
      if (!clientRef.current) return;
      const updated = await clientRef.current.rpc<SessionSummary>('session-runtime.updateSession', {
        sessionId,
        ...patch,
      });
      setSessions((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      if (patch.archivedAtMs && activeSessionIdRef.current === sessionId) {
        setActiveSessionId('');
        unsubRef.current?.();
        setEvents([]);
        setStreamingText('');
        setStreamingThinking('');
        setActiveTools([]);
        setIsStreaming(false);
      }
      if (toast) showToast(toast);
    },
    [showToast],
  );

  const patchProjectOrg = useCallback(
    async (
      projectId: string,
      patch: {
        name?: string;
        defaultDriver?: WorkspaceDriverKind;
        defaultBranch?: string;
        isPinned?: boolean;
        archivedAtMs?: number | null;
        isUnread?: boolean;
        isMuted?: boolean;
        tagColor?: SidebarTagColor | null;
      },
      toast?: string,
    ) => {
      if (!clientRef.current) return;
      const updated = await clientRef.current.rpc<ProjectSummary>('workspace-node.updateProject', {
        projectId,
        ...patch,
      });
      setProjects((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      if (toast) showToast(toast);
    },
    [showToast],
  );

  const openSessionInNewWindow = useCallback(
    (sessionId: string) => {
      const url = new URL(window.location.href);
      url.searchParams.set('session', sessionId);
      if (wsToken) url.searchParams.set('token', wsToken);
      window.open(url.toString(), '_blank', 'noopener,noreferrer');
      showToast('已在新窗口打开该会话');
    },
    [showToast, wsToken],
  );

  const handleExportSessionMarkdown = useCallback(
    async (s: SessionSummary) => {
      if (!clientRef.current) return;
      try {
        const evs = await clientRef.current.rpc<StreamEventMessage[]>('session-runtime.listEvents', {
          sessionId: s.id,
          afterSeq: 0,
          limit: 2000,
        });
        const lines: string[] = [
          `# ${s.title}`,
          '',
          `- Session ID: \`${s.id}\``,
          `- Harness: \`${s.harness}\` · Model Group: \`${s.modelGroup}\``,
          `- Working Dir: \`${s.workingDir}\``,
          `- Exported At: ${new Date().toISOString()}`,
          '',
          '---',
          '',
        ];
        for (const ev of evs) {
          const d = (ev.data ?? {}) as Record<string, unknown>;
          if (ev.topic === 'session.workspace_materialized') {
        const d = (ev.data ?? {}) as { branch?: string; workingDir?: string };
        showToast(`已按需创建独立副本 worktree${d.branch ? ` (${d.branch})` : ''}`);
        void Promise.all([
          client.rpc<SessionSummary[]>('session-runtime.listSessions', { limit: 40 }).then(setSessions),
          client.rpc<WorktreeSummary[]>('workspace-node.listWorktrees').then(setWorktrees),
        ]).catch(() => {});
      }
      if (ev.topic === 'session.event.appended') {
            if (d.role === 'user' && typeof d.prompt === 'string') {
              lines.push(`## 用户`, '', d.prompt, '');
            } else if (d.role === 'assistant' && typeof d.text === 'string') {
              lines.push(`## 助手 (${String(d.harness ?? s.harness)})`, '', d.text, '');
            } else if (d.role === 'system' && typeof d.error === 'string') {
              lines.push(`> 系统错误：${d.error}`, '');
            }
          } else if (ev.topic === 'tool.call.started') {
            lines.push(`- Tool \`${String(d.toolName ?? 'tool')}\``);
          }
        }
        const safeName = s.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 48) || s.id;
        const markdownBody = lines.join('\n');
        // C2.1: When a fixed Task Export Directory is configured in Settings -> 存储空间, write directly without overwriting
        if (storageOverview?.taskExportDir) {
          const savedRes = await clientRef.current
            .rpc<{ saved: boolean; filePath?: string }>('workspace-node.exportTaskMarkdown', {
              filename: `${safeName}.md`,
              content: markdownBody,
            })
            .catch(() => null);
          if (savedRes?.saved && savedRes.filePath) {
            showToast(`已导出 Markdown 至 ${savedRes.filePath}`);
            return;
          }
        }
        const blob = new Blob([markdownBody], { type: 'text/markdown;charset=utf-8' });
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = `${safeName}.md`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(href);
        showToast(`已导出 Markdown：${safeName}.md`);
      } catch (err) {
        showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast, storageOverview?.taskExportDir],
  );

  const scheduleCloseMiniFlyout = () => {
    if (miniFlyoutTimerRef.current) clearTimeout(miniFlyoutTimerRef.current);
    miniFlyoutTimerRef.current = setTimeout(() => setMiniFlyout(null), 280);
  };
  const cancelCloseMiniFlyout = () => {
    if (miniFlyoutTimerRef.current) {
      clearTimeout(miniFlyoutTimerRef.current);
      miniFlyoutTimerRef.current = null;
    }
  };
  const openMiniFlyoutMenu = (mode: 'projects' | 'sessions', el: HTMLElement) => {
    cancelCloseMiniFlyout();
    const r = el.getBoundingClientRect();
    const top = Math.min(Math.max(16, r.top - 18), Math.max(16, window.innerHeight - 360));
    setMiniFlyout({ mode, top, projectId: null });
  };

  const refreshApprovalsAndQuestions = async (client: RakkoWsClient) => {
    try {
      const [aprs, qs] = await Promise.all([
        client.rpc<PendingApprovalItem[]>('session-runtime.listPendingApprovals'),
        client.rpc<AsyncQuestionItem[]>('session-runtime.listPendingQuestions'),
      ]);
      setApprovals(aprs);
      setQuestions(qs);
    } catch {
      // Ignore transient errors
    }
  };

  const refreshOrcaState = useCallback(async (client: RakkoWsClient, leadSid: string) => {
    const [teamBundle, saved, allActiveTeams] = await Promise.all([
      leadSid
        ? client
            .rpc<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[] } | null>(
              'orca-coordinator.getTeamByLeadSession',
              { leadSessionId: leadSid },
            )
            .catch(() => null)
        : Promise.resolve(null),
      client.rpc<OrcaSavedTeamRecord[]>('orca-coordinator.listSavedTeams').catch(() => []),
      client.rpc<OrcaTeamRecord[]>('orca-coordinator.listTeams', { includeEnded: false }).catch(() => []),
    ]);
    const nextTeam = teamBundle?.team ?? null;
    setOrcaTeam(nextTeam);
    setOrcaWorkers(teamBundle?.workers ?? []);
    setOrcaSavedTeams(saved);
    const activeMap: Record<string, boolean> = {};
    for (const t of allActiveTeams) {
      if (t.status === 'active') activeMap[t.leadSessionId] = true;
    }
    setActiveOrcaLeadIds(activeMap);
    if (nextTeam?.status === 'active') {
      setOrcaSplitOpen(true);
    }
  }, []);

  const refreshSessionStats = async (client: RakkoWsClient, sid: string) => {
    if (!sid) {
      setSessionStats(null);
      setWorkLedger(null);
      setQueuedTurns([]);
      setCheckpoints([]);
      setOrcaTeam(null);
      setOrcaWorkers([]);
      return;
    }
    const [stats, ledgerRes, queueRes, cpRes] = await Promise.all([
      client.rpc<SessionStatsSummary>('session-runtime.getSessionStats', { sessionId: sid }).catch(() => null),
      client.rpc<SessionWorkLedger>('session-runtime.getWorkLedger', { sessionId: sid }).catch(() => null),
      client.rpc<QueuedTurnRecord[]>('session-runtime.listQueuedTurns', { sessionId: sid }).catch(() => []),
      client.rpc<SessionCheckpointRecord[]>('session-runtime.listCheckpoints', { sessionId: sid }).catch(() => []),
    ]);
    setSessionStats(stats);
    setWorkLedger(ledgerRes);
    setQueuedTurns(queueRes);
    setCheckpoints(cpRes);
    void refreshOrcaState(client, sid);
  };

  const subscribeToSession = (client: RakkoWsClient, sessionId: string) => {
    unsubRef.current?.();
    pendingEventsRef.current = [];
    if (flushEventsRafRef.current !== null) {
      cancelAnimationFrame(flushEventsRafRef.current);
      flushEventsRafRef.current = null;
    }
    if (statsRefreshTimerRef.current) {
      clearTimeout(statsRefreshTimerRef.current);
      statsRefreshTimerRef.current = null;
    }
    if (approvalsRefreshTimerRef.current) {
      clearTimeout(approvalsRefreshTimerRef.current);
      approvalsRefreshTimerRef.current = null;
    }
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    setIsStreaming(false);
    if (!sessionId) {
      setSessionStats(null);
      return;
    }

    const scheduleStatsRefresh = () => {
      if (statsRefreshTimerRef.current) clearTimeout(statsRefreshTimerRef.current);
      statsRefreshTimerRef.current = setTimeout(() => {
        statsRefreshTimerRef.current = null;
        if (activeSessionIdRef.current === sessionId && clientRef.current === client) {
          void refreshSessionStats(client, sessionId);
        }
      }, 120);
    };

    const scheduleApprovalsRefresh = () => {
      if (approvalsRefreshTimerRef.current) clearTimeout(approvalsRefreshTimerRef.current);
      approvalsRefreshTimerRef.current = setTimeout(() => {
        approvalsRefreshTimerRef.current = null;
        if (clientRef.current === client) {
          void refreshApprovalsAndQuestions(client);
        }
      }, 120);
    };

    const enqueueCanonicalEvent = (ev: StreamEventMessage) => {
      pendingEventsRef.current.push(ev);
      if (flushEventsRafRef.current === null) {
        flushEventsRafRef.current = requestAnimationFrame(() => {
          flushEventsRafRef.current = null;
          const batch = pendingEventsRef.current;
          if (batch.length === 0) return;
          pendingEventsRef.current = [];
          setEvents((prev) => (prev.length === 0 ? batch : [...prev, ...batch]));
        });
      }
    };

    void client
      .rpc<LiveRunState>('session-runtime.getSessionRunState', { sessionId })
      .then((run) => {
        if (run.running) {
          setIsStreaming(true);
          setStreamingText(run.streamingText);
          setStreamingThinking(run.streamingThinking);
          setActiveTools(run.activeTools.map((t) => ({ toolCallId: t.toolCallId, toolName: t.toolName })));
        }
      })
      .catch(() => {});
    void refreshSessionStats(client, sessionId);

    unsubRef.current = client.subscribeSession(sessionId, 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as {
          kind?: string;
          type?: string;
          text?: string;
          toolCallId?: string;
          toolName?: string;
        };
        if (chunk.type === 'turn.started') {
          setIsStreaming(true);
          setStreamingText('');
          setStreamingThinking('');
          setActiveTools([]);
        } else if ((chunk.kind === 'text_delta' || chunk.type === 'assistant.text.delta') && chunk.text) {
          setIsStreaming(true);
          setStreamingText((prev) => prev + chunk.text);
        } else if ((chunk.kind === 'thinking_delta' || chunk.type === 'assistant.thinking.delta') && chunk.text) {
          setIsStreaming(true);
          setStreamingThinking((prev) => prev + chunk.text);
        } else if (chunk.type === 'tool.call.started' && chunk.toolName) {
          setActiveTools((prev) => [...prev, { toolCallId: chunk.toolCallId ?? '', toolName: chunk.toolName! }]);
        } else if (chunk.type === 'tool.call.completed') {
          setActiveTools((prev) => prev.filter((t) => t.toolCallId !== chunk.toolCallId));
          if (
            chunk.toolName === 'start_team' ||
            chunk.toolName === 'create_workers' ||
            chunk.toolName === 'send_to_worker' ||
            chunk.toolName === 'archive_worker' ||
            chunk.toolName === 'end_team'
          ) {
            scheduleStatsRefresh();
          }
        } else if (chunk.type === 'turn.completed' || chunk.type === 'turn.interrupted' || chunk.type === 'turn.failed') {
          setIsStreaming(false);
          setStreamingText('');
          setStreamingThinking('');
          setActiveTools([]);
        }
        return;
      }

      if (ev.topic === 'turn.queue.updated') {
        const payload = ev.data as { items?: QueuedTurnRecord[] };
        if (Array.isArray(payload?.items)) {
          setQueuedTurns(payload.items);
        }
        return;
      }

      if (
        ev.topic === 'approval.requested' ||
        ev.topic === 'approval.resolved' ||
        ev.topic === 'question.async.created' ||
        ev.topic === 'question.async.answered'
      ) {
        scheduleApprovalsRefresh();
      }
      if (ev.topic === 'session.workspace_materialized') {
        const d = (ev.data ?? {}) as { branch?: string; workingDir?: string };
        showToast(`已按需创建独立副本 worktree${d.branch ? ` (${d.branch})` : ''}`);
        void Promise.all([
          client.rpc<SessionSummary[]>('session-runtime.listSessions', { limit: 40 }).then(setSessions),
          client.rpc<WorktreeSummary[]>('workspace-node.listWorktrees').then(setWorktrees),
        ]).catch(() => {});
      }
      if (ev.topic === 'session.event.appended') {
        setStreamingText('');
        setStreamingThinking('');
        scheduleStatsRefresh();
      }
      enqueueCanonicalEvent(ev);
    });
  };

  const refreshMetadata = async (client: RakkoWsClient) => {
    const [
      r,
      l,
      h,
      s,
      aprs,
      qs,
      provList,
      activeProv,
      projs,
      wts,
      audits,
      appCfg,
      appInstalls,
      ctxInfo,
      drvCaps,
      storageInfo,
    ] = await Promise.all([
      client.rpc<RouteSummary[]>('model-gateway.listRoutes'),
      client.rpc<LedgerSummary[]>('model-gateway.queryUsageLedger', { limit: 30 }),
      client.rpc<HarnessOption[]>('session-runtime.listAvailableHarnesses'),
      client.rpc<SessionSummary[]>('session-runtime.listSessions', { limit: 40 }),
      client.rpc<PendingApprovalItem[]>('session-runtime.listPendingApprovals'),
      client.rpc<AsyncQuestionItem[]>('session-runtime.listPendingQuestions'),
      client.rpc<ProviderSummary[]>('model-gateway.listProviderConfigs'),
      client.rpc<ProviderSummary | null>('model-gateway.getActiveProviderSummary'),
      client.rpc<ProjectSummary[]>('workspace-node.listProjects'),
      client.rpc<WorktreeSummary[]>('workspace-node.listWorktrees'),
      client.rpc<AuditLogEntry[]>('identity-team.listAuditLogs', { limit: 25 }),
      client.rpc<{ sandboxOrigin: string }>('app-hosting.getRuntimeConfig').catch(() => ({ sandboxOrigin: '' })),
      client.rpc<HostedAppInstallSummary[]>('app-hosting.listInstalls').catch(() => []),
      client.rpc<{ workspaceId: string }>('identity-team.resolveContext').catch(() => null),
      client.rpc<WorkspaceDriverCapability[]>('workspace-node.getDriverCapabilities').catch(() => []),
      client.rpc<WorkspaceStorageOverview>('workspace-node.getStorageOverview').catch(() => null),
    ]);
    setRoutes(r);
    setLedger(l);
    setAvailableHarnesses(h);
    setSessions(s);
    setApprovals(aprs);
    setQuestions(qs);
    setSavedProviders(provList);
    setActiveEnvProvider(activeProv);
    setProjects(projs);
    setWorktrees(wts);
    setAuditLogs(audits);
    setDriverCapabilities(drvCaps);
    if (storageInfo) setStorageOverview(storageInfo);
    void refreshOrcaState(client, activeSessionIdRef.current);
    void Promise.all([
      client.rpc<WorkflowRunRecord[]>('workflow-orchestrator.listRuns', { limit: 20 }).catch(() => []),
      client.rpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', {}).catch(() => []),
      client.rpc<TeammateRecord[]>('identity-team.listTeammates').catch(() => []),
    ]).then(([runList, wfList, tmList]) => {
      const waiting = runList.filter((r) => r.status === 'waiting_human');
      setWaitingWfRuns(waiting);
      setRecentWfRuns(runList);
      setMentionWorkflows(wfList);
      setMentionTeammates(tmList);
    });
    if (!initialDeepLinkDoneRef.current && INITIAL_URL_SESSION_ID) {
      initialDeepLinkDoneRef.current = true;
      const target = s.find((x) => x.id === INITIAL_URL_SESSION_ID);
      if (target) {
        setMainView('session');
        setActiveSessionId(target.id);
        subscribeToSession(client, target.id);
        if (target.isUnread) {
          void client
            .rpc<SessionSummary>('session-runtime.updateSession', { sessionId: target.id, isUnread: false })
            .then((u) => setSessions((prev) => prev.map((x) => (x.id === u.id ? u : x))))
            .catch(() => {});
        }
      }
    }
    if (appCfg.sandboxOrigin) setSandboxOrigin(appCfg.sandboxOrigin);
    setHostedInstalls(appInstalls);
    if (activeProv) {
      setProviderBaseUrl((prev) => prev || activeProv.baseUrl);
      setProviderModelId((prev) => prev || activeProv.modelId);
    }
    if (ctxInfo?.workspaceId) {
      const day = new Date().toISOString().slice(0, 10);
      const budget = await client
        .rpc<BudgetRecord | null>('model-gateway.getBudgetStatus', {
          scopeKind: 'workspace',
          scopeId: ctxInfo.workspaceId,
          periodKey: day,
        })
        .catch(() => null);
      if (budget && budget.limitMicros > 0) {
        setDailyBudgetLimitMicros(budget.limitMicros);
      }
    }
  };

  const connectWith = (url: string, token: string, opts?: { skipSessionStorage?: boolean }) => {
    unsubRef.current?.();
    clientRef.current?.close();
    if (!token.trim()) return;
    if (!opts?.skipSessionStorage) {
      try {
        sessionStorage.setItem('rakko_solo_token', token.trim());
      } catch {
        // Ignore
      }
    }
    const client = new RakkoWsClient({
      url,
      token: token.trim(),
      onStateChange: setWsState,
    });
    clientRef.current = client;
    if (activeSessionId) {
      subscribeToSession(client, activeSessionId);
    }
    client
      .connect()
      .then(() => refreshMetadata(client))
      .catch(() => {});
  };

  const handleSwitchDesktopProfile = useCallback(
    async (profileId: string) => {
      if (!desktopBridge) return;
      try {
        const next = await desktopBridge.switchProfile(profileId);
        setDesktopBoot(next);
        setWsUrl(next.activeProfile.wsUrl);
        setWsToken(next.activeToken);
        setActiveSessionId('');
        setActiveProjectId('');
        setEvents([]);
        setStreamingText('');
        setStreamingThinking('');
        setAvatarMenuPos(null);
        if (next.activeToken) {
          connectWith(next.activeProfile.wsUrl, next.activeToken, { skipSessionStorage: true });
          showToast(`已切换至「${next.activeProfile.name}」(${next.activeProfile.kind === 'local_solo' ? '本机 Solo' : '云端团队'})`);
        } else {
          clientRef.current?.close();
          setWsState('disconnected');
          showToast(`已切换至「${next.activeProfile.name}」，请先在通用设置中填写团队访问令牌`);
        }
      } catch (err) {
        showToast(`切换失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [desktopBridge],
  );

  useEffect(() => {
    let cancelled = false;
    if (desktopBridge) {
      void desktopBridge
        .getBootstrap()
        .then((boot) => {
          if (cancelled) return;
          setDesktopBoot(boot);
          setWsUrl(boot.activeProfile.wsUrl);
          setWsToken(boot.activeToken);
          if (boot.activeToken) {
            connectWith(boot.activeProfile.wsUrl, boot.activeToken, { skipSessionStorage: true });
          }
        })
        .catch(() => {});
    } else if (wsToken) {
      connectWith(wsUrl, wsToken);
    }
    return () => {
      cancelled = true;
      if (flushEventsRafRef.current !== null) cancelAnimationFrame(flushEventsRafRef.current);
      if (statsRefreshTimerRef.current) clearTimeout(statsRefreshTimerRef.current);
      if (approvalsRefreshTimerRef.current) clearTimeout(approvalsRefreshTimerRef.current);
      unsubRef.current?.();
      unsubOrcaTeamRef.current?.();
      clientRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to realtime Orca team stream events whenever an active team is bound to the current session
  useEffect(() => {
    unsubOrcaTeamRef.current?.();
    unsubOrcaTeamRef.current = null;
    const client = clientRef.current;
    if (!client || wsState !== 'connected' || !orcaTeam || orcaTeam.status !== 'active') return;
    const leadSid = activeSessionId;
    unsubOrcaTeamRef.current = client.subscribeOrcaTeam(orcaTeam.id, () => {
      void refreshOrcaState(client, leadSid);
    });
    return () => {
      unsubOrcaTeamRef.current?.();
      unsubOrcaTeamRef.current = null;
    };
  }, [wsState, orcaTeam?.id, orcaTeam?.status, activeSessionId, refreshOrcaState]);

  const inboxItems: AttentionInboxItem[] = useMemo(() => {
    const items: AttentionInboxItem[] = [];
    for (const a of approvals) {
      items.push({
        id: a.id,
        priority: 'P0',
        kind: 'tool_approval',
        title: `高危操作审批：${a.toolName} (${a.reason})`,
        sourceModule: 'session-runtime',
        targetRoute: `/tasks/${a.sessionId}`,
        createdAtMs: Date.now(),
      });
    }
    for (const w of orcaWorkers) {
      if (w.status === 'error') {
        items.push({
          id: `orca_err_${w.id}`,
          priority: 'P1',
          kind: 'worker_error',
          title: `Orca Worker 异常：${w.label} (${w.lastError ?? '执行失败'})`,
          sourceModule: 'orca-coordinator',
          targetRoute: `/orca/${w.teamId}`,
          createdAtMs: w.updatedAtMs,
        });
      }
    }
    for (const wr of waitingWfRuns) {
      items.push({
        id: `wf_gate_${wr.id}`,
        priority: 'P1',
        kind: 'workflow_human_gate',
        title: `SOP 人工审阅关卡：${wr.workflowSlug} (${wr.pendingGateNodeId ?? '待确认'})`,
        sourceModule: 'workflow-orchestrator',
        targetRoute: `/workflows/runs/${wr.id}`,
        createdAtMs: wr.updatedAtMs,
      });
    }
    for (const q of questions) {
      items.push({
        id: q.id,
        priority: 'P2',
        kind: 'async_question',
        title: `等待回复：${q.prompt}`,
        sourceModule: 'session-runtime',
        targetRoute: `/tasks/${q.sessionId}`,
        createdAtMs: Date.now(),
      });
    }
    const prioOrder: Record<AttentionInboxItem['priority'], number> = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
    return items.sort((x, y) => prioOrder[x.priority] - prioOrder[y.priority]);
  }, [approvals, orcaWorkers, waitingWfRuns, questions]);

  const bridge: HostShellBridge = useMemo(
    () => ({
      navigate: () => {},
      getTheme: () => theme,
      setTheme: (next) => setTheme(next),
      openRightSidebar: (tabId) => {
        if (tabId === 'orca') {
          setOrcaSplitOpen(true);
          return;
        }
        if (
          tabId === 'inbox' ||
          tabId === 'gateway' ||
          tabId === 'ecosystem' ||
          tabId === 'files' ||
          tabId === 'diff' ||
          tabId === 'terminal'
        ) {
          openRightTab(tabId);
        }
      },
      closeRightSidebar: () => setRpOpen(false),
      rpcCall: async <T,>(method: string, params?: unknown, idempotencyKey?: string) => {
        if (!clientRef.current) throw new Error('Daemon not connected');
        return clientRef.current.rpc<T>(method, params, idempotencyKey);
      },
      subscribeSession: (sid, afterSeq, onEv) => {
        if (!clientRef.current) return () => {};
        return clientRef.current.subscribeSession(sid, afterSeq, onEv);
      },
      getAttentionInbox: () => inboxItems,
    }),
    [theme, inboxItems, openRightTab],
  );

  const handleCreateTask = (keepProject = false) => {
    setNewProjectDraftMode(false);
    setDraftProjectDir('');
    if (!keepProject) {
      setActiveProjectId('');
      setGitInspection(null);
      setSelectedBaseRef('');
    }
    setMainView('session');
    setActiveSessionId('');
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    setIsStreaming(false);
    setSessionStats(null);
    setWorkLedger(null);
    setQueuedTurns([]);
    setCheckpoints([]);
    setOrcaTeam(null);
    setOrcaWorkers([]);
    setOrcaSplitOpen(false);
  };

  // Inspect Git branches / existing worktrees & resolve Worktree policy when selecting a project or drafting a new project
  useEffect(() => {
    if (!clientRef.current || wsState !== 'connected' || activeSessionId) return;
    const targetProjectId = activeProject?.id;
    const targetDir = activeProject?.rootPath || (newProjectDraftMode ? draftProjectDir.trim() : '');
    let cancelled = false;

    const loadPolicyAndGit = async () => {
      try {
        const policy = await clientRef.current!.rpc<WorktreePolicyState>('workspace-node.getWorktreePolicy', {
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
        });
        if (!cancelled) setWorktreePolicyState(policy);

        if (!targetProjectId && !targetDir) {
          if (!cancelled) {
            setGitInspection(null);
            setSelectedBaseRef(policy.defaultBaseRef ?? '');
          }
          return;
        }

        if (!cancelled) setGitInspectLoading(true);
        const insp = await clientRef.current!.rpc<GitWorkspaceInspection>('workspace-node.inspectGitWorkspace', {
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
          ...(targetDir ? { workingDir: targetDir } : {}),
        });
        if (cancelled) return;
        setGitInspection(insp);
        const preferredRef =
          policy.defaultBaseRef ||
          insp.defaultRemoteRef ||
          insp.currentBranch ||
          activeProject?.defaultBranch ||
          '';
        setSelectedBaseRef(preferredRef);
      } catch {
        if (!cancelled) setGitInspection(null);
      } finally {
        if (!cancelled) setGitInspectLoading(false);
      }
    };

    void loadPolicyAndGit();
    return () => {
      cancelled = true;
    };
  }, [wsState, activeSessionId, activeProject?.id, activeProject?.rootPath, activeProject?.defaultBranch, newProjectDraftMode, draftProjectDir]);

  const handleFetchGitRemote = useCallback(async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    const targetProjectId = activeProject?.id;
    const targetDir = activeProject?.rootPath || (newProjectDraftMode ? draftProjectDir.trim() : '');
    if (!targetProjectId && !targetDir) return;
    setGitFetching(true);
    try {
      const res = await clientRef.current.rpc<{
        ok: boolean;
        error?: string;
        inspection: GitWorkspaceInspection;
      }>('workspace-node.fetchGitRemote', {
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        ...(targetDir ? { workingDir: targetDir } : {}),
      });
      const insp = res.inspection;
      setGitInspection(insp);
      if (insp.defaultRemoteRef && !selectedBaseRef) {
        setSelectedBaseRef(insp.defaultRemoteRef);
      }
      if (!res.ok) {
        showToast(`检查更新未完成：${res.error ?? '请检查远程连接'}`);
      } else {
        showToast(
          insp.syncStatus === 'behind'
            ? `已同步远程：当前本地落后 ${insp.behindCount} 个提交`
            : '已检查云端最新分支状态',
        );
      }
    } catch (err) {
      showToast(`检查更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGitFetching(false);
    }
  }, [wsState, activeProject?.id, activeProject?.rootPath, newProjectDraftMode, draftProjectDir, selectedBaseRef, showToast]);

  const handleChangeWorktreePolicy = useCallback(
    async (patch: {
      globalDefault?: WorktreeCreationPolicy;
      projectOverride?: WorktreeCreationPolicy | null;
      defaultBaseRef?: string | null;
    }) => {
      if (!clientRef.current || wsState !== 'connected') return;
      try {
        const next = await clientRef.current.rpc<WorktreePolicyState>('workspace-node.setWorktreePolicy', {
          ...(activeProject?.id ? { projectId: activeProject.id } : {}),
          ...(patch.globalDefault !== undefined ? { globalDefault: patch.globalDefault } : {}),
          ...(patch.projectOverride !== undefined ? { projectOverride: patch.projectOverride } : {}),
          ...(patch.defaultBaseRef !== undefined ? { defaultBaseRef: patch.defaultBaseRef } : {}),
        });
        setWorktreePolicyState(next);
        if (activeProject?.id && (patch.projectOverride !== undefined || patch.defaultBaseRef !== undefined)) {
          setProjects((prev) =>
            prev.map((p) => {
              if (p.id !== activeProject.id) return p;
              const copy = { ...p };
              if (patch.projectOverride !== undefined) {
                if (patch.projectOverride === null) {
                  delete copy.worktreePolicyOverride;
                } else {
                  copy.worktreePolicyOverride = patch.projectOverride;
                }
              }
              if (patch.defaultBaseRef !== undefined) {
                if (patch.defaultBaseRef === null) {
                  delete copy.defaultBaseRef;
                } else {
                  copy.defaultBaseRef = patch.defaultBaseRef;
                }
              }
              return copy;
            }),
          );
        }
      } catch (err) {
        showToast(`保存工作区策略失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [wsState, activeProject?.id, showToast],
  );

  const handleSelectSession = (sid: string) => {
    setMainView('session');
    setActiveSessionId(sid);
    setMiniFlyout(null);
    setOrcaSplitOpen(Boolean(activeOrcaLeadIds[sid]));
    const target = sessions.find((x) => x.id === sid);
    if (target) {
      const matchedProj = projects.find((p) => !p.archivedAtMs && sessionMatchesProject(target, p));
      setActiveProjectId(matchedProj ? matchedProj.id : '');
    }
    if (target?.isUnread) {
      void patchSessionOrg(sid, { isUnread: false });
    }
    if (clientRef.current && wsState === 'connected') {
      subscribeToSession(clientRef.current, sid);
    }
  };

  const handleRenameSubmit = async () => {
    if (!renameModal || !renameModal.value.trim()) return;
    const next = renameModal.value.trim();
    if (renameModal.kind === 'session') {
      await patchSessionOrg(renameModal.id, { title: next }, '已重命名会话');
    } else {
      await patchProjectOrg(renameModal.id, { name: next }, '已重命名项目');
    }
    setRenameModal(null);
  };

  const handleDeleteSession = async (s: SessionSummary) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('session-runtime.deleteSession', { sessionId: s.id });
    setSessions((prev) => prev.filter((x) => x.id !== s.id));
    if (activeSessionId === s.id) handleCreateTask();
    showToast(`已删除会话「${s.title}」`);
  };

  const handleCreateProjectFromWizard = async (preferredMode: 'workflow' | 'orca') => {
    if (!clientRef.current || wsState !== 'connected') return;
    setWizardBusy(true);
    try {
      const trimmedName = newProjectName.trim();
      let proj: ProjectSummary;
      if (newProjectTab === 'git_repo') {
        const repoUrl = newProjectRepoUrl.trim();
        if (!repoUrl) {
          showToast('请先填写 Git 仓库地址');
          setWizardStep(1);
          return;
        }
        proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', {
          ...(trimmedName ? { name: trimmedName } : {}),
          sourceKind: 'git_repo',
          repoUrl,
          defaultBranch: newProjectBranch.trim() || 'main',
          defaultDriver: newProjectDriver,
          preferredMode,
          deploymentTarget: newProjectDeployment,
        });
      } else {
        const p = newProjectPath.trim();
        const isExplicitDir = Boolean(p && p !== '.');
        proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', {
          ...(trimmedName ? { name: trimmedName } : {}),
          sourceKind: 'local_dir',
          ...(isExplicitDir ? { rootPath: p } : { createUnderDefaultRoot: true }),
          ...(newProjectRepoUrl.trim() ? { repoUrl: newProjectRepoUrl.trim() } : {}),
          ...(newProjectBranch.trim() ? { defaultBranch: newProjectBranch.trim() } : {}),
          defaultDriver: newProjectDriver,
          preferredMode,
          deploymentTarget: newProjectDeployment,
        });
      }
      // Automatically initialize the shared Project LLM Wiki index so all agents share one living KB
      await clientRef.current
        .rpc('knowledge-memory.wikiEnsureIndex', { projectId: proj.id, projectName: proj.name })
        .catch(() => {});

      // Auto-create the single Project Control Session that manages all SOP runs & node telemetry for this project
      const controlSes = await clientRef.current
        .rpc<SessionSummary>('session-runtime.createSession', {
          title: `${proj.name} · 项目主控`,
          harness: 'pi',
          modelGroup: routes[0]?.group ?? 'standard',
          workingDir: proj.rootPath || '.',
          permissionMode: 'workspace-write',
          projectId: proj.id,
          sessionKind: 'project_control',
        })
        .catch(() => null);
      if (controlSes) {
        setSessions((prev) => [controlSes, ...prev.filter((x) => x.id !== controlSes.id)]);
        setActiveSessionId(controlSes.id);
      }

      setProjects((prev) => [proj, ...prev.filter((x) => x.id !== proj.id)]);
      setActiveProjectId(proj.id);
      setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: true }));
      setNewProjectName('');
      setNewProjectPath('');
      setNewProjectRepoUrl('');
      setNewProjectBranch('main');
      setNewProjectDeployment('local');
      setWizardStep(1);
      setAddingProject(false);

      if (preferredMode === 'workflow') {
        setWorkflowWorkbenchTab('designer');
        setMainView('flows');
        showToast(`已创建项目「${proj.name}」，已就绪项目主控会话与 LLM Wiki`);
      } else {
        setMainView('session');
        setPendingOrcaMode(true);
        showToast(`已创建项目「${proj.name}」并开启 Orca 协同模式，直接输入目标即可启动`);
      }
    } catch (err) {
      window.alert(`创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWizardBusy(false);
    }
  };

  const handleSaveSessionAsTeammate = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    const slug = saveTmSlug.trim();
    const displayName = saveTmName.trim();
    if (!slug || !displayName) return;
    setSaveTmBusy(true);
    try {
      const saved = await clientRef.current.rpc<TeammateRecord>('identity-team.upsertTeammate', {
        slug,
        displayName,
        kind: 'ai',
        roleCategory: saveTmRole,
        personaPrompt: saveTmPrompt.trim(),
        defaultHarness: activeSession?.harness ?? 'pi',
        modelPolicy: {
          primaryRoute: activeSession?.modelGroup ?? routes[0]?.group ?? 'standard',
          fallbackRoutes: ['fast'],
        },
        permissionMode: activeSession?.permissionMode ?? 'workspace-write',
        worktreeMode: 'isolated_worktree',
        ...(activeProject?.id ? { bindProjectId: activeProject.id } : {}),
      });
      setSaveTmOpen(false);
      setSaveTmSlug('');
      setSaveTmName('');
      setSaveTmPrompt('');
      showToast(`已沉淀 AI 伙伴「${saved.displayName}」(@${saved.slug})，所有项目 SOP 画布均可优先复用`);
    } catch (err) {
      showToast(`保存伙伴失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaveTmBusy(false);
    }
  };

  const handleExportProjectBundle = async () => {
    if (!clientRef.current || !activeProject) return;
    try {
      const [wfs, projTms, wikiPages, assets] = await Promise.all([
        clientRef.current
          .rpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', { projectId: activeProject.id })
          .catch(() => []),
        clientRef.current
          .rpc<Array<{ teammate: TeammateRecord }>>('identity-team.listProjectTeammates', { projectId: activeProject.id })
          .catch(() => []),
        clientRef.current.rpc<WikiPageRecord[]>('knowledge-memory.wikiList', { projectId: activeProject.id }).catch(() => []),
        clientRef.current
          .rpc<ProjectAssetRecord[]>('knowledge-memory.assetList', { projectId: activeProject.id, limit: 200 })
          .catch(() => []),
      ]);
      const bundle = {
        format: 'rakko.project-bundle/v1',
        exportedAt: new Date().toISOString(),
        project: {
          name: activeProject.name,
          sourceKind: activeProject.sourceKind,
          repoUrl: activeProject.repoUrl,
          defaultBranch: activeProject.defaultBranch,
          defaultDriver: activeProject.defaultDriver,
          preferredMode: activeProject.preferredMode,
          deploymentTarget: activeProject.deploymentTarget ?? 'local',
        },
        teammates: projTms.map(({ teammate }) => ({
          slug: teammate.slug,
          displayName: teammate.displayName,
          kind: teammate.kind,
          roleCategory: teammate.roleCategory,
          personaPrompt: teammate.personaPrompt,
          defaultHarness: teammate.defaultHarness,
          modelPolicy: teammate.modelPolicy,
          permissionMode: teammate.permissionMode,
          worktreeMode: teammate.worktreeMode,
          boundSkills: teammate.boundSkills,
          wikiWritePaths: teammate.wikiWritePaths,
          humanProfile: teammate.humanProfile,
        })),
        workflows: wfs.map((w) => ({
          slug: w.slug,
          name: w.name,
          version: w.version,
          status: w.status,
          verified: Boolean(w.lastVerifiedRunId),
          definition: w.definition,
        })),
        wiki: wikiPages.map((p) => ({
          path: p.path,
          title: p.title,
          summary: p.summary,
          content: p.content,
          links: p.links,
          sourceAssetUris: p.sourceAssetUris,
        })),
        rawAssets: assets.map((a) => ({
          id: a.id,
          uri: a.uri,
          name: a.name,
          kind: a.kind,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          sha256: a.sha256,
        })),
      };
      const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${activeProject.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')}-rakko-bundle.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`已导出「${activeProject.name}」可移植项目包（含伙伴/流程/Wiki，支持后续一键上云）`);
    } catch (err) {
      showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('workspace-node.removeProject', { projectId });
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    if (activeProjectId === projectId) setActiveProjectId('');
  };

  const startOrcaTeamForSession = async (opts: {
    leadSessionId: string;
    title: string;
    workingDir: string;
    projectId?: string;
    isGit: boolean;
    permissionMode: PermissionMode;
    modelGroup: string;
    savedTeamId?: string;
  }) => {
    if (!clientRef.current) return;
    const started = await clientRef.current.rpc<{ team: OrcaTeamRecord; workers: OrcaWorkerRecord[] }>(
      'orca-coordinator.startTeam',
      {
        leadSessionId: opts.leadSessionId,
        title: opts.title.slice(0, 48) || 'Orca 协同小队',
        workingDir: opts.workingDir,
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        ...(opts.savedTeamId ? { savedTeamId: opts.savedTeamId } : {}),
        defaultPermissionMode: opts.permissionMode,
      },
    );
    if (!opts.savedTeamId && started.workers.length === 0) {
      const wtMode = opts.isGit ? 'isolated_worktree' : 'shared_root';
      await clientRef.current.rpc('orca-coordinator.createWorkers', {
        teamId: started.team.id,
        workers: [
          { role: 'developer', label: 'dev-pi', harness: 'pi', modelGroup: opts.modelGroup, worktreeMode: wtMode },
          { role: 'reviewer', label: 'review-pi', harness: 'pi', modelGroup: opts.modelGroup, worktreeMode: wtMode },
        ],
      });
    }
    setOrcaSplitOpen(true);
    await refreshOrcaState(clientRef.current, opts.leadSessionId);
  };

  const openProjectSettingsModal = async (proj: ProjectSummary) => {
    setProjEditName(proj.name);
    setProjEditRepoUrl(proj.repoUrl ?? '');
    setProjEditBranch(proj.defaultBranch ?? 'main');
    setProjEditDeployment(proj.deploymentTarget ?? 'local');
    setProjEditDriver(proj.defaultDriver ?? 'local_worktree');
    setProjectSettingsOpen(true);
    if (clientRef.current && wsState === 'connected') {
      const [bindings, allWfs] = await Promise.all([
        clientRef.current
          .rpc<Array<{ binding: { workflowId: string } }>>('workflow-orchestrator.listProjectWorkflowBindings', {
            projectId: proj.id,
          })
          .catch(() => []),
        clientRef.current.rpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', {}).catch(() => []),
      ]);
      setProjBoundWorkflowIds(bindings.map((b) => b.binding.workflowId));
      setMentionWorkflows(allWfs);
    }
  };

  const handleSaveProjectSettings = async () => {
    if (!clientRef.current || !activeProject) return;
    setProjSettingsBusy(true);
    try {
      const updated = await clientRef.current.rpc<ProjectSummary>('workspace-node.updateProject', {
        projectId: activeProject.id,
        name: projEditName.trim() || activeProject.name,
        repoUrl: projEditRepoUrl.trim() ? projEditRepoUrl.trim() : null,
        defaultBranch: projEditBranch.trim() || 'main',
        deploymentTarget: projEditDeployment,
        defaultDriver: projEditDriver,
      });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setProjectSettingsOpen(false);
      showToast(`已保存项目「${updated.name}」配置`);
    } catch (err) {
      showToast(`保存项目配置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProjSettingsBusy(false);
    }
  };

  const handleConfirmArchiveProject = async () => {
    if (!clientRef.current || !archiveProjectTarget) return;
    setArchiveBusy(true);
    try {
      let archiveNote = '';
      if (archiveCreateL5Snapshot) {
        const res = await clientRef.current
          .rpc<{ archivePagePath: string; snapshotId: string }>('knowledge-memory.wikiArchiveProject', {
            projectId: archiveProjectTarget.id,
            projectName: archiveProjectTarget.name,
            ...(archiveSummaryNote.trim() ? { summaryNote: archiveSummaryNote.trim() } : {}),
          })
          .catch(() => null);
        if (res) {
          archiveNote = `（已沉淀 ${res.archivePagePath} · 快照 ${res.snapshotId.slice(-6)}）`;
        }
      }
      await patchProjectOrg(
        archiveProjectTarget.id,
        { archivedAtMs: Date.now() },
        `已归档项目「${archiveProjectTarget.name}」${archiveNote}`,
      );
      setArchiveProjectTarget(null);
      setArchiveSummaryNote('');
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleSendPrompt = async (opts: {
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
  }) => {
    if (!clientRef.current || wsState !== 'connected') return;

    let effectiveProject: ProjectSummary | undefined = activeProject ?? undefined;
    let targetSessionId = activeSession?.id ?? '';

    // B2.7-3 / C2-01: Dialog-first New Project — auto-create under Default Projects Dir if no explicit folder chosen
    if (newProjectDraftMode) {
      try {
        const rawRoot = opts.workingDir?.trim() ?? '';
        const isExplicitDir = Boolean(rawRoot && rawRoot !== '.' && rawRoot !== defaultWorkspaceRoot);
        const derivedName =
          newProjectName.trim() ||
          opts.prompt
            .replace(/^@[a-z0-9-]+\s*/i, '')
            .trim()
            .slice(0, 24) ||
          (isExplicitDir ? rawRoot.split(/[\\/]/).filter(Boolean).pop() : '') ||
          '新项目';
        const proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', {
          name: derivedName,
          sourceKind: 'local_dir',
          ...(isExplicitDir ? { rootPath: rawRoot } : { createUnderDefaultRoot: true }),
          defaultDriver: opts.workspaceDriver ?? 'local_worktree',
          preferredMode: 'workflow',
          deploymentTarget: newProjectDeployment,
        });
        await clientRef.current
          .rpc('knowledge-memory.wikiEnsureIndex', { projectId: proj.id, projectName: proj.name })
          .catch(() => {});

        const chosenPolicy: WorktreeCreationPolicy =
          opts.worktreePolicy ?? (opts.useWorktree ? 'eager' : worktreePolicyState.globalDefault);
        if (chosenPolicy !== worktreePolicyState.globalDefault || opts.baseRef) {
          await clientRef.current
            .rpc('workspace-node.setWorktreePolicy', {
              projectId: proj.id,
              ...(chosenPolicy !== worktreePolicyState.globalDefault ? { projectOverride: chosenPolicy } : {}),
              ...(opts.baseRef ? { defaultBaseRef: opts.baseRef } : {}),
            })
            .catch(() => {});
        }

        let ctrlWorkingDir = proj.rootPath || '.';
        let ctrlDriver: WorkspaceDriverKind = opts.workspaceDriver ?? proj.defaultDriver ?? 'local_worktree';
        let ctrlWorktreeId: string | undefined;
        let ctrlSandboxContainerId: string | undefined;
        let ctrlSandboxAgentDir: string | undefined;
        if (chosenPolicy === 'eager' || ctrlDriver === 'docker_sandbox') {
          const prepared = await clientRef.current
            .rpc<{
              workingDir: string;
              driver: WorkspaceDriverKind;
              worktreeId?: string;
              containerId?: string;
              containerAgentDir?: string;
            }>('workspace-node.prepareWorkspaceRun', {
              projectId: proj.id,
              workingDir: ctrlWorkingDir,
              driver: ctrlDriver,
              useWorktree: chosenPolicy === 'eager',
              ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
              workerLabel: opts.harness,
            })
            .catch(() => null);
          if (prepared) {
            ctrlWorkingDir = prepared.workingDir;
            ctrlDriver = prepared.driver;
            ctrlWorktreeId = prepared.worktreeId;
            ctrlSandboxContainerId = prepared.containerId;
            ctrlSandboxAgentDir = prepared.containerAgentDir;
            if (prepared.worktreeId) {
              const wts = await clientRef.current.rpc<WorktreeSummary[]>('workspace-node.listWorktrees');
              setWorktrees(wts);
            }
          }
        }

        const ctrl = await clientRef.current
          .rpc<SessionSummary>('session-runtime.createSession', {
            title: `${proj.name} · 项目主控`,
            harness: opts.harness,
            modelGroup: opts.modelGroup,
            ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
            workspaceDriver: ctrlDriver,
            ...(ctrlSandboxContainerId ? { sandboxContainerId: ctrlSandboxContainerId } : {}),
            ...(ctrlSandboxAgentDir ? { sandboxAgentDir: ctrlSandboxAgentDir } : {}),
            workingDir: ctrlWorkingDir,
            ...(ctrlWorktreeId ? { worktreeId: ctrlWorktreeId } : {}),
            worktreePolicy: chosenPolicy,
            ...(chosenPolicy === 'on_demand' && !ctrlWorktreeId && opts.baseRef
              ? { pendingWorktreeBaseRef: opts.baseRef }
              : {}),
            permissionMode: opts.permissionMode,
            projectId: proj.id,
            sessionKind: 'project_control',
          })
          .catch(() => null);
        setProjects((prev) => [proj, ...prev.filter((x) => x.id !== proj.id)]);
        setActiveProjectId(proj.id);
        setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: true }));
        setNewProjectDraftMode(false);
        setNewProjectName('');
        setDraftProjectDir('');
        effectiveProject = proj;
        if (ctrl) {
          setSessions((prev) => [ctrl, ...prev.filter((x) => x.id !== ctrl.id)]);
          setActiveSessionId(ctrl.id);
          targetSessionId = ctrl.id;
          subscribeToSession(clientRef.current, ctrl.id);
        }
        showToast(
          `已创建项目「${proj.name}」(${newProjectDeployment === 'cloud_ready' ? '远端就绪' : '本机'}) 并初始化标准 3 层 LLM Wiki`,
        );
      } catch (err) {
        showToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    // B2.6-C / B2.7-3: Unified @mention trigger — @sop-slug starts bound/available SOP; @teammate-slug invokes teammate directly!
    let effectivePrompt = opts.prompt;
    const mentionMatch = opts.prompt.trim().match(/^@([a-z0-9][a-z0-9-]{1,62})(?:\s+([\s\S]*))?$/);
    if (mentionMatch) {
      const candidateSlug = mentionMatch[1]!;
      const requirementRest = (mentionMatch[2] ?? '').trim();
      const [availWfs, availTms] = await Promise.all([
        clientRef.current
          .rpc<Array<{ id: string; slug: string; name: string }>>('workflow-orchestrator.listWorkflows', {
            ...(effectiveProject?.id ? { projectId: effectiveProject.id, includeGlobal: true } : {}),
          })
          .catch(() => []),
        clientRef.current.rpc<TeammateRecord[]>('identity-team.listTeammates').catch(() => []),
      ]);
      const matchedWf = availWfs.find((w) => w.slug === candidateSlug);
      if (matchedWf) {
        try {
          const started = await clientRef.current.rpc<{ run: { id: string; status: string } }>(
            'workflow-orchestrator.startRun',
            {
              slugOrId: matchedWf.slug,
              inputs: { requirement: requirementRest || matchedWf.name },
              workingDir: opts.workingDir || effectiveProject?.rootPath || defaultWorkspaceRoot || '.',
              ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
              async: true,
            },
          );
          setWorkflowTargetRunId(started.run.id);
          if (effectiveProject?.id) {
            // Stay right inside the Project Control Session so all node statuses are managed in one unified conversation!
            showToast(`已在项目主控启动 @${matchedWf.slug} (${started.run.id.slice(-8)})，节点状态实时汇总中`);
            setMainView('session');
          } else {
            showToast(`已通过 @${matchedWf.slug} 启动 SOP 运行 ${started.run.id.slice(-8)}（可切至流程页面追踪）`);
            setMainView('flows');
            setWorkflowWorkbenchTab('runs');
          }
          return;
        } catch (err) {
          showToast(`启动 @${matchedWf.slug} 失败：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }

      const matchedTm = availTms.find((t) => t.slug === candidateSlug);
      if (matchedTm) {
        if (effectiveProject?.id) {
          await clientRef.current
            .rpc('identity-team.bindProjectTeammate', {
              projectId: effectiveProject.id,
              teammateSlugOrId: matchedTm.slug,
            })
            .catch(() => {});
        }
        let tmWorkingDir = opts.workingDir || effectiveProject?.rootPath || defaultWorkspaceRoot || '.';
        if (
          !effectiveProject &&
          (!opts.workingDir?.trim() || opts.workingDir.trim() === '.' || opts.workingDir.trim() === defaultWorkspaceRoot)
        ) {
          const allocatedTm = await clientRef.current
            .rpc<{ workingDir: string; isolated: boolean }>('workspace-node.allocateTeammateWorkspace', {
              teammateSlug: matchedTm.slug,
            })
            .catch(() => null);
          if (allocatedTm?.workingDir) tmWorkingDir = allocatedTm.workingDir;
        }
        const tmSes = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
          title: `${effectiveProject ? `${effectiveProject.name} · ` : ''}@${matchedTm.displayName}`,
          harness: matchedTm.defaultHarness,
          modelGroup: matchedTm.modelPolicy.primaryRoute || opts.modelGroup,
          workingDir: tmWorkingDir,
          permissionMode: matchedTm.permissionMode,
          teammateSlug: matchedTm.slug,
          ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
        });
        setSessions((prev) => [tmSes, ...prev.filter((x) => x.id !== tmSes.id)]);
        setActiveSessionId(tmSes.id);
        targetSessionId = tmSes.id;
        subscribeToSession(clientRef.current, tmSes.id);
        effectivePrompt = requirementRest || `请以「${matchedTm.displayName}」身份结合项目知识库分析当前需求并给出建议。`;
        showToast(`已唤起伙伴 @${matchedTm.slug} (${matchedTm.displayName}) 接入分析`);
      }
    }

    const rawEffectiveDir = opts.workingDir?.trim() || effectiveProject?.rootPath || '';
    let effectiveDir = rawEffectiveDir || defaultWorkspaceRoot || '.';
    let createdWorktreeId: string | undefined;
    let sandboxContainerId: string | undefined;
    let sandboxAgentDir: string | undefined;
    let effectiveDriver: WorkspaceDriverKind =
      opts.workspaceDriver ?? effectiveProject?.defaultDriver ?? 'local_worktree';

    if (!targetSessionId) {
      // C2-01: Standalone tasks without an explicit project or custom folder get an isolated scratch workspace under the dialogue workspace root
      if (
        !effectiveProject &&
        (!rawEffectiveDir || rawEffectiveDir === '.' || rawEffectiveDir === defaultWorkspaceRoot)
      ) {
        const allocated = await clientRef.current
          .rpc<{ workingDir: string; isolated: boolean }>('workspace-node.allocateTaskWorkspace', {
            titleHint: effectivePrompt.slice(0, 32),
          })
          .catch(() => null);
        if (allocated?.workingDir) {
          effectiveDir = allocated.workingDir;
        }
      }
      const resolvedWorktreePolicy: WorktreeCreationPolicy = effectiveProject
        ? opts.worktreePolicy ?? (opts.useWorktree ? 'eager' : 'direct')
        : 'direct';
      const wantsEagerWorktree = resolvedWorktreePolicy === 'eager';
      const needsPrepare =
        wantsEagerWorktree || effectiveDriver === 'docker_sandbox' || effectiveProject?.sourceKind === 'git_repo';
      if (needsPrepare) {
        const prepared = await clientRef.current.rpc<{
          workingDir: string;
          nodeId: string;
          driver: WorkspaceDriverKind;
          worktreeId?: string;
          branch?: string;
          containerId?: string;
          containerAgentDir?: string;
        }>('workspace-node.prepareWorkspaceRun', {
          ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
          workingDir: effectiveDir,
          driver: effectiveDriver,
          useWorktree: wantsEagerWorktree,
          ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
          workerLabel: opts.harness,
        });
        effectiveDir = prepared.workingDir;
        effectiveDriver = prepared.driver;
        createdWorktreeId = prepared.worktreeId;
        sandboxContainerId = prepared.containerId;
        sandboxAgentDir = prepared.containerAgentDir;
        if (prepared.worktreeId) {
          const wts = await clientRef.current.rpc<WorktreeSummary[]>('workspace-node.listWorktrees');
          setWorktrees(wts);
        }
      }

      const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
        title: effectivePrompt.slice(0, 40),
        harness: opts.harness,
        modelGroup: opts.modelGroup,
        ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        workspaceDriver: effectiveDriver,
        ...(sandboxContainerId ? { sandboxContainerId } : {}),
        ...(sandboxAgentDir ? { sandboxAgentDir } : {}),
        ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
        workingDir: effectiveDir,
        ...(createdWorktreeId ? { worktreeId: createdWorktreeId } : {}),
        worktreePolicy: resolvedWorktreePolicy,
        ...(resolvedWorktreePolicy === 'on_demand' && !createdWorktreeId && opts.baseRef
          ? { pendingWorktreeBaseRef: opts.baseRef }
          : {}),
        permissionMode: opts.permissionMode,
      });
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      targetSessionId = created.id;
      subscribeToSession(clientRef.current, created.id);
    }

    // If user toggled Orca collaboration mode in the composer capsule, boot team BEFORE Turn 1 so Lead sees active roster immediately
    if (pendingOrcaMode && (!orcaTeam || orcaTeam.status !== 'active' || orcaTeam.leadSessionId !== targetSessionId)) {
      const chosenSavedId = pendingOrcaSavedTeamId;
      setPendingOrcaMode(false);
      setPendingOrcaSavedTeamId('');
      try {
        await startOrcaTeamForSession({
          leadSessionId: targetSessionId,
          title: effectivePrompt.slice(0, 40) || 'Orca 协同小队',
          workingDir: effectiveDir,
          ...(effectiveProject?.id ? { projectId: effectiveProject.id } : {}),
          isGit: effectiveProject?.isGit ?? true,
          permissionMode: opts.permissionMode,
          modelGroup: opts.modelGroup,
          ...(chosenSavedId ? { savedTeamId: chosenSavedId } : {}),
        });
      } catch (err) {
        showToast(`启动 Orca 协同失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    setIsStreaming(true);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    try {
      await clientRef.current.rpc('session-runtime.sendTurn', {
        sessionId: targetSessionId,
        prompt: effectivePrompt,
        ...(opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      });
      await refreshMetadata(clientRef.current);
      if (activeSessionIdRef.current !== targetSessionId) {
        const finished = sessions.find((x) => x.id === targetSessionId);
        if (!finished?.isMuted) {
          void patchSessionOrg(targetSessionId, { isUnread: true });
        }
      }
      await refreshSessionStats(clientRef.current, targetSessionId);
      if (rpOpen && rpActiveTab === 'diff') await refreshDiff(effectiveDir);
    } catch (err) {
      await clientRef.current.rpc('session-runtime.appendEvent', {
        sessionId: targetSessionId,
        topic: 'session.event.appended',
        data: { role: 'system', error: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      setIsStreaming(false);
      setStreamingText('');
      setStreamingThinking('');
      setActiveTools([]);
    }
  };

  const handleUpdateSession = async (patch: {
    title?: string;
    modelGroup?: string;
    reasoningEffort?: ReasoningEffort;
    permissionMode?: PermissionMode;
  }) => {
    if (!clientRef.current || !activeSession) return;
    const updated = await clientRef.current.rpc<SessionSummary>('session-runtime.updateSession', {
      sessionId: activeSession.id,
      ...patch,
    });
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  };

  const handleCompactSession = async () => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.compactSession', { sessionId: activeSession.id });
    await refreshSessionStats(clientRef.current, activeSession.id);
  };

  const handleSteerTurn = async (message: string) => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.steerTurn', { sessionId: activeSession.id, message });
  };

  const handleEnqueueTurn = async (prompt: string, attachments: PromptAttachment[]) => {
    if (!clientRef.current || !activeSession) return;
    const res = await clientRef.current.rpc<{ queue: QueuedTurnRecord[] }>('session-runtime.enqueueTurn', {
      sessionId: activeSession.id,
      prompt,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    setQueuedTurns(res.queue);
  };

  const handleUpdateQueuedTurn = async (queueItemId: string, prompt: string) => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.updateQueuedTurn', { queueItemId, prompt });
    const list = await clientRef.current.rpc<QueuedTurnRecord[]>('session-runtime.listQueuedTurns', {
      sessionId: activeSession.id,
    });
    setQueuedTurns(list);
  };

  const handleCancelQueuedTurn = async (queueItemId: string) => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.cancelQueuedTurn', { queueItemId });
    const list = await clientRef.current.rpc<QueuedTurnRecord[]>('session-runtime.listQueuedTurns', {
      sessionId: activeSession.id,
    });
    setQueuedTurns(list);
  };

  const handlePromoteQueuedTurnToSteer = async (queueItemId: string) => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.promoteQueuedTurnToSteer', { queueItemId });
    const list = await clientRef.current.rpc<QueuedTurnRecord[]>('session-runtime.listQueuedTurns', {
      sessionId: activeSession.id,
    });
    setQueuedTurns(list);
  };

  const handleRewindToCheckpoint = async (
    checkpointId: string,
    opts: { restoreFiles: boolean; editedPrompt?: string },
  ) => {
    if (!clientRef.current || !activeSession) return;
    const client = clientRef.current;
    const sid = activeSession.id;
    await client.rpc('session-runtime.rewindToCheckpoint', {
      sessionId: sid,
      checkpointId,
      restoreFiles: opts.restoreFiles,
    });
    subscribeToSession(client, sid);
    if (rpOpen && rpActiveTab === 'diff') await refreshDiff(activeSession.workingDir);
    if (opts.editedPrompt?.trim()) {
      await handleSendPrompt({
        prompt: opts.editedPrompt.trim(),
        harness: activeSession.harness,
        modelGroup: activeSession.modelGroup,
        ...(activeSession.reasoningEffort ? { reasoningEffort: activeSession.reasoningEffort } : {}),
        workingDir: activeSession.workingDir,
        useWorktree: Boolean(activeSession.worktreeId),
        ...(activeSession.workspaceDriver ? { workspaceDriver: activeSession.workspaceDriver } : {}),
        permissionMode: activeSession.permissionMode,
        attachments: [],
      });
    }
  };

  const handleInterruptTurn = async () => {
    if (!clientRef.current || !activeSession) return;
    await clientRef.current.rpc('session-runtime.interruptTurn', { sessionId: activeSession.id });
  };

  const handleSwitchHarness = async (toHarness: RuntimeKind, toModelGroup?: string) => {
    if (!clientRef.current || !activeSession) return;
    const res = await clientRef.current.rpc<{ session: SessionSummary }>('session-runtime.switchHarnessHandover', {
      sessionId: activeSession.id,
      toHarness,
      ...(toModelGroup ? { toModelGroup } : {}),
    });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
  };

  const handleResolveApproval = async (
    approvalId: string,
    decision: 'approved' | 'denied',
    opts?: { scope?: 'once' | 'session'; reason?: string },
  ) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('session-runtime.resolveApproval', {
      approvalId,
      decision,
      ...(opts?.scope ? { scope: opts.scope } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
    });
    await refreshMetadata(clientRef.current);
  };

  const handleAnswerQuestion = async (questionId: string, answer: string) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('session-runtime.answerAsyncQuestion', { questionId, answer });
    await refreshApprovalsAndQuestions(clientRef.current);
  };

  const handleSaveProvider = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    setProviderNotice('');
    try {
      await clientRef.current.rpc('model-gateway.saveProviderConfig', {
        providerId: providerIdInput.trim() || 'primary-provider',
        modelGroup: providerGroup,
        protocol: providerProtocol,
        baseUrl: providerBaseUrl,
        ...(providerApiKey.trim() ? { apiKey: providerApiKey.trim() } : {}),
        modelId: providerModelId,
      });
      setProviderApiKey('');
      setProviderNotice('已通过本机 DPAPI / AES-256-GCM 加密保存并立即生效');
      await refreshMetadata(clientRef.current);
    } catch (err) {
      setProviderNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleTestProvider = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    setProviderNotice('正在测试上游连通性...');
    try {
      const res = await clientRef.current.rpc<{ ok: boolean; status: number; latencyMs: number; message: string }>(
        'model-gateway.testProviderConnection',
        {
          providerId: providerIdInput.trim() || undefined,
          protocol: providerProtocol,
          baseUrl: providerBaseUrl,
          modelId: providerModelId,
          ...(providerApiKey.trim() ? { apiKey: providerApiKey.trim() } : {}),
        },
      );
      setProviderNotice(res.ok ? `连通正常 (${res.latencyMs}ms)` : `连接失败 (HTTP ${res.status}): ${res.message}`);
    } catch (err) {
      setProviderNotice(`测试失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('model-gateway.deleteProviderConfig', { providerId });
    await refreshMetadata(clientRef.current);
  };

  const handleSaveDailyBudget = async () => {
    const usd = Number.parseFloat(dailyBudgetUsd);
    if (!Number.isFinite(usd) || usd < 0 || !clientRef.current) return;
    const ctx = await clientRef.current.rpc<{ workspaceId: string }>('identity-team.resolveContext');
    const day = new Date().toISOString().slice(0, 10);
    const limitMicros = Math.round(usd * 1_000_000);
    await clientRef.current.rpc('model-gateway.setBudgetLimit', {
      scopeKind: 'workspace',
      scopeId: ctx.workspaceId,
      periodKey: day,
      limitMicros,
    });
    setDailyBudgetLimitMicros(limitMicros);
    setProviderNotice(`已设置今日工作区硬预算上限：$${usd.toFixed(2)}`);
  };

  const handleRevertFile = async (relPath: string) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('workspace-node.revertFile', { path: currentWorkingDir, relPath });
    setDiffNotice(`已撤销变更：${relPath}`);
    await refreshDiff();
  };

  const handleMergeWorktree = async () => {
    if (!clientRef.current || !activeWorktree) return;
    const target = activeProject?.defaultBranch || 'main';
    const res = await clientRef.current.rpc<{ merged: boolean; conflictFiles: string[] }>('workspace-node.mergeWorktree', {
      worktreeId: activeWorktree.id,
      targetBranch: target,
      strategy: 'merge',
    });
    setDiffNotice(
      res.merged
        ? `已成功合流分支 ${activeWorktree.branch} → ${target}`
        : `合并存在冲突（已安全回滚）：${res.conflictFiles.join(', ')}`,
    );
    await refreshMetadata(clientRef.current);
  };

  const handleRemoveWorktree = async () => {
    if (!clientRef.current || !activeWorktree || !activeSession) return;
    await clientRef.current.rpc('session-runtime.idleReleaseSession', { sessionId: activeSession.id });
    await clientRef.current.rpc('workspace-node.removeWorktree', {
      worktreeId: activeWorktree.id,
      deleteBranch: true,
    });
    setDiffNotice(`已清理隔离 Worktree (${activeWorktree.branch})`);
    await refreshMetadata(clientRef.current);
  };

  const searchFiles = useCallback(
    async (dir: string, query: string): Promise<string[]> => {
      if (!clientRef.current || wsState !== 'connected') return [];
      return clientRef.current.rpc<string[]>('workspace-node.searchFiles', { rootDir: dir, query, limit: 15 });
    },
    [wsState],
  );

  const readFileExcerpt = useCallback(
    async (dir: string, relPath: string): Promise<string | null> => {
      if (!clientRef.current || wsState !== 'connected') return null;
      try {
        const res = await clientRef.current.rpc<{ content: string }>('workspace-node.readFilePreview', {
          rootDir: dir,
          relPath,
          maxBytes: 16 * 1024,
        });
        return res.content;
      } catch {
        return null;
      }
    },
    [wsState],
  );

  const invokeAppRpc = useCallback(async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    if (!clientRef.current) throw new Error('Daemon not connected');
    return clientRef.current.rpc<T>(method, params);
  }, []);

  const invokeOrcaRpc = useCallback(async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    if (!clientRef.current) throw new Error('尚未连接 Solo Daemon');
    return clientRef.current.rpc<T>(`orca-coordinator.${method}`, params);
  }, []);

  const invokeKmRpc = useCallback(async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    if (!clientRef.current) throw new Error('尚未连接 Solo Daemon');
    return clientRef.current.rpc<T>(`knowledge-memory.${method}`, params);
  }, []);

  const subscribeChildSession = useCallback(
    (sid: string, afterSeq: number, onEv: (ev: StreamEventMessage) => void) => {
      if (!clientRef.current) return () => {};
      return clientRef.current.subscribeSession(sid, afterSeq, onEv);
    },
    [],
  );

  const subscribeChildWorkflowRun = useCallback((runId: string, onEv: (ev: StreamEventMessage) => void) => {
    if (!clientRef.current) return () => {};
    return clientRef.current.subscribeWorkflowRun(runId, onEv);
  }, []);

  const pinnedHostedApps = useMemo(() => hostedInstalls.filter((i) => i.pinnedToSidebar), [hostedInstalls]);

  const totalCostMicros = useMemo(() => ledger.reduce((s, e) => s + e.costMicros, 0), [ledger]);
  const totalCostUsd = microsToUsd(totalCostMicros);

  const modelCatalog: ModelCatalogEntry[] = useMemo(() => {
    const out: ModelCatalogEntry[] = [];
    for (const r of routes) {
      for (const t of r.targets) {
        out.push({ providerId: t.providerId, protocol: t.protocol, modelId: t.modelId, modelGroup: r.group });
      }
    }
    return out;
  }, [routes]);

  const isInternalExecutionSession = useCallback((s: SessionSummary): boolean => {
    if (s.sessionKind === 'project_control') return false;
    if (s.sessionKind === 'workflow_node' || s.sessionKind === 'orca_worker' || s.sessionKind === 'flow_copilot') {
      return true;
    }
    // Legacy pre-B2.7 internal worker/node sessions stored with default session_kind='chat'
    return /^(\[[^\]]+\]\s|SOP\s)/.test(s.title);
  }, []);

  const ensureAndOpenProjectControlSession = useCallback(
    async (proj: ProjectSummary) => {
      setActiveProjectId(proj.id);
      setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: true }));
      const existing = sessions.find(
        (s) => !s.archivedAtMs && s.projectId === proj.id && s.sessionKind === 'project_control',
      );
      if (existing) {
        handleSelectSession(existing.id);
        return;
      }
      if (!clientRef.current || wsState !== 'connected') {
        setMainView('session');
        return;
      }
      try {
        const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
          title: `${proj.name} · 项目主控`,
          harness: 'pi',
          modelGroup: routes[0]?.group ?? 'standard',
          workingDir: proj.rootPath || '.',
          permissionMode: 'workspace-write',
          projectId: proj.id,
          sessionKind: 'project_control',
        });
        setSessions((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
        handleSelectSession(created.id);
      } catch {
        setMainView('session');
      }
    },
    [sessions, wsState, routes, handleSelectSession],
  );

  const activeSessions = useMemo(() => sessions.filter((s) => !s.archivedAtMs), [sessions]);
  const visibleActiveSessions = useMemo(
    () => activeSessions.filter((s) => !isInternalExecutionSession(s)),
    [activeSessions, isInternalExecutionSession],
  );
  const archivedSessions = useMemo(() => sessions.filter((s) => Boolean(s.archivedAtMs)), [sessions]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archivedAtMs), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => Boolean(p.archivedAtMs)), [projects]);

  const sessionsForProject = useCallback(
    (proj: ProjectSummary) => {
      const list = visibleActiveSessions.filter((s) => sessionMatchesProject(s, proj));
      return [...list].sort((a, b) => {
        const aCtrl = a.sessionKind === 'project_control' ? 1 : 0;
        const bCtrl = b.sessionKind === 'project_control' ? 1 : 0;
        if (aCtrl !== bCtrl) return bCtrl - aCtrl;
        return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
      });
    },
    [visibleActiveSessions],
  );

  const pinnedProjects = useMemo(() => activeProjects.filter((p) => Boolean(p.isPinned)), [activeProjects]);
  const unpinnedProjects = useMemo(() => activeProjects.filter((p) => !p.isPinned), [activeProjects]);
  const pinnedSessions = useMemo(
    () => visibleActiveSessions.filter((s) => Boolean(s.isPinned)),
    [visibleActiveSessions],
  );
  const standaloneSessions = useMemo(
    () => filterStandaloneSessions(visibleActiveSessions, activeProjects),
    [visibleActiveSessions, activeProjects],
  );
  const unpinnedSessions = useMemo(
    () => standaloneSessions.filter((s) => !s.isPinned),
    [standaloneSessions],
  );

  const filteredCmdSessions = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    if (!q) return activeSessions.slice(0, 8);
    return activeSessions.filter((s) => s.title.toLowerCase().includes(q) || s.workingDir.toLowerCase().includes(q));
  }, [activeSessions, cmdQuery]);

  // A3-04: Live FTS5 full-text search across historical session conversations inside Ctrl+K palette
  useEffect(() => {
    const q = cmdQuery.trim();
    if (!cmdOpen || q.length < 2 || !clientRef.current || wsState !== 'connected') {
      setCmdSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void clientRef.current
        ?.rpc<SessionSearchHit[]>('session-runtime.searchEvents', { query: q, limit: 8 })
        .then((hits) => {
          if (!cancelled) setCmdSearchHits(hits);
        })
        .catch(() => {
          if (!cancelled) setCmdSearchHits([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [cmdOpen, cmdQuery, wsState]);

  const topbarTitle =
    mainView === 'mates'
      ? activeProject
        ? `${activeProject.name} · 伙伴`
        : '伙伴'
      : mainView === 'flows'
        ? activeProject
          ? `${activeProject.name} · 流程`
          : '流程'
        : mainView === 'schedules'
          ? '定时任务'
          : mainView === 'project_wiki'
            ? activeProject
              ? `${activeProject.name} · 知识库 (LLM Wiki)`
              : '知识库 (LLM Wiki)'
            : mainView === 'apps'
              ? '应用托管与 Space 空间'
              : activeSession
                ? activeSession.title
                : '';

  const topbarBranch = activeWorktree?.branch ?? (activeProject?.isGit ? activeProject.defaultBranch : undefined);

  const moreDotsSvg = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5.5" r="1.65" />
      <circle cx="12" cy="12" r="1.65" />
      <circle cx="12" cy="18.5" r="1.65" />
    </svg>
  );
  const archiveBoxSvg = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="4" width="19" height="4" rx="1" />
      <path d="M4.5 8v10.5a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5V8" />
      <line x1="10" y1="12.5" x2="14" y2="12.5" />
    </svg>
  );
  const mutedBellSvg = (
    <svg className="rk-sb-muted-ic" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5" />
      <path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </svg>
  );
  const secChevronSvg = (
    <svg className="rk-sb-sec-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
  const rightChevronSvg = (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
  const leftChevronSvg = (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );

  const openItemCtxMenu = (e: ReactMouseEvent<HTMLButtonElement>, kind: 'session' | 'project', id: string) => {
    e.stopPropagation();
    if (ctxMenu && ctxMenu.kind === kind && ctxMenu.id === id) {
      setCtxMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuW = 234;
    const estH = 560;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuW - 12));
    const top = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - estH - 12));
    setCtxMenu({ kind, id, left, top, moveOpen: false });
  };

  const openProjectSettingsFor = (proj: ProjectSummary) => {
    setSettingsProject({
      id: proj.id,
      name: proj.name,
      rootPath: proj.rootPath,
      ...(proj.repoUrl ? { repoUrl: proj.repoUrl } : {}),
      ...(proj.sourceKind ? { sourceKind: proj.sourceKind } : {}),
      defaultDriver: proj.defaultDriver ?? 'local_worktree',
      defaultBranch: proj.defaultBranch ?? 'main',
    });
  };

  const renderSessionRow = (s: SessionSummary) => {
    const isActive = mainView === 'session' && activeSessionId === s.id;
    const isMenuOpen = ctxMenu?.kind === 'session' && ctxMenu.id === s.id;
    const tagVar = getTagCssVar(s.tagColor);
    return (
      <div
        key={s.id}
        className={`rk-task-row${isActive ? ' active' : ''}${isMenuOpen ? ' menu-open' : ''}`}
        role="button"
        aria-label={s.title}
        tabIndex={0}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            openSessionInNewWindow(s.id);
            return;
          }
          handleSelectSession(s.id);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleSelectSession(s.id);
        }}
      >
        <div className="rk-task-row-top">
          <span className="rk-task-row-title">
            {s.isUnread && <span className="rk-sb-unread-dot" title="未读" />}
            {s.status === 'running' && <span className="rk-task-dot running" />}
            {tagVar && <span className="rk-sb-tag-dot" style={{ background: tagVar }} title="颜色标签" />}
            <span className="rk-truncate">{s.title}</span>
            {activeOrcaLeadIds[s.id] && <span className="rk-pill-ok" style={{ fontSize: 10, padding: '0 5px' }}>Orca</span>}
            {s.isMuted && mutedBellSvg}
          </span>
          <span className="rk-sb-row-right">
            <span className="rk-sb-row-meta">
              {s.updatedAtMs && <span className="rk-task-row-time tabular-nums">{formatRelativeTime(s.updatedAtMs)}</span>}
            </span>
            <span className="rk-sb-row-actions">
              <button
                type="button"
                className={`rk-sb-row-act-btn${isMenuOpen ? ' active' : ''}`}
                title="更多选项"
                aria-label="更多选项"
                onClick={(e) => openItemCtxMenu(e, 'session', s.id)}
              >
                {moreDotsSvg}
              </button>
              <button
                type="button"
                className="rk-sb-row-act-btn"
                title="归档会话"
                aria-label="归档会话"
                onClick={(e) => {
                  e.stopPropagation();
                  void patchSessionOrg(s.id, { archivedAtMs: Date.now() }, `已归档「${s.title}」`);
                }}
              >
                {archiveBoxSvg}
              </button>
            </span>
          </span>
        </div>
        <div className="rk-task-row-sub font-mono">{s.workingDir}</div>
      </div>
    );
  };

  const renderProjectRow = (p: ProjectSummary) => {
    const isExpanded = Boolean(expandedProjectIds[p.id]);
    const isMenuOpen = ctxMenu?.kind === 'project' && ctxMenu.id === p.id;
    const childSessions = sessionsForProject(p);
    const tagVar = getTagCssVar(p.tagColor);
    return (
      <div key={p.id} className="rk-sb-folder-wrap">
        <div
          className={`rk-sb-folder-row${activeProject?.id === p.id ? ' active' : ''}${isMenuOpen ? ' menu-open' : ''}`}
          role="button"
          aria-label={p.name}
          tabIndex={0}
          onClick={() => {
            setActiveProjectId(p.id);
            setExpandedProjectIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }));
            if (p.isUnread) void patchProjectOrg(p.id, { isUnread: false });
            if (rpOpen && rpActiveTab === 'files') void loadDirectory(p.rootPath, '');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setActiveProjectId(p.id);
              setExpandedProjectIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }));
            }
          }}
        >
          <svg className="rk-folder-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span className="rk-sb-folder-name">
            {p.isUnread && <span className="rk-sb-unread-dot" title="未读" />}
            {tagVar && <span className="rk-sb-tag-dot" style={{ background: tagVar }} title="颜色标签" />}
            <span className="rk-truncate">{p.name}</span>
            {p.isMuted && mutedBellSvg}
          </span>
          <span className="rk-sb-row-right">
            <span className="rk-sb-row-meta">
              <span className="rk-sb-nav-meta font-mono">
                {p.sourceKind === 'git_repo' ? `☁ ${p.defaultBranch || 'git'}` : p.isGit ? p.defaultBranch || 'git' : 'dir'}
              </span>
            </span>
            <span className="rk-sb-row-actions">
              <button
                type="button"
                className={`rk-sb-row-act-btn${isMenuOpen ? ' active' : ''}`}
                title="更多选项"
                aria-label="更多选项"
                onClick={(e) => openItemCtxMenu(e, 'project', p.id)}
              >
                {moreDotsSvg}
              </button>
              <button
                type="button"
                className="rk-sb-row-act-btn"
                title="归档项目（支持自动沉淀归档结项总结与只读快照）"
                aria-label="归档项目"
                onClick={(e) => {
                  e.stopPropagation();
                  setArchiveProjectTarget(p);
                  setArchiveSummaryNote('');
                  setArchiveCreateL5Snapshot(true);
                }}
              >
                {archiveBoxSvg}
              </button>
            </span>
          </span>
        </div>
        {isExpanded && (
          <div className="rk-sb-nested">
            <div className="rk-sb-proj-shortcuts">
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => void ensureAndOpenProjectControlSession(p)}
              >
                主控
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  setActiveProjectId(p.id);
                  setMainView('flows');
                }}
              >
                流程
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  setActiveProjectId(p.id);
                  setMainView('mates');
                }}
              >
                伙伴
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  setActiveProjectId(p.id);
                  setMainView('project_wiki');
                }}
              >
                知识库
              </button>
            </div>
            {childSessions.length > 0 ? (
              childSessions.map((cs) => (
                <button
                  key={cs.id}
                  type="button"
                  className={`rk-task-row rk-task-row-compact${activeSessionId === cs.id && mainView === 'session' ? ' active' : ''}`}
                  onClick={(e) => {
                    if (e.ctrlKey || e.metaKey) {
                      e.preventDefault();
                      openSessionInNewWindow(cs.id);
                      return;
                    }
                    handleSelectSession(cs.id);
                  }}
                >
                  <div className="rk-task-row-top">
                    <span className="rk-task-row-title">
                      {cs.isUnread && <span className="rk-sb-unread-dot" />}
                      {cs.status === 'running' && <span className="rk-task-dot running" />}
                      <span className="rk-truncate">{cs.title}</span>
                    </span>
                    {cs.updatedAtMs && (
                      <span className="rk-task-row-time tabular-nums">{formatRelativeTime(cs.updatedAtMs)}</span>
                    )}
                  </div>
                </button>
              ))
            ) : (
              <div className="rk-sb-empty-hint">暂无关联会话</div>
            )}
          </div>
        )}
      </div>
    );
  };

  const [accountName, setAccountName] = useState<string>(() => {
    try {
      return window.localStorage.getItem('rakko_account_name_v1') || 'Rakko · Solo';
    } catch {
      return 'Rakko · Solo';
    }
  });
  const handleAccountNameChange = useCallback((next: string) => {
    setAccountName(next);
    try {
      window.localStorage.setItem('rakko_account_name_v1', next);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleMergeActiveWorktree = useCallback(async () => {
    if (!clientRef.current || wsState !== 'connected' || !activeWorktree || worktreeActionBusy) return;
    const targetBranch = activeProject?.defaultBranch?.trim() || 'main';
    setWorktreeActionBusy(true);
    try {
      const res = await clientRef.current.rpc<{
        merged: boolean;
        targetBranch: string;
        conflictFiles: string[];
      }>('workspace-node.mergeWorktree', {
        worktreeId: activeWorktree.id,
        targetBranch,
        strategy: 'merge',
      });
      const wts = await clientRef.current.rpc<WorktreeSummary[]>('workspace-node.listWorktrees').catch(() => null);
      if (wts) setWorktrees(wts);
      void refreshDiff(activeWorktree.path);
      if (res.merged) {
        showToast(`已将 ${activeWorktree.branch} 合并至 ${res.targetBranch}`);
      } else {
        showToast(
          res.conflictFiles.length > 0
            ? `合并冲突 (${res.conflictFiles.length} 个文件)：${res.conflictFiles.slice(0, 3).join(', ')}`
            : `未能自动合并至 ${res.targetBranch}，请先提交或处理变更`,
        );
      }
    } catch (err) {
      showToast(`合并 Worktree 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWorktreeActionBusy(false);
    }
  }, [activeProject?.defaultBranch, activeWorktree, refreshDiff, showToast, worktreeActionBusy, wsState]);

  const handleRemoveActiveWorktree = useCallback(async () => {
    if (!clientRef.current || wsState !== 'connected' || !activeWorktree || worktreeActionBusy) return;
    if (
      !window.confirm(
        `确认清理隔离 Worktree（${activeWorktree.branch}）？\n将释放工作区目录并保留 Git 历史分支（未提交改动请先保存或合并）。`,
      )
    ) {
      return;
    }
    setWorktreeActionBusy(true);
    try {
      await clientRef.current.rpc('workspace-node.removeWorktree', {
        worktreeId: activeWorktree.id,
        deleteBranch: false,
      });
      const wts = await clientRef.current.rpc<WorktreeSummary[]>('workspace-node.listWorktrees').catch(() => null);
      if (wts) setWorktrees(wts);
      showToast(`已清理 Worktree：${activeWorktree.branch}`);
    } catch (err) {
      showToast(`清理 Worktree 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWorktreeActionBusy(false);
    }
  }, [activeWorktree, showToast, worktreeActionBusy, wsState]);

  const openSettingsPage = useCallback(
    (initialSec: 'general' | 'providers' | 'shortcuts' | 'storage' | 'about' = 'general') => {
      setAvatarMenuPos(null);
      setRpOpen(false);
      setSettingsInitialSection(initialSec);
      if (mainView !== 'settings') {
        setSettingsReturnView(mainView);
      }
      setMainView('settings');
    },
    [mainView],
  );

  // Stage C (C1-02): Desktop Tray badge sync, OS native notifications & click-to-focus deep links
  useEffect(() => {
    if (!desktopBridge) return;
    const statusLabel = wsState === 'connected' ? '已连接' : wsState === 'connecting' ? '连接中' : '未连接';
    void desktopBridge.setTrayBadge({ attentionCount: inboxItems.length, statusLabel }).catch(() => {});
  }, [desktopBridge, inboxItems.length, wsState]);

  useEffect(() => {
    if (!desktopBridge) return;
    const seen = seenDesktopNotifIdsRef.current;
    for (const item of inboxItems) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.priority !== 'P0' && item.priority !== 'P1') continue;
      if (!document.hidden && document.hasFocus()) continue;
      const isGate = item.id.startsWith('wf_gate_');
      const runId = isGate ? item.id.slice('wf_gate_'.length) : undefined;
      void desktopBridge
        .notify({
          id: item.id,
          title: item.priority === 'P0' ? `高危权限审批 · ${item.title}` : `人工关卡待审 · ${item.title}`,
          body: item.summary || '点击立即切回 Rakko Mates 处理',
          urgency: item.priority === 'P0' ? 'critical' : 'normal',
          target: isGate && runId ? { kind: 'workflow_run', runId } : { kind: 'inbox', approvalId: item.id },
        })
        .catch(() => {});
    }
  }, [desktopBridge, inboxItems]);

  useEffect(() => {
    if (!desktopBridge) return;
    return desktopBridge.onDeepLink((target) => {
      if (target.kind === 'inbox') {
        setMainView('session');
        openRightTab('inbox');
      } else if (target.kind === 'session' && target.sessionId) {
        handleSelectSession(target.sessionId);
      } else if (target.kind === 'workflow_run') {
        if (target.runId) setWorkflowTargetRunId(target.runId);
        setWorkflowWorkbenchTab('runs');
        setMainView('flows');
      } else if (target.kind === 'settings') {
        const sec =
          target.section === 'providers' ||
          target.section === 'shortcuts' ||
          target.section === 'storage' ||
          target.section === 'about'
            ? target.section
            : 'general';
        openSettingsPage(sec);
      } else if (target.kind === 'command_palette') {
        setCmdOpen(true);
        setCmdQuery('');
      } else if (target.kind === 'new_task') {
        handleCreateTask();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopBridge, openRightTab, openSettingsPage]);

  const toggleAvatarMenu = useCallback((anchorEl: HTMLElement) => {
    setAvatarMenuPos((prev) => {
      if (prev) return null;
      const rect = anchorEl.getBoundingClientRect();
      return {
        left: Math.max(10, Math.round(rect.left)),
        bottom: Math.max(12, Math.round(window.innerHeight - rect.top + 8)),
      };
    });
  }, []);

  useEffect(() => {
    if (!avatarMenuPos) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (avatarMenuRef.current?.contains(target)) return;
      if (target?.closest('[data-avatar-trigger="true"]')) return;
      setAvatarMenuPos(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAvatarMenuPos(null);
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [avatarMenuPos]);

  const activeRightAppId = rpActiveTab.startsWith('app:') ? rpActiveTab.slice(4) : null;

  if (mainView === 'settings') {
    return (
      <div className="rk-shell" data-desktop={desktopBridge ? 'true' : undefined}>
        <WindowControls bridge={desktopBridge} />
        <SettingsView
          connected={wsState === 'connected'}
          initialSection={settingsInitialSection}
          desktopBoot={desktopBoot}
          storageOverview={storageOverview}
          onStorageOverviewChange={setStorageOverview}
          wsUrl={wsUrl}
          wsState={wsState}
          accountName={accountName}
          accountId={desktopBoot?.activeProfileId ? `usr_${desktopBoot.activeProfileId}` : 'usr_solo_s0bp'}
          onAccountNameChange={handleAccountNameChange}
          onDesktopBootChange={(next) => {
            setDesktopBoot(next);
            if (next.activeProfile.wsUrl !== wsUrl && next.activeToken) {
              setWsUrl(next.activeProfile.wsUrl);
              setWsToken(next.activeToken);
              connectWith(next.activeProfile.wsUrl, next.activeToken, { skipSessionStorage: true });
            }
          }}
          onSwitchControlPlane={handleSwitchDesktopProfile}
          providers={savedProviders}
          activeEnvProvider={activeEnvProvider}
          routes={routes as SettingsRouteSummary[]}
          onBack={() => setMainView(settingsReturnView)}
          onRefreshProviders={async () => {
            if (clientRef.current && wsState === 'connected') {
              await refreshMetadata(clientRef.current);
            }
          }}
          invokeRpc={invokeAppRpc}
          showToast={showToast}
        />
        <div className={`rk-toast${toastMsg ? ' show' : ''}`} role="status" aria-live="polite">
          {toastMsg}
        </div>
      </div>
    );
  }

  return (
    <div
      className="rk-shell"
      data-desktop={desktopBridge ? 'true' : undefined}
      data-rp-open={rpOpen && !isNoRightPanelView ? 'true' : undefined}
    >
      <WindowControls bridge={desktopBridge} />
      {/* ================= LEFT SIDEBAR (Resizable 210..380px + 64px Mini Rail) ================= */}
      <aside
        className={`rk-sidebar${sbMini ? ' mini' : ''}${sbResizing ? ' resizing' : ''}`}
        style={sbMini ? undefined : { width: `${sbWidth}px` }}
      >
        <div className="rk-sb-top">
          <div className="rk-sb-top-group">
            <button
              type="button"
              className="rk-icon-btn"
              title={sbMini ? '展开侧栏' : '切换为极简图标栏 (也可拖拽右边缘)'}
              aria-label="切换侧栏"
              onClick={() => setSbMini((v) => !v)}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M9 4v16" />
              </svg>
            </button>
            <button
              type="button"
              className="rk-icon-btn"
              title="命令面板 (Ctrl+K)"
              aria-label="命令面板"
              onClick={() => {
                setCmdOpen(true);
                setCmdQuery('');
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <line x1="4" y1="7" x2="20" y2="7" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <line x1="4" y1="17" x2="20" y2="17" />
              </svg>
            </button>
            <button
              type="button"
              className="rk-icon-btn rk-sb-hide-mini"
              title="返回任务工作台"
              onClick={() => setMainView('session')}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <path d="M19 12H5m6-6-6 6 6 6" />
              </svg>
            </button>
            <button
              type="button"
              className="rk-icon-btn rk-sb-hide-mini"
              title="前往应用托管"
              onClick={() => {
                setMainView('apps');
                setAppWorkbenchTab('market');
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <path d="M5 12h14m-6-6 6 6-6 6" />
              </svg>
            </button>
          </div>
          <div className="rk-sb-top-group rk-sb-hide-mini">
            <button
              type="button"
              className="rk-icon-btn"
              title="设置"
              aria-label="设置"
              onClick={() => openSettingsPage('general')}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
              </svg>
            </button>
          </div>
        </div>

        {/* EXPANDED SIDEBAR BODY */}
        <div className="rk-sb-full-body">
          <div className="rk-sb-scroll">
            <nav className="rk-sb-nav" aria-label="主导航">
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'session' && !activeSessionId ? ' active' : ''}`}
                onClick={() => handleCreateTask()}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v8M8 12h8" />
                </svg>
                <span>新建</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'mates' ? ' active' : ''}`}
                onClick={() => setMainView('mates')}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <span>伙伴</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'flows' ? ' active' : ''}`}
                onClick={() => setMainView('flows')}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <rect x="3" y="4" width="6" height="6" rx="1.5" />
                  <rect x="15" y="4" width="6" height="6" rx="1.5" />
                  <rect x="9" y="15" width="6" height="6" rx="1.5" />
                  <path d="M9 7h6M6 10v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2" />
                </svg>
                <span>流程</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'project_wiki' ? ' active' : ''}`}
                onClick={() => setMainView('project_wiki')}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                  <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                </svg>
                <span>知识库</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'schedules' ? ' active' : ''}`}
                onClick={() => setMainView('schedules')}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <circle cx="12" cy="12" r="9" />
                  <polyline points="12 7 12 12 15.5 14" />
                </svg>
                <span>定时任务</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'apps' && appWorkbenchTab !== 'space' ? ' active' : ''}`}
                onClick={() => {
                  setMainView('apps');
                  setAppWorkbenchTab('market');
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <rect x="3" y="3" width="7" height="7" rx="1.5" />
                  <rect x="14" y="3" width="7" height="7" rx="1.5" />
                  <rect x="3" y="14" width="7" height="7" rx="1.5" />
                  <rect x="14" y="14" width="7" height="7" rx="1.5" />
                </svg>
                <span>应用</span>
              </button>
              <button
                type="button"
                className={`rk-sb-nav-item${mainView === 'apps' && appWorkbenchTab === 'space' ? ' active' : ''}`}
                onClick={() => {
                  setMainView('apps');
                  setAppWorkbenchTab('space');
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
                </svg>
                <span>Space 与 Git</span>
              </button>
              <button
                type="button"
                className="rk-sb-nav-item"
                onClick={() => {
                  setCmdOpen(true);
                  setCmdQuery('');
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <span>搜索</span>
                <span className="rk-sb-nav-meta font-mono">⌘K</span>
              </button>
              <button type="button" className="rk-sb-nav-item" onClick={() => openRightTab('ecosystem')}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <path d="M12 3a6 6 0 0 0-6 6c0 2.5 1.5 4.2 3 5.5V17h6v-2.5c1.5-1.3 3-3 3-5.5a6 6 0 0 0-6-6Z" />
                  <path d="M9 21h6" />
                </svg>
                <span>记忆 · Skills · MCP</span>
              </button>
            </nav>

            {/* Pinned Hosted Micro-Apps Strip (opens in Right Side Panel!) */}
            <div aria-label="已钉选应用">
              <div className="rk-sb-sec-head">
                <span>已钉选应用</span>
              </div>
              <div className="rk-avatar-strip">
                {pinnedHostedApps.map((ins) => (
                  <button
                    key={ins.id}
                    type="button"
                    className={`rk-app-avatar-btn${rpOpen && activeRightAppId === ins.appId ? ' active' : ''}`}
                    title={`在右侧栏打开：${ins.appName ?? ins.appSlug ?? ins.appId} (v${ins.installedVersion})`}
                    onClick={() => openHostedAppInSidePanel(ins.appId)}
                  >
                    <span style={{ fontSize: 12, fontWeight: 600 }}>
                      {(ins.appName ?? ins.appSlug ?? 'A').slice(0, 1).toUpperCase()}
                    </span>
                    <span className="rk-app-status-dot" />
                  </button>
                ))}
                <button
                  type="button"
                  className="rk-app-avatar-btn rk-app-avatar-add"
                  title="前往应用托管市场安装或新建微应用"
                  onClick={() => {
                    setMainView('apps');
                    setAppWorkbenchTab('market');
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </button>
              </div>
            </div>

            {/* 1. 置顶 (Mixed Pinned Projects + Sessions) */}
            <div aria-label="置顶列表">
              <div className="rk-sb-sec-head">
                <button
                  type="button"
                  className={`rk-sb-sec-btn${collapsedSections.pinned ? ' collapsed' : ''}`}
                  onClick={() => setCollapsedSections((p) => ({ ...p, pinned: !p.pinned }))}
                >
                  <span>置顶</span>
                  {secChevronSvg}
                </button>
              </div>
              {!collapsedSections.pinned && pinnedProjects.length + pinnedSessions.length > 0 && (
                <div className="rk-sb-list">
                  {pinnedProjects.map(renderProjectRow)}
                  {pinnedSessions.map(renderSessionRow)}
                </div>
              )}
            </div>

            {/* 2. 会话 (Standalone Sessions Only — Project Sessions Live Inside Project Folders) */}
            <div aria-label="任务会话列表">
              <div className="rk-sb-sec-head">
                <button
                  type="button"
                  className={`rk-sb-sec-btn${collapsedSections.sessions ? ' collapsed' : ''}`}
                  onClick={() => setCollapsedSections((p) => ({ ...p, sessions: !p.sessions }))}
                >
                  <span>会话</span>
                  {secChevronSvg}
                </button>
              </div>
              {!collapsedSections.sessions && unpinnedSessions.length > 0 && (
                <div className="rk-sb-list">
                  {unpinnedSessions.map(renderSessionRow)}
                </div>
              )}
            </div>

            {/* 3. 项目 (Independent Section) */}
            <div aria-label="项目工作区">
              <div className="rk-sb-sec-head">
                <button
                  type="button"
                  className={`rk-sb-sec-btn${collapsedSections.projects ? ' collapsed' : ''}`}
                  onClick={() => setCollapsedSections((p) => ({ ...p, projects: !p.projects }))}
                >
                  <span>项目</span>
                  {secChevronSvg}
                </button>
                <button
                  type="button"
                  className="rk-sb-sec-action"
                  onClick={() => {
                    setNewProjectDraftMode(true);
                    setNewProjectName('');
                    setMainView('session');
                    setActiveSessionId('');
                    unsubRef.current?.();
                    setEvents([]);
                    setStreamingText('');
                    setStreamingThinking('');
                    setActiveTools([]);
                  }}
                >
                  + 新建项目
                </button>
              </div>
              {!collapsedSections.projects && unpinnedProjects.length > 0 && (
                <div className="rk-sb-list">
                  {unpinnedProjects.map(renderProjectRow)}
                </div>
              )}
            </div>

            {/* 4. 已归档 (Collapsible Archive Drawer for 1-Click Restore) */}
            {archivedProjects.length + archivedSessions.length > 0 && (
              <div aria-label="已归档列表">
                <div className="rk-sb-sec-head">
                  <button
                    type="button"
                    className={`rk-sb-sec-btn${collapsedSections.archived ? ' collapsed' : ''}`}
                    onClick={() => setCollapsedSections((p) => ({ ...p, archived: !p.archived }))}
                  >
                    <span>已归档</span>
                    {secChevronSvg}
                  </button>
                  <span className="tabular-nums">{archivedProjects.length + archivedSessions.length}</span>
                </div>
                {!collapsedSections.archived && (
                  <div className="rk-sb-list">
                    {archivedProjects.map((p) => (
                      <div key={p.id} className="rk-sb-archived-row">
                        <span className="rk-truncate">📁 {p.name}</span>
                        <div className="rk-sb-archived-acts">
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => void patchProjectOrg(p.id, { archivedAtMs: null }, `已恢复项目「${p.name}」`)}
                          >
                            恢复
                          </button>
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => void handleRemoveProject(p.id)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    ))}
                    {archivedSessions.map((s) => (
                      <div key={s.id} className="rk-sb-archived-row">
                        <span className="rk-truncate">{s.title}</span>
                        <div className="rk-sb-archived-acts">
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => void patchSessionOrg(s.id, { archivedAtMs: null }, `已恢复会话「${s.title}」`)}
                          >
                            恢复
                          </button>
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => void handleDeleteSession(s)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Sticky Bottom Zone: Reminder Pill directly above User Capsule (Cindy Image 1 + Image 3/4) */}
          <div className="rk-sb-bottom-stack">
            {inboxItems.length > 0 && (
              <button type="button" className="rk-attention-pill" onClick={() => openRightTab('inbox')}>
                <svg className="rk-warn-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
                <span className="tabular-nums rk-truncate">{inboxItems.length} 项权限与待办待处理</span>
                <span className="rk-chev" style={{ display: 'inline-flex', alignItems: 'center' }}>
                  {rightChevronSvg}
                </span>
              </button>
            )}

            <div className="rk-sb-user-pill">
              <button
                type="button"
                className="rk-sb-user rk-sb-user-btn"
                data-avatar-trigger="true"
                aria-haspopup="menu"
                aria-expanded={Boolean(avatarMenuPos)}
                title="账号与设置"
                onClick={(e) => toggleAvatarMenu(e.currentTarget.closest('.rk-sb-user-pill') as HTMLElement ?? e.currentTarget)}
              >
                <div className="rk-sb-avatar">
                  {desktopBoot?.activeProfile.kind === 'cloud_team' ? 'CL' : 'RK'}
                </div>
                <div className="rk-sb-user-meta">
                  <div className="rk-sb-user-name rk-truncate">
                    {desktopBoot
                      ? desktopBoot.activeProfile.kind === 'cloud_team'
                        ? desktopBoot.activeProfile.name
                        : accountName
                      : accountName}
                  </div>
                  <div className="rk-sb-user-ver tabular-nums">
                    {desktopBoot?.activeProfile.kind === 'cloud_team' ? '云端' : 'Solo'} ·{' '}
                    {wsState === 'connected' ? '已连接' : wsState}
                  </div>
                </div>
              </button>
              <div className="rk-sb-user-controls">
                <button
                  type="button"
                  className={`rk-sb-msg-pill tabular-nums${inboxItems.length > 0 ? ' has-unread' : ''}`}
                  title="消息、权限审批与安全审计"
                  aria-label="待办与通知"
                  onClick={() => openRightTab('inbox')}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                    <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                  </svg>
                  <span>{inboxItems.length}</span>
                </button>
                <button
                  type="button"
                  className="rk-sb-circle-pill"
                  title={theme === 'light' ? '切换 Atom One 深色主题' : '切换 Atom One 浅色主题'}
                  aria-label="切换主题"
                  onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
                >
                  {theme === 'light' ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                      <circle cx="12" cy="12" r="4" />
                      <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* MINI RAIL BODY (64px · Exact Cindy Image 6 + Hover Flyouts) */}
        <div className="rk-sb-mini-body">
          <button type="button" className="rk-mini-icon-btn" title="新建" onClick={() => handleCreateTask()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v8M8 12h8" />
            </svg>
          </button>
          <button
            type="button"
            className={`rk-mini-icon-btn${mainView === 'mates' ? ' active' : ''}`}
            title="伙伴"
            onClick={() => setMainView('mates')}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
          </button>
          <button
            type="button"
            className={`rk-mini-icon-btn${mainView === 'flows' ? ' active' : ''}`}
            title="流程"
            onClick={() => setMainView('flows')}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <rect x="3" y="4" width="6" height="6" rx="1.5" />
              <rect x="15" y="4" width="6" height="6" rx="1.5" />
              <rect x="9" y="15" width="6" height="6" rx="1.5" />
              <path d="M9 7h6M6 10v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2" />
            </svg>
          </button>
          <button
            type="button"
            className={`rk-mini-icon-btn${mainView === 'project_wiki' ? ' active' : ''}`}
            title="知识库 (LLM Wiki)"
            onClick={() => setMainView('project_wiki')}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
            </svg>
          </button>
          <button
            type="button"
            className={`rk-mini-icon-btn${mainView === 'schedules' ? ' active' : ''}`}
            title="定时任务"
            onClick={() => setMainView('schedules')}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <circle cx="12" cy="12" r="9" />
              <polyline points="12 7 12 12 15.5 14" />
            </svg>
          </button>
          <button
            type="button"
            className="rk-mini-icon-btn"
            title="应用托管"
            onClick={() => {
              setMainView('apps');
              setAppWorkbenchTab('market');
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
            </svg>
          </button>
          <button
            type="button"
            className="rk-mini-icon-btn"
            title="Space 与 Git"
            onClick={() => {
              setMainView('apps');
              setAppWorkbenchTab('space');
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22" />
            </svg>
          </button>
          <button
            type="button"
            className="rk-mini-icon-btn"
            title="搜索 (Ctrl+K)"
            onClick={() => {
              setCmdOpen(true);
              setCmdQuery('');
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </button>

          {pinnedSessions.length + pinnedProjects.length > 0 && <div className="rk-mini-divider" />}

          {pinnedSessions.slice(0, 3).map((s) => (
            <button
              key={s.id}
              type="button"
              className={`rk-mini-pin${activeSessionId === s.id && mainView === 'session' ? ' active' : ''}`}
              title={s.title}
              onClick={() => handleSelectSession(s.id)}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M4 7h16M8 7v11m8-11v9a2 2 0 0 0 2 2" />
              </svg>
              <span className="rk-mini-pin-label">{s.title.slice(0, 4)}</span>
            </button>
          ))}

          <div className="rk-mini-divider" />

          <button
            type="button"
            className={`rk-mini-icon-btn${miniFlyout?.mode === 'projects' ? ' flyout-open' : ''}`}
            title="项目（悬停弹出项目列表）"
            onPointerEnter={(e) => openMiniFlyoutMenu('projects', e.currentTarget)}
            onPointerLeave={scheduleCloseMiniFlyout}
            onClick={(e) => openMiniFlyoutMenu('projects', e.currentTarget)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
            </svg>
          </button>

          <button
            type="button"
            className={`rk-mini-icon-btn${miniFlyout?.mode === 'sessions' ? ' flyout-open' : ''}`}
            title="会话（悬停弹出全部会话）"
            onPointerEnter={(e) => openMiniFlyoutMenu('sessions', e.currentTarget)}
            onPointerLeave={scheduleCloseMiniFlyout}
            onClick={(e) => openMiniFlyoutMenu('sessions', e.currentTarget)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </button>

          <div className="rk-mini-bottom">
            {inboxItems.length > 0 && (
              <button
                type="button"
                className="rk-mini-warn-btn"
                title={`${inboxItems.length} 项权限与待办待处理`}
                onClick={() => openRightTab('inbox')}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                  <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              </button>
            )}
            <button
              type="button"
              className="rk-sb-avatar"
              data-avatar-trigger="true"
              style={{ width: 32, height: 32 }}
              title="账号与设置"
              aria-haspopup="menu"
              aria-expanded={Boolean(avatarMenuPos)}
              onClick={(e) => toggleAvatarMenu(e.currentTarget)}
            >
              RK
            </button>
            <button
              type="button"
              className={`rk-sb-msg-pill rk-sb-msg-pill-mini tabular-nums${inboxItems.length > 0 ? ' has-unread' : ''}`}
              title="待办与通知"
              onClick={() => openRightTab('inbox')}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <span>{inboxItems.length}</span>
            </button>
          </div>
        </div>

        {/* Left Sidebar Right-Edge Drag Resizer */}
        <div
          className="rk-sb-resizer"
          title="拖拽调节侧栏宽度（210px–380px，拖窄至 150px 以下自动吸附为极简图标栏）"
          onPointerDown={handleLeftResizerDown}
        />
      </aside>

      {/* MINI RAIL HOVER FLYOUT (Projects & Sessions Quick Picker) */}
      {sbMini && miniFlyout && (
        <div
          className="rk-mini-flyout"
          style={{ top: `${miniFlyout.top}px` }}
          onPointerEnter={cancelCloseMiniFlyout}
          onPointerLeave={scheduleCloseMiniFlyout}
        >
          {miniFlyout.mode === 'projects' ? (
            miniFlyout.projectId ? (
              (() => {
                const proj = activeProjects.find((p) => p.id === miniFlyout.projectId);
                const list = proj ? sessionsForProject(proj) : [];
                return (
                  <>
                    <div className="rk-mf-head">
                      <button
                        type="button"
                        className="rk-mf-back-btn"
                        onClick={() => setMiniFlyout({ ...miniFlyout, projectId: null })}
                      >
                        {leftChevronSvg}
                        <span>{proj?.name ?? '项目'}</span>
                      </button>
                      <span className="rk-mf-meta tabular-nums">{list.length} 个任务</span>
                    </div>
                    <div className="rk-mf-list">
                      {list.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className={`rk-mf-row${activeSessionId === s.id ? ' selected' : ''}`}
                          onClick={() => handleSelectSession(s.id)}
                        >
                          <div className="rk-mf-row-left">
                            {s.status === 'running' && <span className="rk-task-dot running" />}
                            <div style={{ minWidth: 0 }}>
                              <div className="rk-mf-row-name">{s.title}</div>
                              <div className="rk-mf-row-sub font-mono">{s.workingDir}</div>
                            </div>
                          </div>
                          {s.updatedAtMs && <span className="rk-mf-row-right tabular-nums">{formatRelativeTime(s.updatedAtMs)}</span>}
                        </button>
                      ))}
                      {list.length === 0 && <div className="rk-sb-empty-hint">该项目暂无历史会话</div>}
                      <button
                        type="button"
                        className="rk-mf-row"
                        onClick={() => {
                          if (proj) setActiveProjectId(proj.id);
                          setMiniFlyout(null);
                          handleCreateTask(true);
                        }}
                      >
                        <span style={{ color: 'var(--text-secondary)', fontSize: 13 }}>+ 在此项目新建任务</span>
                      </button>
                    </div>
                  </>
                );
              })()
            ) : (
              <>
                <div className="rk-mf-head">
                  <span className="rk-mf-title">项目</span>
                  <span className="rk-mf-meta tabular-nums">{activeSessions.length} 个任务</span>
                </div>
                <div className="rk-mf-list">
                  {activeProjects.length === 0 ? (
                    <div className="rk-sb-empty-hint">暂无项目</div>
                  ) : (
                    activeProjects.map((p) => {
                      const cnt = sessionsForProject(p).length;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="rk-mf-row"
                          onClick={() => setMiniFlyout({ ...miniFlyout, projectId: p.id })}
                        >
                          <div className="rk-mf-row-left">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                            </svg>
                            <span className="rk-mf-row-name">{p.name}</span>
                          </div>
                          <span className="rk-mf-row-right tabular-nums">
                            <span>{cnt}</span>
                            {rightChevronSvg}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            )
          ) : (
            <>
              <div className="rk-mf-head">
                <span className="rk-mf-title">会话</span>
              </div>
              <div className="rk-mf-list">
                {standaloneSessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`rk-mf-row${activeSessionId === s.id ? ' selected' : ''}`}
                      onClick={() => handleSelectSession(s.id)}
                    >
                      <div className="rk-mf-row-left">
                        {s.status === 'running' && <span className="rk-task-dot running" />}
                        <div style={{ minWidth: 0 }}>
                          <div className="rk-mf-row-name">{s.title}</div>
                          <div className="rk-mf-row-sub font-mono">{s.workingDir}</div>
                        </div>
                      </div>
                      {s.updatedAtMs && <span className="rk-mf-row-right tabular-nums">{formatRelativeTime(s.updatedAtMs)}</span>}
                    </button>
                  ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* ================= CENTER MAIN STAGE ================= */}
      <main className="rk-main">
        <header className="rk-topbar">
          <div className="rk-topbar-left">
            {sbMini && (
              <div className="rk-sb-top-group" style={{ marginRight: 4 }}>
                <button type="button" className="rk-icon-btn" title="返回任务工作台" onClick={() => setMainView('session')}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                    <path d="M19 12H5m6-6-6 6 6 6" />
                  </svg>
                </button>
                <button type="button" className="rk-icon-btn" title="前往应用托管" onClick={() => setMainView('apps')}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                    <path d="M5 12h14m-6-6 6 6-6 6" />
                  </svg>
                </button>
              </div>
            )}
            <span className="rk-topbar-title">{topbarTitle}</span>
            {mainView === 'session' && topbarBranch && (
              <span
                className="rk-branch-tag font-mono"
                title={activeWorktree ? `隔离 Worktree：${activeWorktree.path}` : topbarBranch}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
                {topbarBranch}
              </span>
            )}
            {mainView === 'session' && activeWorktree && activeWorktree.status !== 'removed' && wsState === 'connected' && (
              <div className="rk-capsules" style={{ marginLeft: 4 }}>
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  title="查看当前 Worktree 的 Git Diff"
                  onClick={() => openRightTab('diff')}
                >
                  Diff
                </button>
                {desktopBridge && (
                  <button
                    type="button"
                    className="rk-btn-ghost-sm"
                    title={`在系统文件管理器中打开：${activeWorktree.path}`}
                    onClick={() => {
                      void desktopBridge.openPathInExplorer(activeWorktree.path).then((ok) => {
                        if (!ok) showToast(`无法打开目录：${activeWorktree.path}`);
                      });
                    }}
                  >
                    打开目录
                  </button>
                )}
                {activeWorktree.status === 'active' ? (
                  <button
                    type="button"
                    className="rk-btn-ghost-sm"
                    disabled={worktreeActionBusy}
                    title={`将 ${activeWorktree.branch} 合回主分支 (${activeProject?.defaultBranch || 'main'})`}
                    onClick={() => void handleMergeActiveWorktree()}
                  >
                    合回主分支
                  </button>
                ) : (
                  <span className="rk-pill-ok">已合并</span>
                )}
                <button
                  type="button"
                  className="rk-btn-ghost-sm"
                  disabled={worktreeActionBusy}
                  title="移除该隔离 Worktree 目录并释放磁盘空间"
                  onClick={() => void handleRemoveActiveWorktree()}
                >
                  清理
                </button>
              </div>
            )}
            {wsState !== 'connected' && (
              <span className="rk-pill tabular-nums">
                <span className="rk-dot" data-state={wsState} /> {wsState}
              </span>
            )}
          </div>

          <div className="rk-topbar-right">
            {mainView === 'session' && Boolean(activeSession) && wsState === 'connected' && (
              <button
                type="button"
                className="rk-btn-ghost-sm"
                title="将当前对话专家沉淀为可复用 AI 伙伴，供项目 SOP 画布优先复用"
                onClick={() => {
                  const baseSlug = (activeSession?.title ?? 'coding-expert')
                    .toLowerCase()
                    .replace(/[^a-z0-9-]+/g, '-')
                    .replace(/^-+|-+$/g, '') || `expert-${Date.now().toString().slice(-4)}`;
                  setSaveTmSlug(baseSlug.slice(0, 32));
                  setSaveTmName(activeSession?.title || '编码专家伙伴');
                  setSaveTmRole('developer');
                  setSaveTmPrompt(`你是专注于「${activeSession?.title || '工程研发'}」领域的专家 AI 伙伴，负责产出可验证的实现并同步更新项目 Wiki。`);
                  setSaveTmOpen(true);
                }}
              >
                + 沉淀为伙伴
              </button>
            )}
            {mainView === 'session' && (orcaTeam?.status === 'active' || orcaSplitOpen) && (
              <button
                type="button"
                className={`rk-collab-pill${orcaSplitOpen ? ' active' : ''}`}
                title={orcaSplitOpen ? '折叠 Orca 协同主分屏' : '展开 Orca 协同主分屏'}
                aria-label="Orca 多 Agent 协同分屏"
                onClick={() => setOrcaSplitOpen((v) => !v)}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M12 4v16" />
                </svg>
                <span className="tabular-nums">
                  Orca · {orcaWorkers.filter((w) => w.status !== 'archived').length}
                </span>
              </button>
            )}
          </div>
        </header>

        {!isNoRightPanelView && !rpOpen && (
          <button
            type="button"
            className="rk-icon-btn rk-stage-panel-toggle"
            title="打开右侧面板 / 应用栏"
            aria-label="切换右侧面板"
            onClick={() => openRightTab(rpOpenTabs.length > 0 ? rpActiveTab : 'launcher')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M15 4v16" />
            </svg>
          </button>
        )}

        {wsState !== 'connected' && (
          <div className="rk-connect-banner">
            <input
              className="rk-field font-mono"
              style={{ maxWidth: 240 }}
              value={wsUrl}
              onChange={(e) => setWsUrl(e.target.value)}
              aria-label="Daemon WS URL"
            />
            <input
              className="rk-field font-mono"
              style={{ maxWidth: 260 }}
              type="password"
              placeholder="local_access_token"
              value={wsToken}
              onChange={(e) => setWsToken(e.target.value)}
              aria-label="Local Access Token"
            />
            <button type="button" className="rk-btn-solid" onClick={() => connectWith(wsUrl, wsToken)}>
              连接本机 Daemon
            </button>
          </div>
        )}

        {/* Unified Project Space Strip: shown only on session so 流程 / 伙伴 / 知识库 / 定时任务 stay pure full-width views */}
        {activeProject && mainView !== 'apps' && !isNoRightPanelView && (
          <div className="rk-proj-space-bar" role="navigation" aria-label="项目三要素空间">
            <div className="rk-capsules">
              <strong style={{ fontSize: 13 }}>{activeProject.name}</strong>
              <span className="rk-pill font-mono">
                {activeProject.deploymentTarget === 'cloud_ready' ? '本地先研 · 云端就绪' : '本地项目'}
              </span>
              {activeProject.repoUrl && (
                <span className="rk-pill font-mono rk-truncate" style={{ maxWidth: 220 }} title={activeProject.repoUrl}>
                  Git: {activeProject.defaultBranch || 'main'}
                </span>
              )}
            </div>
            <div className="rk-capsules">
              <button
                type="button"
                className="rk-btn-outline"
                onClick={() => setMainView('flows')}
              >
                流程
              </button>
              <button
                type="button"
                className="rk-btn-outline"
                onClick={() => setMainView('mates')}
              >
                伙伴 (AI / 真人)
              </button>
              <button
                type="button"
                className="rk-btn-outline"
                onClick={() => setMainView('project_wiki')}
              >
                知识库 (LLM Wiki)
              </button>
              <button
                type="button"
                className="rk-btn-solid"
                onClick={() => void ensureAndOpenProjectControlSession(activeProject)}
              >
                项目主控 / Orca
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                title="后期配置 GitLab 仓库、本机/云端多租户运行位置与独立 SOP 绑定"
                onClick={() => void openProjectSettingsModal(activeProject)}
              >
                项目设置
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                title="导出项目可移植包（含伙伴/流程/LLM Wiki/raw 清单），便于后期上云迁移"
                onClick={() => void handleExportProjectBundle()}
              >
                导出项目包
              </button>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                title="完成并归档当前项目（自动生成结项总结与不可变快照）"
                onClick={() => {
                  setArchiveProjectTarget(activeProject);
                  setArchiveSummaryNote('');
                  setArchiveCreateL5Snapshot(true);
                }}
              >
                归档
              </button>
            </div>
          </div>
        )}

        {workflowsMounted && (
          <div
            style={{
              display: isWorkflowSectionView ? 'flex' : 'none',
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              width: '100%',
            }}
          >
            <WorkflowWorkbench
              connected={wsState === 'connected'}
              workingDir={activeProject?.rootPath ?? currentWorkingDir}
              {...(activeProject?.id ? { projectId: activeProject.id, projectName: activeProject.name } : {})}
              section={(isWorkflowSectionView ? mainView : 'flows') as WorkflowWorkbenchSection}
              activeTabOverride={workflowWorkbenchTab}
              onTabChange={setWorkflowWorkbenchTab}
              onRequestSection={(sec) => setMainView(sec)}
              openCanvasNonce={workflowOpenCanvasNonce}
              {...(workflowTargetRunId ? { initialRunId: workflowTargetRunId } : {})}
              modelGroups={routes.map((r) => r.group)}
              invokeRpc={invokeAppRpc}
              subscribeWorkflowRun={subscribeChildWorkflowRun}
              subscribeSession={subscribeChildSession}
              onOpenSession={(sid) => handleSelectSession(sid)}
            onBorrowWorkspace={(dir, runId) => {
              void (async () => {
                if (!clientRef.current) return;
                const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
                  title: `借用 SOP 工作区 (${runId.slice(-6)})`,
                  harness: 'pi',
                  modelGroup: routes[0]?.group ?? 'standard',
                  workingDir: dir,
                  permissionMode: 'workspace-write',
                  ...(activeProject?.id ? { projectId: activeProject.id } : {}),
                });
                await clientRef.current
                  .rpc('workflow-orchestrator.bindWorkspaceRun', {
                    runId,
                    workingDir: dir,
                    workspaceRunId: created.id,
                  })
                  .catch(() => {});
                setSessions((prev) => [created, ...prev]);
                handleSelectSession(created.id);
                showToast(`已借用工作区 ${dir}，修改完成后可回 SOP 断点续跑`);
              })();
            }}
            onStartChatWithTeammate={(tm: TeammateRecord) => {
              void (async () => {
                if (!clientRef.current) return;
                let tmDir = activeProject?.rootPath ?? '';
                if (!tmDir) {
                  const alloc = await clientRef.current
                    .rpc<{ workingDir: string; isolated: boolean }>('workspace-node.allocateTeammateWorkspace', {
                      teammateSlug: tm.slug,
                    })
                    .catch(() => null);
                  tmDir = alloc?.workingDir || currentWorkingDir;
                }
                const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
                  title: `与 ${tm.displayName} 对话`,
                  harness: tm.defaultHarness,
                  modelGroup: tm.modelPolicy.primaryRoute,
                  workingDir: tmDir,
                  permissionMode: tm.permissionMode,
                  teammateSlug: tm.slug,
                  ...(activeProject?.id ? { projectId: activeProject.id } : {}),
                });
                setSessions((prev) => [created, ...prev]);
                handleSelectSession(created.id);
                showToast(`已开启与 AI 伙伴「${tm.displayName}」的 1v1 会话`);
              })();
            }}
            onLaunchBlueprintInOrca={(bp: TeamBlueprintRecord) => {
              void (async () => {
                if (!clientRef.current) return;
                const leadSes = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
                  title: `Orca · ${bp.name}`,
                  harness: 'pi',
                  modelGroup: routes[0]?.group ?? 'standard',
                  workingDir: currentWorkingDir,
                  permissionMode: 'workspace-write',
                  ...(activeProject?.id ? { projectId: activeProject.id } : {}),
                });
                setSessions((prev) => [leadSes, ...prev]);
                handleSelectSession(leadSes.id);
                const started = await clientRef.current.rpc<{ team: OrcaTeamRecord }>('orca-coordinator.startTeam', {
                  leadSessionId: leadSes.id,
                  title: bp.name,
                  workingDir: currentWorkingDir,
                  ...(activeProject?.id ? { projectId: activeProject.id } : {}),
                });
                await clientRef.current.rpc('orca-coordinator.createWorkers', {
                  teamId: started.team.id,
                  workers: bp.members.flatMap((m) =>
                    Array.from({ length: m.count }, (_, idx) => ({
                      role: m.teammateSlug,
                      label: m.label ? `${m.label}${m.count > 1 ? `-${idx + 1}` : ''}` : `${m.teammateSlug}-${idx + 1}`,
                      harness: 'pi' as RuntimeKind,
                      worktreeMode: m.worktreeMode ?? (activeProject?.isGit ? 'isolated_worktree' : 'shared_root'),
                    })),
                  ),
                });
                setOrcaSplitOpen(true);
                await refreshOrcaState(clientRef.current, leadSes.id);
                showToast(`已按班底蓝图「${bp.name}」拉起 Orca 小队`);
              })();
            }}
            />
          </div>
        )}

        {isWorkflowSectionView ? null : mainView === 'project_wiki' ? (
          <KnowledgeHubView
            connected={wsState === 'connected'}
            projects={projects}
            {...(activeProject?.id ? { activeProjectId: activeProject.id } : {})}
            onSelectProject={(pid) => setActiveProjectId(pid)}
            invokeKmRpc={invokeKmRpc}
            onNotice={showToast}
          />
        ) : mainView === 'apps' ? (
          <AppHostingWorkbench
            connected={wsState === 'connected'}
            theme={theme}
            sandboxOrigin={sandboxOrigin}
            externalTab={appWorkbenchTab}
            launchInSidePanel
            onTabChange={setAppWorkbenchTab}
            onSelectActiveApp={(appId) => {
              if (appId) openHostedAppInSidePanel(appId);
            }}
            onInstallsChanged={setHostedInstalls}
            invokeRpc={invokeAppRpc}
          />
        ) : (
          <div className={`rk-stage-split${orcaSplitOpen ? ' split-open' : ''}`}>
            <div className="rk-stage-lead-pane">
              {Boolean(activeSession) && (activeProject?.id || activeSession?.projectId) && (
                <ProjectSopControlCard
                  connected={wsState === 'connected'}
                  projectId={activeProject?.id ?? activeSession!.projectId!}
                  {...(activeProject?.name ? { projectName: activeProject.name } : {})}
                  workingDir={activeProject?.rootPath ?? activeSession?.workingDir ?? (defaultWorkspaceRoot || '.')}
                  {...(workflowTargetRunId ? { focusRunId: workflowTargetRunId } : {})}
                  invokeRpc={invokeAppRpc}
                  subscribeWorkflowRun={subscribeChildWorkflowRun}
                  subscribeSession={subscribeChildSession}
                  onOpenSession={(sid) => handleSelectSession(sid)}
                  onOpenWorkflowCanvas={(runId) => {
                    if (runId) setWorkflowTargetRunId(runId);
                    setWorkflowOpenCanvasNonce((n) => n + 1);
                    setMainView('flows');
                  }}
                  onOpenPreviewUrl={(url) => window.open(url, '_blank', 'noopener')}
                  onNotify={(msg) => showToast(msg)}
                />
              )}
              <SessionWorkbench
                bridge={bridge}
                connected={wsState === 'connected'}
                activeSession={activeSession}
                defaultWorkingDir={activeProject?.rootPath ?? ''}
                defaultIsGit={activeProject ? activeProject.isGit : false}
                defaultSourceKind={activeProject?.sourceKind ?? 'local_dir'}
                defaultDriver={activeProject?.defaultDriver ?? 'local_worktree'}
                {...(activeProject?.repoUrl ? { defaultRepoUrl: activeProject.repoUrl } : {})}
                driverCapabilities={driverCapabilities}
                {...(activeProject?.name ? { activeProjectName: activeProject.name } : {})}
                activeProjectId={activeProject?.id ?? null}
                availableProjects={activeProjects.map((p) => ({
                  id: p.id,
                  name: p.name,
                  rootPath: p.rootPath,
                  ...(p.repoUrl ? { repoUrl: p.repoUrl } : {}),
                  ...(p.sourceKind ? { sourceKind: p.sourceKind } : {}),
                  ...(p.deploymentTarget ? { deploymentTarget: p.deploymentTarget } : {}),
                  isGit: p.isGit,
                  ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
                }))}
                onSelectProject={(pid) => {
                  setNewProjectDraftMode(false);
                  setDraftProjectDir('');
                  setActiveProjectId(pid ?? '');
                  if (!pid) {
                    setGitInspection(null);
                    setSelectedBaseRef('');
                  }
                }}
                onOpenNewProject={() => {
                  setActiveProjectId('');
                  setNewProjectDraftMode(true);
                  setNewProjectName('');
                  setDraftProjectDir('');
                  setGitInspection(null);
                  setSelectedBaseRef('');
                }}
                gitInspection={gitInspection}
                gitInspectLoading={gitInspectLoading}
                gitFetching={gitFetching}
                onFetchGitRemote={handleFetchGitRemote}
                worktreePolicyState={worktreePolicyState}
                selectedBaseRef={selectedBaseRef}
                onSelectBaseRef={setSelectedBaseRef}
                onChangeWorktreePolicy={handleChangeWorktreePolicy}
                onDraftWorkingDirChange={setDraftProjectDir}
                {...(topbarBranch ? { worktreeBranch: topbarBranch } : {})}
                newProjectMode={newProjectDraftMode}
                newProjectName={newProjectName}
                onNewProjectNameChange={setNewProjectName}
                newProjectDeployment={newProjectDeployment}
                onNewProjectDeploymentChange={setNewProjectDeployment}
                onCancelNewProjectMode={() => setNewProjectDraftMode(false)}
                {...(desktopBridge
                  ? {
                      onPickWorkingDir: (currentDir?: string) => {
                        const fallbackDir =
                          currentDir && currentDir !== '.' ? currentDir : defaultWorkspaceRoot || undefined;
                        return desktopBridge.pickDirectory({
                          title: '选择本地项目工作目录',
                          ...(fallbackDir ? { defaultPath: fallbackDir } : {}),
                        });
                      },
                    }
                  : {})}
                mentionWorkflows={mentionWorkflows.map((w) => ({
                  id: w.id,
                  slug: w.slug,
                  name: w.name,
                  ...(w.bindingKind ? { bindingKind: w.bindingKind } : {}),
                }))}
                mentionTeammates={mentionTeammates.map((t) => ({
                  slug: t.slug,
                  displayName: t.displayName,
                  kind: t.kind,
                  roleCategory: t.roleCategory,
                }))}
                mentionWikiPages={mentionWikiPages.map((p) => ({ path: p.path, title: p.title }))}
                onReadWikiExcerpt={async (wikiPath) => {
                  const pid = activeProject?.id ?? activeSession?.projectId;
                  if (!clientRef.current || !pid) return null;
                  const pg = await clientRef.current
                    .rpc<WikiPageRecord>('knowledge-memory.wikiRead', { projectId: pid, path: wikiPath })
                    .catch(() => null);
                  return pg ? `# ${pg.title} (${pg.path}@v${pg.version})\n${pg.content}` : null;
                }}
                availableHarnesses={availableHarnesses}
                modelGroups={routes.map((r) => r.group)}
                modelCatalog={modelCatalog}
                recentSessions={activeSessions.map((s) => ({ id: s.id, title: s.title }))}
                installedApps={hostedInstalls.map((ins) => ({
                  appId: ins.appId,
                  slug: ins.appSlug ?? ins.appId,
                  name: ins.appName ?? ins.appSlug ?? ins.appId,
                  version: ins.installedVersion,
                  channel: ins.channelFollow,
                }))}
                budgetSummary={{
                  spentMicros: totalCostMicros,
                  ...(dailyBudgetLimitMicros ? { dailyLimitMicros: dailyBudgetLimitMicros } : {}),
                }}
                events={events}
                streamingText={streamingText}
                streamingThinking={streamingThinking}
                activeTools={activeTools}
                isStreaming={isStreaming}
                pendingApprovals={approvals}
                pendingQuestions={questions}
                sessionStats={sessionStats}
                workLedger={workLedger}
                queuedTurns={queuedTurns}
                checkpoints={checkpoints}
                pendingExternalAttachments={externalAttachments}
                onConsumeExternalAttachments={() => setExternalAttachments([])}
                onSendPrompt={handleSendPrompt}
                onEnqueueTurn={handleEnqueueTurn}
                onUpdateQueuedTurn={handleUpdateQueuedTurn}
                onCancelQueuedTurn={handleCancelQueuedTurn}
                onPromoteQueuedTurnToSteer={handlePromoteQueuedTurnToSteer}
                onRewindToCheckpoint={handleRewindToCheckpoint}
                onUpdateSession={handleUpdateSession}
                onCompactSession={handleCompactSession}
                onSteerTurn={handleSteerTurn}
                onInterruptTurn={handleInterruptTurn}
                onSwitchHarness={handleSwitchHarness}
                onResolveApproval={handleResolveApproval}
                onAnswerQuestion={handleAnswerQuestion}
                onSearchFiles={searchFiles}
                onReadFileExcerpt={readFileExcerpt}
                onOpenHostedApp={openHostedAppInSidePanel}
                onOpenModelSettings={() => openSettingsPage('providers')}
                onSelectSessionRef={handleSelectSession}
                onNewTask={() => handleCreateTask()}
                orcaMode={{
                  pendingEnabled: pendingOrcaMode,
                  teamActive: Boolean(orcaTeam && orcaTeam.status === 'active'),
                  workerCount: orcaWorkers.filter((w) => w.status !== 'archived').length,
                  runningCount: orcaWorkers.filter((w) => w.status === 'running').length,
                  splitOpen: orcaSplitOpen,
                  savedTeams: orcaSavedTeams.map((st) => ({
                    id: st.id,
                    name: st.name,
                    memberCount: st.members.length,
                  })),
                  selectedSavedTeamId: pendingOrcaSavedTeamId,
                  onSelectPendingOrca: (enabled, savedId) => {
                    setPendingOrcaMode(enabled);
                    setPendingOrcaSavedTeamId(savedId ?? '');
                  },
                  onStartNow: async (savedId) => {
                    if (!activeSession) return;
                    await startOrcaTeamForSession({
                      leadSessionId: activeSession.id,
                      title: activeSession.title,
                      workingDir: activeSession.workingDir,
                      ...(activeSession.projectId
                        ? { projectId: activeSession.projectId }
                        : activeProject?.id
                          ? { projectId: activeProject.id }
                          : {}),
                      isGit: activeProject?.isGit ?? true,
                      permissionMode: activeSession.permissionMode,
                      modelGroup: activeSession.modelGroup,
                      ...(savedId ? { savedTeamId: savedId } : {}),
                    });
                  },
                  onToggleSplit: () => setOrcaSplitOpen((v) => !v),
                }}
              />
            </div>

            {orcaSplitOpen && (
              <section className="rk-stage-orca-pane" aria-label="Orca 多 Agent 协同主工作区">
                <div className="rk-stage-orca-head">
                  <div className="rk-orca-head-main">
                    <span className="rk-pill-ok">Orca 协同分屏</span>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      左侧 Lead 统筹 · 右侧多 Worker 并行执行
                    </span>
                  </div>
                  <button
                    type="button"
                    className="rk-icon-btn"
                    title="折叠 Orca 协同分屏"
                    onClick={() => setOrcaSplitOpen(false)}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                </div>
                <div className="rk-stage-orca-body">
                  <OrcaSplitView
                    connected={wsState === 'connected'}
                    leadSessionId={activeSessionId}
                    workingDir={currentWorkingDir}
                    {...(activeSession?.projectId
                      ? { projectId: activeSession.projectId }
                      : activeProject?.id
                        ? { projectId: activeProject.id }
                        : {})}
                    team={orcaTeam}
                    workers={orcaWorkers}
                    savedTeams={orcaSavedTeams}
                    modelGroups={routes.map((r) => r.group)}
                    invokeOrcaRpc={invokeOrcaRpc}
                    subscribeSession={subscribeChildSession}
                    onTeamChanged={() => {
                      if (clientRef.current) void refreshOrcaState(clientRef.current, activeSessionId);
                    }}
                    onOpenWorkerDiff={(dir) => {
                      openRightTab('diff');
                      void refreshDiff(dir);
                    }}
                    onOpenWorkerSession={(sid) => handleSelectSession(sid)}
                  />
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      {/* ================= RIGHT SIDE PANEL (Resizable 300..780px + Multi-Tab Apps & Inspector) ================= */}
      {rpOpen && !isNoRightPanelView && (
        <aside
          className={`rk-right-panel${rpResizing ? ' resizing' : ''}`}
          style={{ width: `${rpWidth}px` }}
        >
          <div
            className="rk-rp-resizer"
            title="拖拽调节右侧栏宽度（300px–780px，拖窄至 160px 以下自动关闭）"
            onPointerDown={handleRightResizerDown}
          />
          {rpResizing && <div className="rk-rp-width-hint tabular-nums">{rpWidth}px</div>}

          <div className="rk-rp-top">
            <div className="rk-rp-tabs">
              {rpOpenTabs.map((t) => (
                <div
                  key={t.id}
                  className={`rk-rp-tab${rpActiveTab === t.id ? ' active' : ''}`}
                  role="button"
                  aria-label={t.label}
                  tabIndex={0}
                  onClick={() => openRightTab(t.id, t.label)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') openRightTab(t.id, t.label);
                  }}
                >
                  {t.isApp && (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="3" y="3" width="18" height="18" rx="3" />
                      <path d="M3 9h18" />
                    </svg>
                  )}
                  <span className="rk-truncate" style={{ maxWidth: 120 }}>
                    {t.label}
                  </span>
                  <button
                    type="button"
                    className="rk-rp-tab-close"
                    aria-label={`关闭 ${t.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeRightTab(t.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                type="button"
                className={`rk-icon-btn${rpActiveTab === 'launcher' ? ' active' : ''}`}
                title="添加面板"
                aria-label="添加面板"
                onClick={() => setRpActiveTab('launcher')}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <div className="rk-sb-top-group">
              <button
                type="button"
                className="rk-icon-btn"
                title="加宽 / 还原面板宽度"
                onClick={() => {
                  const maxW = getRightPanelMaxAllowed();
                  setRpWidth((cur) => (cur < maxW - 60 ? Math.min(640, maxW) : 360));
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                </svg>
              </button>
              <button type="button" className="rk-icon-btn" title="关闭右侧栏" onClick={() => setRpOpen(false)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          <div className={`rk-rp-body${activeRightAppId ? ' app-flush' : ''}`}>
            {rpActiveTab === 'launcher' ? (
              <div className="rk-launcher">
                <div className="rk-launcher-eyebrow">右侧栏</div>
                <h2 className="rk-launcher-title">添加面板</h2>
                <p className="rk-launcher-sub">
                  在右侧打开托管微应用、浏览文件、代码审查或运行终端，与左侧主任务并行协作。
                </p>

                <div className="rk-launcher-list">
                  {hostedInstalls.map((ins) => (
                    <button
                      key={ins.id}
                      type="button"
                      className="rk-launcher-item"
                      onClick={() => openHostedAppInSidePanel(ins.appId)}
                    >
                      <div className="rk-launcher-ic">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                          <rect x="3" y="3" width="18" height="18" rx="3" />
                          <path d="M3 9h18" />
                        </svg>
                      </div>
                      <div className="rk-launcher-info">
                        <div className="rk-launcher-name">{ins.appName ?? ins.appSlug ?? ins.appId}</div>
                        <div className="rk-launcher-desc font-mono">
                          隔离沙箱运行 · v{ins.installedVersion} ({ins.channelFollow})
                        </div>
                      </div>
                      <div className="rk-launcher-right">
                        <span className="rk-pill-ok">应用</span>
                        {rightChevronSvg}
                      </div>
                    </button>
                  ))}

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('files')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <path d="M14 2v6h6" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">文件浏览器</div>
                      <div className="rk-launcher-desc">浏览工作目录中的源码与预览文件</div>
                    </div>
                    <div className="rk-launcher-right">{rightChevronSvg}</div>
                  </button>

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('diff')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <rect x="3" y="3" width="18" height="18" rx="2" />
                        <path d="M9 12h6M12 9v6" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">审查 (Diff)</div>
                      <div className="rk-launcher-desc">查看 Git 改动、Worktree 与单文件回滚</div>
                    </div>
                    <div className="rk-launcher-right">
                      <span className="font-mono">Ctrl+D</span>
                      {rightChevronSvg}
                    </div>
                  </button>

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('inbox')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">待办与审批</div>
                      <div className="rk-launcher-desc">高危权限确认与不可变安全审计日志</div>
                    </div>
                    <div className="rk-launcher-right">
                      {inboxItems.length > 0 && <span className="rk-pill-warn tabular-nums">{inboxItems.length}</span>}
                      {rightChevronSvg}
                    </div>
                  </button>

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('terminal')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <polyline points="4 17 10 11 4 5" />
                        <line x1="12" y1="19" x2="20" y2="19" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">终端 (PTY)</div>
                      <div className="rk-launcher-desc">运行交互式命令并查看实时输出</div>
                    </div>
                    <div className="rk-launcher-right">
                      <span className="font-mono">Ctrl+`</span>
                      {rightChevronSvg}
                    </div>
                  </button>

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('ecosystem')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <path d="M12 3a6 6 0 0 0-6 6c0 2.5 1.5 4.2 3 5.5V17h6v-2.5c1.5-1.3 3-3 3-5.5a6 6 0 0 0-6-6Z" />
                        <path d="M9 21h6" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">记忆 · Skills · 外部 MCP</div>
                      <div className="rk-launcher-desc">跨引擎长期记忆、项目技能信任门禁与防投毒 MCP 网关</div>
                    </div>
                    <div className="rk-launcher-right">{rightChevronSvg}</div>
                  </button>

                  <button type="button" className="rk-launcher-item" onClick={() => openRightTab('gateway')}>
                    <div className="rk-launcher-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                        <path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48 2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48 2.83-2.83" />
                      </svg>
                    </div>
                    <div className="rk-launcher-info">
                      <div className="rk-launcher-name">模型与微美元账本</div>
                      <div className="rk-launcher-desc">加密供应商密钥、路由组与预算上限</div>
                    </div>
                    <div className="rk-launcher-right">
                      <span className="tabular-nums">${totalCostUsd.toFixed(3)}</span>
                      {rightChevronSvg}
                    </div>
                  </button>
                </div>

                <div className="rk-launcher-foot">拖动左边缘可自由调节宽度（300px–780px）</div>
              </div>
            ) : activeRightAppId ? (
              <HostedAppSidePanelRunner
                connected={wsState === 'connected'}
                theme={theme}
                sandboxOrigin={sandboxOrigin}
                appId={activeRightAppId}
                invokeRpc={invokeAppRpc}
                onOpenFiles={() => openRightTab('files')}
                onOpenMarketManage={() => {
                  setMainView('apps');
                  setAppWorkbenchTab('manage');
                }}
              />
            ) : rpActiveTab === 'inbox' ? (
              <div className="rk-rp-stack">
                <div className="rk-section-label">5 级注意力收件箱 · 待处理 ({inboxItems.length})</div>
                {approvals.map((apr) => (
                  <div key={apr.id} className="rk-flat-card">
                    <div className="rk-approval-head">
                      <span className="rk-pill-warn">P0 · 工具审批</span>
                      <span className="font-mono" style={{ fontSize: 12 }}>{apr.toolName}</span>
                    </div>
                    <div style={{ fontSize: 12.5 }}>{apr.reason}</div>
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-btn-solid"
                        onClick={() => void handleResolveApproval(apr.id, 'approved', { scope: 'once' })}
                      >
                        允许一次
                      </button>
                      <button
                        type="button"
                        className="rk-btn-danger"
                        onClick={() => void handleResolveApproval(apr.id, 'denied')}
                      >
                        拒绝
                      </button>
                    </div>
                  </div>
                ))}
                {orcaWorkers
                  .filter((w) => w.status === 'error')
                  .map((w) => (
                    <div key={`err-${w.id}`} className="rk-flat-card">
                      <div className="rk-approval-head">
                        <span className="rk-pill-warn">P1 · Orca Worker 异常</span>
                        <span className="font-mono" style={{ fontSize: 12 }}>{w.label}</span>
                      </div>
                      <div style={{ fontSize: 12.5 }}>{w.lastError ?? 'Worker 执行失败，请检查并重试'}</div>
                      <div className="rk-capsules">
                        <button
                          type="button"
                          className="rk-btn-solid"
                          onClick={() => {
                            if (clientRef.current && orcaTeam) {
                              void clientRef.current
                                .rpc('orca-coordinator.switchFocus', { teamId: orcaTeam.id, workerRef: w.id })
                                .catch(() => {});
                            }
                            setMainView('session');
                            setOrcaSplitOpen(true);
                          }}
                        >
                          查看 Worker
                        </button>
                      </div>
                    </div>
                  ))}
                {waitingWfRuns.map((wr) => (
                  <div key={`gate-${wr.id}`} className="rk-flat-card">
                    <div className="rk-approval-head">
                      <span className="rk-pill-warn">P1 · SOP 人工关卡</span>
                      <span className="font-mono" style={{ fontSize: 12 }}>{wr.workflowSlug}</span>
                    </div>
                    <div style={{ fontSize: 12.5 }}>
                      节点 {wr.pendingGateNodeId ?? '人工审阅'} 等待审批或打回返工
                    </div>
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-btn-solid"
                        onClick={() => {
                          setWorkflowTargetRunId(wr.id);
                          setWorkflowWorkbenchTab('runs');
                          setMainView('flows');
                        }}
                      >
                        前往流程审阅
                      </button>
                    </div>
                  </div>
                ))}
                {questions.map((q) => (
                  <div key={q.id} className="rk-flat-card">
                    <div className="rk-approval-head">
                      <span className="rk-pill">P2 · 异步提问</span>
                      <span className="font-mono" style={{ fontSize: 11 }}>{q.sessionId}</span>
                    </div>
                    <div style={{ fontSize: 12.5 }}>{q.prompt}</div>
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-btn-outline"
                        onClick={() => handleSelectSession(q.sessionId)}
                      >
                        跳转会话回复
                      </button>
                    </div>
                  </div>
                ))}
                {inboxItems.length === 0 && <div className="rk-sb-empty-hint">当前无阻塞待办项。</div>}

                <div className="rk-section-label">SOP 节点完成度与运行回执 ({recentWfRuns.length})</div>
                {recentWfRuns.length === 0 ? (
                  <div className="rk-sb-empty-hint">暂无 SOP 运行回执记录。</div>
                ) : (
                  recentWfRuns.slice(0, 10).map((r) => {
                    const totalNodes = r.definitionSnapshot?.nodes?.length ?? 0;
                    const statusLabel =
                      r.status === 'succeeded'
                        ? '已完成'
                        : r.status === 'running' || r.status === 'queued'
                          ? '执行中'
                          : r.status === 'waiting_human'
                            ? '待人工审批'
                            : r.status === 'cancelled'
                              ? '已取消'
                              : '失败';
                    return (
                      <div key={`rec-${r.id}`} className="rk-flat-card" style={{ gap: 5 }}>
                        <div className="rk-approval-head">
                          <span className="font-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                            @{r.workflowSlug}
                          </span>
                          <span
                            className={
                              r.status === 'succeeded'
                                ? 'rk-pill-ok'
                                : r.status === 'failed' || r.status === 'waiting_human' || r.status === 'running'
                                  ? 'rk-pill-warn'
                                  : 'rk-pill'
                            }
                          >
                            {statusLabel}
                          </span>
                        </div>
                        <div className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                          {r.id.slice(-8)} · {totalNodes} 节点 · ${(r.spentMicros / 1_000_000).toFixed(4)}
                          {r.pendingGateNodeId ? ` · 卡点 ${r.pendingGateNodeId}` : ''}
                        </div>
                        {r.error && (
                          <div style={{ fontSize: 11.5, color: 'var(--status-danger)' }}>{r.error.slice(0, 120)}</div>
                        )}
                        <div className="rk-capsules">
                          <button
                            type="button"
                            className="rk-btn-ghost-sm"
                            onClick={() => {
                              setWorkflowTargetRunId(r.id);
                              setWorkflowWorkbenchTab('runs');
                              setMainView('flows');
                            }}
                          >
                            {r.status === 'waiting_human' ? '立即审批 ↗' : '查看节点详情 ↗'}
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}

                <div className="rk-section-label">不可变安全审计日志 ({auditLogs.length})</div>
                {auditLogs.map((a) => (
                  <div key={a.id} className="rk-stream-row">
                    <span className="font-mono">{a.action}</span>
                    <span className="rk-stream-body font-mono rk-truncate">{a.resourceId}</span>
                  </div>
                ))}
              </div>
            ) : rpActiveTab === 'ecosystem' ? (
              <EcosystemPanel
                connected={wsState === 'connected'}
                workingDir={currentWorkingDir}
                projectId={activeSession?.projectId ?? activeProject?.id ?? ''}
                projectName={
                  projects.find((p) => p.id === (activeSession?.projectId ?? activeProject?.id))?.name ??
                  activeProject?.name ??
                  ''
                }
                invokeKmRpc={invokeKmRpc}
              />
            ) : rpActiveTab === 'gateway' ? (
              <div className="rk-rp-stack">
                <div className="rk-flat-card">
                  <strong style={{ fontSize: 13 }}>模型 Provider 配置（DPAPI 加密）</strong>
                  <input
                    className="rk-field font-mono"
                    placeholder="Provider 标识 (如 deepseek / claude-prod)"
                    value={providerIdInput}
                    onChange={(e) => setProviderIdInput(e.target.value)}
                  />
                  <div className="rk-capsules">
                    <select
                      className="rk-field"
                      value={providerGroup}
                      onChange={(e) => setProviderGroup(e.target.value as typeof providerGroup)}
                    >
                      <option value="all">应用到全部组</option>
                      <option value="fast">fast</option>
                      <option value="standard">standard</option>
                      <option value="expert">expert</option>
                      <option value="vision-cua">vision-cua</option>
                    </select>
                    <select
                      className="rk-field"
                      value={providerProtocol}
                      onChange={(e) => setProviderProtocol(e.target.value as typeof providerProtocol)}
                    >
                      <option value="openai-chat">OpenAI 兼容</option>
                      <option value="anthropic-messages">Anthropic Claude</option>
                      <option value="gemini-native">Google Gemini</option>
                    </select>
                  </div>
                  <input
                    className="rk-field font-mono"
                    placeholder="Base URL (如 https://api.openai.com/v1)"
                    value={providerBaseUrl}
                    onChange={(e) => setProviderBaseUrl(e.target.value)}
                  />
                  <input
                    className="rk-field font-mono"
                    placeholder="Model ID (如 claude-sonnet-4 / gpt-4o)"
                    value={providerModelId}
                    onChange={(e) => setProviderModelId(e.target.value)}
                  />
                  <input
                    className="rk-field font-mono"
                    type="password"
                    placeholder="API Key（留空则保留已加密的旧 Key）"
                    value={providerApiKey}
                    onChange={(e) => setProviderApiKey(e.target.value)}
                  />
                  <div className="rk-capsules">
                    <button type="button" className="rk-btn-outline" onClick={() => void handleTestProvider()}>
                      测试连通性
                    </button>
                    <button type="button" className="rk-btn-solid" onClick={() => void handleSaveProvider()}>
                      加密保存
                    </button>
                  </div>
                  {providerNotice && <div className="rk-section-label">{providerNotice}</div>}
                </div>

                {savedProviders.length > 0 && (
                  <div className="rk-flat-card">
                    <div className="rk-section-label">已保存的加密线路 ({savedProviders.length})</div>
                    {savedProviders.map((p) => (
                      <div key={p.providerId} className="rk-stream-row">
                        <span className="font-mono">{p.providerId}</span>
                        <span className="rk-stream-body font-mono rk-truncate">
                          [{p.modelGroup}] {p.modelId}
                        </span>
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() => void handleDeleteProvider(p.providerId)}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="rk-flat-card">
                  <strong style={{ fontSize: 13 }}>今日工作区硬预算上限</strong>
                  <div className="rk-capsules">
                    <input
                      className="rk-field tabular-nums"
                      placeholder="美元上限 (如 5.00)"
                      value={dailyBudgetUsd}
                      onChange={(e) => setDailyBudgetUsd(e.target.value)}
                    />
                    <button type="button" className="rk-btn-outline" onClick={() => void handleSaveDailyBudget()}>
                      设定上限
                    </button>
                  </div>
                  <div className="rk-section-label tabular-nums">
                    消耗账本：{ledger.length} 条 · 累计 ${totalCostUsd.toFixed(6)}
                  </div>
                </div>
              </div>
            ) : rpActiveTab === 'files' ? (
              <div className="rk-rp-stack">
                <div className="rk-capsules">
                  {dirSubpath && (
                    <button
                      type="button"
                      className="rk-btn-outline"
                      onClick={() => {
                        const parent = dirSubpath.split('/').slice(0, -1).join('/');
                        void loadDirectory(currentWorkingDir, parent);
                      }}
                    >
                      ↑ 上级
                    </button>
                  )}
                  <span className="font-mono rk-truncate" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {dirSubpath || currentWorkingDir}
                  </span>
                </div>
                <div className="rk-sb-list">
                  {dirEntries.map((ent) => (
                    <button
                      key={ent.relPath}
                      type="button"
                      className="rk-tree-item font-mono"
                      onClick={async () => {
                        if (ent.kind === 'dir') {
                          await loadDirectory(currentWorkingDir, ent.relPath);
                        } else if (clientRef.current) {
                          try {
                            const prev = await clientRef.current.rpc<{
                              path: string;
                              content: string;
                              truncated: boolean;
                            }>('workspace-node.readFilePreview', { rootDir: currentWorkingDir, relPath: ent.relPath });
                            setFilePreview(prev);
                          } catch (err) {
                            setFilePreview({
                              path: ent.relPath,
                              content: err instanceof Error ? err.message : '无法读取文件',
                              truncated: false,
                            });
                          }
                        }
                      }}
                    >
                      <span className="rk-truncate">
                        {ent.kind === 'dir' ? '📁 ' : '📄 '}
                        {ent.name}
                      </span>
                      {ent.sizeBytes !== undefined && <span className="tabular-nums">{ent.sizeBytes}B</span>}
                    </button>
                  ))}
                </div>
                {filePreview && (
                  <div className="rk-flat-card">
                    <div className="rk-approval-head">
                      <span className="font-mono rk-truncate" style={{ fontSize: 12 }}>{filePreview.path}</span>
                      <button
                        type="button"
                        className="rk-btn-solid"
                        onClick={() =>
                          setExternalAttachments((prev) => [
                            ...prev,
                            {
                              name: filePreview.path,
                              mimeType: 'text/plain',
                              textExcerpt: filePreview.content.slice(0, 8000),
                            },
                          ])
                        }
                      >
                        引用到对话
                      </button>
                    </div>
                    <pre className="rk-diff-pre font-mono">{filePreview.content}</pre>
                  </div>
                )}
              </div>
            ) : rpActiveTab === 'diff' ? (
              <div className="rk-rp-stack">
                {activeWorktree && (
                  <div className="rk-flat-card">
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 13 }}>隔离 Worktree 分支</strong>
                      <span className="rk-pill font-mono">{activeWorktree.branch}</span>
                    </div>
                    <div className="rk-capsules">
                      <button type="button" className="rk-btn-solid" onClick={() => void handleMergeWorktree()}>
                        Merge 回主干
                      </button>
                      <button type="button" className="rk-btn-danger" onClick={() => void handleRemoveWorktree()}>
                        清理 Worktree
                      </button>
                    </div>
                  </div>
                )}
                <div className="rk-capsules">
                  <button type="button" className="rk-btn-outline" onClick={() => void refreshDiff()}>
                    刷新变更
                  </button>
                  <span className="font-mono rk-truncate" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {currentWorkingDir}
                  </span>
                </div>
                {diffNotice && <div className="rk-section-label">{diffNotice}</div>}
                {diffSummary ? (
                  <>
                    <div className="rk-section-label tabular-nums">
                      变更文件：{diffSummary.totalFiles}（略过：{diffSummary.truncatedFiles}）
                    </div>
                    {diffSummary.files.length === 0 ? (
                      <div className="rk-sb-empty-hint">当前工作区干净，无未提交变更。</div>
                    ) : (
                      diffSummary.files.map((f) => (
                        <details key={f.path} className="rk-flat-card" style={{ padding: 10 }}>
                          <summary className="rk-diff-summary">
                            <span className="font-mono">{f.status}</span>
                            <span className="rk-stream-body font-mono rk-truncate">{f.path}</span>
                            <button
                              type="button"
                              className="rk-btn-ghost-sm"
                              title="撤销此文件变更"
                              onClick={(e) => {
                                e.preventDefault();
                                void handleRevertFile(f.path);
                              }}
                            >
                              撤销
                            </button>
                          </summary>
                          {f.patch ? (
                            <pre className="rk-diff-pre font-mono">
                              {f.patch.split('\n').map((line, i) => {
                                const cls =
                                  line.startsWith('+') && !line.startsWith('+++')
                                    ? 'rk-diff-add'
                                    : line.startsWith('-') && !line.startsWith('---')
                                      ? 'rk-diff-del'
                                      : '';
                                return (
                                  <div key={i} className={cls}>
                                    {line}
                                  </div>
                                );
                              })}
                            </pre>
                          ) : (
                            <div className="rk-sb-empty-hint">
                              {f.binary ? '二进制文件（仅展示统计）' : '大文件或无补丁内容'}
                            </div>
                          )}
                        </details>
                      ))
                    )}
                  </>
                ) : (
                  <div className="rk-sb-empty-hint">点击「刷新变更」查看当前 Git 工作区 Diff。</div>
                )}
              </div>
            ) : (
              <XtermPane
                client={clientRef.current}
                connected={wsState === 'connected'}
                cwd={currentWorkingDir}
                theme={theme}
              />
            )}
          </div>
        </aside>
      )}

      {/* ================= SIDEBAR 6-GROUP CONTEXT MENU (Exact Cindy Image 2) ================= */}
      {ctxMenu &&
        (() => {
          const isProj = ctxMenu.kind === 'project';
          const sessionItem = !isProj ? sessions.find((s) => s.id === ctxMenu.id) : undefined;
          const projectItem = isProj ? projects.find((p) => p.id === ctxMenu.id) : undefined;
          const item = sessionItem ?? projectItem;
          if (!item) return null;
          const boundProj =
            projectItem ??
            (sessionItem?.projectId ? projects.find((p) => p.id === sessionItem.projectId) : undefined) ??
            (sessionItem
              ? projects.find((p) => normalizePathKey(sessionItem.workingDir).startsWith(normalizePathKey(p.rootPath)))
              : undefined) ??
            activeProject;
          return (
            <div
              ref={ctxMenuRef}
              className="rk-ctx-menu open"
              role="menu"
              style={{ left: `${ctxMenu.left}px`, top: `${ctxMenu.top}px` }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Group 1: Pin / Unread / Rename / Mute */}
              <div className="rk-ctx-group">
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    const nextPinned = !item.isPinned;
                    setCtxMenu(null);
                    if (isProj) {
                      void patchProjectOrg(item.id, { isPinned: nextPinned }, nextPinned ? '已置顶项目' : '已取消置顶');
                    } else {
                      void patchSessionOrg(item.id, { isPinned: nextPinned }, nextPinned ? '已置顶会话' : '已取消置顶');
                    }
                  }}
                >
                  <span>{item.isPinned ? '取消置顶' : '置顶'}</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    const nextUnread = !item.isUnread;
                    setCtxMenu(null);
                    if (isProj) {
                      void patchProjectOrg(item.id, { isUnread: nextUnread }, nextUnread ? '已标记为未读' : '已标记为已读');
                    } else {
                      void patchSessionOrg(item.id, { isUnread: nextUnread }, nextUnread ? '已标记为未读' : '已标记为已读');
                    }
                  }}
                >
                  <span>{item.isUnread ? '标记为已读' : '标记为未读'}</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    setRenameModal({
                      kind: ctxMenu.kind,
                      id: item.id,
                      value: isProj ? projectItem!.name : sessionItem!.title,
                    });
                  }}
                >
                  <span>重命名</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    const nextMuted = !item.isMuted;
                    setCtxMenu(null);
                    if (isProj) {
                      void patchProjectOrg(item.id, { isMuted: nextMuted }, nextMuted ? '已开启免打扰' : '已恢复提醒');
                    } else {
                      void patchSessionOrg(item.id, { isMuted: nextMuted }, nextMuted ? '已开启消息免打扰' : '已恢复消息提醒');
                    }
                  }}
                >
                  <span>{item.isMuted ? '取消免打扰' : '消息免打扰'}</span>
                </button>
              </div>

              <div className="rk-ctx-divider" />

              {/* Group 2: 7-Color Tags + Clear */}
              <div className="rk-ctx-group">
                <div className="rk-ctx-tags-head">标签</div>
                <div className="rk-ctx-tags-row">
                  {SIDEBAR_TAG_SWATCHES.map((sw) => (
                    <button
                      key={sw.key}
                      type="button"
                      className={`rk-tag-swatch${item.tagColor === sw.key ? ' active' : ''}`}
                      style={{ background: sw.cssVar }}
                      title={`设为${sw.label}色标签`}
                      aria-label={`${sw.label}色标签`}
                      onClick={() => {
                        const nextColor: SidebarTagColor | null = item.tagColor === sw.key ? null : sw.key;
                        setCtxMenu(null);
                        if (isProj) {
                          void patchProjectOrg(item.id, { tagColor: nextColor }, nextColor ? '已更新颜色标签' : '已清除颜色标签');
                        } else {
                          void patchSessionOrg(item.id, { tagColor: nextColor }, nextColor ? '已更新颜色标签' : '已清除颜色标签');
                        }
                      }}
                    />
                  ))}
                  <button
                    type="button"
                    className="rk-tag-more"
                    title="清除标签"
                    aria-label="清除标签"
                    onClick={() => {
                      setCtxMenu(null);
                      if (isProj) {
                        void patchProjectOrg(item.id, { tagColor: null }, '已清除颜色标签');
                      } else {
                        void patchSessionOrg(item.id, { tagColor: null }, '已清除颜色标签');
                      }
                    }}
                  >
                    ···
                  </button>
                </div>
              </div>

              <div className="rk-ctx-divider" />

              {/* Group 3: Copy Link/Path, Share, Move to Project, Export */}
              <div className="rk-ctx-group">
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    const copyVal = isProj
                      ? projectItem!.repoUrl || projectItem!.rootPath
                      : `${window.location.origin}${window.location.pathname}?session=${encodeURIComponent(item.id)}`;
                    setCtxMenu(null);
                    void navigator.clipboard?.writeText(copyVal).then(
                      () => showToast(isProj ? '已复制项目路径' : '已复制任务链接'),
                      () => showToast(copyVal),
                    );
                  }}
                >
                  <span>{isProj ? '复制项目路径' : '复制任务链接'}</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    const shareUrl = `${window.location.origin}${window.location.pathname}${isProj ? '' : `?session=${encodeURIComponent(item.id)}`}`;
                    setCtxMenu(null);
                    void navigator.clipboard?.writeText(shareUrl).catch(() => {});
                    showToast('已复制本机链接（Stage D 云端团队版支持成员直连共享）');
                  }}
                >
                  <span>{isProj ? '共享项目' : '共享任务'}</span>
                </button>

                {!isProj ? (
                  <div className={`rk-ctx-subwrap${ctxMenu.moveOpen ? ' open' : ''}`}>
                    <button
                      type="button"
                      className="rk-ctx-item"
                      onClick={() => setCtxMenu((prev) => (prev ? { ...prev, moveOpen: !prev.moveOpen } : null))}
                    >
                      <span>移动任务</span>
                      <span className="rk-ctx-hint" style={{ display: 'inline-flex', alignItems: 'center' }}>
                        {rightChevronSvg}
                      </span>
                    </button>
                    <div className="rk-ctx-submenu">
                      {activeProjects.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={`rk-ctx-item${sessionItem?.projectId === p.id ? ' active' : ''}`}
                          onClick={() => {
                            setCtxMenu(null);
                            setExpandedProjectIds((prev) => ({ ...prev, [p.id]: true }));
                            void patchSessionOrg(item.id, { projectId: p.id }, `已移动至项目「${p.name}」`);
                          }}
                        >
                          <span className="rk-truncate">{p.name}</span>
                        </button>
                      ))}
                      {sessionItem?.projectId && (
                        <button
                          type="button"
                          className="rk-ctx-item"
                          onClick={() => {
                            setCtxMenu(null);
                            void patchSessionOrg(item.id, { projectId: null }, '已移出项目归属');
                          }}
                        >
                          <span>移出项目（独立会话）</span>
                        </button>
                      )}
                      {activeProjects.length === 0 && <div className="rk-sb-empty-hint">暂无目标项目</div>}
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="rk-ctx-item"
                    onClick={() => {
                      setCtxMenu(null);
                      setActiveProjectId(projectItem!.id);
                      openRightTab('files');
                      void loadDirectory(projectItem!.rootPath, '');
                    }}
                  >
                    <span>浏览项目文件</span>
                    <span className="rk-ctx-hint" style={{ display: 'inline-flex', alignItems: 'center' }}>
                      {rightChevronSvg}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (!isProj && sessionItem) {
                      void handleExportSessionMarkdown(sessionItem);
                    } else if (projectItem) {
                      const summary = JSON.stringify(
                        {
                          project: projectItem,
                          sessions: sessionsForProject(projectItem).map((s) => ({ id: s.id, title: s.title, status: s.status })),
                        },
                        null,
                        2,
                      );
                      const blob = new Blob([summary], { type: 'application/json;charset=utf-8' });
                      const href = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = href;
                      a.download = `${projectItem.name.replace(/[\\/:*?"<>|]+/g, '-')}.project.json`;
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      URL.revokeObjectURL(href);
                      showToast(`已导出项目清单：${projectItem.name}`);
                    }
                  }}
                >
                  <span>{isProj ? '导出项目...' : '导出任务...'}</span>
                </button>
              </div>

              <div className="rk-ctx-divider" />

              {/* Group 4: Side Follow-up & Open in New Window */}
              <div className="rk-ctx-group">
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (!isProj && sessionItem) handleSelectSession(sessionItem.id);
                    else if (projectItem) setActiveProjectId(projectItem.id);
                    openRightTab('files');
                  }}
                >
                  <span>侧边追问</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (!isProj) {
                      openSessionInNewWindow(item.id);
                    } else {
                      const url = new URL(window.location.href);
                      if (wsToken) url.searchParams.set('token', wsToken);
                      window.open(url.toString(), '_blank', 'noopener,noreferrer');
                      showToast('已在新窗口打开工作台');
                    }
                  }}
                >
                  <span>在新窗口打开</span>
                  <span className="rk-ctx-hint">Ctrl+点击</span>
                </button>
              </div>

              <div className="rk-ctx-divider" />

              {/* Group 5: Project Settings */}
              <div className="rk-ctx-group">
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (boundProj) {
                      openProjectSettingsFor(boundProj);
                    } else {
                      openRightTab('gateway');
                      showToast('当前会话未绑定注册项目，已打开工作台设置');
                    }
                  }}
                >
                  <span>项目设置</span>
                </button>
              </div>

              <div className="rk-ctx-divider" />

              {/* Group 6: Archive & Delete */}
              <div className="rk-ctx-group">
                <button
                  type="button"
                  className="rk-ctx-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (isProj) {
                      void patchProjectOrg(item.id, { archivedAtMs: Date.now() }, `已归档项目「${projectItem!.name}」`);
                    } else {
                      void patchSessionOrg(item.id, { archivedAtMs: Date.now() }, `已归档「${sessionItem!.title}」`);
                    }
                  }}
                >
                  <span>归档</span>
                </button>
                <button
                  type="button"
                  className="rk-ctx-item danger"
                  onClick={() => {
                    setCtxMenu(null);
                    if (isProj) {
                      void handleRemoveProject(item.id);
                      showToast(`已移除项目「${projectItem!.name}」`);
                    } else if (sessionItem) {
                      void handleDeleteSession(sessionItem);
                    }
                  }}
                >
                  <span>删除</span>
                </button>
              </div>
            </div>
          );
        })()}

      {/* ================= RENAME MODAL ================= */}
      {renameModal && (
        <div className="rk-modal-backdrop" onClick={() => setRenameModal(null)}>
          <div className="rk-modal-card" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-approval-head">
              <strong className="rk-card-title">{renameModal.kind === 'session' ? '重命名任务会话' : '重命名项目'}</strong>
            </div>
            <input
              autoFocus
              className="rk-field"
              value={renameModal.value}
              onChange={(e) => setRenameModal({ ...renameModal, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit();
              }}
            />
            <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rk-btn-outline" onClick={() => setRenameModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="rk-btn-solid"
                disabled={!renameModal.value.trim()}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= PROJECT SETTINGS MODAL ================= */}
      {settingsProject && (
        <div className="rk-modal-backdrop" onClick={() => setSettingsProject(null)}>
          <div className="rk-modal-card" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-approval-head">
              <strong className="rk-card-title">项目设置</strong>
              <span className="rk-pill">
                {settingsProject.sourceKind === 'git_repo' ? '云端 Git 仓库' : '本地目录'}
              </span>
            </div>
            <div className="rk-ws-path-box font-mono">{settingsProject.repoUrl || settingsProject.rootPath}</div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
              <span>项目名称</span>
              <input
                className="rk-field"
                value={settingsProject.name}
                onChange={(e) => setSettingsProject({ ...settingsProject, name: e.target.value })}
              />
            </label>
            <div className="rk-form-row">
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                <span>默认执行驱动</span>
                <select
                  className="rk-field"
                  value={settingsProject.defaultDriver}
                  onChange={(e) =>
                    setSettingsProject({ ...settingsProject, defaultDriver: e.target.value as WorkspaceDriverKind })
                  }
                >
                  <option value="local_worktree">本地 Worktree</option>
                  <option
                    value="docker_sandbox"
                    disabled={!driverCapabilities.find((c) => c.kind === 'docker_sandbox')?.available}
                  >
                    Docker 沙箱
                  </option>
                </select>
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                <span>默认分支</span>
                <input
                  className="rk-field font-mono"
                  value={settingsProject.defaultBranch}
                  onChange={(e) => setSettingsProject({ ...settingsProject, defaultBranch: e.target.value })}
                />
              </label>
            </div>
            <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rk-btn-outline" onClick={() => setSettingsProject(null)}>
                取消
              </button>
              <button
                type="button"
                className="rk-btn-solid"
                disabled={!settingsProject.name.trim()}
                onClick={async () => {
                  await patchProjectOrg(
                    settingsProject.id,
                    {
                      name: settingsProject.name.trim(),
                      defaultDriver: settingsProject.defaultDriver,
                      defaultBranch: settingsProject.defaultBranch.trim() || 'main',
                    },
                    '已保存项目设置',
                  );
                  setSettingsProject(null);
                }}
              >
                保存设置
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= AVATAR SETTINGS POPOVER (Cindy Image 1) ================= */}
      {avatarMenuPos && (
        <div
          ref={avatarMenuRef}
          className="rk-avatar-popover"
          role="menu"
          style={{ left: `${avatarMenuPos.left}px`, bottom: `${avatarMenuPos.bottom}px` }}
        >
          <button
            type="button"
            className="rk-avatar-popover-item"
            role="menuitem"
            onClick={() => openSettingsPage('general')}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span>设置</span>
          </button>
        </div>
      )}

      {/* ================= SUBTLE TOAST FEEDBACK ================= */}
      <div className={`rk-toast${toastMsg ? ' show' : ''}`} role="status" aria-live="polite">
        {toastMsg}
      </div>

      {/* ================= COMMAND PALETTE (⌘K) ================= */}
      {cmdOpen && (
        <div className="rk-modal-backdrop" onClick={() => setCmdOpen(false)}>
          <div className="rk-cmd-palette" onClick={(e) => e.stopPropagation()}>
            <input
              autoFocus
              className="rk-cmd-input"
              placeholder="搜索任务会话、托管应用或快捷操作…"
              value={cmdQuery}
              onChange={(e) => setCmdQuery(e.target.value)}
            />
            <div className="rk-cmd-list">
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  handleCreateTask();
                  setCmdOpen(false);
                }}
              >
                <span>+ 新建任务会话</span>
                <span className="font-mono">Session</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('mates');
                  setCmdOpen(false);
                }}
              >
                <span>打开伙伴（AI 伙伴 · 真人成员 · 协作班底）</span>
                <span className="font-mono">Mates</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('flows');
                  setCmdOpen(false);
                }}
              >
                <span>打开流程（列表管理 · 画布编排 · 运行记录）</span>
                <span className="font-mono">Flows</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('project_wiki');
                  setCmdOpen(false);
                }}
              >
                <span>打开知识库（全局 LLM Wiki · 原典 Ingest · 跨项目检索）</span>
                <span className="font-mono">Wiki</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('schedules');
                  setCmdOpen(false);
                }}
              >
                <span>打开定时任务（Cron · 间隔 · Webhook）</span>
                <span className="font-mono">Schedules</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('apps');
                  setAppWorkbenchTab('market');
                  setCmdOpen(false);
                }}
              >
                <span>打开应用托管与分发市场</span>
                <span className="font-mono">Apps</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setMainView('session');
                  setOrcaSplitOpen(true);
                  setCmdOpen(false);
                }}
              >
                <span>打开 Orca 多 Agent 协同分屏</span>
                <span className="font-mono">Orca</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  openRightTab('diff');
                  setCmdOpen(false);
                }}
              >
                <span>查看代码审查 (Diff)</span>
                <span className="font-mono">Ctrl+D</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  openRightTab('terminal');
                  setCmdOpen(false);
                }}
              >
                <span>打开交互式终端 (PTY)</span>
                <span className="font-mono">Ctrl+`</span>
              </button>
              <button
                type="button"
                className="rk-cmd-item"
                onClick={() => {
                  setTheme((t) => (t === 'light' ? 'dark' : 'light'));
                  setCmdOpen(false);
                }}
              >
                <span>切换 Atom One 浅色 / 深色主题</span>
                <span className="font-mono">Theme</span>
              </button>
              {cmdSearchHits.length > 0 && (
                <>
                  <div className="rk-pop-group-label" style={{ marginTop: 4 }}>
                    对话内容全文检索 (FTS5)
                  </div>
                  {cmdSearchHits.map((hit) => (
                    <button
                      key={`${hit.sessionId}-${hit.seq}`}
                      type="button"
                      className="rk-cmd-item rk-cmd-hit"
                      onClick={() => {
                        handleSelectSession(hit.sessionId);
                        setCmdOpen(false);
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="rk-truncate" style={{ fontWeight: 500 }}>
                          {hit.sessionTitle}
                        </div>
                        <div className="rk-cmd-hit-snippet rk-truncate">{hit.snippet}</div>
                      </div>
                      <span className="font-mono">
                        {hit.role} #{hit.seq}
                      </span>
                    </button>
                  ))}
                </>
              )}
              {filteredCmdSessions.length > 0 && (
                <>
                  <div className="rk-pop-group-label" style={{ marginTop: 4 }}>
                    切换历史会话
                  </div>
                  {filteredCmdSessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className="rk-cmd-item"
                      onClick={() => {
                        handleSelectSession(s.id);
                        setCmdOpen(false);
                      }}
                    >
                      <span className="rk-truncate">{s.title}</span>
                      <span className="font-mono">{s.harness}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================= TWO-STEP NEW PROJECT WIZARD MODAL (B2.5) ================= */}
      {addingProject && (
        <div
          className="rk-cmd-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="新建项目向导"
          onClick={() => {
            if (!wizardBusy) {
              setAddingProject(false);
              setWizardStep(1);
            }
          }}
        >
          <div className="rk-wizard-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rk-approval-head">
              <div>
                <strong style={{ fontSize: 15 }}>
                  新建项目 · 步骤 {wizardStep} / 2
                </strong>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {wizardStep === 1
                    ? '为项目命名、关联 Git 仓库并选择本地 / 云端就绪研发形态'
                    : '选择该项目的协作方式：结构化 SOP 编排画布，或自由拆解的 Orca 协同'}
                </div>
              </div>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  setAddingProject(false);
                  setWizardStep(1);
                }}
              >
                ×
              </button>
            </div>

            {wizardStep === 1 ? (
              <div className="rk-rp-stack" style={{ marginTop: 12 }}>
                <label className="rk-wf-field-label">
                  <span>项目名称</span>
                  <input
                    className="rk-field"
                    placeholder="例如：电商结算中心 / 内部审批应用"
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    autoFocus
                  />
                </label>

                <div className="rk-wf-field-label">
                  <span>代码与目录来源</span>
                  <div className="rk-new-ws-seg" role="tablist" aria-label="项目来源">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newProjectTab === 'local_dir'}
                      className={`rk-new-ws-opt${newProjectTab === 'local_dir' ? ' active' : ''}`}
                      onClick={() => setNewProjectTab('local_dir')}
                    >
                      本地目录（可关联 Git）
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newProjectTab === 'git_repo'}
                      className={`rk-new-ws-opt${newProjectTab === 'git_repo' ? ' active' : ''}`}
                      onClick={() => setNewProjectTab('git_repo')}
                    >
                      远端 Git 仓库
                    </button>
                  </div>
                </div>

                {newProjectTab === 'local_dir' && (
                  <label className="rk-wf-field-label">
                    <span>本地项目目录路径（留空自动在默认项目根目录创建独立文件夹并初始化 Git）</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="rk-field font-mono"
                        style={{ flex: 1 }}
                        placeholder={
                          defaultWorkspaceRoot
                            ? `留空自动创建于 ${defaultWorkspaceRoot}/<项目名>`
                            : '留空将在默认项目根目录自动创建'
                        }
                        value={newProjectPath}
                        onChange={(e) => setNewProjectPath(e.target.value)}
                      />
                      {desktopBridge && (
                        <button
                          type="button"
                          className="rk-btn-outline"
                          onClick={() => {
                            const fallbackDir =
                              newProjectPath.trim() && newProjectPath.trim() !== '.'
                                ? newProjectPath.trim()
                                : defaultWorkspaceRoot || undefined;
                            void desktopBridge
                              .pickDirectory({
                                title: '选择本地项目目录',
                                ...(fallbackDir ? { defaultPath: fallbackDir } : {}),
                              })
                              .then((picked) => {
                                if (picked) setNewProjectPath(picked);
                              });
                          }}
                        >
                          浏览目录…
                        </button>
                      )}
                    </div>
                  </label>
                )}

                <div className="rk-form-row">
                  <label className="rk-wf-field-label" style={{ flex: 2 }}>
                    <span>
                      关联 Git 仓库地址{newProjectTab === 'local_dir' ? '（可选）' : '（必填）'}
                    </span>
                    <input
                      className="rk-field font-mono"
                      placeholder="https://github.com/org/repo.git"
                      value={newProjectRepoUrl}
                      onChange={(e) => setNewProjectRepoUrl(e.target.value)}
                    />
                  </label>
                  <label className="rk-wf-field-label" style={{ flex: 1 }}>
                    <span>默认分支</span>
                    <input
                      className="rk-field font-mono"
                      placeholder="main"
                      value={newProjectBranch}
                      onChange={(e) => setNewProjectBranch(e.target.value)}
                    />
                  </label>
                </div>

                <div className="rk-form-row">
                  <label className="rk-wf-field-label" style={{ flex: 1 }}>
                    <span>部署规划</span>
                    <select
                      className="rk-field"
                      value={newProjectDeployment}
                      onChange={(e) => setNewProjectDeployment(e.target.value as ProjectDeploymentTarget)}
                    >
                      <option value="local">本地单机研发（Solo）</option>
                      <option value="cloud_ready">本地先研发 · 后期一键上云（含真人审批节点）</option>
                    </select>
                  </label>
                  <label className="rk-wf-field-label" style={{ flex: 1 }}>
                    <span>默认执行驱动</span>
                    <select
                      className="rk-field"
                      value={newProjectDriver}
                      onChange={(e) => setNewProjectDriver(e.target.value as WorkspaceDriverKind)}
                    >
                      <option value="local_worktree">本地 Worktree（推荐）</option>
                      <option
                        value="docker_sandbox"
                        disabled={!driverCapabilities.find((c) => c.kind === 'docker_sandbox')?.available}
                      >
                        本机 Docker 容器沙箱
                      </option>
                    </select>
                  </label>
                </div>

                <div className="rk-approval-head" style={{ marginTop: 8 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                    创建后自动初始化本项目专属 LLM Wiki 与共享资产库
                  </span>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={newProjectTab === 'git_repo' && !newProjectRepoUrl.trim()}
                    onClick={() => setWizardStep(2)}
                  >
                    下一步：选择协作模式 →
                  </button>
                </div>
              </div>
            ) : (
              <div className="rk-rp-stack" style={{ marginTop: 12 }}>
                <div className="rk-wizard-mode-grid">
                  <button
                    type="button"
                    className="rk-wizard-mode-card recommended"
                    disabled={wizardBusy}
                    onClick={() => void handleCreateProjectFromWizard('workflow')}
                  >
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 14 }}>SOP 编排流程（推荐）</strong>
                      <span className="rk-pill-ok">画布 + 编排助手</span>
                    </div>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '6px 0 0', textAlign: 'left' }}>
                      直接进入项目 Canvas 画布，右侧由系统编排助手对话生成节点与连线。每个节点绑定独立上下文的 AI 伙伴或真人审批伙伴，优先复用已有伙伴，跑通后保存发布。
                    </p>
                  </button>

                  <button
                    type="button"
                    className="rk-wizard-mode-card"
                    disabled={wizardBusy}
                    onClick={() => void handleCreateProjectFromWizard('orca')}
                  >
                    <div className="rk-approval-head">
                      <strong style={{ fontSize: 14 }}>Orca 动态协同模式</strong>
                      <span className="rk-pill">Lead + 并行 Worker</span>
                    </div>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '6px 0 0', textAlign: 'left' }}>
                      适合探索性任务：直接描述你的目标，由主控 Agent 自动拆解子任务并调度多个并行 Worker 在隔离 Worktree 内协同实现，随时可再沉淀为 SOP。
                    </p>
                  </button>
                </div>

                <div className="rk-approval-head" style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="rk-btn-ghost-sm"
                    disabled={wizardBusy}
                    onClick={() => setWizardStep(1)}
                  >
                    ← 返回上一步
                  </button>
                  {wizardBusy && <span className="rk-pill">正在创建项目并初始化 LLM Wiki…</span>}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= SAVE CHAT AGENT AS REUSABLE TEAMMATE MODAL ================= */}
      {saveTmOpen && (
        <div
          className="rk-cmd-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="沉淀为 AI 伙伴"
          onClick={() => !saveTmBusy && setSaveTmOpen(false)}
        >
          <div className="rk-wizard-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="rk-approval-head">
              <strong style={{ fontSize: 14.5 }}>沉淀为可复用 AI 伙伴（Workspace 伙伴池）</strong>
              <button type="button" className="rk-btn-ghost-sm" onClick={() => setSaveTmOpen(false)}>
                ×
              </button>
            </div>
            <div className="rk-rp-stack" style={{ marginTop: 10 }}>
              <div className="rk-form-row">
                <label className="rk-wf-field-label" style={{ flex: 1 }}>
                  <span>Slug 标识</span>
                  <input
                    className="rk-field font-mono"
                    value={saveTmSlug}
                    onChange={(e) => setSaveTmSlug(e.target.value)}
                    placeholder="coding-expert"
                  />
                </label>
                <label className="rk-wf-field-label" style={{ flex: 1 }}>
                  <span>伙伴名称</span>
                  <input
                    className="rk-field"
                    value={saveTmName}
                    onChange={(e) => setSaveTmName(e.target.value)}
                    placeholder="全栈编码专家"
                  />
                </label>
              </div>
              <label className="rk-wf-field-label">
                <span>角色分类</span>
                <select
                  className="rk-field"
                  value={saveTmRole}
                  onChange={(e) => setSaveTmRole(e.target.value as TeammateRoleCategory)}
                >
                  <option value="developer">developer（研发编码）</option>
                  <option value="lead">lead（架构统筹）</option>
                  <option value="reviewer">reviewer（代码审查）</option>
                  <option value="tester">tester（测试验收）</option>
                  <option value="analyst">analyst（需求分析）</option>
                  <option value="custom">custom（自定义专家）</option>
                </select>
              </label>
              <label className="rk-wf-field-label">
                <span>职责与 Prompt</span>
                <textarea
                  className="rk-field"
                  rows={3}
                  value={saveTmPrompt}
                  onChange={(e) => setSaveTmPrompt(e.target.value)}
                />
              </label>
              <div className="rk-approval-head">
                <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                  保存后在任意项目 SOP 编排时将被优先检索复用
                </span>
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={saveTmBusy || !saveTmSlug.trim() || !saveTmName.trim()}
                  onClick={() => void handleSaveSessionAsTeammate()}
                >
                  {saveTmBusy ? '保存中…' : '保存为伙伴'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================= LATE-BINDING PROJECT SETTINGS MODAL (B2.7-2) ================= */}
      {projectSettingsOpen && activeProject && (
        <div
          className="rk-cmd-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !projSettingsBusy) setProjectSettingsOpen(false);
          }}
        >
          <div className="rk-cmd-dialog" style={{ maxWidth: 560, padding: 18 }}>
            <div className="rk-approval-head" style={{ marginBottom: 12 }}>
              <strong style={{ fontSize: 15 }}>项目设置 · {activeProject.name}</strong>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => setProjectSettingsOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="rk-rp-stack" style={{ gap: 10 }}>
              <label className="rk-wf-field-label">
                <span>项目名称</span>
                <input
                  className="rk-field"
                  value={projEditName}
                  onChange={(e) => setProjEditName(e.target.value)}
                />
              </label>
              <div className="rk-form-row" style={{ gap: 8 }}>
                <label className="rk-wf-field-label" style={{ flex: 1 }}>
                  <span>运行形态（本机 ↔ 多租户云端）</span>
                  <select
                    className="rk-field"
                    value={projEditDeployment}
                    onChange={(e) => setProjEditDeployment(e.target.value as ProjectDeploymentTarget)}
                  >
                    <option value="local">本机 Solo 运行 (local)</option>
                    <option value="cloud_ready">远端 / 云端多租户就绪 (cloud_ready)</option>
                  </select>
                </label>
                <label className="rk-wf-field-label" style={{ flex: 1 }}>
                  <span>默认执行驱动</span>
                  <select
                    className="rk-field"
                    value={projEditDriver}
                    onChange={(e) => setProjEditDriver(e.target.value as WorkspaceDriverKind)}
                  >
                    <option value="local_worktree">本机 Worktree</option>
                    <option value="docker_sandbox">Docker 容器沙箱</option>
                    <option value="cloud_runner">云端执行池 (Stage D)</option>
                    <option value="ssh">远端 SSH 节点 (Stage D)</option>
                  </select>
                </label>
              </div>
              <div className="rk-form-row" style={{ gap: 8 }}>
                <label className="rk-wf-field-label" style={{ flex: 2 }}>
                  <span>关联 GitLab / GitHub 仓库（支持后期随时补配）</span>
                  <input
                    className="rk-field font-mono"
                    placeholder="https://gitlab.company.com/team/project.git"
                    value={projEditRepoUrl}
                    onChange={(e) => setProjEditRepoUrl(e.target.value)}
                  />
                </label>
                <label className="rk-wf-field-label" style={{ flex: 1 }}>
                  <span>默认分支</span>
                  <input
                    className="rk-field font-mono"
                    value={projEditBranch}
                    onChange={(e) => setProjEditBranch(e.target.value)}
                  />
                </label>
              </div>
              <div className="rk-wf-field-label">
                <span>关联绑定 SOP 流程（独立 wf_* ID 绑定，可复用多条）</span>
                <div className="rk-chip-picker">
                  {mentionWorkflows.length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>暂无可用 SOP 流程</span>
                  ) : (
                    mentionWorkflows.map((wf) => {
                      const isOwned = wf.projectId === activeProject.id;
                      const isBound = isOwned || projBoundWorkflowIds.includes(wf.id);
                      return (
                        <button
                          key={wf.id}
                          type="button"
                          className={`rk-chip-toggle font-mono${isBound ? ' selected' : ''}`}
                          disabled={isOwned || projSettingsBusy}
                          title={isOwned ? '项目自有流程' : isBound ? '点击解绑' : '点击按独立 ID 绑定到本项目'}
                          onClick={async () => {
                            if (!clientRef.current) return;
                            if (isBound) {
                              await clientRef.current.rpc('workflow-orchestrator.unbindWorkflowFromProject', {
                                projectId: activeProject.id,
                                workflowIdOrSlug: wf.id,
                              });
                              setProjBoundWorkflowIds((prev) => prev.filter((id) => id !== wf.id));
                            } else {
                              await clientRef.current.rpc('workflow-orchestrator.bindWorkflowToProject', {
                                projectId: activeProject.id,
                                workflowIdOrSlug: wf.id,
                              });
                              setProjBoundWorkflowIds((prev) => [...prev, wf.id]);
                            }
                          }}
                        >
                          @{wf.slug} ({wf.id.slice(-6)})
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
              <div className="rk-approval-head" style={{ marginTop: 6 }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                  项目 ID：<code className="font-mono">{activeProject.id}</code>
                </span>
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={projSettingsBusy}
                  onClick={() => void handleSaveProjectSettings()}
                >
                  {projSettingsBusy ? '保存中…' : '保存项目设置'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================= PROJECT ARCHIVAL WITH L5 SNAPSHOT MODAL (B2.7-5) ================= */}
      {archiveProjectTarget && (
        <div
          className="rk-cmd-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !archiveBusy) setArchiveProjectTarget(null);
          }}
        >
          <div className="rk-cmd-dialog" style={{ maxWidth: 460, padding: 18 }}>
            <div className="rk-approval-head" style={{ marginBottom: 10 }}>
              <strong style={{ fontSize: 15 }}>归档项目 · {archiveProjectTarget.name}</strong>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => setArchiveProjectTarget(null)}
              >
                ×
              </button>
            </div>
            <div className="rk-rp-stack" style={{ gap: 10 }}>
              <label className="rk-capsules" style={{ fontSize: 12.5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={archiveCreateL5Snapshot}
                  onChange={(e) => setArchiveCreateL5Snapshot(e.target.checked)}
                />
                <span>自动生成结项归档总结（wiki/outputs/）并固化不可变快照</span>
              </label>
              <textarea
                className="rk-field"
                rows={3}
                placeholder="结项归档说明（可选，将写入结项总结页供其他项目跨库查阅）…"
                value={archiveSummaryNote}
                onChange={(e) => setArchiveSummaryNote(e.target.value)}
              />
              <div className="rk-approval-head">
                <button
                  type="button"
                  className="rk-btn-outline"
                  disabled={archiveBusy}
                  onClick={() => setArchiveProjectTarget(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={archiveBusy}
                  onClick={() => void handleConfirmArchiveProject()}
                >
                  {archiveBusy ? '归档固化中…' : '确认归档'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
