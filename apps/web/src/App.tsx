import { useEffect, useRef, useState } from 'react';
import { microsToUsd, type AttentionInboxItem } from '@rakko/contracts';
import type { ThemeMode } from '@rakko/design-system';
import { RakkoWsClient, type StreamEventMessage, type WsConnectionState } from '@rakko/ui-host-sdk';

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

const BUSINESS_NAV = [
  { id: 'teammates', label: '伙伴' },
  { id: 'workflows', label: '编排' },
  { id: 'schedules', label: '定时调度' },
  { id: 'knowledge', label: '技能与知识库' },
  { id: 'apps', label: '应用市场' },
  { id: 'nodes', label: '设备与共享' },
] as const;

const PROJECT_TASKS = [
  { project: 'rakko-mates', id: 'ses_m0_demo', title: 'M0 素颜连线壳与 WS 补发验证' },
];

const INITIAL_INBOX: AttentionInboxItem[] = [
  {
    id: 'inbox_welcome',
    priority: 'P4',
    kind: 'delivery_review',
    title: 'M0 底座就绪：可配置 Solo Daemon Token 连接实时事件流',
    sourceModule: 'solo-daemon',
    targetRoute: '/tasks/ses_m0_demo',
    createdAtMs: Date.now(),
  },
];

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
  const [modelGroup, setModelGroup] = useState<string>('standard');
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [ledger, setLedger] = useState<LedgerSummary[]>([]);
  const [orcaEnabled, setOrcaEnabled] = useState(false);
  const [draft, setDraft] = useState('');

  const [wsUrl, setWsUrl] = useState('ws://127.0.0.1:3741/ws');
  const [wsToken, setWsToken] = useState(INITIAL_URL_TOKEN);
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');
  const [events, setEvents] = useState<StreamEventMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const clientRef = useRef<RakkoWsClient | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const connectWith = (url: string, token: string) => {
    clientRef.current?.close();
    if (!token.trim()) return;
    const client = new RakkoWsClient({
      url,
      token: token.trim(),
      onStateChange: setWsState,
    });
    clientRef.current = client;
    client.subscribeSession('ses_m0_demo', 0, (ev) => {
      if (ev.topic === 'session.delta') {
        const chunk = ev.data as { kind?: string; text?: string };
        if (chunk.kind === 'text_delta' && chunk.text) {
          setStreamingText((prev) => prev + chunk.text);
        }
        return;
      }
      setStreamingText('');
      setEvents((prev) => [...prev, ev]);
    });
    client
      .connect()
      .then(async () => {
        const [r, l] = await Promise.all([
          client.rpc<RouteSummary[]>('model-gateway.listRoutes'),
          client.rpc<LedgerSummary[]>('model-gateway.queryUsageLedger', { limit: 20 }),
        ]);
        setRoutes(r);
        setLedger(l);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (wsToken) {
      connectWith(wsUrl, wsToken);
    }
    return () => {
      clientRef.current?.close();
    };
    // Auto-connect once on initial mount when token was supplied via URL query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnect = () => {
    connectWith(wsUrl, wsToken);
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    if (clientRef.current && wsState === 'connected') {
      await clientRef.current.rpc('session-runtime.appendEvent', {
        sessionId: 'ses_m0_demo',
        topic: 'session.event.appended',
        data: { role: 'user', text, modelGroup, orcaEnabled },
      });
      setIsStreaming(true);
      setStreamingText('');
      try {
        await clientRef.current.rpc('model-gateway.streamToSession', {
          sessionId: 'ses_m0_demo',
          modelGroup,
          messages: [{ role: 'user', content: text }],
        });
        const updatedLedger = await clientRef.current.rpc<LedgerSummary[]>('model-gateway.queryUsageLedger', {
          limit: 20,
        });
        setLedger(updatedLedger);
      } catch (err) {
        await clientRef.current.rpc('session-runtime.appendEvent', {
          sessionId: 'ses_m0_demo',
          topic: 'session.event.appended',
          data: { role: 'system', error: err instanceof Error ? err.message : String(err) },
        });
      } finally {
        setIsStreaming(false);
        setStreamingText('');
      }
    } else {
      setEvents((prev) => [
        ...prev,
        {
          subscriptionId: 'local_preview',
          topic: 'session.event.appended',
          seq: prev.length + 1,
          data: { text, modelGroup, orcaEnabled, localOnly: true },
        },
      ]);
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
            <button type="button" className="rk-btn-primary" onClick={() => setActiveNav('tasks')}>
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
            {PROJECT_TASKS.map((t) => (
              <button
                key={t.id}
                type="button"
                className="rk-nav-item"
                data-active={activeNav === 'tasks'}
                onClick={() => setActiveNav('tasks')}
              >
                <span>{t.title}</span>
              </button>
            ))}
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
            <span>M0 素颜连线壳</span>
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
              待办 ({INITIAL_INBOX.length})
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
              onClick={() => setDrawerTab(drawerTab === 'diff' ? null : 'diff')}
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

        <section className="rk-canvas">
          <div className="rk-canvas-inner">
            <h1 className="rk-title">任务导向工作台（Cindy 风格 Design Token 基线）</h1>
            <p className="rk-desc">
              左侧栏仅承载任务与业务入口；Harness、模型与执行节点收口至下方输入胶囊。
            </p>

            <div className="rk-stream-panel">
              <div className="rk-stream-header">
                <span>WS 事件流（自动维护 afterSeq 增量补发）</span>
                <span className="tabular-nums">事件数：{events.length}</span>
              </div>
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
                  <button type="button" className="rk-capsule" data-accent="true" onClick={handleConnect}>
                    连接 Daemon
                  </button>
                </div>

                {(events.length > 0 || isStreaming) && (
                  <ul className="rk-stream-list">
                    {events.map((ev, idx) => {
                      const d = (ev.data ?? {}) as {
                        role?: string;
                        text?: string;
                        error?: string;
                        costMicros?: number;
                      };
                      return (
                        <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row">
                          <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                          <span className="font-mono">{d.role ?? ev.topic}</span>
                          <span className="rk-stream-body">
                            {d.error ? `错误：${d.error}` : (d.text ?? JSON.stringify(ev.data))}
                            {d.costMicros !== undefined
                              ? `  ($${microsToUsd(d.costMicros).toFixed(6)})`
                              : ''}
                          </span>
                        </li>
                      );
                    })}
                    {isStreaming && (
                      <li className="rk-stream-row">
                        <span className="tabular-nums font-mono">···</span>
                        <span className="font-mono">assistant</span>
                        <span className="rk-stream-body">{streamingText || '正在思考...'}</span>
                      </li>
                    )}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </section>

        <div className="rk-composer-wrap">
          <div className="rk-composer">
            <textarea
              className="rk-composer-input"
              rows={2}
              placeholder="输入任务目标（回车发送，已接入 WS RPC 通道）..."
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="rk-composer-bar">
              <div className="rk-capsules">
                <select
                  className="rk-capsule"
                  aria-label="模型组选择"
                  value={modelGroup}
                  onChange={(e) => setModelGroup(e.target.value)}
                >
                  {(routes.length > 0 ? routes.map((r) => r.group) : ['fast', 'standard', 'expert', 'vision-cua']).map(
                    (g) => (
                      <option key={g} value={g}>
                        Pi · {g}
                      </option>
                    ),
                  )}
                </select>
                <button type="button" className="rk-capsule">
                  本机节点 ▾
                </button>
                <button type="button" className="rk-capsule font-mono">
                  rakko-mates
                </button>
                <button
                  type="button"
                  className="rk-capsule"
                  data-accent={orcaEnabled}
                  onClick={() => setOrcaEnabled(!orcaEnabled)}
                >
                  ⚡ Orca 协同
                </button>
              </div>
              <button type="button" className="rk-send-btn" onClick={() => void handleSend()}>
                发送
              </button>
            </div>
          </div>
        </div>
      </main>

      {drawerTab && (
        <aside className="rk-drawer">
          <div className="rk-sidebar-header">
            <span>
              {drawerTab === 'inbox'
                ? 'Attention Inbox'
                : drawerTab === 'gateway'
                  ? '模型路由与微美元账本'
                  : 'Diff / 终端抽屉'}
            </span>
            <button type="button" className="rk-btn-icon" onClick={() => setDrawerTab(null)}>
              关闭
            </button>
          </div>
          <div className="rk-drawer-body">
            {drawerTab === 'inbox' ? (
              INITIAL_INBOX.map((item) => (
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
                {routes.length === 0 ? (
                  <span>连接 Solo Daemon 后自动加载实时路由与用量账本。</span>
                ) : (
                  routes.map((r) => (
                    <div key={r.group} className="rk-stream-panel">
                      <div className="rk-stream-header">
                        <strong>{r.group}</strong>
                        <span className="tabular-nums">{r.targets.length} route(s)</span>
                      </div>
                      <div className="rk-drawer-body font-mono">
                        {r.targets.map((t) => `${t.providerId}/${t.modelId} (${t.protocol})`).join(', ')}
                      </div>
                    </div>
                  ))
                )}
                <div className="rk-section-label tabular-nums">
                  近期账本记录：{ledger.length} 条 · 累计 $
                  {microsToUsd(ledger.reduce((s, e) => s + e.costMicros, 0)).toFixed(6)}
                </div>
              </>
            ) : (
              <span>按需滑出右侧抽屉（M1-04 接入 Worktree Diff 与 xterm.js 终端）。</span>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
