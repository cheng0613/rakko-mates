export interface SidebarProjectLike {
  id: string;
  rootPath: string;
}

export interface SidebarSessionLike {
  id: string;
  projectId?: string;
  workingDir: string;
  isPinned?: boolean;
  sessionKind?: string;
}

export function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function sessionMatchesProject(session: SidebarSessionLike, project: SidebarProjectLike): boolean {
  if (session.projectId) {
    return session.projectId === project.id;
  }
  const rootKey = normalizePathKey(project.rootPath);
  if (!rootKey || rootKey === '.') return false;
  const dirKey = normalizePathKey(session.workingDir);
  return dirKey === rootKey || dirKey.startsWith(`${rootKey}/`);
}

export function filterStandaloneSessions<S extends SidebarSessionLike>(
  sessions: readonly S[],
  activeProjects: readonly SidebarProjectLike[],
): S[] {
  return sessions.filter(
    (s) =>
      s.sessionKind !== 'project_control' &&
      !activeProjects.some((p) => sessionMatchesProject(s, p)),
  );
}
