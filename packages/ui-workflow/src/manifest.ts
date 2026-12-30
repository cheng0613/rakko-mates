import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_WORKFLOW_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-workflow',
  navEntries: [
    { id: 'mates', label: '伙伴', path: '/mates', order: 2 },
    { id: 'workflows', label: '流程', path: '/workflows', order: 3 },
    { id: 'schedules', label: '定时任务', path: '/schedules', order: 4 },
  ],
  routes: [
    { path: '/mates', title: '伙伴与协作班底' },
    { path: '/workflows', title: '流程列表与运行记录' },
    { path: '/workflows/:slug', title: '流程可视化画布' },
    { path: '/workflows/runs/:runId', title: '流程运行追踪' },
    { path: '/schedules', title: '定时任务与触发历史' },
  ],
  inboxProviders: [
    { sourceId: 'workflow-human-gate', listItems: async () => [] },
  ],
};
