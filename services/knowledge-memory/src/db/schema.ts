import type { DatabaseSync } from 'node:sqlite';
import type { McpServerRecord, ProjectAssetRecord, ScheduleRecord } from '@rakko/contracts';

export interface FtsFlags {
  memoryInitialized: boolean;
  memoryAvailable: boolean | null;
  kbInitialized: boolean;
  kbAvailable: boolean | null;
  wikiInitialized: boolean;
  wikiAvailable: boolean | null;
}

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

export function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .replace(/["'^*()\-:]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 8);
  return tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' AND ');
}

export function makeSnippet(text: string, query: string, maxLen = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 40);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

export function migrateKnowledgeMemorySchema(db: DatabaseSync): FtsFlags {
  // Note (KM-02): km_memory_entries_fts is intentionally NOT created at boot; it is lazily created on first write.
  db.exec(`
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

  const flags: FtsFlags = {
    memoryInitialized: false,
    memoryAvailable: null,
    kbInitialized: false,
    kbAvailable: null,
    wikiInitialized: false,
    wikiAvailable: null,
  };

  const ftsRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_memory_entries_fts'")
    .get() as { name?: string } | undefined;
  if (ftsRow?.name) {
    flags.memoryInitialized = true;
    flags.memoryAvailable = true;
  }

  const kbFtsRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_kb_chunks_fts'")
    .get() as { name?: string } | undefined;
  if (kbFtsRow?.name) {
    flags.kbInitialized = true;
    flags.kbAvailable = true;
  }

  const wikiFtsRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'km_wiki_pages_fts'")
    .get() as { name?: string } | undefined;
  if (wikiFtsRow?.name) {
    flags.wikiInitialized = true;
    flags.wikiAvailable = true;
  }

  return flags;
}
