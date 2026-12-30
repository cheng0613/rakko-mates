import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_ORCA_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-orca',
  navEntries: [
    { id: 'orca', label: 'Orca 协同', path: '/orca', order: 3 },
  ],
  routes: [
    { path: '/orca', title: 'Orca 多 Agent 协同' },
    { path: '/orca/:teamId', title: 'Orca 协同分屏' },
  ],
  rightSidebarTabs: [
    { id: 'orca', label: 'Orca 协同' },
  ],
  inboxProviders: [
    { sourceId: 'orca-worker-attention', listItems: async () => [] },
  ],
};
