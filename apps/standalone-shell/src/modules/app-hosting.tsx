import { useCallback } from 'react';
import { AppHostingWorkbench, UI_APP_HOSTING_MANIFEST } from '@rakko/ui-app-hosting';
import type { HostShellBridge } from '@rakko/ui-host-sdk';

function StandaloneAppHostingModule({ bridge, connected }: { bridge: HostShellBridge; connected: boolean }) {
  const invokeRpc = useCallback(
    <T = unknown>(method: string, params?: unknown) => bridge.rpcCall<T>(method, params),
    [bridge],
  );

  return (
    <AppHostingWorkbench
      connected={connected}
      theme={bridge.getTheme()}
      sandboxOrigin={typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3742'}
      invokeRpc={invokeRpc}
    />
  );
}

export const standaloneModule = {
  moduleId: 'app-hosting' as const,
  title: 'Rakko App Hosting · 独立托管台',
  serviceName: 'app-hosting' as const,
  defaultServicePort: 3758,
  manifest: UI_APP_HOSTING_MANIFEST,
  Component: StandaloneAppHostingModule,
};
