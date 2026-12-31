import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_SETTINGS_TEAM_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-settings-team',
  navEntries: [{ id: 'settings', label: '设置与团队', path: '/settings', order: 7 }],
  routes: [
    { path: '/settings', title: '系统设置 · 模型供应商与存储空间' },
    { path: '/settings/:section', title: '系统设置分区' },
  ],
  inboxProviders: [],
};
