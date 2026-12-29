import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type McpServerRecord,
  type McpToolFingerprintRecord,
  type McpToolFingerprintStatus,
  type McpTransportKind,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryScope,
  type MemorySearchHit,
  type ProjectTrustRecord,
} from '@rakko/contracts';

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
    `);

    const ftsRow = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_memory_entries_fts'")
      .get() as { name?: string } | undefined;
    if (ftsRow?.name) {
      this.ftsInitialized = true;
      this.ftsAvailable = true;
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

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
