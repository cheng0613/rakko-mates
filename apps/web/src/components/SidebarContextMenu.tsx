import type { RefObject } from 'react';
import { ChevronRight, ICON_STROKE } from '@rakko/design-system/icons';
import type { SidebarTagColor, WorkspaceDriverKind } from '@rakko/contracts';
import type { SessionSummary } from '@rakko/ui-session';
import {
  SIDEBAR_TAG_SWATCHES,
  type ProjectSummary,
  type RenameModalState,
  type RightPanelTabId,
  type SidebarCtxMenuState,
} from '../app-types.js';
import { normalizePathKey } from '../sidebar-grouping.js';
import { downloadTextFile } from '../utils/export-helpers.js';

export interface SidebarContextMenuProps {
  ctxMenu: SidebarCtxMenuState | null;
  ctxMenuRef: RefObject<HTMLDivElement | null>;
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  activeProjects: ProjectSummary[];
  activeProject?: ProjectSummary;
  wsToken: string;
  sessionsForProject: (proj: ProjectSummary) => SessionSummary[];
  onClose: () => void;
  onToggleMoveOpen: () => void;
  onPatchSessionOrg: (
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
    toastText?: string,
  ) => Promise<void>;
  onPatchProjectOrg: (
    projectId: string,
    patch: {
      name?: string;
      isPinned?: boolean;
      archivedAtMs?: number | null;
      isUnread?: boolean;
      isMuted?: boolean;
      tagColor?: SidebarTagColor | null;
      defaultDriver?: WorkspaceDriverKind;
      defaultBranch?: string;
    },
    toastText?: string,
  ) => Promise<void>;
  onOpenRenameModal: (modal: RenameModalState) => void;
  onExpandProject: (projectId: string) => void;
  onSelectProject: (projectId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenRightTab: (tab: Exclude<RightPanelTabId, 'launcher'>) => void;
  onLoadDirectory: (rootPath: string, relDir: string) => Promise<void>;
  onExportSessionMarkdown: (session: SessionSummary) => Promise<void>;
  onOpenSessionInNewWindow: (sessionId: string) => void;
  onOpenProjectSettings: (project: ProjectSummary) => void;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteSession: (session: SessionSummary) => Promise<void>;
  showToast: (msg: string) => void;
}

export function SidebarContextMenu({
  ctxMenu,
  ctxMenuRef,
  sessions,
  projects,
  activeProjects,
  activeProject,
  wsToken,
  sessionsForProject,
  onClose,
  onToggleMoveOpen,
  onPatchSessionOrg,
  onPatchProjectOrg,
  onOpenRenameModal,
  onExpandProject,
  onSelectProject,
  onSelectSession,
  onOpenRightTab,
  onLoadDirectory,
  onExportSessionMarkdown,
  onOpenSessionInNewWindow,
  onOpenProjectSettings,
  onRemoveProject,
  onDeleteSession,
  showToast,
}: SidebarContextMenuProps) {
  if (!ctxMenu) return null;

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
            onClose();
            if (isProj) {
              void onPatchProjectOrg(item.id, { isPinned: nextPinned }, nextPinned ? '已置顶项目' : '已取消置顶');
            } else {
              void onPatchSessionOrg(item.id, { isPinned: nextPinned }, nextPinned ? '已置顶会话' : '已取消置顶');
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
            onClose();
            if (isProj) {
              void onPatchProjectOrg(item.id, { isUnread: nextUnread }, nextUnread ? '已标记为未读' : '已标记为已读');
            } else {
              void onPatchSessionOrg(item.id, { isUnread: nextUnread }, nextUnread ? '已标记为未读' : '已标记为已读');
            }
          }}
        >
          <span>{item.isUnread ? '标记为已读' : '标记为未读'}</span>
        </button>
        <button
          type="button"
          className="rk-ctx-item"
          onClick={() => {
            onClose();
            onOpenRenameModal({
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
            onClose();
            if (isProj) {
              void onPatchProjectOrg(item.id, { isMuted: nextMuted }, nextMuted ? '已开启免打扰' : '已恢复提醒');
            } else {
              void onPatchSessionOrg(item.id, { isMuted: nextMuted }, nextMuted ? '已开启消息免打扰' : '已恢复消息提醒');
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
                onClose();
                if (isProj) {
                  void onPatchProjectOrg(item.id, { tagColor: nextColor }, nextColor ? '已更新颜色标签' : '已清除颜色标签');
                } else {
                  void onPatchSessionOrg(item.id, { tagColor: nextColor }, nextColor ? '已更新颜色标签' : '已清除颜色标签');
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
              onClose();
              if (isProj) {
                void onPatchProjectOrg(item.id, { tagColor: null }, '已清除颜色标签');
              } else {
                void onPatchSessionOrg(item.id, { tagColor: null }, '已清除颜色标签');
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
            onClose();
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
            onClose();
            void navigator.clipboard?.writeText(shareUrl).catch(() => {});
            showToast('已复制本机链接（Stage D 云端团队版支持成员直连共享）');
          }}
        >
          <span>{isProj ? '共享项目' : '共享任务'}</span>
        </button>

        {!isProj ? (
          <div className={`rk-ctx-subwrap${ctxMenu.moveOpen ? ' open' : ''}`}>
            <button type="button" className="rk-ctx-item" onClick={onToggleMoveOpen}>
              <span>移动任务</span>
              <span className="rk-ctx-hint" style={{ display: 'inline-flex', alignItems: 'center' }}>
                <ChevronRight size={12} strokeWidth={ICON_STROKE} />
              </span>
            </button>
            <div className="rk-ctx-submenu">
              {activeProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`rk-ctx-item${sessionItem?.projectId === p.id ? ' active' : ''}`}
                  onClick={() => {
                    onClose();
                    onExpandProject(p.id);
                    void onPatchSessionOrg(item.id, { projectId: p.id }, `已移动至项目「${p.name}」`);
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
                    onClose();
                    void onPatchSessionOrg(item.id, { projectId: null }, '已移出项目归属');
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
              onClose();
              onSelectProject(projectItem!.id);
              onOpenRightTab('files');
              void onLoadDirectory(projectItem!.rootPath, '');
            }}
          >
            <span>浏览项目文件</span>
            <span className="rk-ctx-hint" style={{ display: 'inline-flex', alignItems: 'center' }}>
              <ChevronRight size={12} strokeWidth={ICON_STROKE} />
            </span>
          </button>
        )}

        <button
          type="button"
          className="rk-ctx-item"
          onClick={() => {
            onClose();
            if (!isProj && sessionItem) {
              void onExportSessionMarkdown(sessionItem);
            } else if (projectItem) {
              const summary = JSON.stringify(
                {
                  project: projectItem,
                  sessions: sessionsForProject(projectItem).map((s) => ({
                    id: s.id,
                    title: s.title,
                    status: s.status,
                  })),
                },
                null,
                2,
              );
              downloadTextFile(
                `${projectItem.name.replace(/[\\/:*?"<>|]+/g, '-')}.project.json`,
                summary,
                'application/json;charset=utf-8',
              );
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
            onClose();
            if (!isProj && sessionItem) onSelectSession(sessionItem.id);
            else if (projectItem) onSelectProject(projectItem.id);
            onOpenRightTab('files');
          }}
        >
          <span>侧边追问</span>
        </button>
        <button
          type="button"
          className="rk-ctx-item"
          onClick={() => {
            onClose();
            if (!isProj) {
              onOpenSessionInNewWindow(item.id);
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
            onClose();
            if (boundProj) {
              onOpenProjectSettings(boundProj);
            } else {
              onOpenRightTab('gateway');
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
            onClose();
            if (isProj) {
              void onPatchProjectOrg(item.id, { archivedAtMs: Date.now() }, `已归档项目「${projectItem!.name}」`);
            } else {
              void onPatchSessionOrg(item.id, { archivedAtMs: Date.now() }, `已归档「${sessionItem!.title}」`);
            }
          }}
        >
          <span>归档</span>
        </button>
        <button
          type="button"
          className="rk-ctx-item danger"
          onClick={() => {
            onClose();
            if (isProj) {
              void onRemoveProject(item.id);
              showToast(`已移除项目「${projectItem!.name}」`);
            } else if (sessionItem) {
              void onDeleteSession(sessionItem);
            }
          }}
        >
          <span>删除</span>
        </button>
      </div>
    </div>
  );
}
