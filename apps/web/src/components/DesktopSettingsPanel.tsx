import { useState } from 'react';
import type {
  ControlPlaneProfile,
  DesktopBootstrap,
  DesktopUpdateStatus,
  LocalNodeShareMode,
} from '@rakko/contracts';
import { getDesktopBridge, type DesktopProbeResult } from '@rakko/ui-host-sdk';

export interface DesktopSettingsPanelProps {
  section: 'general' | 'shortcuts' | 'about';
  desktopBoot: DesktopBootstrap | null;
  wsUrl: string;
  wsState: string;
  accountName?: string;
  accountId?: string;
  onAccountNameChange?: (name: string) => void;
  onBootstrapChange: (next: DesktopBootstrap) => void;
  onSwitchProfile: (profileId: string) => Promise<void>;
  showToast: (text: string) => void;
}

interface LocalGeneralPrefs {
  notificationsEnabled: boolean;
  openAtLogin: boolean;
  trayHoverCard: boolean;
  minimizeToTrayOnClose: boolean;
  preventAccidentalClickOnFocus: boolean;
}

const GENERAL_PREFS_STORAGE_KEY = 'rakko_general_prefs_v1';

function loadLocalGeneralPrefs(): LocalGeneralPrefs {
  try {
    const raw = window.localStorage.getItem(GENERAL_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalGeneralPrefs>;
      return {
        notificationsEnabled: parsed.notificationsEnabled ?? true,
        openAtLogin: parsed.openAtLogin ?? false,
        trayHoverCard: parsed.trayHoverCard ?? true,
        minimizeToTrayOnClose: parsed.minimizeToTrayOnClose ?? true,
        preventAccidentalClickOnFocus: parsed.preventAccidentalClickOnFocus ?? true,
      };
    }
  } catch {
    // Ignore storage errors
  }
  return {
    notificationsEnabled: true,
    openAtLogin: false,
    trayHoverCard: true,
    minimizeToTrayOnClose: true,
    preventAccidentalClickOnFocus: true,
  };
}

function saveLocalGeneralPrefs(prefs: LocalGeneralPrefs): void {
  try {
    window.localStorage.setItem(GENERAL_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors
  }
}

const BACKEND_LABELS: Record<string, string> = {
  dpapi: 'Windows DPAPI 原生加密',
  keychain: 'macOS Keychain 原生加密',
  libsecret: 'Linux Secret Service 加密',
  safe_storage: 'OS SafeStorage 原生加密',
  fallback_aes: '本地 AES-256-GCM 回退',
};

const NODE_MODE_LABELS: Record<string, string> = {
  bundled_slot: '受管内置 Node 隔离槽',
  electron_as_node: '内置受管 Node 24（Electron 隔离槽）',
  system_node: '宿主机 Node',
};

export function DesktopSettingsPanel({
  section,
  desktopBoot,
  wsUrl,
  wsState,
  accountName = 'Rakko · Solo',
  accountId = 'usr_solo_local',
  onAccountNameChange,
  onBootstrapChange,
  onSwitchProfile,
  showToast,
}: DesktopSettingsPanelProps) {
  const bridge = getDesktopBridge();
  const [busy, setBusy] = useState(false);
  const [localPrefs, setLocalPrefs] = useState<LocalGeneralPrefs>(() => loadLocalGeneralPrefs());
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(accountName);
  const [accountsModalOpen, setAccountsModalOpen] = useState(false);

  // Cloud profile creation draft (C1-03)
  const [addingCloud, setAddingCloud] = useState(false);
  const [cloudName, setCloudName] = useState('');
  const [cloudHttpUrl, setCloudHttpUrl] = useState('https://rakko.company.internal');
  const [cloudWsUrl, setCloudWsUrl] = useState('');
  const [cloudToken, setCloudToken] = useState('');
  const [cloudOrg, setCloudOrg] = useState('');
  const [cloudWsName, setCloudWsName] = useState('');
  const [probeRes, setProbeRes] = useState<DesktopProbeResult | null>(null);

  // Global hotkey & update checker (C1-02)
  const [hotkeyInput, setHotkeyInput] = useState(desktopBoot?.preferences.globalHotkey ?? 'Alt+Shift+R');
  const [manifestUrlInput, setManifestUrlInput] = useState(desktopBoot?.preferences.updateManifestUrl ?? '');
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);

  const profiles: ControlPlaneProfile[] = desktopBoot?.profiles ?? [
    {
      id: 'local_solo',
      kind: 'local_solo',
      name: '本机 Solo 工作区（浏览器连接）',
      wsUrl,
      httpBaseUrl: wsUrl.replace(/^ws/i, 'http').replace(/\/ws$/, ''),
      hasStoredCredential: true,
    },
  ];
  const activeProfileId = desktopBoot?.activeProfileId ?? 'local_solo';
  const prefs = desktopBoot?.preferences;
  const runtime = desktopBoot?.runtime;

  const refreshBootstrap = async () => {
    if (!bridge) return;
    const next = await bridge.getBootstrap();
    onBootstrapChange(next);
  };

  const handleTogglePref = async (patch: Record<string, unknown>, okMsg: string) => {
    if (!bridge) return;
    setBusy(true);
    try {
      const res = await bridge.updatePreferences(patch);
      if (desktopBoot) {
        onBootstrapChange({ ...desktopBoot, preferences: res.preferences });
      }
      if (!res.hotkeyRegistered && res.hotkeyError) {
        showToast(res.hotkeyError);
      } else {
        showToast(okMsg);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleProbeCloud = async () => {
    if (!bridge) return;
    setBusy(true);
    setProbeRes(null);
    try {
      const res = await bridge.probeControlPlane(cloudHttpUrl, cloudToken || undefined);
      setProbeRes(res);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCloudProfile = async () => {
    if (!bridge) return;
    if (!cloudName.trim() || !cloudHttpUrl.trim()) {
      showToast('请填写工作区名称与云端控制面地址');
      return;
    }
    setBusy(true);
    try {
      await bridge.saveCloudProfile({
        name: cloudName.trim(),
        httpBaseUrl: cloudHttpUrl.trim(),
        wsUrl: cloudWsUrl.trim(),
        ...(cloudToken.trim() ? { token: cloudToken.trim() } : {}),
        ...(cloudOrg.trim() ? { orgName: cloudOrg.trim() } : {}),
        ...(cloudWsName.trim() ? { workspaceName: cloudWsName.trim() } : {}),
        nodeRegistration: {
          enabled: false,
          shareMode: 'personal',
          nodeName: 'My Desktop Node',
          requireGuestSandbox: true,
        },
      });
      setAddingCloud(false);
      setCloudName('');
      setCloudWsUrl('');
      setCloudToken('');
      setProbeRes(null);
      await refreshBootstrap();
      showToast('已安全加密保存云端工作区连接');
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateNodeReg = async (
    profile: ControlPlaneProfile,
    patch: Partial<{ enabled: boolean; shareMode: LocalNodeShareMode; nodeName: string }>,
  ) => {
    if (!bridge) return;
    const cur = profile.nodeRegistration ?? {
      enabled: false,
      shareMode: 'personal' as const,
      nodeName: 'My Desktop Node',
      requireGuestSandbox: true,
    };
    const nextShareMode = patch.shareMode ?? cur.shareMode;
    setBusy(true);
    try {
      await bridge.updateLocalNodeRegistration(profile.id, {
        ...cur,
        ...patch,
        shareMode: nextShareMode,
        requireGuestSandbox: nextShareMode === 'member_shared' ? true : cur.requireGuestSandbox,
      });
      await refreshBootstrap();
      showToast(
        patch.enabled === false
          ? '已关闭本机云端节点注册'
          : `已更新本机节点共享策略（${nextShareMode === 'member_shared' ? '团队共享 · 强制访客沙箱' : '仅本人可用'}）`,
      );
    } finally {
      setBusy(false);
    }
  };

  if (section === 'shortcuts') {
    return (
      <div className="rk-rp-stack" style={{ gap: 16 }}>
        <div className="rk-settings-head">
          <div>
            <h1 className="rk-settings-page-title">键盘快捷键</h1>
            <p className="rk-settings-page-sub">配置系统级全局呼出快捷键与工作台常用快捷键。</p>
          </div>
        </div>

        <div className="rk-flat-card" style={{ gap: 12 }}>
          <div className="rk-approval-head">
            <div>
              <strong style={{ fontSize: 13.5 }}>全局呼出 / 隐藏主窗口</strong>
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
                在任意桌面应用内一键唤起 Rakko Mates（留空即禁用全局快捷键）。
              </div>
            </div>
            <span className="rk-pill font-mono">{bridge ? '桌面端已激活' : '仅桌面客户端可用'}</span>
          </div>
          <div className="rk-capsules">
            <input
              className="rk-field font-mono"
              style={{ maxWidth: 260 }}
              disabled={!bridge || busy}
              value={hotkeyInput}
              onChange={(e) => setHotkeyInput(e.target.value)}
              placeholder="例如 Alt+Shift+R 或 CommandOrControl+Shift+Space"
            />
            <button
              type="button"
              className="rk-btn-solid"
              disabled={!bridge || busy}
              onClick={() => void handleTogglePref({ globalHotkey: hotkeyInput }, '已更新全局快捷键')}
            >
              应用快捷键
            </button>
          </div>
        </div>

        <div className="rk-flat-card" style={{ gap: 8 }}>
          <strong style={{ fontSize: 13.5 }}>工作台内置快捷键</strong>
          {[
            ['Ctrl / Cmd + K', '打开全局命令面板（切换任务 / 流程 / 知识库 / FTS5 搜索）'],
            ['Ctrl / Cmd + D', '打开右侧代码变更审查（Git Diff）'],
            ['Ctrl / Cmd + `', '打开右侧交互式终端（PTY）'],
            ['Esc', '关闭当前弹窗、右键菜单或命令面板'],
          ].map(([keys, desc]) => (
            <div key={keys} className="rk-approval-head" style={{ padding: '4px 0' }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{desc}</span>
              <span className="rk-pill font-mono">{keys}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (section === 'about') {
    return (
      <div className="rk-rp-stack" style={{ gap: 16 }}>
        <div className="rk-settings-head">
          <div>
            <h1 className="rk-settings-page-title">关于 Rakko Mates</h1>
            <p className="rk-settings-page-sub">原生桌面壳、受管运行时槽位与签名版本更新检查。</p>
          </div>
        </div>

        <div className="rk-flat-card" style={{ gap: 10 }}>
          <div className="rk-approval-head">
            <strong style={{ fontSize: 14 }}>Rakko Mates Desktop</strong>
            <span className="rk-pill font-mono">v{runtime?.appVersion ?? '0.1.0-alpha.0'}</span>
          </div>
          <div className="rk-capsules" style={{ flexWrap: 'wrap' }}>
            <span className="rk-pill font-mono">形态：{bridge ? 'Electron 原生桌面端' : 'Web 浏览器'}</span>
            {runtime && <span className="rk-pill font-mono">Electron {runtime.electronVersion}</span>}
            {runtime && <span className="rk-pill font-mono">Node {runtime.nodeVersion}</span>}
            {runtime && (
              <span className="rk-pill font-mono">
                {runtime.platform}/{runtime.arch}
              </span>
            )}
            {runtime && (
              <span className="rk-pill-ok">{BACKEND_LABELS[runtime.credentialBackend] ?? runtime.credentialBackend}</span>
            )}
          </div>
        </div>

        <div className="rk-flat-card" style={{ gap: 10 }}>
          <strong style={{ fontSize: 13.5 }}>检查新版本（自动更新清单）</strong>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
            支持配置 HTTPS Release Manifest JSON 地址，自动比对 SemVer 并提供签名安装包下载入口（永不静默执行未签名二进制）。
          </div>
          <div className="rk-capsules">
            <input
              className="rk-field font-mono"
              style={{ flex: 1 }}
              disabled={!bridge || busy}
              placeholder="https://releases.rakko.dev/desktop/latest.json"
              value={manifestUrlInput}
              onChange={(e) => setManifestUrlInput(e.target.value)}
            />
            <button
              type="button"
              className="rk-btn-outline"
              disabled={!bridge || busy}
              onClick={() => void handleTogglePref({ updateManifestUrl: manifestUrlInput }, '已保存更新清单地址')}
            >
              保存地址
            </button>
            <button
              type="button"
              className="rk-btn-solid"
              disabled={!bridge || busy}
              onClick={() => {
                if (!bridge) return;
                setBusy(true);
                void bridge
                  .checkForUpdates(manifestUrlInput)
                  .then((res) => setUpdateStatus(res))
                  .finally(() => setBusy(false));
              }}
            >
              检查更新
            </button>
          </div>
          {updateStatus && (
            <div className="rk-approval-head" style={{ fontSize: 12.5 }}>
              <span>
                {updateStatus.error
                  ? `检查提示：${updateStatus.error}`
                  : updateStatus.updateAvailable
                    ? `发现新版本 v${updateStatus.latestVersion}（当前 v${updateStatus.currentVersion}）`
                    : `当前已是最新版本 v${updateStatus.currentVersion}`}
              </span>
              {updateStatus.updateAvailable && updateStatus.downloadUrl && bridge && (
                <button
                  type="button"
                  className="rk-btn-solid"
                  onClick={() => void bridge.openExternal(updateStatus.downloadUrl!)}
                >
                  前往下载签名包 ↗
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Default: section === 'general' (1:1 Redesigned Cindy General View — Strictly Account Card + 通知 + 应用行为)
  const effectiveNotifications = prefs ? prefs.notificationsEnabled : localPrefs.notificationsEnabled;
  const effectiveOpenAtLogin = prefs ? prefs.openAtLogin : localPrefs.openAtLogin;
  const effectiveMinimizeToTray = prefs ? prefs.minimizeToTrayOnClose : localPrefs.minimizeToTrayOnClose;
  const shortAccountId = accountId.length > 8 ? `...${accountId.slice(-4)}` : accountId;
  const avatarInitials = (accountName.trim().slice(0, 2) || 'RK').toUpperCase();

  const updateGeneralPref = async <K extends keyof LocalGeneralPrefs>(
    key: K,
    value: LocalGeneralPrefs[K],
    okMsg: string,
    desktopPatch?: Record<string, unknown>,
  ) => {
    const next = { ...localPrefs, [key]: value };
    setLocalPrefs(next);
    saveLocalGeneralPrefs(next);
    if (bridge && desktopPatch) {
      await handleTogglePref(desktopPatch, okMsg);
    } else {
      showToast(okMsg);
    }
  };

  const commitAccountName = () => {
    const trimmed = nameDraft.trim() || accountName;
    setEditingName(false);
    setNameDraft(trimmed);
    onAccountNameChange?.(trimmed);
    showToast(`已更新显示名称为「${trimmed}」`);
  };

  return (
    <div className="rk-st-gen-wrap">
      {/* Red Box 1: Account Profile Card */}
      <div className="rk-st-card rk-st-account-card">
        <div className="rk-st-account-left">
          <div className="rk-st-account-avatar">{avatarInitials}</div>
          <div className="rk-st-account-info">
            <div className="rk-st-account-name-row">
              {editingName ? (
                <input
                  className="rk-st-account-name-input"
                  autoFocus
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={commitAccountName}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitAccountName();
                    if (e.key === 'Escape') {
                      setNameDraft(accountName);
                      setEditingName(false);
                    }
                  }}
                />
              ) : (
                <>
                  <span className="rk-st-account-name">{accountName}</span>
                  <button
                    type="button"
                    className="rk-st-ghost-icon"
                    title="修改昵称"
                    aria-label="修改昵称"
                    onClick={() => {
                      setNameDraft(accountName);
                      setEditingName(true);
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                  </button>
                </>
              )}
            </div>
            <div className="rk-st-account-meta">
              <span className="rk-st-id-chip font-mono">
                <span>ID: {shortAccountId}</span>
                <button
                  type="button"
                  className="rk-st-ghost-icon sm"
                  title="复制用户 ID"
                  aria-label="复制用户 ID"
                  onClick={() => {
                    void navigator.clipboard?.writeText(accountId);
                    showToast(`已复制 ID：${accountId}`);
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </span>
              <button
                type="button"
                className="rk-st-link-btn"
                onClick={() => showToast('更换手机号将在接入云端团队账号后启用')}
              >
                更换手机号
              </button>
            </div>
          </div>
        </div>

        <div className="rk-st-account-right">
          <button
            type="button"
            className="rk-st-qr-btn"
            title="节点配对二维码"
            aria-label="节点配对二维码"
            onClick={() => showToast('多端与局域网节点配对二维码将在 Stage D 开放')}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="3" width="7" height="7" rx="1" />
              <rect x="3" y="14" width="7" height="7" rx="1" />
              <path d="M14 14h3v3h-3zM20 14v3h-1M14 20h3M20 20h.01" />
            </svg>
          </button>
          <div className="rk-st-account-btns">
            <button
              type="button"
              className="rk-st-account-pill"
              onClick={() => showToast('当前为本地 Solo 身份，会话与凭据均保存在本机')}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
              <span>退出登录</span>
            </button>
            <button
              type="button"
              className="rk-st-account-pill"
              onClick={() => {
                if (bridge) {
                  setAccountsModalOpen((v) => !v);
                } else {
                  showToast('多账号与云端团队工作区切换可在桌面客户端中启用');
                }
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="8.5" cy="7" r="4" />
                <line x1="20" y1="8" x2="20" y2="14" />
                <line x1="23" y1="11" x2="17" y2="11" />
              </svg>
              <span>登录更多账号</span>
            </button>
          </div>
        </div>
      </div>

      {/* Optional Desktop Cloud Accounts Drawer (only shown on demand in Electron desktop) */}
      {accountsModalOpen && bridge && (
        <div className="rk-st-card rk-st-cloud-panel">
          <div className="rk-approval-head">
            <div>
              <div className="rk-st-row-title">多工作区账号（本机 Solo ↔ 云端团队）</div>
              <div className="rk-st-row-desc">
                凭据由 {BACKEND_LABELS[runtime?.credentialBackend ?? 'dpapi'] ?? 'OS 原生密钥库'} 托管 · 当前状态：{wsState}
              </div>
            </div>
            <div className="rk-capsules">
              <button type="button" className="rk-mp-pill-btn" disabled={busy} onClick={() => setAddingCloud((v) => !v)}>
                {addingCloud ? '收起表单' : '+ 添加云端工作区'}
              </button>
              <button type="button" className="rk-st-ghost-icon" onClick={() => setAccountsModalOpen(false)}>
                ×
              </button>
            </div>
          </div>

          {addingCloud && (
            <div className="rk-mp-modal-box">
              <div className="rk-mp-adv-grid">
                <div className="rk-app-field">
                  <label>工作区名称</label>
                  <input className="rk-mp-modal-input inner" placeholder="如 研发团队云端" value={cloudName} onChange={(e) => setCloudName(e.target.value)} />
                </div>
                <div className="rk-app-field">
                  <label>组织名（可选）</label>
                  <input className="rk-mp-modal-input inner" placeholder="组织 / 团队名" value={cloudOrg} onChange={(e) => setCloudOrg(e.target.value)} />
                </div>
                <div className="rk-app-field">
                  <label>控制面 HTTP 地址</label>
                  <input className="rk-mp-modal-input inner font-mono" placeholder="https://..." value={cloudHttpUrl} onChange={(e) => setCloudHttpUrl(e.target.value)} />
                </div>
                <div className="rk-app-field">
                  <label>WebSocket 地址（可选）</label>
                  <input className="rk-mp-modal-input inner font-mono" placeholder="留空自动推导 /ws" value={cloudWsUrl} onChange={(e) => setCloudWsUrl(e.target.value)} />
                </div>
                <div className="rk-app-field">
                  <label>团队访问令牌</label>
                  <input type="password" className="rk-mp-modal-input inner font-mono" placeholder="DPAPI / Keychain 加密托管" value={cloudToken} onChange={(e) => setCloudToken(e.target.value)} />
                </div>
                <div className="rk-app-field">
                  <label>子工作区名（可选）</label>
                  <input className="rk-mp-modal-input inner" placeholder="可选" value={cloudWsName} onChange={(e) => setCloudWsName(e.target.value)} />
                </div>
              </div>
              <div className="rk-capsules">
                <button type="button" className="rk-mp-pill-btn" disabled={busy} onClick={() => void handleProbeCloud()}>
                  测试连通性
                </button>
                <button type="button" className="rk-mp-modal-save" style={{ height: 30, padding: '0 14px', fontSize: 12.5 }} disabled={busy} onClick={() => void handleSaveCloudProfile()}>
                  加密保存
                </button>
                {probeRes && (
                  <span className={probeRes.ok ? 'rk-pill-ok' : 'rk-pill-warn'}>
                    {probeRes.ok ? `连通正常 (${probeRes.latencyMs}ms)` : `不可达：${probeRes.error ?? `HTTP ${probeRes.statusCode}`}`}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="rk-app-list">
            {profiles.map((p) => {
              const isActive = p.id === activeProfileId;
              return (
                <div key={p.id} className="rk-sync-row">
                  <div className="rk-sync-main">
                    <div className="rk-sync-title">
                      <span>{p.name}</span>
                      <span className={isActive ? 'rk-pill-ok' : 'rk-pill'}>{isActive ? '当前使用中' : p.kind === 'local_solo' ? '本机 Solo' : '云端团队'}</span>
                    </div>
                    <div className="rk-sync-meta font-mono">{p.wsUrl}</div>
                  </div>
                  <div className="rk-sync-actions">
                    {!isActive && (
                      <button
                        type="button"
                        className="rk-mp-pill-btn"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void onSwitchProfile(p.id).finally(() => setBusy(false));
                        }}
                      >
                        切换
                      </button>
                    )}
                    {p.kind === 'cloud_team' && (
                      <>
                        <label className="rk-check-label">
                          <input
                            type="checkbox"
                            checked={Boolean(p.nodeRegistration?.enabled)}
                            disabled={busy}
                            onChange={(e) => void handleUpdateNodeReg(p, { enabled: e.target.checked })}
                          />
                          注册节点
                        </label>
                        {p.nodeRegistration?.enabled && (
                          <select
                            className="rk-select"
                            style={{ height: 28, fontSize: 12 }}
                            value={p.nodeRegistration.shareMode}
                            disabled={busy}
                            onChange={(e) =>
                              void handleUpdateNodeReg(p, { shareMode: e.target.value as LocalNodeShareMode })
                            }
                          >
                            <option value="personal">仅本人</option>
                            <option value="member_shared">团队共享</option>
                          </select>
                        )}
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          disabled={busy}
                          onClick={() => {
                            setBusy(true);
                            void bridge
                              .deleteProfile(p.id)
                              .then(() => refreshBootstrap())
                              .then(() => showToast(`已移除「${p.name}」`))
                              .finally(() => setBusy(false));
                          }}
                        >
                          删除
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Red Box 2A: 通知 */}
      <div className="rk-st-sec-group">
        <div className="rk-st-sec-label">通知</div>
        <div className="rk-st-card rk-st-row-card">
          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">系统通知</div>
              <div className="rk-st-row-desc">
                任务完成、出错或需要回复时提醒。普通任务仅在窗口处于后台时通知；开启任务胶囊或在灵动岛显示任务时，改由它们提醒；只开灵动岛时，出错仍发系统通知。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={effectiveNotifications}
              aria-label="系统通知"
              disabled={busy}
              className={`rk-cindy-switch${effectiveNotifications ? ' on' : ''}`}
              onClick={() =>
                void updateGeneralPref(
                  'notificationsEnabled',
                  !effectiveNotifications,
                  `系统通知已${!effectiveNotifications ? '开启' : '关闭'}`,
                  { notificationsEnabled: !effectiveNotifications },
                )
              }
            />
          </div>
        </div>
      </div>

      {/* Red Box 2B: 应用行为 */}
      <div className="rk-st-sec-group">
        <div className="rk-st-sec-label">应用行为</div>
        <div className="rk-st-card rk-st-row-card">
          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">自动启动</div>
              <div className="rk-st-row-desc">登录电脑后打开 Rakko，默认关闭</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={effectiveOpenAtLogin}
              aria-label="自动启动"
              disabled={busy}
              className={`rk-cindy-switch${effectiveOpenAtLogin ? ' on' : ''}`}
              onClick={() =>
                void updateGeneralPref(
                  'openAtLogin',
                  !effectiveOpenAtLogin,
                  `自动启动已${!effectiveOpenAtLogin ? '开启' : '关闭'}`,
                  { openAtLogin: !effectiveOpenAtLogin },
                )
              }
            />
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">托盘悬浮卡片</div>
              <div className="rk-st-row-desc">鼠标停在 Rakko 托盘图标上时，显示剩余配额和未读任务。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={localPrefs.trayHoverCard}
              aria-label="托盘悬浮卡片"
              disabled={busy}
              className={`rk-cindy-switch${localPrefs.trayHoverCard ? ' on' : ''}`}
              onClick={() =>
                void updateGeneralPref(
                  'trayHoverCard',
                  !localPrefs.trayHoverCard,
                  `托盘悬浮卡片已${!localPrefs.trayHoverCard ? '开启' : '关闭'}`,
                )
              }
            />
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">关闭主窗口时</div>
              <div className="rk-st-row-desc">每次关闭都按此设置执行。未设置时，首次关闭会询问；可随时在这里修改</div>
            </div>
            <div
              className="rk-st-seg"
              role="radiogroup"
              aria-label="关闭主窗口时"
              data-active-index={effectiveMinimizeToTray ? '0' : '1'}
            >
              <span className="rk-st-seg-thumb" aria-hidden="true" />
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMinimizeToTray}
                className={`rk-st-seg-btn${effectiveMinimizeToTray ? ' active' : ''}`}
                disabled={busy}
                onClick={() =>
                  void updateGeneralPref('minimizeToTrayOnClose', true, '关闭主窗口时：收起到托盘', {
                    minimizeToTrayOnClose: true,
                  })
                }
              >
                收起到托盘
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!effectiveMinimizeToTray}
                className={`rk-st-seg-btn${!effectiveMinimizeToTray ? ' active' : ''}`}
                disabled={busy}
                onClick={() =>
                  void updateGeneralPref('minimizeToTrayOnClose', false, '关闭主窗口时：退出 Rakko', {
                    minimizeToTrayOnClose: false,
                  })
                }
              >
                退出 Rakko
              </button>
            </div>
          </div>

          <div className="rk-st-row">
            <div className="rk-st-row-text">
              <div className="rk-st-row-title">切回时防误触</div>
              <div className="rk-st-row-desc">左键点回后台窗口时，只唤起窗口。关闭后会同时操作点击位置，可能误触。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={localPrefs.preventAccidentalClickOnFocus}
              aria-label="切回时防误触"
              disabled={busy}
              className={`rk-cindy-switch${localPrefs.preventAccidentalClickOnFocus ? ' on' : ''}`}
              onClick={() =>
                void updateGeneralPref(
                  'preventAccidentalClickOnFocus',
                  !localPrefs.preventAccidentalClickOnFocus,
                  `切回时防误触已${!localPrefs.preventAccidentalClickOnFocus ? '开启' : '关闭'}`,
                )
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
