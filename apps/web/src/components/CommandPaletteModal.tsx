import type { SessionSearchHit } from '@rakko/contracts';
import type { SessionSummary } from '@rakko/ui-session';
import type { RightPanelTabId } from '../app-types.js';
import type { MainViewKind } from '../nav-state.js';

export interface CommandPaletteModalProps {
  open: boolean;
  query: string;
  searchHits: SessionSearchHit[];
  filteredSessions: SessionSummary[];
  onClose: () => void;
  onQueryChange: (next: string) => void;
  onCreateTask: () => void;
  onNavigateView: (view: MainViewKind) => void;
  onOpenAppsMarket: () => void;
  onOpenOrcaSplit: () => void;
  onOpenRightTab: (tab: Exclude<RightPanelTabId, 'launcher'>) => void;
  onToggleTheme: () => void;
  onSelectSession: (sessionId: string) => void;
}

export function CommandPaletteModal({
  open,
  query,
  searchHits,
  filteredSessions,
  onClose,
  onQueryChange,
  onCreateTask,
  onNavigateView,
  onOpenAppsMarket,
  onOpenOrcaSplit,
  onOpenRightTab,
  onToggleTheme,
  onSelectSession,
}: CommandPaletteModalProps) {
  if (!open) return null;

  return (
    <div className="rk-modal-backdrop" onClick={onClose}>
      <div className="rk-cmd-palette" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          className="rk-cmd-input"
          placeholder="搜索任务会话、托管应用或快捷操作…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <div className="rk-cmd-list">
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onCreateTask();
              onClose();
            }}
          >
            <span>+ 新建任务会话</span>
            <span className="font-mono">Session</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onNavigateView('mates');
              onClose();
            }}
          >
            <span>打开伙伴（AI 伙伴 · 真人成员 · 协作班底）</span>
            <span className="font-mono">Mates</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onNavigateView('flows');
              onClose();
            }}
          >
            <span>打开流程（列表管理 · 画布编排 · 运行记录）</span>
            <span className="font-mono">Flows</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onNavigateView('project_wiki');
              onClose();
            }}
          >
            <span>打开知识库（全局 LLM Wiki · 原典 Ingest · 跨项目检索）</span>
            <span className="font-mono">Wiki</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onNavigateView('schedules');
              onClose();
            }}
          >
            <span>打开定时任务（Cron · 间隔 · Webhook）</span>
            <span className="font-mono">Schedules</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onOpenAppsMarket();
              onClose();
            }}
          >
            <span>打开应用托管与分发市场</span>
            <span className="font-mono">Apps</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onOpenOrcaSplit();
              onClose();
            }}
          >
            <span>打开 Orca 多 Agent 协同分屏</span>
            <span className="font-mono">Orca</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onOpenRightTab('diff');
              onClose();
            }}
          >
            <span>查看代码审查 (Diff)</span>
            <span className="font-mono">Ctrl+D</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onOpenRightTab('terminal');
              onClose();
            }}
          >
            <span>打开交互式终端 (PTY)</span>
            <span className="font-mono">Ctrl+`</span>
          </button>
          <button
            type="button"
            className="rk-cmd-item"
            onClick={() => {
              onToggleTheme();
              onClose();
            }}
          >
            <span>切换 Atom One 浅色 / 深色主题</span>
            <span className="font-mono">Theme</span>
          </button>
          {searchHits.length > 0 && (
            <>
              <div className="rk-pop-group-label" style={{ marginTop: 4 }}>
                对话内容全文检索 (FTS5)
              </div>
              {searchHits.map((hit) => (
                <button
                  key={`${hit.sessionId}-${hit.seq}`}
                  type="button"
                  className="rk-cmd-item rk-cmd-hit"
                  onClick={() => {
                    onSelectSession(hit.sessionId);
                    onClose();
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
          {filteredSessions.length > 0 && (
            <>
              <div className="rk-pop-group-label" style={{ marginTop: 4 }}>
                切换历史会话
              </div>
              {filteredSessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="rk-cmd-item"
                  onClick={() => {
                    onSelectSession(s.id);
                    onClose();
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
  );
}
