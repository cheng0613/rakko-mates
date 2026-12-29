import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  microsToUsd,
  type AttentionInboxItem,
  type HostedAppInstallSummary,
  type PermissionMode,
  type ProjectSourceKind,
  type QueuedTurnRecord,
  type ReasoningEffort,
  type RuntimeKind,
  type SessionCheckpointRecord,
  type SessionSearchHit,
  type SessionWorkLedger,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
} from '@rakko/contracts';
import type { ThemeMode } from '@rakko/design-system';
import {
  RakkoWsClient,
  type HostShellBridge,
  type StreamEventMessage,
  type WsConnectionState,
} from '@rakko/ui-host-sdk';
import { AppHostingWorkbench, HostedAppSidePanelRunner } from '@rakko/ui-app-hosting';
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

interface RouteSummary {
  group: string;
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
}

interface ProviderSummary {
  providerId: string;
  modelGroup: 'all' | 'fast' | 'standard' | 'expert' | 'vision-cua';
  protocol: 'openai-chat' | 'anthropic-messages' | 'gemini-native';
  baseUrl: string;
  modelId: string;
  hasApiKey: boolean;
}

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
  isGit: boolean;
  defaultBranch?: string;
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

function loadStoredSet(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveStoredSet(key: string, ids: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // Ignore storage errors
  }
}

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

function normalizePathKey(p: string): string {
  return p.replace(/[\\/]+$/, '').toLowerCase();
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [mainView, setMainView] = useState<'session' | 'apps'>('session');
  const [appWorkbenchTab, setAppWorkbenchTab] = useState<'market' | 'space' | 'publish' | 'manage'>('market');
  const [sandboxOrigin, setSandboxOrigin] = useState('');
  const [hostedInstalls, setHostedInstalls] = useState<HostedAppInstallSummary[]>([]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [cmdSearchHits, setCmdSearchHits] = useState<SessionSearchHit[]>([]);

  // Left Sidebar Resizable + Mini Rail (210..380px, snap <150px -> 64px)
  const [sbWidth, setSbWidth] = useState(256);
  const [sbMini, setSbMini] = useState(false);
  const [sbResizing, setSbResizing] = useState(false);
  const [pinnedSessionIds, setPinnedSessionIds] = useState<string[]>(() => loadStoredSet('rakko_pinned_sessions'));
  const [pinnedProjectIds, setPinnedProjectIds] = useState<string[]>(() => loadStoredSet('rakko_pinned_projects'));
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});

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

  // WS & Daemon State
  const [wsUrl, setWsUrl] = useState(DEFAULT_WS_URL);
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');

  // Workspace projects & worktrees
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [driverCapabilities, setDriverCapabilities] = useState<WorkspaceDriverCapability[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [newProjectTab, setNewProjectTab] = useState<ProjectSourceKind>('local_dir');
  const [newProjectPath, setNewProjectPath] = useState('');
  const [newProjectRepoUrl, setNewProjectRepoUrl] = useState('');
  const [newProjectBranch, setNewProjectBranch] = useState('main');
  const [newProjectDriver, setNewProjectDriver] = useState<WorkspaceDriverKind>('local_worktree');
  const [addingProject, setAddingProject] = useState(false);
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

  const clientRef = useRef<RakkoWsClient | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const currentWorkingDir = activeSession?.workingDir ?? activeProject?.rootPath ?? '.';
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

  const togglePinSession = (sid: string) => {
    setPinnedSessionIds((prev) => {
      const next = prev.includes(sid) ? prev.filter((x) => x !== sid) : [sid, ...prev];
      saveStoredSet('rakko_pinned_sessions', next);
      return next;
    });
  };

  const togglePinProject = (pid: string) => {
    setPinnedProjectIds((prev) => {
      const next = prev.includes(pid) ? prev.filter((x) => x !== pid) : [pid, ...prev];
      saveStoredSet('rakko_pinned_projects', next);
      return next;
    });
  };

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

  const refreshSessionStats = async (client: RakkoWsClient, sid: string) => {
    if (!sid) {
      setSessionStats(null);
      setWorkLedger(null);
      setQueuedTurns([]);
      setCheckpoints([]);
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
  };

  const subscribeToSession = (client: RakkoWsClient, sessionId: string) => {
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    setIsStreaming(false);
    if (!sessionId) {
      setSessionStats(null);
      return;
    }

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
        void refreshApprovalsAndQuestions(client);
      }
      if (ev.topic === 'session.event.appended') {
        setStreamingText('');
        setStreamingThinking('');
        void refreshSessionStats(client, sessionId);
      }
      setEvents((prev) => [...prev, ev]);
    });
  };

  const refreshMetadata = async (client: RakkoWsClient) => {
    const [r, l, h, s, aprs, qs, provList, activeProv, projs, wts, audits, appCfg, appInstalls, ctxInfo, drvCaps] =
      await Promise.all([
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
      ]);
    setRoutes(r);
    setLedger(l);
    setAvailableHarnesses(h);
    setSessions(s);
    setApprovals(aprs);
    setQuestions(qs);
    setSavedProviders(provList);
    setProjects(projs);
    setWorktrees(wts);
    setAuditLogs(audits);
    setDriverCapabilities(drvCaps);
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

  const connectWith = (url: string, token: string) => {
    unsubRef.current?.();
    clientRef.current?.close();
    if (!token.trim()) return;
    try {
      sessionStorage.setItem('rakko_solo_token', token.trim());
    } catch {
      // Ignore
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

  useEffect(() => {
    if (wsToken) {
      connectWith(wsUrl, wsToken);
    }
    return () => {
      unsubRef.current?.();
      clientRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    for (const q of questions) {
      items.push({
        id: q.id,
        priority: 'P1',
        kind: 'async_question',
        title: `等待回复：${q.prompt}`,
        sourceModule: 'session-runtime',
        targetRoute: `/tasks/${q.sessionId}`,
        createdAtMs: Date.now(),
      });
    }
    return items;
  }, [approvals, questions]);

  const bridge: HostShellBridge = useMemo(
    () => ({
      navigate: () => {},
      getTheme: () => theme,
      setTheme: (next) => setTheme(next),
      openRightSidebar: (tabId) => {
        if (tabId === 'inbox' || tabId === 'gateway' || tabId === 'files' || tabId === 'diff' || tabId === 'terminal') {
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

  const handleCreateTask = () => {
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
  };

  const handleSelectSession = (sid: string) => {
    setMainView('session');
    setActiveSessionId(sid);
    setMiniFlyout(null);
    if (clientRef.current && wsState === 'connected') {
      subscribeToSession(clientRef.current, sid);
    }
  };

  const handleRenameSession = async (s: SessionSummary) => {
    const next = window.prompt('重命名任务会话', s.title);
    if (!next || !next.trim() || !clientRef.current) return;
    const updated = await clientRef.current.rpc<SessionSummary>('session-runtime.updateSession', {
      sessionId: s.id,
      title: next.trim(),
    });
    setSessions((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
  };

  const handleDeleteSession = async (s: SessionSummary) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('session-runtime.deleteSession', { sessionId: s.id });
    setSessions((prev) => prev.filter((x) => x.id !== s.id));
    if (activeSessionId === s.id) handleCreateTask();
  };

  const handleRegisterProject = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    try {
      let proj: ProjectSummary;
      if (newProjectTab === 'git_repo') {
        const repoUrl = newProjectRepoUrl.trim();
        if (!repoUrl) return;
        proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', {
          sourceKind: 'git_repo',
          repoUrl,
          defaultBranch: newProjectBranch.trim() || 'main',
          defaultDriver: newProjectDriver,
        });
      } else {
        const p = newProjectPath.trim();
        if (!p) return;
        proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', {
          sourceKind: 'local_dir',
          rootPath: p,
          defaultDriver: newProjectDriver,
        });
      }
      setProjects((prev) => [proj, ...prev.filter((x) => x.id !== proj.id)]);
      setActiveProjectId(proj.id);
      setNewProjectPath('');
      setNewProjectRepoUrl('');
      setAddingProject(false);
    } catch (err) {
      window.alert(`添加项目失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!clientRef.current) return;
    await clientRef.current.rpc('workspace-node.removeProject', { projectId });
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    if (activeProjectId === projectId) setActiveProjectId('');
  };

  const handleSendPrompt = async (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    reasoningEffort?: ReasoningEffort;
    workingDir: string;
    useWorktree: boolean;
    workspaceDriver?: WorkspaceDriverKind;
    permissionMode: PermissionMode;
    attachments: PromptAttachment[];
  }) => {
    if (!clientRef.current || wsState !== 'connected') return;

    let targetSessionId = activeSession?.id ?? '';
    let effectiveDir = opts.workingDir || '.';
    let createdWorktreeId: string | undefined;
    let sandboxContainerId: string | undefined;
    let sandboxAgentDir: string | undefined;
    let effectiveDriver: WorkspaceDriverKind = opts.workspaceDriver ?? activeProject?.defaultDriver ?? 'local_worktree';

    if (!targetSessionId) {
      const needsPrepare =
        opts.useWorktree || effectiveDriver === 'docker_sandbox' || activeProject?.sourceKind === 'git_repo';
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
          ...(activeProject?.id ? { projectId: activeProject.id } : {}),
          workingDir: effectiveDir,
          driver: effectiveDriver,
          useWorktree: opts.useWorktree,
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
        title: opts.prompt.slice(0, 40),
        harness: opts.harness,
        modelGroup: opts.modelGroup,
        ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        workspaceDriver: effectiveDriver,
        ...(sandboxContainerId ? { sandboxContainerId } : {}),
        ...(sandboxAgentDir ? { sandboxAgentDir } : {}),
        workingDir: effectiveDir,
        ...(createdWorktreeId ? { worktreeId: createdWorktreeId } : {}),
        permissionMode: opts.permissionMode,
      });
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      targetSessionId = created.id;
      subscribeToSession(clientRef.current, created.id);
    }

    setIsStreaming(true);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    try {
      await clientRef.current.rpc('session-runtime.sendTurn', {
        sessionId: targetSessionId,
        prompt: opts.prompt,
        ...(opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      });
      await refreshMetadata(clientRef.current);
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

  const handleSwitchHarness = async (toHarness: RuntimeKind) => {
    if (!clientRef.current || !activeSession) return;
    const res = await clientRef.current.rpc<{ session: SessionSummary }>('session-runtime.switchHarnessHandover', {
      sessionId: activeSession.id,
      toHarness,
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

  const searchFiles = async (dir: string, query: string): Promise<string[]> => {
    if (!clientRef.current || wsState !== 'connected') return [];
    return clientRef.current.rpc<string[]>('workspace-node.searchFiles', { rootDir: dir, query, limit: 15 });
  };

  const readFileExcerpt = async (dir: string, relPath: string): Promise<string | null> => {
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
  };

  const invokeAppRpc = useCallback(async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    if (!clientRef.current) throw new Error('Daemon not connected');
    return clientRef.current.rpc<T>(method, params);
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

  const sessionsForProject = useCallback(
    (proj: ProjectSummary) => {
      const key = normalizePathKey(proj.rootPath);
      return sessions.filter((s) => normalizePathKey(s.workingDir).startsWith(key));
    },
    [sessions],
  );

  const pinnedProjects = useMemo(() => projects.filter((p) => pinnedProjectIds.includes(p.id)), [projects, pinnedProjectIds]);
  const unpinnedProjects = useMemo(() => projects.filter((p) => !pinnedProjectIds.includes(p.id)), [projects, pinnedProjectIds]);
  const pinnedSessions = useMemo(() => sessions.filter((s) => pinnedSessionIds.includes(s.id)), [sessions, pinnedSessionIds]);
  const unpinnedSessions = useMemo(() => sessions.filter((s) => !pinnedSessionIds.includes(s.id)), [sessions, pinnedSessionIds]);

  const filteredCmdSessions = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    if (!q) return sessions.slice(0, 8);
    return sessions.filter((s) => s.title.toLowerCase().includes(q) || s.workingDir.toLowerCase().includes(q));
  }, [sessions, cmdQuery]);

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
    mainView === 'apps'
      ? appWorkbenchTab === 'space'
        ? 'Space 与 GitHub / GitLab'
        : '应用托管与分发市场'
      : activeSession
        ? activeSession.title
        : '新建任务';

  const topbarBranch = activeWorktree?.branch ?? (activeProject?.isGit ? activeProject.defaultBranch : undefined);

  const pinSvg = (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );

  const renderSessionRow = (s: SessionSummary) => {
    const isPinned = pinnedSessionIds.includes(s.id);
    const isActive = mainView === 'session' && activeSessionId === s.id;
    return (
      <div
        key={s.id}
        className={`rk-task-row${isActive ? ' active' : ''}`}
        role="button"
        aria-label={s.title}
        tabIndex={0}
        onClick={() => handleSelectSession(s.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleSelectSession(s.id);
        }}
      >
        <div className="rk-task-row-top">
          <span className="rk-task-row-title">
            {s.status === 'running' && <span className="rk-task-dot running" />}
            <span className="rk-truncate">{s.title}</span>
          </span>
          <span className="rk-task-row-actions">
            <button
              type="button"
              className={`rk-sb-pin-btn${isPinned ? ' is-pinned' : ''}`}
              title={isPinned ? '取消置顶会话' : '置顶会话'}
              onClick={(e) => {
                e.stopPropagation();
                togglePinSession(s.id);
              }}
            >
              {pinSvg}
            </button>
            <button
              type="button"
              className="rk-sb-pin-btn"
              title="重命名会话"
              onClick={(e) => {
                e.stopPropagation();
                void handleRenameSession(s);
              }}
            >
              ✎
            </button>
            <button
              type="button"
              className="rk-sb-pin-btn"
              title="删除并释放会话"
              onClick={(e) => {
                e.stopPropagation();
                void handleDeleteSession(s);
              }}
            >
              ×
            </button>
            {s.updatedAtMs && <span className="rk-task-row-time tabular-nums">{formatRelativeTime(s.updatedAtMs)}</span>}
          </span>
        </div>
        <div className="rk-task-row-sub font-mono">{s.workingDir}</div>
      </div>
    );
  };

  const renderProjectRow = (p: ProjectSummary) => {
    const isPinned = pinnedProjectIds.includes(p.id);
    const isExpanded = Boolean(expandedProjectIds[p.id]);
    const childSessions = sessionsForProject(p);
    return (
      <div key={p.id} className="rk-sb-folder-wrap">
        <div
          className={`rk-sb-folder-row${activeProject?.id === p.id ? ' active' : ''}`}
          role="button"
          aria-label={p.name}
          tabIndex={0}
          onClick={() => {
            setActiveProjectId(p.id);
            setExpandedProjectIds((prev) => ({ ...prev, [p.id]: !prev[p.id] }));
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
          <span className="rk-sb-folder-name">{p.name}</span>
          <span className="rk-sb-nav-meta font-mono">
            {p.sourceKind === 'git_repo' ? `☁ ${p.defaultBranch || 'git'}` : p.isGit ? p.defaultBranch || 'git' : 'dir'}
          </span>
          <button
            type="button"
            className={`rk-sb-pin-btn${isPinned ? ' is-pinned' : ''}`}
            title={isPinned ? '取消置顶项目' : '置顶项目'}
            onClick={(e) => {
              e.stopPropagation();
              togglePinProject(p.id);
            }}
          >
            {pinSvg}
          </button>
          <button
            type="button"
            className="rk-sb-pin-btn"
            title="移除项目"
            onClick={(e) => {
              e.stopPropagation();
              void handleRemoveProject(p.id);
            }}
          >
            ×
          </button>
        </div>
        {isExpanded && (
          <div className="rk-sb-nested">
            {childSessions.length > 0 ? (
              childSessions.map((cs) => (
                <button
                  key={cs.id}
                  type="button"
                  className={`rk-task-row rk-task-row-compact${activeSessionId === cs.id && mainView === 'session' ? ' active' : ''}`}
                  onClick={() => handleSelectSession(cs.id)}
                >
                  <div className="rk-task-row-top">
                    <span className="rk-task-row-title">
                      {cs.status === 'running' && <span className="rk-task-dot running" />}
                      <span className="rk-truncate">{cs.title}</span>
                    </span>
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

  const activeRightAppId = rpActiveTab.startsWith('app:') ? rpActiveTab.slice(4) : null;

  return (
    <div className="rk-shell">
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
              title="模型路由与供应商设置"
              aria-label="模型设置"
              onClick={() => openRightTab('gateway')}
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
                onClick={handleCreateTask}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v8M8 12h8" />
                </svg>
                <span>新建任务</span>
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
                <span>应用托管</span>
                <span className="rk-sb-nav-pill tabular-nums">{hostedInstalls.length}</span>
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
              <button type="button" className="rk-sb-nav-item" onClick={() => openRightTab('gateway')}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <circle cx="5" cy="12" r="1.5" />
                  <circle cx="12" cy="12" r="1.5" />
                  <circle cx="19" cy="12" r="1.5" />
                </svg>
                <span>模型与编排</span>
                <span className="rk-sb-nav-meta tabular-nums">${totalCostUsd.toFixed(3)}</span>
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
                  className="rk-sb-sec-btn"
                  onClick={() => setCollapsedSections((p) => ({ ...p, pinned: !p.pinned }))}
                >
                  置顶 {collapsedSections.pinned ? '›' : '⌄'}
                </button>
                <span className="tabular-nums">{pinnedProjects.length + pinnedSessions.length}</span>
              </div>
              {!collapsedSections.pinned && (
                <div className="rk-sb-list">
                  {pinnedProjects.length + pinnedSessions.length === 0 ? (
                    <div className="rk-sb-empty-hint">悬停任意会话或项目点击图钉即可置顶</div>
                  ) : (
                    <>
                      {pinnedProjects.map(renderProjectRow)}
                      {pinnedSessions.map(renderSessionRow)}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* 2. 会话 (Independent Section) */}
            <div aria-label="任务会话列表">
              <div className="rk-sb-sec-head">
                <button
                  type="button"
                  className="rk-sb-sec-btn"
                  onClick={() => setCollapsedSections((p) => ({ ...p, sessions: !p.sessions }))}
                >
                  会话 {collapsedSections.sessions ? '›' : '⌄'}
                </button>
                <span className="tabular-nums">Solo · {unpinnedSessions.length}</span>
              </div>
              {!collapsedSections.sessions && (
                <div className="rk-sb-list">
                  {unpinnedSessions.length === 0 ? (
                    <div className="rk-sb-empty-hint">{sessions.length === 0 ? '暂无历史任务' : '全部会话已置顶'}</div>
                  ) : (
                    unpinnedSessions.map(renderSessionRow)
                  )}
                </div>
              )}
            </div>

            {/* 3. 项目 (Independent Section) */}
            <div aria-label="项目工作区">
              <div className="rk-sb-sec-head">
                <button
                  type="button"
                  className="rk-sb-sec-btn"
                  onClick={() => setCollapsedSections((p) => ({ ...p, projects: !p.projects }))}
                >
                  项目 {collapsedSections.projects ? '›' : '⌄'}
                </button>
                <button type="button" className="rk-sb-sec-action" onClick={() => setAddingProject((v) => !v)}>
                  {addingProject ? '取消' : '+ 添加'}
                </button>
              </div>
              {addingProject && (
                <div className="rk-project-add" style={{ flexDirection: 'column', gap: 6 }}>
                  <div className="rk-new-ws-seg" role="tablist" aria-label="项目来源">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newProjectTab === 'local_dir'}
                      className={`rk-new-ws-opt${newProjectTab === 'local_dir' ? ' active' : ''}`}
                      onClick={() => setNewProjectTab('local_dir')}
                    >
                      本地目录
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newProjectTab === 'git_repo'}
                      className={`rk-new-ws-opt${newProjectTab === 'git_repo' ? ' active' : ''}`}
                      onClick={() => setNewProjectTab('git_repo')}
                    >
                      云端 Git 仓库
                    </button>
                  </div>
                  {newProjectTab === 'local_dir' ? (
                    <input
                      className="rk-field font-mono"
                      placeholder="输入本地项目目录绝对路径..."
                      value={newProjectPath}
                      onChange={(e) => setNewProjectPath(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleRegisterProject();
                      }}
                    />
                  ) : (
                    <>
                      <input
                        className="rk-field font-mono"
                        placeholder="https://github.com/org/repo.git"
                        value={newProjectRepoUrl}
                        onChange={(e) => setNewProjectRepoUrl(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleRegisterProject();
                        }}
                      />
                      <input
                        className="rk-field font-mono"
                        placeholder="默认分支（默认 main）"
                        value={newProjectBranch}
                        onChange={(e) => setNewProjectBranch(e.target.value)}
                      />
                    </>
                  )}
                  <div className="rk-capsules" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <select
                      className="rk-field"
                      aria-label="默认执行驱动"
                      value={newProjectDriver}
                      onChange={(e) => setNewProjectDriver(e.target.value as WorkspaceDriverKind)}
                    >
                      <option value="local_worktree">本地 Worktree</option>
                      <option
                        value="docker_sandbox"
                        disabled={!driverCapabilities.find((c) => c.kind === 'docker_sandbox')?.available}
                      >
                        Docker 沙箱
                      </option>
                    </select>
                    <button type="button" className="rk-btn-solid" onClick={() => void handleRegisterProject()}>
                      确认
                    </button>
                  </div>
                </div>
              )}
              {!collapsedSections.projects && (
                <div className="rk-sb-list">
                  {unpinnedProjects.length === 0 ? (
                    <div className="rk-sb-empty-hint">{projects.length === 0 ? '默认当前目录 (.)' : '全部项目已置顶'}</div>
                  ) : (
                    unpinnedProjects.map(renderProjectRow)
                  )}
                </div>
              )}
            </div>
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
                <span className="rk-chev">›</span>
              </button>
            )}

            <div className="rk-sb-user-pill">
              <div className="rk-sb-user">
                <div className="rk-sb-avatar">RK</div>
                <div className="rk-sb-user-meta">
                  <div className="rk-sb-user-name">Rakko · Solo</div>
                  <div className="rk-sb-user-ver tabular-nums">
                    v0.1.0 · {wsState === 'connected' ? '已连接' : wsState}
                  </div>
                </div>
              </div>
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
                  title={theme === 'light' ? '切换深色主题' : '切换暖纸浅色主题'}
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
          <button type="button" className="rk-mini-icon-btn" title="新建任务" onClick={handleCreateTask}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v8M8 12h8" />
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
              style={{ width: 32, height: 32 }}
              title="切换明暗主题"
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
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
                const proj = projects.find((p) => p.id === miniFlyout.projectId);
                const list = proj ? sessionsForProject(proj) : [];
                return (
                  <>
                    <div className="rk-mf-head">
                      <button
                        type="button"
                        className="rk-mf-back-btn"
                        onClick={() => setMiniFlyout({ ...miniFlyout, projectId: null })}
                      >
                        ‹ {proj?.name ?? '项目'}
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
                          handleCreateTask();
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
                  <span className="rk-mf-meta tabular-nums">{sessions.length} 个任务</span>
                </div>
                <div className="rk-mf-list">
                  {projects.length === 0 ? (
                    <div className="rk-sb-empty-hint">默认当前目录 (.)</div>
                  ) : (
                    projects.map((p) => {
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
                            <span>›</span>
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
                <span className="rk-mf-meta tabular-nums">{sessions.length} 个会话</span>
              </div>
              <div className="rk-mf-list">
                {sessions.length === 0 ? (
                  <div className="rk-sb-empty-hint">暂无历史任务</div>
                ) : (
                  sessions.map((s) => (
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
                  ))
                )}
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
              <span className="rk-branch-tag font-mono">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
                {topbarBranch}
              </span>
            )}
            {wsState !== 'connected' && (
              <span className="rk-pill tabular-nums">
                <span className="rk-dot" data-state={wsState} /> {wsState}
              </span>
            )}
          </div>

          <div className="rk-topbar-right">
            <button
              type="button"
              className="rk-icon-btn"
              title="Orca 多 Agent 分屏编排（Module 3 预留）"
              onClick={() => openRightTab('launcher')}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M12 4v16" />
              </svg>
            </button>
            <button
              type="button"
              className={`rk-icon-btn${rpOpen ? ' active' : ''}`}
              title={rpOpen ? '关闭右侧栏' : '打开右侧面板 / 应用栏'}
              aria-label="切换右侧面板"
              onClick={() => {
                if (rpOpen) setRpOpen(false);
                else openRightTab(rpOpenTabs.length > 0 ? rpActiveTab : 'launcher');
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
              </svg>
            </button>
          </div>
        </header>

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

        {mainView === 'apps' ? (
          <AppHostingWorkbench
            connected={wsState === 'connected'}
            theme={theme}
            sandboxOrigin={sandboxOrigin}
            externalTab={appWorkbenchTab}
            launchInSidePanel
            onSelectActiveApp={(appId) => {
              if (appId) openHostedAppInSidePanel(appId);
            }}
            onInstallsChanged={setHostedInstalls}
            invokeRpc={invokeAppRpc}
          />
        ) : (
          <SessionWorkbench
            bridge={bridge}
            connected={wsState === 'connected'}
            activeSession={activeSession}
            defaultWorkingDir={activeProject?.rootPath ?? '.'}
            defaultIsGit={activeProject?.isGit ?? true}
            defaultSourceKind={activeProject?.sourceKind ?? 'local_dir'}
            defaultDriver={activeProject?.defaultDriver ?? 'local_worktree'}
            {...(activeProject?.repoUrl ? { defaultRepoUrl: activeProject.repoUrl } : {})}
            driverCapabilities={driverCapabilities}
            {...(activeProject?.name ? { activeProjectName: activeProject.name } : {})}
            {...(topbarBranch ? { worktreeBranch: topbarBranch } : {})}
            availableHarnesses={availableHarnesses}
            modelGroups={routes.map((r) => r.group)}
            modelCatalog={modelCatalog}
            recentSessions={sessions.map((s) => ({ id: s.id, title: s.title }))}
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
            onOpenModelSettings={() => openRightTab('gateway')}
            onSelectSessionRef={handleSelectSession}
            onNewTask={handleCreateTask}
          />
        )}
      </main>

      {/* ================= RIGHT SIDE PANEL (Resizable 300..780px + Multi-Tab Apps & Inspector) ================= */}
      {rpOpen && (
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
                        <span>›</span>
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
                    <div className="rk-launcher-right">›</div>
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
                      <span>›</span>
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
                      <span>›</span>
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
                      <span>›</span>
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
                    <div className="rk-launcher-right">›</div>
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
                      <span>›</span>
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
                <div className="rk-section-label">待处理审批与提问 ({inboxItems.length})</div>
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
                {inboxItems.length === 0 && <div className="rk-sb-empty-hint">当前无阻塞待办项。</div>}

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
                invokeKmRpc={async (method, params) => {
                  if (!clientRef.current) throw new Error('尚未连接 Solo Daemon');
                  return await clientRef.current.rpc(`knowledge-memory.${method}`, params);
                }}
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
                <span>切换暖纸浅色 / 暖炭深色主题</span>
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
    </div>
  );
}
