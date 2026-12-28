import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ID_PREFIXES, createPrefixedId, type RequestContext } from '@rakko/contracts';

export interface SoloTenant {
  orgId: string;
  workspaceId: string;
  userId: string;
}

export interface StoredSessionEvent {
  sessionId: string;
  seq: number;
  topic: string;
  data: unknown;
  createdAtMs: number;
}

export class SoloDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly fts5Available: boolean;
  readonly tenant: SoloTenant;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS solo_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sr_session_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `);

    this.fts5Available = this.probeFts5();
    this.tenant = this.ensureDefaultTenant();
  }

  private probeFts5(): boolean {
    try {
      this.db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS solo_fts_probe USING fts5(content);');
      return true;
    } catch {
      return false;
    }
  }

  private getOrCreateMeta(key: string, createValue: () => string): string {
    const row = this.db.prepare('SELECT value FROM solo_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    if (row) return row.value;
    const value = createValue();
    this.db.prepare('INSERT INTO solo_meta(key, value) VALUES (?, ?)').run(key, value);
    return value;
  }

  private ensureDefaultTenant(): SoloTenant {
    return {
      orgId: this.getOrCreateMeta('default_org_id', () => createPrefixedId(ID_PREFIXES.organization)),
      workspaceId: this.getOrCreateMeta('default_workspace_id', () => createPrefixedId(ID_PREFIXES.workspace)),
      userId: this.getOrCreateMeta('default_user_id', () => createPrefixedId(ID_PREFIXES.user)),
    };
  }

  createRequestContext(traceId: string, idempotencyKey?: string): RequestContext {
    return {
      traceId,
      orgId: this.tenant.orgId,
      workspaceId: this.tenant.workspaceId,
      actorUserId: this.tenant.userId,
      actorRole: 'owner',
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
  }

  appendSessionEvent(sessionId: string, topic: string, data: unknown): StoredSessionEvent {
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sr_session_events WHERE session_id = ?')
      .get(sessionId) as { max_seq: number };
    const seq = Number(maxRow.max_seq) + 1;
    const createdAtMs = Date.now();
    this.db
      .prepare(
        'INSERT INTO sr_session_events(session_id, seq, topic, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sessionId, seq, topic, JSON.stringify(data), createdAtMs);
    return { sessionId, seq, topic, data, createdAtMs };
  }

  listSessionEventsAfter(sessionId: string, afterSeq: number): StoredSessionEvent[] {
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
    return rows.map((row) => ({
      sessionId: row.session_id,
      seq: Number(row.seq),
      topic: row.topic,
      data: JSON.parse(row.payload_json),
      createdAtMs: Number(row.created_at_ms),
    }));
  }

  close(): void {
    this.db.close();
  }
}
