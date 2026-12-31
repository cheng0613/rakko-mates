import { useCallback, useEffect, useState } from 'react';
import type {
  ClearStorageCacheResult,
  DesktopBootstrap,
  StorageCacheTarget,
  UpdateWorkspaceStorageSettingsInput,
  WorkspaceStorageOverview,
  WorktreeLocationMode,
} from '@rakko/contracts';
import { getDesktopBridge } from '@rakko/ui-host-sdk';

export interface StorageSettingsPanelProps {
  connected: boolean;
  storageOverview: WorkspaceStorageOverview | null;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onStorageOverviewChange: (next: WorkspaceStorageOverview) => void;
  onDesktopBootChange?: (next: DesktopBootstrap) => void;
  onSessionsArchived?: () => Promise<void> | void;
  showToast: (text: string) => void;
}

type EditableLocationKey = 'tasksScratchDir' | 'teammatesWorkspaceDir' | 'defaultProjectsDir' | 'taskExportDir';

const AUTO_ARCHIVE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '关闭' },
  { value: 7, label: '7 天' },
  { value: 14, label: '14 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatCompactBreadcrumb(fullPath: string): string {
  const parts = fullPath.replaceAll('\\', '/').split('/').filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `${parts[parts.length - 2]} › ${parts[parts.length - 1]}`;
}

export function computeDbThresholdDisplay(
  dbBytes: number,
  thresholdBytes: number,
): { pctLabel: string; thresholdGb: number; alertLevel: 'normal' | 'warning' | 'danger' } {
  const safeThreshold = thresholdBytes > 0 ? thresholdBytes : 10 * 1024 * 1024 * 1024;
  const thresholdGb = Math.max(1, Math.round(safeThreshold / (1024 * 1024 * 1024)));
  const rawPct = dbBytes > 0 ? (dbBytes / safeThreshold) * 100 : 0;
  const pctLabel = rawPct > 0 && rawPct < 1 ? '<1%' : `${Math.min(100, Math.round(rawPct))}%`;
  const alertLevel = rawPct >= 100 ? 'danger' : rawPct >= 80 ? 'warning' : 'normal';
  return { pctLabel, thresholdGb, alertLevel };
}

function FolderIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </svg>
  );
}

function InfoIcon({ title }: { title: string }) {
  return (
    <span className="rk-stg-info-icon" title={title} aria-label={title}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="9.5" />
        <line x1="12" y1="16" x2="12" y2="11.5" />
        <circle cx="12" cy="8.2" r="0.6" fill="currentColor" />
      </svg>
    </span>
  );
}

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? 'rk-spin' : undefined}
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

/**
 * Settings -> 存储空间 (Stage C2.1 · Cindy 1:1 Parity + Rakko Engineering Storage).
 * Blocks:
 * 1. 本地存储空间 (segmented usage bar + 10G alert threshold + 4-category breakdown)
 * 2. 媒体文件 (independent image / attachment / remote-image cache open + clear)
 * 3. 存储位置 (对话工作区 / 伙伴工作区 / 新项目存放位置 / 任务导出位置)
 * 4. 自动归档 (auto-archive inactive sessions + manual sweep)
 * 5. 研发工作树与数据安全 (Git Worktree mode, auto git init, appDataDir relocate & VACUUM backup)
 */
export function StorageSettingsPanel({
  connected,
  storageOverview,
  invokeRpc,
  onStorageOverviewChange,
  onDesktopBootChange,
  onSessionsArchived,
  showToast,
}: StorageSettingsPanelProps) {
  const bridge = getDesktopBridge();
  const [overview, setOverview] = useState<WorkspaceStorageOverview | null>(storageOverview);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Web/manual inline editor for storage locations when OS picker isn't present
  const [editingLoc, setEditingLoc] = useState<EditableLocationKey | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  // Desktop App Data Dir relocation drawer
  const [relocateOpen, setRelocateOpen] = useState(false);
  const [relocateDir, setRelocateDir] = useState('');
  const [relocateMode, setRelocateMode] = useState<'migrate' | 'switch'>('migrate');
  const [lastBackupPath, setLastBackupPath] = useState('');

  const refreshOverview = useCallback(async () => {
    if (!connected) return;
    setRefreshing(true);
    try {
      const next = await invokeRpc<WorkspaceStorageOverview>('workspace-node.getStorageOverview');
      setOverview(next);
      onStorageOverviewChange(next);
    } finally {
      setRefreshing(false);
    }
  }, [connected, invokeRpc, onStorageOverviewChange]);

  useEffect(() => {
    if (storageOverview) {
      setOverview(storageOverview);
    } else if (connected) {
      void refreshOverview();
    }
  }, [storageOverview, connected, refreshOverview]);

  const saveStoragePatch = async (patch: UpdateWorkspaceStorageSettingsInput, successMsg: string) => {
    if (!connected) return;
    setBusy(true);
    try {
      const next = await invokeRpc<WorkspaceStorageOverview>('workspace-node.updateStorageSettings', patch);
      setOverview(next);
      onStorageOverviewChange(next);
      setEditingLoc(null);
      showToast(successMsg);
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenFolder = async (dir: string) => {
    if (bridge) {
      const ok = await bridge.openPathInExplorer(dir);
      if (!ok) showToast(`目录尚未创建或无法打开：${dir}`);
      return;
    }
    try {
      await navigator.clipboard.writeText(dir);
      showToast(`已复制目录路径：${dir}`);
    } catch {
      showToast(dir);
    }
  };

  const handlePickOrEditLocation = async (
    key: EditableLocationKey,
    dialogTitle: string,
    currentVal: string | null,
    successMsg: string,
  ) => {
    if (!connected || busy) return;
    if (bridge) {
      const picked = await bridge.pickDirectory({
        title: dialogTitle,
        ...(currentVal ? { defaultPath: currentVal } : {}),
      });
      if (picked) {
        await saveStoragePatch({ [key]: picked }, successMsg);
      }
      return;
    }
    setEditingLoc(key);
    setEditingDraft(currentVal ?? '');
  };

  const handleClearCache = async (target: StorageCacheTarget, label: string, confirmMsg: string) => {
    if (!connected || busy) return;
    if (!window.confirm(confirmMsg)) return;
    setBusy(true);
    try {
      const res = await invokeRpc<ClearStorageCacheResult>('workspace-node.clearStorageCache', { target });
      setOverview(res.overview);
      onStorageOverviewChange(res.overview);
      showToast(
        res.removedEntries > 0
          ? `已清理${label}（移除 ${res.removedEntries} 项，释放 ${formatBytes(res.freedBytes)}）`
          : `${label}当前为空，无需清理`,
      );
    } catch (err) {
      showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunAutoArchiveNow = async () => {
    if (!connected || busy || !overview || overview.autoArchiveAfterDays <= 0) return;
    setBusy(true);
    try {
      const res = await invokeRpc<{ archivedCount: number }>('session-runtime.archiveInactiveSessions', {
        olderThanDays: overview.autoArchiveAfterDays,
      });
      await onSessionsArchived?.();
      showToast(
        res.archivedCount > 0
          ? `已自动归档 ${res.archivedCount} 个超过 ${overview.autoArchiveAfterDays} 天未活跃的会话`
          : `暂无超过 ${overview.autoArchiveAfterDays} 天未活跃的普通会话`,
      );
    } catch (err) {
      showToast(`执行归档失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRunBackup = async () => {
    if (!connected || busy) return;
    setBusy(true);
    try {
      const res = await invokeRpc<{ backupPath: string; sizeBytes: number }>('workspace-node.runBackup');
      setLastBackupPath(res.backupPath);
      showToast(`数据库备份完成 (${formatBytes(res.sizeBytes)})`);
    } catch (err) {
      showToast(`备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRelocate = async () => {
    if (!bridge || !relocateDir.trim()) return;
    setBusy(true);
    try {
      const res = await bridge.relocateDataDir({ targetDir: relocateDir.trim(), mode: relocateMode });
      if (!res.ok) {
        showToast(`更改数据目录失败：${res.error ?? '未知错误'}`);
        return;
      }
      if (res.bootstrap) {
        onDesktopBootChange?.(res.bootstrap);
      }
      setRelocateOpen(false);
      setRelocateDir('');
      showToast(
        relocateMode === 'migrate'
          ? `已迁移数据至 ${res.newDataDir} 并重启本机引擎（原目录已保留防丢失）`
          : `已切换数据目录至 ${res.newDataDir} 并重启本机引擎`,
      );
      setTimeout(() => void refreshOverview(), 800);
    } finally {
      setBusy(false);
    }
  };

  const usage = overview?.usage;
  const thresholdBytes = overview?.dbAlertThresholdBytes ?? 10 * 1024 * 1024 * 1024;
  const { pctLabel: dbPctLabel, thresholdGb, alertLevel: dbAlertLevel } = computeDbThresholdDisplay(
    usage?.dbBytes ?? 0,
    thresholdBytes,
  );

  const barTotal = usage
    ? Math.max(1, usage.dbBytes + usage.assetsBytes + usage.imageCacheBytes + usage.attachmentCacheBytes)
    : 1;
  const pctFor = (v: number) => (v <= 0 ? 0 : Math.max(2, (v / barTotal) * 100));

  const renderInlineLocationEditor = (key: EditableLocationKey, successMsg: string, placeholder: string) => {
    if (editingLoc !== key) return null;
    return (
      <div className="rk-stg-inline-edit">
        <input
          className="rk-mp-modal-input inner font-mono"
          style={{ flex: 1, height: 34, fontSize: 12.5 }}
          placeholder={placeholder}
          value={editingDraft}
          onChange={(e) => setEditingDraft(e.target.value)}
        />
        <button
          type="button"
          className="rk-stg-pill-btn solid"
          disabled={!connected || busy || !editingDraft.trim()}
          onClick={() => void saveStoragePatch({ [key]: editingDraft.trim() }, successMsg)}
        >
          保存
        </button>
        <button type="button" className="rk-stg-pill-btn" onClick={() => setEditingLoc(null)}>
          取消
        </button>
      </div>
    );
  };

  return (
    <div className="rk-st-gen-wrap">
      {/* Page Title */}
      <div className="rk-stg-page-head">
        <h1 className="rk-settings-page-title">存储空间</h1>
        <p className="rk-settings-page-sub">
          数据库和媒体缓存保存在这台电脑上，Rakko Mates 不会自动删除历史记录。
        </p>
      </div>

      {/* Block 1: 本地存储空间总览卡片 (1:1 Cindy Segmented Bar + 10G Threshold) */}
      <div className="rk-st-card rk-stg-hero-card">
        <div className="rk-stg-hero-top">
          <div>
            <div className="rk-stg-hero-title">本地存储空间</div>
            <div className={`rk-stg-threshold-hint ${dbAlertLevel}`}>
              <span className="rk-stg-dot db" />
              <span className="tabular-nums">
                数据库已达提醒阈值的 {dbPctLabel}（阈值 {thresholdGb} G）
              </span>
            </div>
          </div>
          <div className="rk-stg-hero-right">
            <span className="rk-stg-hero-total tabular-nums">{formatBytes(usage?.totalBytes ?? 0)}</span>
            <button
              type="button"
              className="rk-st-ghost-icon"
              title="重新统计本地存储占用"
              aria-label="刷新本地存储统计"
              disabled={!connected || refreshing}
              onClick={() => void refreshOverview()}
            >
              <RefreshIcon spinning={refreshing} />
            </button>
          </div>
        </div>

        <div className="rk-stg-bar" role="img" aria-label="本地存储空间分类占比">
          {usage && usage.dbBytes > 0 && (
            <div className="rk-stg-bar-seg db" style={{ width: `${pctFor(usage.dbBytes)}%` }} title={`数据库：${formatBytes(usage.dbBytes)}`} />
          )}
          {usage && usage.assetsBytes > 0 && (
            <div className="rk-stg-bar-seg media" style={{ width: `${pctFor(usage.assetsBytes)}%` }} title={`媒体文件：${formatBytes(usage.assetsBytes)}`} />
          )}
          {usage && usage.imageCacheBytes > 0 && (
            <div className="rk-stg-bar-seg img" style={{ width: `${pctFor(usage.imageCacheBytes)}%` }} title={`图片缓存目录：${formatBytes(usage.imageCacheBytes)}`} />
          )}
          {usage && usage.attachmentCacheBytes > 0 && (
            <div className="rk-stg-bar-seg att" style={{ width: `${pctFor(usage.attachmentCacheBytes)}%` }} title={`消息附件缓存目录：${formatBytes(usage.attachmentCacheBytes)}`} />
          )}
        </div>

        <div className="rk-stg-legend">
          <div className="rk-stg-legend-item">
            <span className="rk-stg-dot db" />
            <div>
              <div className="rk-stg-legend-label">数据库</div>
              <div className="rk-stg-legend-val tabular-nums">{formatBytes(usage?.dbBytes ?? 0)}</div>
            </div>
          </div>
          <div className="rk-stg-legend-item">
            <span className="rk-stg-dot media" />
            <div>
              <div className="rk-stg-legend-label">媒体文件</div>
              <div className="rk-stg-legend-val tabular-nums">{formatBytes(usage?.assetsBytes ?? 0)}</div>
            </div>
          </div>
          <div className="rk-stg-legend-item">
            <span className="rk-stg-dot img" />
            <div>
              <div className="rk-stg-legend-label">图片缓存目录</div>
              <div className="rk-stg-legend-val tabular-nums">{formatBytes(usage?.imageCacheBytes ?? 0)}</div>
            </div>
          </div>
          <div className="rk-stg-legend-item">
            <span className="rk-stg-dot att" />
            <div>
              <div className="rk-stg-legend-label">消息附件缓存目录</div>
              <div className="rk-stg-legend-val tabular-nums">{formatBytes(usage?.attachmentCacheBytes ?? 0)}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Block 2: 媒体文件 (Independent Cache Directory Management) */}
      <div className="rk-st-sec-group">
        <div className="rk-stg-sec-head">
          <div className="rk-st-sec-label">媒体文件</div>
          <span className="rk-stg-sec-meta">单独管理；清理前请先确认内容</span>
        </div>

        <div className="rk-st-card rk-st-row-card">
          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">图片缓存目录</div>
              <div className="rk-st-row-desc">
                只有点击清理并确认后，才会清空整个目录。删除任务或移除附件时，仍可能删除个别附件。清空会影响此电脑上共用同一数据目录的所有账号。目录中可能包含图片、文件和文件夹附件。清空不可撤销，相关内容可能无法再打开，请先备份需要的文件。
              </div>
            </div>
            <div className="rk-stg-row-actions">
              <span className="rk-stg-row-size tabular-nums">{formatBytes(usage?.imageCacheBytes ?? 0)}</span>
              {overview && (
                <button
                  type="button"
                  className="rk-st-ghost-icon"
                  title={`打开目录：${overview.cacheDirs.imageCacheDir}`}
                  aria-label="打开图片缓存目录"
                  onClick={() => void handleOpenFolder(overview.cacheDirs.imageCacheDir)}
                >
                  <FolderIcon />
                </button>
              )}
              <button
                type="button"
                className="rk-stg-pill-btn"
                disabled={!connected || busy}
                onClick={() =>
                  void handleClearCache(
                    'image_cache',
                    '图片缓存目录',
                    '确认清空图片缓存目录？此操作不可撤销，不会影响项目 raw/ 资产库与 SQLite 数据库。',
                  )
                }
              >
                清理图片缓存
              </button>
            </div>
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">消息附件缓存目录</div>
              <div className="rk-st-row-desc">
                发送的部分附件会保存在这里。Rakko Mates 不会自动扫描或清理此目录；删除文件后，历史消息中的附件可能无法打开。
              </div>
            </div>
            <div className="rk-stg-row-actions">
              <span className="rk-stg-row-size tabular-nums">{formatBytes(usage?.attachmentCacheBytes ?? 0)}</span>
              {overview && (
                <button
                  type="button"
                  className="rk-st-ghost-icon"
                  title={`打开目录：${overview.cacheDirs.attachmentCacheDir}`}
                  aria-label="打开消息附件缓存目录"
                  onClick={() => void handleOpenFolder(overview.cacheDirs.attachmentCacheDir)}
                >
                  <FolderIcon />
                </button>
              )}
              <button
                type="button"
                className="rk-stg-pill-btn"
                disabled={!connected || busy}
                onClick={() =>
                  void handleClearCache(
                    'attachment_cache',
                    '消息附件缓存目录',
                    '确认清空消息附件缓存目录？删除后历史消息中的部分缓存附件可能无法重新打开。',
                  )
                }
              >
                清理附件缓存
              </button>
            </div>
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">远程图片缓存</div>
              <div className="rk-st-row-desc">下载过的图片保留在这台电脑上，重启 Rakko Mates 后仍可复用。</div>
            </div>
            <div className="rk-stg-row-actions">
              <span className="rk-stg-row-size tabular-nums">{formatBytes(usage?.remoteImageCacheBytes ?? 0)}</span>
              <button
                type="button"
                className="rk-stg-pill-btn danger"
                disabled={!connected || busy}
                onClick={() =>
                  void handleClearCache(
                    'remote_image_cache',
                    '远程图片缓存',
                    '确认清理远程图片缓存？清理后下次查看远程图片将重新下载。',
                  )
                }
              >
                清理远程缓存
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Block 3: 存储位置 (4 Independent Workspace / Export Paths Matching Cindy) */}
      <div className="rk-st-sec-group">
        <div className="rk-stg-sec-head">
          <div className="rk-st-sec-label">存储位置</div>
          <span className="rk-stg-sec-meta">更改仅作用于之后新建的内容</span>
        </div>

        <div className="rk-st-card rk-st-row-card">
          {/* 3.1 对话工作区 */}
          <div className="rk-st-row rk-stg-loc-row">
            <div className="rk-stg-loc-main">
              <div className="rk-st-row-text">
                <div className="rk-stg-title-line">
                  <span className="rk-st-row-title">对话工作区</span>
                  <InfoIcon title="未绑定项目的独立对话将自动在此目录下分配隔离空目录，绝不落入应用安装目录" />
                  <span className="rk-stg-tag">{overview?.isTasksScratchDirDefault !== false ? '默认' : '自定义'}</span>
                </div>
                <div className="rk-stg-path-line" title={overview?.tasksScratchDir ?? ''}>
                  <FolderIcon size={13} />
                  <span className="rk-truncate font-mono">
                    {overview ? formatCompactBreadcrumb(overview.tasksScratchDir) : '加载中…'}
                  </span>
                </div>
              </div>
              <div className="rk-stg-row-actions">
                {overview && (
                  <button
                    type="button"
                    className="rk-st-ghost-icon"
                    title={`打开目录：${overview.tasksScratchDir}`}
                    aria-label="打开对话工作区目录"
                    onClick={() => void handleOpenFolder(overview.tasksScratchDir)}
                  >
                    <FolderIcon />
                  </button>
                )}
                {overview && !overview.isTasksScratchDirDefault && (
                  <button
                    type="button"
                    className="rk-st-link-btn"
                    disabled={!connected || busy}
                    onClick={() => void saveStoragePatch({ tasksScratchDir: null }, '已恢复默认对话工作区目录')}
                  >
                    恢复默认
                  </button>
                )}
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() =>
                    void handlePickOrEditLocation(
                      'tasksScratchDir',
                      '选择对话工作区根目录',
                      overview?.tasksScratchDir ?? null,
                      '已更新对话工作区目录',
                    )
                  }
                >
                  更改目录
                </button>
              </div>
            </div>
            {renderInlineLocationEditor('tasksScratchDir', '已更新对话工作区目录', '输入独立对话工作区绝对路径…')}
          </div>

          {/* 3.2 伙伴工作区 */}
          <div className="rk-st-row rk-stg-loc-row">
            <div className="rk-stg-loc-main">
              <div className="rk-st-row-text">
                <div className="rk-stg-title-line">
                  <span className="rk-st-row-title">伙伴工作区</span>
                  <InfoIcon title="直接通过 @伙伴 启动且未指定项目时，为每个 AI 伙伴分配的专属工作区根目录" />
                  <span className="rk-stg-tag">
                    {overview?.isTeammatesWorkspaceDirDefault !== false ? '默认' : '自定义'}
                  </span>
                </div>
                <div className="rk-stg-path-line" title={overview?.teammatesWorkspaceDir ?? ''}>
                  <FolderIcon size={13} />
                  <span className="rk-truncate font-mono">
                    {overview ? formatCompactBreadcrumb(overview.teammatesWorkspaceDir) : '加载中…'}
                  </span>
                </div>
              </div>
              <div className="rk-stg-row-actions">
                {overview && (
                  <button
                    type="button"
                    className="rk-st-ghost-icon"
                    title={`打开目录：${overview.teammatesWorkspaceDir}`}
                    aria-label="打开伙伴工作区目录"
                    onClick={() => void handleOpenFolder(overview.teammatesWorkspaceDir)}
                  >
                    <FolderIcon />
                  </button>
                )}
                {overview && !overview.isTeammatesWorkspaceDirDefault && (
                  <button
                    type="button"
                    className="rk-st-link-btn"
                    disabled={!connected || busy}
                    onClick={() => void saveStoragePatch({ teammatesWorkspaceDir: null }, '已恢复默认伙伴工作区目录')}
                  >
                    恢复默认
                  </button>
                )}
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() =>
                    void handlePickOrEditLocation(
                      'teammatesWorkspaceDir',
                      '选择伙伴工作区根目录',
                      overview?.teammatesWorkspaceDir ?? null,
                      '已更新伙伴工作区目录',
                    )
                  }
                >
                  更改目录
                </button>
              </div>
            </div>
            {renderInlineLocationEditor('teammatesWorkspaceDir', '已更新伙伴工作区目录', '输入伙伴工作区绝对路径…')}
          </div>

          {/* 3.3 新项目存放位置 */}
          <div className="rk-st-row rk-stg-loc-row">
            <div className="rk-stg-loc-main">
              <div className="rk-st-row-text">
                <div className="rk-stg-title-line">
                  <span className="rk-st-row-title">新项目存放位置</span>
                  <InfoIcon title="新建项目未手选目录时，自动在此路径下创建独立项目文件夹" />
                  <span className="rk-stg-tag">
                    {overview?.isDefaultProjectsDirDefault !== false ? '推荐' : '自定义'}
                  </span>
                </div>
                <div className="rk-stg-path-line" title={overview?.defaultProjectsDir ?? ''}>
                  <FolderIcon size={13} />
                  <span className="rk-truncate font-mono">{overview?.defaultProjectsDir ?? '加载中…'}</span>
                </div>
              </div>
              <div className="rk-stg-row-actions">
                {overview && (
                  <button
                    type="button"
                    className="rk-st-ghost-icon"
                    title={`打开目录：${overview.defaultProjectsDir}`}
                    aria-label="打开新项目存放目录"
                    onClick={() => void handleOpenFolder(overview.defaultProjectsDir)}
                  >
                    <FolderIcon />
                  </button>
                )}
                {overview && !overview.isDefaultProjectsDirDefault && (
                  <button
                    type="button"
                    className="rk-st-link-btn"
                    disabled={!connected || busy}
                    onClick={() => void saveStoragePatch({ defaultProjectsDir: null }, '已恢复默认新项目存放位置')}
                  >
                    恢复默认
                  </button>
                )}
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() =>
                    void handlePickOrEditLocation(
                      'defaultProjectsDir',
                      '选择新项目存放位置',
                      overview?.defaultProjectsDir ?? null,
                      '已更新新项目存放位置',
                    )
                  }
                >
                  更改目录
                </button>
              </div>
            </div>
            {renderInlineLocationEditor('defaultProjectsDir', '已更新新项目存放位置', '例如：C:/Users/you/Desktop')}
          </div>

          {/* 3.4 任务导出位置 */}
          <div className="rk-st-row rk-stg-loc-row">
            <div className="rk-stg-loc-main">
              <div className="rk-st-row-text">
                <div className="rk-stg-title-line">
                  <span className="rk-st-row-title">任务导出位置</span>
                  <InfoIcon title="导出任务 Markdown 时自动落盘到该目录并自动编号防覆盖" />
                  <span className="rk-stg-tag">{overview?.taskExportDir ? '固定目录' : '每次选择'}</span>
                </div>
                {overview?.taskExportDir ? (
                  <div className="rk-stg-path-line" title={overview.taskExportDir}>
                    <FolderIcon size={13} />
                    <span className="rk-truncate font-mono">{overview.taskExportDir}</span>
                  </div>
                ) : (
                  <div className="rk-st-row-desc">
                    设置后，Agent 导出任务时直接存到这里，不再每次弹窗选位置，也不会覆盖同名文件。未设置时，每次导出都由你选择位置。
                  </div>
                )}
              </div>
              <div className="rk-stg-row-actions">
                {overview?.taskExportDir && (
                  <>
                    <button
                      type="button"
                      className="rk-st-ghost-icon"
                      title={`打开目录：${overview.taskExportDir}`}
                      aria-label="打开任务导出目录"
                      onClick={() => void handleOpenFolder(overview.taskExportDir!)}
                    >
                      <FolderIcon />
                    </button>
                    <button
                      type="button"
                      className="rk-st-link-btn"
                      disabled={!connected || busy}
                      onClick={() => void saveStoragePatch({ taskExportDir: null }, '已恢复导出时每次手动选择位置')}
                    >
                      恢复每次选择
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() =>
                    void handlePickOrEditLocation(
                      'taskExportDir',
                      '选择任务默认导出位置',
                      overview?.taskExportDir ?? overview?.defaultProjectsDir ?? null,
                      '已更新任务导出位置',
                    )
                  }
                >
                  {overview?.taskExportDir ? '更改目录' : '选择目录'}
                </button>
              </div>
            </div>
            {renderInlineLocationEditor('taskExportDir', '已更新任务导出位置', '输入导出目录绝对路径…')}
          </div>
        </div>
      </div>

      {/* Block 4: 自动归档 (Exact Cindy Bottom Section) */}
      <div className="rk-st-sec-group">
        <div className="rk-stg-sec-head">
          <div className="rk-st-sec-label">自动归档</div>
          <span className="rk-stg-sec-meta">仅归档闲置会话，不删除历史记录</span>
        </div>

        <div className="rk-st-card rk-st-row-card">
          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">不活跃会话自动归档</div>
              <div className="rk-st-row-desc">
                超过指定天数未更新的普通会话将自动移入左侧「已归档」（置顶会话与项目主控不受影响），随时可一键还原。
              </div>
            </div>
            <div className="rk-stg-row-actions">
              <select
                className="rk-stg-select"
                aria-label="不活跃会话自动归档周期"
                disabled={!connected || busy}
                value={overview?.autoArchiveAfterDays ?? 0}
                onChange={(e) => {
                  const days = Number(e.target.value);
                  void saveStoragePatch(
                    { autoArchiveAfterDays: days },
                    days > 0 ? `已开启 ${days} 天不活跃会话自动归档` : '已关闭自动归档',
                  );
                }}
              >
                {AUTO_ARCHIVE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {(overview?.autoArchiveAfterDays ?? 0) > 0 && (
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() => void handleRunAutoArchiveNow()}
                >
                  立即归档
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Block 5: 研发工作树与数据安全 (Rakko Engineering Controls in Matching Cindy Card Language) */}
      <div className="rk-st-sec-group">
        <div className="rk-stg-sec-head">
          <div className="rk-st-sec-label">研发工作树与数据安全</div>
          <span className="rk-stg-sec-meta">
            Worktrees {formatBytes(usage?.worktreesBytes ?? 0)} · Pi 运行时 {formatBytes(usage?.runtimesBytes ?? 0)}
          </span>
        </div>

        <div className="rk-st-card rk-st-row-card">
          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">Git Worktree 存放位置</div>
              <div className="rk-st-row-desc">
                项目内模式自动创建在 <code className="font-mono">.rakko-worktrees/</code> 并写入私有{' '}
                <code className="font-mono">.git/info/exclude</code>，不污染仓库 <code className="font-mono">.gitignore</code>。
              </div>
            </div>
            <div
              className="rk-st-seg"
              data-active-index={overview?.worktreeLocationMode === 'app_data' ? '1' : '0'}
              role="radiogroup"
              aria-label="Git Worktree 存放位置"
            >
              <span className="rk-st-seg-thumb" aria-hidden="true" />
              <button
                type="button"
                role="radio"
                aria-checked={overview?.worktreeLocationMode !== 'app_data'}
                className={`rk-st-seg-btn${overview?.worktreeLocationMode !== 'app_data' ? ' active' : ''}`}
                disabled={!connected || busy}
                onClick={() =>
                  void saveStoragePatch(
                    { worktreeLocationMode: 'project_local' as WorktreeLocationMode },
                    '已切换为项目内 .rakko-worktrees/',
                  )
                }
              >
                项目内
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={overview?.worktreeLocationMode === 'app_data'}
                className={`rk-st-seg-btn${overview?.worktreeLocationMode === 'app_data' ? ' active' : ''}`}
                disabled={!connected || busy}
                onClick={() =>
                  void saveStoragePatch(
                    { worktreeLocationMode: 'app_data' as WorktreeLocationMode },
                    '已切换为应用数据目录集中存放',
                  )
                }
              >
                数据目录
              </button>
            </div>
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">新建项目自动初始化 Git</div>
              <div className="rk-st-row-desc">
                从零新建项目目录时自动执行 <code className="font-mono">git init</code> 与初始提交，首轮即可使用 Worktree / Diff / 回滚。
              </div>
            </div>
            <div
              className="rk-st-seg"
              data-active-index={overview?.autoGitInitNewProjects === false ? '1' : '0'}
              role="radiogroup"
              aria-label="新建项目自动初始化 Git"
            >
              <span className="rk-st-seg-thumb" aria-hidden="true" />
              <button
                type="button"
                role="radio"
                aria-checked={overview?.autoGitInitNewProjects !== false}
                className={`rk-st-seg-btn${overview?.autoGitInitNewProjects !== false ? ' active' : ''}`}
                disabled={!connected || busy}
                onClick={() => void saveStoragePatch({ autoGitInitNewProjects: true }, '已开启新建项目自动初始化 Git')}
              >
                开启
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={overview?.autoGitInitNewProjects === false}
                className={`rk-st-seg-btn${overview?.autoGitInitNewProjects === false ? ' active' : ''}`}
                disabled={!connected || busy}
                onClick={() => void saveStoragePatch({ autoGitInitNewProjects: false }, '已关闭新建项目自动初始化 Git')}
              >
                关闭
              </button>
            </div>
          </div>

          <div className="rk-st-row rk-stg-loc-row">
            <div className="rk-stg-loc-main">
              <div className="rk-st-row-text">
                <div className="rk-stg-title-line">
                  <span className="rk-st-row-title">应用数据目录与数据库热备份</span>
                  <InfoIcon title="存放 SQLite 数据库、LLM Wiki、项目资产与受管运行时；不允许选作代码项目根目录" />
                </div>
                <div className="rk-stg-path-line" title={overview?.appDataDir ?? ''}>
                  <FolderIcon size={13} />
                  <span className="rk-truncate font-mono">{overview?.appDataDir ?? '加载中…'}</span>
                </div>
              </div>
              <div className="rk-stg-row-actions">
                {overview && (
                  <button
                    type="button"
                    className="rk-st-ghost-icon"
                    title={`打开应用数据目录：${overview.appDataDir}`}
                    aria-label="打开应用数据目录"
                    onClick={() => void handleOpenFolder(overview.appDataDir)}
                  >
                    <FolderIcon />
                  </button>
                )}
                <button
                  type="button"
                  className="rk-stg-pill-btn"
                  disabled={!connected || busy}
                  onClick={() => void handleRunBackup()}
                >
                  立即备份
                </button>
                {bridge && (
                  <button
                    type="button"
                    className="rk-stg-pill-btn"
                    disabled={busy}
                    onClick={() => setRelocateOpen((v) => !v)}
                  >
                    {relocateOpen ? '收起迁移' : '迁移 / 切换'}
                  </button>
                )}
              </div>
            </div>

            {lastBackupPath && (
              <div className="rk-stg-backup-banner">
                <span className="font-mono rk-truncate">最近备份：{lastBackupPath}</span>
                <button
                  type="button"
                  className="rk-st-link-btn"
                  onClick={() => void handleOpenFolder(lastBackupPath.replace(/[\\/][^\\/]+$/, ''))}
                >
                  打开所在文件夹
                </button>
              </div>
            )}

            {relocateOpen && bridge && (
              <div className="rk-stg-relocate-box">
                <div className="rk-st-row-title" style={{ fontSize: 13 }}>
                  更改桌面端应用数据目录（安全重启受管本机引擎）
                </div>
                <div className="rk-stg-inline-edit" style={{ marginTop: 0 }}>
                  <input
                    className="rk-mp-modal-input inner font-mono"
                    style={{ flex: 1, height: 34, fontSize: 12.5 }}
                    placeholder="选择新的应用数据目录路径…"
                    value={relocateDir}
                    onChange={(e) => setRelocateDir(e.target.value)}
                  />
                  <button
                    type="button"
                    className="rk-stg-pill-btn"
                    disabled={busy}
                    onClick={() => {
                      void bridge.pickDirectory({ title: '选择新的应用数据目录' }).then((picked) => {
                        if (picked) setRelocateDir(picked);
                      });
                    }}
                  >
                    浏览…
                  </button>
                </div>
                <div className="rk-stg-relocate-modes">
                  <button
                    type="button"
                    className={`rk-stg-pill-btn${relocateMode === 'migrate' ? ' solid' : ''}`}
                    onClick={() => setRelocateMode('migrate')}
                  >
                    迁移现有数据（仅复制、保留原目录）
                  </button>
                  <button
                    type="button"
                    className={`rk-stg-pill-btn${relocateMode === 'switch' ? ' solid' : ''}`}
                    onClick={() => setRelocateMode('switch')}
                  >
                    仅切换至新目录（不复制旧数据）
                  </button>
                </div>
                <div className="rk-stg-relocate-foot">
                  <span className="rk-st-row-desc" style={{ marginTop: 0 }}>
                    {relocateMode === 'migrate'
                      ? '将暂停本机引擎并完整复制数据库、Wiki 与资产至目标目录，确认无误后你可手动清理旧目录。'
                      : '将暂停本机引擎并直接切换到目标数据目录（适合接入已有备份目录或开启干净空间）。'}
                  </span>
                  <button
                    type="button"
                    className="rk-stg-pill-btn solid"
                    disabled={busy || !relocateDir.trim()}
                    onClick={() => void handleConfirmRelocate()}
                  >
                    确认并重启引擎
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
