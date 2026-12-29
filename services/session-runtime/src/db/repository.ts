import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type PermissionMode,
  type ReasoningEffort,
  type RuntimeKind,
  type WorkspaceDriverKind,
} from '@rakko/contracts';

export type SessionStatus = 'idle' | 'running' | 'hibernated' | 'closed' | 'error';

export interface SessionRecord {
  id: string;
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  title: string;
  harness: RuntimeKind;
  harnessVersion?: string;
  nativeSessionId?: string;
  modelGroup: string;
  reasoningEffort?: ReasoningEffort;
  nodeId: string;
  workspaceDriver?: WorkspaceDriverKind;
  sandboxContainerId?: string;
  sandboxAgentDir?: string;
  workingDir: string;
  worktreeId?: string;
  permissionMode: PermissionMode;
  status: SessionStatus;
  lastSeq: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SessionEventRecord {
  sessionId: string;
  seq: number;
  topic: string;
  data: unknown;
  createdAtMs: number;
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  toolName: string;
  inputJson: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  reason: string;
  status: 'pending' | 'approved' | 'denied';
  decisionReason?: string;
  createdAtMs: number;
  resolvedAtMs?: number;
}

export interface AsyncQuestionRecord {
  id: string;
  sessionId: string;
  prompt: string;
  options: string[];
  status: 'pending' | 'answered';
  answer?: string;
  createdAtMs: number;
  answeredAtMs?: number;
}

export interface HandoverRecord {
  id: string;
  sessionId: string;
  fromHarness: RuntimeKind;
  toHarness: RuntimeKind;
  atSeq: number;
  snapshotJson: string;
  layer2Degraded: boolean;
  createdAtMs: number;
}

/** Exclusive session-runtime SQLite repository (only touches sr_* tables). */
export class SessionRuntimeRepository {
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
      CREATE TABLE IF NOT EXISTS sr_sessions (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        harness TEXT NOT NULL,
        harness_version TEXT,
        native_session_id TEXT,
        model_group TEXT NOT NULL,
        node_id TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        worktree_id TEXT,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sr_sessions_ws_updated ON sr_sessions(workspace_id, updated_at_ms);

      CREATE TABLE IF NOT EXISTS sr_session_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );

      CREATE TABLE IF NOT EXISTS sr_session_handovers (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        from_harness TEXT NOT NULL,
        to_harness TEXT NOT NULL,
        at_seq INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        layer2_degraded INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sr_approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        input_json TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        decision_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        resolved_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS sr_async_questions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        created_at_ms INTEGER NOT NULL,
        answered_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS sr_session_allowed_tools (
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        granted_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, tool_name)
      );

      CREATE TABLE IF NOT EXISTS sr_outbox_events (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
    `);
    try {
      this.db.exec('ALTER TABLE sr_sessions ADD COLUMN worktree_id TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.db.exec('ALTER TABLE sr_sessions ADD COLUMN reasoning_effort TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.db.exec('ALTER TABLE sr_sessions ADD COLUMN workspace_driver TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.db.exec('ALTER TABLE sr_sessions ADD COLUMN sandbox_container_id TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.db.exec('ALTER TABLE sr_sessions ADD COLUMN sandbox_agent_dir TEXT');
    } catch {
      // Column already exists
    }
  }

  insertSession(input: Omit<SessionRecord, 'id' | 'lastSeq' | 'createdAtMs' | 'updatedAtMs'>): SessionRecord {
    const now = Date.now();
    const rec: SessionRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.session),
      lastSeq: 0,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db
      .prepare(
        `INSERT INTO sr_sessions(
           id, org_id, workspace_id, actor_user_id, title, harness, harness_version, native_session_id,
           model_group, reasoning_effort, node_id, workspace_driver, sandbox_container_id, sandbox_agent_dir, working_dir, worktree_id, permission_mode, status, last_seq, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        rec.id,
        rec.orgId,
        rec.workspaceId,
        rec.actorUserId,
        rec.title,
        rec.harness,
        rec.harnessVersion ?? null,
        rec.nativeSessionId ?? null,
        rec.modelGroup,
        rec.reasoningEffort ?? null,
        rec.nodeId,
        rec.workspaceDriver ?? null,
        rec.sandboxContainerId ?? null,
        rec.sandboxAgentDir ?? null,
        rec.workingDir,
        rec.worktreeId ?? null,
        rec.permissionMode,
        rec.status,
        rec.createdAtMs,
        rec.updatedAtMs,
      );
    return rec;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sr_sessions WHERE id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(workspaceId: string, limit = 50): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sr_sessions WHERE workspace_id = ? ORDER BY updated_at_ms DESC LIMIT ?')
      .all(workspaceId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  listRunningSessions(): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM sr_sessions WHERE status = ?').all('running') as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(
    sessionId: string,
    patch: Partial<
      Pick<
        SessionRecord,
        | 'title'
        | 'status'
        | 'harness'
        | 'nativeSessionId'
        | 'modelGroup'
        | 'reasoningEffort'
        | 'workspaceDriver'
        | 'workingDir'
        | 'worktreeId'
        | 'permissionMode'
      >
    >,
  ): SessionRecord | undefined {
    const cur = this.getSession(sessionId);
    if (!cur) return undefined;
    this.db
      .prepare(
        `UPDATE sr_sessions
         SET title = ?, status = ?, harness = ?, native_session_id = ?, model_group = ?, reasoning_effort = ?, workspace_driver = ?, working_dir = ?, worktree_id = ?, permission_mode = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.status ?? cur.status,
        patch.harness ?? cur.harness,
        patch.nativeSessionId !== undefined ? patch.nativeSessionId || null : (cur.nativeSessionId ?? null),
        patch.modelGroup ?? cur.modelGroup,
        patch.reasoningEffort !== undefined ? patch.reasoningEffort || null : (cur.reasoningEffort ?? null),
        patch.workspaceDriver !== undefined ? patch.workspaceDriver || null : (cur.workspaceDriver ?? null),
        patch.workingDir ?? cur.workingDir,
        patch.worktreeId !== undefined ? patch.worktreeId || null : (cur.worktreeId ?? null),
        patch.permissionMode ?? cur.permissionMode,
        Date.now(),
        sessionId,
      );
    return this.getSession(sessionId);
  }

  deleteSession(sessionId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM sr_session_events WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_session_handovers WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_approvals WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_session_allowed_tools WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_async_questions WHERE session_id = ?').run(sessionId);
      const res = this.db.prepare('DELETE FROM sr_sessions WHERE id = ?').run(sessionId);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listPendingQuestions(sessionId?: string): AsyncQuestionRecord[] {
    const rows = (
      sessionId
        ? this.db
            .prepare('SELECT * FROM sr_async_questions WHERE session_id = ? AND status = ? ORDER BY created_at_ms ASC')
            .all(sessionId, 'pending')
        : this.db.prepare('SELECT * FROM sr_async_questions WHERE status = ? ORDER BY created_at_ms ASC').all('pending')
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      prompt: String(row.prompt),
      options: JSON.parse(String(row.options_json)) as string[],
      status: row.status as AsyncQuestionRecord['status'],
      ...(row.answer ? { answer: String(row.answer) } : {}),
      createdAtMs: Number(row.created_at_ms),
      ...(row.answered_at_ms ? { answeredAtMs: Number(row.answered_at_ms) } : {}),
    }));
  }

  appendEvent(sessionId: string, topic: string, data: unknown): SessionEventRecord {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sr_session_events WHERE session_id = ?')
      .get(sessionId) as { max_seq: number };
    const seq = Number(row.max_seq) + 1;
    const createdAtMs = Date.now();
    this.db
      .prepare(
        'INSERT INTO sr_session_events(session_id, seq, topic, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sessionId, seq, topic, JSON.stringify(data), createdAtMs);
    this.db
      .prepare('UPDATE sr_sessions SET last_seq = ?, updated_at_ms = ? WHERE id = ?')
      .run(seq, createdAtMs, sessionId);
    return { sessionId, seq, topic, data, createdAtMs };
  }

  listEventsAfter(sessionId: string, afterSeq: number): SessionEventRecord[] {
    const rows = this.db
      .prepare(
        'SELECT session_id, seq, topic, payload_json, created_at_ms FROM sr_session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC',
      )
      .all(sessionId, afterSeq) as Array<{
      session_id: string;
      seq: number;
      topic: string;
      payload_json: string;
      created_at_ms: number;
    }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      seq: Number(r.seq),
      topic: r.topic,
      data: JSON.parse(r.payload_json),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  insertHandover(input: Omit<HandoverRecord, 'id' | 'createdAtMs'>): HandoverRecord {
    const rec: HandoverRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.sessionHandover),
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO sr_session_handovers(id, session_id, from_harness, to_harness, at_seq, snapshot_json, layer2_degraded, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.sessionId,
        rec.fromHarness,
        rec.toHarness,
        rec.atSeq,
        rec.snapshotJson,
        rec.layer2Degraded ? 1 : 0,
        rec.createdAtMs,
      );
    return rec;
  }

  insertApproval(input: Omit<ApprovalRecord, 'id' | 'status' | 'createdAtMs'>): ApprovalRecord {
    const rec: ApprovalRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.approval),
      status: 'pending',
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO sr_approvals(id, session_id, tool_name, input_json, risk_level, reason, status, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(rec.id, rec.sessionId, rec.toolName, rec.inputJson, rec.riskLevel, rec.reason, rec.createdAtMs);
    return rec;
  }

  resolveApproval(id: string, decision: 'approved' | 'denied', reason?: string): ApprovalRecord | undefined {
    const now = Date.now();
    this.db
      .prepare('UPDATE sr_approvals SET status = ?, decision_reason = ?, resolved_at_ms = ? WHERE id = ?')
      .run(decision, reason ?? null, now, id);
    const row = this.db.prepare('SELECT * FROM sr_approvals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapApproval(row) : undefined;
  }

  listPendingApprovals(sessionId?: string): ApprovalRecord[] {
    const rows = (
      sessionId
        ? this.db
            .prepare('SELECT * FROM sr_approvals WHERE session_id = ? AND status = ? ORDER BY created_at_ms ASC')
            .all(sessionId, 'pending')
        : this.db.prepare('SELECT * FROM sr_approvals WHERE status = ? ORDER BY created_at_ms ASC').all('pending')
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApproval(r));
  }

  expireOrphanPendingApprovals(aliveSessionIds: ReadonlySet<string>): number {
    const pending = this.listPendingApprovals();
    const now = Date.now();
    let count = 0;
    const stmt = this.db.prepare(
      'UPDATE sr_approvals SET status = ?, decision_reason = ?, resolved_at_ms = ? WHERE id = ?',
    );
    for (const apr of pending) {
      if (aliveSessionIds.has(apr.sessionId)) continue;
      stmt.run('denied', 'host_restart_orphan', now, apr.id);
      count += 1;
    }
    return count;
  }

  addSessionAllowedTool(sessionId: string, toolName: string): void {
    this.db
      .prepare(
        `INSERT INTO sr_session_allowed_tools(session_id, tool_name, granted_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id, tool_name) DO UPDATE SET granted_at_ms = excluded.granted_at_ms`,
      )
      .run(sessionId, toolName.toLowerCase(), Date.now());
  }

  listSessionAllowedTools(sessionId: string): string[] {
    const rows = this.db
      .prepare('SELECT tool_name FROM sr_session_allowed_tools WHERE session_id = ?')
      .all(sessionId) as Array<{ tool_name: string }>;
    return rows.map((r) => String(r.tool_name));
  }

  insertAsyncQuestion(sessionId: string, prompt: string, options: string[] = []): AsyncQuestionRecord {
    const rec: AsyncQuestionRecord = {
      id: createPrefixedId(ID_PREFIXES.asyncQuestion),
      sessionId,
      prompt,
      options,
      status: 'pending',
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO sr_async_questions(id, session_id, prompt, options_json, status, created_at_ms)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(rec.id, rec.sessionId, rec.prompt, JSON.stringify(rec.options), rec.createdAtMs);
    return rec;
  }

  answerAsyncQuestion(id: string, answer: string): AsyncQuestionRecord | undefined {
    const now = Date.now();
    this.db
      .prepare('UPDATE sr_async_questions SET status = ?, answer = ?, answered_at_ms = ? WHERE id = ?')
      .run('answered', answer, now, id);
    const row = this.db.prepare('SELECT * FROM sr_async_questions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      prompt: String(row.prompt),
      options: JSON.parse(String(row.options_json)) as string[],
      status: row.status as AsyncQuestionRecord['status'],
      ...(row.answer ? { answer: String(row.answer) } : {}),
      createdAtMs: Number(row.created_at_ms),
      ...(row.answered_at_ms ? { answeredAtMs: Number(row.answered_at_ms) } : {}),
    };
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      workspaceId: String(row.workspace_id),
      actorUserId: String(row.actor_user_id),
      title: String(row.title),
      harness: row.harness as RuntimeKind,
      ...(row.harness_version ? { harnessVersion: String(row.harness_version) } : {}),
      ...(row.native_session_id ? { nativeSessionId: String(row.native_session_id) } : {}),
      modelGroup: String(row.model_group),
      ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort as ReasoningEffort } : {}),
      nodeId: String(row.node_id),
      ...(row.workspace_driver ? { workspaceDriver: row.workspace_driver as WorkspaceDriverKind } : {}),
      ...(row.sandbox_container_id ? { sandboxContainerId: String(row.sandbox_container_id) } : {}),
      ...(row.sandbox_agent_dir ? { sandboxAgentDir: String(row.sandbox_agent_dir) } : {}),
      workingDir: String(row.working_dir),
      ...(row.worktree_id ? { worktreeId: String(row.worktree_id) } : {}),
      permissionMode: row.permission_mode as PermissionMode,
      status: row.status as SessionStatus,
      lastSeq: Number(row.last_seq),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapApproval(row: Record<string, unknown>): ApprovalRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      toolName: String(row.tool_name),
      inputJson: String(row.input_json),
      riskLevel: row.risk_level as ApprovalRecord['riskLevel'],
      reason: String(row.reason),
      status: row.status as ApprovalRecord['status'],
      ...(row.decision_reason ? { decisionReason: String(row.decision_reason) } : {}),
      createdAtMs: Number(row.created_at_ms),
      ...(row.resolved_at_ms ? { resolvedAtMs: Number(row.resolved_at_ms) } : {}),
    };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
