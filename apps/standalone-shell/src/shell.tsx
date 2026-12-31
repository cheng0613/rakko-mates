import { useMemo, useState } from 'react';
import type { HostThemeMode } from '@rakko/ui-host-sdk';
import { createStandaloneBridge } from './bridge.js';
import type { StandaloneModuleEntry } from './standalone.config.js';

export interface StandaloneShellProps {
  entry: StandaloneModuleEntry;
  serviceBaseUrl?: string;
  initialConnected?: boolean;
}

/**
 * Minimal standalone application shell (UX-08 / SVC-08).
 * Zero dependency on `apps/web`: renders a single autonomous `packages/ui-*` module via its `ModuleUiManifest`.
 */
export function StandaloneShell({ entry, serviceBaseUrl, initialConnected }: StandaloneShellProps) {
  const [theme, setTheme] = useState<HostThemeMode>('light');
  const resolvedServiceUrl =
    serviceBaseUrl ??
    (typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('serviceUrl') ?? `http://127.0.0.1:${entry.defaultServicePort}`
      : `http://127.0.0.1:${entry.defaultServicePort}`);

  const bridge = useMemo(
    () =>
      createStandaloneBridge({
        defaultService: entry.serviceName,
        serviceBaseUrl: resolvedServiceUrl,
        initialTheme: theme,
        onThemeChange: setTheme,
      }),
    [entry.serviceName, resolvedServiceUrl, theme],
  );

  const primaryTitle = entry.manifest.routes[0]?.title ?? entry.title;

  return (
    <div className="rk-standalone-shell" data-standalone-module={entry.moduleId} data-theme={theme}>
      <header className="rk-standalone-topbar">
        <div className="rk-standalone-brand">
          <span>{primaryTitle}</span>
          <span className="rk-standalone-badge">{entry.manifest.moduleId}</span>
          <span className="rk-standalone-badge">{entry.serviceName}</span>
        </div>
        <div className="rk-standalone-actions">
          <button
            type="button"
            className="rk-standalone-btn"
            onClick={() => bridge.setTheme(theme === 'light' ? 'dark' : 'light')}
          >
            {theme === 'light' ? '深色' : '浅色'}
          </button>
        </div>
      </header>
      <main className="rk-standalone-stage">
        <entry.Component bridge={bridge} connected={initialConnected ?? Boolean(resolvedServiceUrl)} />
      </main>
    </div>
  );
}
