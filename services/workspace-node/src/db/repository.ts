import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ID_PREFIXES, createPrefixedId } from '@rakko/contracts';

export interface WorktreeRecord {
  id: string;
  reqId?: string;
  orgId: string;
  workspaceId: string;
  nodeId: string;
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
  rootPath: string;
  isGit: boolean;
  defaultBranch?: string;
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
        root_path TEXT NOT NULL,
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
    `);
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

  insertWorktree(input: Omit<WorktreeRecord, 'id' | 'createdAtMs'>): WorktreeRecord {
    const record: WorktreeRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.worktree),
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO wn_worktrees(
           id, req_id, org_id, workspace_id, node_id, repo_root, branch, base_commit_sha, path, status, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.reqId ?? null,
        record.orgId,
        record.workspaceId,
        record.nodeId,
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

  upsertProject(input: Omit<ProjectRecord, 'id' | 'createdAtMs' | 'updatedAtMs'>): ProjectRecord {
    const now = Date.now();
    const id = createPrefixedId(ID_PREFIXES.workspace);
    this.db
      .prepare(
        `INSERT INTO wn_projects(id, workspace_id, name, root_path, is_git, default_branch, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, root_path) DO UPDATE SET
           name = excluded.name,
           is_git = excluded.is_git,
           default_branch = excluded.default_branch,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(id, input.workspaceId, input.name, input.rootPath, input.isGit ? 1 : 0, input.defaultBranch ?? null, now, now);
    return this.listProjects(input.workspaceId).find((p) => p.rootPath === input.rootPath)!;
  }

  listProjects(workspaceId: string): ProjectRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wn_projects WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      name: String(r.name),
      rootPath: String(r.root_path),
      isGit: Number(r.is_git) === 1,
      ...(r.default_branch ? { defaultBranch: String(r.default_branch) } : {}),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  removeProject(workspaceId: string, projectId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM wn_projects WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, projectId);
    return Number(res.changes) > 0;
  }

  private mapRow(row: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(row.id),
      ...(row.req_id ? { reqId: String(row.req_id) } : {}),
      orgId: String(row.org_id),
      workspaceId: String(row.workspace_id),
      nodeId: String(row.node_id),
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
