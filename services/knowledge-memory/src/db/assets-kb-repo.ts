import type { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type KbDocumentRecord,
  type KbOwnerKind,
  type KbSearchHit,
  type KnowledgeBaseRecord,
  type ProjectAssetKind,
  type ProjectContextEntry,
  type ProjectContextKind,
} from '@rakko/contracts';
import { formatAssetUri, wrapUntrustedKbChunk, type DocumentChunk } from '../kb-assets.js';
import { buildFtsQuery, type FtsFlags, type StoredProjectAsset } from './schema.js';

export function createAssetsKbRepo(db: DatabaseSync, fts: FtsFlags) {
  function mapAssetRow(row: Record<string, unknown>): StoredProjectAsset {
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

  function getProjectAssetById(assetId: string): StoredProjectAsset | null {
    const row = db.prepare('SELECT * FROM km_project_assets WHERE id = ?').get(assetId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAssetRow(row) : null;
  }

  function ensureKbFts(): boolean {
    if (fts.kbInitialized) return fts.kbAvailable === true;
    fts.kbInitialized = true;
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS km_kb_chunks_fts USING fts5(
          chunk_id UNINDEXED,
          kb_id UNINDEXED,
          doc_id UNINDEXED,
          doc_version UNINDEXED,
          heading_path,
          content
        );
      `);
      fts.kbAvailable = true;
    } catch {
      fts.kbAvailable = false;
    }
    return fts.kbAvailable;
  }

  function mapKbRow(row: Record<string, unknown>): KnowledgeBaseRecord {
    const kbId = String(row.id);
    const cnt = db.prepare('SELECT COUNT(*) AS c FROM km_kb_documents WHERE kb_id = ?').get(kbId) as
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

  function mapKbDocRow(row: Record<string, unknown>): KbDocumentRecord {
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

  function getKnowledgeBaseById(kbId: string): KnowledgeBaseRecord | null {
    const row = db.prepare('SELECT * FROM km_knowledge_bases WHERE id = ?').get(kbId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapKbRow(row) : null;
  }

  function getKbDocumentById(docId: string): KbDocumentRecord | null {
    const row = db.prepare('SELECT * FROM km_kb_documents WHERE id = ?').get(docId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapKbDocRow(row) : null;
  }

  function mapContextRow(row: Record<string, unknown>): ProjectContextEntry {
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

  function listProjectContextEntries(workspaceId: string, projectId: string, limit = 30): ProjectContextEntry[] {
    const rows = db
      .prepare(
        `SELECT * FROM km_project_context_entries
         WHERE workspace_id = ? AND project_id = ?
         ORDER BY updated_at_ms DESC LIMIT ?`,
      )
      .all(workspaceId, projectId, limit) as Record<string, unknown>[];
    return rows.map((r) => mapContextRow(r));
  }

  return {
    // --- Project Assets (km_project_assets · B0-02) ---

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
      db.prepare(
        `INSERT INTO km_project_assets
         (id, workspace_id, project_id, name, kind, mime_type, size_bytes, sha256, blob_path, inline_text, inline_base64,
          text_indexed, source_session_id, source_run_id, source_node_id, tags_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
      return getProjectAssetById(id)!;
    },

    getProjectAssetById,

    listProjectAssets(
      workspaceId: string,
      projectId: string,
      opts?: { kind?: ProjectAssetKind | undefined; limit?: number | undefined },
    ): StoredProjectAsset[] {
      const limit = opts?.limit ?? 100;
      const rows = opts?.kind
        ? (db
            .prepare(
              `SELECT * FROM km_project_assets
               WHERE workspace_id = ? AND project_id = ? AND kind = ?
               ORDER BY updated_at_ms DESC LIMIT ?`,
            )
            .all(workspaceId, projectId, opts.kind, limit) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT * FROM km_project_assets
               WHERE workspace_id = ? AND project_id = ?
               ORDER BY updated_at_ms DESC LIMIT ?`,
            )
            .all(workspaceId, projectId, limit) as Record<string, unknown>[]);
      return rows.map((r) => mapAssetRow(r));
    },

    deleteProjectAsset(workspaceId: string, assetId: string): { deleted: boolean; orphanBlobPath?: string } {
      const existing = getProjectAssetById(assetId);
      if (!existing || existing.workspaceId !== workspaceId) return { deleted: false };
      db.prepare('DELETE FROM km_project_assets WHERE id = ?').run(assetId);
      if (existing.blobPath) {
        const refCount = db
          .prepare('SELECT COUNT(*) AS cnt FROM km_project_assets WHERE sha256 = ?')
          .get(existing.sha256) as { cnt?: number } | undefined;
        if (Number(refCount?.cnt ?? 0) === 0) {
          return { deleted: true, orphanBlobPath: existing.blobPath };
        }
      }
      return { deleted: true };
    },

    // --- Lightweight Platform Knowledge Base (km_knowledge_bases / km_kb_documents / km_kb_chunks · KM-03 / SEC-08) ---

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
      const existing = db
        .prepare(
          'SELECT id FROM km_knowledge_bases WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND slug = ?',
        )
        .get(input.workspaceId, input.ownerKind, input.ownerId, input.slug) as { id?: string } | undefined;
      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.knowledgeBase, nowMs);
      if (existing?.id) {
        db.prepare('UPDATE km_knowledge_bases SET title = ?, description = ?, updated_at_ms = ? WHERE id = ?').run(
          input.title,
          input.description ?? '',
          nowMs,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO km_knowledge_bases (id, workspace_id, owner_kind, owner_id, slug, title, description, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.workspaceId,
          input.ownerKind,
          input.ownerId,
          input.slug,
          input.title,
          input.description ?? '',
          nowMs,
          nowMs,
        );
      }
      return getKnowledgeBaseById(id)!;
    },

    getKnowledgeBaseById,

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
      const rows = db
        .prepare(`SELECT * FROM km_knowledge_bases WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC`)
        .all(...params) as Record<string, unknown>[];
      return rows.map((r) => mapKbRow(r));
    },

    listKbDocuments(kbId: string): KbDocumentRecord[] {
      const rows = db
        .prepare('SELECT * FROM km_kb_documents WHERE kb_id = ? ORDER BY updated_at_ms DESC')
        .all(kbId) as Record<string, unknown>[];
      return rows.map((r) => mapKbDocRow(r));
    },

    getKbDocumentById,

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
      const existingRow = db
        .prepare('SELECT * FROM km_kb_documents WHERE kb_id = ? AND source_name = ?')
        .get(input.kbId, input.sourceName) as Record<string, unknown> | undefined;
      const existing = existingRow ? mapKbDocRow(existingRow) : null;

      if (existing && existing.sha256 === input.sha256 && existing.chunkCount === input.chunks.length) {
        return existing;
      }

      const useFts = ensureKbFts();
      const docId = existing?.id ?? createPrefixedId(ID_PREFIXES.kbDocument, nowMs);
      const nextVersion = existing ? existing.activeVersion + 1 : 1;

      db.exec('BEGIN IMMEDIATE');
      try {
        const insChunk = db.prepare(
          `INSERT INTO km_kb_chunks (id, kb_id, doc_id, doc_version, chunk_index, heading_path, content, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insFts = useFts
          ? db.prepare(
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
          db.prepare(
            `UPDATE km_kb_documents
             SET mime_type = ?, sha256 = ?, active_version = ?, chunk_count = ?, size_bytes = ?, asset_id = COALESCE(?, asset_id), updated_at_ms = ?
             WHERE id = ?`,
          ).run(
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
          db.prepare(
            `INSERT INTO km_kb_documents (id, kb_id, workspace_id, source_name, mime_type, sha256, active_version, chunk_count, size_bytes, asset_id, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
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
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      // Post-switch cleanup of obsolete versions (readers already switched to active_version atomically)
      if (existing) {
        db.prepare('DELETE FROM km_kb_chunks WHERE doc_id = ? AND doc_version < ?').run(docId, nextVersion);
        if (useFts) {
          db.prepare('DELETE FROM km_kb_chunks_fts WHERE doc_id = ? AND doc_version < ?').run(docId, nextVersion);
        }
      }

      return getKbDocumentById(docId)!;
    },

    deleteKbDocument(workspaceId: string, docId: string): boolean {
      const existing = getKbDocumentById(docId);
      if (!existing || existing.workspaceId !== workspaceId) return false;
      db.prepare('DELETE FROM km_kb_chunks WHERE doc_id = ?').run(docId);
      if (fts.kbAvailable) {
        db.prepare('DELETE FROM km_kb_chunks_fts WHERE doc_id = ?').run(docId);
      }
      const res = db.prepare('DELETE FROM km_kb_documents WHERE id = ?').run(docId);
      return Number(res.changes) > 0;
    },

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
      if (fts.kbAvailable) {
        const ftsQ = buildFtsQuery(q);
        if (ftsQ) {
          try {
            const rows = db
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
        const rows = db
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
    },

    // --- Project Context Timeline Archive (km_project_context_entries · B0-03) ---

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
          ? (db
              .prepare(
                `SELECT id FROM km_project_context_entries
                 WHERE workspace_id = ? AND project_id = ? AND kind = 'work_ledger' AND source_session_id = ?`,
              )
              .get(input.workspaceId, input.projectId, input.sourceSessionId) as { id?: string } | undefined)
          : undefined;

      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.contextEntry, nowMs);
      if (existing?.id) {
        db.prepare(
          `UPDATE km_project_context_entries
           SET title = ?, summary = ?, files_touched_json = ?, commands_run_json = ?, asset_uris_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        ).run(
          input.title,
          input.summary,
          JSON.stringify(input.filesTouched ?? []),
          JSON.stringify(input.commandsRun ?? []),
          JSON.stringify(input.assetUris ?? []),
          nowMs,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO km_project_context_entries
           (id, workspace_id, project_id, kind, source_session_id, source_run_id, source_node_id, title, summary,
            files_touched_json, commands_run_json, asset_uris_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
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

      const row = db.prepare('SELECT * FROM km_project_context_entries WHERE id = ?').get(id) as Record<
        string,
        unknown
      >;
      return mapContextRow(row);
    },

    listProjectContextEntries,

    searchProjectContextEntries(
      workspaceId: string,
      projectId: string,
      query: string,
      limit = 15,
    ): ProjectContextEntry[] {
      const q = query.trim();
      if (!q) return listProjectContextEntries(workspaceId, projectId, limit);
      const like = `%${q.replace(/[%_]/g, '')}%`;
      const rows = db
        .prepare(
          `SELECT * FROM km_project_context_entries
           WHERE workspace_id = ? AND project_id = ?
             AND (title LIKE ? OR summary LIKE ? OR files_touched_json LIKE ? OR commands_run_json LIKE ?)
           ORDER BY updated_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, projectId, like, like, like, like, limit) as Record<string, unknown>[];
      return rows.map((r) => mapContextRow(r));
    },
  };
}

export type AssetsKbRepo = ReturnType<typeof createAssetsKbRepo>;
