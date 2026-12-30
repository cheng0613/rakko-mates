import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ProjectTeammateBinding,
  type TeamBlueprintRecord,
  type TeammateRecord,
} from '@rakko/contracts';

export interface SoloTenantRecord {
  orgId: string;
  workspaceId: string;
  userId: string;
}

export interface AuditLogEntry {
  id: string;
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  traceId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  metadata: Record<string, unknown>;
  createdAtMs: number;
}

export interface BudgetPolicyRecord {
  id: string;
  orgId: string;
  workspaceId: string;
  scopeKind: 'org' | 'workspace' | 'user' | 'run';
  scopeId: string;
  period: 'daily' | 'monthly' | 'run';
  limitMicros: number;
  updatedAtMs: number;
}

export interface ControlLeaseRecord {
  resourceKey: string;
  orgId: string;
  workspaceId: string;
  holderUserId: string;
  leaseToken: string;
  expiresAtMs: number;
}

/** Exclusive identity-team SQLite repository (only touches id_* tables). */
export class IdentityTeamRepository {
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
      CREATE TABLE IF NOT EXISTS id_solo_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS id_audit_logs (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_id_audit_logs_ws_time ON id_audit_logs(workspace_id, created_at_ms);

      CREATE TABLE IF NOT EXISTS id_budget_policies (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        period TEXT NOT NULL,
        limit_micros INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(scope_kind, scope_id, period)
      );

      CREATE TABLE IF NOT EXISTS id_control_leases (
        resource_key TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        holder_user_id TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS id_teammates (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        version INTEGER NOT NULL,
        visibility TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug, version)
      );
      CREATE INDEX IF NOT EXISTS idx_id_teammates_ws_slug ON id_teammates(workspace_id, slug, version DESC);

      CREATE TABLE IF NOT EXISTS id_project_teammates (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        teammate_id TEXT NOT NULL,
        teammate_slug TEXT NOT NULL,
        role_override TEXT,
        wiki_write_paths_override_json TEXT,
        added_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, project_id, teammate_slug)
      );
      CREATE INDEX IF NOT EXISTS idx_id_proj_teammates ON id_project_teammates(workspace_id, project_id);

      CREATE TABLE IF NOT EXISTS id_team_blueprints (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        version INTEGER NOT NULL,
        visibility TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug, version)
      );
      CREATE INDEX IF NOT EXISTS idx_id_blueprints_ws_slug ON id_team_blueprints(workspace_id, slug, version DESC);

      CREATE TABLE IF NOT EXISTS id_outbox_events (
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

  private getOrCreateMeta(key: string, factory: () => string): string {
    const row = this.db.prepare('SELECT value FROM id_solo_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    if (row) return row.value;
    const val = factory();
    this.db.prepare('INSERT INTO id_solo_meta(key, value) VALUES (?, ?)').run(key, val);
    return val;
  }

  getOrCreateSoloTenant(): SoloTenantRecord {
    return {
      orgId: this.getOrCreateMeta('solo_org_id', () => createPrefixedId(ID_PREFIXES.organization)),
      workspaceId: this.getOrCreateMeta('solo_workspace_id', () => createPrefixedId(ID_PREFIXES.workspace)),
      userId: this.getOrCreateMeta('solo_user_id', () => createPrefixedId(ID_PREFIXES.user)),
    };
  }

  appendAuditLog(entry: Omit<AuditLogEntry, 'id' | 'createdAtMs'>): AuditLogEntry {
    const record: AuditLogEntry = {
      ...entry,
      id: createPrefixedId(ID_PREFIXES.sessionEvent),
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO id_audit_logs(id, org_id, workspace_id, actor_user_id, trace_id, action, resource_type, resource_id, metadata_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.orgId,
        record.workspaceId,
        record.actorUserId,
        record.traceId,
        record.action,
        record.resourceType,
        record.resourceId,
        JSON.stringify(record.metadata),
        record.createdAtMs,
      );
    return record;
  }

  listAuditLogs(workspaceId: string, limit = 50): AuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, org_id, workspace_id, actor_user_id, trace_id, action, resource_type, resource_id, metadata_json, created_at_ms
         FROM id_audit_logs WHERE workspace_id = ? ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
      )
      .all(workspaceId, limit) as Array<{
      id: string;
      org_id: string;
      workspace_id: string;
      actor_user_id: string;
      trace_id: string;
      action: string;
      resource_type: string;
      resource_id: string;
      metadata_json: string;
      created_at_ms: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      orgId: r.org_id,
      workspaceId: r.workspace_id,
      actorUserId: r.actor_user_id,
      traceId: r.trace_id,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      metadata: JSON.parse(r.metadata_json) as Record<string, unknown>,
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  upsertBudgetPolicy(policy: Omit<BudgetPolicyRecord, 'id' | 'updatedAtMs'>): BudgetPolicyRecord {
    const id = createPrefixedId(ID_PREFIXES.approval);
    const updatedAtMs = Date.now();
    this.db
      .prepare(
        `INSERT INTO id_budget_policies(id, org_id, workspace_id, scope_kind, scope_id, period, limit_micros, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_kind, scope_id, period) DO UPDATE SET
           limit_micros = excluded.limit_micros,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        policy.orgId,
        policy.workspaceId,
        policy.scopeKind,
        policy.scopeId,
        policy.period,
        policy.limitMicros,
        updatedAtMs,
      );
    const row = this.db
      .prepare(
        `SELECT id, org_id, workspace_id, scope_kind, scope_id, period, limit_micros, updated_at_ms
         FROM id_budget_policies WHERE scope_kind = ? AND scope_id = ? AND period = ?`,
      )
      .get(policy.scopeKind, policy.scopeId, policy.period) as {
      id: string;
      org_id: string;
      workspace_id: string;
      scope_kind: BudgetPolicyRecord['scopeKind'];
      scope_id: string;
      period: BudgetPolicyRecord['period'];
      limit_micros: number;
      updated_at_ms: number;
    };
    return {
      id: row.id,
      orgId: row.org_id,
      workspaceId: row.workspace_id,
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      period: row.period,
      limitMicros: Number(row.limit_micros),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  getLease(resourceKey: string): ControlLeaseRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT resource_key, org_id, workspace_id, holder_user_id, lease_token, expires_at_ms
         FROM id_control_leases WHERE resource_key = ?`,
      )
      .get(resourceKey) as
      | {
          resource_key: string;
          org_id: string;
          workspace_id: string;
          holder_user_id: string;
          lease_token: string;
          expires_at_ms: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      resourceKey: row.resource_key,
      orgId: row.org_id,
      workspaceId: row.workspace_id,
      holderUserId: row.holder_user_id,
      leaseToken: row.lease_token,
      expiresAtMs: Number(row.expires_at_ms),
    };
  }

  saveLease(lease: ControlLeaseRecord): void {
    this.db
      .prepare(
        `INSERT INTO id_control_leases(resource_key, org_id, workspace_id, holder_user_id, lease_token, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(resource_key) DO UPDATE SET
           holder_user_id = excluded.holder_user_id,
           lease_token = excluded.lease_token,
           expires_at_ms = excluded.expires_at_ms`,
      )
      .run(
        lease.resourceKey,
        lease.orgId,
        lease.workspaceId,
        lease.holderUserId,
        lease.leaseToken,
        lease.expiresAtMs,
      );
  }

  deleteLease(resourceKey: string): void {
    this.db.prepare('DELETE FROM id_control_leases WHERE resource_key = ?').run(resourceKey);
  }

  // --- B2-02: Versioned Digital Teammates & TeamBlueprints ---

  upsertTeammate(
    input: Omit<TeammateRecord, 'id' | 'version' | 'createdAtMs' | 'updatedAtMs'>,
  ): TeammateRecord {
    const now = Date.now();
    const latest = this.db
      .prepare('SELECT MAX(version) AS max_ver FROM id_teammates WHERE workspace_id = ? AND slug = ?')
      .get(input.workspaceId, input.slug) as { max_ver?: number | null } | undefined;
    const version = Number(latest?.max_ver ?? 0) + 1;
    const record: TeammateRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.teammate, now),
      version,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db
      .prepare(
        `INSERT INTO id_teammates(id, org_id, workspace_id, slug, version, visibility, spec_json, created_by, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.orgId,
        record.workspaceId,
        record.slug,
        record.version,
        record.visibility,
        JSON.stringify(record),
        record.createdBy,
        record.createdAtMs,
        record.updatedAtMs,
      );
    return record;
  }

  private normalizeTeammate(raw: TeammateRecord): TeammateRecord {
    return {
      ...raw,
      kind: raw.kind ?? 'ai',
      wikiWritePaths: Array.isArray(raw.wikiWritePaths) && raw.wikiWritePaths.length > 0 ? raw.wikiWritePaths : ['wiki/**'],
      externalWikiRefs: Array.isArray(raw.externalWikiRefs) ? raw.externalWikiRefs : [],
      boundSkills: Array.isArray(raw.boundSkills) ? raw.boundSkills : [],
      allowedMcpTools: raw.allowedMcpTools ?? '*',
      boundPlugins: Array.isArray(raw.boundPlugins) ? raw.boundPlugins : [],
    };
  }

  listTeammates(workspaceId: string, opts?: { includeAllVersions?: boolean }): TeammateRecord[] {
    const rows = this.db
      .prepare(
        `SELECT spec_json FROM id_teammates
         WHERE workspace_id = ?
         ORDER BY slug ASC, version DESC`,
      )
      .all(workspaceId) as Array<{ spec_json: string }>;
    const parsed = rows.map((r) => this.normalizeTeammate(JSON.parse(r.spec_json) as TeammateRecord));
    if (opts?.includeAllVersions) return parsed;
    const seen = new Set<string>();
    const latest: TeammateRecord[] = [];
    for (const item of parsed) {
      if (seen.has(item.slug)) continue;
      seen.add(item.slug);
      latest.push(item);
    }
    return latest;
  }

  getTeammate(workspaceId: string, slugOrId: string, version?: number): TeammateRecord | undefined {
    const row = version
      ? (this.db
          .prepare(
            `SELECT spec_json FROM id_teammates
             WHERE workspace_id = ? AND (slug = ? OR id = ?) AND version = ? LIMIT 1`,
          )
          .get(workspaceId, slugOrId, slugOrId, version) as { spec_json: string } | undefined)
      : (this.db
          .prepare(
            `SELECT spec_json FROM id_teammates
             WHERE workspace_id = ? AND (slug = ? OR id = ?)
             ORDER BY version DESC LIMIT 1`,
          )
          .get(workspaceId, slugOrId, slugOrId) as { spec_json: string } | undefined);
    return row ? this.normalizeTeammate(JSON.parse(row.spec_json) as TeammateRecord) : undefined;
  }

  deleteTeammate(workspaceId: string, slugOrId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM id_teammates WHERE workspace_id = ? AND (slug = ? OR id = ?)')
      .run(workspaceId, slugOrId, slugOrId);
    this.db
      .prepare('DELETE FROM id_project_teammates WHERE workspace_id = ? AND (teammate_slug = ? OR teammate_id = ?)')
      .run(workspaceId, slugOrId, slugOrId);
    return Number(res.changes) > 0;
  }

  bindProjectTeammate(input: {
    workspaceId: string;
    projectId: string;
    teammateId: string;
    teammateSlug: string;
    roleOverride?: string;
    wikiWritePathsOverride?: string[];
    addedBy: string;
  }): ProjectTeammateBinding {
    const now = Date.now();
    const id = createPrefixedId(ID_PREFIXES.teammate, now);
    this.db
      .prepare(
        `INSERT INTO id_project_teammates(
           id, workspace_id, project_id, teammate_id, teammate_slug, role_override,
           wiki_write_paths_override_json, added_by, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, project_id, teammate_slug) DO UPDATE SET
           teammate_id = excluded.teammate_id,
           role_override = excluded.role_override,
           wiki_write_paths_override_json = excluded.wiki_write_paths_override_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.teammateId,
        input.teammateSlug,
        input.roleOverride ?? null,
        input.wikiWritePathsOverride ? JSON.stringify(input.wikiWritePathsOverride) : null,
        input.addedBy,
        now,
        now,
      );
    const row = this.db
      .prepare(
        'SELECT * FROM id_project_teammates WHERE workspace_id = ? AND project_id = ? AND teammate_slug = ?',
      )
      .get(input.workspaceId, input.projectId, input.teammateSlug) as Record<string, unknown>;
    return this.mapProjectBinding(row);
  }

  listProjectTeammates(workspaceId: string, projectId: string): ProjectTeammateBinding[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM id_project_teammates
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY created_at_ms ASC`,
      )
      .all(workspaceId, projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProjectBinding(r));
  }

  unbindProjectTeammate(workspaceId: string, projectId: string, slugOrId: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM id_project_teammates
         WHERE workspace_id = ? AND project_id = ? AND (teammate_slug = ? OR teammate_id = ? OR id = ?)`,
      )
      .run(workspaceId, projectId, slugOrId, slugOrId, slugOrId);
    return Number(res.changes) > 0;
  }

  private mapProjectBinding(r: Record<string, unknown>): ProjectTeammateBinding {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      teammateId: String(r.teammate_id),
      teammateSlug: String(r.teammate_slug),
      ...(r.role_override ? { roleOverride: String(r.role_override) } : {}),
      ...(r.wiki_write_paths_override_json
        ? { wikiWritePathsOverride: JSON.parse(String(r.wiki_write_paths_override_json)) as string[] }
        : {}),
      addedBy: String(r.added_by),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  upsertTeamBlueprint(
    input: Omit<TeamBlueprintRecord, 'id' | 'version' | 'createdAtMs' | 'updatedAtMs'>,
  ): TeamBlueprintRecord {
    const now = Date.now();
    const latest = this.db
      .prepare('SELECT MAX(version) AS max_ver FROM id_team_blueprints WHERE workspace_id = ? AND slug = ?')
      .get(input.workspaceId, input.slug) as { max_ver?: number | null } | undefined;
    const version = Number(latest?.max_ver ?? 0) + 1;
    const record: TeamBlueprintRecord = {
      ...input,
      id: createPrefixedId(ID_PREFIXES.teamBlueprint, now),
      version,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db
      .prepare(
        `INSERT INTO id_team_blueprints(id, org_id, workspace_id, slug, version, visibility, spec_json, created_by, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.orgId,
        record.workspaceId,
        record.slug,
        record.version,
        record.visibility,
        JSON.stringify(record),
        record.createdBy,
        record.createdAtMs,
        record.updatedAtMs,
      );
    return record;
  }

  listTeamBlueprints(workspaceId: string, opts?: { includeAllVersions?: boolean }): TeamBlueprintRecord[] {
    const rows = this.db
      .prepare(
        `SELECT spec_json FROM id_team_blueprints
         WHERE workspace_id = ?
         ORDER BY slug ASC, version DESC`,
      )
      .all(workspaceId) as Array<{ spec_json: string }>;
    const parsed = rows.map((r) => JSON.parse(r.spec_json) as TeamBlueprintRecord);
    if (opts?.includeAllVersions) return parsed;
    const seen = new Set<string>();
    const latest: TeamBlueprintRecord[] = [];
    for (const item of parsed) {
      if (seen.has(item.slug)) continue;
      seen.add(item.slug);
      latest.push(item);
    }
    return latest;
  }

  getTeamBlueprint(workspaceId: string, slugOrId: string, version?: number): TeamBlueprintRecord | undefined {
    const row = version
      ? (this.db
          .prepare(
            `SELECT spec_json FROM id_team_blueprints
             WHERE workspace_id = ? AND (slug = ? OR id = ?) AND version = ? LIMIT 1`,
          )
          .get(workspaceId, slugOrId, slugOrId, version) as { spec_json: string } | undefined)
      : (this.db
          .prepare(
            `SELECT spec_json FROM id_team_blueprints
             WHERE workspace_id = ? AND (slug = ? OR id = ?)
             ORDER BY version DESC LIMIT 1`,
          )
          .get(workspaceId, slugOrId, slugOrId) as { spec_json: string } | undefined);
    return row ? (JSON.parse(row.spec_json) as TeamBlueprintRecord) : undefined;
  }

  deleteTeamBlueprint(workspaceId: string, slugOrId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM id_team_blueprints WHERE workspace_id = ? AND (slug = ? OR id = ?)')
      .run(workspaceId, slugOrId, slugOrId);
    return Number(res.changes) > 0;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
