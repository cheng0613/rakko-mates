import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ProjectWorkflowBinding,
  type WorkflowDefinitionStatus,
  type WorkflowDriver,
  type WorkflowDslV1,
  type WorkflowNodeType,
  type WorkflowRecord,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStepRunRecord,
  type WorkflowStepStatus,
  type WorkflowVisibility,
} from '@rakko/contracts';

/** Exclusive workflow-orchestrator SQLite repository (only touches wf_* tables). */
export class WorkflowOrchestratorRepository {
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
      CREATE TABLE IF NOT EXISTS wf_definitions (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL,
        driver TEXT NOT NULL DEFAULT 'rakko_native',
        is_default INTEGER NOT NULL DEFAULT 1,
        shadow_version INTEGER,
        status TEXT NOT NULL DEFAULT 'draft',
        visibility TEXT NOT NULL DEFAULT 'workspace',
        definition_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug, version)
      );
      CREATE INDEX IF NOT EXISTS idx_wf_defs_ws_slug ON wf_definitions(workspace_id, slug, version DESC);

      CREATE TABLE IF NOT EXISTS wf_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        workflow_slug TEXT NOT NULL,
        workflow_version INTEGER NOT NULL,
        project_id TEXT,
        working_dir TEXT NOT NULL,
        workspace_run_id TEXT,
        parent_run_id TEXT,
        replay_from_node_id TEXT,
        root_run_id TEXT NOT NULL,
        call_stack_depth INTEGER NOT NULL DEFAULT 0,
        actor_user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL DEFAULT '{}',
        definition_snapshot_json TEXT NOT NULL,
        budget_cap_micros INTEGER NOT NULL,
        spent_micros INTEGER NOT NULL DEFAULT 0,
        preview_urls_json TEXT NOT NULL DEFAULT '[]',
        preview_asset_uris_json TEXT NOT NULL DEFAULT '[]',
        pending_gate_node_id TEXT,
        error TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wf_runs_ws ON wf_runs(workspace_id, started_at_ms DESC);

      CREATE TABLE IF NOT EXISTS wf_step_runs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        node_type TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        reused_from_step_id TEXT,
        input_json TEXT,
        output_json TEXT,
        error TEXT,
        preview_asset_uris_json TEXT NOT NULL DEFAULT '[]',
        cost_micros INTEGER NOT NULL DEFAULT 0,
        started_at_ms INTEGER,
        finished_at_ms INTEGER,
        UNIQUE(run_id, node_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS idx_wf_steps_run ON wf_step_runs(run_id, node_id, attempt DESC);

      CREATE TABLE IF NOT EXISTS wf_outbox_events (
        event_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS wf_idempotency_keys (
        key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wf_project_bindings (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        workflow_slug TEXT NOT NULL,
        pinned_version INTEGER,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, project_id, workflow_id)
      );
      CREATE INDEX IF NOT EXISTS idx_wf_proj_bindings ON wf_project_bindings(workspace_id, project_id);
    `);

    const safeAlter = (sql: string) => {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    };
    safeAlter('ALTER TABLE wf_definitions ADD COLUMN project_id TEXT');
    safeAlter('ALTER TABLE wf_definitions ADD COLUMN last_verified_run_id TEXT');
    safeAlter('ALTER TABLE wf_definitions ADD COLUMN last_verified_at_ms INTEGER');
    safeAlter('ALTER TABLE wf_runs ADD COLUMN is_test_run INTEGER NOT NULL DEFAULT 0');
    safeAlter('ALTER TABLE wf_runs ADD COLUMN context_snapshot_id TEXT');
    safeAlter('ALTER TABLE wf_step_runs ADD COLUMN session_id TEXT');
    safeAlter('ALTER TABLE wf_step_runs ADD COLUMN child_run_id TEXT');
  }

  private mapDefRow(r: Record<string, unknown>): WorkflowRecord {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      workspaceId: String(r.workspace_id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      slug: String(r.slug),
      name: String(r.name),
      version: Number(r.version),
      driver: String(r.driver) as WorkflowDriver,
      isDefault: Number(r.is_default) === 1,
      ...(r.shadow_version !== null && r.shadow_version !== undefined
        ? { shadowVersion: Number(r.shadow_version) }
        : {}),
      status: String(r.status) as WorkflowDefinitionStatus,
      visibility: String(r.visibility) as WorkflowVisibility,
      definition: JSON.parse(String(r.definition_json)) as WorkflowDslV1,
      ...(r.last_verified_run_id ? { lastVerifiedRunId: String(r.last_verified_run_id) } : {}),
      ...(r.last_verified_at_ms !== null && r.last_verified_at_ms !== undefined
        ? { lastVerifiedAtMs: Number(r.last_verified_at_ms) }
        : {}),
      createdBy: String(r.created_by),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  private mapRunRow(r: Record<string, unknown>): WorkflowRunRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      workflowId: String(r.workflow_id),
      workflowSlug: String(r.workflow_slug),
      workflowVersion: Number(r.workflow_version),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      workingDir: String(r.working_dir),
      ...(r.workspace_run_id ? { workspaceRunId: String(r.workspace_run_id) } : {}),
      ...(r.parent_run_id ? { parentRunId: String(r.parent_run_id) } : {}),
      ...(r.replay_from_node_id ? { replayFromNodeId: String(r.replay_from_node_id) } : {}),
      ...(r.context_snapshot_id ? { contextSnapshotId: String(r.context_snapshot_id) } : {}),
      rootRunId: String(r.root_run_id),
      callStackDepth: Number(r.call_stack_depth),
      actorUserId: String(r.actor_user_id),
      isTestRun: Number(r.is_test_run ?? 0) === 1,
      status: String(r.status) as WorkflowRunStatus,
      inputs: JSON.parse(String(r.inputs_json ?? '{}')) as Record<string, unknown>,
      definitionSnapshot: JSON.parse(String(r.definition_snapshot_json)) as WorkflowDslV1,
      budgetCapMicros: Number(r.budget_cap_micros),
      spentMicros: Number(r.spent_micros ?? 0),
      previewUrls: JSON.parse(String(r.preview_urls_json ?? '[]')) as string[],
      previewAssetUris: JSON.parse(String(r.preview_asset_uris_json ?? '[]')) as string[],
      ...(r.pending_gate_node_id ? { pendingGateNodeId: String(r.pending_gate_node_id) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      startedAtMs: Number(r.started_at_ms),
      ...(r.finished_at_ms !== null && r.finished_at_ms !== undefined ? { finishedAtMs: Number(r.finished_at_ms) } : {}),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  private mapStepRow(r: Record<string, unknown>): WorkflowStepRunRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      nodeId: String(r.node_id),
      nodeType: String(r.node_type) as WorkflowNodeType,
      attempt: Number(r.attempt),
      status: String(r.status) as WorkflowStepStatus,
      ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
      ...(r.child_run_id ? { childRunId: String(r.child_run_id) } : {}),
      ...(r.reused_from_step_id ? { reusedFromStepId: String(r.reused_from_step_id) } : {}),
      ...(r.input_json !== null && r.input_json !== undefined ? { input: JSON.parse(String(r.input_json)) } : {}),
      ...(r.output_json !== null && r.output_json !== undefined ? { output: JSON.parse(String(r.output_json)) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      previewAssetUris: JSON.parse(String(r.preview_asset_uris_json ?? '[]')) as string[],
      costMicros: Number(r.cost_micros ?? 0),
      ...(r.started_at_ms !== null && r.started_at_ms !== undefined ? { startedAtMs: Number(r.started_at_ms) } : {}),
      ...(r.finished_at_ms !== null && r.finished_at_ms !== undefined ? { finishedAtMs: Number(r.finished_at_ms) } : {}),
    };
  }

  saveWorkflow(input: {
    orgId: string;
    workspaceId: string;
    projectId?: string;
    slug: string;
    name: string;
    driver: WorkflowDriver;
    status: WorkflowDefinitionStatus;
    visibility: WorkflowVisibility;
    definition: WorkflowDslV1;
    lastVerifiedRunId?: string;
    lastVerifiedAtMs?: number;
    createdBy: string;
    nowMs: number;
  }): WorkflowRecord {
    const latest = this.db
      .prepare('SELECT MAX(version) AS max_ver FROM wf_definitions WHERE workspace_id = ? AND slug = ?')
      .get(input.workspaceId, input.slug) as { max_ver?: number | null } | undefined;
    const version = Number(latest?.max_ver ?? 0) + 1;
    const id = createPrefixedId(ID_PREFIXES.workflow, input.nowMs);
    const normalizedDef: WorkflowDslV1 = {
      ...input.definition,
      metadata: {
        ...input.definition.metadata,
        slug: input.slug,
        name: input.name,
        version,
        visibility: input.visibility,
      },
    };
    this.db
      .prepare('UPDATE wf_definitions SET is_default = 0 WHERE workspace_id = ? AND slug = ?')
      .run(input.workspaceId, input.slug);
    this.db
      .prepare(
        `INSERT INTO wf_definitions(
           id, org_id, workspace_id, project_id, slug, name, version, driver, is_default, shadow_version,
           status, visibility, definition_json, last_verified_run_id, last_verified_at_ms,
           created_by, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.orgId,
        input.workspaceId,
        input.projectId ?? null,
        input.slug,
        input.name,
        version,
        input.driver,
        input.status,
        input.visibility,
        JSON.stringify(normalizedDef),
        input.lastVerifiedRunId ?? null,
        input.lastVerifiedAtMs ?? null,
        input.createdBy,
        input.nowMs,
        input.nowMs,
      );
    return this.getWorkflowById(id)!;
  }

  getWorkflowById(id: string): WorkflowRecord | undefined {
    const row = this.db.prepare('SELECT * FROM wf_definitions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDefRow(row) : undefined;
  }

  getWorkflowBySlug(workspaceId: string, slug: string, version?: number): WorkflowRecord | undefined {
    const row = version
      ? (this.db
          .prepare('SELECT * FROM wf_definitions WHERE workspace_id = ? AND slug = ? AND version = ? LIMIT 1')
          .get(workspaceId, slug, version) as Record<string, unknown> | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM wf_definitions WHERE workspace_id = ? AND slug = ?
             ORDER BY is_default DESC, version DESC LIMIT 1`,
          )
          .get(workspaceId, slug) as Record<string, unknown> | undefined);
    return row ? this.mapDefRow(row) : undefined;
  }

  listWorkflows(
    workspaceId: string,
    opts?: { includeAllVersions?: boolean; projectId?: string; includeGlobal?: boolean },
  ): WorkflowRecord[] {
    if (opts?.projectId) {
      const bindings = this.listProjectWorkflowBindings(workspaceId, opts.projectId);
      const boundIdSet = new Set(bindings.map((b) => b.workflowId));
      const boundSlugSet = new Set(bindings.map((b) => b.workflowSlug));

      const allRows = this.db
        .prepare('SELECT * FROM wf_definitions WHERE workspace_id = ? ORDER BY slug ASC, is_default DESC, version DESC')
        .all(workspaceId) as Record<string, unknown>[];
      const allDefs = allRows.map((r) => this.mapDefRow(r));

      const prioritized: WorkflowRecord[] = [];
      for (const wf of allDefs) {
        if (wf.projectId === opts.projectId) {
          prioritized.push({ ...wf, bindingKind: 'owned' });
        } else if (boundIdSet.has(wf.id) || boundSlugSet.has(wf.slug)) {
          prioritized.push({ ...wf, bindingKind: 'bound' });
        } else if (opts.includeGlobal && !wf.projectId) {
          prioritized.push({ ...wf, bindingKind: 'global' });
        }
      }
      const orderRank: Record<'owned' | 'bound' | 'global', number> = { owned: 0, bound: 1, global: 2 };
      prioritized.sort((a, b) => {
        const ra = orderRank[a.bindingKind ?? 'global'];
        const rb = orderRank[b.bindingKind ?? 'global'];
        if (ra !== rb) return ra - rb;
        if (a.slug !== b.slug) return a.slug.localeCompare(b.slug);
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return b.version - a.version;
      });
      if (opts.includeAllVersions) return prioritized;
      const seen = new Set<string>();
      const out: WorkflowRecord[] = [];
      for (const w of prioritized) {
        if (seen.has(w.slug)) continue;
        seen.add(w.slug);
        out.push(w);
      }
      return out;
    }

    const rows = this.db
      .prepare('SELECT * FROM wf_definitions WHERE workspace_id = ? ORDER BY slug ASC, is_default DESC, version DESC')
      .all(workspaceId) as Record<string, unknown>[];
    const mapped = rows.map((r) => this.mapDefRow(r));
    if (opts?.includeAllVersions) return mapped;
    const seen = new Set<string>();
    const out: WorkflowRecord[] = [];
    for (const w of mapped) {
      if (seen.has(w.slug)) continue;
      seen.add(w.slug);
      out.push(w);
    }
    return out;
  }

  private mapProjectBindingRow(r: Record<string, unknown>): ProjectWorkflowBinding {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      workflowId: String(r.workflow_id),
      workflowSlug: String(r.workflow_slug),
      ...(r.pinned_version !== null && r.pinned_version !== undefined
        ? { pinnedVersion: Number(r.pinned_version) }
        : {}),
      isDefault: Number(r.is_default) === 1,
      createdBy: String(r.created_by),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  bindWorkflowToProject(input: {
    workspaceId: string;
    projectId: string;
    workflowId: string;
    workflowSlug: string;
    pinnedVersion?: number;
    isDefault?: boolean;
    createdBy: string;
    nowMs: number;
  }): ProjectWorkflowBinding {
    if (input.isDefault) {
      this.db
        .prepare('UPDATE wf_project_bindings SET is_default = 0 WHERE workspace_id = ? AND project_id = ?')
        .run(input.workspaceId, input.projectId);
    }
    const existing = this.db
      .prepare('SELECT id FROM wf_project_bindings WHERE workspace_id = ? AND project_id = ? AND workflow_id = ?')
      .get(input.workspaceId, input.projectId, input.workflowId) as { id?: string } | undefined;
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.workflow, input.nowMs);
    this.db
      .prepare(
        `INSERT INTO wf_project_bindings(
           id, workspace_id, project_id, workflow_id, workflow_slug, pinned_version, is_default,
           created_by, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, project_id, workflow_id) DO UPDATE SET
           workflow_slug = excluded.workflow_slug,
           pinned_version = excluded.pinned_version,
           is_default = excluded.is_default,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.workflowId,
        input.workflowSlug,
        input.pinnedVersion ?? null,
        input.isDefault ? 1 : 0,
        input.createdBy,
        input.nowMs,
        input.nowMs,
      );
    const row = this.db.prepare('SELECT * FROM wf_project_bindings WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapProjectBindingRow(row);
  }

  unbindWorkflowFromProject(workspaceId: string, projectId: string, workflowIdOrSlug: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM wf_project_bindings
         WHERE workspace_id = ? AND project_id = ? AND (workflow_id = ? OR workflow_slug = ?)`,
      )
      .run(workspaceId, projectId, workflowIdOrSlug, workflowIdOrSlug);
    return Number(res.changes) > 0;
  }

  listProjectWorkflowBindings(workspaceId: string, projectId: string): ProjectWorkflowBinding[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM wf_project_bindings
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY is_default DESC, updated_at_ms DESC`,
      )
      .all(workspaceId, projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapProjectBindingRow(r));
  }

  updateWorkflowStatus(
    id: string,
    status: WorkflowDefinitionStatus,
    nowMs: number,
    verifiedRunId?: string,
  ): WorkflowRecord | undefined {
    if (verifiedRunId) {
      this.db
        .prepare(
          'UPDATE wf_definitions SET status = ?, last_verified_run_id = ?, last_verified_at_ms = ?, updated_at_ms = ? WHERE id = ?',
        )
        .run(status, verifiedRunId, nowMs, nowMs, id);
    } else {
      this.db.prepare('UPDATE wf_definitions SET status = ?, updated_at_ms = ? WHERE id = ?').run(status, nowMs, id);
    }
    return this.getWorkflowById(id);
  }

  markWorkflowVerified(id: string, runId: string, nowMs: number): WorkflowRecord | undefined {
    this.db
      .prepare('UPDATE wf_definitions SET last_verified_run_id = ?, last_verified_at_ms = ?, updated_at_ms = ? WHERE id = ?')
      .run(runId, nowMs, nowMs, id);
    return this.getWorkflowById(id);
  }

  setDefaultWorkflowVersion(workspaceId: string, slug: string, version: number, nowMs: number): WorkflowRecord | undefined {
    const target = this.getWorkflowBySlug(workspaceId, slug, version);
    if (!target) return undefined;
    this.db
      .prepare('UPDATE wf_definitions SET is_default = 0 WHERE workspace_id = ? AND slug = ?')
      .run(workspaceId, slug);
    this.db
      .prepare('UPDATE wf_definitions SET is_default = 1, updated_at_ms = ? WHERE id = ?')
      .run(nowMs, target.id);
    return this.getWorkflowById(target.id);
  }

  listWorkflowVersions(workspaceId: string, slug: string): WorkflowRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wf_definitions WHERE workspace_id = ? AND slug = ? ORDER BY version DESC')
      .all(workspaceId, slug) as Record<string, unknown>[];
    return rows.map((r) => this.mapDefRow(r));
  }

  deleteWorkflow(workspaceId: string, slugOrId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM wf_definitions WHERE workspace_id = ? AND (slug = ? OR id = ?)')
      .run(workspaceId, slugOrId, slugOrId);
    return Number(res.changes) > 0;
  }

  createRun(
    input: Omit<WorkflowRunRecord, 'id' | 'updatedAtMs' | 'isTestRun'> & { id?: string; isTestRun?: boolean },
  ): WorkflowRunRecord {
    const id = input.id ?? createPrefixedId(ID_PREFIXES.workflowRun, input.startedAtMs);
    this.db
      .prepare(
        `INSERT INTO wf_runs(
           id, workspace_id, workflow_id, workflow_slug, workflow_version, project_id, working_dir,
           workspace_run_id, parent_run_id, replay_from_node_id, context_snapshot_id, root_run_id, call_stack_depth,
           actor_user_id, is_test_run, status, inputs_json, definition_snapshot_json, budget_cap_micros,
           spent_micros, preview_urls_json, preview_asset_uris_json, pending_gate_node_id, error,
           started_at_ms, finished_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.workflowId,
        input.workflowSlug,
        input.workflowVersion,
        input.projectId ?? null,
        input.workingDir,
        input.workspaceRunId ?? null,
        input.parentRunId ?? null,
        input.replayFromNodeId ?? null,
        input.contextSnapshotId ?? null,
        input.rootRunId || id,
        input.callStackDepth,
        input.actorUserId,
        input.isTestRun ? 1 : 0,
        input.status,
        JSON.stringify(input.inputs ?? {}),
        JSON.stringify(input.definitionSnapshot),
        input.budgetCapMicros,
        input.spentMicros ?? 0,
        JSON.stringify(input.previewUrls ?? []),
        JSON.stringify(input.previewAssetUris ?? []),
        input.pendingGateNodeId ?? null,
        input.error ?? null,
        input.startedAtMs,
        input.finishedAtMs ?? null,
        input.startedAtMs,
      );
    return this.getRunById(id)!;
  }

  getRunById(runId: string): WorkflowRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM wf_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRunRow(row) : undefined;
  }

  listRuns(workspaceId: string, opts?: { workflowSlug?: string; projectId?: string; limit?: number }): WorkflowRunRecord[] {
    const limit = opts?.limit ?? 30;
    let rows: Record<string, unknown>[];
    if (opts?.workflowSlug && opts?.projectId) {
      rows = this.db
        .prepare(
          `SELECT * FROM wf_runs WHERE workspace_id = ? AND workflow_slug = ? AND project_id = ?
           ORDER BY started_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, opts.workflowSlug, opts.projectId, limit) as Record<string, unknown>[];
    } else if (opts?.workflowSlug) {
      rows = this.db
        .prepare(
          `SELECT * FROM wf_runs WHERE workspace_id = ? AND workflow_slug = ?
           ORDER BY started_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, opts.workflowSlug, limit) as Record<string, unknown>[];
    } else if (opts?.projectId) {
      rows = this.db
        .prepare(
          `SELECT * FROM wf_runs WHERE workspace_id = ? AND project_id = ?
           ORDER BY started_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, opts.projectId, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM wf_runs WHERE workspace_id = ? ORDER BY started_at_ms DESC LIMIT ?')
        .all(workspaceId, limit) as Record<string, unknown>[];
    }
    return rows.map((r) => this.mapRunRow(r));
  }

  updateRun(
    runId: string,
    patch: {
      status?: WorkflowRunStatus;
      workingDir?: string;
      workspaceRunId?: string | null;
      contextSnapshotId?: string | null;
      inputs?: Record<string, unknown>;
      budgetCapMicros?: number;
      spentMicros?: number;
      previewUrls?: string[];
      previewAssetUris?: string[];
      pendingGateNodeId?: string | null;
      error?: string | null;
      finishedAtMs?: number | null;
      updatedAtMs: number;
    },
  ): WorkflowRunRecord | undefined {
    const cur = this.getRunById(runId);
    if (!cur) return undefined;
    this.db
      .prepare(
        `UPDATE wf_runs SET
           status = ?, working_dir = ?, workspace_run_id = ?, context_snapshot_id = ?, inputs_json = ?,
           budget_cap_micros = ?, spent_micros = ?, preview_urls_json = ?, preview_asset_uris_json = ?,
           pending_gate_node_id = ?, error = ?, finished_at_ms = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.workingDir ?? cur.workingDir,
        patch.workspaceRunId === null ? null : (patch.workspaceRunId ?? cur.workspaceRunId ?? null),
        patch.contextSnapshotId === null ? null : (patch.contextSnapshotId ?? cur.contextSnapshotId ?? null),
        JSON.stringify(patch.inputs ?? cur.inputs),
        patch.budgetCapMicros ?? cur.budgetCapMicros,
        patch.spentMicros ?? cur.spentMicros,
        JSON.stringify(patch.previewUrls ?? cur.previewUrls),
        JSON.stringify(patch.previewAssetUris ?? cur.previewAssetUris),
        patch.pendingGateNodeId === null ? null : (patch.pendingGateNodeId ?? cur.pendingGateNodeId ?? null),
        patch.error === null ? null : (patch.error ?? cur.error ?? null),
        patch.finishedAtMs === null ? null : (patch.finishedAtMs ?? cur.finishedAtMs ?? null),
        patch.updatedAtMs,
        runId,
      );
    return this.getRunById(runId);
  }

  insertStepRun(input: Omit<WorkflowStepRunRecord, 'id'>): WorkflowStepRunRecord {
    const id = createPrefixedId(ID_PREFIXES.workflowStepRun, input.startedAtMs ?? Date.now());
    this.db
      .prepare(
        `INSERT INTO wf_step_runs(
           id, run_id, node_id, node_type, attempt, status, session_id, child_run_id, reused_from_step_id,
           input_json, output_json, error, preview_asset_uris_json, cost_micros, started_at_ms, finished_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.nodeId,
        input.nodeType,
        input.attempt,
        input.status,
        input.sessionId ?? null,
        input.childRunId ?? null,
        input.reusedFromStepId ?? null,
        input.input !== undefined ? JSON.stringify(input.input) : null,
        input.output !== undefined ? JSON.stringify(input.output) : null,
        input.error ?? null,
        JSON.stringify(input.previewAssetUris ?? []),
        input.costMicros ?? 0,
        input.startedAtMs ?? null,
        input.finishedAtMs ?? null,
      );
    const row = this.db.prepare('SELECT * FROM wf_step_runs WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapStepRow(row);
  }

  updateStepRun(
    stepId: string,
    patch: {
      status?: WorkflowStepStatus;
      sessionId?: string | null;
      childRunId?: string | null;
      output?: unknown;
      error?: string | null;
      previewAssetUris?: string[];
      costMicros?: number;
      finishedAtMs?: number | null;
    },
  ): WorkflowStepRunRecord | undefined {
    const curRow = this.db.prepare('SELECT * FROM wf_step_runs WHERE id = ?').get(stepId) as
      | Record<string, unknown>
      | undefined;
    if (!curRow) return undefined;
    const cur = this.mapStepRow(curRow);
    this.db
      .prepare(
        `UPDATE wf_step_runs SET
           status = ?, session_id = ?, child_run_id = ?, output_json = ?, error = ?, preview_asset_uris_json = ?, cost_micros = ?, finished_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.sessionId === null ? null : (patch.sessionId ?? cur.sessionId ?? null),
        patch.childRunId === null ? null : (patch.childRunId ?? cur.childRunId ?? null),
        patch.output !== undefined ? JSON.stringify(patch.output) : (cur.output !== undefined ? JSON.stringify(cur.output) : null),
        patch.error === null ? null : (patch.error ?? cur.error ?? null),
        JSON.stringify(patch.previewAssetUris ?? cur.previewAssetUris),
        patch.costMicros ?? cur.costMicros,
        patch.finishedAtMs === null ? null : (patch.finishedAtMs ?? cur.finishedAtMs ?? null),
        stepId,
      );
    const nextRow = this.db.prepare('SELECT * FROM wf_step_runs WHERE id = ?').get(stepId) as Record<string, unknown>;
    return this.mapStepRow(nextRow);
  }

  listStepRuns(runId: string): WorkflowStepRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wf_step_runs WHERE run_id = ? ORDER BY started_at_ms ASC, attempt ASC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapStepRow(r));
  }

  getLatestStepMap(runId: string): Map<string, WorkflowStepRunRecord> {
    const steps = this.listStepRuns(runId);
    const map = new Map<string, WorkflowStepRunRecord>();
    for (const s of steps) {
      const prev = map.get(s.nodeId);
      if (!prev || s.attempt >= prev.attempt) {
        map.set(s.nodeId, s);
      }
    }
    return map;
  }

  findWaitingStepByChildRunId(childRunId: string): WorkflowStepRunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM wf_step_runs WHERE child_run_id = ? AND status = 'waiting_human' ORDER BY attempt DESC LIMIT 1")
      .get(childRunId) as Record<string, unknown> | undefined;
    return row ? this.mapStepRow(row) : undefined;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
