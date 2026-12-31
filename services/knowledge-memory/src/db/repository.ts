import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ContextSnapshotRecord,
  type KbDocumentRecord,
  type KbOwnerKind,
  type KbSearchHit,
  type KnowledgeBaseRecord,
  type KnowledgeVaultOrigin,
  type KnowledgeVaultRecord,
  type KnowledgeVaultScope,
  type McpServerRecord,
  type McpToolFingerprintRecord,
  type McpToolFingerprintStatus,
  type McpTransportKind,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryScope,
  type MemorySearchHit,
  type ProjectAssetKind,
  type ProjectAssetRecord,
  type ProjectContextEntry,
  type ProjectContextKind,
  type ProjectTrustRecord,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
  type ScheduleTriggerKind,
  type ScheduleTriggerSource,
  type WikiLogAction,
  type WikiLogEntry,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSearchHit,
} from '@rakko/contracts';
import { formatAssetUri, wrapUntrustedKbChunk, type DocumentChunk } from '../kb-assets.js';

export interface WorkspaceSkillRow {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  content: string;
  updatedAtMs: number;
}

export interface StoredMcpServer extends McpServerRecord {
  secretsEnc?: string;
}

export interface StoredProjectAsset extends ProjectAssetRecord {
  blobPath?: string;
  inlineText?: string;
  inlineBase64?: string;
}

export interface StoredSchedule extends ScheduleRecord {
  webhookSecretEnc?: string;
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .replace(/["'^*()\-:]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 8);
  return tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' AND ');
}

function makeSnippet(text: string, query: string, maxLen = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 40);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/** Exclusive SQLite repository for services/knowledge-memory (km_* tables only, lazy FTS5 per KM-02). */
export class KnowledgeMemoryRepository {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private ftsInitialized = false;
  private ftsAvailable: boolean | null = null;
  private kbFtsInitialized = false;
  private kbFtsAvailable: boolean | null = null;
  private wikiFtsInitialized = false;
  private wikiFtsAvailable: boolean | null = null;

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
    // Note (KM-02): km_memory_entries_fts is intentionally NOT created at boot; it is lazily created on first write.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS km_memory_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_day TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(scope, scope_key, name)
      );
      CREATE INDEX IF NOT EXISTS idx_km_memory_scope ON km_memory_entries(scope, scope_key, category, name);

      CREATE TABLE IF NOT EXISTS km_skills (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug)
      );

      CREATE TABLE IF NOT EXISTS km_project_trusts (
        workspace_id TEXT NOT NULL,
        canonical_repo_root TEXT NOT NULL,
        trusted INTEGER NOT NULL DEFAULT 1,
        trusted_by_user_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, canonical_repo_root)
      );

      CREATE TABLE IF NOT EXISTS km_mcp_servers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        secrets_enc TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        allowed_tools_json TEXT,
        last_synced_at_ms INTEGER,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug)
      );

      CREATE TABLE IF NOT EXISTS km_mcp_tool_fingerprints (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        description TEXT NOT NULL,
        input_schema_json TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        drifted_description TEXT,
        drifted_input_schema_json TEXT,
        drifted_sha256 TEXT,
        approved_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (server_id, tool_name)
      );

      CREATE TABLE IF NOT EXISTS km_outbox_events (
        event_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS km_idempotency_keys (
        key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS km_project_assets (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        blob_path TEXT,
        inline_text TEXT,
        inline_base64 TEXT,
        text_indexed INTEGER NOT NULL DEFAULT 0,
        source_session_id TEXT,
        source_run_id TEXT,
        source_node_id TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_assets_project ON km_project_assets(workspace_id, project_id, updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_km_assets_sha256 ON km_project_assets(sha256);

      CREATE TABLE IF NOT EXISTS km_knowledge_bases (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, owner_kind, owner_id, slug)
      );

      CREATE TABLE IF NOT EXISTS km_kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        source_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        active_version INTEGER NOT NULL DEFAULT 1,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        asset_id TEXT,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(kb_id, source_name)
      );

      CREATE TABLE IF NOT EXISTS km_kb_chunks (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        doc_version INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        heading_path TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_kb_chunks_doc_ver ON km_kb_chunks(doc_id, doc_version, chunk_index);

      CREATE TABLE IF NOT EXISTS km_project_context_entries (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_session_id TEXT,
        source_run_id TEXT,
        source_node_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        files_touched_json TEXT NOT NULL DEFAULT '[]',
        commands_run_json TEXT NOT NULL DEFAULT '[]',
        asset_uris_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_context_project ON km_project_context_entries(workspace_id, project_id, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS km_schedules (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_kind TEXT NOT NULL,
        cron_expr TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        exact_timing INTEGER NOT NULL DEFAULT 0,
        interval_sec INTEGER,
        run_at_ms INTEGER,
        event_topic TEXT,
        webhook_secret_enc TEXT,
        concurrency_policy TEXT NOT NULL DEFAULT 'skip',
        action_kind TEXT NOT NULL,
        action_config_json TEXT NOT NULL DEFAULT '{}',
        last_fired_at_ms INTEGER,
        next_run_at_ms INTEGER,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_schedules_due ON km_schedules(enabled, next_run_at_ms);

      CREATE TABLE IF NOT EXISTS km_schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        fire_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        result_summary TEXT,
        error TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_km_schedule_runs_sched ON km_schedule_runs(schedule_id, started_at_ms DESC);

      CREATE TABLE IF NOT EXISTS km_wiki_pages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        links_json TEXT NOT NULL DEFAULT '[]',
        source_asset_uris_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_by_teammate TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, project_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_km_wiki_pages_proj ON km_wiki_pages(workspace_id, project_id, path ASC);

      CREATE TABLE IF NOT EXISTS km_wiki_logs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        action TEXT NOT NULL,
        page_path TEXT NOT NULL,
        summary TEXT NOT NULL,
        actor TEXT NOT NULL,
        teammate_slug TEXT,
        source_run_id TEXT,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_wiki_logs_proj ON km_wiki_logs(workspace_id, project_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS km_wiki_revisions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        path TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        links_json TEXT NOT NULL DEFAULT '[]',
        source_asset_uris_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        actor TEXT NOT NULL,
        teammate_slug TEXT,
        source_run_id TEXT,
        source_node_id TEXT,
        commit_message TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, project_id, path, version)
      );
      CREATE INDEX IF NOT EXISTS idx_km_wiki_revs_path ON km_wiki_revisions(workspace_id, project_id, path, version DESC);
      CREATE INDEX IF NOT EXISTS idx_km_wiki_revs_run ON km_wiki_revisions(workspace_id, project_id, source_run_id);

      CREATE TABLE IF NOT EXISTS km_context_snapshots (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        label TEXT NOT NULL,
        source_run_id TEXT,
        git_head_sha TEXT,
        wiki_manifest_json TEXT NOT NULL DEFAULT '{}',
        asset_uris_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_ctx_snaps_proj ON km_context_snapshots(workspace_id, project_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS km_wiki_vaults (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        storage_origin TEXT NOT NULL DEFAULT 'local',
        owner_user_id TEXT,
        project_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        readonly INTEGER NOT NULL DEFAULT 0,
        mounted_project_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_km_wiki_vaults_ws ON km_wiki_vaults(workspace_id, scope, pinned DESC, updated_at_ms DESC);
    `);

    const ftsRow = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_memory_entries_fts'")
      .get() as { name?: string } | undefined;
    if (ftsRow?.name) {
      this.ftsInitialized = true;
      this.ftsAvailable = true;
    }

    const kbFtsRow = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_kb_chunks_fts'")
      .get() as { name?: string } | undefined;
    if (kbFtsRow?.name) {
      this.kbFtsInitialized = true;
      this.kbFtsAvailable = true;
    }

    const wikiFtsRow = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_wiki_pages_fts'")
      .get() as { name?: string } | undefined;
    if (wikiFtsRow?.name) {
      this.wikiFtsInitialized = true;
      this.wikiFtsAvailable = true;
    }
  }

  /** Read-only check used by KM-02 tests to prove no FTS table is created before the first write. */
  hasMemoryFtsTable(): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_memory_entries_fts'")
      .get() as { name?: string } | undefined;
    return Boolean(row?.name);
  }

  private ensureMemoryFts(): boolean {
    if (this.ftsInitialized) return this.ftsAvailable === true;
    this.ftsInitialized = true;
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS km_memory_entries_fts USING fts5(
          entry_id UNINDEXED,
          scope UNINDEXED,
          scope_key UNINDEXED,
          title,
          description,
          body
        );
      `);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
    return this.ftsAvailable;
  }

  private mapMemoryRow(row: Record<string, unknown>): MemoryEntryRecord {
    return {
      id: String(row.id),
      scope: row.scope as MemoryScope,
      scopeKey: String(row.scope_key),
      category: row.category as MemoryCategory,
      name: String(row.name),
      title: String(row.title),
      description: String(row.description),
      body: String(row.body),
      updatedDay: String(row.updated_day),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  listMemoryEntries(scope: MemoryScope, scopeKey: string): MemoryEntryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_memory_entries
         WHERE scope = ? AND scope_key = ?
         ORDER BY category ASC, name ASC`,
      )
      .all(scope, scopeKey) as Record<string, unknown>[];
    return rows.map((r) => this.mapMemoryRow(r));
  }

  getMemoryEntryByName(scope: MemoryScope, scopeKey: string, name: string): MemoryEntryRecord | null {
    const row = this.db
      .prepare('SELECT * FROM km_memory_entries WHERE scope = ? AND scope_key = ? AND name = ?')
      .get(scope, scopeKey, name) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryRow(row) : null;
  }

  getMemoryEntryById(id: string): MemoryEntryRecord | null {
    const row = this.db
      .prepare('SELECT * FROM km_memory_entries WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryRow(row) : null;
  }

  upsertMemoryEntry(input: {
    scope: MemoryScope;
    scopeKey: string;
    category: MemoryCategory;
    name: string;
    title: string;
    description: string;
    body: string;
    updatedDay: string;
    nowMs?: number;
  }): MemoryEntryRecord {
    const nowMs = input.nowMs ?? Date.now();
    const existing = this.getMemoryEntryByName(input.scope, input.scopeKey, input.name);
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.memoryEntry, nowMs);

    if (existing) {
      this.db
        .prepare(
          `UPDATE km_memory_entries
           SET category = ?, title = ?, description = ?, body = ?, updated_day = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(input.category, input.title, input.description, input.body, input.updatedDay, nowMs, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO km_memory_entries
           (id, scope, scope_key, category, name, title, description, body, updated_day, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.scope,
          input.scopeKey,
          input.category,
          input.name,
          input.title,
          input.description,
          input.body,
          input.updatedDay,
          nowMs,
        );
    }

    if (this.ensureMemoryFts()) {
      this.db.prepare('DELETE FROM km_memory_entries_fts WHERE entry_id = ?').run(id);
      this.db
        .prepare(
          `INSERT INTO km_memory_entries_fts (entry_id, scope, scope_key, title, description, body)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.scope, input.scopeKey, input.title, input.description, input.body);
    }

    return this.getMemoryEntryById(id)!;
  }

  deleteMemoryEntry(scope: MemoryScope, scopeKey: string, name: string): MemoryEntryRecord | null {
    const existing = this.getMemoryEntryByName(scope, scopeKey, name);
    if (!existing) return null;
    this.db.prepare('DELETE FROM km_memory_entries WHERE id = ?').run(existing.id);
    if (this.ftsAvailable) {
      this.db.prepare('DELETE FROM km_memory_entries_fts WHERE entry_id = ?').run(existing.id);
    }
    return existing;
  }

  searchMemoryEntries(
    targets: Array<{ scope: MemoryScope; scopeKey: string }>,
    query: string,
    limit = 12,
  ): MemorySearchHit[] {
    const q = query.trim();
    if (!q || targets.length === 0) return [];
    const seen = new Map<string, MemorySearchHit>();

    // 1. FTS5 search if lazily initialized
    if (this.ftsAvailable) {
      const ftsQ = buildFtsQuery(q);
      if (ftsQ) {
        for (const t of targets) {
          try {
            const rows = this.db
              .prepare(
                `SELECT e.*, bm25(km_memory_entries_fts) AS rank_score
                 FROM km_memory_entries_fts f
                 JOIN km_memory_entries e ON e.id = f.entry_id
                 WHERE f.scope = ? AND f.scope_key = ? AND km_memory_entries_fts MATCH ?
                 ORDER BY rank_score ASC
                 LIMIT ?`,
              )
              .all(t.scope, t.scopeKey, ftsQ, limit) as Record<string, unknown>[];
            for (const r of rows) {
              const entry = this.mapMemoryRow(r);
              seen.set(entry.id, {
                id: entry.id,
                scope: entry.scope,
                category: entry.category,
                name: entry.name,
                title: entry.title,
                description: entry.description,
                snippet: makeSnippet(`${entry.title} — ${entry.description} ${entry.body}`, q),
                updatedDay: entry.updatedDay,
                rank: Number(r.rank_score ?? 0),
              });
            }
          } catch {
            // Fall through to LIKE substring search (handles CJK / special punctuation)
          }
        }
      }
    }

    // 2. Substring fallback for CJK phrases and partial tokens (never creates FTS table!)
    const like = `%${q.replace(/[%_]/g, '')}%`;
    for (const t of targets) {
      if (seen.size >= limit) break;
      const rows = this.db
        .prepare(
          `SELECT * FROM km_memory_entries
           WHERE scope = ? AND scope_key = ?
             AND (title LIKE ? OR description LIKE ? OR body LIKE ? OR name LIKE ?)
           ORDER BY updated_at_ms DESC
           LIMIT ?`,
        )
        .all(t.scope, t.scopeKey, like, like, like, like, limit) as Record<string, unknown>[];
      for (const r of rows) {
        const entry = this.mapMemoryRow(r);
        if (seen.has(entry.id)) continue;
        seen.set(entry.id, {
          id: entry.id,
          scope: entry.scope,
          category: entry.category,
          name: entry.name,
          title: entry.title,
          description: entry.description,
          snippet: makeSnippet(`${entry.title} — ${entry.description} ${entry.body}`, q),
          updatedDay: entry.updatedDay,
          rank: 100,
        });
      }
    }

    return [...seen.values()].slice(0, limit);
  }

  // --- Workspace Skills (km_skills) ---

  listWorkspaceSkills(workspaceId: string): WorkspaceSkillRow[] {
    const rows = this.db
      .prepare('SELECT * FROM km_skills WHERE workspace_id = ? ORDER BY slug ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description),
      content: String(r.content),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  upsertWorkspaceSkill(input: {
    workspaceId: string;
    slug: string;
    name: string;
    description: string;
    content: string;
  }): WorkspaceSkillRow {
    const nowMs = Date.now();
    const existing = this.db
      .prepare('SELECT id FROM km_skills WHERE workspace_id = ? AND slug = ?')
      .get(input.workspaceId, input.slug) as { id?: string } | undefined;
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.skill, nowMs);
    if (existing?.id) {
      this.db
        .prepare('UPDATE km_skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ?')
        .run(input.name, input.description, input.content, nowMs, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO km_skills (id, workspace_id, slug, name, description, content, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.workspaceId, input.slug, input.name, input.description, input.content, nowMs);
    }
    return {
      id,
      workspaceId: input.workspaceId,
      slug: input.slug,
      name: input.name,
      description: input.description,
      content: input.content,
      updatedAtMs: nowMs,
    };
  }

  deleteWorkspaceSkill(workspaceId: string, slug: string): boolean {
    const res = this.db.prepare('DELETE FROM km_skills WHERE workspace_id = ? AND slug = ?').run(workspaceId, slug);
    return Number(res.changes) > 0;
  }

  // --- Project Trust Gate (km_project_trusts · KM-04) ---

  getProjectTrust(workspaceId: string, canonicalRepoRoot: string): ProjectTrustRecord | null {
    const row = this.db
      .prepare('SELECT * FROM km_project_trusts WHERE workspace_id = ? AND canonical_repo_root = ?')
      .get(workspaceId, canonicalRepoRoot) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workspaceId: String(row.workspace_id),
      canonicalRepoRoot: String(row.canonical_repo_root),
      trusted: Number(row.trusted) === 1,
      trustedByUserId: String(row.trusted_by_user_id),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  setProjectTrust(input: {
    workspaceId: string;
    canonicalRepoRoot: string;
    trusted: boolean;
    trustedByUserId: string;
  }): ProjectTrustRecord {
    const nowMs = Date.now();
    this.db
      .prepare(
        `INSERT INTO km_project_trusts (workspace_id, canonical_repo_root, trusted, trusted_by_user_id, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, canonical_repo_root)
         DO UPDATE SET trusted = excluded.trusted, trusted_by_user_id = excluded.trusted_by_user_id, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(input.workspaceId, input.canonicalRepoRoot, input.trusted ? 1 : 0, input.trustedByUserId, nowMs);
    return {
      workspaceId: input.workspaceId,
      canonicalRepoRoot: input.canonicalRepoRoot,
      trusted: input.trusted,
      trustedByUserId: input.trustedByUserId,
      updatedAtMs: nowMs,
    };
  }

  listTrustedProjects(workspaceId: string): ProjectTrustRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM km_project_trusts WHERE workspace_id = ? AND trusted = 1 ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      workspaceId: String(r.workspace_id),
      canonicalRepoRoot: String(r.canonical_repo_root),
      trusted: Number(r.trusted) === 1,
      trustedByUserId: String(r.trusted_by_user_id),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  // --- External MCP Servers & Tool Fingerprints (km_mcp_servers / km_mcp_tool_fingerprints · KM-05) ---

  private mapMcpServerRow(row: Record<string, unknown>): StoredMcpServer {
    const serverId = String(row.id);
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'schema_drifted' THEN 1 ELSE 0 END) AS drifted
         FROM km_mcp_tool_fingerprints WHERE server_id = ?`,
      )
      .get(serverId) as { total?: number; drifted?: number } | undefined;

    const allowedRaw = typeof row.allowed_tools_json === 'string' ? row.allowed_tools_json : null;
    const argsRaw = typeof row.args_json === 'string' ? row.args_json : '[]';
    return {
      id: serverId,
      workspaceId: String(row.workspace_id),
      slug: String(row.slug),
      name: String(row.name),
      transport: row.transport as McpTransportKind,
      ...(typeof row.command === 'string' && row.command ? { command: row.command } : {}),
      args: JSON.parse(argsRaw) as string[],
      ...(typeof row.url === 'string' && row.url ? { url: row.url } : {}),
      hasSecrets: typeof row.secrets_enc === 'string' && row.secrets_enc.length > 0,
      ...(typeof row.secrets_enc === 'string' && row.secrets_enc ? { secretsEnc: row.secrets_enc } : {}),
      enabled: Number(row.enabled) === 1,
      ...(allowedRaw ? { allowedTools: JSON.parse(allowedRaw) as string[] } : {}),
      ...(typeof row.last_synced_at_ms === 'number' ? { lastSyncedAtMs: row.last_synced_at_ms } : {}),
      ...(typeof row.last_error === 'string' && row.last_error ? { lastError: row.last_error } : {}),
      toolCount: Number(counts?.total ?? 0),
      driftedToolCount: Number(counts?.drifted ?? 0),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  upsertMcpServer(input: {
    workspaceId: string;
    slug: string;
    name: string;
    transport: McpTransportKind;
    command?: string;
    args?: string[];
    url?: string;
    secretsEnc?: string;
    enabled?: boolean;
    allowedTools?: string[];
  }): StoredMcpServer {
    const nowMs = Date.now();
    const existing = this.db
      .prepare('SELECT id, secrets_enc FROM km_mcp_servers WHERE workspace_id = ? AND slug = ?')
      .get(input.workspaceId, input.slug) as { id?: string; secrets_enc?: string } | undefined;
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.mcpServer, nowMs);
    const secretsEnc = input.secretsEnc !== undefined ? input.secretsEnc : (existing?.secrets_enc ?? null);
    const argsJson = JSON.stringify(input.args ?? []);
    const allowedJson = input.allowedTools ? JSON.stringify(input.allowedTools) : null;
    const enabled = input.enabled === false ? 0 : 1;

    if (existing?.id) {
      this.db
        .prepare(
          `UPDATE km_mcp_servers
           SET name = ?, transport = ?, command = ?, args_json = ?, url = ?, secrets_enc = ?,
               enabled = ?, allowed_tools_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          input.transport,
          input.command ?? null,
          argsJson,
          input.url ?? null,
          secretsEnc,
          enabled,
          allowedJson,
          nowMs,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO km_mcp_servers
           (id, workspace_id, slug, name, transport, command, args_json, url, secrets_enc, enabled, allowed_tools_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.slug,
          input.name,
          input.transport,
          input.command ?? null,
          argsJson,
          input.url ?? null,
          secretsEnc,
          enabled,
          allowedJson,
          nowMs,
          nowMs,
        );
    }

    return this.getMcpServerById(id)!;
  }

  getMcpServerById(serverId: string): StoredMcpServer | null {
    const row = this.db
      .prepare('SELECT * FROM km_mcp_servers WHERE id = ?')
      .get(serverId) as Record<string, unknown> | undefined;
    return row ? this.mapMcpServerRow(row) : null;
  }

  getMcpServerBySlug(workspaceId: string, slug: string): StoredMcpServer | null {
    const row = this.db
      .prepare('SELECT * FROM km_mcp_servers WHERE workspace_id = ? AND slug = ?')
      .get(workspaceId, slug) as Record<string, unknown> | undefined;
    return row ? this.mapMcpServerRow(row) : null;
  }

  listMcpServers(workspaceId: string): StoredMcpServer[] {
    const rows = this.db
      .prepare('SELECT * FROM km_mcp_servers WHERE workspace_id = ? ORDER BY slug ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMcpServerRow(r));
  }

  updateMcpServerSyncMeta(serverId: string, meta: { lastSyncedAtMs?: number; lastError?: string | null }): void {
    const nowMs = Date.now();
    this.db
      .prepare('UPDATE km_mcp_servers SET last_synced_at_ms = COALESCE(?, last_synced_at_ms), last_error = ?, updated_at_ms = ? WHERE id = ?')
      .run(meta.lastSyncedAtMs ?? null, meta.lastError ?? null, nowMs, serverId);
  }

  deleteMcpServer(workspaceId: string, serverId: string): boolean {
    const existing = this.getMcpServerById(serverId);
    if (!existing || existing.workspaceId !== workspaceId) return false;
    this.db.prepare('DELETE FROM km_mcp_tool_fingerprints WHERE server_id = ?').run(serverId);
    const res = this.db.prepare('DELETE FROM km_mcp_servers WHERE id = ?').run(serverId);
    return Number(res.changes) > 0;
  }

  private mapFingerprintRow(row: Record<string, unknown>, serverSlug: string): McpToolFingerprintRecord {
    return {
      serverId: String(row.server_id),
      serverSlug,
      toolName: String(row.tool_name),
      description: String(row.description),
      inputSchemaJson: String(row.input_schema_json),
      sha256: String(row.sha256),
      status: row.status as McpToolFingerprintStatus,
      ...(typeof row.drifted_description === 'string' ? { driftedDescription: row.drifted_description } : {}),
      ...(typeof row.drifted_input_schema_json === 'string'
        ? { driftedInputSchemaJson: row.drifted_input_schema_json }
        : {}),
      ...(typeof row.drifted_sha256 === 'string' ? { driftedSha256: row.drifted_sha256 } : {}),
      approvedAtMs: Number(row.approved_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  listToolFingerprints(serverId: string, serverSlug: string): McpToolFingerprintRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM km_mcp_tool_fingerprints WHERE server_id = ? ORDER BY tool_name ASC')
      .all(serverId) as Record<string, unknown>[];
    return rows.map((r) => this.mapFingerprintRow(r, serverSlug));
  }

  getToolFingerprint(serverId: string, serverSlug: string, toolName: string): McpToolFingerprintRecord | null {
    const row = this.db
      .prepare('SELECT * FROM km_mcp_tool_fingerprints WHERE server_id = ? AND tool_name = ?')
      .get(serverId, toolName) as Record<string, unknown> | undefined;
    return row ? this.mapFingerprintRow(row, serverSlug) : null;
  }

  upsertApprovedToolFingerprint(input: {
    serverId: string;
    toolName: string;
    description: string;
    inputSchemaJson: string;
    sha256: string;
  }): void {
    const nowMs = Date.now();
    this.db
      .prepare(
        `INSERT INTO km_mcp_tool_fingerprints
         (server_id, tool_name, description, input_schema_json, sha256, status, drifted_description, drifted_input_schema_json, drifted_sha256, approved_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'approved', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(server_id, tool_name)
         DO UPDATE SET description = excluded.description, input_schema_json = excluded.input_schema_json,
           sha256 = excluded.sha256, status = 'approved',
           drifted_description = NULL, drifted_input_schema_json = NULL, drifted_sha256 = NULL,
           approved_at_ms = excluded.approved_at_ms, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(input.serverId, input.toolName, input.description, input.inputSchemaJson, input.sha256, nowMs, nowMs);
  }

  markToolFingerprintDrifted(input: {
    serverId: string;
    toolName: string;
    driftedDescription: string;
    driftedInputSchemaJson: string;
    driftedSha256: string;
  }): void {
    const nowMs = Date.now();
    this.db
      .prepare(
        `UPDATE km_mcp_tool_fingerprints
         SET status = 'schema_drifted',
             drifted_description = ?,
             drifted_input_schema_json = ?,
             drifted_sha256 = ?,
             updated_at_ms = ?
         WHERE server_id = ? AND tool_name = ?`,
      )
      .run(
        input.driftedDescription,
        input.driftedInputSchemaJson,
        input.driftedSha256,
        nowMs,
        input.serverId,
        input.toolName,
      );
  }

  // --- Project Assets (km_project_assets · B0-02) ---

  private mapAssetRow(row: Record<string, unknown>): StoredProjectAsset {
    const id = String(row.id);
    const projectId = String(row.project_id);
    return {
      id,
      uri: formatAssetUri(projectId, id),
      workspaceId: String(row.workspace_id),
      projectId,
      name: String(row.name),
      kind: row.kind as ProjectAssetKind,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      sha256: String(row.sha256),
      textIndexed: Number(row.text_indexed) === 1,
      ...(typeof row.source_session_id === 'string' && row.source_session_id
        ? { sourceSessionId: row.source_session_id }
        : {}),
      ...(typeof row.source_run_id === 'string' && row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
      ...(typeof row.source_node_id === 'string' && row.source_node_id ? { sourceNodeId: row.source_node_id } : {}),
      tags: JSON.parse(typeof row.tags_json === 'string' ? row.tags_json : '[]') as string[],
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      ...(typeof row.blob_path === 'string' && row.blob_path ? { blobPath: row.blob_path } : {}),
      ...(typeof row.inline_text === 'string' ? { inlineText: row.inline_text } : {}),
      ...(typeof row.inline_base64 === 'string' ? { inlineBase64: row.inline_base64 } : {}),
    };
  }

  insertProjectAsset(input: {
    workspaceId: string;
    projectId: string;
    name: string;
    kind: ProjectAssetKind;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    blobPath?: string;
    inlineText?: string;
    inlineBase64?: string;
    textIndexed: boolean;
    sourceSessionId?: string;
    sourceRunId?: string;
    sourceNodeId?: string;
    tags?: string[];
    nowMs?: number;
  }): StoredProjectAsset {
    const nowMs = input.nowMs ?? Date.now();
    const id = createPrefixedId(ID_PREFIXES.projectAsset, nowMs);
    this.db
      .prepare(
        `INSERT INTO km_project_assets
         (id, workspace_id, project_id, name, kind, mime_type, size_bytes, sha256, blob_path, inline_text, inline_base64,
          text_indexed, source_session_id, source_run_id, source_node_id, tags_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.name,
        input.kind,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        input.blobPath ?? null,
        input.inlineText ?? null,
        input.inlineBase64 ?? null,
        input.textIndexed ? 1 : 0,
        input.sourceSessionId ?? null,
        input.sourceRunId ?? null,
        input.sourceNodeId ?? null,
        JSON.stringify(input.tags ?? []),
        nowMs,
        nowMs,
      );
    return this.getProjectAssetById(id)!;
  }

  getProjectAssetById(assetId: string): StoredProjectAsset | null {
    const row = this.db.prepare('SELECT * FROM km_project_assets WHERE id = ?').get(assetId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAssetRow(row) : null;
  }

  listProjectAssets(
    workspaceId: string,
    projectId: string,
    opts?: { kind?: ProjectAssetKind | undefined; limit?: number | undefined },
  ): StoredProjectAsset[] {
    const limit = opts?.limit ?? 100;
    const rows = opts?.kind
      ? (this.db
          .prepare(
            `SELECT * FROM km_project_assets
             WHERE workspace_id = ? AND project_id = ? AND kind = ?
             ORDER BY updated_at_ms DESC LIMIT ?`,
          )
          .all(workspaceId, projectId, opts.kind, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM km_project_assets
             WHERE workspace_id = ? AND project_id = ?
             ORDER BY updated_at_ms DESC LIMIT ?`,
          )
          .all(workspaceId, projectId, limit) as Record<string, unknown>[]);
    return rows.map((r) => this.mapAssetRow(r));
  }

  deleteProjectAsset(workspaceId: string, assetId: string): { deleted: boolean; orphanBlobPath?: string } {
    const existing = this.getProjectAssetById(assetId);
    if (!existing || existing.workspaceId !== workspaceId) return { deleted: false };
    this.db.prepare('DELETE FROM km_project_assets WHERE id = ?').run(assetId);
    if (existing.blobPath) {
      const refCount = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM km_project_assets WHERE sha256 = ?')
        .get(existing.sha256) as { cnt?: number } | undefined;
      if (Number(refCount?.cnt ?? 0) === 0) {
        return { deleted: true, orphanBlobPath: existing.blobPath };
      }
    }
    return { deleted: true };
  }

  // --- Lightweight Platform Knowledge Base (km_knowledge_bases / km_kb_documents / km_kb_chunks · KM-03 / SEC-08) ---

  private ensureKbFts(): boolean {
    if (this.kbFtsInitialized) return this.kbFtsAvailable === true;
    this.kbFtsInitialized = true;
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS km_kb_chunks_fts USING fts5(
          chunk_id UNINDEXED,
          kb_id UNINDEXED,
          doc_id UNINDEXED,
          doc_version UNINDEXED,
          heading_path,
          content
        );
      `);
      this.kbFtsAvailable = true;
    } catch {
      this.kbFtsAvailable = false;
    }
    return this.kbFtsAvailable;
  }

  private mapKbRow(row: Record<string, unknown>): KnowledgeBaseRecord {
    const kbId = String(row.id);
    const cnt = this.db.prepare('SELECT COUNT(*) AS c FROM km_kb_documents WHERE kb_id = ?').get(kbId) as
      | { c?: number }
      | undefined;
    return {
      id: kbId,
      workspaceId: String(row.workspace_id),
      ownerKind: row.owner_kind as KbOwnerKind,
      ownerId: String(row.owner_id),
      slug: String(row.slug),
      title: String(row.title),
      description: String(row.description ?? ''),
      docCount: Number(cnt?.c ?? 0),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapKbDocRow(row: Record<string, unknown>): KbDocumentRecord {
    return {
      id: String(row.id),
      kbId: String(row.kb_id),
      workspaceId: String(row.workspace_id),
      sourceName: String(row.source_name),
      mimeType: String(row.mime_type),
      sha256: String(row.sha256),
      activeVersion: Number(row.active_version),
      chunkCount: Number(row.chunk_count),
      sizeBytes: Number(row.size_bytes),
      ...(typeof row.asset_id === 'string' && row.asset_id ? { assetId: row.asset_id } : {}),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  upsertKnowledgeBase(input: {
    workspaceId: string;
    ownerKind: KbOwnerKind;
    ownerId: string;
    slug: string;
    title: string;
    description?: string;
    nowMs?: number;
  }): KnowledgeBaseRecord {
    const nowMs = input.nowMs ?? Date.now();
    const existing = this.db
      .prepare(
        'SELECT id FROM km_knowledge_bases WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND slug = ?',
      )
      .get(input.workspaceId, input.ownerKind, input.ownerId, input.slug) as { id?: string } | undefined;
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.knowledgeBase, nowMs);
    if (existing?.id) {
      this.db
        .prepare('UPDATE km_knowledge_bases SET title = ?, description = ?, updated_at_ms = ? WHERE id = ?')
        .run(input.title, input.description ?? '', nowMs, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO km_knowledge_bases (id, workspace_id, owner_kind, owner_id, slug, title, description, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.workspaceId, input.ownerKind, input.ownerId, input.slug, input.title, input.description ?? '', nowMs, nowMs);
    }
    return this.getKnowledgeBaseById(id)!;
  }

  getKnowledgeBaseById(kbId: string): KnowledgeBaseRecord | null {
    const row = this.db.prepare('SELECT * FROM km_knowledge_bases WHERE id = ?').get(kbId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapKbRow(row) : null;
  }

  listKnowledgeBases(
    workspaceId: string,
    filter?: { ownerKind?: KbOwnerKind | undefined; ownerId?: string | undefined; slug?: string | undefined },
  ): KnowledgeBaseRecord[] {
    const clauses = ['workspace_id = ?'];
    const params: Array<string> = [workspaceId];
    if (filter?.ownerKind) {
      clauses.push('owner_kind = ?');
      params.push(filter.ownerKind);
    }
    if (filter?.ownerId) {
      clauses.push('owner_id = ?');
      params.push(filter.ownerId);
    }
    if (filter?.slug) {
      clauses.push('slug = ?');
      params.push(filter.slug);
    }
    const rows = this.db
      .prepare(`SELECT * FROM km_knowledge_bases WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapKbRow(r));
  }

  listKbDocuments(kbId: string): KbDocumentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM km_kb_documents WHERE kb_id = ? ORDER BY updated_at_ms DESC')
      .all(kbId) as Record<string, unknown>[];
    return rows.map((r) => this.mapKbDocRow(r));
  }

  getKbDocumentById(docId: string): KbDocumentRecord | null {
    const row = this.db.prepare('SELECT * FROM km_kb_documents WHERE id = ?').get(docId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapKbDocRow(row) : null;
  }

  /**
   * KM-03: Atomic hot-update document versioning.
   * Writes new version chunks + FTS5 entries, flips active_version atomically inside a transaction, then cleans up old chunks.
   */
  upsertKbDocumentHotUpdate(input: {
    kbId: string;
    workspaceId: string;
    sourceName: string;
    mimeType: string;
    sha256: string;
    sizeBytes: number;
    assetId?: string;
    chunks: DocumentChunk[];
    nowMs?: number;
  }): KbDocumentRecord {
    const nowMs = input.nowMs ?? Date.now();
    const existingRow = this.db
      .prepare('SELECT * FROM km_kb_documents WHERE kb_id = ? AND source_name = ?')
      .get(input.kbId, input.sourceName) as Record<string, unknown> | undefined;
    const existing = existingRow ? this.mapKbDocRow(existingRow) : null;

    if (existing && existing.sha256 === input.sha256 && existing.chunkCount === input.chunks.length) {
      return existing;
    }

    const useFts = this.ensureKbFts();
    const docId = existing?.id ?? createPrefixedId(ID_PREFIXES.kbDocument, nowMs);
    const nextVersion = existing ? existing.activeVersion + 1 : 1;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insChunk = this.db.prepare(
        `INSERT INTO km_kb_chunks (id, kb_id, doc_id, doc_version, chunk_index, heading_path, content, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insFts = useFts
        ? this.db.prepare(
            `INSERT INTO km_kb_chunks_fts (chunk_id, kb_id, doc_id, doc_version, heading_path, content)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
        : null;

      for (const ch of input.chunks) {
        const chunkId = `${docId}_v${nextVersion}_${ch.chunkIndex}`;
        insChunk.run(chunkId, input.kbId, docId, nextVersion, ch.chunkIndex, ch.headingPath, ch.content, nowMs);
        insFts?.run(chunkId, input.kbId, docId, nextVersion, ch.headingPath, ch.content);
      }

      if (existing) {
        this.db
          .prepare(
            `UPDATE km_kb_documents
             SET mime_type = ?, sha256 = ?, active_version = ?, chunk_count = ?, size_bytes = ?, asset_id = COALESCE(?, asset_id), updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            input.mimeType,
            input.sha256,
            nextVersion,
            input.chunks.length,
            input.sizeBytes,
            input.assetId ?? null,
            nowMs,
            docId,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO km_kb_documents (id, kb_id, workspace_id, source_name, mime_type, sha256, active_version, chunk_count, size_bytes, asset_id, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            docId,
            input.kbId,
            input.workspaceId,
            input.sourceName,
            input.mimeType,
            input.sha256,
            nextVersion,
            input.chunks.length,
            input.sizeBytes,
            input.assetId ?? null,
            nowMs,
          );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    // Post-switch cleanup of obsolete versions (readers already switched to active_version atomically)
    if (existing) {
      this.db.prepare('DELETE FROM km_kb_chunks WHERE doc_id = ? AND doc_version < ?').run(docId, nextVersion);
      if (useFts) {
        this.db.prepare('DELETE FROM km_kb_chunks_fts WHERE doc_id = ? AND doc_version < ?').run(docId, nextVersion);
      }
    }

    return this.getKbDocumentById(docId)!;
  }

  deleteKbDocument(workspaceId: string, docId: string): boolean {
    const existing = this.getKbDocumentById(docId);
    if (!existing || existing.workspaceId !== workspaceId) return false;
    this.db.prepare('DELETE FROM km_kb_chunks WHERE doc_id = ?').run(docId);
    if (this.kbFtsAvailable) {
      this.db.prepare('DELETE FROM km_kb_chunks_fts WHERE doc_id = ?').run(docId);
    }
    const res = this.db.prepare('DELETE FROM km_kb_documents WHERE id = ?').run(docId);
    return Number(res.changes) > 0;
  }

  searchKbChunks(kbIds: string[], query: string, limit = 8): KbSearchHit[] {
    const q = query.trim();
    if (!q || kbIds.length === 0) return [];
    const placeholders = kbIds.map(() => '?').join(', ');
    const seen = new Map<string, KbSearchHit>();

    const toHit = (row: Record<string, unknown>, rank: number): KbSearchHit => {
      const kbSlug = String(row.kb_slug);
      const sourceName = String(row.source_name);
      const headingPath = typeof row.heading_path === 'string' && row.heading_path ? row.heading_path : undefined;
      const content = String(row.content);
      return {
        chunkId: String(row.id),
        kbId: String(row.kb_id),
        kbSlug,
        docId: String(row.doc_id),
        sourceName,
        docVersion: Number(row.doc_version),
        chunkIndex: Number(row.chunk_index),
        ...(headingPath ? { headingPath } : {}),
        content,
        rank,
        wrappedXml: wrapUntrustedKbChunk({ kbSlug, sourceName, headingPath, content }),
      };
    };

    // 1. FTS5 BM25 search restricted strictly to active document versions
    if (this.kbFtsAvailable) {
      const ftsQ = buildFtsQuery(q);
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare(
              `SELECT c.*, d.source_name, kb.slug AS kb_slug, bm25(km_kb_chunks_fts) AS rank_score
               FROM km_kb_chunks_fts f
               JOIN km_kb_chunks c ON c.id = f.chunk_id
               JOIN km_kb_documents d ON d.id = c.doc_id AND c.doc_version = d.active_version
               JOIN km_knowledge_bases kb ON kb.id = c.kb_id
               WHERE c.kb_id IN (${placeholders}) AND km_kb_chunks_fts MATCH ?
               ORDER BY rank_score ASC
               LIMIT ?`,
            )
            .all(...kbIds, ftsQ, limit) as Record<string, unknown>[];
          for (const r of rows) {
            const hit = toHit(r, Number(r.rank_score ?? 0));
            seen.set(hit.chunkId, hit);
          }
        } catch {
          // Fall through to LIKE substring search
        }
      }
    }

    // 2. Substring fallback for CJK phrases and partial identifiers
    if (seen.size < limit) {
      const like = `%${q.replace(/[%_]/g, '')}%`;
      const rows = this.db
        .prepare(
          `SELECT c.*, d.source_name, kb.slug AS kb_slug
           FROM km_kb_chunks c
           JOIN km_kb_documents d ON d.id = c.doc_id AND c.doc_version = d.active_version
           JOIN km_knowledge_bases kb ON kb.id = c.kb_id
           WHERE c.kb_id IN (${placeholders})
             AND (c.content LIKE ? OR c.heading_path LIKE ? OR d.source_name LIKE ?)
           ORDER BY d.updated_at_ms DESC, c.chunk_index ASC
           LIMIT ?`,
        )
        .all(...kbIds, like, like, like, limit) as Record<string, unknown>[];
      for (const r of rows) {
        const hit = toHit(r, 100);
        if (!seen.has(hit.chunkId)) seen.set(hit.chunkId, hit);
      }
    }

    return [...seen.values()].slice(0, limit);
  }

  // --- Project Context Timeline Archive (km_project_context_entries · B0-03) ---

  private mapContextRow(row: Record<string, unknown>): ProjectContextEntry {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      kind: row.kind as ProjectContextKind,
      ...(typeof row.source_session_id === 'string' && row.source_session_id
        ? { sourceSessionId: row.source_session_id }
        : {}),
      ...(typeof row.source_run_id === 'string' && row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
      ...(typeof row.source_node_id === 'string' && row.source_node_id ? { sourceNodeId: row.source_node_id } : {}),
      title: String(row.title),
      summary: String(row.summary),
      filesTouched: JSON.parse(typeof row.files_touched_json === 'string' ? row.files_touched_json : '[]') as string[],
      commandsRun: JSON.parse(typeof row.commands_run_json === 'string' ? row.commands_run_json : '[]') as string[],
      assetUris: JSON.parse(typeof row.asset_uris_json === 'string' ? row.asset_uris_json : '[]') as string[],
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  upsertProjectContextEntry(input: {
    workspaceId: string;
    projectId: string;
    kind: ProjectContextKind;
    sourceSessionId?: string;
    sourceRunId?: string;
    sourceNodeId?: string;
    title: string;
    summary: string;
    filesTouched?: string[];
    commandsRun?: string[];
    assetUris?: string[];
    nowMs?: number;
  }): ProjectContextEntry {
    const nowMs = input.nowMs ?? Date.now();
    // Keep one rolling live snapshot per session for work_ledger; append distinct entries for handovers/notes/summaries.
    const existing =
      input.kind === 'work_ledger' && input.sourceSessionId
        ? (this.db
            .prepare(
              `SELECT id FROM km_project_context_entries
               WHERE workspace_id = ? AND project_id = ? AND kind = 'work_ledger' AND source_session_id = ?`,
            )
            .get(input.workspaceId, input.projectId, input.sourceSessionId) as { id?: string } | undefined)
        : undefined;

    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.contextEntry, nowMs);
    if (existing?.id) {
      this.db
        .prepare(
          `UPDATE km_project_context_entries
           SET title = ?, summary = ?, files_touched_json = ?, commands_run_json = ?, asset_uris_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.title,
          input.summary,
          JSON.stringify(input.filesTouched ?? []),
          JSON.stringify(input.commandsRun ?? []),
          JSON.stringify(input.assetUris ?? []),
          nowMs,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO km_project_context_entries
           (id, workspace_id, project_id, kind, source_session_id, source_run_id, source_node_id, title, summary,
            files_touched_json, commands_run_json, asset_uris_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.projectId,
          input.kind,
          input.sourceSessionId ?? null,
          input.sourceRunId ?? null,
          input.sourceNodeId ?? null,
          input.title,
          input.summary,
          JSON.stringify(input.filesTouched ?? []),
          JSON.stringify(input.commandsRun ?? []),
          JSON.stringify(input.assetUris ?? []),
          nowMs,
          nowMs,
        );
    }

    const row = this.db.prepare('SELECT * FROM km_project_context_entries WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapContextRow(row);
  }

  listProjectContextEntries(workspaceId: string, projectId: string, limit = 30): ProjectContextEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_project_context_entries
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapContextRow(r));
  }

  searchProjectContextEntries(
    workspaceId: string,
    projectId: string,
    query: string,
    limit = 15,
  ): ProjectContextEntry[] {
    const q = query.trim();
    if (!q) return this.listProjectContextEntries(workspaceId, projectId, limit);
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM km_project_context_entries
         WHERE workspace_id = ? AND project_id = ?
           AND (title LIKE ? OR summary LIKE ? OR files_touched_json LIKE ? OR commands_run_json LIKE ?)
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, like, like, like, like, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapContextRow(r));
  }

  // --- B2-03: Scheduler & Idempotent Schedule Runs (KM-06 / KM-07) ---

  private mapScheduleRow(r: Record<string, unknown>): StoredSchedule {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      workspaceId: String(r.workspace_id),
      name: String(r.name),
      enabled: Number(r.enabled) === 1,
      triggerKind: String(r.trigger_kind) as ScheduleTriggerKind,
      ...(r.cron_expr ? { cronExpr: String(r.cron_expr) } : {}),
      timezone: String(r.timezone ?? 'UTC'),
      exactTiming: Number(r.exact_timing) === 1,
      ...(r.interval_sec !== null && r.interval_sec !== undefined ? { intervalSec: Number(r.interval_sec) } : {}),
      ...(r.run_at_ms !== null && r.run_at_ms !== undefined ? { runAtMs: Number(r.run_at_ms) } : {}),
      ...(r.event_topic ? { eventTopic: String(r.event_topic) } : {}),
      webhookSecretSet: Boolean(r.webhook_secret_enc),
      ...(r.webhook_secret_enc ? { webhookSecretEnc: String(r.webhook_secret_enc) } : {}),
      concurrencyPolicy: String(r.concurrency_policy ?? 'skip') as ScheduleConcurrencyPolicy,
      actionKind: String(r.action_kind) as ScheduleActionKind,
      actionConfig: JSON.parse(String(r.action_config_json ?? '{}')) as Record<string, unknown>,
      ...(r.last_fired_at_ms !== null && r.last_fired_at_ms !== undefined
        ? { lastFiredAtMs: Number(r.last_fired_at_ms) }
        : {}),
      ...(r.next_run_at_ms !== null && r.next_run_at_ms !== undefined ? { nextRunAtMs: Number(r.next_run_at_ms) } : {}),
      createdBy: String(r.created_by),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  private mapScheduleRunRow(r: Record<string, unknown>): ScheduleRunRecord {
    return {
      id: String(r.id),
      scheduleId: String(r.schedule_id),
      workspaceId: String(r.workspace_id),
      fireKey: String(r.fire_key),
      status: String(r.status) as ScheduleRunStatus,
      triggerSource: String(r.trigger_source) as ScheduleTriggerSource,
      ...(r.result_summary ? { resultSummary: String(r.result_summary) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      startedAtMs: Number(r.started_at_ms),
      ...(r.finished_at_ms !== null && r.finished_at_ms !== undefined ? { finishedAtMs: Number(r.finished_at_ms) } : {}),
    };
  }

  upsertSchedule(input: {
    id?: string;
    orgId: string;
    workspaceId: string;
    name: string;
    enabled: boolean;
    triggerKind: ScheduleTriggerKind;
    cronExpr?: string;
    timezone: string;
    exactTiming: boolean;
    intervalSec?: number;
    runAtMs?: number;
    eventTopic?: string;
    webhookSecretEnc?: string;
    concurrencyPolicy: ScheduleConcurrencyPolicy;
    actionKind: ScheduleActionKind;
    actionConfig: Record<string, unknown>;
    nextRunAtMs?: number;
    createdBy: string;
    nowMs: number;
  }): StoredSchedule {
    const existing = input.id ? this.getScheduleById(input.id) : undefined;
    const id = existing ? existing.id : input.id || createPrefixedId(ID_PREFIXES.schedule, input.nowMs);
    if (existing) {
      this.db
        .prepare(
          `UPDATE km_schedules SET
             name = ?, enabled = ?, trigger_kind = ?, cron_expr = ?, timezone = ?, exact_timing = ?,
             interval_sec = ?, run_at_ms = ?, event_topic = ?, webhook_secret_enc = ?,
             concurrency_policy = ?, action_kind = ?, action_config_json = ?, next_run_at_ms = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          input.enabled ? 1 : 0,
          input.triggerKind,
          input.cronExpr ?? null,
          input.timezone,
          input.exactTiming ? 1 : 0,
          input.intervalSec ?? null,
          input.runAtMs ?? null,
          input.eventTopic ?? null,
          input.webhookSecretEnc ?? existing.webhookSecretEnc ?? null,
          input.concurrencyPolicy,
          input.actionKind,
          JSON.stringify(input.actionConfig),
          input.nextRunAtMs ?? null,
          input.nowMs,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO km_schedules(
             id, org_id, workspace_id, name, enabled, trigger_kind, cron_expr, timezone, exact_timing,
             interval_sec, run_at_ms, event_topic, webhook_secret_enc, concurrency_policy,
             action_kind, action_config_json, last_fired_at_ms, next_run_at_ms, created_by, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.orgId,
          input.workspaceId,
          input.name,
          input.enabled ? 1 : 0,
          input.triggerKind,
          input.cronExpr ?? null,
          input.timezone,
          input.exactTiming ? 1 : 0,
          input.intervalSec ?? null,
          input.runAtMs ?? null,
          input.eventTopic ?? null,
          input.webhookSecretEnc ?? null,
          input.concurrencyPolicy,
          input.actionKind,
          JSON.stringify(input.actionConfig),
          input.nextRunAtMs ?? null,
          input.createdBy,
          input.nowMs,
          input.nowMs,
        );
    }
    return this.getScheduleById(id)!;
  }

  getScheduleById(scheduleId: string): StoredSchedule | undefined {
    const row = this.db.prepare('SELECT * FROM km_schedules WHERE id = ?').get(scheduleId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapScheduleRow(row) : undefined;
  }

  listSchedules(workspaceId: string): StoredSchedule[] {
    const rows = this.db
      .prepare('SELECT * FROM km_schedules WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapScheduleRow(r));
  }

  listDueSchedules(nowMs: number): StoredSchedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_schedules
         WHERE enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
         ORDER BY next_run_at_ms ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map((r) => this.mapScheduleRow(r));
  }

  listEventSchedules(workspaceId: string, topic: string): StoredSchedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_schedules
         WHERE workspace_id = ? AND enabled = 1 AND trigger_kind = 'domain_event' AND event_topic = ?`,
      )
      .all(workspaceId, topic) as Record<string, unknown>[];
    return rows.map((r) => this.mapScheduleRow(r));
  }

  updateScheduleRuntime(
    scheduleId: string,
    patch: { enabled?: boolean; lastFiredAtMs?: number; nextRunAtMs?: number | null; updatedAtMs: number },
  ): StoredSchedule | undefined {
    const existing = this.getScheduleById(scheduleId);
    if (!existing) return undefined;
    this.db
      .prepare(
        `UPDATE km_schedules SET enabled = ?, last_fired_at_ms = ?, next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
      )
      .run(
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.lastFiredAtMs !== undefined ? patch.lastFiredAtMs : (existing.lastFiredAtMs ?? null),
        patch.nextRunAtMs === null ? null : (patch.nextRunAtMs ?? existing.nextRunAtMs ?? null),
        patch.updatedAtMs,
        scheduleId,
      );
    return this.getScheduleById(scheduleId);
  }

  deleteSchedule(workspaceId: string, scheduleId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM km_schedules WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, scheduleId);
    if (Number(res.changes) > 0) {
      this.db.prepare('DELETE FROM km_schedule_runs WHERE schedule_id = ?').run(scheduleId);
      return true;
    }
    return false;
  }

  hasRunningScheduleRun(scheduleId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS hit FROM km_schedule_runs WHERE schedule_id = ? AND status = 'running' LIMIT 1")
      .get(scheduleId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  /** Atomic idempotent fire_key claim via UNIQUE(fire_key) constraint (KM-06). Returns null if already claimed. */
  claimScheduleRun(input: {
    scheduleId: string;
    workspaceId: string;
    fireKey: string;
    status: ScheduleRunStatus;
    triggerSource: ScheduleTriggerSource;
    resultSummary?: string;
    startedAtMs: number;
    finishedAtMs?: number;
  }): ScheduleRunRecord | null {
    const id = createPrefixedId(ID_PREFIXES.sessionEvent, input.startedAtMs);
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO km_schedule_runs(
           id, schedule_id, workspace_id, fire_key, status, trigger_source, result_summary, error, started_at_ms, finished_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.scheduleId,
        input.workspaceId,
        input.fireKey,
        input.status,
        input.triggerSource,
        input.resultSummary ?? null,
        input.startedAtMs,
        input.finishedAtMs ?? null,
      );
    if (Number(res.changes) === 0) return null;
    const row = this.db.prepare('SELECT * FROM km_schedule_runs WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapScheduleRunRow(row);
  }

  finishScheduleRun(
    runId: string,
    patch: { status: ScheduleRunStatus; resultSummary?: string; error?: string; finishedAtMs: number },
  ): ScheduleRunRecord | undefined {
    this.db
      .prepare(
        `UPDATE km_schedule_runs SET status = ?, result_summary = COALESCE(?, result_summary), error = ?, finished_at_ms = ? WHERE id = ?`,
      )
      .run(patch.status, patch.resultSummary ?? null, patch.error ?? null, patch.finishedAtMs, runId);
    const row = this.db.prepare('SELECT * FROM km_schedule_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapScheduleRunRow(row) : undefined;
  }

  cancelRunningScheduleRuns(scheduleId: string, finishedAtMs: number): void {
    this.db
      .prepare(
        `UPDATE km_schedule_runs SET status = 'skipped', error = 'Replaced by newer trigger', finished_at_ms = ?
         WHERE schedule_id = ? AND status = 'running'`,
      )
      .run(finishedAtMs, scheduleId);
  }

  listScheduleRuns(workspaceId: string, scheduleId?: string, limit = 40): ScheduleRunRecord[] {
    const rows = scheduleId
      ? (this.db
          .prepare(
            `SELECT * FROM km_schedule_runs WHERE workspace_id = ? AND schedule_id = ?
             ORDER BY started_at_ms DESC LIMIT ?`,
          )
          .all(workspaceId, scheduleId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM km_schedule_runs WHERE workspace_id = ?
             ORDER BY started_at_ms DESC LIMIT ?`,
          )
          .all(workspaceId, limit) as Record<string, unknown>[]);
    return rows.map((r) => this.mapScheduleRunRow(r));
  }

  // --- B2.5: Project LLM Wiki Repository (km_wiki_pages / km_wiki_pages_fts / km_wiki_logs) ---

  private ensureWikiFts(): boolean {
    if (this.wikiFtsInitialized) return this.wikiFtsAvailable === true;
    this.wikiFtsInitialized = true;
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS km_wiki_pages_fts USING fts5(
          page_id UNINDEXED,
          workspace_id UNINDEXED,
          project_id UNINDEXED,
          path,
          title,
          summary,
          content,
          tokenize = 'unicode61'
        );
      `);
      this.wikiFtsAvailable = true;
    } catch {
      this.wikiFtsAvailable = false;
    }
    return this.wikiFtsAvailable;
  }

  private mapWikiPageRow(r: Record<string, unknown>): WikiPageRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      path: String(r.path),
      title: String(r.title),
      summary: String(r.summary ?? ''),
      content: String(r.content ?? ''),
      links: JSON.parse(String(r.links_json ?? '[]')) as string[],
      sourceAssetUris: JSON.parse(String(r.source_asset_uris_json ?? '[]')) as string[],
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      version: Number(r.version),
      updatedBy: String(r.updated_by),
      ...(r.updated_by_teammate ? { updatedByTeammate: String(r.updated_by_teammate) } : {}),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  private mapWikiLogRow(r: Record<string, unknown>): WikiLogEntry {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      action: r.action as WikiLogAction,
      pagePath: String(r.page_path),
      summary: String(r.summary ?? ''),
      actor: String(r.actor),
      ...(r.teammate_slug ? { teammateSlug: String(r.teammate_slug) } : {}),
      ...(r.source_run_id ? { sourceRunId: String(r.source_run_id) } : {}),
      createdAtMs: Number(r.created_at_ms),
    };
  }

  upsertWikiPage(input: {
    workspaceId: string;
    projectId: string;
    path: string;
    title: string;
    summary: string;
    content: string;
    links: string[];
    sourceAssetUris: string[];
    tags: string[];
    updatedBy: string;
    updatedByTeammate?: string;
    sourceRunId?: string;
    sourceNodeId?: string;
    commitMessage?: string;
    nowMs: number;
  }): { page: WikiPageRecord; created: boolean } {
    const existing = this.getWikiPage(input.workspaceId, input.projectId, input.path);
    const id = existing?.id ?? createPrefixedId(ID_PREFIXES.wikiPage, input.nowMs);
    const version = (existing?.version ?? 0) + 1;
    const createdAtMs = existing?.createdAtMs ?? input.nowMs;

    // Backfill legacy pre-B2.6 revision before advancing version so v(n-1) is never lost on first edit
    if (existing && !this.getWikiRevision(input.workspaceId, input.projectId, input.path, existing.version)) {
      this.insertWikiRevision({
        workspaceId: existing.workspaceId,
        projectId: existing.projectId,
        pageId: existing.id,
        path: existing.path,
        version: existing.version,
        title: existing.title,
        summary: existing.summary,
        content: existing.content,
        links: existing.links,
        sourceAssetUris: existing.sourceAssetUris,
        tags: existing.tags,
        actor: existing.updatedBy,
        ...(existing.updatedByTeammate ? { teammateSlug: existing.updatedByTeammate } : {}),
        commitMessage: 'Backfilled prior revision',
        nowMs: existing.updatedAtMs,
      });
    }

    this.db
      .prepare(
        `INSERT INTO km_wiki_pages(
           id, workspace_id, project_id, path, title, summary, content,
           links_json, source_asset_uris_json, tags_json, version,
           updated_by, updated_by_teammate, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, project_id, path) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           content = excluded.content,
           links_json = excluded.links_json,
           source_asset_uris_json = excluded.source_asset_uris_json,
           tags_json = excluded.tags_json,
           version = excluded.version,
           updated_by = excluded.updated_by,
           updated_by_teammate = excluded.updated_by_teammate,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.path,
        input.title,
        input.summary,
        input.content,
        JSON.stringify(input.links),
        JSON.stringify(input.sourceAssetUris),
        JSON.stringify(input.tags),
        version,
        input.updatedBy,
        input.updatedByTeammate ?? null,
        createdAtMs,
        input.nowMs,
      );

    this.insertWikiRevision({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      pageId: id,
      path: input.path,
      version,
      title: input.title,
      summary: input.summary,
      content: input.content,
      links: input.links,
      sourceAssetUris: input.sourceAssetUris,
      tags: input.tags,
      actor: input.updatedBy,
      ...(input.updatedByTeammate ? { teammateSlug: input.updatedByTeammate } : {}),
      ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
      ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
      commitMessage: input.commitMessage ?? (existing ? `Update v${version}` : 'Initial version'),
      nowMs: input.nowMs,
    });

    if (this.ensureWikiFts()) {
      this.db.prepare('DELETE FROM km_wiki_pages_fts WHERE page_id = ?').run(id);
      this.db
        .prepare(
          `INSERT INTO km_wiki_pages_fts(page_id, workspace_id, project_id, path, title, summary, content)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.workspaceId, input.projectId, input.path, input.title, input.summary, input.content);
    }

    return {
      page: this.getWikiPage(input.workspaceId, input.projectId, input.path)!,
      created: !existing,
    };
  }

  getWikiPage(workspaceId: string, projectId: string, pagePath: string): WikiPageRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ? AND path = ?')
      .get(workspaceId, projectId, pagePath) as Record<string, unknown> | undefined;
    return row ? this.mapWikiPageRow(row) : undefined;
  }

  listWikiPages(workspaceId: string, projectId: string, prefix?: string): WikiPageRecord[] {
    const rows = prefix
      ? (this.db
          .prepare(
            `SELECT * FROM km_wiki_pages
             WHERE workspace_id = ? AND project_id = ? AND path LIKE ?
             ORDER BY CASE WHEN path = 'wiki/index.md' THEN 0 ELSE 1 END, path ASC`,
          )
          .all(workspaceId, projectId, `${prefix}%`) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM km_wiki_pages
             WHERE workspace_id = ? AND project_id = ?
             ORDER BY CASE WHEN path = 'wiki/index.md' THEN 0 ELSE 1 END, path ASC`,
          )
          .all(workspaceId, projectId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapWikiPageRow(r));
  }

  deleteWikiPage(workspaceId: string, projectId: string, pagePath: string): boolean {
    const existing = this.getWikiPage(workspaceId, projectId, pagePath);
    if (!existing) return false;
    this.db.prepare('DELETE FROM km_wiki_pages WHERE id = ?').run(existing.id);
    if (this.wikiFtsAvailable) {
      try {
        this.db.prepare('DELETE FROM km_wiki_pages_fts WHERE page_id = ?').run(existing.id);
      } catch {
        // Ignore FTS cleanup if unavailable
      }
    }
    return true;
  }

  searchWikiPages(workspaceId: string, projectId: string, query: string, limit = 15): WikiSearchHit[] {
    const q = query.trim();
    if (!q) return [];
    const hits: WikiSearchHit[] = [];
    const seen = new Set<string>();

    if (this.wikiFtsAvailable) {
      const ftsQ = buildFtsQuery(q);
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare(
              `SELECT p.id, p.path, p.title, p.content, p.updated_at_ms, bm25(km_wiki_pages_fts) AS rank
               FROM km_wiki_pages_fts f
               JOIN km_wiki_pages p ON p.id = f.page_id
               WHERE f.workspace_id = ? AND f.project_id = ? AND km_wiki_pages_fts MATCH ?
               ORDER BY rank ASC LIMIT ?`,
            )
            .all(workspaceId, projectId, ftsQ, limit) as Array<Record<string, unknown>>;
          for (const r of rows) {
            const pageId = String(r.id);
            seen.add(pageId);
            hits.push({
              pageId,
              path: String(r.path),
              title: String(r.title),
              snippet: makeSnippet(String(r.content ?? ''), q),
              rank: Number(r.rank ?? 0),
              updatedAtMs: Number(r.updated_at_ms),
            });
          }
        } catch {
          // Fall through to LIKE fallback
        }
      }
    }

    if (hits.length < limit) {
      const like = `%${q}%`;
      const rows = this.db
        .prepare(
          `SELECT id, path, title, content, updated_at_ms FROM km_wiki_pages
           WHERE workspace_id = ? AND project_id = ?
             AND (path LIKE ? OR title LIKE ? OR summary LIKE ? OR content LIKE ?)
           ORDER BY updated_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, projectId, like, like, like, like, limit) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const pageId = String(r.id);
        if (seen.has(pageId)) continue;
        seen.add(pageId);
        hits.push({
          pageId,
          path: String(r.path),
          title: String(r.title),
          snippet: makeSnippet(String(r.content ?? ''), q),
          rank: 1,
          updatedAtMs: Number(r.updated_at_ms),
        });
        if (hits.length >= limit) break;
      }
    }
    return hits;
  }

  searchWikiAcrossWorkspace(
    workspaceId: string,
    query: string,
    opts?: { projectIds?: string[]; limit?: number },
  ): Array<{
    projectId: string;
    path: string;
    title: string;
    snippet: string;
    version: number;
    updatedAtMs: number;
  }> {
    const q = query.trim();
    if (!q) return [];
    const limit = opts?.limit ?? 30;
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    const filterSet = opts?.projectIds && opts.projectIds.length > 0 ? new Set(opts.projectIds) : null;
    const rows = this.db
      .prepare(
        `SELECT project_id, path, title, content, version, updated_at_ms FROM km_wiki_pages
         WHERE workspace_id = ?
           AND (path LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, like, like, like, like, limit * 2) as Array<Record<string, unknown>>;
    const out: Array<{
      projectId: string;
      path: string;
      title: string;
      snippet: string;
      version: number;
      updatedAtMs: number;
    }> = [];
    for (const r of rows) {
      const pid = String(r.project_id);
      if (filterSet && !filterSet.has(pid)) continue;
      out.push({
        projectId: pid,
        path: String(r.path),
        title: String(r.title),
        snippet: makeSnippet(String(r.content ?? ''), q),
        version: Number(r.version ?? 1),
        updatedAtMs: Number(r.updated_at_ms),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  searchRawAssetsAcrossWorkspace(
    workspaceId: string,
    query: string,
    opts?: { projectIds?: string[]; limit?: number },
  ): Array<{
    projectId: string;
    name: string;
    uri: string;
    snippet: string;
    updatedAtMs: number;
  }> {
    const q = query.trim();
    if (!q) return [];
    const limit = opts?.limit ?? 20;
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    const filterSet = opts?.projectIds && opts.projectIds.length > 0 ? new Set(opts.projectIds) : null;
    const rows = this.db
      .prepare(
        `SELECT id, project_id, name, inline_text, tags_json, updated_at_ms FROM km_project_assets
         WHERE workspace_id = ?
           AND (name LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\' OR COALESCE(inline_text, '') LIKE ? ESCAPE '\\')
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, like, like, like, limit * 2) as Array<Record<string, unknown>>;
    const out: Array<{ projectId: string; name: string; uri: string; snippet: string; updatedAtMs: number }> = [];
    for (const r of rows) {
      const pid = String(r.project_id);
      if (filterSet && !filterSet.has(pid)) continue;
      const rawText = String(r.inline_text ?? '');
      out.push({
        projectId: pid,
        name: String(r.name),
        uri: `asset://${pid}/${String(r.id)}`,
        snippet: rawText ? makeSnippet(rawText, q) : `raw/${String(r.name)}`,
        updatedAtMs: Number(r.updated_at_ms),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  appendWikiLog(input: {
    workspaceId: string;
    projectId: string;
    action: WikiLogAction;
    pagePath: string;
    summary: string;
    actor: string;
    teammateSlug?: string;
    sourceRunId?: string;
    nowMs: number;
  }): WikiLogEntry {
    const id = createPrefixedId(ID_PREFIXES.wikiLog, input.nowMs);
    this.db
      .prepare(
        `INSERT INTO km_wiki_logs(
           id, workspace_id, project_id, action, page_path, summary, actor, teammate_slug, source_run_id, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.action,
        input.pagePath,
        input.summary,
        input.actor,
        input.teammateSlug ?? null,
        input.sourceRunId ?? null,
        input.nowMs,
      );
    const row = this.db.prepare('SELECT * FROM km_wiki_logs WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapWikiLogRow(row);
  }

  listWikiLogs(workspaceId: string, projectId: string, limit = 50): WikiLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_wiki_logs
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapWikiLogRow(r));
  }

  // --- B2.6-C: Immutable Wiki Revisions & Project Context Milestone Snapshots ---

  private mapWikiRevisionRow(r: Record<string, unknown>): WikiRevisionRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      pageId: String(r.page_id),
      path: String(r.path),
      version: Number(r.version),
      title: String(r.title),
      summary: String(r.summary ?? ''),
      content: String(r.content ?? ''),
      contentSha256: String(r.content_sha256),
      links: JSON.parse(String(r.links_json ?? '[]')) as string[],
      sourceAssetUris: JSON.parse(String(r.source_asset_uris_json ?? '[]')) as string[],
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      actor: String(r.actor),
      ...(r.teammate_slug ? { teammateSlug: String(r.teammate_slug) } : {}),
      ...(r.source_run_id ? { sourceRunId: String(r.source_run_id) } : {}),
      ...(r.source_node_id ? { sourceNodeId: String(r.source_node_id) } : {}),
      commitMessage: String(r.commit_message ?? ''),
      createdAtMs: Number(r.created_at_ms),
    };
  }

  private mapContextSnapshotRow(r: Record<string, unknown>): ContextSnapshotRecord {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      label: String(r.label),
      ...(r.source_run_id ? { sourceRunId: String(r.source_run_id) } : {}),
      ...(r.git_head_sha ? { gitHeadSha: String(r.git_head_sha) } : {}),
      wikiManifest: JSON.parse(String(r.wiki_manifest_json ?? '{}')) as Record<string, number>,
      assetUris: JSON.parse(String(r.asset_uris_json ?? '[]')) as string[],
      notes: String(r.notes ?? ''),
      createdBy: String(r.created_by),
      createdAtMs: Number(r.created_at_ms),
    };
  }

  insertWikiRevision(input: {
    workspaceId: string;
    projectId: string;
    pageId: string;
    path: string;
    version: number;
    title: string;
    summary: string;
    content: string;
    links: string[];
    sourceAssetUris: string[];
    tags: string[];
    actor: string;
    teammateSlug?: string;
    sourceRunId?: string;
    sourceNodeId?: string;
    commitMessage: string;
    nowMs: number;
  }): WikiRevisionRecord {
    const id = createPrefixedId(ID_PREFIXES.wikiRevision, input.nowMs);
    const sha = crypto.createHash('sha256').update(input.content, 'utf8').digest('hex');
    this.db
      .prepare(
        `INSERT OR REPLACE INTO km_wiki_revisions(
           id, workspace_id, project_id, page_id, path, version, title, summary, content,
           content_sha256, links_json, source_asset_uris_json, tags_json,
           actor, teammate_slug, source_run_id, source_node_id, commit_message, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.pageId,
        input.path,
        input.version,
        input.title,
        input.summary,
        input.content,
        sha,
        JSON.stringify(input.links),
        JSON.stringify(input.sourceAssetUris),
        JSON.stringify(input.tags),
        input.actor,
        input.teammateSlug ?? null,
        input.sourceRunId ?? null,
        input.sourceNodeId ?? null,
        input.commitMessage,
        input.nowMs,
      );
    const row = this.db.prepare('SELECT * FROM km_wiki_revisions WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapWikiRevisionRow(row);
  }

  listWikiRevisions(workspaceId: string, projectId: string, pagePath?: string, limit = 50): WikiRevisionRecord[] {
    const rows = pagePath
      ? (this.db
          .prepare(
            `SELECT * FROM km_wiki_revisions
             WHERE workspace_id = ? AND project_id = ? AND path = ?
             ORDER BY version DESC LIMIT ?`,
          )
          .all(workspaceId, projectId, pagePath, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM km_wiki_revisions
             WHERE workspace_id = ? AND project_id = ?
             ORDER BY created_at_ms DESC, version DESC LIMIT ?`,
          )
          .all(workspaceId, projectId, limit) as Record<string, unknown>[]);
    return rows.map((r) => this.mapWikiRevisionRow(r));
  }

  getWikiRevision(workspaceId: string, projectId: string, pagePath: string, version: number): WikiRevisionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM km_wiki_revisions
         WHERE workspace_id = ? AND project_id = ? AND path = ? AND version = ?
         LIMIT 1`,
      )
      .get(workspaceId, projectId, pagePath, version) as Record<string, unknown> | undefined;
    return row ? this.mapWikiRevisionRow(row) : undefined;
  }

  listWikiRevisionsByRun(workspaceId: string, projectId: string, sourceRunId: string): WikiRevisionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_wiki_revisions
         WHERE workspace_id = ? AND project_id = ? AND source_run_id = ?
         ORDER BY created_at_ms ASC`,
      )
      .all(workspaceId, projectId, sourceRunId) as Record<string, unknown>[];
    return rows.map((r) => this.mapWikiRevisionRow(r));
  }

  searchWikiRevisions(workspaceId: string, projectId: string, query: string, limit = 15): WikiRevisionRecord[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const escaped = trimmed.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM km_wiki_revisions
         WHERE workspace_id = ? AND project_id = ?
           AND (path LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR commit_message LIKE ? ESCAPE '\\')
         ORDER BY created_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, like, like, like, like, like, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapWikiRevisionRow(r));
  }

  createContextSnapshot(input: {
    workspaceId: string;
    projectId: string;
    label: string;
    sourceRunId?: string;
    gitHeadSha?: string;
    wikiManifest: Record<string, number>;
    assetUris: string[];
    notes?: string;
    createdBy: string;
    nowMs: number;
  }): ContextSnapshotRecord {
    const id = createPrefixedId(ID_PREFIXES.contextSnapshot, input.nowMs);
    this.db
      .prepare(
        `INSERT INTO km_context_snapshots(
           id, workspace_id, project_id, label, source_run_id, git_head_sha,
           wiki_manifest_json, asset_uris_json, notes, created_by, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.projectId,
        input.label,
        input.sourceRunId ?? null,
        input.gitHeadSha ?? null,
        JSON.stringify(input.wikiManifest),
        JSON.stringify(input.assetUris),
        input.notes ?? '',
        input.createdBy,
        input.nowMs,
      );
    const row = this.db.prepare('SELECT * FROM km_context_snapshots WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapContextSnapshotRow(row);
  }

  getContextSnapshot(workspaceId: string, snapshotId: string): ContextSnapshotRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM km_context_snapshots WHERE workspace_id = ? AND id = ? LIMIT 1')
      .get(workspaceId, snapshotId) as Record<string, unknown> | undefined;
    return row ? this.mapContextSnapshotRow(row) : undefined;
  }

  listContextSnapshots(workspaceId: string, projectId: string, limit = 30): ContextSnapshotRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM km_context_snapshots
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY created_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapContextSnapshotRow(r));
  }

  // --- B2.10 Multi-Vault Knowledge Spaces (km_wiki_vaults) ---

  private mapKnowledgeVaultRow(row: Record<string, unknown>): KnowledgeVaultRecord {
    let mountedProjectIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.mounted_project_ids_json ?? '[]'));
      if (Array.isArray(parsed)) mountedProjectIds = parsed.map(String);
    } catch {
      mountedProjectIds = [];
    }
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      scope: String(row.scope) as KnowledgeVaultScope,
      title: String(row.title),
      description: String(row.description ?? ''),
      storageOrigin: (String(row.storage_origin || 'local') as KnowledgeVaultOrigin),
      ...(row.owner_user_id ? { ownerUserId: String(row.owner_user_id) } : {}),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      pinned: Number(row.pinned ?? 0) === 1,
      readonly: Number(row.readonly ?? 0) === 1,
      mountedProjectIds,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  upsertKnowledgeVault(input: {
    id: string;
    workspaceId: string;
    scope: KnowledgeVaultScope;
    title: string;
    description?: string;
    storageOrigin?: KnowledgeVaultOrigin;
    ownerUserId?: string;
    projectId?: string;
    pinned?: boolean;
    readonly?: boolean;
    mountedProjectIds?: string[];
    nowMs: number;
  }): KnowledgeVaultRecord {
    const existing = this.getKnowledgeVault(input.workspaceId, input.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE km_wiki_vaults
           SET title = ?, description = ?, storage_origin = ?, pinned = ?, readonly = ?,
               mounted_project_ids_json = ?, updated_at_ms = ?
           WHERE workspace_id = ? AND id = ?`,
        )
        .run(
          input.title,
          input.description ?? existing.description,
          input.storageOrigin ?? existing.storageOrigin,
          (input.pinned ?? existing.pinned) ? 1 : 0,
          (input.readonly ?? existing.readonly) ? 1 : 0,
          JSON.stringify(input.mountedProjectIds ?? existing.mountedProjectIds),
          input.nowMs,
          input.workspaceId,
          input.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO km_wiki_vaults(
             id, workspace_id, scope, title, description, storage_origin,
             owner_user_id, project_id, pinned, readonly, mounted_project_ids_json,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.workspaceId,
          input.scope,
          input.title,
          input.description ?? '',
          input.storageOrigin ?? 'local',
          input.ownerUserId ?? null,
          input.projectId ?? null,
          input.pinned ? 1 : 0,
          input.readonly ? 1 : 0,
          JSON.stringify(input.mountedProjectIds ?? []),
          input.nowMs,
          input.nowMs,
        );
    }
    return this.getKnowledgeVault(input.workspaceId, input.id)!;
  }

  getKnowledgeVault(workspaceId: string, id: string): KnowledgeVaultRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM km_wiki_vaults WHERE workspace_id = ? AND id = ? LIMIT 1')
      .get(workspaceId, id) as Record<string, unknown> | undefined;
    return row ? this.mapKnowledgeVaultRow(row) : undefined;
  }

  listKnowledgeVaults(
    workspaceId: string,
    opts?: { scope?: KnowledgeVaultScope; storageOrigin?: KnowledgeVaultOrigin },
  ): KnowledgeVaultRecord[] {
    const clauses = ['workspace_id = ?'];
    const params: (string | number)[] = [workspaceId];
    if (opts?.scope) {
      clauses.push('scope = ?');
      params.push(opts.scope);
    }
    if (opts?.storageOrigin) {
      clauses.push('storage_origin = ?');
      params.push(opts.storageOrigin);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM km_wiki_vaults WHERE ${clauses.join(' AND ')} ORDER BY pinned DESC, updated_at_ms DESC`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapKnowledgeVaultRow(r));
  }

  deleteKnowledgeVault(workspaceId: string, id: string): { deleted: boolean; orphanBlobPaths: string[] } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const assetBlobs = this.db
        .prepare(
          'SELECT DISTINCT blob_path, sha256 FROM km_project_assets WHERE workspace_id = ? AND project_id = ? AND blob_path IS NOT NULL',
        )
        .all(workspaceId, id) as Array<{ blob_path: string; sha256: string }>;

      if (this.wikiFtsAvailable) {
        try {
          this.db
            .prepare('DELETE FROM km_wiki_pages_fts WHERE workspace_id = ? AND project_id = ?')
            .run(workspaceId, id);
        } catch {
          // Ignore FTS cleanup if unavailable
        }
      }
      this.db.prepare('DELETE FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
      this.db.prepare('DELETE FROM km_wiki_revisions WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
      this.db.prepare('DELETE FROM km_wiki_logs WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
      this.db.prepare('DELETE FROM km_project_assets WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
      this.db
        .prepare('DELETE FROM km_project_context_entries WHERE workspace_id = ? AND project_id = ?')
        .run(workspaceId, id);
      this.db
        .prepare('DELETE FROM km_context_snapshots WHERE workspace_id = ? AND project_id = ?')
        .run(workspaceId, id);
      const res = this.db
        .prepare('DELETE FROM km_wiki_vaults WHERE workspace_id = ? AND id = ?')
        .run(workspaceId, id);

      const orphanBlobPaths: string[] = [];
      for (const item of assetBlobs) {
        const refCount = this.db
          .prepare('SELECT COUNT(*) AS cnt FROM km_project_assets WHERE sha256 = ?')
          .get(item.sha256) as { cnt?: number } | undefined;
        if (Number(refCount?.cnt ?? 0) === 0 && item.blob_path) {
          orphanBlobPaths.push(String(item.blob_path));
        }
      }

      this.db.exec('COMMIT');
      return { deleted: Number(res.changes ?? 0) > 0, orphanBlobPaths };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  listVaultWikiAndAssetStats(
    workspaceId: string,
    projectId?: string,
  ): Map<string, { pageCount: number; pendingRawCount: number }> {
    const stats = new Map<string, { pageCount: number; pendingRawCount: number }>();
    const pageCounts = (
      projectId
        ? this.db
            .prepare(
              'SELECT project_id, COUNT(*) AS cnt FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ? GROUP BY project_id',
            )
            .all(workspaceId, projectId)
        : this.db
            .prepare('SELECT project_id, COUNT(*) AS cnt FROM km_wiki_pages WHERE workspace_id = ? GROUP BY project_id')
            .all(workspaceId)
    ) as Array<{ project_id: string; cnt: number }>;
    for (const row of pageCounts) {
      stats.set(String(row.project_id), { pageCount: Number(row.cnt ?? 0), pendingRawCount: 0 });
    }

    const linkedPages = (
      projectId
        ? this.db
            .prepare(
              `SELECT project_id, source_asset_uris_json FROM km_wiki_pages
               WHERE workspace_id = ? AND project_id = ? AND source_asset_uris_json != '[]' AND source_asset_uris_json != ''`,
            )
            .all(workspaceId, projectId)
        : this.db
            .prepare(
              `SELECT project_id, source_asset_uris_json FROM km_wiki_pages
               WHERE workspace_id = ? AND source_asset_uris_json != '[]' AND source_asset_uris_json != ''`,
            )
            .all(workspaceId)
    ) as Array<{ project_id: string; source_asset_uris_json: string }>;
    const referencedByProj = new Map<string, Set<string>>();
    for (const row of linkedPages) {
      const pid = String(row.project_id);
      try {
        const uris = JSON.parse(String(row.source_asset_uris_json || '[]')) as string[];
        if (Array.isArray(uris) && uris.length > 0) {
          let set = referencedByProj.get(pid);
          if (!set) {
            set = new Set<string>();
            referencedByProj.set(pid, set);
          }
          for (const u of uris) set.add(String(u));
        }
      } catch {
        // ignore malformed json
      }
    }
    const assets = (
      projectId
        ? this.db
            .prepare('SELECT id, project_id FROM km_project_assets WHERE workspace_id = ? AND project_id = ?')
            .all(workspaceId, projectId)
        : this.db
            .prepare('SELECT id, project_id FROM km_project_assets WHERE workspace_id = ?')
            .all(workspaceId)
    ) as Array<{ id: string; project_id: string }>;
    for (const row of assets) {
      const pid = String(row.project_id);
      const uri = formatAssetUri(pid, String(row.id));
      const cur = stats.get(pid) ?? { pageCount: 0, pendingRawCount: 0 };
      if (!referencedByProj.get(pid)?.has(uri)) {
        cur.pendingRawCount += 1;
      }
      stats.set(pid, cur);
    }
    return stats;
  }

  listDistinctKnowledgeProjectIds(workspaceId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT project_id FROM km_wiki_pages WHERE workspace_id = ?
         UNION
         SELECT DISTINCT project_id FROM km_project_assets WHERE workspace_id = ?`,
      )
      .all(workspaceId, workspaceId) as Array<{ project_id: string }>;
    return rows.map((r) => String(r.project_id));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
