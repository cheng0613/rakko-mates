import { useEffect, useMemo, useRef, useState } from 'react';
import {
  microsToUsd,
  type AttentionInboxItem,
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
import {
  SessionWorkbench,
  type HarnessOption,
  type PendingApprovalItem,
  type SessionSummary,
} from '@rakko/ui-session';

interface RouteSummary {
  group: string;
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
}

interface ProviderSummary {
  providerId: string;
  protocol: string;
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

interface DiffSummary {
  worktreePath: string;
  totalFiles: number;
  truncatedFiles: number;
  files: Array<{ path: string; status: string; bytes: number; binary?: boolean; statOnly: boolean; patch?: string }>;
}

const BUSINESS_NAV = [
  { id: 'teammates', label: '伙伴' },
  { id: 'workflows', label: '编排' },
  { id: 'schedules', label: '定时调度' },
  { id: 'knowledge', label: '技能与知识库' },
  { id: 'apps', label: '应用市场' },
  { id: 'nodes', label: '设备与共享' },
] as const;

const INITIAL_URL_TOKEN = (() => {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') ?? '';
  if (token) {
    params.delete('token');
    const nextSearch = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
  }
  return token;
})();

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<'inbox' | 'gateway' | 'diff' | 'terminal' | null>(null);
  const [activeNav, setActiveNav] = useState<string>('tasks');

  const [wsUrl, setWsUrl] = useState('ws://127.0.0.1:3741/ws');
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [availableHarnesses, setAvailableHarnesses] = useState<HarnessOption[]>([
    { kind: 'pi', installed: true, source: 'managed' },
    { kind: 'claude-code', installed: false, source: 'unavailable' },
    { kind: 'codex', installed: false, source: 'unavailable' },
    { kind: 'acp', installed: false, source: 'unavailable' },
  ]);
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [providerSummary, setProviderSummary] = useState<ProviderSummary | null>(null);
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerModelId, setProviderModelId] = useState('');
  const [providerApiKey, setProviderApiKey] = useState('');
  const [providerNotice, setProviderNotice] = useState('');

  const [ledger, setLedger] = useState<LedgerSummary[]>([]);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [diffSummary, setDiffSummary] = useState<DiffSummary | null>(null);
  const [events, setEvents] = useState<StreamEventMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);

  // Interactive workspace PTY terminal state (WN-07)
  const [ptyId, setPtyId] = useState<string | null>(null);
  const [ptyOutput, setPtyOutput] = useState('');
  const [ptyInput, setPtyInput] = useState('');
  const ptyCloseRef = useRef<(() => void) | null>(null);

  const clientRef = useRef<RakkoWsClient | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const refreshApprovals = async (client: RakkoWsClient) => {
    try {
      const aprs = await client.rpc<PendingApprovalItem[]>('session-runtime.listPendingApprovals');
      setApprovals(aprs);
    } catch {
      // Ignore transient errors
    }
  };

  const subscribeToSession = (client: RakkoWsClient, sessionId: string) => {
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
    if (!sessionId) return;
    unsubRef.current = client.subscribeSession(sessionId, 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as { kind?: string; type?: string; text?: string };
        if ((chunk.kind === 'text_delta' || chunk.type === 'assistant.text.delta') && chunk.text) {
          setStreamingText((prev) => prev + chunk.text);
        } else if ((chunk.kind === 'thinking_delta' || chunk.type === 'assistant.thinking.delta') && chunk.text) {
          setStreamingThinking((prev) => prev + chunk.text);
        }
        return;
      }
      if (ev.topic === 'approval.requested' || ev.topic === 'approval.resolved') {
        void refreshApprovals(client);
      }
      if (ev.topic === 'session.event.appended') {
        setStreamingText('');
        setStreamingThinking('');
      }
      setEvents((prev) => [...prev, ev]);
    });
  };

  const refreshMetadata = async (client: RakkoWsClient) => {
    const [r, l, h, s, aprs, prov] = await Promise.all([
      client.rpc<RouteSummary[]>('model-gateway.listRoutes'),
      client.rpc<LedgerSummary[]>('model-gateway.queryUsageLedger', { limit: 20 }),
      client.rpc<HarnessOption[]>('session-runtime.listAvailableHarnesses'),
      client.rpc<SessionSummary[]>('session-runtime.listSessions', { limit: 20 }),
      client.rpc<PendingApprovalItem[]>('session-runtime.listPendingApprovals'),
      client.rpc<ProviderSummary | null>('model-gateway.getActiveProviderSummary'),
    ]);
    setRoutes(r);
    setLedger(l);
    setAvailableHarnesses(h);
    setSessions(s);
    setApprovals(aprs);
    setProviderSummary(prov);
    if (prov) {
      setProviderBaseUrl((prev) => prev || prov.baseUrl);
      setProviderModelId((prev) => prev || prov.modelId);
    }
  };

  const connectWith = (url: string, token: string) => {
    unsubRef.current?.();
    ptyCloseRef.current?.();
    ptyCloseRef.current = null;
    setPtyId(null);
    clientRef.current?.close();
    if (!token.trim()) return;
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
      ptyCloseRef.current?.();
      clientRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const inboxItems: AttentionInboxItem[] = useMemo(() => {
    const fromApprovals: AttentionInboxItem[] = approvals.map((a) => ({
      id: a.id,
      priority: 'P0',
      kind: 'tool_approval',
      title: `工具审批：${a.toolName} (${a.reason})`,
      sourceModule: 'session-runtime',
      targetRoute: `/tasks/${a.sessionId}`,
      createdAtMs: Date.now(),
    }));
    if (fromApprovals.length > 0) return fromApprovals;
    return [
      {
        id: 'inbox_ready',
        priority: 'P4',
        kind: 'delivery_review',
        title: '通用 Agent 基座已就绪：支持受管 Pi 与多 Harness 自主任务闭环',
        sourceModule: 'session-runtime',
        targetRoute: `/tasks/${activeSessionId || 'new'}`,
        createdAtMs: Date.now(),
      },
    ];
  }, [approvals, activeSessionId]);

  const bridge: HostShellBridge = useMemo(
    () => ({
      navigate: (p) => setActiveNav(p),
      getTheme: () => theme,
      setTheme: (next) => setTheme(next),
      openRightSidebar: (tabId) =>
        setDrawerTab(
          tabId === 'inbox' || tabId === 'gateway' || tabId === 'terminal' ? tabId : 'diff',
        ),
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
    [theme, inboxItems],
  );

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  const handleCreateTask = async () => {
    setActiveNav('tasks');
    setActiveSessionId('');
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    setStreamingThinking('');
  };

  const handleSelectSession = (sid: string) => {
    setActiveNav('tasks');
    setActiveSessionId(sid);
    if (clientRef.current && wsState === 'connected') {
      subscribeToSession(clientRef.current, sid);
    }
  };

  const handleSendPrompt = async (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    workingDir: string;
    permissionMode: PermissionMode;
    orcaEnabled: boolean;
  }) => {
    if (!clientRef.current || wsState !== 'connected') {
      setEvents((prev) => [
        ...prev,
        {
          subscriptionId: 'local_preview',
          topic: 'session.event.appended',
          seq: prev.length + 1,
          data: { role: 'user', text: opts.prompt, harness: opts.harness },
        },
      ]);
      return;
    }

    let targetSessionId = activeSession?.id ?? '';
    if (!targetSessionId) {
      const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
        title: opts.prompt.slice(0, 36),
        harness: opts.harness,
        modelGroup: opts.modelGroup,
        workingDir: opts.workingDir || '.',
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
    try {
      await clientRef.current.rpc('session-runtime.sendTurn', {
        sessionId: targetSessionId,
        prompt: opts.prompt,
      });
      await refreshMetadata(clientRef.current);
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
    }
  };

  const handleSteerTurn = async (message: string) => {
    if (!clientRef.current || wsState !== 'connected' || !activeSession) return;
    await clientRef.current.rpc('session-runtime.steerTurn', {
      sessionId: activeSession.id,
      message,
    });
  };

  const handleInterruptTurn = async () => {
    if (!clientRef.current || wsState !== 'connected' || !activeSession) return;
    await clientRef.current.rpc('session-runtime.interruptTurn', {
      sessionId: activeSession.id,
    });
  };

  const handleSwitchHarness = async (toHarness: RuntimeKind) => {
    if (!clientRef.current || wsState !== 'connected' || !activeSession) return;
    const res = await clientRef.current.rpc<{ session: SessionSummary }>('session-runtime.switchHarnessHandover', {
      sessionId: activeSession.id,
      toHarness,
    });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
  };

  const handleResolveApproval = async (approvalId: string, decision: 'approved' | 'denied') => {
    if (!clientRef.current || wsState !== 'connected') return;
    await clientRef.current.rpc('session-runtime.resolveApproval', { approvalId, decision });
    await refreshMetadata(clientRef.current);
  };

  const refreshDiff = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    try {
      const diff = await clientRef.current.rpc<DiffSummary>('workspace-node.getWorktreeDiff', {
        path: activeSession?.workingDir || '.',
      });
      setDiffSummary(diff);
    } catch {
      setDiffSummary(null);
    }
  };

  const handleOpenDiffDrawer = async () => {
    const next = drawerTab === 'diff' ? null : 'diff';
    setDrawerTab(next);
    if (next === 'diff') {
      await refreshDiff();
    }
  };

  const handleSaveProvider = async () => {
    if (!clientRef.current || wsState !== 'connected') return;
    setProviderNotice('');
    try {
      await clientRef.current.rpc('model-gateway.saveProviderConfig', {
        baseUrl: providerBaseUrl,
        apiKey: providerApiKey,
        modelId: providerModelId,
      });
      setProviderApiKey('');
      setProviderNotice('已通过本机 DPAPI / AES-256-GCM 加密保存并生效');
      await refreshMetadata(clientRef.current);
    } catch (err) {
      setProviderNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOpenPty = () => {
    if (!clientRef.current || wsState !== 'connected') return;
    ptyCloseRef.current?.();
    const id = `pty_${Date.now()}`;
    setPtyOutput('');
    setPtyId(id);
    ptyCloseRef.current = clientRef.current.openPty({
      ptyId: id,
      cwd: activeSession?.workingDir || '.',
      onData: (chunk) => {
        setPtyOutput((prev) => {
          const combined = prev + chunk;
          return combined.length > 32_768 ? combined.slice(-32_768) : combined;
        });
      },
      onExit: (code) => {
        setPtyOutput((prev) => `${prev}\n[终端已退出 code=${code}]\n`);
        setPtyId(null);
        ptyCloseRef.current = null;
      },
    });
  };

  const handleSendPtyCommand = () => {
    if (!clientRef.current || !ptyId) return;
    const cmd = ptyInput;
    setPtyInput('');
    clientRef.current.sendPtyData(ptyId, `${cmd}\r\n`);
  };

  const handleClosePty = () => {
    ptyCloseRef.current?.();
    ptyCloseRef.current = null;
    setPtyId(null);
  };

  return (
    <div className="rk-shell">
      {sidebarOpen && (
        <aside className="rk-sidebar">
          <div className="rk-sidebar-header">
            <span>Rakko Workspace</span>
            <button type="button" className="rk-btn-icon" onClick={() => setSidebarOpen(false)}>
              收起
            </button>
          </div>

          <div className="rk-sidebar-actions">
            <button type="button" className="rk-btn-primary" onClick={() => void handleCreateTask()}>
              + 新建任务
            </button>
            <button type="button" className="rk-btn-icon font-mono" title="全局搜索">
              ⌘K
            </button>
          </div>

          <nav className="rk-nav-section" aria-label="业务导航">
            {BUSINESS_NAV.map((item) => (
              <button
                key={item.id}
                type="button"
                className="rk-nav-item"
                data-active={activeNav === item.id}
                onClick={() => setActiveNav(item.id)}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </nav>

          <div className="rk-tasks" aria-label="项目任务列表">
            <div className="rk-section-label">任务会话</div>
            {sessions.length === 0 ? (
              <div className="rk-section-label">尚无历史任务，直接输入目标开始</div>
            ) : (
              sessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="rk-nav-item"
                  data-active={activeSessionId === s.id && activeNav === 'tasks'}
                  onClick={() => handleSelectSession(s.id)}
                >
                  <span className="rk-truncate">{s.title}</span>
                  <span className="font-mono">{s.harness}</span>
                </button>
              ))
            )}
          </div>

          <div className="rk-sidebar-footer">
            <span className="tabular-nums">Solo · SQLite</span>
            <button
              type="button"
              className="rk-btn-icon"
              onClick={() => setDrawerTab(drawerTab === 'gateway' ? null : 'gateway')}
            >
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
            <span>{activeSession ? activeSession.title : 'Rakko 工作台'}</span>
            <span className="rk-status-pill tabular-nums">
              <span className="rk-dot" data-state={wsState} />
              WS: {wsState}
            </span>
          </div>

          <div className="rk-topbar-right">
            <button
              type="button"
              className="rk-btn-icon tabular-nums"
              data-active={drawerTab === 'inbox'}
              onClick={() => setDrawerTab(drawerTab === 'inbox' ? null : 'inbox')}
            >
              待办 ({approvals.length > 0 ? approvals.length : inboxItems.length})
            </button>
            <button
              type="button"
              className="rk-btn-icon tabular-nums"
              data-active={drawerTab === 'gateway'}
              onClick={() => setDrawerTab(drawerTab === 'gateway' ? null : 'gateway')}
            >
              模型与账本 (${microsToUsd(ledger.reduce((s, e) => s + e.costMicros, 0)).toFixed(4)})
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              data-active={drawerTab === 'diff'}
              onClick={() => void handleOpenDiffDrawer()}
            >
              Diff
            </button>
            <button
              type="button"
              className="rk-btn-icon"
              data-active={drawerTab === 'terminal'}
              onClick={() => setDrawerTab(drawerTab === 'terminal' ? null : 'terminal')}
            >
              终端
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
                连接 Daemon
              </button>
            </div>
          </div>
        )}

        <SessionWorkbench
          bridge={bridge}
          connected={wsState === 'connected'}
          activeSession={activeSession}
          availableHarnesses={availableHarnesses}
          modelGroups={routes.map((r) => r.group)}
          events={events}
          streamingText={streamingText}
          streamingThinking={streamingThinking}
          isStreaming={isStreaming}
          pendingApprovals={approvals}
          onSendPrompt={handleSendPrompt}
          onSteerTurn={handleSteerTurn}
          onInterruptTurn={handleInterruptTurn}
          onSwitchHarness={handleSwitchHarness}
          onResolveApproval={handleResolveApproval}
        />
      </main>

      {drawerTab && (
        <aside className="rk-drawer">
          <div className="rk-sidebar-header">
            <span>
              {drawerTab === 'inbox'
                ? 'Attention Inbox'
                : drawerTab === 'gateway'
                  ? '模型配置与微美元账本'
                  : drawerTab === 'diff'
                    ? '工作区 Unified Diff'
                    : '工作区交互终端 (PTY)'}
            </span>
            <button type="button" className="rk-btn-icon" onClick={() => setDrawerTab(null)}>
              关闭
            </button>
          </div>
          <div className="rk-drawer-body rk-drawer-scroll">
            {drawerTab === 'inbox' ? (
              <>
                {approvals.length > 0 &&
                  approvals.map((apr) => (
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
                            onClick={() => void handleResolveApproval(apr.id, 'approved')}
                          >
                            批准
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
                {approvals.length === 0 &&
                  inboxItems.map((item) => (
                    <div key={item.id} className="rk-stream-panel">
                      <div className="rk-stream-header">
                        <span className="tabular-nums">{item.priority}</span>
                        <span>{item.sourceModule}</span>
                      </div>
                      <div className="rk-drawer-body">{item.title}</div>
                    </div>
                  ))}
              </>
            ) : drawerTab === 'gateway' ? (
              <>
                <div className="rk-stream-panel">
                  <div className="rk-stream-header">
                    <strong>上游模型 Provider（DPAPI 加密落盘）</strong>
                    <span className="font-mono">{providerSummary?.hasApiKey ? 'Key 已托管' : '未设 Key'}</span>
                  </div>
                  <div className="rk-drawer-body">
                    <input
                      className="rk-field font-mono"
                      placeholder="OpenAI 兼容 Base URL (如 https://api.openai.com/v1)"
                      value={providerBaseUrl}
                      onChange={(e) => setProviderBaseUrl(e.target.value)}
                      aria-label="Provider Base URL"
                    />
                    <input
                      className="rk-field font-mono"
                      placeholder="Model ID (如 gpt-4o / deepseek-chat)"
                      value={providerModelId}
                      onChange={(e) => setProviderModelId(e.target.value)}
                      aria-label="Provider Model ID"
                    />
                    <input
                      className="rk-field font-mono"
                      type="password"
                      placeholder="API Key（写入即加密，子进程不可见）"
                      value={providerApiKey}
                      onChange={(e) => setProviderApiKey(e.target.value)}
                      aria-label="Provider API Key"
                    />
                    <button
                      type="button"
                      className="rk-send-btn"
                      onClick={() => void handleSaveProvider()}
                    >
                      加密保存并应用
                    </button>
                    {providerNotice && <div className="rk-section-label">{providerNotice}</div>}
                  </div>
                </div>

                <div className="rk-section-label">语义模型组（零 Key 透传）</div>
                {routes.map((r) => (
                  <div key={r.group} className="rk-stream-panel">
                    <div className="rk-stream-header">
                      <strong>{r.group}</strong>
                      <span className="tabular-nums">{r.targets.length} route(s)</span>
                    </div>
                    <div className="rk-drawer-body font-mono">
                      {r.targets.map((t) => `${t.providerId}/${t.modelId} (${t.protocol})`).join(', ')}
                    </div>
                  </div>
                ))}
                <div className="rk-section-label tabular-nums">
                  近期账本记录：{ledger.length} 条 · 累计 $
                  {microsToUsd(ledger.reduce((s, e) => s + e.costMicros, 0)).toFixed(6)}
                </div>
              </>
            ) : drawerTab === 'diff' ? (
              <>
                <div className="rk-capsules">
                  <button type="button" className="rk-capsule" onClick={() => void refreshDiff()}>
                    刷新 Diff
                  </button>
                  <span className="font-mono rk-truncate">{activeSession?.workingDir || '.'}</span>
                </div>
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
                            <span className="tabular-nums">{f.statOnly ? 'stat-only' : `${f.bytes}B`}</span>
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
                  <span>连接 Solo Daemon 后点击「刷新 Diff」读取当前工作区 Git 变更。</span>
                )}
              </>
            ) : (
              <>
                <div className="rk-capsules">
                  {!ptyId ? (
                    <button type="button" className="rk-capsule" data-accent="true" onClick={handleOpenPty}>
                      启动工作区终端
                    </button>
                  ) : (
                    <button type="button" className="rk-capsule rk-capsule-danger" onClick={handleClosePty}>
                      关闭终端
                    </button>
                  )}
                  <button type="button" className="rk-capsule" onClick={() => setPtyOutput('')}>
                    清屏
                  </button>
                </div>
                <pre className="rk-term-out font-mono">{ptyOutput || '点击「启动工作区终端」接入实时 PTY 会话...'}</pre>
                <div className="rk-capsules">
                  <input
                    className="rk-field font-mono"
                    placeholder={ptyId ? '输入命令后回车执行...' : '请先启动终端'}
                    disabled={!ptyId}
                    value={ptyInput}
                    onChange={(e) => setPtyInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleSendPtyCommand();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="rk-send-btn"
                    disabled={!ptyId}
                    onClick={handleSendPtyCommand}
                  >
                    运行
                  </button>
                </div>
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
