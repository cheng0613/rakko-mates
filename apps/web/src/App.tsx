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
  type PendingApprovalItem,
  type SessionSummary,
} from '@rakko/ui-session';

interface RouteSummary {
  group: string;
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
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
  files: Array<{ path: string; status: string; bytes: number; statOnly: boolean }>;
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
  const [drawerTab, setDrawerTab] = useState<'inbox' | 'gateway' | 'diff' | null>(null);
  const [activeNav, setActiveNav] = useState<string>('tasks');

  const [wsUrl, setWsUrl] = useState('ws://127.0.0.1:3741/ws');
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('ses_m0_demo');
  const [availableHarnesses, setAvailableHarnesses] = useState<RuntimeKind[]>(['pi', 'claude-code', 'codex', 'acp']);
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [ledger, setLedger] = useState<LedgerSummary[]>([]);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [diffSummary, setDiffSummary] = useState<DiffSummary | null>(null);
  const [events, setEvents] = useState<StreamEventMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);

  const clientRef = useRef<RakkoWsClient | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const subscribeToSession = (client: RakkoWsClient, sessionId: string) => {
    unsubRef.current?.();
    setEvents([]);
    setStreamingText('');
    unsubRef.current = client.subscribeSession(sessionId, 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as { kind?: string; type?: string; text?: string };
        if ((chunk.kind === 'text_delta' || chunk.type === 'assistant.text.delta') && chunk.text) {
          setStreamingText((prev) => prev + chunk.text);
        }
        return;
      }
      setStreamingText('');
      setEvents((prev) => [...prev, ev]);
    });
  };

  const refreshMetadata = async (client: RakkoWsClient) => {
    const [r, l, h, s, aprs] = await Promise.all([
      client.rpc<RouteSummary[]>('model-gateway.listRoutes'),
      client.rpc<LedgerSummary[]>('model-gateway.queryUsageLedger', { limit: 20 }),
      client.rpc<Array<{ kind: RuntimeKind }>>('session-runtime.listAvailableHarnesses'),
      client.rpc<SessionSummary[]>('session-runtime.listSessions', { limit: 20 }),
      client.rpc<PendingApprovalItem[]>('session-runtime.listPendingApprovals'),
    ]);
    setRoutes(r);
    setLedger(l);
    setAvailableHarnesses(h.map((x) => x.kind));
    setSessions(s);
    setApprovals(aprs);
  };

  const connectWith = (url: string, token: string) => {
    unsubRef.current?.();
    clientRef.current?.close();
    if (!token.trim()) return;
    const client = new RakkoWsClient({
      url,
      token: token.trim(),
      onStateChange: setWsState,
    });
    clientRef.current = client;
    subscribeToSession(client, activeSessionId);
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
        title: '执行基座已就绪：支持 Pi / Claude Code / Codex / ACP 切换与实时 SSE 对话',
        sourceModule: 'session-runtime',
        targetRoute: `/tasks/${activeSessionId}`,
        createdAtMs: Date.now(),
      },
    ];
  }, [approvals, activeSessionId]);

  const bridge: HostShellBridge = useMemo(
    () => ({
      navigate: (p) => setActiveNav(p),
      getTheme: () => theme,
      setTheme: (next) => setTheme(next),
      openRightSidebar: (tabId) => setDrawerTab(tabId === 'inbox' || tabId === 'gateway' ? tabId : 'diff'),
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
    if (!clientRef.current || wsState !== 'connected') return;
    const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
      title: `任务 #${sessions.length + 1}`,
      harness: 'pi',
      modelGroup: 'standard',
      workingDir: '.',
      permissionMode: 'workspace-write',
    });
    setSessions((prev) => [created, ...prev]);
    setActiveSessionId(created.id);
    subscribeToSession(clientRef.current, created.id);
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

    let targetSessionId = activeSessionId;
    if (!activeSession) {
      const created = await clientRef.current.rpc<SessionSummary>('session-runtime.createSession', {
        title: opts.prompt.slice(0, 32),
        harness: opts.harness,
        modelGroup: opts.modelGroup,
        workingDir: '.',
        permissionMode: opts.permissionMode,
      });
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      targetSessionId = created.id;
      subscribeToSession(clientRef.current, created.id);
    }

    await clientRef.current.rpc('session-runtime.appendEvent', {
      sessionId: targetSessionId,
      topic: 'session.event.appended',
      data: { role: 'user', text: opts.prompt, harness: opts.harness, modelGroup: opts.modelGroup },
    });

    setIsStreaming(true);
    setStreamingText('');
    try {
      await clientRef.current.rpc('model-gateway.streamToSession', {
        sessionId: targetSessionId,
        modelGroup: opts.modelGroup,
        messages: [{ role: 'user', content: opts.prompt }],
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
    }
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

  const handleOpenDiffDrawer = async () => {
    const next = drawerTab === 'diff' ? null : 'diff';
    setDrawerTab(next);
    if (next === 'diff' && clientRef.current && wsState === 'connected') {
      try {
        const diff = await clientRef.current.rpc<DiffSummary>('workspace-node.getWorktreeDiff', { path: '.' });
        setDiffSummary(diff);
      } catch {
        setDiffSummary(null);
      }
    }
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
            <div className="rk-section-label">rakko-mates</div>
            {sessions.length === 0 ? (
              <button
                type="button"
                className="rk-nav-item"
                data-active={activeSessionId === 'ses_m0_demo'}
                onClick={() => handleSelectSession('ses_m0_demo')}
              >
                <span>默认演示会话</span>
              </button>
            ) : (
              sessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="rk-nav-item"
                  data-active={activeSessionId === s.id && activeNav === 'tasks'}
                  onClick={() => handleSelectSession(s.id)}
                >
                  <span>{s.title}</span>
                  <span className="font-mono">{s.harness}</span>
                </button>
              ))
            )}
          </div>

          <div className="rk-sidebar-footer">
            <span className="tabular-nums">Solo · SQLite</span>
            <button type="button" className="rk-btn-icon" onClick={() => setActiveNav('settings')}>
              设置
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
              待办 ({inboxItems.length})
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
              Diff / 终端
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
          isStreaming={isStreaming}
          pendingApprovals={approvals}
          onSendPrompt={handleSendPrompt}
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
                  ? '模型路由与微美元账本'
                  : '工作区 Diff / 终端'}
            </span>
            <button type="button" className="rk-btn-icon" onClick={() => setDrawerTab(null)}>
              关闭
            </button>
          </div>
          <div className="rk-drawer-body">
            {drawerTab === 'inbox' ? (
              inboxItems.map((item) => (
                <div key={item.id} className="rk-stream-panel">
                  <div className="rk-stream-header">
                    <span className="tabular-nums">{item.priority}</span>
                    <span>{item.sourceModule}</span>
                  </div>
                  <div className="rk-drawer-body">{item.title}</div>
                </div>
              ))
            ) : drawerTab === 'gateway' ? (
              <>
                <div className="rk-section-label">语义模型组（密钥隔离，零 Key 透传）</div>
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
            ) : diffSummary ? (
              <>
                <div className="rk-section-label tabular-nums">
                  变更文件：{diffSummary.totalFiles}（大文件/二进制略过：{diffSummary.truncatedFiles}）
                </div>
                {diffSummary.files.length === 0 ? (
                  <span>当前工作区干净，无未提交变更。</span>
                ) : (
                  diffSummary.files.map((f) => (
                    <div key={f.path} className="rk-stream-row">
                      <span className="font-mono">{f.status}</span>
                      <span className="rk-stream-body font-mono">{f.path}</span>
                      <span className="tabular-nums">{f.bytes}B</span>
                    </div>
                  ))
                )}
              </>
            ) : (
              <span>连接 Solo Daemon 后自动读取当前工作区 Git Diff。</span>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
