import { useCallback, useEffect, useState } from 'react';
import type {
  DesktopBootstrap,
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
  showToast: (text: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Settings -> 存储空间 (Stage C2-02 / C2-03).
 * Manages Default Projects Dir (~/RakkoProjects), Worktree location strategy (.rakko-worktrees/ vs appData),
 * App Data Dir inspection, safe desktop migration/switch, and 1-click VACUUM INTO backup.
 */
export function StorageSettingsPanel({
  connected,
  storageOverview,
  invokeRpc,
  onStorageOverviewChange,
  onDesktopBootChange,
  showToast,
}: StorageSettingsPanelProps) {
  const bridge = getDesktopBridge();
  const [overview, setOverview] = useState<WorkspaceStorageOverview | null>(storageOverview);
  const [projectsDirDraft, setProjectsDirDraft] = useState(storageOverview?.defaultProjectsDir ?? '');
  const [busy, setBusy] = useState(false);

  // Desktop App Data Dir relocation UI
  const [relocateOpen, setRelocateOpen] = useState(false);
  const [relocateDir, setRelocateDir] = useState('');
  const [relocateMode, setRelocateMode] = useState<'migrate' | 'switch'>('migrate');
  const [lastBackupPath, setLastBackupPath] = useState('');

  const refreshOverview = useCallback(async () => {
    if (!connected) return;
    setBusy(true);
    try {
      const next = await invokeRpc<WorkspaceStorageOverview>('workspace-node.getStorageOverview');
      setOverview(next);
      setProjectsDirDraft(next.defaultProjectsDir);
      onStorageOverviewChange(next);
    } finally {
      setBusy(false);
    }
  }, [connected, invokeRpc, onStorageOverviewChange]);

  useEffect(() => {
    if (storageOverview) {
      setOverview(storageOverview);
      setProjectsDirDraft(storageOverview.defaultProjectsDir);
    } else if (connected) {
      void refreshOverview();
    }
  }, [storageOverview, connected, refreshOverview]);

  const saveStoragePatch = async (
    patch: {
      defaultProjectsDir?: string;
      worktreeLocationMode?: WorktreeLocationMode;
      autoGitInitNewProjects?: boolean;
    },
    successMsg: string,
  ) => {
    if (!connected) return;
    setBusy(true);
    try {
      const next = await invokeRpc<WorkspaceStorageOverview>('workspace-node.updateStorageSettings', patch);
      setOverview(next);
      setProjectsDirDraft(next.defaultProjectsDir);
      onStorageOverviewChange(next);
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
      if (!ok) showToast(`无法打开目录：${dir}`);
      return;
    }
    try {
      await navigator.clipboard.writeText(dir);
      showToast('已复制目录路径到剪贴板');
    } catch {
      showToast(dir);
    }
  };

  const handleRunBackup = async () => {
    if (!connected) return;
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

  return (
    <div className="rk-rp-stack" style={{ gap: 16 }}>
      <div className="rk-settings-head">
        <div>
          <h1 className="rk-settings-page-title">存储空间与工作区目录</h1>
          <p className="rk-settings-page-sub">
            管理新建项目默认根目录、临时任务隔离空目录、Git Worktree 存放位置与应用数据目录。
          </p>
        </div>
        <button
          type="button"
          className="rk-settings-top-btn"
          disabled={!connected || busy}
          onClick={() => void refreshOverview()}
        >
          刷新统计
        </button>
      </div>

      {/* 1. Default Projects Root & Auto Git Init */}
      <div className="rk-flat-card" style={{ gap: 12 }}>
        <div className="rk-approval-head">
          <div>
            <strong style={{ fontSize: 13.5 }}>默认项目根目录（新建项目与临时任务）</strong>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
              新建项目未指定路径时将在此自动创建独立子目录；未绑定项目的临时任务自动隔离在{' '}
              <code className="font-mono">_tasks/</code> 下，绝不落入程序安装目录。
            </div>
          </div>
          {overview && (
            <button
              type="button"
              className="rk-btn-ghost-sm"
              onClick={() => void handleOpenFolder(overview.defaultProjectsDir)}
            >
              {bridge ? '在文件夹中打开' : '复制路径'}
            </button>
          )}
        </div>

        <div className="rk-capsules">
          <input
            className="rk-field font-mono"
            style={{ flex: 1 }}
            disabled={!connected || busy}
            placeholder="例如：C:/Users/you/RakkoProjects"
            value={projectsDirDraft}
            onChange={(e) => setProjectsDirDraft(e.target.value)}
          />
          {bridge && (
            <button
              type="button"
              className="rk-btn-outline"
              disabled={busy}
              onClick={() => {
                void bridge
                  .pickDirectory({
                    title: '选择默认项目根目录',
                    ...(projectsDirDraft.trim() ? { defaultPath: projectsDirDraft.trim() } : {}),
                  })
                  .then((picked) => {
                    if (picked) setProjectsDirDraft(picked);
                  });
              }}
            >
              浏览…
            </button>
          )}
          <button
            type="button"
            className="rk-btn-solid"
            disabled={!connected || busy || !projectsDirDraft.trim()}
            onClick={() =>
              void saveStoragePatch({ defaultProjectsDir: projectsDirDraft.trim() }, '已更新默认项目根目录')
            }
          >
            保存目录
          </button>
        </div>

        {overview && (
          <label className="rk-approval-head" style={{ cursor: 'pointer', paddingTop: 4 }}>
            <span style={{ fontSize: 12.5 }}>
              从零新建项目时自动初始化 Git 仓库（<code className="font-mono">git init</code> + 初始提交，首轮即可用 Worktree / Diff / 回滚）
            </span>
            <input
              type="checkbox"
              checked={overview.autoGitInitNewProjects}
              disabled={!connected || busy}
              onChange={(e) =>
                void saveStoragePatch(
                  { autoGitInitNewProjects: e.target.checked },
                  e.target.checked ? '已开启新建项目自动初始化 Git' : '已关闭新建项目自动初始化 Git',
                )
              }
            />
          </label>
        )}
      </div>

      {/* 2. Project-Local vs AppData Worktree Location Strategy */}
      <div className="rk-flat-card" style={{ gap: 12 }}>
        <div>
          <strong style={{ fontSize: 13.5 }}>Git Worktree 隔离工作树存放位置</strong>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
            单会话隔离分支与 Orca 并行研发 Worker 派生的 Git Worktree 默认位置（Docker 容器沙箱仍使用受管克隆目录）。
          </div>
        </div>
        <div className="rk-capsules" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className={overview?.worktreeLocationMode !== 'app_data' ? 'rk-btn-solid' : 'rk-btn-outline'}
            disabled={!connected || busy}
            onClick={() =>
              void saveStoragePatch(
                { worktreeLocationMode: 'project_local' },
                '已切换为项目内 .rakko-worktrees/（自动写入 .git/info/exclude）',
              )
            }
          >
            项目内 .rakko-worktrees/（推荐 · 不污染 .gitignore）
          </button>
          <button
            type="button"
            className={overview?.worktreeLocationMode === 'app_data' ? 'rk-btn-solid' : 'rk-btn-outline'}
            disabled={!connected || busy}
            onClick={() =>
              void saveStoragePatch(
                { worktreeLocationMode: 'app_data' },
                '已切换为集中存放在应用数据目录 worktrees/',
              )
            }
          >
            应用数据目录集中存放
          </button>
        </div>
      </div>

      {/* 3. App Data Dir Usage, Safe Relocation & Backup */}
      <div className="rk-flat-card" style={{ gap: 12 }}>
        <div className="rk-approval-head">
          <div>
            <strong style={{ fontSize: 13.5 }}>应用数据目录（数据库 · LLM Wiki · 资产 · 记忆）</strong>
            <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 2 }}>
              {overview?.appDataDir ?? '加载中…'}
            </div>
          </div>
          <div className="rk-capsules">
            {overview && (
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => void handleOpenFolder(overview.appDataDir)}
              >
                {bridge ? '在文件夹中打开' : '复制路径'}
              </button>
            )}
            <button
              type="button"
              className="rk-btn-outline"
              disabled={!connected || busy}
              onClick={() => void handleRunBackup()}
            >
              立即备份 (VACUUM INTO)
            </button>
            {bridge && (
              <button
                type="button"
                className="rk-btn-outline"
                disabled={busy}
                onClick={() => setRelocateOpen((v) => !v)}
              >
                {relocateOpen ? '收起迁移' : '迁移 / 切换数据目录'}
              </button>
            )}
          </div>
        </div>

        {overview && (
          <div className="rk-capsules" style={{ flexWrap: 'wrap' }}>
            <span className="rk-pill tabular-nums">SQLite 数据库：{formatBytes(overview.usage.dbBytes)}</span>
            <span className="rk-pill tabular-nums">raw/ 资产库：{formatBytes(overview.usage.assetsBytes)}</span>
            <span className="rk-pill tabular-nums">受管 Worktrees：{formatBytes(overview.usage.worktreesBytes)}</span>
            <span className="rk-pill tabular-nums">Pi 运行时槽：{formatBytes(overview.usage.runtimesBytes)}</span>
            <span className="rk-pill-ok tabular-nums">合计：{formatBytes(overview.usage.totalBytes)}</span>
          </div>
        )}

        {lastBackupPath && (
          <div className="rk-approval-head" style={{ fontSize: 12 }}>
            <span className="font-mono rk-truncate">最近备份：{lastBackupPath}</span>
            <button
              type="button"
              className="rk-btn-ghost-sm"
              onClick={() => void handleOpenFolder(lastBackupPath.replace(/[\\/][^\\/]+$/, ''))}
            >
              打开备份目录
            </button>
          </div>
        )}

        {relocateOpen && bridge && (
          <div className="rk-flat-card" style={{ gap: 10, background: 'var(--surface-subtle)' }}>
            <strong style={{ fontSize: 12.5 }}>更改桌面端应用数据目录（安全重启受管本机引擎）</strong>
            <div className="rk-capsules">
              <input
                className="rk-field font-mono"
                style={{ flex: 1 }}
                placeholder="选择新的数据目录路径…"
                value={relocateDir}
                onChange={(e) => setRelocateDir(e.target.value)}
              />
              <button
                type="button"
                className="rk-btn-outline"
                disabled={busy}
                onClick={() => {
                  void bridge
                    .pickDirectory({ title: '选择新的应用数据目录' })
                    .then((picked) => {
                      if (picked) setRelocateDir(picked);
                    });
                }}
              >
                浏览…
              </button>
            </div>
            <div className="rk-capsules" style={{ flexWrap: 'wrap' }}>
              <label className="rk-capsules" style={{ fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="relocateMode"
                  checked={relocateMode === 'migrate'}
                  onChange={() => setRelocateMode('migrate')}
                />
                <span>复制迁移现有数据（保留原目录备份防丢失）</span>
              </label>
              <label className="rk-capsules" style={{ fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="relocateMode"
                  checked={relocateMode === 'switch'}
                  onChange={() => setRelocateMode('switch')}
                />
                <span>直接挂载已有数据目录</span>
              </label>
            </div>
            <div className="rk-capsules">
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !relocateDir.trim()}
                onClick={() => void handleConfirmRelocate()}
              >
                确认更改并重启本机引擎
              </button>
              <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                安全红线：应用数据目录及其上级目录禁止被选作项目工作目录。
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
