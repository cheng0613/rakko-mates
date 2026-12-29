import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type OrcaDeliveryMode,
  type OrcaQueueDirection,
  type OrcaQueueMessageRecord,
  type OrcaQueueStatus,
  type OrcaReportRecord,
  type OrcaReportStatusHint,
  type OrcaSavedTeamMemberSpec,
  type OrcaSavedTeamRecord,
  type OrcaTeamRecord,
  type OrcaTeamStatus,
  type OrcaWorkerRecord,
  type OrcaWorkerStatus,
  type OrcaWorktreeMode,
  type PermissionMode,
  type RuntimeKind,
} from '@rakko/contracts';

export interface OrcaDispatchRecord {
  id: string;
  teamId: string;
  workerId: string;
  epoch: number;
  batchId?: string;
  status: 'running' | 'reported' | 'completed' | 'failed' | 'stopped';
  reportFulfilled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OrcaHumanInterventionRecord {
  id: string;
  teamId: string;
  workerId: string;
  actorUserId: string;
  message: string;
  consumedByLead: boolean;
  createdAtMs: number;
}

export interface OrcaSagaRecord {
  id: string;
  teamId: string;
  operation: string;
  status: 'running' | 'completed' | 'compensated' | 'failed';
  stepsJson: string;
  errorMessage?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Exclusive SQLite repository for services/orca-coordinator (orca_* tables only, SVC-01/SVC-04). */
export class OrcaCoordinatorRepository {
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
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orca_teams (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT,
        lead_session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
        status TEXT NOT NULL DEFAULT 'active',
        focused_worker_id TEXT,
        working_dir TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orca_teams_lead ON orca_teams(lead_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_orca_teams_ws ON orca_teams(workspace_id, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS orca_workers (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        label TEXT NOT NULL,
        harness TEXT NOT NULL DEFAULT 'pi',
        model_group TEXT NOT NULL DEFAULT 'standard',
        permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
        execution_node_id TEXT NOT NULL DEFAULT 'local',
        worktree_mode TEXT NOT NULL DEFAULT 'isolated_worktree',
        worktree_id TEXT,
        worktree_branch TEXT,
        working_dir TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'created',
        active_dispatch_epoch INTEGER NOT NULL DEFAULT 0,
        report_fulfilled INTEGER NOT NULL DEFAULT 0,
        queue_paused INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        human_intervened_at_ms INTEGER,
        human_intervention_summary TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orca_workers_team ON orca_workers(team_id, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS orca_dispatches (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        batch_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        report_fulfilled INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(worker_id, epoch)
      );
      CREATE INDEX IF NOT EXISTS idx_orca_dispatches_batch ON orca_dispatches(team_id, batch_id);

      CREATE TABLE IF NOT EXISTS orca_queue_versions (
        target_session_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (target_session_id, direction)
      );

      CREATE TABLE IF NOT EXISTS orca_message_queue (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        sender_session_id TEXT,
        worker_id TEXT,
        direction TEXT NOT NULL,
        content TEXT NOT NULL,
        delivery TEXT NOT NULL DEFAULT 'queue',
        status TEXT NOT NULL DEFAULT 'pending',
        position INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        silent INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orca_queue_target ON orca_message_queue(target_session_id, direction, status, position ASC, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS orca_reports (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        worker_label TEXT NOT NULL,
        worker_role TEXT NOT NULL,
        dispatch_epoch INTEGER NOT NULL,
        status_hint TEXT NOT NULL DEFAULT 'info',
        content TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        silent INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orca_reports_team ON orca_reports(team_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS orca_human_interventions (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        message TEXT NOT NULL,
        consumed_by_lead INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orca_human_int_team ON orca_human_interventions(team_id, consumed_by_lead, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS orca_saved_teams (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        default_permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
        members_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, name)
      );

      CREATE TABLE IF NOT EXISTS orca_sagas (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orca_outbox_events (
        event_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS orca_idempotency_keys (
        key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `);
  }

  // --- Teams ---

  private mapTeamRow(row: Record<string, unknown>): OrcaTeamRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      ...(typeof row.project_id === 'string' && row.project_id ? { projectId: row.project_id } : {}),
      leadSessionId: String(row.lead_session_id),
      title: String(row.title),
      defaultPermissionMode: row.default_permission_mode as PermissionMode,
      status: row.status as OrcaTeamStatus,
      ...(typeof row.focused_worker_id === 'string' && row.focused_worker_id
        ? { focusedWorkerId: row.focused_worker_id }
        : {}),
      workingDir: String(row.working_dir),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  insertTeam(input: {
    workspaceId: string;
    projectId?: string;
    leadSessionId: string;
    title: string;
    defaultPermissionMode: PermissionMode;
    workingDir: string;
    nowMs?: number;
  }): OrcaTeamRecord {
    const nowMs = input.nowMs ?? Date.now();
    const id = createPrefixedId(ID_PREFIXES.orcaTeam, nowMs);
    this.db
      .prepare(
        `INSERT INTO orca_teams
         (id, workspace_id, project_id, lead_session_id, title, default_permission_mode, status, working_dir, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId ?? null,
        input.leadSessionId,
        input.title,
        input.defaultPermissionMode,
        input.workingDir,
        nowMs,
        nowMs,
      );
    return this.getTeamById(id)!;
  }

  getTeamById(teamId: string): OrcaTeamRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_teams WHERE id = ?').get(teamId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTeamRow(row) : null;
  }

  getActiveTeamByLeadSession(leadSessionId: string): OrcaTeamRecord | null {
    const row = this.db
      .prepare("SELECT * FROM orca_teams WHERE lead_session_id = ? AND status = 'active' ORDER BY created_at_ms DESC LIMIT 1")
      .get(leadSessionId) as Record<string, unknown> | undefined;
    return row ? this.mapTeamRow(row) : null;
  }

  listTeams(workspaceId: string, includeEnded = false): OrcaTeamRecord[] {
    const rows = includeEnded
      ? (this.db
          .prepare('SELECT * FROM orca_teams WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
          .all(workspaceId) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM orca_teams WHERE workspace_id = ? AND status = 'active' ORDER BY updated_at_ms DESC")
          .all(workspaceId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapTeamRow(r));
  }

  updateTeam(
    teamId: string,
    patch: { status?: OrcaTeamStatus; focusedWorkerId?: string | null; title?: string },
  ): OrcaTeamRecord | null {
    const existing = this.getTeamById(teamId);
    if (!existing) return null;
    const nowMs = Date.now();
    this.db
      .prepare(
        `UPDATE orca_teams
         SET status = ?, focused_worker_id = ?, title = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.focusedWorkerId === undefined ? (existing.focusedWorkerId ?? null) : patch.focusedWorkerId,
        patch.title ?? existing.title,
        nowMs,
        teamId,
      );
    return this.getTeamById(teamId);
  }

  // --- Workers ---

  private mapWorkerRow(row: Record<string, unknown>): OrcaWorkerRecord {
    const sessionId = String(row.session_id);
    const pendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orca_message_queue
         WHERE target_session_id = ? AND direction = 'lead_to_worker' AND status IN ('pending', 'paused')`,
      )
      .get(sessionId) as { cnt?: number } | undefined;
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      workspaceId: String(row.workspace_id),
      sessionId,
      role: String(row.role),
      label: String(row.label),
      harness: row.harness as RuntimeKind,
      modelGroup: String(row.model_group),
      permissionMode: row.permission_mode as PermissionMode,
      executionNodeId: String(row.execution_node_id),
      worktreeMode: row.worktree_mode as OrcaWorktreeMode,
      ...(typeof row.worktree_id === 'string' && row.worktree_id ? { worktreeId: row.worktree_id } : {}),
      ...(typeof row.worktree_branch === 'string' && row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
      workingDir: String(row.working_dir),
      status: row.status as OrcaWorkerStatus,
      activeDispatchEpoch: Number(row.active_dispatch_epoch),
      reportFulfilled: Number(row.report_fulfilled) === 1,
      queuePaused: Number(row.queue_paused) === 1,
      pendingQueueCount: Number(pendingRow?.cnt ?? 0),
      ...(typeof row.last_error === 'string' && row.last_error ? { lastError: row.last_error } : {}),
      ...(typeof row.human_intervened_at_ms === 'number' ? { humanIntervenedAtMs: row.human_intervened_at_ms } : {}),
      ...(typeof row.human_intervention_summary === 'string' && row.human_intervention_summary
        ? { humanInterventionSummary: row.human_intervention_summary }
        : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  insertWorker(input: {
    id?: string;
    teamId: string;
    workspaceId: string;
    sessionId: string;
    role: string;
    label: string;
    harness: RuntimeKind;
    modelGroup: string;
    permissionMode: PermissionMode;
    executionNodeId: string;
    worktreeMode: OrcaWorktreeMode;
    worktreeId?: string;
    worktreeBranch?: string;
    workingDir: string;
    status?: OrcaWorkerStatus;
    nowMs?: number;
  }): OrcaWorkerRecord {
    const nowMs = input.nowMs ?? Date.now();
    const id = input.id ?? createPrefixedId(ID_PREFIXES.orcaWorker, nowMs);
    this.db
      .prepare(
        `INSERT INTO orca_workers
         (id, team_id, workspace_id, session_id, role, label, harness, model_group, permission_mode, execution_node_id,
          worktree_mode, worktree_id, worktree_branch, working_dir, status, active_dispatch_epoch, report_fulfilled,
          queue_paused, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
      )
      .run(
        id,
        input.teamId,
        input.workspaceId,
        input.sessionId,
        input.role,
        input.label,
        input.harness,
        input.modelGroup,
        input.permissionMode,
        input.executionNodeId,
        input.worktreeMode,
        input.worktreeId ?? null,
        input.worktreeBranch ?? null,
        input.workingDir,
        input.status ?? 'idle',
        nowMs,
        nowMs,
      );
    return this.getWorkerById(id)!;
  }

  getWorkerById(workerId: string): OrcaWorkerRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_workers WHERE id = ?').get(workerId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkerRow(row) : null;
  }

  getWorkerBySessionId(sessionId: string): OrcaWorkerRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_workers WHERE session_id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkerRow(row) : null;
  }

  listWorkers(teamId: string, includeArchived = false): OrcaWorkerRecord[] {
    const rows = includeArchived
      ? (this.db
          .prepare('SELECT * FROM orca_workers WHERE team_id = ? ORDER BY created_at_ms ASC')
          .all(teamId) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM orca_workers WHERE team_id = ? AND status != 'archived' ORDER BY created_at_ms ASC")
          .all(teamId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapWorkerRow(r));
  }

  updateWorker(
    workerId: string,
    patch: {
      role?: string;
      label?: string;
      harness?: RuntimeKind;
      modelGroup?: string;
      permissionMode?: PermissionMode;
      executionNodeId?: string;
      status?: OrcaWorkerStatus;
      activeDispatchEpoch?: number;
      reportFulfilled?: boolean;
      queuePaused?: boolean;
      lastError?: string | null;
      humanIntervenedAtMs?: number;
      humanInterventionSummary?: string;
      worktreeId?: string | null;
      worktreeBranch?: string | null;
    },
  ): OrcaWorkerRecord | null {
    const existing = this.getWorkerById(workerId);
    if (!existing) return null;
    const nowMs = Date.now();
    this.db
      .prepare(
        `UPDATE orca_workers
         SET role = ?, label = ?, harness = ?, model_group = ?, permission_mode = ?, execution_node_id = ?,
             status = ?, active_dispatch_epoch = ?, report_fulfilled = ?, queue_paused = ?,
             last_error = ?, human_intervened_at_ms = ?, human_intervention_summary = ?,
             worktree_id = ?, worktree_branch = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.role ?? existing.role,
        patch.label ?? existing.label,
        patch.harness ?? existing.harness,
        patch.modelGroup ?? existing.modelGroup,
        patch.permissionMode ?? existing.permissionMode,
        patch.executionNodeId ?? existing.executionNodeId,
        patch.status ?? existing.status,
        patch.activeDispatchEpoch ?? existing.activeDispatchEpoch,
        (patch.reportFulfilled ?? existing.reportFulfilled) ? 1 : 0,
        (patch.queuePaused ?? existing.queuePaused) ? 1 : 0,
        patch.lastError === undefined ? (existing.lastError ?? null) : patch.lastError,
        patch.humanIntervenedAtMs ?? existing.humanIntervenedAtMs ?? null,
        patch.humanInterventionSummary ?? existing.humanInterventionSummary ?? null,
        patch.worktreeId === undefined ? (existing.worktreeId ?? null) : patch.worktreeId,
        patch.worktreeBranch === undefined ? (existing.worktreeBranch ?? null) : patch.worktreeBranch,
        nowMs,
        workerId,
      );
    return this.getWorkerById(workerId);
  }

  // --- Dispatches ---

  upsertDispatch(input: {
    teamId: string;
    workerId: string;
    epoch: number;
    batchId?: string;
    status: OrcaDispatchRecord['status'];
    reportFulfilled: boolean;
  }): OrcaDispatchRecord {
    const nowMs = Date.now();
    const existing = this.db
      .prepare('SELECT id FROM orca_dispatches WHERE worker_id = ? AND epoch = ?')
      .get(input.workerId, input.epoch) as { id?: string } | undefined;
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.orcaDispatch, nowMs);
    if (existing?.id) {
      this.db
        .prepare(
          'UPDATE orca_dispatches SET batch_id = COALESCE(?, batch_id), status = ?, report_fulfilled = ?, updated_at_ms = ? WHERE id = ?',
        )
        .run(input.batchId ?? null, input.status, input.reportFulfilled ? 1 : 0, nowMs, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO orca_dispatches (id, team_id, worker_id, epoch, batch_id, status, report_fulfilled, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.teamId,
          input.workerId,
          input.epoch,
          input.batchId ?? null,
          input.status,
          input.reportFulfilled ? 1 : 0,
          nowMs,
          nowMs,
        );
    }
    return {
      id,
      teamId: input.teamId,
      workerId: input.workerId,
      epoch: input.epoch,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      status: input.status,
      reportFulfilled: input.reportFulfilled,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  }

  listDispatchesByBatch(teamId: string, batchId: string): OrcaDispatchRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM orca_dispatches WHERE team_id = ? AND batch_id = ? ORDER BY created_at_ms ASC')
      .all(teamId, batchId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      teamId: String(r.team_id),
      workerId: String(r.worker_id),
      epoch: Number(r.epoch),
      ...(typeof r.batch_id === 'string' && r.batch_id ? { batchId: r.batch_id } : {}),
      status: r.status as OrcaDispatchRecord['status'],
      reportFulfilled: Number(r.report_fulfilled) === 1,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  // --- Bidirectional Persistent Queue (CT-05) ---

  getQueueVersion(targetSessionId: string, direction: OrcaQueueDirection): number {
    const row = this.db
      .prepare('SELECT version FROM orca_queue_versions WHERE target_session_id = ? AND direction = ?')
      .get(targetSessionId, direction) as { version?: number } | undefined;
    return Number(row?.version ?? 1);
  }

  setQueueVersion(targetSessionId: string, direction: OrcaQueueDirection, version: number): void {
    this.db
      .prepare(
        `INSERT INTO orca_queue_versions (target_session_id, direction, version) VALUES (?, ?, ?)
         ON CONFLICT(target_session_id, direction) DO UPDATE SET version = excluded.version`,
      )
      .run(targetSessionId, direction, version);
  }

  private mapQueueRow(row: Record<string, unknown>): OrcaQueueMessageRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      targetSessionId: String(row.target_session_id),
      ...(typeof row.sender_session_id === 'string' && row.sender_session_id
        ? { senderSessionId: row.sender_session_id }
        : {}),
      ...(typeof row.worker_id === 'string' && row.worker_id ? { workerId: row.worker_id } : {}),
      direction: row.direction as OrcaQueueDirection,
      content: String(row.content),
      delivery: row.delivery as OrcaDeliveryMode,
      status: row.status as OrcaQueueStatus,
      position: Number(row.position),
      priority: Number(row.priority),
      ...(typeof row.batch_id === 'string' && row.batch_id ? { batchId: row.batch_id } : {}),
      silent: Number(row.silent) === 1,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  listQueueMessages(targetSessionId: string, direction: OrcaQueueDirection, includeInactive = false): OrcaQueueMessageRecord[] {
    const rows = includeInactive
      ? (this.db
          .prepare(
            `SELECT * FROM orca_message_queue
             WHERE target_session_id = ? AND direction = ?
             ORDER BY CASE WHEN status IN ('pending', 'paused') THEN 0 ELSE 1 END, position ASC, created_at_ms ASC`,
          )
          .all(targetSessionId, direction) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM orca_message_queue
             WHERE target_session_id = ? AND direction = ? AND status IN ('pending', 'paused')
             ORDER BY position ASC, created_at_ms ASC`,
          )
          .all(targetSessionId, direction) as Record<string, unknown>[]);
    return rows.map((r) => this.mapQueueRow(r));
  }

  getQueueMessageById(id: string): OrcaQueueMessageRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_message_queue WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapQueueRow(row) : null;
  }

  enqueueMessage(input: {
    teamId: string;
    targetSessionId: string;
    senderSessionId?: string;
    workerId?: string;
    direction: OrcaQueueDirection;
    content: string;
    delivery?: OrcaDeliveryMode;
    priority?: number;
    insertAtFront?: boolean;
    batchId?: string;
    silent?: boolean;
  }): { message: OrcaQueueMessageRecord; version: number } {
    const nowMs = Date.now();
    const id = createPrefixedId(ID_PREFIXES.orcaQueueItem, nowMs);
    const active = this.listQueueMessages(input.targetSessionId, input.direction, false);
    const nextVersion = this.getQueueVersion(input.targetSessionId, input.direction) + 1;

    let pos = active.length;
    if (input.insertAtFront) {
      pos = 0;
      const bump = this.db.prepare('UPDATE orca_message_queue SET position = position + 1, updated_at_ms = ? WHERE id = ?');
      for (const existing of active) {
        bump.run(nowMs, existing.id);
      }
    }

    this.db
      .prepare(
        `INSERT INTO orca_message_queue
         (id, team_id, target_session_id, sender_session_id, worker_id, direction, content, delivery, status, position, priority, batch_id, silent, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.teamId,
        input.targetSessionId,
        input.senderSessionId ?? null,
        input.workerId ?? null,
        input.direction,
        input.content,
        input.delivery ?? 'queue',
        pos,
        input.priority ?? 0,
        input.batchId ?? null,
        input.silent ? 1 : 0,
        nowMs,
        nowMs,
      );
    this.setQueueVersion(input.targetSessionId, input.direction, nextVersion);
    return { message: this.getQueueMessageById(id)!, version: nextVersion };
  }

  persistQueueMutation(
    targetSessionId: string,
    direction: OrcaQueueDirection,
    nextVersion: number,
    items: Array<{ id: string; content: string; status: OrcaQueueStatus }>,
  ): void {
    const nowMs = Date.now();
    const upd = this.db.prepare(
      'UPDATE orca_message_queue SET content = ?, status = ?, position = ?, updated_at_ms = ? WHERE id = ?',
    );
    let activeIdx = 0;
    for (const item of items) {
      const pos = item.status === 'pending' || item.status === 'paused' ? activeIdx++ : 9999;
      upd.run(item.content, item.status, pos, nowMs, item.id);
    }
    this.setQueueVersion(targetSessionId, direction, nextVersion);
  }

  // --- Reports (read_report) ---

  insertReport(input: {
    teamId: string;
    workerId: string;
    workerLabel: string;
    workerRole: string;
    dispatchEpoch: number;
    statusHint: OrcaReportStatusHint;
    content: string;
    artifacts?: string[];
    silent?: boolean;
  }): OrcaReportRecord {
    const nowMs = Date.now();
    const id = createPrefixedId(ID_PREFIXES.orcaReport, nowMs);
    this.db
      .prepare(
        `INSERT INTO orca_reports
         (id, team_id, worker_id, worker_label, worker_role, dispatch_epoch, status_hint, content, artifacts_json, silent, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.teamId,
        input.workerId,
        input.workerLabel,
        input.workerRole,
        input.dispatchEpoch,
        input.statusHint,
        input.content,
        JSON.stringify(input.artifacts ?? []),
        input.silent ? 1 : 0,
        nowMs,
      );
    return this.getReportById(id)!;
  }

  getReportById(reportId: string): OrcaReportRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_reports WHERE id = ?').get(reportId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      workerId: String(row.worker_id),
      workerLabel: String(row.worker_label),
      workerRole: String(row.worker_role),
      dispatchEpoch: Number(row.dispatch_epoch),
      statusHint: row.status_hint as OrcaReportStatusHint,
      content: String(row.content),
      artifacts: JSON.parse(typeof row.artifacts_json === 'string' ? row.artifacts_json : '[]') as string[],
      silent: Number(row.silent) === 1,
      createdAtMs: Number(row.created_at_ms),
    };
  }

  // --- Human Interventions (CT-09) ---

  insertHumanIntervention(input: {
    teamId: string;
    workerId: string;
    actorUserId: string;
    message: string;
  }): OrcaHumanInterventionRecord {
    const nowMs = Date.now();
    const id = createPrefixedId(ID_PREFIXES.sessionEvent, nowMs);
    this.db
      .prepare(
        `INSERT INTO orca_human_interventions (id, team_id, worker_id, actor_user_id, message, consumed_by_lead, created_at_ms)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(id, input.teamId, input.workerId, input.actorUserId, input.message, nowMs);
    return {
      id,
      teamId: input.teamId,
      workerId: input.workerId,
      actorUserId: input.actorUserId,
      message: input.message,
      consumedByLead: false,
      createdAtMs: nowMs,
    };
  }

  consumePendingHumanInterventions(teamId: string, workerId?: string): OrcaHumanInterventionRecord[] {
    const rows = workerId
      ? (this.db
          .prepare(
            `SELECT * FROM orca_human_interventions
             WHERE team_id = ? AND worker_id = ? AND consumed_by_lead = 0
             ORDER BY created_at_ms ASC`,
          )
          .all(teamId, workerId) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM orca_human_interventions
             WHERE team_id = ? AND consumed_by_lead = 0
             ORDER BY created_at_ms ASC`,
          )
          .all(teamId) as Record<string, unknown>[]);
    if (rows.length > 0) {
      const mark = this.db.prepare('UPDATE orca_human_interventions SET consumed_by_lead = 1 WHERE id = ?');
      for (const r of rows) mark.run(String(r.id));
    }
    return rows.map((r) => ({
      id: String(r.id),
      teamId: String(r.team_id),
      workerId: String(r.worker_id),
      actorUserId: String(r.actor_user_id),
      message: String(r.message),
      consumedByLead: true,
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  // --- Saved Teams (Cindy save_team / list_saved_teams / delete_saved_team) ---

  private mapSavedTeamRow(row: Record<string, unknown>): OrcaSavedTeamRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      name: String(row.name),
      revision: Number(row.revision),
      defaultPermissionMode: row.default_permission_mode as PermissionMode,
      members: JSON.parse(typeof row.members_json === 'string' ? row.members_json : '[]') as OrcaSavedTeamMemberSpec[],
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  listSavedTeams(workspaceId: string): OrcaSavedTeamRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM orca_saved_teams WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSavedTeamRow(r));
  }

  getSavedTeamById(id: string): OrcaSavedTeamRecord | null {
    const row = this.db.prepare('SELECT * FROM orca_saved_teams WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSavedTeamRow(row) : null;
  }

  upsertSavedTeam(input: {
    id?: string;
    workspaceId: string;
    name: string;
    defaultPermissionMode: PermissionMode;
    members: OrcaSavedTeamMemberSpec[];
  }): OrcaSavedTeamRecord {
    const nowMs = Date.now();
    const existing = input.id
      ? this.getSavedTeamById(input.id)
      : ((this.db
          .prepare('SELECT * FROM orca_saved_teams WHERE workspace_id = ? AND name = ?')
          .get(input.workspaceId, input.name) as Record<string, unknown> | undefined)
          ? this.mapSavedTeamRow(
              this.db
                .prepare('SELECT * FROM orca_saved_teams WHERE workspace_id = ? AND name = ?')
                .get(input.workspaceId, input.name) as Record<string, unknown>,
            )
          : null);

    if (existing) {
      this.db
        .prepare(
          `UPDATE orca_saved_teams
           SET name = ?, revision = ?, default_permission_mode = ?, members_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          existing.revision + 1,
          input.defaultPermissionMode,
          JSON.stringify(input.members),
          nowMs,
          existing.id,
        );
      return this.getSavedTeamById(existing.id)!;
    }

    const id = createPrefixedId(ID_PREFIXES.orcaSavedTeam, nowMs);
    this.db
      .prepare(
        `INSERT INTO orca_saved_teams (id, workspace_id, name, revision, default_permission_mode, members_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(id, input.workspaceId, input.name, input.defaultPermissionMode, JSON.stringify(input.members), nowMs, nowMs);
    return this.getSavedTeamById(id)!;
  }

  deleteSavedTeam(workspaceId: string, savedTeamId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM orca_saved_teams WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, savedTeamId);
    return Number(res.changes) > 0;
  }

  // --- Saga Log (SVC-06) ---

  recordSaga(input: {
    id?: string;
    teamId: string;
    operation: string;
    status: OrcaSagaRecord['status'];
    steps: unknown[];
    errorMessage?: string;
  }): OrcaSagaRecord {
    const nowMs = Date.now();
    const id = input.id ?? createPrefixedId(ID_PREFIXES.saga, nowMs);
    const existing = this.db.prepare('SELECT id FROM orca_sagas WHERE id = ?').get(id) as { id?: string } | undefined;
    if (existing?.id) {
      this.db
        .prepare('UPDATE orca_sagas SET status = ?, steps_json = ?, error_message = ?, updated_at_ms = ? WHERE id = ?')
        .run(input.status, JSON.stringify(input.steps), input.errorMessage ?? null, nowMs, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO orca_sagas (id, team_id, operation, status, steps_json, error_message, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.teamId, input.operation, input.status, JSON.stringify(input.steps), input.errorMessage ?? null, nowMs, nowMs);
    }
    return {
      id,
      teamId: input.teamId,
      operation: input.operation,
      status: input.status,
      stepsJson: JSON.stringify(input.steps),
      ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  }

  listSagas(teamId: string): OrcaSagaRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM orca_sagas WHERE team_id = ? ORDER BY created_at_ms DESC')
      .all(teamId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      teamId: String(r.team_id),
      operation: String(r.operation),
      status: r.status as OrcaSagaRecord['status'],
      stepsJson: String(r.steps_json),
      ...(typeof r.error_message === 'string' && r.error_message ? { errorMessage: r.error_message } : {}),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
