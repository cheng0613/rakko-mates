export type MainViewKind = 'session' | 'mates' | 'flows' | 'schedules' | 'project_wiki' | 'apps' | 'settings';

const VALID_MAIN_VIEWS: ReadonlySet<string> = new Set<MainViewKind>([
  'session',
  'mates',
  'flows',
  'schedules',
  'project_wiki',
  'apps',
  'settings',
]);

export const NAV_STATE_STORAGE_KEY = 'rakko_nav_state_v1';

export interface PersistedNavState {
  mainView: MainViewKind;
  activeSessionId: string;
  activeProjectId: string;
  expandedProjectIds: Record<string, boolean>;
}

const DEFAULT_NAV_STATE: PersistedNavState = {
  mainView: 'session',
  activeSessionId: '',
  activeProjectId: '',
  expandedProjectIds: {},
};

export function loadPersistedNavState(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof window !== 'undefined' ? window.localStorage : null,
): PersistedNavState {
  if (!storage) return { ...DEFAULT_NAV_STATE, expandedProjectIds: {} };
  try {
    const raw = storage.getItem(NAV_STATE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NAV_STATE, expandedProjectIds: {} };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_NAV_STATE, expandedProjectIds: {} };

    const mainView =
      typeof parsed.mainView === 'string' && VALID_MAIN_VIEWS.has(parsed.mainView)
        ? (parsed.mainView as MainViewKind)
        : 'session';
    const activeSessionId = typeof parsed.activeSessionId === 'string' ? parsed.activeSessionId.trim() : '';
    const activeProjectId = typeof parsed.activeProjectId === 'string' ? parsed.activeProjectId.trim() : '';

    const expandedProjectIds: Record<string, boolean> = {};
    if (parsed.expandedProjectIds && typeof parsed.expandedProjectIds === 'object') {
      for (const [k, v] of Object.entries(parsed.expandedProjectIds as Record<string, unknown>)) {
        if (k && v === true) expandedProjectIds[k] = true;
      }
    }

    return { mainView, activeSessionId, activeProjectId, expandedProjectIds };
  } catch {
    return { ...DEFAULT_NAV_STATE, expandedProjectIds: {} };
  }
}

export function savePersistedNavState(
  state: PersistedNavState,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof window !== 'undefined' ? window.localStorage : null,
): void {
  if (!storage) return;
  try {
    const expanded: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(state.expandedProjectIds)) {
      if (v) expanded[k] = true;
    }
    storage.setItem(
      NAV_STATE_STORAGE_KEY,
      JSON.stringify({
        mainView: state.mainView,
        activeSessionId: state.activeSessionId,
        activeProjectId: state.activeProjectId,
        expandedProjectIds: expanded,
      }),
    );
  } catch {
    // Ignore private-mode / quota storage errors
  }
}

export function reconcileRestoredNavState(
  current: { activeSessionId: string; activeProjectId: string },
  liveSessions: ReadonlyArray<{ id: string; projectId?: string; archivedAtMs?: number }>,
  liveProjects: ReadonlyArray<{ id: string; archivedAtMs?: number }>,
): { activeSessionId: string; activeProjectId: string } {
  const matchedSession = current.activeSessionId
    ? liveSessions.find((s) => s.id === current.activeSessionId && !s.archivedAtMs)
    : undefined;
  const nextSessionId = matchedSession ? matchedSession.id : '';

  const validProjectIds = new Set(liveProjects.filter((p) => !p.archivedAtMs).map((p) => p.id));
  let nextProjectId = current.activeProjectId && validProjectIds.has(current.activeProjectId) ? current.activeProjectId : '';
  if (!nextProjectId && matchedSession?.projectId && validProjectIds.has(matchedSession.projectId)) {
    nextProjectId = matchedSession.projectId;
  }

  return {
    activeSessionId: nextSessionId,
    activeProjectId: nextProjectId,
  };
}
