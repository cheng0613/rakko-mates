import { describe, expect, it } from 'vitest';
import type { OrcaWorkerRecord } from '@rakko/contracts';
import {
  UI_ORCA_MANIFEST,
  formatWorkerStatusLabel,
  sortWorkersForRail,
  summarizeWorkerFeed,
} from './index.js';

function makeWorker(overrides: Partial<OrcaWorkerRecord> & { id: string }): OrcaWorkerRecord {
  return {
    teamId: 'otm_1',
    workspaceId: 'ws_1',
    sessionId: `ses_${overrides.id}`,
    role: 'developer',
    label: overrides.id,
    harness: 'pi',
    modelGroup: 'standard',
    permissionMode: 'workspace-write',
    executionNodeId: 'local',
    worktreeMode: 'isolated_worktree',
    workingDir: '/tmp/repo',
    status: 'idle',
    activeDispatchEpoch: 1,
    reportFulfilled: false,
    queuePaused: false,
    pendingQueueCount: 0,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides,
  };
}

describe('@rakko/ui-orca (B1-02 · SVC-08)', () => {
  it('exports an autonomous ModuleUiManifest with zero cross-UI imports', () => {
    expect(UI_ORCA_MANIFEST.moduleId).toBe('ui-orca');
    expect(UI_ORCA_MANIFEST.routes.map((r) => r.path)).toEqual(['/orca', '/orca/:teamId']);
    expect(UI_ORCA_MANIFEST.rightSidebarTabs?.map((t) => t.id)).toEqual(['orca']);
    expect(UI_ORCA_MANIFEST.inboxProviders?.[0]?.sourceId).toBe('orca-worker-attention');
  });

  it('sorts worker rail with focused/errored/running first and archived last', () => {
    const sorted = sortWorkersForRail(
      [
        makeWorker({ id: 'w_arch', status: 'archived', createdAtMs: 1 }),
        makeWorker({ id: 'w_idle', status: 'idle', createdAtMs: 2 }),
        makeWorker({ id: 'w_err', status: 'error', createdAtMs: 3 }),
        makeWorker({ id: 'w_run', status: 'running', createdAtMs: 4 }),
      ],
      'w_idle',
    );
    expect(sorted.map((w) => w.id)).toEqual(['w_idle', 'w_err', 'w_run', 'w_arch']);
    expect(formatWorkerStatusLabel('running')).toBe('运行中');
    expect(formatWorkerStatusLabel('error')).toBe('异常');
  });

  it('summarizes canonical worker session stream events into readable feed entries', () => {
    const items = summarizeWorkerFeed([
      { subscriptionId: 'sub_1', topic: 'session.event.appended', seq: 1, data: { role: 'user', prompt: 'Fix auth' } },
      { subscriptionId: 'sub_1', topic: 'tool.call.started', seq: 2, data: { toolName: 'read_file' } },
      { subscriptionId: 'sub_1', topic: 'session.event.appended', seq: 3, data: { role: 'assistant', text: 'Done!' } },
    ]);
    expect(items.map((i) => i.role)).toEqual(['user', 'tool', 'assistant']);
    expect(items[1]?.text).toContain('read_file');
  });
});
