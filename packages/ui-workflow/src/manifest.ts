import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_WORKFLOW_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-workflow',
  navEntries: [
    { id: 'workflows', label: 'SOP 编排', path: '/workflows', order: 2 },
  ],
  routes: [
    { path: '/workflows', title: 'SOP 编排与数字伙伴' },
    { path: '/workflows/:slug', title: 'SOP 可视化画布' },
    { path: '/workflows/runs/:runId', title: 'SOP 运行追踪' },
  ],
  inboxProviders: [
    { sourceId: 'workflow-human-gate', listItems: async () => [] },
  ],
};
