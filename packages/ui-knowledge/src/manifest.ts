import type { ModuleUiManifest } from '@rakko/ui-host-sdk';

export const UI_KNOWLEDGE_MANIFEST: ModuleUiManifest = {
  moduleId: 'ui-knowledge',
  navEntries: [{ id: 'knowledge', label: '知识库', path: '/knowledge', order: 5 }],
  routes: [
    { path: '/knowledge', title: '知识库 · LLM Wiki 与关系图谱' },
    { path: '/knowledge/:projectId', title: '项目知识库工作台' },
  ],
  inboxProviders: [],
};
