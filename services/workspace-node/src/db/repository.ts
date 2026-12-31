import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ProjectDeploymentTarget,
  type ProjectPreferredMode,
  type ProjectSourceKind,
  type SidebarTagColor,
  type WorkspaceDriverKind,
  type WorktreeCreationPolicy,
} from '@rakko/contracts';

export interface WorktreeRecord {
  id: string;
  reqId?: string;
  orgId: string;
  workspaceId: string;
  nodeId: string;
  driver: WorkspaceDriverKind;
  containerId?: string;
  containerAgentDir?: string;
  repoRoot: string;
  branch: string;
  baseCommitSha: string;
  path: string;
  status: 'active' | 'merged' | 'removed';
  createdAtMs: number;
}

export interface ProjectRecord {
  id: string;
  workspaceId: string;
  name: string;
  sourceKind: ProjectSourceKind;
  nodeId: string;
  rootPath: string;
  repoUrl?: string;
  gitProviderId?: string;
  defaultDriver: WorkspaceDriverKind;
  preferredMode?: ProjectPreferredMode;
  defaultWorkflowSlug?: string;
  deploymentTarget?: ProjectDeploymentTarget;
  isGit: boolean;
  defaultBranch?: string;
  worktreePolicyOverride?: WorktreeCreationPolicy;
  defaultBaseRef?: string;
  isPinned?: boolean;
  archivedAtMs?: number;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Exclusive workspace-node SQLite repository (only touches wn_* tables). */
export class WorkspaceNodeRepository {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbOrPath: DatabaseSync | string) {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') fs.mkdirSync(path.dirname(dbOrPath), { recursive: true });
      this.db = new DatabaseSync(dbOrPath);
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wn_worktrees (
        id TEXT PRIMARY KEY,
        req_id TEXT UNIQUE,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        driver TEXT NOT NULL DEFAULT 'local_worktree',
        container_id TEXT,
        container_agent_dir TEXT,
        repo_root TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_commit_sha TEXT NOT NULL,
        path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(node_id, path)
      );

      CREATE TABLE IF NOT EXISTS wn_projects (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'local_dir',
        node_id TEXT NOT NULL DEFAULT 'local',
        root_path TEXT NOT NULL,
        repo_url TEXT,
        git_provider_id TEXT,
        default_driver TEXT NOT NULL DEFAULT 'local_worktree',
        is_git INTEGER NOT NULL DEFAULT 0,
        default_branch TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, root_path)
      );

      CREATE TABLE IF NOT EXISTS wn_outbox_events (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS wn_settings (
        workspace_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, key)
      );
    `);

    const safeAlter = (sql: string) => {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    };
    safeAlter("ALTER TABLE wn_worktrees ADD COLUMN driver TEXT NOT NULL DEFAULT 'local_worktree'");
    safeAlter('ALTER TABLE wn_worktrees ADD COLUMN container_id TEXT');
    safeAlter('ALTER TABLE wn_worktrees ADD COLUMN container_agent_dir TEXT');
    safeAlter("ALTER TABLE wn_projects ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'local_dir'");
    safeAlter("ALTER TABLE wn_projects ADD COLUMN node_id TEXT NOT NULL DEFAULT 'local'");
    safeAlter('ALTER TABLE wn_projects ADD COLUMN repo_url TEXT');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN git_provider_id TEXT');
    safeAlter("ALTER TABLE wn_projects ADD COLUMN default_driver TEXT NOT NULL DEFAULT 'local_worktree'");
    safeAlter('ALTER TABLE wn_projects ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN archived_at_ms INTEGER');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN is_unread INTEGER NOT NULL DEFAULT 0');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN tag_color TEXT');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN preferred_mode TEXT');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN default_workflow_slug TEXT');
    safeAlter("ALTER TABLE wn_projects ADD COLUMN deployment_target TEXT NOT NULL DEFAULT 'local'");
    safeAlter('ALTER TABLE wn_projects ADD COLUMN worktree_policy_override TEXT');
    safeAlter('ALTER TABLE wn_projects ADD COLUMN default_base_ref TEXT');
  }

  findWorktreeByReqId(reqId: string): WorktreeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM wn_worktrees WHERE req_id = ?').get(reqId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  getWorktree(id: string): WorktreeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM wn_worktrees WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  listWorktrees(workspaceId: string): WorktreeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wn_worktrees WHERE workspace_id = ? AND status != ? ORDER BY created_at_ms DESC')
      .all(workspaceId, 'removed') as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  insertWorktree(
    input: Omit<WorktreeRecord, 'id' | 'createdAtMs' | 'driver'> & { driver?: WorkspaceDriverKind },
  ): WorktreeRecord {
    const record: WorktreeRecord = {
      ...input,
      driver: input.driver ?? 'local_worktree',
      id: createPrefixedId(ID_PREFIXES.worktree),
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO wn_worktrees(
           id, req_id, org_id, workspace_id, node_id, driver, container_id, container_agent_dir, repo_root, branch, base_commit_sha, path, status, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.reqId ?? null,
        record.orgId,
        record.workspaceId,
        record.nodeId,
        record.driver,
        record.containerId ?? null,
        record.containerAgentDir ?? null,
        record.repoRoot,
        record.branch,
        record.baseCommitSha,
        record.path,
        record.status,
        record.createdAtMs,
      );
    return record;
  }

  updateWorktreeStatus(id: string, status: WorktreeRecord['status']): void {
    this.db.prepare('UPDATE wn_worktrees SET status = ? WHERE id = ?').run(status, id);
  }

  upsertProject(
    input: Omit<ProjectRecord, 'id' | 'createdAtMs' | 'updatedAtMs' | 'sourceKind' | 'nodeId' | 'defaultDriver'> & {
      sourceKind?: ProjectSourceKind;
      nodeId?: string;
      defaultDriver?: WorkspaceDriverKind;
    },
  ): ProjectRecord {
    const now = Date.now();
    const id = createPrefixedId(ID_PREFIXES.project);
    const sourceKind: ProjectSourceKind = input.sourceKind ?? 'local_dir';
    const nodeId = input.nodeId ?? 'local';
    const defaultDriver: WorkspaceDriverKind = input.defaultDriver ?? 'local_worktree';
    const deploymentTarget: ProjectDeploymentTarget = input.deploymentTarget ?? 'local';
    const hasMuted = input.isMuted !== undefined;
    this.db
      .prepare(
        `INSERT INTO wn_projects(
           id, workspace_id, name, source_kind, node_id, root_path, repo_url, git_provider_id,
           default_driver, preferred_mode, default_workflow_slug, deployment_target,
           is_git, default_branch, is_muted, created_at_ms, updated_at_ms
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, root_path) DO UPDATE SET
           name = excluded.name,
           source_kind = excluded.source_kind,
           node_id = excluded.node_id,
           repo_url = excluded.repo_url,
           git_provider_id = excluded.git_provider_id,
           default_driver = excluded.default_driver,
           preferred_mode = COALESCE(excluded.preferred_mode, wn_projects.preferred_mode),
           default_workflow_slug = COALESCE(excluded.default_workflow_slug, wn_projects.default_workflow_slug),
           deployment_target = excluded.deployment_target,
           is_git = excluded.is_git,
           default_branch = excluded.default_branch,
           is_muted = CASE WHEN ? = 1 THEN excluded.is_muted ELSE wn_projects.is_muted END,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.workspaceId,
        input.name,
        sourceKind,
        nodeId,
        input.rootPath,
        input.repoUrl ?? null,
        input.gitProviderId ?? null,
        defaultDriver,
        input.preferredMode ?? null,
        input.defaultWorkflowSlug ?? null,
        deploymentTarget,
        input.isGit ? 1 : 0,
        input.defaultBranch ?? null,
        input.isMuted ? 1 : 0,
        now,
        now,
        hasMuted ? 1 : 0,
      );
    return this.listProjects(input.workspaceId).find((p) => p.rootPath === input.rootPath)!;
  }

  getProject(workspaceId: string, projectId: string): ProjectRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM wn_projects WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  listProjects(workspaceId: string): ProjectRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wn_projects WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  updateProject(
    workspaceId: string,
    projectId: string,
    patch: {
      name?: string;
      repoUrl?: string | null;
      defaultDriver?: WorkspaceDriverKind;
      preferredMode?: ProjectPreferredMode | null;
      defaultWorkflowSlug?: string | null;
      deploymentTarget?: ProjectDeploymentTarget;
      defaultBranch?: string | null;
      worktreePolicyOverride?: WorktreeCreationPolicy | null;
      defaultBaseRef?: string | null;
      isPinned?: boolean;
      archivedAtMs?: number | null;
      isUnread?: boolean;
      isMuted?: boolean;
      tagColor?: SidebarTagColor | null;
    },
  ): ProjectRecord | undefined {
    const cur = this.getProject(workspaceId, projectId);
    if (!cur) return undefined;
    const touchesSubstantive =
      patch.name !== undefined ||
      patch.repoUrl !== undefined ||
      patch.defaultDriver !== undefined ||
      patch.preferredMode !== undefined ||
      patch.defaultWorkflowSlug !== undefined ||
      patch.deploymentTarget !== undefined ||
      patch.defaultBranch !== undefined ||
      patch.worktreePolicyOverride !== undefined ||
      patch.defaultBaseRef !== undefined;
    this.db
      .prepare(
        `UPDATE wn_projects
         SET name = ?, repo_url = ?, default_driver = ?, preferred_mode = ?, default_workflow_slug = ?,
             deployment_target = ?, default_branch = ?, worktree_policy_override = ?, default_base_ref = ?,
             is_pinned = ?, archived_at_ms = ?, is_unread = ?, is_muted = ?, tag_color = ?,
             updated_at_ms = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.repoUrl !== undefined ? patch.repoUrl : (cur.repoUrl ?? null),
        patch.defaultDriver ?? cur.defaultDriver,
        patch.preferredMode !== undefined ? patch.preferredMode : (cur.preferredMode ?? null),
        patch.defaultWorkflowSlug !== undefined ? patch.defaultWorkflowSlug : (cur.defaultWorkflowSlug ?? null),
        patch.deploymentTarget ?? cur.deploymentTarget ?? 'local',
        patch.defaultBranch !== undefined ? patch.defaultBranch : (cur.defaultBranch ?? null),
        patch.worktreePolicyOverride !== undefined
          ? patch.worktreePolicyOverride
          : (cur.worktreePolicyOverride ?? null),
        patch.defaultBaseRef !== undefined ? patch.defaultBaseRef : (cur.defaultBaseRef ?? null),
        patch.isPinned !== undefined ? (patch.isPinned ? 1 : 0) : (cur.isPinned ? 1 : 0),
        patch.archivedAtMs !== undefined ? patch.archivedAtMs : (cur.archivedAtMs ?? null),
        patch.isUnread !== undefined ? (patch.isUnread ? 1 : 0) : (cur.isUnread ? 1 : 0),
        patch.isMuted !== undefined ? (patch.isMuted ? 1 : 0) : (cur.isMuted ? 1 : 0),
        patch.tagColor !== undefined ? patch.tagColor : (cur.tagColor ?? null),
        touchesSubstantive ? Date.now() : cur.updatedAtMs,
        workspaceId,
        projectId,
      );
    return this.getProject(workspaceId, projectId);
  }

  removeProject(workspaceId: string, projectId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM wn_projects WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, projectId);
    return Number(res.changes) > 0;
  }

  getSetting<T = unknown>(workspaceId: string, key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM wn_settings WHERE workspace_id = ? AND key = ?')
      .get(workspaceId, key) as { value_json?: string } | undefined;
    if (!row?.value_json) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(workspaceId: string, key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO wn_settings (workspace_id, key, value_json, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(workspaceId, key, JSON.stringify(value), Date.now());
  }

  private mapProject(r: Record<string, unknown>): ProjectRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      name: String(r.name),
      sourceKind: (r.source_kind as ProjectSourceKind | undefined) ?? 'local_dir',
      nodeId: String(r.node_id ?? 'local'),
      rootPath: String(r.root_path),
      ...(r.repo_url ? { repoUrl: String(r.repo_url) } : {}),
      ...(r.git_provider_id ? { gitProviderId: String(r.git_provider_id) } : {}),
      defaultDriver: (r.default_driver as WorkspaceDriverKind | undefined) ?? 'local_worktree',
      ...(r.preferred_mode ? { preferredMode: r.preferred_mode as ProjectPreferredMode } : {}),
      ...(r.default_workflow_slug ? { defaultWorkflowSlug: String(r.default_workflow_slug) } : {}),
      deploymentTarget: (r.deployment_target as ProjectDeploymentTarget | undefined) ?? 'local',
      isGit: Number(r.is_git) === 1,
      ...(r.default_branch ? { defaultBranch: String(r.default_branch) } : {}),
      ...(r.worktree_policy_override ? { worktreePolicyOverride: r.worktree_policy_override as WorktreeCreationPolicy } : {}),
      ...(r.default_base_ref ? { defaultBaseRef: String(r.default_base_ref) } : {}),
      ...(Number(r.is_pinned) === 1 ? { isPinned: true } : {}),
      ...(r.archived_at_ms !== null && r.archived_at_ms !== undefined ? { archivedAtMs: Number(r.archived_at_ms) } : {}),
      ...(Number(r.is_unread) === 1 ? { isUnread: true } : {}),
      ...(Number(r.is_muted) === 1 ? { isMuted: true } : {}),
      ...(r.tag_color ? { tagColor: r.tag_color as SidebarTagColor } : {}),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  private mapRow(row: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(row.id),
      ...(row.req_id ? { reqId: String(row.req_id) } : {}),
      orgId: String(row.org_id),
      workspaceId: String(row.workspace_id),
      nodeId: String(row.node_id),
      driver: (row.driver as WorkspaceDriverKind | undefined) ?? 'local_worktree',
      ...(row.container_id ? { containerId: String(row.container_id) } : {}),
      ...(row.container_agent_dir ? { containerAgentDir: String(row.container_agent_dir) } : {}),
      repoRoot: String(row.repo_root),
      branch: String(row.branch),
      baseCommitSha: String(row.base_commit_sha),
      path: String(row.path),
      status: row.status as WorktreeRecord['status'],
      createdAtMs: Number(row.created_at_ms),
    };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
