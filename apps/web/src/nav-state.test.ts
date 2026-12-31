import { describe, expect, it } from 'vitest';
import {
  NAV_STATE_STORAGE_KEY,
  loadPersistedNavState,
  reconcileRestoredNavState,
  savePersistedNavState,
} from './nav-state.js';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('nav-state persistence', () => {
  it('round-trips mainView, activeSessionId, activeProjectId, and expandedProjectIds', () => {
    const store = createMemoryStorage();
    savePersistedNavState(
      {
        mainView: 'project_wiki',
        activeSessionId: 'ses_123',
        activeProjectId: 'prj_456',
        expandedProjectIds: { prj_456: true, prj_old: false },
      },
      store,
    );

    expect(loadPersistedNavState(store)).toEqual({
      mainView: 'project_wiki',
      activeSessionId: 'ses_123',
      activeProjectId: 'prj_456',
      expandedProjectIds: { prj_456: true },
    });
  });

  it('sanitizes corrupt or invalid persisted data cleanly', () => {
    const store = createMemoryStorage();
    store.setItem(NAV_STATE_STORAGE_KEY, '{not-json');
    expect(loadPersistedNavState(store)).toEqual({
      mainView: 'session',
      activeSessionId: '',
      activeProjectId: '',
      expandedProjectIds: {},
    });

    store.setItem(
      NAV_STATE_STORAGE_KEY,
      JSON.stringify({ mainView: 'evil_view', activeSessionId: 42, activeProjectId: ' prj_1 ', expandedProjectIds: null }),
    );
    expect(loadPersistedNavState(store)).toEqual({
      mainView: 'session',
      activeSessionId: '',
      activeProjectId: 'prj_1',
      expandedProjectIds: {},
    });
  });

  it('reconciles restored IDs against live sessions/projects and clears deleted or archived items', () => {
    const liveSessions = [
      { id: 'ses_live', projectId: 'prj_live' },
      { id: 'ses_arch', projectId: 'prj_live', archivedAtMs: 12345 },
    ];
    const liveProjects = [{ id: 'prj_live' }, { id: 'prj_arch', archivedAtMs: 12345 }];

    // Valid session derives parent project when projectId was empty
    expect(reconcileRestoredNavState({ activeSessionId: 'ses_live', activeProjectId: '' }, liveSessions, liveProjects)).toEqual({
      activeSessionId: 'ses_live',
      activeProjectId: 'prj_live',
    });

    // Valid project without session keeps project selected
    expect(reconcileRestoredNavState({ activeSessionId: '', activeProjectId: 'prj_live' }, liveSessions, liveProjects)).toEqual({
      activeSessionId: '',
      activeProjectId: 'prj_live',
    });

    // Archived or deleted IDs are cleared cleanly
    expect(
      reconcileRestoredNavState({ activeSessionId: 'ses_arch', activeProjectId: 'prj_arch' }, liveSessions, liveProjects),
    ).toEqual({
      activeSessionId: '',
      activeProjectId: '',
    });
  });
});
