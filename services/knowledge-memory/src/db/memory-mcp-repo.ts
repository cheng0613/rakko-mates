import type { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type McpToolFingerprintRecord,
  type McpToolFingerprintStatus,
  type McpTransportKind,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryScope,
  type MemorySearchHit,
  type ProjectTrustRecord,
} from '@rakko/contracts';
import {
  buildFtsQuery,
  makeSnippet,
  type FtsFlags,
  type StoredMcpServer,
  type WorkspaceSkillRow,
} from './schema.js';

export function createMemoryMcpRepo(db: DatabaseSync, fts: FtsFlags) {
  function ensureMemoryFts(): boolean {
    if (fts.memoryInitialized) return fts.memoryAvailable === true;
    fts.memoryInitialized = true;
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS km_memory_entries_fts USING fts5(
          entry_id UNINDEXED,
          scope UNINDEXED,
          scope_key UNINDEXED,
          title,
          description,
          body
        );
      `);
      fts.memoryAvailable = true;
    } catch {
      fts.memoryAvailable = false;
    }
    return fts.memoryAvailable;
  }

  function mapMemoryRow(row: Record<string, unknown>): MemoryEntryRecord {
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

  function getMemoryEntryByName(scope: MemoryScope, scopeKey: string, name: string): MemoryEntryRecord | null {
    const row = db
      .prepare('SELECT * FROM km_memory_entries WHERE scope = ? AND scope_key = ? AND name = ?')
      .get(scope, scopeKey, name) as Record<string, unknown> | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  function getMemoryEntryById(id: string): MemoryEntryRecord | null {
    const row = db
      .prepare('SELECT * FROM km_memory_entries WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  function mapMcpServerRow(row: Record<string, unknown>): StoredMcpServer {
    const serverId = String(row.id);
    const counts = db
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

  function getMcpServerById(serverId: string): StoredMcpServer | null {
    const row = db
      .prepare('SELECT * FROM km_mcp_servers WHERE id = ?')
      .get(serverId) as Record<string, unknown> | undefined;
    return row ? mapMcpServerRow(row) : null;
  }

  function mapFingerprintRow(row: Record<string, unknown>, serverSlug: string): McpToolFingerprintRecord {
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

  return {
    /** Read-only check used by KM-02 tests to prove no FTS table is created before the first write. */
    hasMemoryFtsTable(): boolean {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_memory_entries_fts'")
        .get() as { name?: string } | undefined;
      return Boolean(row?.name);
    },

    listMemoryEntries(scope: MemoryScope, scopeKey: string): MemoryEntryRecord[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_memory_entries
           WHERE scope = ? AND scope_key = ?
           ORDER BY category ASC, name ASC`,
        )
        .all(scope, scopeKey) as Record<string, unknown>[];
      return rows.map((r) => mapMemoryRow(r));
    },

    getMemoryEntryByName,
    getMemoryEntryById,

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
      const existing = getMemoryEntryByName(input.scope, input.scopeKey, input.name);
      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.memoryEntry, nowMs);

      if (existing) {
        db.prepare(
          `UPDATE km_memory_entries
           SET category = ?, title = ?, description = ?, body = ?, updated_day = ?, updated_at_ms = ?
           WHERE id = ?`,
        ).run(input.category, input.title, input.description, input.body, input.updatedDay, nowMs, id);
      } else {
        db.prepare(
          `INSERT INTO km_memory_entries
           (id, scope, scope_key, category, name, title, description, body, updated_day, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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

      if (ensureMemoryFts()) {
        db.prepare('DELETE FROM km_memory_entries_fts WHERE entry_id = ?').run(id);
        db.prepare(
          `INSERT INTO km_memory_entries_fts (entry_id, scope, scope_key, title, description, body)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, input.scope, input.scopeKey, input.title, input.description, input.body);
      }

      return getMemoryEntryById(id)!;
    },

    deleteMemoryEntry(scope: MemoryScope, scopeKey: string, name: string): MemoryEntryRecord | null {
      const existing = getMemoryEntryByName(scope, scopeKey, name);
      if (!existing) return null;
      db.prepare('DELETE FROM km_memory_entries WHERE id = ?').run(existing.id);
      if (fts.memoryAvailable) {
        db.prepare('DELETE FROM km_memory_entries_fts WHERE entry_id = ?').run(existing.id);
      }
      return existing;
    },

    searchMemoryEntries(
      targets: Array<{ scope: MemoryScope; scopeKey: string }>,
      query: string,
      limit = 12,
    ): MemorySearchHit[] {
      const q = query.trim();
      if (!q || targets.length === 0) return [];
      const seen = new Map<string, MemorySearchHit>();

      // 1. FTS5 search if lazily initialized
      if (fts.memoryAvailable) {
        const ftsQ = buildFtsQuery(q);
        if (ftsQ) {
          for (const t of targets) {
            try {
              const rows = db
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
                const entry = mapMemoryRow(r);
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
        const rows = db
          .prepare(
            `SELECT * FROM km_memory_entries
             WHERE scope = ? AND scope_key = ?
               AND (title LIKE ? OR description LIKE ? OR body LIKE ? OR name LIKE ?)
             ORDER BY updated_at_ms DESC
             LIMIT ?`,
          )
          .all(t.scope, t.scopeKey, like, like, like, like, limit) as Record<string, unknown>[];
        for (const r of rows) {
          const entry = mapMemoryRow(r);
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
    },

    // --- Workspace Skills (km_skills) ---

    listWorkspaceSkills(workspaceId: string): WorkspaceSkillRow[] {
      const rows = db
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
    },

    upsertWorkspaceSkill(input: {
      workspaceId: string;
      slug: string;
      name: string;
      description: string;
      content: string;
    }): WorkspaceSkillRow {
      const nowMs = Date.now();
      const existing = db
        .prepare('SELECT id FROM km_skills WHERE workspace_id = ? AND slug = ?')
        .get(input.workspaceId, input.slug) as { id?: string } | undefined;
      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.skill, nowMs);
      if (existing?.id) {
        db.prepare('UPDATE km_skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ?').run(
          input.name,
          input.description,
          input.content,
          nowMs,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO km_skills (id, workspace_id, slug, name, description, content, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.workspaceId, input.slug, input.name, input.description, input.content, nowMs);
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
    },

    deleteWorkspaceSkill(workspaceId: string, slug: string): boolean {
      const res = db.prepare('DELETE FROM km_skills WHERE workspace_id = ? AND slug = ?').run(workspaceId, slug);
      return Number(res.changes) > 0;
    },

    // --- Project Trust Gate (km_project_trusts · KM-04) ---

    getProjectTrust(workspaceId: string, canonicalRepoRoot: string): ProjectTrustRecord | null {
      const row = db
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
    },

    setProjectTrust(input: {
      workspaceId: string;
      canonicalRepoRoot: string;
      trusted: boolean;
      trustedByUserId: string;
    }): ProjectTrustRecord {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO km_project_trusts (workspace_id, canonical_repo_root, trusted, trusted_by_user_id, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, canonical_repo_root)
         DO UPDATE SET trusted = excluded.trusted, trusted_by_user_id = excluded.trusted_by_user_id, updated_at_ms = excluded.updated_at_ms`,
      ).run(input.workspaceId, input.canonicalRepoRoot, input.trusted ? 1 : 0, input.trustedByUserId, nowMs);
      return {
        workspaceId: input.workspaceId,
        canonicalRepoRoot: input.canonicalRepoRoot,
        trusted: input.trusted,
        trustedByUserId: input.trustedByUserId,
        updatedAtMs: nowMs,
      };
    },

    listTrustedProjects(workspaceId: string): ProjectTrustRecord[] {
      const rows = db
        .prepare('SELECT * FROM km_project_trusts WHERE workspace_id = ? AND trusted = 1 ORDER BY updated_at_ms DESC')
        .all(workspaceId) as Record<string, unknown>[];
      return rows.map((r) => ({
        workspaceId: String(r.workspace_id),
        canonicalRepoRoot: String(r.canonical_repo_root),
        trusted: Number(r.trusted) === 1,
        trustedByUserId: String(r.trusted_by_user_id),
        updatedAtMs: Number(r.updated_at_ms),
      }));
    },

    // --- External MCP Servers & Tool Fingerprints (km_mcp_servers / km_mcp_tool_fingerprints · KM-05) ---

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
      const existing = db
        .prepare('SELECT id, secrets_enc FROM km_mcp_servers WHERE workspace_id = ? AND slug = ?')
        .get(input.workspaceId, input.slug) as { id?: string; secrets_enc?: string } | undefined;
      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.mcpServer, nowMs);
      const secretsEnc = input.secretsEnc !== undefined ? input.secretsEnc : (existing?.secrets_enc ?? null);
      const argsJson = JSON.stringify(input.args ?? []);
      const allowedJson = input.allowedTools ? JSON.stringify(input.allowedTools) : null;
      const enabled = input.enabled === false ? 0 : 1;

      if (existing?.id) {
        db.prepare(
          `UPDATE km_mcp_servers
           SET name = ?, transport = ?, command = ?, args_json = ?, url = ?, secrets_enc = ?,
               enabled = ?, allowed_tools_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        ).run(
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
        db.prepare(
          `INSERT INTO km_mcp_servers
           (id, workspace_id, slug, name, transport, command, args_json, url, secrets_enc, enabled, allowed_tools_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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

      return getMcpServerById(id)!;
    },

    getMcpServerById,

    getMcpServerBySlug(workspaceId: string, slug: string): StoredMcpServer | null {
      const row = db
        .prepare('SELECT * FROM km_mcp_servers WHERE workspace_id = ? AND slug = ?')
        .get(workspaceId, slug) as Record<string, unknown> | undefined;
      return row ? mapMcpServerRow(row) : null;
    },

    listMcpServers(workspaceId: string): StoredMcpServer[] {
      const rows = db
        .prepare('SELECT * FROM km_mcp_servers WHERE workspace_id = ? ORDER BY slug ASC')
        .all(workspaceId) as Record<string, unknown>[];
      return rows.map((r) => mapMcpServerRow(r));
    },

    updateMcpServerSyncMeta(serverId: string, meta: { lastSyncedAtMs?: number; lastError?: string | null }): void {
      const nowMs = Date.now();
      db.prepare(
        'UPDATE km_mcp_servers SET last_synced_at_ms = COALESCE(?, last_synced_at_ms), last_error = ?, updated_at_ms = ? WHERE id = ?',
      ).run(meta.lastSyncedAtMs ?? null, meta.lastError ?? null, nowMs, serverId);
    },

    deleteMcpServer(workspaceId: string, serverId: string): boolean {
      const existing = getMcpServerById(serverId);
      if (!existing || existing.workspaceId !== workspaceId) return false;
      db.prepare('DELETE FROM km_mcp_tool_fingerprints WHERE server_id = ?').run(serverId);
      const res = db.prepare('DELETE FROM km_mcp_servers WHERE id = ?').run(serverId);
      return Number(res.changes) > 0;
    },

    listToolFingerprints(serverId: string, serverSlug: string): McpToolFingerprintRecord[] {
      const rows = db
        .prepare('SELECT * FROM km_mcp_tool_fingerprints WHERE server_id = ? ORDER BY tool_name ASC')
        .all(serverId) as Record<string, unknown>[];
      return rows.map((r) => mapFingerprintRow(r, serverSlug));
    },

    getToolFingerprint(serverId: string, serverSlug: string, toolName: string): McpToolFingerprintRecord | null {
      const row = db
        .prepare('SELECT * FROM km_mcp_tool_fingerprints WHERE server_id = ? AND tool_name = ?')
        .get(serverId, toolName) as Record<string, unknown> | undefined;
      return row ? mapFingerprintRow(row, serverSlug) : null;
    },

    upsertApprovedToolFingerprint(input: {
      serverId: string;
      toolName: string;
      description: string;
      inputSchemaJson: string;
      sha256: string;
    }): void {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO km_mcp_tool_fingerprints
         (server_id, tool_name, description, input_schema_json, sha256, status, drifted_description, drifted_input_schema_json, drifted_sha256, approved_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'approved', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(server_id, tool_name)
         DO UPDATE SET description = excluded.description, input_schema_json = excluded.input_schema_json,
           sha256 = excluded.sha256, status = 'approved',
           drifted_description = NULL, drifted_input_schema_json = NULL, drifted_sha256 = NULL,
           approved_at_ms = excluded.approved_at_ms, updated_at_ms = excluded.updated_at_ms`,
      ).run(input.serverId, input.toolName, input.description, input.inputSchemaJson, input.sha256, nowMs, nowMs);
    },

    markToolFingerprintDrifted(input: {
      serverId: string;
      toolName: string;
      driftedDescription: string;
      driftedInputSchemaJson: string;
      driftedSha256: string;
    }): void {
      const nowMs = Date.now();
      db.prepare(
        `UPDATE km_mcp_tool_fingerprints
         SET status = 'schema_drifted',
             drifted_description = ?,
             drifted_input_schema_json = ?,
             drifted_sha256 = ?,
             updated_at_ms = ?
         WHERE server_id = ? AND tool_name = ?`,
      ).run(
        input.driftedDescription,
        input.driftedInputSchemaJson,
        input.driftedSha256,
        nowMs,
        input.serverId,
        input.toolName,
      );
    },
  };
}

export type MemoryMcpRepo = ReturnType<typeof createMemoryMcpRepo>;
