import React, { useEffect, useState } from 'react';
import type { ProjectSourceKind } from '@rakko/contracts';
import type { DesktopBridge } from '@rakko/ui-host-sdk';

export interface NewProjectSubmitPayload {
  sourceKind: ProjectSourceKind;
  name: string;
  /** Existing folder selected by user (local_dir mode only). */
  rootPath?: string;
  /** Target parent directory for git_repo clone (defaults to storage defaultProjectsDir). */
  parentDir?: string;
  /** Remote Git HTTPS / SSH URL (git_repo mode only). */
  repoUrl?: string;
  /** Whether to pass --depth 1 when cloning (git_repo mode only). */
  shallow?: boolean;
  /** Project-level Do Not Disturb flag. */
  isMuted: boolean;
}

export interface NewProjectModalProps {
  open: boolean;
  defaultProjectsDir: string;
  desktopBridge: DesktopBridge | null;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (payload: NewProjectSubmitPayload) => Promise<void> | void;
}

/** Matches services/workspace-node slugifyFolderName so predicted path matches actual disk folder. */
export function previewProjectFolderSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Derives a clean project name from HTTPS, HTTP, SSH, or SCP-style Git repository URLs. */
export function inferProjectNameFromRepoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const withoutGit = trimmed.replace(/\.git$/i, '');
  const parts = withoutGit.split(/[\\/:]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** Derives a clean project name from a picked local folder path (Windows or POSIX). */
export function inferProjectNameFromDir(dirPath: string): string {
  const trimmed = dirPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** Joins a parent directory and child folder name using the parent's path separator without duplicates. */
export function joinDisplayPath(parentDir: string, childName: string): string {
  const base = parentDir.trim().replace(/[\\/]+$/, '');
  const child = childName.trim().replace(/^[\\/]+/, '');
  if (!base) return child;
  if (!child) return base;
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return `${base}${sep}${child}`;
}

/** First display character for the project avatar preview tile (defaults to "P"). */
export function getProjectInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'P';
  const first = Array.from(trimmed)[0] ?? 'P';
  return first.toUpperCase();
}

/** Quick client-side validation for HTTPS / HTTP / SSH / SCP Git repository URLs. */
export function validateGitRepoUrlInput(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  // SCP-style SSH: git@github.com:owner/repo.git
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/@-]+$/.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return Boolean(parsed.hostname) && !parsed.username && !parsed.password;
    }
    if (parsed.protocol === 'ssh:') {
      return Boolean(parsed.hostname) && !parsed.password;
    }
    if (parsed.protocol === 'file:') {
      return Boolean(parsed.pathname);
    }
    return false;
  } catch {
    return false;
  }
}

export function NewProjectModal({
  open,
  defaultProjectsDir,
  desktopBridge,
  busy = false,
  error = null,
  onClose,
  onSubmit,
}: NewProjectModalProps) {
  const [tab, setTab] = useState<ProjectSourceKind>('local_dir');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [pickedExistingDir, setPickedExistingDir] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [shallowClone, setShallowClone] = useState(false);
  const [customParentDir, setCustomParentDir] = useState('');
  const [isMuted, setIsMuted] = useState(false);
  const [manualDirInputOpen, setManualDirInputOpen] = useState(false);
  const [manualDirDraft, setManualDirDraft] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  // Reset form each time modal opens so previous state never leaks across projects.
  useEffect(() => {
    if (!open) return;
    setTab('local_dir');
    setName('');
    setNameTouched(false);
    setPickedExistingDir('');
    setRepoUrl('');
    setShallowClone(false);
    setCustomParentDir('');
    setIsMuted(false);
    setManualDirInputOpen(false);
    setManualDirDraft('');
    setLocalError(null);
  }, [open]);

  // Close on Escape when not submitting.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  const inferredFromRepo = tab === 'git_repo' ? inferProjectNameFromRepoUrl(repoUrl) : '';
  const inferredFromDir = tab === 'local_dir' && pickedExistingDir ? inferProjectNameFromDir(pickedExistingDir) : '';
  const effectiveName = name.trim() || inferredFromRepo || inferredFromDir;
  const initialChar = getProjectInitial(effectiveName);

  const predictedSlug = previewProjectFolderSlug(name) || 'Project';
  const predictedLocalPath = pickedExistingDir
    ? pickedExistingDir
    : defaultProjectsDir
      ? joinDisplayPath(defaultProjectsDir, predictedSlug)
      : predictedSlug;

  const effectiveParentDir = customParentDir.trim() || defaultProjectsDir;
  const isUsingRecommendedParent = !customParentDir.trim();

  const canSubmit =
    !busy &&
    (tab === 'local_dir'
      ? Boolean(name.trim() || pickedExistingDir.trim())
      : Boolean(repoUrl.trim()));

  const handlePickDirectory = async () => {
    setLocalError(null);
    const fallbackPath =
      tab === 'local_dir'
        ? pickedExistingDir || defaultProjectsDir || undefined
        : effectiveParentDir || undefined;
    if (desktopBridge) {
      const picked = await desktopBridge.pickDirectory({
        title: tab === 'local_dir' ? '选择已有项目文件夹' : '选择仓库存放父目录',
        ...(fallbackPath ? { defaultPath: fallbackPath } : {}),
      });
      if (!picked) return;
      if (tab === 'local_dir') {
        setPickedExistingDir(picked);
        if (!nameTouched && !name.trim()) {
          const derived = inferProjectNameFromDir(picked);
          if (derived) setName(derived);
        }
      } else {
        setCustomParentDir(picked);
      }
      return;
    }
    setManualDirDraft(tab === 'local_dir' ? pickedExistingDir : customParentDir || defaultProjectsDir);
    setManualDirInputOpen((prev) => !prev);
  };

  const handleApplyManualDir = () => {
    const trimmed = manualDirDraft.trim();
    if (tab === 'local_dir') {
      setPickedExistingDir(trimmed);
      if (trimmed && !nameTouched && !name.trim()) {
        const derived = inferProjectNameFromDir(trimmed);
        if (derived) setName(derived);
      }
    } else {
      setCustomParentDir(trimmed && trimmed !== defaultProjectsDir ? trimmed : '');
    }
    setManualDirInputOpen(false);
  };

  const handleRepoUrlChange = (nextUrl: string) => {
    setRepoUrl(nextUrl);
    setLocalError(null);
    if (!nameTouched) {
      const derived = inferProjectNameFromRepoUrl(nextUrl);
      if (derived) setName(derived);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setLocalError(null);

    if (tab === 'git_repo') {
      const trimmedUrl = repoUrl.trim();
      if (!validateGitRepoUrlInput(trimmedUrl)) {
        setLocalError('请输入合法的 Git HTTPS 或 SSH 仓库地址（不支持在链接中明文嵌入密码）。');
        return;
      }
      void onSubmit({
        sourceKind: 'git_repo',
        name: effectiveName || 'git-project',
        repoUrl: trimmedUrl,
        ...(effectiveParentDir ? { parentDir: effectiveParentDir } : {}),
        shallow: shallowClone,
        isMuted,
      });
      return;
    }

    void onSubmit({
      sourceKind: 'local_dir',
      name: effectiveName || '新项目',
      ...(pickedExistingDir.trim() ? { rootPath: pickedExistingDir.trim() } : {}),
      isMuted,
    });
  };

  const displayedError = localError || error;

  return (
    <div
      className="rk-modal-backdrop rk-np-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="新建项目"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <form className="rk-np-modal" onSubmit={handleSubmit} onClick={(e) => e.stopPropagation()}>
        <div className="rk-np-head">
          <h2 className="rk-np-title">新建项目</h2>
          <button
            type="button"
            className="rk-np-close"
            aria-label="关闭弹窗"
            disabled={busy}
            onClick={onClose}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="rk-np-body">
          {/* Segmented Tab Switch: 本地文件夹 | 仓库导入 */}
          <div
            className="rk-st-seg rk-np-seg"
            data-active-index={tab === 'git_repo' ? '1' : '0'}
            role="tablist"
            aria-label="项目创建方式"
          >
            <span className="rk-st-seg-thumb" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'local_dir'}
              className={`rk-st-seg-btn rk-np-seg-btn${tab === 'local_dir' ? ' active' : ''}`}
              disabled={busy}
              onClick={() => {
                setTab('local_dir');
                setManualDirInputOpen(false);
                setLocalError(null);
              }}
            >
              本地文件夹
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'git_repo'}
              className={`rk-st-seg-btn rk-np-seg-btn${tab === 'git_repo' ? ' active' : ''}`}
              disabled={busy}
              onClick={() => {
                setTab('git_repo');
                setManualDirInputOpen(false);
                setLocalError(null);
              }}
            >
              仓库导入
            </button>
          </div>

          <p className="rk-np-subtitle">
            {tab === 'local_dir' ? '填写名称自动创建，也可以选择已有文件夹。' : '粘贴仓库链接，下载到这台电脑。'}
          </p>

          {/* Project Name + Initial Tile */}
          <div className="rk-np-name-row">
            <div className="rk-np-avatar-box" aria-hidden="true">
              <span className="rk-np-avatar-badge">{initialChar}</span>
            </div>
            <label className="rk-np-field">
              <span className="rk-np-label">项目名称</span>
              <input
                type="text"
                className="rk-np-input"
                placeholder="项目名称"
                value={name}
                disabled={busy}
                autoFocus
                onChange={(e) => {
                  setName(e.target.value);
                  setNameTouched(e.target.value.trim().length > 0);
                  setLocalError(null);
                }}
              />
            </label>
          </div>

          {/* Git Repository Fields (仓库导入) */}
          {tab === 'git_repo' && (
            <div className="rk-np-repo-block">
              <label className="rk-np-field">
                <span className="rk-np-label">仓库链接</span>
                <input
                  type="text"
                  className="rk-np-input font-mono"
                  placeholder="https://github.com/owner/repository"
                  value={repoUrl}
                  disabled={busy}
                  onChange={(e) => handleRepoUrlChange(e.target.value)}
                />
                <span className="rk-np-help">支持 GitHub、GitLab，以及其他 Git 仓库的 HTTPS / SSH 链接。</span>
              </label>

              <div className="rk-np-switch-row">
                <div className="rk-np-switch-text">
                  <div className="rk-np-switch-title">浅克隆</div>
                  <div className="rk-np-switch-desc">
                    仅拉取最新一次提交 (<code className="font-mono">--depth 1</code>)，大型仓库克隆更快。
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="浅克隆"
                  aria-checked={shallowClone}
                  disabled={busy}
                  className={`rk-cindy-switch${shallowClone ? ' on' : ''}`}
                  onClick={() => setShallowClone((v) => !v)}
                />
              </div>
            </div>
          )}

          <div className="rk-np-divider" />

          {/* Node Indicator & Project Directory Card */}
          <div className="rk-np-node-row">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="12" rx="2" />
              <path d="M2 20h20" />
            </svg>
            <span>这台电脑</span>
          </div>

          <div className="rk-np-dir-section">
            <div className="rk-np-label">项目目录</div>
            <div className="rk-np-dir-card">
              <div className="rk-np-dir-main">
                <div className="rk-np-dir-info">
                  <div className="rk-np-dir-path font-mono">
                    {tab === 'local_dir' ? predictedLocalPath : effectiveParentDir || '默认项目存放目录'}
                  </div>
                  {tab === 'local_dir' ? (
                    pickedExistingDir ? (
                      <div className="rk-np-dir-desc">
                        已选择已有文件夹，将直接关联该目录。
                        <button
                          type="button"
                          className="rk-np-inline-link"
                          disabled={busy}
                          onClick={() => setPickedExistingDir('')}
                        >
                          恢复自动创建
                        </button>
                      </div>
                    ) : (
                      <div className="rk-np-dir-desc">
                        预计位置。若文件夹已存在，Rakko 会在名称后依次加上 -2、-3 等编号。
                      </div>
                    )
                  ) : isUsingRecommendedParent ? (
                    <div className="rk-np-dir-rec-wrap">
                      <div className="rk-np-dir-desc">推荐</div>
                      <div className="rk-np-dir-sub">存储空间 · 新项目存放位置</div>
                    </div>
                  ) : (
                    <div className="rk-np-dir-desc">
                      自定义父目录，仓库将克隆到此目录下。
                      <button
                        type="button"
                        className="rk-np-inline-link"
                        disabled={busy}
                        onClick={() => setCustomParentDir('')}
                      >
                        恢复推荐
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="rk-np-dir-btn"
                  disabled={busy}
                  onClick={() => void handlePickDirectory()}
                >
                  {tab === 'local_dir'
                    ? pickedExistingDir
                      ? '更换文件夹'
                      : '选择已有文件夹'
                    : '选择父目录'}
                </button>
              </div>

              {manualDirInputOpen && (
                <div className="rk-np-manual-row">
                  <input
                    type="text"
                    className="rk-np-manual-input font-mono"
                    placeholder={tab === 'local_dir' ? '输入已有文件夹绝对路径…' : '输入仓库父目录绝对路径…'}
                    value={manualDirDraft}
                    disabled={busy}
                    onChange={(e) => setManualDirDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleApplyManualDir();
                      }
                    }}
                  />
                  <button type="button" className="rk-np-manual-ok" onClick={handleApplyManualDir}>
                    确定
                  </button>
                  <button
                    type="button"
                    className="rk-np-manual-cancel"
                    onClick={() => setManualDirInputOpen(false)}
                  >
                    取消
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="rk-np-divider" />

          {/* Do Not Disturb (消息免打扰) */}
          <div className="rk-np-switch-row">
            <div className="rk-np-switch-text">
              <div className="rk-np-switch-title">消息免打扰</div>
              <div className="rk-np-switch-desc">
                此项目下的任务默认静默：正常完成不发通知、不亮未读绿点，也不进入收件箱「待处理」；出错或需要你确认时仍会照常提醒。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="消息免打扰"
              aria-checked={isMuted}
              disabled={busy}
              className={`rk-cindy-switch${isMuted ? ' on' : ''}`}
              onClick={() => setIsMuted((v) => !v)}
            />
          </div>

          {displayedError && (
            <div className="rk-np-error" role="alert">
              {displayedError}
            </div>
          )}
        </div>

        <div className="rk-np-footer">
          <button type="button" className="rk-np-btn-cancel" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="rk-np-btn-submit" disabled={!canSubmit}>
            {busy ? (tab === 'git_repo' ? '正在克隆…' : '创建中…') : '创建项目'}
          </button>
        </div>
      </form>
    </div>
  );
}
