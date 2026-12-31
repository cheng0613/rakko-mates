import { DatabaseSync } from 'node:sqlite';
import { createAssetsKbRepo, type AssetsKbRepo } from './assets-kb-repo.js';
import { createMemoryMcpRepo, type MemoryMcpRepo } from './memory-mcp-repo.js';
import { createSchedulerRepo, type SchedulerRepo } from './scheduler-repo.js';
import { migrateKnowledgeMemorySchema } from './schema.js';
import { createVaultRepo, type VaultRepo } from './vault-repo.js';
import { createWikiRepo, type WikiRepo } from './wiki-repo.js';

export type { StoredMcpServer, StoredProjectAsset, StoredSchedule, WorkspaceSkillRow } from './schema.js';

export interface KnowledgeMemoryRepository
  extends MemoryMcpRepo,
    AssetsKbRepo,
    SchedulerRepo,
    WikiRepo,
    VaultRepo {}

/** Exclusive SQLite repository for services/knowledge-memory (km_* tables only, lazy FTS5 per KM-02). */
export class KnowledgeMemoryRepository {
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
    const fts = migrateKnowledgeMemorySchema(this.db);
    Object.assign(
      this,
      createMemoryMcpRepo(this.db, fts),
      createAssetsKbRepo(this.db, fts),
      createSchedulerRepo(this.db),
      createWikiRepo(this.db, fts),
      createVaultRepo(this.db, fts),
    );
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
