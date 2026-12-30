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
  onBootstrapChange: (next: DesktopBootstrap) => void;
  onSwitchProfile: (profileId: string) => Promise<void>;
  showToast: (text: string) => void;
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
  onBootstrapChange,
  onSwitchProfile,
  showToast,
}: DesktopSettingsPanelProps) {
  const bridge = getDesktopBridge();
  const [busy, setBusy] = useState(false);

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

  // Default: section === 'general' (Dual-Mode Switcher + Native Desktop Integration + Managed Runtime)
  return (
    <div className="rk-rp-stack" style={{ gap: 16 }}>
      <div className="rk-settings-head">
        <div>
          <h1 className="rk-settings-page-title">通用与双模工作区</h1>
          <p className="rk-settings-page-sub">
            无缝切换「本机 Solo 工作区」与「云端团队工作区」，管理受管 Node + Pi 运行槽与桌面原生集成。
          </p>
        </div>
        {bridge && (
          <button
            type="button"
            className="rk-btn-solid"
            disabled={busy}
            onClick={() => setAddingCloud((v) => !v)}
          >
            {addingCloud ? '收起表单' : '+ 添加云端团队工作区'}
          </button>
        )}
      </div>

      {/* 1. Local Solo <-> Cloud Team Dual-Mode Switcher (C1-03) */}
      <div className="rk-flat-card" style={{ gap: 12 }}>
        <div className="rk-approval-head">
          <div>
            <strong style={{ fontSize: 13.5 }}>Local Solo ↔ Cloud Team 双模切换器</strong>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
              本机与云端凭据全部由 {BACKEND_LABELS[runtime?.credentialBackend ?? 'dpapi'] ?? 'OS 加密库'} 托管，绝不落盘明文或拼入 URL。
            </div>
          </div>
          <span className={wsState === 'connected' ? 'rk-pill-ok' : 'rk-pill-warn'}>
            {wsState === 'connected' ? '当前已连接' : wsState}
          </span>
        </div>

        {addingCloud && bridge && (
          <div className="rk-flat-card" style={{ gap: 10, background: 'var(--surface-subtle)' }}>
            <strong style={{ fontSize: 12.5 }}>连接公司云端团队控制面</strong>
            <div className="rk-form-row">
              <input
                className="rk-field"
                style={{ flex: 1 }}
                placeholder="工作区名称（如 研发团队云端）"
                value={cloudName}
                onChange={(e) => setCloudName(e.target.value)}
              />
              <input
                className="rk-field"
                style={{ flex: 1 }}
                placeholder="组织 / 团队名（可选）"
                value={cloudOrg}
                onChange={(e) => setCloudOrg(e.target.value)}
              />
            </div>
            <div className="rk-form-row">
              <input
                className="rk-field font-mono"
                style={{ flex: 1 }}
                placeholder="控制面 HTTP 地址（https://...）"
                value={cloudHttpUrl}
                onChange={(e) => setCloudHttpUrl(e.target.value)}
              />
              <input
                className="rk-field font-mono"
                style={{ flex: 1 }}
                placeholder="WebSocket 地址（留空自动推导 /ws）"
                value={cloudWsUrl}
                onChange={(e) => setCloudWsUrl(e.target.value)}
              />
            </div>
            <div className="rk-form-row">
              <input
                type="password"
                className="rk-field font-mono"
                style={{ flex: 2 }}
                placeholder="团队访问令牌（经 DPAPI / Keychain 加密托管）"
                value={cloudToken}
                onChange={(e) => setCloudToken(e.target.value)}
              />
              <input
                className="rk-field"
                style={{ flex: 1 }}
                placeholder="子工作区名（可选）"
                value={cloudWsName}
                onChange={(e) => setCloudWsName(e.target.value)}
              />
            </div>
            <div className="rk-capsules">
              <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleProbeCloud()}>
                测试连通性 (/healthz)
              </button>
              <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveCloudProfile()}>
                加密保存云端工作区
              </button>
              {probeRes && (
                <span className={probeRes.ok ? 'rk-pill-ok' : 'rk-pill-warn'}>
                  {probeRes.ok
                    ? `连通正常 (${probeRes.latencyMs}ms${probeRes.mode ? ` · ${probeRes.mode}` : ''})`
                    : `不可达：${probeRes.error ?? `HTTP ${probeRes.statusCode}`}`}
                </span>
              )}
            </div>
          </div>
        )}

        <div className="rk-rp-stack" style={{ gap: 10 }}>
          {profiles.map((p) => {
            const isActive = p.id === activeProfileId;
            return (
              <div key={p.id} className="rk-flat-card" style={{ gap: 8, padding: 12 }}>
                <div className="rk-approval-head">
                  <div className="rk-capsules">
                    <strong style={{ fontSize: 13 }}>{p.name}</strong>
                    <span className={p.kind === 'local_solo' ? 'rk-pill' : 'rk-pill-ok'}>
                      {p.kind === 'local_solo' ? '本机 Solo' : '云端团队'}
                    </span>
                    {isActive && <span className="rk-pill-ok">当前使用中</span>}
                    {p.hasStoredCredential && <span className="rk-pill font-mono">Vault 已加密</span>}
                  </div>
                  <div className="rk-capsules">
                    {!isActive && bridge && (
                      <button
                        type="button"
                        className="rk-btn-solid"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void onSwitchProfile(p.id).finally(() => setBusy(false));
                        }}
                      >
                        一键切换
                      </button>
                    )}
                    {p.kind === 'cloud_team' && bridge && (
                      <button
                        type="button"
                        className="rk-btn-ghost-sm"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void bridge
                            .deleteProfile(p.id)
                            .then(() => refreshBootstrap())
                            .then(() => showToast(`已移除云端配置「${p.name}」`))
                            .finally(() => setBusy(false));
                        }}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
                <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                  {p.wsUrl}
                  {p.orgName ? ` · 组织: ${p.orgName}` : ''}
                  {p.workspaceName ? ` · 工作区: ${p.workspaceName}` : ''}
                </div>

                {/* Local machine execution node registration when connecting to Cloud Team (C1-03) */}
                {p.kind === 'cloud_team' && bridge && (
                  <div
                    style={{
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 8,
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <label className="rk-capsules" style={{ cursor: 'pointer', fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={Boolean(p.nodeRegistration?.enabled)}
                        disabled={busy}
                        onChange={(e) => void handleUpdateNodeReg(p, { enabled: e.target.checked })}
                      />
                      <span>连入云端时将本机注册为执行节点</span>
                      {p.nodeRegistration?.registeredNodeId && (
                        <span className="rk-pill font-mono">{p.nodeRegistration.registeredNodeId}</span>
                      )}
                    </label>
                    {p.nodeRegistration?.enabled && (
                      <div className="rk-capsules">
                        <select
                          className="rk-field"
                          style={{ width: 'auto', fontSize: 12 }}
                          value={p.nodeRegistration.shareMode}
                          disabled={busy}
                          onChange={(e) =>
                            void handleUpdateNodeReg(p, { shareMode: e.target.value as LocalNodeShareMode })
                          }
                        >
                          <option value="personal">personal（仅我可用 · 默认）</option>
                          <option value="member_shared">member_shared（团队共享 · 强制访客沙箱）</option>
                        </select>
                        {p.nodeRegistration.shareMode === 'member_shared' && (
                          <span className="rk-pill-warn">已强锁访客目录隔离</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. Native Desktop System Integration & Managed Node+Pi Runtime Slot (C1-01 / C1-02) */}
      <div className="rk-flat-card" style={{ gap: 12 }}>
        <div className="rk-approval-head">
          <div>
            <strong style={{ fontSize: 13.5 }}>原生桌面集成与受管运行时隔离槽</strong>
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
              {bridge
                ? '受管 Node + Pi 运行在独立隔离槽内，支持托盘保活、系统通知直达与单实例守护。'
                : '当前运行在普通 Web 浏览器中；使用 pnpm desktop 启动原生桌面客户端后可启用系统托盘、DPAPI/Keychain 与原生目录选择。'}
            </div>
          </div>
          {bridge && (
            <button
              type="button"
              className="rk-btn-outline"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void bridge
                  .restartLocalDaemon()
                  .then((next) => {
                    onBootstrapChange(next);
                    showToast(`已重启受管本机引擎 (端口 ${next.runtime.daemonPort})`);
                  })
                  .finally(() => setBusy(false));
              }}
            >
              重启本机引擎
            </button>
          )}
        </div>

        {runtime && (
          <div className="rk-capsules" style={{ flexWrap: 'wrap' }}>
            <span className={runtime.daemonStatus === 'running' ? 'rk-pill-ok' : 'rk-pill-warn'}>
              本机引擎：{runtime.daemonStatus} (127.0.0.1:{runtime.daemonPort})
            </span>
            <span className="rk-pill font-mono">{NODE_MODE_LABELS[runtime.nodeRuntimeMode] ?? runtime.nodeRuntimeMode}</span>
            <span className={runtime.piInstalled ? 'rk-pill-ok' : 'rk-pill-warn'}>
              受管 Pi 隔离槽：{runtime.piInstalled ? '已就绪' : '按需初始化'}
            </span>
            <span className="rk-pill font-mono">
              凭据库：{BACKEND_LABELS[runtime.credentialBackend] ?? runtime.credentialBackend}
            </span>
          </div>
        )}

        {bridge && prefs && (
          <div className="rk-rp-stack" style={{ gap: 8 }}>
            <label className="rk-approval-head" style={{ cursor: 'pointer' }}>
              <span style={{ fontSize: 12.5 }}>开机自动启动 Rakko Mates</span>
              <input
                type="checkbox"
                checked={prefs.openAtLogin}
                disabled={busy}
                onChange={(e) => void handleTogglePref({ openAtLogin: e.target.checked }, '已更新开机自启设置')}
              />
            </label>
            <label className="rk-approval-head" style={{ cursor: 'pointer' }}>
              <span style={{ fontSize: 12.5 }}>关闭主窗口时最小化至系统托盘（保持 SOP 与定时任务后台运行）</span>
              <input
                type="checkbox"
                checked={prefs.minimizeToTrayOnClose}
                disabled={busy}
                onChange={(e) =>
                  void handleTogglePref({ minimizeToTrayOnClose: e.target.checked }, '已更新托盘常驻策略')
                }
              />
            </label>
            <label className="rk-approval-head" style={{ cursor: 'pointer' }}>
              <span style={{ fontSize: 12.5 }}>启用 OS 原生通知（高危权限审批、Human Gate 与任务完成点击直达）</span>
              <input
                type="checkbox"
                checked={prefs.notificationsEnabled}
                disabled={busy}
                onChange={(e) =>
                  void handleTogglePref({ notificationsEnabled: e.target.checked }, '已更新原生通知开关')
                }
              />
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
