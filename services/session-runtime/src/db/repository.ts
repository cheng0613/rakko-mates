import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type PermissionMode,
  type QueuedTurnAttachment,
  type QueuedTurnRecord,
  type QueuedTurnStatus,
  type ReasoningEffort,
  type RuntimeKind,
  type SessionCheckpointRecord,
  type SessionKind,
  type SessionSearchHit,
  type SessionWorkLedger,
  type SidebarTagColor,
  type WorkflowCapabilityOverlay,
  type WorkspaceDriverKind,
  type WorktreeCreationPolicy,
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
  worktreePolicy?: WorktreeCreationPolicy;
  pendingWorktreeBaseRef?: string;
  worktreeMaterialized?: boolean;
  projectId?: string;
  sessionKind?: SessionKind;
  teammateSlug?: string;
  capabilityOverlay?: WorkflowCapabilityOverlay;
  contextSnapshotId?: string;
  isPinned?: boolean;
  archivedAtMs?: number;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor;
  permissionMode: PermissionMode;
  status: SessionStatus;
  lastSeq: number;
  lastMessagePreview?: string;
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

function extractLastMessagePreview(rawPayloadJson: unknown): string | undefined {
  if (typeof rawPayloadJson !== 'string' || !rawPayloadJson.trim()) return undefined;
  try {
    const data = JSON.parse(rawPayloadJson) as Record<string, unknown>;
    const raw = typeof data.text === 'string' && data.text.trim() ? data.text : typeof data.error === 'string' ? data.error : '';
    if (!raw.trim()) return undefined;
    const cleaned = raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[#>*`_~\[\]]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return undefined;
    return cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
  } catch {
    return undefined;
  }
}

function extractSearchableEvent(topic: string, data: unknown): { role: string; text: string } | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (topic === 'session.event.appended') {
    const role = typeof d.role === 'string' ? d.role : 'system';
    const parts: string[] = [];
    if (typeof d.text === 'string' && d.text.trim()) parts.push(d.text.trim());
    if (typeof d.error === 'string' && d.error.trim()) parts.push(d.error.trim());
    if (parts.length === 0) return null;
    return { role, text: parts.join('\n') };
  }
  if (topic === 'tool.call.started') {
    const toolName = typeof d.toolName === 'string' ? d.toolName : '';
    const inputPreview = d.input !== undefined ? JSON.stringify(d.input).slice(0, 400) : '';
    const text = `${toolName} ${inputPreview}`.trim();
    return text ? { role: 'tool', text } : null;
  }
  return null;
}

function buildSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, '""'))
    .filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' AND ');
}

function buildExcerptSnippet(text: string, query: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - 48);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/** Exclusive session-runtime SQLite repository (only touches sr_* tables). */
export class SessionRuntimeRepository {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private fts5Enabled = false;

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

      CREATE TABLE IF NOT EXISTS sr_work_ledgers (
        session_id TEXT PRIMARY KEY,
        ledger_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sr_turn_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        attachments_json TEXT,
        position INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sr_turn_queue_session_pos ON sr_turn_queue(session_id, status, position);

      CREATE TABLE IF NOT EXISTS sr_checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        prompt_preview TEXT NOT NULL,
        git_ref TEXT,
        working_dir TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sr_checkpoints_session_seq ON sr_checkpoints(session_id, seq);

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
    const extraCols = [
      'ALTER TABLE sr_sessions ADD COLUMN project_id TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE sr_sessions ADD COLUMN archived_at_ms INTEGER',
      'ALTER TABLE sr_sessions ADD COLUMN is_unread INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE sr_sessions ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE sr_sessions ADD COLUMN tag_color TEXT',
      "ALTER TABLE sr_sessions ADD COLUMN session_kind TEXT DEFAULT 'chat'",
      'ALTER TABLE sr_sessions ADD COLUMN teammate_slug TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN capability_overlay_json TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN context_snapshot_id TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN worktree_policy TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN pending_worktree_base_ref TEXT',
      'ALTER TABLE sr_sessions ADD COLUMN worktree_materialized INTEGER NOT NULL DEFAULT 0',
    ];
    for (const sql of extraCols) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    }
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS sr_session_events_fts USING fts5(
          session_id UNINDEXED,
          seq UNINDEXED,
          role UNINDEXED,
          text,
          tokenize='unicode61'
        );
      `);
      this.fts5Enabled = true;
      // Backfill existing events once if FTS table is empty on upgrade
      const ftsRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM sr_session_events_fts').get() as { cnt: number };
      if (Number(ftsRow.cnt) === 0) {
        const evRows = this.db
          .prepare('SELECT session_id, seq, topic, payload_json FROM sr_session_events ORDER BY session_id, seq ASC')
          .all() as Array<{ session_id: string; seq: number; topic: string; payload_json: string }>;
        if (evRows.length > 0) {
          const ins = this.db.prepare(
            'INSERT INTO sr_session_events_fts(session_id, seq, role, text) VALUES (?, ?, ?, ?)',
          );
          for (const r of evRows) {
            try {
              const extracted = extractSearchableEvent(r.topic, JSON.parse(r.payload_json));
              if (extracted) ins.run(r.session_id, Number(r.seq), extracted.role, extracted.text);
            } catch {
              // Ignore malformed legacy row
            }
          }
        }
      }
    } catch {
      this.fts5Enabled = false;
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
           model_group, reasoning_effort, node_id, workspace_driver, sandbox_container_id, sandbox_agent_dir, working_dir, worktree_id,
           worktree_policy, pending_worktree_base_ref, worktree_materialized,
           project_id, session_kind, teammate_slug, capability_overlay_json, context_snapshot_id, is_pinned, archived_at_ms, is_unread, is_muted, tag_color,
           permission_mode, status, last_seq, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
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
        rec.worktreePolicy ?? null,
        rec.pendingWorktreeBaseRef ?? null,
        rec.worktreeMaterialized ? 1 : 0,
        rec.projectId ?? null,
        rec.sessionKind ?? 'chat',
        rec.teammateSlug ?? null,
        rec.capabilityOverlay ? JSON.stringify(rec.capabilityOverlay) : null,
        rec.contextSnapshotId ?? null,
        rec.isPinned ? 1 : 0,
        rec.archivedAtMs ?? null,
        rec.isUnread ? 1 : 0,
        rec.isMuted ? 1 : 0,
        rec.tagColor ?? null,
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
      .prepare(
        `SELECT s.*, (
          SELECT e.payload_json FROM sr_session_events e
          WHERE e.session_id = s.id AND e.topic = 'session.event.appended'
          ORDER BY e.seq DESC LIMIT 1
        ) AS last_event_payload_json
        FROM sr_sessions s
        WHERE s.workspace_id = ?
        ORDER BY s.updated_at_ms DESC
        LIMIT ?`,
      )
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
        | 'sandboxContainerId'
        | 'sandboxAgentDir'
        | 'workingDir'
        | 'worktreeId'
        | 'worktreePolicy'
        | 'pendingWorktreeBaseRef'
        | 'worktreeMaterialized'
        | 'permissionMode'
        | 'isPinned'
        | 'isUnread'
        | 'isMuted'
      >
    > & {
      projectId?: string | null;
      archivedAtMs?: number | null;
      tagColor?: SidebarTagColor | null;
    },
  ): SessionRecord | undefined {
    const cur = this.getSession(sessionId);
    if (!cur) return undefined;
    const touchesSubstantive =
      patch.title !== undefined ||
      patch.status !== undefined ||
      patch.harness !== undefined ||
      patch.nativeSessionId !== undefined ||
      patch.modelGroup !== undefined ||
      patch.reasoningEffort !== undefined ||
      patch.workspaceDriver !== undefined ||
      patch.workingDir !== undefined ||
      patch.worktreeId !== undefined ||
      patch.worktreeMaterialized !== undefined ||
      patch.permissionMode !== undefined;
    this.db
      .prepare(
        `UPDATE sr_sessions
         SET title = ?, status = ?, harness = ?, native_session_id = ?, model_group = ?, reasoning_effort = ?, workspace_driver = ?,
             sandbox_container_id = ?, sandbox_agent_dir = ?, working_dir = ?, worktree_id = ?,
             worktree_policy = ?, pending_worktree_base_ref = ?, worktree_materialized = ?,
             project_id = ?, is_pinned = ?, archived_at_ms = ?, is_unread = ?, is_muted = ?, tag_color = ?,
             permission_mode = ?, updated_at_ms = ?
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
        patch.sandboxContainerId !== undefined ? patch.sandboxContainerId || null : (cur.sandboxContainerId ?? null),
        patch.sandboxAgentDir !== undefined ? patch.sandboxAgentDir || null : (cur.sandboxAgentDir ?? null),
        patch.workingDir ?? cur.workingDir,
        patch.worktreeId !== undefined ? patch.worktreeId || null : (cur.worktreeId ?? null),
        patch.worktreePolicy !== undefined ? patch.worktreePolicy || null : (cur.worktreePolicy ?? null),
        patch.pendingWorktreeBaseRef !== undefined
          ? patch.pendingWorktreeBaseRef || null
          : (cur.pendingWorktreeBaseRef ?? null),
        patch.worktreeMaterialized !== undefined
          ? patch.worktreeMaterialized
            ? 1
            : 0
          : cur.worktreeMaterialized
            ? 1
            : 0,
        patch.projectId !== undefined ? patch.projectId || null : (cur.projectId ?? null),
        patch.isPinned !== undefined ? (patch.isPinned ? 1 : 0) : (cur.isPinned ? 1 : 0),
        patch.archivedAtMs !== undefined ? patch.archivedAtMs : (cur.archivedAtMs ?? null),
        patch.isUnread !== undefined ? (patch.isUnread ? 1 : 0) : (cur.isUnread ? 1 : 0),
        patch.isMuted !== undefined ? (patch.isMuted ? 1 : 0) : (cur.isMuted ? 1 : 0),
        patch.tagColor !== undefined ? patch.tagColor : (cur.tagColor ?? null),
        patch.permissionMode ?? cur.permissionMode,
        touchesSubstantive ? Date.now() : cur.updatedAtMs,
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
      this.db.prepare('DELETE FROM sr_work_ledgers WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_turn_queue WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sr_checkpoints WHERE session_id = ?').run(sessionId);
      if (this.fts5Enabled) {
        this.db.prepare('DELETE FROM sr_session_events_fts WHERE session_id = ?').run(sessionId);
      }
      const res = this.db.prepare('DELETE FROM sr_sessions WHERE id = ?').run(sessionId);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  archiveInactiveSessions(workspaceId: string, cutoffMs: number, excludeIds: Set<string>, nowMs = Date.now()): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM sr_sessions
         WHERE workspace_id = ?
           AND archived_at_ms IS NULL
           AND is_pinned = 0
           AND status != 'running'
           AND (session_kind IS NULL OR session_kind NOT IN ('project_control', 'orca_worker', 'workflow_node', 'flow_copilot'))
           AND updated_at_ms < ?`,
      )
      .all(workspaceId, cutoffMs) as Array<{ id: string }>;
    const archivedIds: string[] = [];
    const stmt = this.db.prepare('UPDATE sr_sessions SET archived_at_ms = ? WHERE id = ? AND archived_at_ms IS NULL');
    for (const r of rows) {
      if (excludeIds.has(r.id)) continue;
      const res = stmt.run(nowMs, r.id);
      if (Number(res.changes) > 0) archivedIds.push(r.id);
    }
    return archivedIds;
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
    if (this.fts5Enabled) {
      const extracted = extractSearchableEvent(topic, data);
      if (extracted) {
        try {
          this.db
            .prepare('INSERT INTO sr_session_events_fts(session_id, seq, role, text) VALUES (?, ?, ?, ?)')
            .run(sessionId, seq, extracted.role, extracted.text);
        } catch {
          // Non-fatal index error
        }
      }
    }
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

  getWorkLedger(sessionId: string): SessionWorkLedger | undefined {
    const row = this.db.prepare('SELECT ledger_json FROM sr_work_ledgers WHERE session_id = ?').get(sessionId) as
      | { ledger_json: string }
      | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.ledger_json) as SessionWorkLedger;
    } catch {
      return undefined;
    }
  }

  upsertWorkLedger(ledger: SessionWorkLedger): SessionWorkLedger {
    this.db
      .prepare(
        `INSERT INTO sr_work_ledgers(session_id, ledger_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET ledger_json = excluded.ledger_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(ledger.sessionId, JSON.stringify(ledger), ledger.updatedAtMs);
    return ledger;
  }

  enqueueTurn(sessionId: string, prompt: string, attachments?: QueuedTurnAttachment[]): QueuedTurnRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const posRow = this.db
        .prepare("SELECT COALESCE(MAX(position), 0) AS max_pos FROM sr_turn_queue WHERE session_id = ? AND status = 'queued'")
        .get(sessionId) as { max_pos: number };
      const rec: QueuedTurnRecord = {
        id: createPrefixedId(ID_PREFIXES.sessionQueueItem),
        sessionId,
        prompt,
        ...(attachments?.length ? { attachments } : {}),
        position: Number(posRow.max_pos) + 1,
        status: 'queued',
        createdAtMs: Date.now(),
      };
      this.db
        .prepare(
          `INSERT INTO sr_turn_queue(id, session_id, prompt, attachments_json, position, status, created_at_ms)
           VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
        )
        .run(
          rec.id,
          rec.sessionId,
          rec.prompt,
          rec.attachments ? JSON.stringify(rec.attachments) : null,
          rec.position,
          rec.createdAtMs,
        );
      this.db.exec('COMMIT');
      return rec;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getQueuedTurn(id: string): QueuedTurnRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sr_turn_queue WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapQueuedTurn(row) : undefined;
  }

  listQueuedTurns(sessionId: string, status: QueuedTurnStatus = 'queued'): QueuedTurnRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sr_turn_queue WHERE session_id = ? AND status = ? ORDER BY position ASC, created_at_ms ASC')
      .all(sessionId, status) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueuedTurn(r));
  }

  updateQueuedTurn(id: string, prompt: string): { status: 'updated' | 'not_found' | 'already_dispatched'; record?: QueuedTurnRecord } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.getQueuedTurn(id);
      if (!cur) {
        this.db.exec('COMMIT');
        return { status: 'not_found' };
      }
      if (cur.status !== 'queued') {
        this.db.exec('COMMIT');
        return { status: 'already_dispatched', record: cur };
      }
      this.db.prepare("UPDATE sr_turn_queue SET prompt = ? WHERE id = ? AND status = 'queued'").run(prompt, id);
      const updated = this.getQueuedTurn(id)!;
      this.db.exec('COMMIT');
      return { status: 'updated', record: updated };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  cancelQueuedTurn(id: string): { status: 'cancelled' | 'not_found' | 'already_dispatched'; record?: QueuedTurnRecord } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.getQueuedTurn(id);
      if (!cur) {
        this.db.exec('COMMIT');
        return { status: 'not_found' };
      }
      if (cur.status !== 'queued') {
        this.db.exec('COMMIT');
        return { status: 'already_dispatched', record: cur };
      }
      this.db.prepare("UPDATE sr_turn_queue SET status = 'cancelled' WHERE id = ? AND status = 'queued'").run(id);
      const updated = this.getQueuedTurn(id)!;
      this.db.exec('COMMIT');
      return { status: 'cancelled', record: updated };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  claimNextQueuedTurn(sessionId: string): QueuedTurnRecord | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          "SELECT * FROM sr_turn_queue WHERE session_id = ? AND status = 'queued' ORDER BY position ASC, created_at_ms ASC LIMIT 1",
        )
        .get(sessionId) as Record<string, unknown> | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const id = String(row.id);
      this.db.prepare("UPDATE sr_turn_queue SET status = 'dispatched' WHERE id = ?").run(id);
      const claimed = this.getQueuedTurn(id);
      this.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  claimSpecificQueuedTurn(id: string): { status: 'claimed' | 'not_found' | 'already_dispatched'; record?: QueuedTurnRecord } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this.getQueuedTurn(id);
      if (!cur) {
        this.db.exec('COMMIT');
        return { status: 'not_found' };
      }
      if (cur.status !== 'queued') {
        this.db.exec('COMMIT');
        return { status: 'already_dispatched', record: cur };
      }
      this.db.prepare("UPDATE sr_turn_queue SET status = 'dispatched' WHERE id = ? AND status = 'queued'").run(id);
      const claimed = this.getQueuedTurn(id)!;
      this.db.exec('COMMIT');
      return { status: 'claimed', record: claimed };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  insertCheckpoint(input: Omit<SessionCheckpointRecord, 'id' | 'createdAtMs'>): SessionCheckpointRecord {
    const rec: SessionCheckpointRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.sessionCheckpoint),
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO sr_checkpoints(id, session_id, turn_id, seq, prompt_preview, git_ref, working_dir, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.sessionId,
        rec.turnId,
        rec.seq,
        rec.promptPreview,
        rec.gitRef ?? null,
        rec.workingDir,
        rec.createdAtMs,
      );
    return rec;
  }

  getCheckpoint(checkpointId: string): SessionCheckpointRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sr_checkpoints WHERE id = ?').get(checkpointId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapCheckpoint(row) : undefined;
  }

  listCheckpoints(sessionId: string): SessionCheckpointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sr_checkpoints WHERE session_id = ? ORDER BY seq ASC, created_at_ms ASC')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCheckpoint(r));
  }

  truncateSessionAfterSeq(sessionId: string, keepUpToSeq: number): { deletedEvents: number; deletedCheckpoints: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const evRes = this.db
        .prepare('DELETE FROM sr_session_events WHERE session_id = ? AND seq > ?')
        .run(sessionId, keepUpToSeq);
      const cpRes = this.db
        .prepare('DELETE FROM sr_checkpoints WHERE session_id = ? AND seq >= ?')
        .run(sessionId, keepUpToSeq);
      if (this.fts5Enabled) {
        this.db
          .prepare('DELETE FROM sr_session_events_fts WHERE session_id = ? AND CAST(seq AS INTEGER) > ?')
          .run(sessionId, keepUpToSeq);
      }
      this.db
        .prepare('UPDATE sr_sessions SET last_seq = ?, updated_at_ms = ? WHERE id = ?')
        .run(keepUpToSeq, Date.now(), sessionId);
      this.db.exec('COMMIT');
      return {
        deletedEvents: Number(evRes.changes),
        deletedCheckpoints: Number(cpRes.changes),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  searchEvents(
    workspaceId: string,
    rawQuery: string,
    opts?: { sessionId?: string; limit?: number },
  ): SessionSearchHit[] {
    const q = rawQuery.trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const hits: SessionSearchHit[] = [];
    const seen = new Set<string>();

    if (this.fts5Enabled) {
      const ftsQuery = buildSafeFtsQuery(q);
      if (ftsQuery) {
        try {
          const sql = opts?.sessionId
            ? `SELECT f.session_id, s.title AS session_title, CAST(f.seq AS INTEGER) AS seq, f.role,
                      snippet(sr_session_events_fts, 3, '', '', '…', 24) AS snippet, e.created_at_ms
               FROM sr_session_events_fts f
               JOIN sr_sessions s ON s.id = f.session_id
               JOIN sr_session_events e ON e.session_id = f.session_id AND e.seq = CAST(f.seq AS INTEGER)
               WHERE s.workspace_id = ? AND f.session_id = ? AND sr_session_events_fts MATCH ?
               ORDER BY bm25(sr_session_events_fts), e.created_at_ms DESC
               LIMIT ?`
            : `SELECT f.session_id, s.title AS session_title, CAST(f.seq AS INTEGER) AS seq, f.role,
                      snippet(sr_session_events_fts, 3, '', '', '…', 24) AS snippet, e.created_at_ms
               FROM sr_session_events_fts f
               JOIN sr_sessions s ON s.id = f.session_id
               JOIN sr_session_events e ON e.session_id = f.session_id AND e.seq = CAST(f.seq AS INTEGER)
               WHERE s.workspace_id = ? AND sr_session_events_fts MATCH ?
               ORDER BY bm25(sr_session_events_fts), e.created_at_ms DESC
               LIMIT ?`;
          const rows = (
            opts?.sessionId
              ? this.db.prepare(sql).all(workspaceId, opts.sessionId, ftsQuery, limit)
              : this.db.prepare(sql).all(workspaceId, ftsQuery, limit)
          ) as Array<Record<string, unknown>>;
          for (const r of rows) {
            const key = `${String(r.session_id)}:${Number(r.seq)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hits.push({
              sessionId: String(r.session_id),
              sessionTitle: String(r.session_title),
              seq: Number(r.seq),
              role: String(r.role),
              snippet: String(r.snippet ?? ''),
              createdAtMs: Number(r.created_at_ms),
            });
          }
        } catch {
          // Fall through to LIKE fallback on unusual query syntax
        }
      }
    }

    // Supplement with case-insensitive LIKE scan so CJK substrings & special symbols always match reliably
    if (hits.length < limit) {
      const remaining = limit - hits.length;
      const likePattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      const sql = opts?.sessionId
        ? `SELECT e.session_id, s.title AS session_title, e.seq, e.topic, e.payload_json, e.created_at_ms
           FROM sr_session_events e
           JOIN sr_sessions s ON s.id = e.session_id
           WHERE s.workspace_id = ? AND e.session_id = ? AND e.payload_json LIKE ? ESCAPE '\\'
           ORDER BY e.created_at_ms DESC
           LIMIT ?`
        : `SELECT e.session_id, s.title AS session_title, e.seq, e.topic, e.payload_json, e.created_at_ms
           FROM sr_session_events e
           JOIN sr_sessions s ON s.id = e.session_id
           WHERE s.workspace_id = ? AND e.payload_json LIKE ? ESCAPE '\\'
           ORDER BY e.created_at_ms DESC
           LIMIT ?`;
      const rows = (
        opts?.sessionId
          ? this.db.prepare(sql).all(workspaceId, opts.sessionId, likePattern, remaining * 2)
          : this.db.prepare(sql).all(workspaceId, likePattern, remaining * 2)
      ) as Array<Record<string, unknown>>;
      for (const r of rows) {
        if (hits.length >= limit) break;
        const key = `${String(r.session_id)}:${Number(r.seq)}`;
        if (seen.has(key)) continue;
        let extracted: { role: string; text: string } | null = null;
        try {
          extracted = extractSearchableEvent(String(r.topic), JSON.parse(String(r.payload_json)));
        } catch {
          continue;
        }
        if (!extracted || !extracted.text.toLowerCase().includes(q.toLowerCase())) continue;
        seen.add(key);
        hits.push({
          sessionId: String(r.session_id),
          sessionTitle: String(r.session_title),
          seq: Number(r.seq),
          role: extracted.role,
          snippet: buildExcerptSnippet(extracted.text, q),
          createdAtMs: Number(r.created_at_ms),
        });
      }
    }

    return hits;
  }

  private mapQueuedTurn(row: Record<string, unknown>): QueuedTurnRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      prompt: String(row.prompt),
      ...(row.attachments_json
        ? { attachments: JSON.parse(String(row.attachments_json)) as QueuedTurnAttachment[] }
        : {}),
      position: Number(row.position),
      status: row.status as QueuedTurnStatus,
      createdAtMs: Number(row.created_at_ms),
    };
  }

  private mapCheckpoint(row: Record<string, unknown>): SessionCheckpointRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      seq: Number(row.seq),
      promptPreview: String(row.prompt_preview),
      ...(row.git_ref ? { gitRef: String(row.git_ref) } : {}),
      workingDir: String(row.working_dir),
      createdAtMs: Number(row.created_at_ms),
    };
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    const lastMessagePreview = extractLastMessagePreview(row.last_event_payload_json);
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
      ...(row.worktree_policy ? { worktreePolicy: row.worktree_policy as WorktreeCreationPolicy } : {}),
      ...(row.pending_worktree_base_ref ? { pendingWorktreeBaseRef: String(row.pending_worktree_base_ref) } : {}),
      ...(Number(row.worktree_materialized) === 1 ? { worktreeMaterialized: true } : {}),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      ...(row.session_kind ? { sessionKind: row.session_kind as SessionKind } : {}),
      ...(row.teammate_slug ? { teammateSlug: String(row.teammate_slug) } : {}),
      ...(row.capability_overlay_json
        ? { capabilityOverlay: JSON.parse(String(row.capability_overlay_json)) as WorkflowCapabilityOverlay }
        : {}),
      ...(row.context_snapshot_id ? { contextSnapshotId: String(row.context_snapshot_id) } : {}),
      ...(Number(row.is_pinned) === 1 ? { isPinned: true } : {}),
      ...(row.archived_at_ms !== null && row.archived_at_ms !== undefined ? { archivedAtMs: Number(row.archived_at_ms) } : {}),
      ...(Number(row.is_unread) === 1 ? { isUnread: true } : {}),
      ...(Number(row.is_muted) === 1 ? { isMuted: true } : {}),
      ...(row.tag_color ? { tagColor: row.tag_color as SidebarTagColor } : {}),
      permissionMode: row.permission_mode as PermissionMode,
      status: row.status as SessionStatus,
      lastSeq: Number(row.last_seq),
      ...(lastMessagePreview ? { lastMessagePreview } : {}),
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
