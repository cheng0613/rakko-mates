import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  microsToUsd,
  type AttentionInboxItem,
  type HostedAppInstallSummary,
  type PermissionMode,
  type RuntimeKind,
} from '@rakko/contracts';
import type { ThemeMode } from '@rakko/design-system';
import {
  RakkoWsClient,
  type HostShellBridge,
  type StreamEventMessage,
  type WsConnectionState,
} from '@rakko/ui-host-sdk';
import { AppHostingWorkbench } from '@rakko/ui-app-hosting';
import {
  SessionWorkbench,
  type AsyncQuestionItem,
  type HarnessOption,
  type PendingApprovalItem,
  type PromptAttachment,
  type SessionStatsSummary,
  type SessionSummary,
} from '@rakko/ui-session';
import { XtermPane } from './components/XtermPane.js';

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
  rootPath: string;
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

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mainView, setMainView] = useState<'session' | 'apps'>('session');
  const [activeHostedAppId, setActiveHostedAppId] = useState<string | null>(null);
  const [sandboxOrigin, setSandboxOrigin] = useState('');
  const [hostedInstalls, setHostedInstalls] = useState<HostedAppInstallSummary[]>([]);
  const [drawerTab, setDrawerTab] = useState<'inbox' | 'gateway' | 'files' | 'diff' | 'terminal' | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');

  const [wsUrl, setWsUrl] = useState(DEFAULT_WS_URL);
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');

  // Workspace projects & worktrees
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [newProjectPath, setNewProjectPath] = useState('');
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
  const [ledger, setLedger] = useState<LedgerSummary[]>([]);

  // Diff state
  const [diffSummary, setDiffSummary] = useState<DiffSummary | null>(null);
  const [diffNotice, setDiffNotice] = useState('');

  const clientRef = useRef<RakkoWsClient | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Global Cmd+K / Ctrl+K command palette shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setCmdQuery('');
      } else if (e.key === 'Escape') {
        setCmdOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const currentWorkingDir = activeSession?.workingDir ?? activeProject?.rootPath ?? '.';
  const activeWorktree = activeSession?.worktreeId
    ? worktrees.find((w) => w.id === activeSession.worktreeId) ?? null
    : null;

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
      return;
    }
    try {
      const stats = await client.rpc<SessionStatsSummary>('session-runtime.getSessionStats', { sessionId: sid });
      setSessionStats(stats);
    } catch {
      setSessionStats(null);
    }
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

    // Restore authoritative backend run state immediately (survives refresh & session switches!)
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
    const [r, l, h, s, aprs, qs, provList, activeProv, projs, wts, audits, appCfg, appInstalls] = await Promise.all([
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
    if (appCfg.sandboxOrigin) setSandboxOrigin(appCfg.sandboxOrigin);
    setHostedInstalls(appInstalls);
    if (activeProv) {
      setProviderBaseUrl((prev) => prev || activeProv.baseUrl);
      setProviderModelId((prev) => prev || activeProv.modelId);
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

  const loadDirectory = async (rootDir: string, subdir = '') => {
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
  };

  const refreshDiff = async (dirOverride?: string) => {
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
  };

  const openDrawer = (tab: 'inbox' | 'gateway' | 'files' | 'diff' | 'terminal') => {
    const next = drawerTab === tab ? null : tab;
    setDrawerTab(next);
    if (next === 'diff') void refreshDiff();
    if (next === 'files') {
      setFilePreview(null);
      void loadDirectory(currentWorkingDir, '');
    }
  };

  const bridge: HostShellBridge = useMemo(
    () => ({
      navigate: () => {},
      getTheme: () => theme,
      setTheme: (next) => setTheme(next),
      openRightSidebar: (tabId) => {
        if (tabId === 'inbox' || tabId === 'gateway' || tabId === 'files' || tabId === 'diff' || tabId === 'terminal') {
          setDrawerTab(tabId);
          if (tabId === 'diff') void refreshDiff();
          if (tabId === 'files') void loadDirectory(currentWorkingDir, '');
        }
      },
      closeRightSidebar: () => setDrawerTab(null),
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [theme, inboxItems, currentWorkingDir, wsState],
  );

  const handleCreateTask = () => {
    setActiveSessionId('');
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
    setActiveTools([]);
    setIsStreaming(false);
    setSessionStats(null);
  };

  const handleSelectSession = (sid: string) => {
    setActiveSessionId(sid);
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
    const p = newProjectPath.trim();
    if (!p || !clientRef.current || wsState !== 'connected') return;
    try {
      const proj = await clientRef.current.rpc<ProjectSummary>('workspace-node.registerProject', { rootPath: p });
      setProjects((prev) => [proj, ...prev.filter((x) => x.id !== proj.id)]);
      setActiveProjectId(proj.id);
      setNewProjectPath('');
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
    workingDir: string;
    useWorktree: boolean;
    permissionMode: PermissionMode;
    attachments: PromptAttachment[];
  }) => {
    if (!clientRef.current || wsState !== 'connected') return;

    let targetSessionId = activeSession?.id ?? '';
    let effectiveDir = opts.workingDir || '.';
    let createdWorktreeId: string | undefined;

    if (!targetSessionId) {
      if (opts.useWorktree) {
        const wt = await clientRef.current.rpc<WorktreeSummary>('workspace-node.createWorktree', {
          repoRoot: effectiveDir,
          workerLabel: opts.harness,
        });
        effectiveDir = wt.path;
        createdWorktreeId = wt.id;
        setWorktrees((prev) => [wt, ...prev]);
      }

      const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
        title: opts.prompt.slice(0, 40),
        harness: opts.harness,
        modelGroup: opts.modelGroup,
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
      if (drawerTab === 'diff') await refreshDiff(effectiveDir);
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
    await clientRef.current.rpc('model-gateway.setBudgetLimit', {
      scopeKind: 'workspace',
      scopeId: ctx.workspaceId,
      periodKey: day,
      limitMicros: Math.round(usd * 1_000_000),
    });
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

  const filteredCmdSessions = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    if (!q) return sessions.slice(0, 8);
    return sessions.filter((s) => s.title.toLowerCase().includes(q) || s.workingDir.toLowerCase().includes(q));
  }, [sessions, cmdQuery]);

  const invokeAppRpc = useCallback(async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    if (!clientRef.current) throw new Error('Daemon not connected');
    return clientRef.current.rpc<T>(method, params);
  }, []);

  const pinnedHostedApps = useMemo(
    () => hostedInstalls.filter((i) => i.pinnedToSidebar),
    [hostedInstalls],
  );

  const totalCostUsd = microsToUsd(ledger.reduce((s, e) => s + e.costMicros, 0));

  return (
    <div className="rk-shell">
      {sidebarOpen && (
        <aside className="rk-sidebar">
          <div className="rk-sidebar-header">
            <span>Rakko</span>
            <button type="button" className="rk-btn-icon" onClick={() => setSidebarOpen(false)}>
              收起
            </button>
          </div>

          <div className="rk-sidebar-actions">
            <button
              type="button"
              className="rk-btn-primary"
              onClick={() => {
                setMainView('session');
                handleCreateTask();
              }}
            >
              + 新建任务
            </button>
            <button
              type="button"
              className="rk-btn-icon font-mono"
              title="命令面板 (Ctrl+K)"
              onClick={() => {
                setCmdOpen(true);
                setCmdQuery('');
              }}
            >
              ⌘K
            </button>
          </div>

          <div className="rk-nav-section" aria-label="项目工作区">
            <div className="rk-section-head">
              <span className="rk-section-label">项目工作区</span>
              <button type="button" className="rk-btn-icon" onClick={() => setAddingProject((v) => !v)}>
                {addingProject ? '取消' : '+ 添加'}
              </button>
            </div>
            {addingProject && (
              <div className="rk-project-add">
                <input
                  className="rk-field font-mono"
                  placeholder="输入本地项目目录绝对路径..."
                  value={newProjectPath}
                  onChange={(e) => setNewProjectPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleRegisterProject();
                  }}
                />
                <button type="button" className="rk-send-btn" onClick={() => void handleRegisterProject()}>
                  确认
                </button>
              </div>
            )}
            {projects.length === 0 ? (
              <div className="rk-section-label">默认当前目录 (.)</div>
            ) : (
              projects.map((p) => (
                <div key={p.id} className="rk-session-row">
                  <button
                    type="button"
                    className="rk-nav-item"
                    data-active={activeProject?.id === p.id}
                    onClick={() => {
                      setActiveProjectId(p.id);
                      if (drawerTab === 'files') void loadDirectory(p.rootPath, '');
                    }}
                  >
                    <span className="rk-truncate">{p.name}</span>
                    <span className="font-mono">{p.isGit ? p.defaultBranch || 'git' : 'dir'}</span>
                  </button>
                  <button
                    type="button"
                    className="rk-btn-icon"
                    title="移除项目"
                    onClick={() => void handleRemoveProject(p.id)}
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="rk-nav-section" aria-label="托管应用与市场">
            <div className="rk-section-head">
              <span className="rk-section-label">托管应用</span>
              <button
                type="button"
                className="rk-btn-icon"
                onClick={() => {
                  setMainView('apps');
                  setActiveHostedAppId(null);
                }}
              >
                市场
              </button>
            </div>
            <button
              type="button"
              className="rk-nav-item"
              data-active={mainView === 'apps' && !activeHostedAppId}
              onClick={() => {
                setMainView('apps');
                setActiveHostedAppId(null);
              }}
            >
              <span className="rk-truncate">应用托管与分发市场</span>
              <span className="font-mono">{hostedInstalls.length}</span>
            </button>
            {pinnedHostedApps.map((ins) => (
              <button
                key={ins.id}
                type="button"
                className="rk-nav-item"
                data-active={mainView === 'apps' && activeHostedAppId === ins.appId}
                onClick={() => {
                  setMainView('apps');
                  setActiveHostedAppId(ins.appId);
                }}
              >
                <span className="rk-truncate">{ins.appName ?? ins.appSlug ?? ins.appId}</span>
                <span className="font-mono">v{ins.installedVersion}</span>
              </button>
            ))}
          </div>

          <div className="rk-tasks" aria-label="任务会话列表">
            <div className="rk-section-label">任务会话 ({sessions.length})</div>
            {sessions.length === 0 ? (
              <div className="rk-section-label">暂无历史任务</div>
            ) : (
              sessions.map((s) => (
                <div key={s.id} className="rk-session-row">
                  <button
                    type="button"
                    className="rk-nav-item"
                    data-active={mainView === 'session' && activeSessionId === s.id}
                    onClick={() => {
                      setMainView('session');
                      handleSelectSession(s.id);
                    }}
                  >
                    <span className="rk-truncate">
                      {s.status === 'running' ? '● ' : ''}
                      {s.title}
                    </span>
                    <span className="font-mono">{s.harness}</span>
                  </button>
                  <button
                    type="button"
                    className="rk-btn-icon"
                    title="重命名"
                    onClick={() => void handleRenameSession(s)}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="rk-btn-icon"
                    title="删除并释放会话"
                    onClick={() => void handleDeleteSession(s)}
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="rk-sidebar-footer">
            <span className="tabular-nums">Solo · 本机加密</span>
            <button type="button" className="rk-btn-icon" onClick={() => openDrawer('gateway')}>
              模型设置
            </button>
          </div>
        </aside>
      )}

      <main className="rk-main">
        <header className="rk-topbar">
          <div className="rk-topbar-left">
            {!sidebarOpen && (
              <button type="button" className="rk-btn-icon" onClick={() => setSidebarOpen(true)}>
                侧栏
              </button>
            )}
            <span className="rk-truncate">{activeSession ? activeSession.title : 'Rakko Agent 工作台'}</span>
            <span className="rk-status-pill tabular-nums">
              <span className="rk-dot" data-state={wsState} />
              {wsState === 'connected' ? '已连接' : wsState}
            </span>
          </div>

          <div className="rk-topbar-right">
            <button
              type="button"
              className="rk-btn-icon tabular-nums"
              data-active={drawerTab === 'inbox'}
              onClick={() => openDrawer('inbox')}
            >
              待办与审计 {inboxItems.length > 0 ? `(${inboxItems.length})` : ''}
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              data-active={drawerTab === 'files'}
              onClick={() => openDrawer('files')}
            >
              文件
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              data-active={drawerTab === 'diff'}
              onClick={() => openDrawer('diff')}
            >
              Diff
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              data-active={drawerTab === 'terminal'}
              onClick={() => openDrawer('terminal')}
            >
              终端
            </button>
            <button
              type="button"
              className="rk-btn-icon tabular-nums"
              data-active={drawerTab === 'gateway'}
              onClick={() => openDrawer('gateway')}
            >
              模型 (${totalCostUsd.toFixed(4)})
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            >
              {theme === 'light' ? '深色' : '浅色'}
            </button>
          </div>
        </header>

        {wsState !== 'connected' && (
          <div className="rk-drawer-body">
            <div className="rk-capsules">
              <input
                className="rk-capsule font-mono"
                value={wsUrl}
                onChange={(e) => setWsUrl(e.target.value)}
                aria-label="Daemon WS URL"
              />
              <input
                className="rk-capsule font-mono"
                type="password"
                placeholder="local_access_token"
                value={wsToken}
                onChange={(e) => setWsToken(e.target.value)}
                aria-label="Local Access Token"
              />
              <button
                type="button"
                className="rk-capsule"
                data-accent="true"
                onClick={() => connectWith(wsUrl, wsToken)}
              >
                连接本机 Daemon
              </button>
            </div>
          </div>
        )}

        {mainView === 'apps' ? (
          <AppHostingWorkbench
            connected={wsState === 'connected'}
            theme={theme}
            sandboxOrigin={sandboxOrigin}
            activeAppId={activeHostedAppId}
            onSelectActiveApp={setActiveHostedAppId}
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
            availableHarnesses={availableHarnesses}
            modelGroups={routes.map((r) => r.group)}
            events={events}
            streamingText={streamingText}
            streamingThinking={streamingThinking}
            activeTools={activeTools}
            isStreaming={isStreaming}
            pendingApprovals={approvals}
            pendingQuestions={questions}
            sessionStats={sessionStats}
            pendingExternalAttachments={externalAttachments}
            onConsumeExternalAttachments={() => setExternalAttachments([])}
            onSendPrompt={handleSendPrompt}
            onUpdateSession={handleUpdateSession}
            onCompactSession={handleCompactSession}
            onSteerTurn={handleSteerTurn}
            onInterruptTurn={handleInterruptTurn}
            onSwitchHarness={handleSwitchHarness}
            onResolveApproval={handleResolveApproval}
            onAnswerQuestion={handleAnswerQuestion}
            onSearchFiles={searchFiles}
            onReadFileExcerpt={readFileExcerpt}
            onNewTask={handleCreateTask}
          />
        )}
      </main>

      {drawerTab && (
        <aside className="rk-drawer">
          <div className="rk-sidebar-header">
            <span>
              {drawerTab === 'inbox'
                ? '待办与安全审计'
                : drawerTab === 'gateway'
                  ? '模型路由、预算与账本'
                  : drawerTab === 'files'
                    ? '项目文件浏览'
                    : drawerTab === 'diff'
                      ? '工作区变更 & Worktree'
                      : '交互式终端 (PTY)'}
            </span>
            <button type="button" className="rk-btn-icon" onClick={() => setDrawerTab(null)}>
              关闭
            </button>
          </div>

          <div className="rk-drawer-body rk-drawer-scroll">
            {drawerTab === 'inbox' ? (
              <>
                <div className="rk-section-label">待处理审批与提问 ({inboxItems.length})</div>
                {approvals.map((apr) => (
                  <div key={apr.id} className="rk-stream-panel">
                    <div className="rk-stream-header">
                      <span className="rk-badge-warn">P0 · 工具审批</span>
                      <span className="font-mono">{apr.toolName}</span>
                    </div>
                    <div className="rk-drawer-body">
                      <div>{apr.reason}</div>
                      <div className="rk-capsules">
                        <button
                          type="button"
                          className="rk-capsule"
                          data-accent="true"
                          onClick={() => void handleResolveApproval(apr.id, 'approved', { scope: 'once' })}
                        >
                          批准一次
                        </button>
                        <button
                          type="button"
                          className="rk-capsule rk-capsule-danger"
                          onClick={() => void handleResolveApproval(apr.id, 'denied')}
                        >
                          拒绝
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
                {inboxItems.length === 0 && <div className="rk-section-label">当前无阻塞待办项。</div>}

                <div className="rk-section-label">不可变安全审计日志 ({auditLogs.length})</div>
                {auditLogs.map((a) => (
                  <div key={a.id} className="rk-stream-row">
                    <span className="font-mono">{a.action}</span>
                    <span className="rk-stream-body font-mono rk-truncate">{a.resourceId}</span>
                  </div>
                ))}
              </>
            ) : drawerTab === 'gateway' ? (
              <>
                <div className="rk-stream-panel">
                  <div className="rk-stream-header">
                    <strong>模型 Provider 配置（DPAPI 加密）</strong>
                  </div>
                  <div className="rk-drawer-body">
                    <input
                      className="rk-field font-mono"
                      placeholder="Provider 标识 (如 deepseek / claude-prod)"
                      value={providerIdInput}
                      onChange={(e) => setProviderIdInput(e.target.value)}
                    />
                    <div className="rk-capsules">
                      <select
                        className="rk-capsule"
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
                        className="rk-capsule"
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
                      <button type="button" className="rk-capsule" onClick={() => void handleTestProvider()}>
                        测试连通性
                      </button>
                      <button type="button" className="rk-send-btn" onClick={() => void handleSaveProvider()}>
                        加密保存
                      </button>
                    </div>
                    {providerNotice && <div className="rk-section-label">{providerNotice}</div>}
                  </div>
                </div>

                {savedProviders.length > 0 && (
                  <>
                    <div className="rk-section-label">已保存的加密线路</div>
                    {savedProviders.map((p) => (
                      <div key={p.providerId} className="rk-stream-row">
                        <span className="font-mono">{p.providerId}</span>
                        <span className="rk-stream-body font-mono rk-truncate">
                          [{p.modelGroup}] {p.protocol} · {p.modelId}
                        </span>
                        <button
                          type="button"
                          className="rk-btn-icon"
                          onClick={() => void handleDeleteProvider(p.providerId)}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </>
                )}

                <div className="rk-stream-panel">
                  <div className="rk-stream-header">
                    <strong>今日工作区硬预算上限（微美元防透支）</strong>
                  </div>
                  <div className="rk-drawer-body">
                    <div className="rk-capsules">
                      <input
                        className="rk-field tabular-nums"
                        placeholder="美元上限 (如 5.00)"
                        value={dailyBudgetUsd}
                        onChange={(e) => setDailyBudgetUsd(e.target.value)}
                      />
                      <button type="button" className="rk-capsule" onClick={() => void handleSaveDailyBudget()}>
                        设定上限
                      </button>
                    </div>
                  </div>
                </div>

                <div className="rk-section-label tabular-nums">
                  消耗账本：{ledger.length} 条 · 累计 ${totalCostUsd.toFixed(6)}
                </div>
              </>
            ) : drawerTab === 'files' ? (
              <>
                <div className="rk-capsules">
                  {dirSubpath && (
                    <button
                      type="button"
                      className="rk-capsule"
                      onClick={() => {
                        const parent = dirSubpath.split('/').slice(0, -1).join('/');
                        void loadDirectory(currentWorkingDir, parent);
                      }}
                    >
                      ↑ 上级目录
                    </button>
                  )}
                  <span className="font-mono rk-truncate">{dirSubpath || currentWorkingDir}</span>
                </div>
                {dirEntries.map((ent) => (
                  <button
                    key={ent.relPath}
                    type="button"
                    className="rk-nav-item font-mono"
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
                      {ent.kind === 'dir' ? '▸ ' : ''}
                      {ent.name}
                    </span>
                    {ent.sizeBytes !== undefined && <span className="tabular-nums">{ent.sizeBytes}B</span>}
                  </button>
                ))}
                {filePreview && (
                  <div className="rk-stream-panel">
                    <div className="rk-stream-header">
                      <span className="font-mono rk-truncate">{filePreview.path}</span>
                      <button
                        type="button"
                        className="rk-capsule"
                        data-accent="true"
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
              </>
            ) : drawerTab === 'diff' ? (
              <>
                {activeWorktree && (
                  <div className="rk-stream-panel">
                    <div className="rk-stream-header">
                      <strong>隔离 Worktree 分支</strong>
                      <span className="font-mono">{activeWorktree.branch}</span>
                    </div>
                    <div className="rk-drawer-body">
                      <div className="rk-capsules">
                        <button
                          type="button"
                          className="rk-capsule"
                          data-accent="true"
                          onClick={() => void handleMergeWorktree()}
                        >
                          Merge 回主干
                        </button>
                        <button
                          type="button"
                          className="rk-capsule rk-capsule-danger"
                          onClick={() => void handleRemoveWorktree()}
                        >
                          清理 Worktree
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                <div className="rk-capsules">
                  <button type="button" className="rk-capsule" onClick={() => void refreshDiff()}>
                    刷新变更
                  </button>
                  <span className="font-mono rk-truncate">{currentWorkingDir}</span>
                </div>
                {diffNotice && <div className="rk-section-label">{diffNotice}</div>}
                {diffSummary ? (
                  <>
                    <div className="rk-section-label tabular-nums">
                      变更文件：{diffSummary.totalFiles}（大文件/二进制略过：{diffSummary.truncatedFiles}）
                    </div>
                    {diffSummary.files.length === 0 ? (
                      <span>当前工作区干净，无未提交变更。</span>
                    ) : (
                      diffSummary.files.map((f) => (
                        <details key={f.path} className="rk-stream-panel">
                          <summary className="rk-stream-header rk-diff-summary">
                            <span className="font-mono">{f.status}</span>
                            <span className="rk-stream-body font-mono">{f.path}</span>
                            <button
                              type="button"
                              className="rk-btn-icon"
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
                            <div className="rk-drawer-body">
                              {f.binary ? '二进制文件（仅展示统计）' : '大文件或无补丁内容'}
                            </div>
                          )}
                        </details>
                      ))
                    )}
                  </>
                ) : (
                  <span>点击「刷新变更」查看当前 Git 工作区 Diff。</span>
                )}
              </>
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

      {cmdOpen && (
        <div className="rk-modal-backdrop" onClick={() => setCmdOpen(false)}>
          <div className="rk-cmd-palette" onClick={(e) => e.stopPropagation()}>
            <input
              autoFocus
              className="rk-field"
              placeholder="搜索任务会话或输入快捷操作..."
              value={cmdQuery}
              onChange={(e) => setCmdQuery(e.target.value)}
            />
            <div className="rk-section-label">快捷操作</div>
            <button
              type="button"
              className="rk-nav-item"
              onClick={() => {
                handleCreateTask();
                setCmdOpen(false);
              }}
            >
              <span>新建任务会话</span>
            </button>
            <button
              type="button"
              className="rk-nav-item"
              onClick={() => {
                openDrawer('terminal');
                setCmdOpen(false);
              }}
            >
              <span>打开交互式终端 (PTY)</span>
            </button>
            <button
              type="button"
              className="rk-nav-item"
              onClick={() => {
                openDrawer('diff');
                setCmdOpen(false);
              }}
            >
              <span>查看工作区 Diff / Worktree</span>
            </button>
            <button
              type="button"
              className="rk-nav-item"
              onClick={() => {
                setTheme((t) => (t === 'light' ? 'dark' : 'light'));
                setCmdOpen(false);
              }}
            >
              <span>切换浅色 / 深色主题</span>
            </button>
            {filteredCmdSessions.length > 0 && (
              <>
                <div className="rk-section-label">切换历史会话</div>
                {filteredCmdSessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="rk-nav-item"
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
      )}
    </div>
  );
}
