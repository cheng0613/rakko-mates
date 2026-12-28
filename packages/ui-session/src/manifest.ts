import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_SESSION_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-session',
  navEntries: [
    { id: 'tasks', label: '任务工作台', path: '/tasks/new', order: 1 },
  ],
  routes: [
    { path: '/tasks/new', title: '新建任务' },
    { path: '/tasks/:sessionId', title: '单任务会话' },
  ],
  rightSidebarTabs: [
    { id: 'diff', label: 'Diff / 文件' },
    { id: 'terminal', label: '终端' },
  ],
  chatCardRenderers: [
    { cardKind: 'approval' },
    { cardKind: 'async-question' },
  ],
};
