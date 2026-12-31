import { DatabaseSync } from 'node:sqlite';
import type {
  CuaActionKind,
  CuaDesktopTargetKind,
  CuaLogicalSize,
  CuaSessionRecord,
  CuaSessionStatus,
  CuaTakeoverCategory,
  CuaTakeoverRecord,
  CuaTimelineStepRecord,
  CuaToolName,
  CuaViewport,
} from '@rakko/contracts';

export interface CuaSessionRowInput {
  id: string;
  workspaceId: string;
  targetKind: CuaDesktopTargetKind;
  status: CuaSessionStatus;
  url: string;
  title?: string;
  logicalSize: CuaLogicalSize;
  viewport: CuaViewport;
  snapshotId?: string;
  screenHash?: string;
  takeoverEpoch: number;
  activeTakeoverId?: string;
  stepCount: number;
  ownerSessionId?: string;
  createdAtMs: number;
  updatedAtMs: number;
  releasedAtMs?: number;
}

export interface CuaSessionPatch {
  status?: CuaSessionStatus;
  url?: string;
  title?: string;
  snapshotId?: string | null;
  screenHash?: string | null;
  takeoverEpoch?: number;
  activeTakeoverId?: string | null;
  stepCount?: number;
  updatedAtMs: number;
  releasedAtMs?: number;
}

/** Exclusive SQLite repository for services/cua-sandbox (`cua_*` tables only). */
export class CuaSandboxRepository {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbPathOrInstance: string | DatabaseSync) {
    if (typeof dbPathOrInstance === 'string') {
      this.db = new DatabaseSync(dbPathOrInstance);
      this.ownsDb = true;
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    } else {
      this.db = dbPathOrInstance;
      this.ownsDb = false;
    }
    this.migrate();
  }

  private migrate(): void {
    // shortcut: profile 卷锁与 outbox 表在 Stage D 多租户容器池时补齐
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cua_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT,
        logical_size_json TEXT NOT NULL,
        viewport_json TEXT NOT NULL,
        snapshot_id TEXT,
        screen_hash TEXT,
        takeover_epoch INTEGER NOT NULL DEFAULT 0,
        active_takeover_id TEXT,
        step_count INTEGER NOT NULL DEFAULT 0,
        owner_session_id TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        released_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cua_sessions_ws ON cua_sessions(workspace_id, updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_cua_sessions_owner ON cua_sessions(workspace_id, owner_session_id, status);

      CREATE TABLE IF NOT EXISTS cua_timeline_steps (
        id TEXT PRIMARY KEY,
        cua_session_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        action TEXT NOT NULL,
        tool_name TEXT,
        target_json TEXT,
        args_redacted_json TEXT NOT NULL,
        outcome TEXT NOT NULL,
        error_code TEXT,
        screen_hash_before TEXT,
        screen_hash_after TEXT,
        hamming_distance INTEGER,
        stuck_count INTEGER,
        duration_ms INTEGER NOT NULL,
        snapshot_before_id TEXT,
        snapshot_after_id TEXT,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(cua_session_id, step_index)
      );
      CREATE INDEX IF NOT EXISTS idx_cua_timeline_sess ON cua_timeline_steps(cua_session_id, step_index ASC);

      CREATE TABLE IF NOT EXISTS cua_takeovers (
        id TEXT PRIMARY KEY,
        cua_session_id TEXT NOT NULL,
        category TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        resumed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cua_takeovers_sess ON cua_takeovers(cua_session_id, created_at_ms DESC);
    `);
  }

  private mapSessionRow(row: Record<string, unknown>): CuaSessionRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      targetKind: String(row.target_kind) as CuaDesktopTargetKind,
      status: String(row.status) as CuaSessionStatus,
      url: String(row.url),
      ...(row.title != null ? { title: String(row.title) } : {}),
      logicalSize: JSON.parse(String(row.logical_size_json)) as CuaLogicalSize,
      viewport: JSON.parse(String(row.viewport_json)) as CuaViewport,
      ...(row.snapshot_id != null ? { snapshotId: String(row.snapshot_id) } : {}),
      ...(row.screen_hash != null ? { screenHash: String(row.screen_hash) } : {}),
      takeoverEpoch: Number(row.takeover_epoch ?? 0),
      ...(row.active_takeover_id != null ? { activeTakeoverId: String(row.active_takeover_id) } : {}),
      stepCount: Number(row.step_count ?? 0),
      ...(row.owner_session_id != null ? { ownerSessionId: String(row.owner_session_id) } : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      ...(row.released_at_ms != null ? { releasedAtMs: Number(row.released_at_ms) } : {}),
    };
  }

  private mapStepRow(row: Record<string, unknown>): CuaTimelineStepRecord {
    return {
      id: String(row.id),
      cuaSessionId: String(row.cua_session_id),
      stepIndex: Number(row.step_index),
      action: String(row.action) as CuaActionKind,
      ...(row.tool_name != null ? { toolName: String(row.tool_name) as CuaToolName } : {}),
      ...(row.target_json != null ? { target: JSON.parse(String(row.target_json)) as CuaTimelineStepRecord['target'] } : {}),
      argsRedacted: JSON.parse(String(row.args_redacted_json)) as Record<string, unknown>,
      outcome: String(row.outcome) as 'ok' | 'rejected' | 'error',
      ...(row.error_code != null ? { errorCode: String(row.error_code) } : {}),
      ...(row.screen_hash_before != null ? { screenHashBefore: String(row.screen_hash_before) } : {}),
      ...(row.screen_hash_after != null ? { screenHashAfter: String(row.screen_hash_after) } : {}),
      ...(row.hamming_distance != null ? { hammingDistance: Number(row.hamming_distance) } : {}),
      ...(row.stuck_count != null ? { stuckCount: Number(row.stuck_count) } : {}),
      durationMs: Number(row.duration_ms),
      ...(row.snapshot_before_id != null ? { snapshotBeforeId: String(row.snapshot_before_id) } : {}),
      ...(row.snapshot_after_id != null ? { snapshotAfterId: String(row.snapshot_after_id) } : {}),
      createdAtMs: Number(row.created_at_ms),
    };
  }

  private mapTakeoverRow(row: Record<string, unknown>): CuaTakeoverRecord {
    return {
      id: String(row.id),
      cuaSessionId: String(row.cua_session_id),
      category: String(row.category) as CuaTakeoverCategory,
      reason: String(row.reason),
      status: String(row.status) as 'pending' | 'resumed',
      createdAtMs: Number(row.created_at_ms),
      ...(row.resumed_at_ms != null ? { resumedAtMs: Number(row.resumed_at_ms) } : {}),
    };
  }

  createSession(input: CuaSessionRowInput): CuaSessionRecord {
    this.db
      .prepare(
        `INSERT INTO cua_sessions(
          id, workspace_id, target_kind, status, url, title,
          logical_size_json, viewport_json, snapshot_id, screen_hash,
          takeover_epoch, active_takeover_id, step_count, owner_session_id,
          created_at_ms, updated_at_ms, released_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.targetKind,
        input.status,
        input.url,
        input.title ?? null,
        JSON.stringify(input.logicalSize),
        JSON.stringify(input.viewport),
        input.snapshotId ?? null,
        input.screenHash ?? null,
        input.takeoverEpoch,
        input.activeTakeoverId ?? null,
        input.stepCount,
        input.ownerSessionId ?? null,
        input.createdAtMs,
        input.updatedAtMs,
        input.releasedAtMs ?? null,
      );
    return this.getSession(input.id)!;
  }

  getSession(id: string): CuaSessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM cua_sessions WHERE id = ? LIMIT 1').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSessionRow(row) : undefined;
  }

  listSessions(workspaceId: string, opts?: { status?: CuaSessionStatus; ownerSessionId?: string; limit?: number }): CuaSessionRecord[] {
    const clauses = ['workspace_id = ?'];
    const params: (string | number)[] = [workspaceId];
    if (opts?.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    if (opts?.ownerSessionId) {
      clauses.push('owner_session_id = ?');
      params.push(opts.ownerSessionId);
    }
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM cua_sessions WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapSessionRow(r));
  }

  listNonReleasedSessions(workspaceId?: string): CuaSessionRecord[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare("SELECT * FROM cua_sessions WHERE workspace_id = ? AND status != 'released' ORDER BY updated_at_ms ASC")
            .all(workspaceId)
        : this.db.prepare("SELECT * FROM cua_sessions WHERE status != 'released' ORDER BY updated_at_ms ASC").all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapSessionRow(r));
  }

  updateSession(id: string, patch: CuaSessionPatch): CuaSessionRecord | undefined {
    const sets: string[] = ['updated_at_ms = ?'];
    const params: (string | number | null)[] = [patch.updatedAtMs];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.url !== undefined) {
      sets.push('url = ?');
      params.push(patch.url);
    }
    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title);
    }
    if (patch.snapshotId !== undefined) {
      sets.push('snapshot_id = ?');
      params.push(patch.snapshotId);
    }
    if (patch.screenHash !== undefined) {
      sets.push('screen_hash = ?');
      params.push(patch.screenHash);
    }
    if (patch.takeoverEpoch !== undefined) {
      sets.push('takeover_epoch = ?');
      params.push(patch.takeoverEpoch);
    }
    if (patch.activeTakeoverId !== undefined) {
      sets.push('active_takeover_id = ?');
      params.push(patch.activeTakeoverId);
    }
    if (patch.stepCount !== undefined) {
      sets.push('step_count = ?');
      params.push(patch.stepCount);
    }
    if (patch.releasedAtMs !== undefined) {
      sets.push('released_at_ms = ?');
      params.push(patch.releasedAtMs);
    }
    params.push(id);
    this.db.prepare(`UPDATE cua_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getSession(id);
  }

  nextStepIndex(cuaSessionId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(step_index), -1) AS max_idx FROM cua_timeline_steps WHERE cua_session_id = ?')
      .get(cuaSessionId) as { max_idx?: number } | undefined;
    return Number(row?.max_idx ?? -1) + 1;
  }

  appendTimelineStep(step: CuaTimelineStepRecord): CuaTimelineStepRecord {
    this.db
      .prepare(
        `INSERT INTO cua_timeline_steps(
          id, cua_session_id, step_index, action, tool_name, target_json,
          args_redacted_json, outcome, error_code, screen_hash_before, screen_hash_after,
          hamming_distance, stuck_count, duration_ms, snapshot_before_id, snapshot_after_id, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        step.id,
        step.cuaSessionId,
        step.stepIndex,
        step.action,
        step.toolName ?? null,
        step.target ? JSON.stringify(step.target) : null,
        JSON.stringify(step.argsRedacted),
        step.outcome,
        step.errorCode ?? null,
        step.screenHashBefore ?? null,
        step.screenHashAfter ?? null,
        step.hammingDistance ?? null,
        step.stuckCount ?? null,
        step.durationMs,
        step.snapshotBeforeId ?? null,
        step.snapshotAfterId ?? null,
        step.createdAtMs,
      );
    return step;
  }

  listTimelineSteps(cuaSessionId: string, opts?: { afterStepIndex?: number; limit?: number }): CuaTimelineStepRecord[] {
    const afterIdx = opts?.afterStepIndex ?? -1;
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 200));
    const rows = this.db
      .prepare(
        `SELECT * FROM cua_timeline_steps
         WHERE cua_session_id = ? AND step_index > ?
         ORDER BY step_index ASC
         LIMIT ?`,
      )
      .all(cuaSessionId, afterIdx, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapStepRow(r));
  }

  createTakeover(input: CuaTakeoverRecord): CuaTakeoverRecord {
    this.db
      .prepare(
        `INSERT INTO cua_takeovers(id, cua_session_id, category, reason, status, created_at_ms, resumed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.cuaSessionId,
        input.category,
        input.reason,
        input.status,
        input.createdAtMs,
        input.resumedAtMs ?? null,
      );
    return input;
  }

  getTakeover(id: string): CuaTakeoverRecord | undefined {
    const row = this.db.prepare('SELECT * FROM cua_takeovers WHERE id = ? LIMIT 1').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTakeoverRow(row) : undefined;
  }

  resumeTakeover(id: string, resumedAtMs: number): CuaTakeoverRecord | undefined {
    this.db
      .prepare("UPDATE cua_takeovers SET status = 'resumed', resumed_at_ms = ? WHERE id = ?")
      .run(resumedAtMs, id);
    return this.getTakeover(id);
  }

  listTakeovers(cuaSessionId: string): CuaTakeoverRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cua_takeovers WHERE cua_session_id = ? ORDER BY created_at_ms DESC')
      .all(cuaSessionId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTakeoverRow(r));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
