import { useCallback, useEffect, useState } from 'react';
import type { HostedAppInstallSummary, HostedAppReleaseSummary, HostedAppSummary } from '@rakko/contracts';
import type { AppRpcInvoker } from './AppHostingWorkbench.js';
import { HostedAppFrame } from './HostedAppFrame.js';

export interface HostedAppSidePanelRunnerProps {
  connected: boolean;
  theme: 'light' | 'dark';
  sandboxOrigin: string;
  appId: string;
  invokeRpc: AppRpcInvoker;
  onOpenMarketManage?: (appId: string) => void;
  onOpenFiles?: () => void;
}

/**
 * Cindy-style Right Side Panel host for running a sandboxed micro-app alongside the main chat.
 * Renders the isolated origin toolbar (reload, origin/version pill, source, share) + HostedAppFrame.
 */
export function HostedAppSidePanelRunner({
  connected,
  theme,
  sandboxOrigin,
  appId,
  invokeRpc,
  onOpenMarketManage,
  onOpenFiles,
}: HostedAppSidePanelRunnerProps) {
  const [app, setApp] = useState<HostedAppSummary | null>(null);
  const [install, setInstall] = useState<HostedAppInstallSummary | null>(null);
  const [release, setRelease] = useState<HostedAppReleaseSummary | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!connected || !appId) return;
    setError('');
    try {
      const [apps, installs, releases] = await Promise.all([
        invokeRpc<HostedAppSummary[]>('app-hosting.listApps'),
        invokeRpc<HostedAppInstallSummary[]>('app-hosting.listInstalls'),
        invokeRpc<HostedAppReleaseSummary[]>('app-hosting.listReleases', { appId }),
      ]);
      const foundApp = apps.find((a) => a.id === appId) ?? null;
      const foundInstall = installs.find((i) => i.appId === appId) ?? null;
      const foundRelease = foundInstall
        ? releases.find((r) => r.version === foundInstall.installedVersion) ?? releases[0] ?? null
        : releases[0] ?? null;
      setApp(foundApp);
      setInstall(foundInstall);
      setRelease(foundRelease);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [connected, appId, invokeRpc]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return <div className="rk-notice rk-notice-error">{error}</div>;
  }

  if (!app || !install || !release || !sandboxOrigin) {
    return (
      <div className="rk-rp-app-empty">
        <div className="rk-section-label">正在加载托管微应用沙箱…</div>
      </div>
    );
  }

  const channel = install.channelFollow || 'stable';
  const originLabel = `${sandboxOrigin.replace(/\/+$/, '')}/app/${app.slug} · v${release.version}`;

  return (
    <div className="rk-rp-app-shell">
      <div className="rk-rp-app-toolbar">
        <button
          type="button"
          className="rk-icon-btn"
          title="热刷新隔离沙箱"
          onClick={() => {
            setReloadNonce((n) => n + 1);
            void load();
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
            <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
            <path d="M21 3v5h-5" />
          </svg>
        </button>

        <div className="rk-rp-app-url font-mono" title={originLabel}>
          <span className="rk-dot" data-state={channel === 'stable' ? 'connected' : 'reconnecting'} />
          <span className="rk-truncate">{originLabel}</span>
        </div>

        {onOpenFiles && (
          <button type="button" className="rk-icon-btn" title="查看工作区源码" onClick={onOpenFiles}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          </button>
        )}
        {onOpenMarketManage && (
          <button
            type="button"
            className="rk-icon-btn"
            title="版本管理与独立分享链接"
            onClick={() => onOpenMarketManage(app.id)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <circle cx="18" cy="5" r="3" />
              <circle cx="6" cy="12" r="3" />
              <circle cx="18" cy="19" r="3" />
              <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
              <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
            </svg>
          </button>
        )}
      </div>

      <div className="rk-rp-app-frame-host">
        {app.status === 'suspended' ? (
          <div className="rk-rp-app-empty">
            <div className="rk-card-title">「{app.name}」当前已暂停</div>
            <p className="rk-muted-sm">
              该托管应用已被管理员或机主暂停（APP-08 令牌已吊销），隔离沙箱不会加载其前端代码或允许能力调用。
            </p>
            {onOpenMarketManage && (
              <button
                type="button"
                className="rk-btn rk-btn-primary"
                onClick={() => onOpenMarketManage(app.id)}
              >
                前往应用托管管理
              </button>
            )}
          </div>
        ) : (
          <HostedAppFrame
            key={`${release.id}-${reloadNonce}`}
            sandboxOrigin={sandboxOrigin}
            appId={app.id}
            releaseId={release.id}
            appVersion={release.version}
            surface="sidebar"
            theme={theme}
            approvedCapabilities={install.approvedCapabilities}
            title={app.name}
            onBridgeInvoke={(method, payload) =>
              invokeRpc('app-hosting.bridgeInvoke', {
                appId: app.id,
                releaseId: release.id,
                surface: 'sidebar',
                method,
                payload,
              })
            }
          />
        )}
      </div>
    </div>
  );
}
