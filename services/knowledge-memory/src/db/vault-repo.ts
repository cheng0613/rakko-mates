import type { DatabaseSync } from 'node:sqlite';
import type { KnowledgeVaultOrigin, KnowledgeVaultRecord, KnowledgeVaultScope } from '@rakko/contracts';
import { formatAssetUri } from '../kb-assets.js';
import type { FtsFlags } from './schema.js';

export function createVaultRepo(db: DatabaseSync, fts: FtsFlags) {
  function mapKnowledgeVaultRow(row: Record<string, unknown>): KnowledgeVaultRecord {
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
      storageOrigin: String(row.storage_origin || 'local') as KnowledgeVaultOrigin,
      ...(row.owner_user_id ? { ownerUserId: String(row.owner_user_id) } : {}),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      pinned: Number(row.pinned ?? 0) === 1,
      readonly: Number(row.readonly ?? 0) === 1,
      mountedProjectIds,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  function getKnowledgeVault(workspaceId: string, id: string): KnowledgeVaultRecord | undefined {
    const row = db
      .prepare('SELECT * FROM km_wiki_vaults WHERE workspace_id = ? AND id = ? LIMIT 1')
      .get(workspaceId, id) as Record<string, unknown> | undefined;
    return row ? mapKnowledgeVaultRow(row) : undefined;
  }

  return {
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
      const existing = getKnowledgeVault(input.workspaceId, input.id);
      if (existing) {
        db.prepare(
          `UPDATE km_wiki_vaults
           SET title = ?, description = ?, storage_origin = ?, pinned = ?, readonly = ?,
               mounted_project_ids_json = ?, updated_at_ms = ?
           WHERE workspace_id = ? AND id = ?`,
        ).run(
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
        db.prepare(
          `INSERT INTO km_wiki_vaults(
             id, workspace_id, scope, title, description, storage_origin,
             owner_user_id, project_id, pinned, readonly, mounted_project_ids_json,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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
      return getKnowledgeVault(input.workspaceId, input.id)!;
    },

    getKnowledgeVault,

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
      const rows = db
        .prepare(
          `SELECT * FROM km_wiki_vaults WHERE ${clauses.join(' AND ')} ORDER BY pinned DESC, updated_at_ms DESC`,
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map((r) => mapKnowledgeVaultRow(r));
    },

    deleteKnowledgeVault(workspaceId: string, id: string): { deleted: boolean; orphanBlobPaths: string[] } {
      db.exec('BEGIN IMMEDIATE');
      try {
        const assetBlobs = db
          .prepare(
            'SELECT DISTINCT blob_path, sha256 FROM km_project_assets WHERE workspace_id = ? AND project_id = ? AND blob_path IS NOT NULL',
          )
          .all(workspaceId, id) as Array<{ blob_path: string; sha256: string }>;

        if (fts.wikiAvailable) {
          try {
            db.prepare('DELETE FROM km_wiki_pages_fts WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
          } catch {
            // Ignore FTS cleanup if unavailable
          }
        }
        db.prepare('DELETE FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
        db.prepare('DELETE FROM km_wiki_revisions WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
        db.prepare('DELETE FROM km_wiki_logs WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
        db.prepare('DELETE FROM km_project_assets WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
        db.prepare('DELETE FROM km_project_context_entries WHERE workspace_id = ? AND project_id = ?').run(
          workspaceId,
          id,
        );
        db.prepare('DELETE FROM km_context_snapshots WHERE workspace_id = ? AND project_id = ?').run(workspaceId, id);
        const res = db
          .prepare('DELETE FROM km_wiki_vaults WHERE workspace_id = ? AND id = ?')
          .run(workspaceId, id);

        const orphanBlobPaths: string[] = [];
        for (const item of assetBlobs) {
          const refCount = db
            .prepare('SELECT COUNT(*) AS cnt FROM km_project_assets WHERE sha256 = ?')
            .get(item.sha256) as { cnt?: number } | undefined;
          if (Number(refCount?.cnt ?? 0) === 0 && item.blob_path) {
            orphanBlobPaths.push(String(item.blob_path));
          }
        }

        db.exec('COMMIT');
        return { deleted: Number(res.changes ?? 0) > 0, orphanBlobPaths };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    },

    listVaultWikiAndAssetStats(
      workspaceId: string,
      projectId?: string,
    ): Map<string, { pageCount: number; pendingRawCount: number }> {
      const stats = new Map<string, { pageCount: number; pendingRawCount: number }>();
      const pageCounts = (
        projectId
          ? db
              .prepare(
                'SELECT project_id, COUNT(*) AS cnt FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ? GROUP BY project_id',
              )
              .all(workspaceId, projectId)
          : db
              .prepare('SELECT project_id, COUNT(*) AS cnt FROM km_wiki_pages WHERE workspace_id = ? GROUP BY project_id')
              .all(workspaceId)
      ) as Array<{ project_id: string; cnt: number }>;
      for (const row of pageCounts) {
        stats.set(String(row.project_id), { pageCount: Number(row.cnt ?? 0), pendingRawCount: 0 });
      }

      const linkedPages = (
        projectId
          ? db
              .prepare(
                `SELECT project_id, source_asset_uris_json FROM km_wiki_pages
                 WHERE workspace_id = ? AND project_id = ? AND source_asset_uris_json != '[]' AND source_asset_uris_json != ''`,
              )
              .all(workspaceId, projectId)
          : db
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
          ? db
              .prepare('SELECT id, project_id FROM km_project_assets WHERE workspace_id = ? AND project_id = ?')
              .all(workspaceId, projectId)
          : db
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
    },

    listDistinctKnowledgeProjectIds(workspaceId: string): string[] {
      const rows = db
        .prepare(
          `SELECT DISTINCT project_id FROM km_wiki_pages WHERE workspace_id = ?
           UNION
           SELECT DISTINCT project_id FROM km_project_assets WHERE workspace_id = ?`,
        )
        .all(workspaceId, workspaceId) as Array<{ project_id: string }>;
      return rows.map((r) => String(r.project_id));
    },
  };
}

export type VaultRepo = ReturnType<typeof createVaultRepo>;
