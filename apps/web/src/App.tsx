import { useEffect, useRef, useState } from 'react';
import type { AttentionInboxItem } from '@rakko/contracts';
import type { ThemeMode } from '@rakko/design-system';
import { RakkoWsClient, type StreamEventMessage, type WsConnectionState } from '@rakko/ui-host-sdk';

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

export function App() {
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<'inbox' | 'diff' | 'terminal' | null>(null);
  const [activeNav, setActiveNav] = useState<string>('tasks');
  const [orcaEnabled, setOrcaEnabled] = useState(false);
  const [draft, setDraft] = useState('');

  const [wsUrl, setWsUrl] = useState('ws://127.0.0.1:3741/ws');
  const [wsToken, setWsToken] = useState('');
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');
  const [events, setEvents] = useState<StreamEventMessage[]>([]);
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
      setEvents((prev) => [...prev, ev]);
    });
    client.connect().catch(() => {});
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get('token');
    if (urlToken) {
      setWsToken(urlToken);
      connectWith('ws://127.0.0.1:3741/ws', urlToken);
      params.delete('token');
      const nextSearch = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
    }
    return () => {
      clientRef.current?.close();
    };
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
        data: { text, orcaEnabled },
      });
    } else {
      setEvents((prev) => [
        ...prev,
        {
          subscriptionId: 'local_preview',
          topic: 'session.event.appended',
          seq: prev.length + 1,
          data: { text, orcaEnabled, localOnly: true },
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

                {events.length > 0 && (
                  <ul className="rk-stream-list">
                    {events.map((ev, idx) => (
                      <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row">
                        <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                        <span className="font-mono">{ev.topic}</span>
                        <span>{JSON.stringify(ev.data)}</span>
                      </li>
                    ))}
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
                <button type="button" className="rk-capsule">
                  Pi · standard ▾
                </button>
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
            <span>{drawerTab === 'inbox' ? 'Attention Inbox' : 'Diff / 终端抽屉'}</span>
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
            ) : (
              <span>按需滑出右侧抽屉（M1 接入 Worktree Diff 与 xterm.js 终端）。</span>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
