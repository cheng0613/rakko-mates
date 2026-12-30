import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ID_PREFIXES, RakkoError, createPrefixedId } from '@rakko/contracts';

export type BudgetScopeKind = 'org' | 'workspace' | 'user' | 'run';

export interface BudgetScopeRef {
  scopeKind: BudgetScopeKind;
  scopeId: string;
  periodKey: string;
}

export interface BudgetCounterRecord extends BudgetScopeRef {
  limitMicros: number;
  spentMicros: number;
  reservedMicros: number;
  updatedAtMs: number;
}

export interface SessionTokenRecord {
  tokenHash: string;
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  sessionId: string;
  rootRunId?: string;
  allowedGroups: string[];
  expiresAtMs: number;
  revokedAtMs: number | null;
}

export interface UsageLedgerEntry {
  id: string;
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  sessionId?: string;
  rootRunId?: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number;
  createdAtMs: number;
}

export interface ProviderModelEntry {
  id: string;
  displayName?: string;
  vendor?: string;
  kind?: 'chat' | 'embedding';
  contextWindow?: number;
  inputMicrosPer1k?: number;
  outputMicrosPer1k?: number;
  reasoningEffort?: '' | 'low' | 'medium' | 'high';
  enabled: boolean;
}

export interface StoredProviderConfig {
  id: string;
  workspaceId: string;
  providerId: string;
  displayName: string;
  enabled: boolean;
  sortOrder: number;
  allowRemoteCall: boolean;
  modelGroup: 'all' | 'fast' | 'standard' | 'expert' | 'vision-cua';
  protocol: 'openai-chat' | 'anthropic-messages' | 'gemini-native';
  baseUrl: string;
  modelId: string;
  models: ProviderModelEntry[];
  customHeaders: Record<string, string>;
  encryptedApiKey: string;
  inputMicrosPer1k: number;
  outputMicrosPer1k: number;
  cacheReadMicrosPer1k: number;
  updatedAtMs: number;
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/** Exclusive model-gateway SQLite repository (only touches mg_* tables). */
export class ModelGatewayRepository {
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
      CREATE TABLE IF NOT EXISTS mg_session_tokens (
        token_hash TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        root_run_id TEXT,
        allowed_groups_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS mg_budget_counters (
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        period_key TEXT NOT NULL,
        limit_micros INTEGER NOT NULL,
        spent_micros INTEGER NOT NULL DEFAULT 0,
        reserved_micros INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (scope_kind, scope_id, period_key)
      );

      CREATE TABLE IF NOT EXISTS mg_usage_ledger (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        session_id TEXT,
        root_run_id TEXT,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mg_usage_ws_time ON mg_usage_ledger(workspace_id, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_mg_usage_run ON mg_usage_ledger(root_run_id);

      CREATE TABLE IF NOT EXISTS mg_providers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_group TEXT NOT NULL DEFAULT 'all',
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model_id TEXT NOT NULL,
        encrypted_api_key TEXT NOT NULL,
        input_micros_per_1k INTEGER NOT NULL,
        output_micros_per_1k INTEGER NOT NULL,
        cache_read_micros_per_1k INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, provider_id)
      );

      CREATE TABLE IF NOT EXISTS mg_outbox_events (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
    `);
    const providerCols = [
      `ALTER TABLE mg_providers ADD COLUMN model_group TEXT NOT NULL DEFAULT 'all'`,
      `ALTER TABLE mg_providers ADD COLUMN display_name TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE mg_providers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE mg_providers ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE mg_providers ADD COLUMN allow_remote_call INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE mg_providers ADD COLUMN models_json TEXT NOT NULL DEFAULT '[]'`,
      `ALTER TABLE mg_providers ADD COLUMN custom_headers_json TEXT NOT NULL DEFAULT '{}'`,
    ];
    for (const sql of providerCols) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    }
  }

  saveSessionToken(record: SessionTokenRecord): void {
    this.db
      .prepare(
        `INSERT INTO mg_session_tokens(
           token_hash, org_id, workspace_id, actor_user_id, session_id, root_run_id,
           allowed_groups_json, expires_at_ms, revoked_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.tokenHash,
        record.orgId,
        record.workspaceId,
        record.actorUserId,
        record.sessionId,
        record.rootRunId ?? null,
        JSON.stringify(record.allowedGroups),
        record.expiresAtMs,
        record.revokedAtMs,
      );
  }

  getSessionToken(tokenHash: string): SessionTokenRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT token_hash, org_id, workspace_id, actor_user_id, session_id, root_run_id,
                allowed_groups_json, expires_at_ms, revoked_at_ms
         FROM mg_session_tokens WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          token_hash: string;
          org_id: string;
          workspace_id: string;
          actor_user_id: string;
          session_id: string;
          root_run_id: string | null;
          allowed_groups_json: string;
          expires_at_ms: number;
          revoked_at_ms: number | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      tokenHash: row.token_hash,
      orgId: row.org_id,
      workspaceId: row.workspace_id,
      actorUserId: row.actor_user_id,
      sessionId: row.session_id,
      ...(row.root_run_id ? { rootRunId: row.root_run_id } : {}),
      allowedGroups: JSON.parse(row.allowed_groups_json) as string[],
      expiresAtMs: Number(row.expires_at_ms),
      revokedAtMs: row.revoked_at_ms === null ? null : Number(row.revoked_at_ms),
    };
  }

  revokeSessionToken(tokenHash: string): boolean {
    const res = this.db
      .prepare('UPDATE mg_session_tokens SET revoked_at_ms = ? WHERE token_hash = ? AND revoked_at_ms IS NULL')
      .run(Date.now(), tokenHash);
    return Number(res.changes) > 0;
  }

  extendSessionToken(tokenHash: string, newExpiresAtMs: number): boolean {
    const res = this.db
      .prepare('UPDATE mg_session_tokens SET expires_at_ms = ? WHERE token_hash = ? AND revoked_at_ms IS NULL')
      .run(newExpiresAtMs, tokenHash);
    return Number(res.changes) > 0;
  }

  upsertBudgetLimit(scope: BudgetScopeRef, limitMicros: number): BudgetCounterRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO mg_budget_counters(scope_kind, scope_id, period_key, limit_micros, spent_micros, reserved_micros, updated_at_ms)
         VALUES (?, ?, ?, ?, 0, 0, ?)
         ON CONFLICT(scope_kind, scope_id, period_key) DO UPDATE SET
           limit_micros = excluded.limit_micros,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(scope.scopeKind, scope.scopeId, scope.periodKey, limitMicros, now);
    return this.getBudgetCounter(scope)!;
  }

  getBudgetCounter(scope: BudgetScopeRef): BudgetCounterRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT scope_kind, scope_id, period_key, limit_micros, spent_micros, reserved_micros, updated_at_ms
         FROM mg_budget_counters WHERE scope_kind = ? AND scope_id = ? AND period_key = ?`,
      )
      .get(scope.scopeKind, scope.scopeId, scope.periodKey) as
      | {
          scope_kind: BudgetScopeKind;
          scope_id: string;
          period_key: string;
          limit_micros: number;
          spent_micros: number;
          reserved_micros: number;
          updated_at_ms: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      periodKey: row.period_key,
      limitMicros: Number(row.limit_micros),
      spentMicros: Number(row.spent_micros),
      reservedMicros: Number(row.reserved_micros),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  /**
   * Four-level atomic budget reservation inside a single local SQLite transaction (SVC-07).
   * If any registered scope would exceed limit_micros, the entire transaction rolls back.
   */
  reserveBudgetAtomic(scopes: readonly BudgetScopeRef[], estimatedMicros: number): BudgetScopeRef[] {
    if (!Number.isSafeInteger(estimatedMicros) || estimatedMicros < 0) {
      throw new RakkoError('INVALID_PARAMS', 'estimatedMicros must be a non-negative safe integer');
    }
    const now = Date.now();
    const reservedScopes: BudgetScopeRef[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const scope of scopes) {
        const existing = this.getBudgetCounter(scope);
        if (!existing) continue;
        const res = this.db
          .prepare(
            `UPDATE mg_budget_counters
             SET reserved_micros = reserved_micros + ?, updated_at_ms = ?
             WHERE scope_kind = ? AND scope_id = ? AND period_key = ?
               AND spent_micros + reserved_micros + ? <= limit_micros`,
          )
          .run(estimatedMicros, now, scope.scopeKind, scope.scopeId, scope.periodKey, estimatedMicros);
        if (Number(res.changes) === 0) {
          throw new RakkoError(
            'BUDGET_CAP_EXCEEDED',
            `Budget exceeded for ${scope.scopeKind}:${scope.scopeId} (${existing.spentMicros + existing.reservedMicros}/${existing.limitMicros} micros)`,
            {
              details: {
                scopeKind: scope.scopeKind,
                scopeId: scope.scopeId,
                spentMicros: existing.spentMicros,
                reservedMicros: existing.reservedMicros,
                limitMicros: existing.limitMicros,
              },
            },
          );
        }
        reservedScopes.push(scope);
      }
      this.db.exec('COMMIT');
      return reservedScopes;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Converts reserved_micros into actual spent_micros and inserts mg_usage_ledger atomically. */
  settleBudgetAndLedger(
    scopes: readonly BudgetScopeRef[],
    reservedMicros: number,
    actualMicros: number,
    ledgerInput?: Omit<UsageLedgerEntry, 'id' | 'createdAtMs'>,
  ): UsageLedgerEntry | undefined {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const scope of scopes) {
        this.db
          .prepare(
            `UPDATE mg_budget_counters
             SET reserved_micros = MAX(0, reserved_micros - ?),
                 spent_micros = spent_micros + ?,
                 updated_at_ms = ?
             WHERE scope_kind = ? AND scope_id = ? AND period_key = ?`,
          )
          .run(reservedMicros, actualMicros, now, scope.scopeKind, scope.scopeId, scope.periodKey);
      }
      let entry: UsageLedgerEntry | undefined;
      if (ledgerInput) {
        entry = {
          ...ledgerInput,
          id: createPrefixedId(ID_PREFIXES.sessionEvent),
          createdAtMs: now,
        };
        this.db
          .prepare(
            `INSERT INTO mg_usage_ledger(
               id, org_id, workspace_id, actor_user_id, session_id, root_run_id,
               provider_id, model_id, input_tokens, output_tokens, cache_read_tokens,
               cache_write_tokens, cost_micros, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            entry.id,
            entry.orgId,
            entry.workspaceId,
            entry.actorUserId,
            entry.sessionId ?? null,
            entry.rootRunId ?? null,
            entry.providerId,
            entry.modelId,
            entry.inputTokens,
            entry.outputTokens,
            entry.cacheReadTokens,
            entry.cacheWriteTokens,
            entry.costMicros,
            entry.createdAtMs,
          );
      }
      this.db.exec('COMMIT');
      return entry;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queryUsageLedger(filter: { workspaceId: string; rootRunId?: string; limit?: number }): UsageLedgerEntry[] {
    const limit = filter.limit ?? 50;
    const rows = (
      filter.rootRunId
        ? this.db
            .prepare(
              `SELECT * FROM mg_usage_ledger WHERE workspace_id = ? AND root_run_id = ? ORDER BY created_at_ms DESC LIMIT ?`,
            )
            .all(filter.workspaceId, filter.rootRunId, limit)
        : this.db
            .prepare(`SELECT * FROM mg_usage_ledger WHERE workspace_id = ? ORDER BY created_at_ms DESC LIMIT ?`)
            .all(filter.workspaceId, limit)
    ) as Array<{
      id: string;
      org_id: string;
      workspace_id: string;
      actor_user_id: string;
      session_id: string | null;
      root_run_id: string | null;
      provider_id: string;
      model_id: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      cost_micros: number;
      created_at_ms: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      orgId: r.org_id,
      workspaceId: r.workspace_id,
      actorUserId: r.actor_user_id,
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      ...(r.root_run_id ? { rootRunId: r.root_run_id } : {}),
      providerId: r.provider_id,
      modelId: r.model_id,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      costMicros: Number(r.cost_micros),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  upsertProviderConfig(
    input: Omit<StoredProviderConfig, 'id' | 'updatedAtMs' | 'displayName' | 'enabled' | 'sortOrder' | 'allowRemoteCall' | 'models' | 'customHeaders'> & {
      displayName?: string;
      enabled?: boolean;
      sortOrder?: number;
      allowRemoteCall?: boolean;
      models?: ProviderModelEntry[];
      customHeaders?: Record<string, string>;
    },
  ): StoredProviderConfig {
    const id = createPrefixedId(ID_PREFIXES.approval);
    const updatedAtMs = Date.now();
    const displayName = input.displayName?.trim() || input.providerId;
    const enabledInt = input.enabled === false ? 0 : 1;
    const sortOrder = input.sortOrder ?? 0;
    const allowRemoteInt = input.allowRemoteCall ? 1 : 0;
    const modelsJson = JSON.stringify(input.models ?? []);
    const customHeadersJson = JSON.stringify(input.customHeaders ?? {});
    this.db
      .prepare(
        `INSERT INTO mg_providers(
           id, workspace_id, provider_id, display_name, enabled, sort_order, allow_remote_call,
           model_group, protocol, base_url, model_id, models_json, custom_headers_json, encrypted_api_key,
           input_micros_per_1k, output_micros_per_1k, cache_read_micros_per_1k, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, provider_id) DO UPDATE SET
           display_name = excluded.display_name,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order,
           allow_remote_call = excluded.allow_remote_call,
           model_group = excluded.model_group,
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           model_id = excluded.model_id,
           models_json = excluded.models_json,
           custom_headers_json = excluded.custom_headers_json,
           encrypted_api_key = excluded.encrypted_api_key,
           input_micros_per_1k = excluded.input_micros_per_1k,
           output_micros_per_1k = excluded.output_micros_per_1k,
           cache_read_micros_per_1k = excluded.cache_read_micros_per_1k,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.workspaceId,
        input.providerId,
        displayName,
        enabledInt,
        sortOrder,
        allowRemoteInt,
        input.modelGroup,
        input.protocol,
        input.baseUrl,
        input.modelId,
        modelsJson,
        customHeadersJson,
        input.encryptedApiKey,
        input.inputMicrosPer1k,
        input.outputMicrosPer1k,
        input.cacheReadMicrosPer1k,
        updatedAtMs,
      );
    return this.listProviderConfigs(input.workspaceId).find((p) => p.providerId === input.providerId)!;
  }

  deleteProviderConfig(workspaceId: string, providerId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM mg_providers WHERE workspace_id = ? AND provider_id = ?')
      .run(workspaceId, providerId);
    return Number(res.changes) > 0;
  }

  listProviderConfigs(workspaceId?: string): StoredProviderConfig[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare(
              'SELECT * FROM mg_providers WHERE workspace_id = ? ORDER BY sort_order ASC, updated_at_ms DESC, rowid DESC',
            )
            .all(workspaceId)
        : this.db
            .prepare('SELECT * FROM mg_providers ORDER BY sort_order ASC, updated_at_ms DESC, rowid DESC')
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let models: ProviderModelEntry[] = [];
      try {
        const parsed = JSON.parse(String(r.models_json ?? '[]'));
        if (Array.isArray(parsed)) models = parsed as ProviderModelEntry[];
      } catch {
        models = [];
      }
      let customHeaders: Record<string, string> = {};
      try {
        const parsed = JSON.parse(String(r.custom_headers_json ?? '{}'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          customHeaders = parsed as Record<string, string>;
        }
      } catch {
        customHeaders = {};
      }
      const providerId = String(r.provider_id);
      const displayName = String(r.display_name ?? '').trim() || providerId;
      return {
        id: String(r.id),
        workspaceId: String(r.workspace_id),
        providerId,
        displayName,
        enabled: r.enabled === undefined || r.enabled === null ? true : Number(r.enabled) !== 0,
        sortOrder: Number(r.sort_order ?? 0),
        allowRemoteCall: Number(r.allow_remote_call ?? 0) !== 0,
        modelGroup: (r.model_group as StoredProviderConfig['modelGroup']) ?? 'all',
        protocol: r.protocol as StoredProviderConfig['protocol'],
        baseUrl: String(r.base_url),
        modelId: String(r.model_id),
        models,
        customHeaders,
        encryptedApiKey: String(r.encrypted_api_key),
        inputMicrosPer1k: Number(r.input_micros_per_1k),
        outputMicrosPer1k: Number(r.output_micros_per_1k),
        cacheReadMicrosPer1k: Number(r.cache_read_micros_per_1k),
        updatedAtMs: Number(r.updated_at_ms),
      };
    });
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
