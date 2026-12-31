import crypto from 'node:crypto';
import {
  ID_PREFIXES,
  RakkoError,
  classifyWikiSection,
  createPrefixedId,
  type ContextSnapshotDiffItem,
  type ProjectContextLocateHit,
  type ProjectContextLocateSource,
  type WikiGraphEdge,
  type WikiGraphNode,
  type WikiLintIssue,
  type WikiNeighborEntry,
  type WikiPageRecord,
} from '@rakko/contracts';
import { computeLineDiff } from '@rakko/state-machines';
import { inferWikiSummary, normalizeWikiPath, resolveWikiLinkToPath } from '../wiki-helpers.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type WikiGraphRevisionsSlice = Pick<
  KnowledgeMemoryService,
  | 'wikiHistory'
  | 'wikiReadVersion'
  | 'wikiDiff'
  | 'wikiRevert'
  | 'contextSnapshotCreate'
  | 'contextSnapshotList'
  | 'contextSnapshotGet'
  | 'contextSnapshotDiff'
  | 'projectContextLocate'
  | 'resolveNodeContextBlock'
  | 'wikiGetGraphSnapshot'
  | 'wikiGetNeighbors'
  | 'listWikiRevisionsForRun'
>;

export function createWikiGraphRevisionsDomain(deps: KmDomainDeps): WikiGraphRevisionsSlice {
  const { repository, getNowMs, assertVaultAccess } = deps;

  const slice: WikiGraphRevisionsSlice = {
    // --- B2.6-C: Immutable Wiki Revisions, Context Snapshots & Unified L0/L1/L2 Locator ---

    async wikiHistory(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      const normalizedPath = input.path?.trim() ? normalizeWikiPath(input.path) : undefined;
      const revs = repository.listWikiRevisions(ctx.workspaceId, projectId, normalizedPath, input.limit ?? 50);
      // Graceful fallback for legacy pre-B2.6 pages without revision rows yet
      if (revs.length === 0 && normalizedPath) {
        const cur = repository.getWikiPage(ctx.workspaceId, projectId, normalizedPath);
        if (cur) {
          return [
            {
              id: createPrefixedId(ID_PREFIXES.wikiRevision, cur.updatedAtMs),
              workspaceId: cur.workspaceId,
              projectId: cur.projectId,
              pageId: cur.id,
              path: cur.path,
              version: cur.version,
              title: cur.title,
              summary: cur.summary,
              content: cur.content,
              contentSha256: crypto.createHash('sha256').update(cur.content, 'utf8').digest('hex'),
              links: cur.links,
              sourceAssetUris: cur.sourceAssetUris,
              tags: cur.tags,
              actor: cur.updatedBy,
              ...(cur.updatedByTeammate ? { teammateSlug: cur.updatedByTeammate } : {}),
              commitMessage: 'Current page version',
              createdAtMs: cur.updatedAtMs,
            },
          ];
        }
      }
      return revs;
    },

    async wikiReadVersion(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      const pagePath = normalizeWikiPath(input.path);
      const rev = repository.getWikiRevision(ctx.workspaceId, projectId, pagePath, input.version);
      if (rev) return rev;
      const cur = repository.getWikiPage(ctx.workspaceId, projectId, pagePath);
      if (cur && cur.version === input.version) {
        return {
          id: createPrefixedId(ID_PREFIXES.wikiRevision, cur.updatedAtMs),
          workspaceId: cur.workspaceId,
          projectId: cur.projectId,
          pageId: cur.id,
          path: cur.path,
          version: cur.version,
          title: cur.title,
          summary: cur.summary,
          content: cur.content,
          contentSha256: crypto.createHash('sha256').update(cur.content, 'utf8').digest('hex'),
          links: cur.links,
          sourceAssetUris: cur.sourceAssetUris,
          tags: cur.tags,
          actor: cur.updatedBy,
          ...(cur.updatedByTeammate ? { teammateSlug: cur.updatedByTeammate } : {}),
          commitMessage: 'Current page version',
          createdAtMs: cur.updatedAtMs,
        };
      }
      throw new RakkoError('NOT_FOUND', `Wiki revision "${pagePath}@v${input.version}" not found`, {
        traceId: ctx.traceId,
      });
    },

    async wikiDiff(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      const pagePath = normalizeWikiPath(input.path);
      const fromRev = await slice.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.fromVersion });
      const toRev = await slice.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.toVersion });
      const diff = computeLineDiff(fromRev.content, toRev.content);
      return {
        projectId,
        path: pagePath,
        fromVersion: input.fromVersion,
        toVersion: input.toVersion,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        lines: diff.lines,
        unifiedText: diff.unifiedText,
      };
    },

    async wikiRevert(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'write');
      const pagePath = normalizeWikiPath(input.path);
      const targetRev = await slice.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.targetVersion });
      const { page } = await deps.getService().wikiWrite(ctx, {
        projectId,
        path: pagePath,
        title: targetRev.title,
        summary: targetRev.summary,
        content: targetRev.content,
        tags: targetRev.tags,
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        ...(input.allowedWritePaths ? { allowedWritePaths: input.allowedWritePaths } : {}),
        logSummary: input.reason?.trim()
          ? `回滚至 v${input.targetVersion}：${input.reason.trim()}`
          : `安全回滚至历史版本 v${input.targetVersion}`,
      });
      return { page, revertedFromVersion: input.targetVersion };
    },

    async contextSnapshotCreate(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'write');
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const wikiManifest: Record<string, number> = {};
      for (const p of pages) {
        wikiManifest[p.path] = p.version;
        // Guarantee the pinned version exists in km_wiki_revisions for future Time-Travel reads
        if (!repository.getWikiRevision(ctx.workspaceId, projectId, p.path, p.version)) {
          repository.insertWikiRevision({
            workspaceId: p.workspaceId,
            projectId: p.projectId,
            pageId: p.id,
            path: p.path,
            version: p.version,
            title: p.title,
            summary: p.summary,
            content: p.content,
            links: p.links,
            sourceAssetUris: p.sourceAssetUris,
            tags: p.tags,
            actor: p.updatedBy,
            ...(p.updatedByTeammate ? { teammateSlug: p.updatedByTeammate } : {}),
            commitMessage: `Pinned by snapshot ${input.label}`,
            nowMs: p.updatedAtMs,
          });
        }
      }
      return repository.createContextSnapshot({
        workspaceId: ctx.workspaceId,
        projectId,
        label: input.label.trim() || `snapshot-${Date.now()}`,
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.gitHeadSha ? { gitHeadSha: input.gitHeadSha } : {}),
        wikiManifest,
        assetUris: assets.map((a) => a.uri),
        ...(input.notes ? { notes: input.notes } : {}),
        createdBy: ctx.actorUserId,
        nowMs: getNowMs(),
      });
    },

    async contextSnapshotList(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      return repository.listContextSnapshots(ctx.workspaceId, projectId, input.limit ?? 30);
    },

    async contextSnapshotGet(ctx, input) {
      const snap = repository.getContextSnapshot(ctx.workspaceId, input.snapshotId);
      if (!snap) {
        throw new RakkoError('NOT_FOUND', `Context snapshot "${input.snapshotId}" not found`, { traceId: ctx.traceId });
      }
      assertVaultAccess(ctx, snap.projectId, 'read');
      return snap;
    },

    async contextSnapshotDiff(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      const fromSnap = await slice.contextSnapshotGet(ctx, { snapshotId: input.fromSnapshotId });
      const toSnap = await slice.contextSnapshotGet(ctx, { snapshotId: input.toSnapshotId });
      if (fromSnap.projectId !== projectId || toSnap.projectId !== projectId) {
        throw new RakkoError('NOT_FOUND', `Context snapshot does not belong to project "${projectId}"`, {
          traceId: ctx.traceId,
        });
      }
      const allPaths = new Set<string>([...Object.keys(fromSnap.wikiManifest), ...Object.keys(toSnap.wikiManifest)]);
      const wikiChanges: ContextSnapshotDiffItem[] = [];
      for (const p of [...allPaths].sort()) {
        const v1 = fromSnap.wikiManifest[p];
        const v2 = toSnap.wikiManifest[p];
        if (v1 === undefined && v2 !== undefined) {
          wikiChanges.push({ path: p, change: 'added', toVersion: v2 });
        } else if (v1 !== undefined && v2 === undefined) {
          wikiChanges.push({ path: p, change: 'removed', fromVersion: v1 });
        } else if (v1 !== undefined && v2 !== undefined && v1 !== v2) {
          wikiChanges.push({ path: p, change: 'modified', fromVersion: v1, toVersion: v2 });
        }
      }
      const fromAssets = new Set(fromSnap.assetUris);
      const toAssets = new Set(toSnap.assetUris);
      const addedAssets = [...toAssets].filter((u) => !fromAssets.has(u));
      const removedAssets = [...fromAssets].filter((u) => !toAssets.has(u));
      return {
        projectId: input.projectId,
        fromSnapshotId: fromSnap.id,
        toSnapshotId: toSnap.id,
        wikiChanges,
        addedAssets,
        removedAssets,
      };
    },

    async projectContextLocate(ctx, input) {
      const projectId = input.projectId.trim();
      if (projectId) assertVaultAccess(ctx, projectId, 'read');
      const q = input.query.trim();
      const qLower = q.toLowerCase();
      const limit = Math.max(1, Math.min(40, input.limit ?? 12));
      const enabledSources = new Set<ProjectContextLocateSource>(
        input.sources && input.sources.length > 0
          ? input.sources
          : input.includeHistory
            ? ['wiki', 'wiki_history', 'asset', 'context_timeline']
            : ['wiki', 'asset', 'context_timeline'],
      );
      if (input.includeHistory) enabledSources.add('wiki_history');
      const filterTags = new Set((input.tags ?? []).map((t) => t.toLowerCase()));
      const hitsByCoord = new Map<string, ProjectContextLocateHit>();
      let totalSourcesChecked = 0;

      const addHit = (hit: ProjectContextLocateHit) => {
        if (filterTags.size > 0 && !hit.tags.some((t) => filterTags.has(t.toLowerCase()))) return;
        const prev = hitsByCoord.get(hit.coordinate);
        if (!prev || hit.score > prev.score) hitsByCoord.set(hit.coordinate, hit);
      };

      const makeExcerpt = (text: string): string => {
        const clean = text.replace(/\r\n/g, '\n');
        if (!qLower) return clean.slice(0, 200);
        const idx = clean.toLowerCase().indexOf(qLower);
        if (idx < 0) return clean.slice(0, 200);
        const start = Math.max(0, idx - 60);
        return (start > 0 ? '…' : '') + clean.slice(start, start + 220) + (start + 220 < clean.length ? '…' : '');
      };

      // 1. Wiki pages (either Time-Travel asOfSnapshotId or Live latest with FTS + 1-hop [[link]] expansion)
      if (enabledSources.has('wiki')) {
        totalSourcesChecked += 1;
        if (input.asOfSnapshotId) {
          const snap = await slice.contextSnapshotGet(ctx, { snapshotId: input.asOfSnapshotId });
          if (snap.projectId !== projectId) {
            throw new RakkoError('NOT_FOUND', `Context snapshot "${input.asOfSnapshotId}" not found in project`, {
              traceId: ctx.traceId,
            });
          }
          for (const [pagePath, ver] of Object.entries(snap.wikiManifest)) {
            const rev = repository.getWikiRevision(ctx.workspaceId, projectId, pagePath, ver);
            if (!rev) continue;
            const hay = `${rev.path} ${rev.title} ${rev.summary} ${rev.tags.join(' ')} ${rev.content}`.toLowerCase();
            if (qLower && !hay.includes(qLower)) continue;
            let score = 4;
            if (rev.path.toLowerCase().includes(qLower) || rev.title.toLowerCase().includes(qLower)) score += 4;
            addHit({
              source: 'wiki',
              coordinate: `wiki://${rev.path}@v${rev.version}`,
              title: rev.title,
              path: rev.path,
              version: rev.version,
              snippet: makeExcerpt(rev.content),
              score,
              tags: rev.tags,
              ...(rev.sourceRunId ? { sourceRunId: rev.sourceRunId } : {}),
              ...(rev.sourceNodeId ? { sourceNodeId: rev.sourceNodeId } : {}),
              updatedAtMs: rev.createdAtMs,
            });
          }
        } else {
          const allPages = repository.listWikiPages(ctx.workspaceId, projectId);
          const pageByLowerPath = new Map(allPages.map((p) => [p.path.toLowerCase(), p]));
          const matchedPages: Array<{ page: WikiPageRecord; score: number; snippet: string }> = [];

          if (q) {
            const ftsHits = repository.searchWikiPages(ctx.workspaceId, projectId, q, limit * 2);
            const seenIds = new Set<string>();
            for (const fh of ftsHits) {
              const p = pageByLowerPath.get(fh.path.toLowerCase());
              if (!p) continue;
              seenIds.add(p.id);
              let score = 4.5 + Math.max(0, 2 - Math.abs(fh.rank) * 0.1);
              if (p.path.toLowerCase().includes(qLower)) score += 3.5;
              if (p.title.toLowerCase().includes(qLower)) score += 3.0;
              if (p.tags.some((t) => t.toLowerCase().includes(qLower))) score += 2.5;
              matchedPages.push({ page: p, score, snippet: fh.snippet || makeExcerpt(p.content) });
            }
            for (const p of allPages) {
              if (seenIds.has(p.id)) continue;
              if (p.tags.some((t) => t.toLowerCase().includes(qLower)) || p.path.toLowerCase().includes(qLower)) {
                matchedPages.push({ page: p, score: 5.5, snippet: makeExcerpt(p.content) });
              }
            }
          } else {
            for (const p of allPages.slice(0, limit)) {
              matchedPages.push({ page: p, score: 3, snippet: p.summary || p.content.slice(0, 180) });
            }
          }

          matchedPages.sort((a, b) => b.score - a.score);
          for (const m of matchedPages) {
            addHit({
              source: 'wiki',
              coordinate: `wiki://${m.page.path}@v${m.page.version}`,
              title: m.page.title,
              path: m.page.path,
              version: m.page.version,
              snippet: m.snippet,
              score: m.score,
              tags: m.page.tags,
              updatedAtMs: m.page.updatedAtMs,
            });
          }

          // 1-hop [[wikilink]] outbound + inbound backlink neighbor expansion for top 3 hits
          if (input.expandLinks !== false) {
            const backlinksByTarget = new Map<string, WikiPageRecord[]>();
            for (const p of allPages) {
              for (const link of p.links) {
                const targetLower = resolveWikiLinkToPath(link).toLowerCase();
                const list = backlinksByTarget.get(targetLower) ?? [];
                list.push(p);
                backlinksByTarget.set(targetLower, list);
              }
            }
            for (const top of matchedPages.slice(0, 3)) {
              for (const link of top.page.links) {
                const targetPath = resolveWikiLinkToPath(link).toLowerCase();
                const neighbor = pageByLowerPath.get(targetPath);
                if (!neighbor || neighbor.id === top.page.id) continue;
                addHit({
                  source: 'wiki',
                  coordinate: `wiki://${neighbor.path}@v${neighbor.version}`,
                  title: neighbor.title,
                  path: neighbor.path,
                  version: neighbor.version,
                  snippet: neighbor.summary || neighbor.content.slice(0, 180),
                  score: Math.max(1.5, top.score - 2.2),
                  tags: neighbor.tags,
                  viaLinkFrom: top.page.path,
                  viaRelation: 'outbound_link',
                  updatedAtMs: neighbor.updatedAtMs,
                });
              }
              const backlinks = backlinksByTarget.get(top.page.path.toLowerCase()) ?? [];
              for (const bl of backlinks) {
                const blLower = bl.path.toLowerCase();
                if (
                  bl.id === top.page.id ||
                  blLower === 'wiki/index.md' ||
                  blLower === 'wiki/log.md' ||
                  blLower === 'schema.md'
                ) {
                  continue;
                }
                addHit({
                  source: 'wiki',
                  coordinate: `wiki://${bl.path}@v${bl.version}`,
                  title: bl.title,
                  path: bl.path,
                  version: bl.version,
                  snippet: bl.summary || bl.content.slice(0, 180),
                  score: Math.max(1.4, top.score - 2.4),
                  tags: bl.tags,
                  viaLinkFrom: top.page.path,
                  viaRelation: 'backlink',
                  updatedAtMs: bl.updatedAtMs,
                });
              }
            }
          }
        }
      }

      // 2. Historical Wiki Revisions (optional deep Time-Travel search across superseded versions)
      if (enabledSources.has('wiki_history') && q) {
        totalSourcesChecked += 1;
        const revMatches = repository.searchWikiRevisions(ctx.workspaceId, projectId, q, limit);
        for (const rev of revMatches) {
          const coord = `wiki://${rev.path}@v${rev.version}`;
          if (hitsByCoord.has(coord)) continue;
          addHit({
            source: 'wiki_history',
            coordinate: coord,
            title: `${rev.title} (历史 v${rev.version})`,
            path: rev.path,
            version: rev.version,
            snippet: makeExcerpt(rev.content),
            score: 2.4,
            tags: rev.tags,
            ...(rev.sourceRunId ? { sourceRunId: rev.sourceRunId } : {}),
            ...(rev.sourceNodeId ? { sourceNodeId: rev.sourceNodeId } : {}),
            updatedAtMs: rev.createdAtMs,
          });
        }
      }

      // 3. Raw Project Assets (asset:// URIs with sourceRunId/sourceNodeId lineage)
      if (enabledSources.has('asset')) {
        totalSourcesChecked += 1;
        const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 100 });
        for (const a of assets) {
          const textBody = a.inlineText ?? '';
          const hay = `${a.name} ${a.uri} ${a.tags.join(' ')} ${a.sourceRunId ?? ''} ${a.sourceNodeId ?? ''} ${textBody.slice(0, 2000)}`.toLowerCase();
          if (qLower && !hay.includes(qLower)) continue;
          let score = 3.2;
          if (qLower && a.name.toLowerCase().includes(qLower)) score += 3.0;
          addHit({
            source: 'asset',
            coordinate: a.uri,
            title: `raw/${a.name}`,
            path: `raw/${a.name}`,
            snippet: textBody ? makeExcerpt(textBody) : `${a.kind} · ${a.mimeType} (${a.sizeBytes} bytes)`,
            score,
            tags: a.tags,
            ...(a.sourceRunId ? { sourceRunId: a.sourceRunId } : {}),
            ...(a.sourceNodeId ? { sourceNodeId: a.sourceNodeId } : {}),
            updatedAtMs: a.updatedAtMs,
          });
        }
      }

      // 4. Project Context Timeline (WorkLedgers, Handovers, Rework Lessons, Notes)
      if (enabledSources.has('context_timeline')) {
        totalSourcesChecked += 1;
        const entries = q
          ? repository.searchProjectContextEntries(ctx.workspaceId, projectId, q, limit)
          : repository.listProjectContextEntries(ctx.workspaceId, projectId, limit);
        for (const c of entries) {
          addHit({
            source: 'context_timeline',
            coordinate: `ctx://${c.id}`,
            title: `[${c.kind}] ${c.title}`,
            snippet: makeExcerpt(c.summary),
            score: 3.0,
            tags: [c.kind],
            ...(c.sourceRunId ? { sourceRunId: c.sourceRunId } : {}),
            ...(c.sourceNodeId ? { sourceNodeId: c.sourceNodeId } : {}),
            updatedAtMs: c.updatedAtMs,
          });
        }
      }

      const hits = [...hitsByCoord.values()]
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.updatedAtMs - a.updatedAtMs))
        .slice(0, limit);

      return {
        projectId,
        query: q,
        ...(input.asOfSnapshotId ? { asOfSnapshotId: input.asOfSnapshotId } : {}),
        hits,
        totalSourcesChecked,
      };
    },

    async resolveNodeContextBlock(ctx, input) {
      const projectId = input.projectId.trim();
      if (projectId) assertVaultAccess(ctx, projectId, 'read');
      const maxChars = Math.max(1200, (input.maxContextTokens ?? 6000) * 4);
      const summaryFallback = input.summaryFallback !== false;
      const expandLinksHops = input.expandLinksHops ?? 1;
      const snap = input.contextSnapshotId
        ? repository.getContextSnapshot(ctx.workspaceId, input.contextSnapshotId)
        : undefined;
      const pinnedPaths = [...new Set(input.pinnedWikiPaths.map((p) => normalizeWikiPath(p)))];
      const pinnedLower = new Set(pinnedPaths.map((p) => p.toLowerCase()));
      const readPaths = [...new Set(input.readWikiPaths.map((p) => normalizeWikiPath(p)))].filter(
        (p) => !pinnedLower.has(p.toLowerCase()),
      );
      const blocks: string[] = [];
      let usedChars = 0;

      const svc = deps.getService();
      const loadPage = async (wp: string): Promise<WikiPageRecord | null> => {
        const pinnedVer = snap?.wikiManifest[wp];
        return pinnedVer !== undefined
          ? svc.wikiRead(ctx, { projectId, path: wp, version: pinnedVer }).catch(() => null)
          : svc.wikiRead(ctx, { projectId, path: wp }).catch(() => null);
      };

      const formatCompactSummaryBlock = (page: WikiPageRecord): string => {
        const headings = page.content
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^#{2,3}\s+/.test(l))
          .slice(0, 6)
          .map((l) => l.replace(/^#+\s*/, ''))
          .join(' · ');
        const oneLine = (page.summary || inferWikiSummary(page.content)).slice(0, 260);
        return [
          `### ${page.path}@v${page.version} (${page.title}) [Summary Mode — call wiki_read("${page.path}") for full text]`,
          `- Summary: ${oneLine}`,
          ...(headings ? [`- Sections: ${headings}`] : []),
          ...(page.links.length > 0 ? [`- Links: ${page.links.slice(0, 8).map((l) => `[[${l}]]`).join(', ')}`] : []),
        ].join('\n');
      };

      const loadedSeedPages: WikiPageRecord[] = [];

      // Tier 0: Pinned pages (always injected in full first)
      for (const wp of pinnedPaths) {
        const page = await loadPage(wp);
        if (!page) continue;
        loadedSeedPages.push(page);
        const block = `### ${page.path}@v${page.version} (${page.title}) [Pinned]\n${page.content.trim()}`;
        blocks.push(block);
        usedChars += block.length + 2;
      }

      // Tier 1: Read pages (full if within soft budget, else graceful summary fallback)
      const reserveForNeighbors = expandLinksHops > 0 ? Math.min(1800, Math.floor(maxChars * 0.22)) : 0;
      const softReadCap = Math.max(800, maxChars - reserveForNeighbors);
      for (const wp of readPaths) {
        const page = await loadPage(wp);
        if (!page) continue;
        loadedSeedPages.push(page);
        const fullBlock = `### ${page.path}@v${page.version} (${page.title})\n${page.content.trim()}`;
        if (!summaryFallback || usedChars + fullBlock.length <= softReadCap) {
          blocks.push(fullBlock);
          usedChars += fullBlock.length + 2;
        } else {
          const compact = formatCompactSummaryBlock(page);
          blocks.push(compact);
          usedChars += compact.length + 2;
        }
      }

      // Tier 2: 1-hop outbound + backlink neighbor summaries (Graph-RAG Lite)
      if (expandLinksHops > 0 && loadedSeedPages.length > 0 && usedChars < maxChars - 240) {
        const allPages = repository.listWikiPages(ctx.workspaceId, projectId);
        const pageByLower = new Map(allPages.map((p) => [p.path.toLowerCase(), p]));
        const backlinksByTarget = new Map<string, WikiPageRecord[]>();
        for (const p of allPages) {
          for (const link of p.links) {
            const targetLower = resolveWikiLinkToPath(link).toLowerCase();
            const list = backlinksByTarget.get(targetLower) ?? [];
            list.push(p);
            backlinksByTarget.set(targetLower, list);
          }
        }
        const seedLower = new Set(loadedSeedPages.map((p) => p.path.toLowerCase()));
        const isMetaPage = (lower: string) =>
          lower === 'wiki/index.md' || lower === 'wiki/log.md' || lower === 'schema.md';
        const neighborLines: string[] = [];
        const seenNeighbor = new Set<string>();
        for (const seed of loadedSeedPages) {
          for (const link of seed.links) {
            const targetLower = resolveWikiLinkToPath(link).toLowerCase();
            if (seedLower.has(targetLower) || seenNeighbor.has(targetLower) || isMetaPage(targetLower)) continue;
            const nbr = pageByLower.get(targetLower);
            if (!nbr) continue;
            seenNeighbor.add(targetLower);
            const sum = (nbr.summary || inferWikiSummary(nbr.content)).slice(0, 160);
            neighborLines.push(`- \`${nbr.path}@v${nbr.version}\` (${nbr.title}) [→ linked from \`${seed.path}\`]: ${sum}`);
          }
          for (const bl of backlinksByTarget.get(seed.path.toLowerCase()) ?? []) {
            const blLower = bl.path.toLowerCase();
            if (seedLower.has(blLower) || seenNeighbor.has(blLower) || isMetaPage(blLower)) continue;
            seenNeighbor.add(blLower);
            const sum = (bl.summary || inferWikiSummary(bl.content)).slice(0, 160);
            neighborLines.push(`- \`${bl.path}@v${bl.version}\` (${bl.title}) [← backlink to \`${seed.path}\`]: ${sum}`);
          }
        }
        if (neighborLines.length > 0) {
          const block = [
            '### 1-Hop Linked Context Summaries (call wiki_read / wiki_neighbors to drill down)',
            ...neighborLines.slice(0, 10),
          ].join('\n');
          blocks.push(block);
          usedChars += block.length + 2;
        }
      }

      if (input.injectReworkLessons) {
        const reworkLines: string[] = [];
        const lessonsPage = await svc
          .wikiRead(ctx, { projectId, path: 'wiki/lessons/rework-log.md' })
          .catch(() => null);
        if (lessonsPage && lessonsPage.content.includes('- ')) {
          const bullets = lessonsPage.content
            .split('\n')
            .filter((line) => line.trim().startsWith('- '))
            .slice(-5);
          reworkLines.push(...bullets);
        }
        const recent = repository.listProjectContextEntries(ctx.workspaceId, projectId, 12);
        const lessons = recent
          .filter((e) => /rework|打回|返工|lesson|教训/i.test(`${e.title} ${e.summary}`))
          .slice(0, 3);
        for (const l of lessons) {
          reworkLines.push(`- ${l.title}: ${l.summary.slice(0, 260)}`);
        }
        if (reworkLines.length > 0) {
          blocks.push(['### Prior Rework Lessons', ...reworkLines.slice(-6)].join('\n'));
        }
      }

      if (input.externalWikiRefs && input.externalWikiRefs.length > 0) {
        const ext = await svc.wikiReadCrossProject(ctx, {
          refs: input.externalWikiRefs,
          maxChars: Math.max(1200, Math.floor(maxChars * 0.45)),
        });
        if (ext.promptBlock) {
          blocks.push(ext.promptBlock);
        }
      }

      if (blocks.length === 0) return '';
      const header = snap
        ? `[Targeted Project Context · Pinned Snapshot ${snap.id} (${snap.label})]`
        : '[Targeted Project Context · Live Latest]';
      let combined = `${header}\n${blocks.join('\n\n')}`;
      if (combined.length > maxChars) {
        combined = `${combined.slice(0, maxChars)}\n…(context trimmed to token budget; use project_context_locate/wiki_neighbors/wiki_read for full details)`;
      }
      return combined;
    },

    async wikiGetGraphSnapshot(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const lint = await deps.getService().wikiLint(ctx, { projectId });
      const lintByPath = new Map<string, WikiLintIssue['kind']>();
      for (const issue of lint.issues) {
        const key = issue.pagePath.toLowerCase();
        if (!lintByPath.has(key)) lintByPath.set(key, issue.kind);
      }

      const nodes: WikiGraphNode[] = [];
      const edges: WikiGraphEdge[] = [];
      const pageByLower = new Map(pages.map((p) => [p.path.toLowerCase(), p]));
      const assetByUri = new Map(assets.map((a) => [a.uri, a]));
      const referencedAssets = new Set<string>();

      for (const p of pages) {
        for (const uri of p.sourceAssetUris) referencedAssets.add(uri);
        const issue = lintByPath.get(p.path.toLowerCase());
        nodes.push({
          id: `wiki:${p.path}`,
          kind: 'wiki_page',
          label: p.title,
          path: p.path,
          summary: p.summary,
          section: classifyWikiSection(p.path),
          version: p.version,
          ...(p.updatedByTeammate ? { teammateSlug: p.updatedByTeammate } : {}),
          ...(issue ? { lintIssue: issue } : {}),
          updatedAtMs: p.updatedAtMs,
        });
      }

      for (const a of assets) {
        const uncompiled = !referencedAssets.has(a.uri);
        nodes.push({
          id: `raw:${a.uri}`,
          kind: 'raw_asset',
          label: a.name,
          path: `raw/${a.name}`,
          summary: a.inlineText
            ? a.inlineText.replace(/\s+/g, ' ').trim().slice(0, 140)
            : `${a.kind} · ${a.mimeType} (${a.sizeBytes} B)`,
          assetUri: a.uri,
          ...(uncompiled ? { lintIssue: 'unreferenced_asset' as const } : {}),
          updatedAtMs: a.updatedAtMs,
        });
      }

      const seenEdge = new Set<string>();
      const pushEdge = (edge: WikiGraphEdge) => {
        if (seenEdge.has(edge.id)) return;
        seenEdge.add(edge.id);
        edges.push(edge);
      };

      for (const p of pages) {
        const pageNodeId = `wiki:${p.path}`;
        for (const uri of p.sourceAssetUris) {
          if (assetByUri.has(uri)) {
            pushEdge({
              id: `compiled:${uri}->${p.path}`,
              source: `raw:${uri}`,
              target: pageNodeId,
              kind: 'compiled_from',
              label: '编译',
            });
          }
        }
        for (const link of p.links) {
          const target = pageByLower.get(resolveWikiLinkToPath(link).toLowerCase());
          if (!target || target.id === p.id) continue;
          pushEdge({
            id: `link:${p.path}->${target.path}`,
            source: pageNodeId,
            target: `wiki:${target.path}`,
            kind: 'wikilink',
            label: '引用',
          });
        }
      }

      return {
        projectId,
        nodes,
        edges,
        lintCount: lint.issues.length,
        generatedAtMs: getNowMs(),
      };
    },

    async wikiGetNeighbors(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      const depth: 1 | 2 = input.depth === 2 ? 2 : 1;
      const includeBacklinks = input.includeBacklinks !== false;
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const pageByLower = new Map(pages.map((p) => [p.path.toLowerCase(), p]));
      const assetByUri = new Map(assets.map((a) => [a.uri, a]));

      const rawTarget = input.path.trim();
      // Support querying either a wiki page path OR a raw asset:// URI
      if (rawTarget.startsWith('asset://')) {
        const asset = assetByUri.get(rawTarget);
        const compiled: WikiNeighborEntry[] = pages
          .filter((p) => p.sourceAssetUris.includes(rawTarget))
          .map((p) => ({
            path: p.path,
            title: p.title,
            summary: p.summary,
            version: p.version,
            relation: 'compiled_target',
            depth: 1,
          }));
        return {
          projectId,
          targetPath: asset ? `raw/${asset.name}` : rawTarget,
          ...(asset ? { targetTitle: asset.name } : {}),
          targetSummary: asset
            ? asset.inlineText?.replace(/\s+/g, ' ').trim().slice(0, 180) || `${asset.kind} · ${asset.mimeType}`
            : '',
          depth,
          outbound: compiled,
          backlinks: [],
          rawSources: [],
        };
      }

      const targetPath = normalizeWikiPath(rawTarget);
      const targetLower = targetPath.toLowerCase();
      const targetPage = pageByLower.get(targetLower);
      if (!targetPage) {
        throw new RakkoError('NOT_FOUND', `Wiki page "${targetPath}" not found in project "${projectId}"`, {
          traceId: ctx.traceId,
        });
      }

      const backlinksByTarget = new Map<string, WikiPageRecord[]>();
      for (const p of pages) {
        for (const link of p.links) {
          const resolved = resolveWikiLinkToPath(link).toLowerCase();
          const list = backlinksByTarget.get(resolved) ?? [];
          list.push(p);
          backlinksByTarget.set(resolved, list);
        }
      }

      const outbound: WikiNeighborEntry[] = [];
      const backlinks: WikiNeighborEntry[] = [];
      const rawSources: WikiNeighborEntry[] = [];
      const seenOut = new Set<string>([targetLower]);
      const seenBack = new Set<string>([targetLower]);

      for (const uri of targetPage.sourceAssetUris) {
        const a = assetByUri.get(uri);
        rawSources.push({
          path: a ? `raw/${a.name}` : uri,
          title: a?.name ?? uri,
          summary: a?.inlineText?.replace(/\s+/g, ' ').trim().slice(0, 160) || `${a?.kind ?? 'asset'} (${uri})`,
          relation: 'raw_source',
          depth: 1,
          assetUri: uri,
        });
      }

      const hop1OutPages: WikiPageRecord[] = [];
      for (const link of targetPage.links) {
        const nextLower = resolveWikiLinkToPath(link).toLowerCase();
        if (seenOut.has(nextLower)) continue;
        const nextPage = pageByLower.get(nextLower);
        if (!nextPage) continue;
        seenOut.add(nextLower);
        hop1OutPages.push(nextPage);
        outbound.push({
          path: nextPage.path,
          title: nextPage.title,
          summary: nextPage.summary,
          version: nextPage.version,
          relation: 'outbound_link',
          depth: 1,
        });
      }

      const hop1BackPages: WikiPageRecord[] = [];
      if (includeBacklinks) {
        for (const bl of backlinksByTarget.get(targetLower) ?? []) {
          const blLower = bl.path.toLowerCase();
          if (seenBack.has(blLower)) continue;
          seenBack.add(blLower);
          hop1BackPages.push(bl);
          backlinks.push({
            path: bl.path,
            title: bl.title,
            summary: bl.summary,
            version: bl.version,
            relation: 'backlink',
            depth: 1,
          });
        }
      }

      if (depth === 2) {
        for (const p1 of hop1OutPages) {
          for (const link of p1.links) {
            const nextLower = resolveWikiLinkToPath(link).toLowerCase();
            if (seenOut.has(nextLower)) continue;
            const nextPage = pageByLower.get(nextLower);
            if (!nextPage) continue;
            seenOut.add(nextLower);
            outbound.push({
              path: nextPage.path,
              title: nextPage.title,
              summary: nextPage.summary,
              version: nextPage.version,
              relation: 'outbound_link',
              depth: 2,
              viaPath: p1.path,
            });
          }
        }
        if (includeBacklinks) {
          for (const b1 of hop1BackPages) {
            for (const bl of backlinksByTarget.get(b1.path.toLowerCase()) ?? []) {
              const blLower = bl.path.toLowerCase();
              if (seenBack.has(blLower)) continue;
              seenBack.add(blLower);
              backlinks.push({
                path: bl.path,
                title: bl.title,
                summary: bl.summary,
                version: bl.version,
                relation: 'backlink',
                depth: 2,
                viaPath: b1.path,
              });
            }
          }
        }
      }

      return {
        projectId,
        targetPath: targetPage.path,
        targetTitle: targetPage.title,
        targetSummary: targetPage.summary,
        depth,
        outbound,
        backlinks,
        rawSources,
      };
    },

    async listWikiRevisionsForRun(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      return repository.listWikiRevisionsByRun(ctx.workspaceId, projectId, input.runId);
    },
  };

  return slice;
}
