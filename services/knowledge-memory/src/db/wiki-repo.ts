import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ContextSnapshotRecord,
  type WikiLogAction,
  type WikiLogEntry,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSearchHit,
} from '@rakko/contracts';
import { buildFtsQuery, makeSnippet, type FtsFlags } from './schema.js';

export function createWikiRepo(db: DatabaseSync, fts: FtsFlags) {
  function ensureWikiFts(): boolean {
    if (fts.wikiInitialized) return fts.wikiAvailable === true;
    fts.wikiInitialized = true;
    try {
      db.exec(`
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
      fts.wikiAvailable = true;
    } catch {
      fts.wikiAvailable = false;
    }
    return fts.wikiAvailable;
  }

  function mapWikiPageRow(r: Record<string, unknown>): WikiPageRecord {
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

  function mapWikiLogRow(r: Record<string, unknown>): WikiLogEntry {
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

  function mapWikiRevisionRow(r: Record<string, unknown>): WikiRevisionRecord {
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

  function mapContextSnapshotRow(r: Record<string, unknown>): ContextSnapshotRecord {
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

  function getWikiPage(workspaceId: string, projectId: string, pagePath: string): WikiPageRecord | undefined {
    const row = db
      .prepare('SELECT * FROM km_wiki_pages WHERE workspace_id = ? AND project_id = ? AND path = ?')
      .get(workspaceId, projectId, pagePath) as Record<string, unknown> | undefined;
    return row ? mapWikiPageRow(row) : undefined;
  }

  function getWikiRevision(
    workspaceId: string,
    projectId: string,
    pagePath: string,
    version: number,
  ): WikiRevisionRecord | undefined {
    const row = db
      .prepare(
        `SELECT * FROM km_wiki_revisions
         WHERE workspace_id = ? AND project_id = ? AND path = ? AND version = ?
         LIMIT 1`,
      )
      .get(workspaceId, projectId, pagePath, version) as Record<string, unknown> | undefined;
    return row ? mapWikiRevisionRow(row) : undefined;
  }

  function insertWikiRevision(input: {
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
    db.prepare(
      `INSERT OR REPLACE INTO km_wiki_revisions(
         id, workspace_id, project_id, page_id, path, version, title, summary, content,
         content_sha256, links_json, source_asset_uris_json, tags_json,
         actor, teammate_slug, source_run_id, source_node_id, commit_message, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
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
    const row = db.prepare('SELECT * FROM km_wiki_revisions WHERE id = ?').get(id) as Record<string, unknown>;
    return mapWikiRevisionRow(row);
  }

  return {
    // --- B2.5: Project LLM Wiki Repository (km_wiki_pages / km_wiki_pages_fts / km_wiki_logs) ---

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
      const existing = getWikiPage(input.workspaceId, input.projectId, input.path);
      const id = existing?.id ?? createPrefixedId(ID_PREFIXES.wikiPage, input.nowMs);
      const version = (existing?.version ?? 0) + 1;
      const createdAtMs = existing?.createdAtMs ?? input.nowMs;

      // Backfill legacy pre-B2.6 revision before advancing version so v(n-1) is never lost on first edit
      if (existing && !getWikiRevision(input.workspaceId, input.projectId, input.path, existing.version)) {
        insertWikiRevision({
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

      db.prepare(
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
      ).run(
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

      insertWikiRevision({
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

      if (ensureWikiFts()) {
        db.prepare('DELETE FROM km_wiki_pages_fts WHERE page_id = ?').run(id);
        db.prepare(
          `INSERT INTO km_wiki_pages_fts(page_id, workspace_id, project_id, path, title, summary, content)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, input.workspaceId, input.projectId, input.path, input.title, input.summary, input.content);
      }

      return {
        page: getWikiPage(input.workspaceId, input.projectId, input.path)!,
        created: !existing,
      };
    },

    getWikiPage,

    listWikiPages(workspaceId: string, projectId: string, prefix?: string): WikiPageRecord[] {
      const rows = prefix
        ? (db
            .prepare(
              `SELECT * FROM km_wiki_pages
               WHERE workspace_id = ? AND project_id = ? AND path LIKE ?
               ORDER BY CASE WHEN path = 'wiki/index.md' THEN 0 ELSE 1 END, path ASC`,
            )
            .all(workspaceId, projectId, `${prefix}%`) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT * FROM km_wiki_pages
               WHERE workspace_id = ? AND project_id = ?
               ORDER BY CASE WHEN path = 'wiki/index.md' THEN 0 ELSE 1 END, path ASC`,
            )
            .all(workspaceId, projectId) as Record<string, unknown>[]);
      return rows.map((r) => mapWikiPageRow(r));
    },

    deleteWikiPage(workspaceId: string, projectId: string, pagePath: string): boolean {
      const existing = getWikiPage(workspaceId, projectId, pagePath);
      if (!existing) return false;
      db.prepare('DELETE FROM km_wiki_pages WHERE id = ?').run(existing.id);
      if (fts.wikiAvailable) {
        try {
          db.prepare('DELETE FROM km_wiki_pages_fts WHERE page_id = ?').run(existing.id);
        } catch {
          // Ignore FTS cleanup if unavailable
        }
      }
      return true;
    },

    searchWikiPages(workspaceId: string, projectId: string, query: string, limit = 15): WikiSearchHit[] {
      const q = query.trim();
      if (!q) return [];
      const hits: WikiSearchHit[] = [];
      const seen = new Set<string>();

      if (fts.wikiAvailable) {
        const ftsQ = buildFtsQuery(q);
        if (ftsQ) {
          try {
            const rows = db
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
        const rows = db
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
    },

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
      const rows = db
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
    },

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
      const rows = db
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
    },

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
      db.prepare(
        `INSERT INTO km_wiki_logs(
           id, workspace_id, project_id, action, page_path, summary, actor, teammate_slug, source_run_id, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
      const row = db.prepare('SELECT * FROM km_wiki_logs WHERE id = ?').get(id) as Record<string, unknown>;
      return mapWikiLogRow(row);
    },

    listWikiLogs(workspaceId: string, projectId: string, limit = 50): WikiLogEntry[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_wiki_logs
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
        )
        .all(workspaceId, projectId, limit) as Record<string, unknown>[];
      return rows.map((r) => mapWikiLogRow(r));
    },

    // --- B2.6-C: Immutable Wiki Revisions & Project Context Milestone Snapshots ---

    insertWikiRevision,

    listWikiRevisions(workspaceId: string, projectId: string, pagePath?: string, limit = 50): WikiRevisionRecord[] {
      const rows = pagePath
        ? (db
            .prepare(
              `SELECT * FROM km_wiki_revisions
               WHERE workspace_id = ? AND project_id = ? AND path = ?
               ORDER BY version DESC LIMIT ?`,
            )
            .all(workspaceId, projectId, pagePath, limit) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT * FROM km_wiki_revisions
               WHERE workspace_id = ? AND project_id = ?
               ORDER BY created_at_ms DESC, version DESC LIMIT ?`,
            )
            .all(workspaceId, projectId, limit) as Record<string, unknown>[]);
      return rows.map((r) => mapWikiRevisionRow(r));
    },

    getWikiRevision,

    listWikiRevisionsByRun(workspaceId: string, projectId: string, sourceRunId: string): WikiRevisionRecord[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_wiki_revisions
           WHERE workspace_id = ? AND project_id = ? AND source_run_id = ?
           ORDER BY created_at_ms ASC`,
        )
        .all(workspaceId, projectId, sourceRunId) as Record<string, unknown>[];
      return rows.map((r) => mapWikiRevisionRow(r));
    },

    searchWikiRevisions(workspaceId: string, projectId: string, query: string, limit = 15): WikiRevisionRecord[] {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const escaped = trimmed.replace(/[\\%_]/g, '\\$&');
      const like = `%${escaped}%`;
      const rows = db
        .prepare(
          `SELECT * FROM km_wiki_revisions
           WHERE workspace_id = ? AND project_id = ?
             AND (path LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR commit_message LIKE ? ESCAPE '\\')
           ORDER BY created_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, projectId, like, like, like, like, like, limit) as Record<string, unknown>[];
      return rows.map((r) => mapWikiRevisionRow(r));
    },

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
      db.prepare(
        `INSERT INTO km_context_snapshots(
           id, workspace_id, project_id, label, source_run_id, git_head_sha,
           wiki_manifest_json, asset_uris_json, notes, created_by, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
      const row = db.prepare('SELECT * FROM km_context_snapshots WHERE id = ?').get(id) as Record<string, unknown>;
      return mapContextSnapshotRow(row);
    },

    getContextSnapshot(workspaceId: string, snapshotId: string): ContextSnapshotRecord | undefined {
      const row = db
        .prepare('SELECT * FROM km_context_snapshots WHERE workspace_id = ? AND id = ? LIMIT 1')
        .get(workspaceId, snapshotId) as Record<string, unknown> | undefined;
      return row ? mapContextSnapshotRow(row) : undefined;
    },

    listContextSnapshots(workspaceId: string, projectId: string, limit = 30): ContextSnapshotRecord[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_context_snapshots
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY created_at_ms DESC LIMIT ?`,
        )
        .all(workspaceId, projectId, limit) as Record<string, unknown>[];
      return rows.map((r) => mapContextSnapshotRow(r));
    },
  };
}

export type WikiRepo = ReturnType<typeof createWikiRepo>;
