import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_APP_HOSTING_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-app-hosting',
  navEntries: [
    { id: 'apps', label: '应用托管', path: '/apps', order: 2 },
  ],
  routes: [
    { path: '/apps', title: '应用托管与市场' },
    { path: '/apps/:slug', title: '托管微应用视图' },
  ],
  chatCardRenderers: [
    { cardKind: 'hosted-app-card' },
  ],
  inboxProviders: [
    { sourceId: 'app-permission-reapproval', listItems: async () => [] },
  ],
};
