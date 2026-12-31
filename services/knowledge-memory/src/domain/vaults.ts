import {
  ID_PREFIXES,
  RakkoError,
  classifyWikiSection,
  createPrefixedId,
  type KnowledgeInboxItem,
  type KnowledgeVaultOrigin,
  type KnowledgeVaultScope,
} from '@rakko/contracts';
import { removeBlobIfExists } from '../kb-assets.js';
import { resolveWikiLinkToPath } from '../wiki-helpers.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type VaultsSlice = Pick<
  KnowledgeMemoryService,
  'vaultList' | 'vaultCreate' | 'vaultUpdate' | 'vaultDelete' | 'vaultInboxSummary'
>;

export function createVaultsDomain(deps: KmDomainDeps): VaultsSlice {
  const { repository, getNowMs, defaultPersonalVaultId, canReadVault, assertVaultAccess } = deps;

  return {
    async vaultList(ctx, input) {
      const now = getNowMs();
      const canUsePersonal =
        ctx.orcaRole !== 'worker' && (!ctx.channelOrigin || ctx.channelOrigin.verified);
      if (canUsePersonal && (!input?.scope || input.scope === 'personal')) {
        const defId = defaultPersonalVaultId(ctx.actorUserId);
        if (!repository.getKnowledgeVault(ctx.workspaceId, defId)) {
          repository.upsertKnowledgeVault({
            id: defId,
            workspaceId: ctx.workspaceId,
            scope: 'personal',
            title: '个人知识库',
            description: '仅本人可见的私密专题笔记与研究沉淀（Orca Worker 硬隔离）',
            storageOrigin: 'local',
            ownerUserId: ctx.actorUserId,
            pinned: true,
            readonly: false,
            nowMs: now,
          });
          await deps.getService().wikiEnsureIndex(ctx, { projectId: defId, projectName: '个人知识库' }).catch(() => {});
        }
      }

      const rawList = repository.listKnowledgeVaults(ctx.workspaceId, {
        ...(input?.scope ? { scope: input.scope } : {}),
        ...(input?.storageOrigin ? { storageOrigin: input.storageOrigin } : {}),
      });
      const stats = repository.listVaultWikiAndAssetStats(ctx.workspaceId);
      return rawList
        .filter((v) => canReadVault(ctx, v))
        .map((v) => {
          const st = stats.get(v.id);
          return {
            ...v,
            pageCount: st?.pageCount ?? 0,
            pendingRawCount: st?.pendingRawCount ?? 0,
          };
        });
    },

    async vaultCreate(ctx, input) {
      const title = input.title.trim();
      if (!title) throw new RakkoError('INVALID_PARAMS', 'Vault title is required', { traceId: ctx.traceId });
      if (input.scope === 'personal') {
        if (ctx.orcaRole === 'worker' || (ctx.channelOrigin && !ctx.channelOrigin.verified)) {
          throw new RakkoError('FORBIDDEN', 'Worker or unverified sessions cannot create personal vaults.', {
            traceId: ctx.traceId,
          });
        }
      }
      const now = getNowMs();
      const id =
        input.scope === 'project' && input.projectId?.trim()
          ? input.projectId.trim()
          : createPrefixedId(ID_PREFIXES.knowledgeVault, now);
      const created = repository.upsertKnowledgeVault({
        id,
        workspaceId: ctx.workspaceId,
        scope: input.scope,
        title,
        description: input.description?.trim() ?? '',
        storageOrigin: input.storageOrigin ?? (input.scope === 'team' ? 'cloud' : 'local'),
        ...(input.scope === 'personal' ? { ownerUserId: ctx.actorUserId } : {}),
        ...(input.projectId?.trim() ? { projectId: input.projectId.trim() } : {}),
        pinned: Boolean(input.pinned),
        readonly: Boolean(input.readonly),
        nowMs: now,
      });
      if (!created.readonly) {
        await deps.getService().wikiEnsureIndex(ctx, { projectId: created.id, projectName: created.title }).catch(() => {});
      }
      const stats = repository.listVaultWikiAndAssetStats(ctx.workspaceId, created.id).get(created.id);
      return {
        ...created,
        pageCount: stats?.pageCount ?? 0,
        pendingRawCount: stats?.pendingRawCount ?? 0,
      };
    },

    async vaultUpdate(ctx, input) {
      const vaultId = input.vaultId.trim();
      if (!vaultId) throw new RakkoError('INVALID_PARAMS', 'vaultId is required', { traceId: ctx.traceId });
      const existing = repository.getKnowledgeVault(ctx.workspaceId, vaultId);
      const now = getNowMs();
      if (!existing) {
        if (input.upsertProjectTitle?.trim()) {
          return repository.upsertKnowledgeVault({
            id: vaultId,
            workspaceId: ctx.workspaceId,
            scope: 'project',
            title: input.upsertProjectTitle.trim(),
            description: input.description?.trim() ?? '',
            storageOrigin: input.storageOrigin ?? 'local',
            projectId: vaultId,
            pinned: Boolean(input.pinned),
            readonly: Boolean(input.readonly),
            mountedProjectIds: input.mountedProjectIds ?? [],
            nowMs: now,
          });
        }
        throw new RakkoError('NOT_FOUND', `Knowledge vault "${vaultId}" not found`, { traceId: ctx.traceId });
      }
      // Allow toggling pin/mount metadata on readonly team vaults while still isolating personal vaults
      const metadataOnlyPatch =
        input.title === undefined &&
        input.description === undefined &&
        input.storageOrigin === undefined &&
        input.readonly === undefined;
      assertVaultAccess(ctx, vaultId, metadataOnlyPatch ? 'read' : 'write');
      return repository.upsertKnowledgeVault({
        id: existing.id,
        workspaceId: ctx.workspaceId,
        scope: existing.scope,
        title: input.title?.trim() || existing.title,
        description: input.description !== undefined ? input.description.trim() : existing.description,
        storageOrigin: input.storageOrigin ?? existing.storageOrigin,
        ...(existing.ownerUserId ? { ownerUserId: existing.ownerUserId } : {}),
        ...(existing.projectId ? { projectId: existing.projectId } : {}),
        pinned: input.pinned !== undefined ? input.pinned : existing.pinned,
        readonly: input.readonly !== undefined ? input.readonly : existing.readonly,
        mountedProjectIds: input.mountedProjectIds ?? existing.mountedProjectIds,
        nowMs: now,
      });
    },

    async vaultDelete(ctx, input) {
      const vaultId = input.vaultId.trim();
      const existing = repository.getKnowledgeVault(ctx.workspaceId, vaultId);
      if (!existing) return { deleted: false };
      assertVaultAccess(ctx, vaultId, 'write');
      if (existing.id === defaultPersonalVaultId(ctx.actorUserId)) {
        throw new RakkoError('FORBIDDEN', 'Default personal knowledge vault cannot be deleted.', {
          traceId: ctx.traceId,
        });
      }
      if (existing.scope === 'project') {
        throw new RakkoError(
          'FORBIDDEN',
          'Project knowledge vaults follow project lifecycle and cannot be deleted independently.',
          {
            traceId: ctx.traceId,
          },
        );
      }
      const del = repository.deleteKnowledgeVault(ctx.workspaceId, vaultId);
      for (const blobPath of del.orphanBlobPaths) {
        removeBlobIfExists(blobPath);
      }
      return { deleted: del.deleted };
    },

    async vaultInboxSummary(ctx, input) {
      const vaults = repository.listKnowledgeVaults(ctx.workspaceId);
      const vaultMap = new Map(vaults.map((v) => [v.id, v]));
      const knownMeta = new Map(
        (input?.knownProjects ?? []).map((p) => [
          p.id,
          { title: p.name, origin: p.storageOrigin ?? ('local' as KnowledgeVaultOrigin) },
        ]),
      );
      const candidateIds = new Set<string>([
        ...vaults.filter((v) => canReadVault(ctx, v)).map((v) => v.id),
        ...(input?.knownProjects ?? []).map((p) => p.id),
        ...repository
          .listDistinctKnowledgeProjectIds(ctx.workspaceId)
          .filter((pid) => canReadVault(ctx, vaultMap.get(pid), pid)),
      ]);

      const items: KnowledgeInboxItem[] = [];
      let uncompiledRawCount = 0;
      let lintIssueCount = 0;

      for (const vid of candidateIds) {
        const vRec = vaultMap.get(vid);
        if (!canReadVault(ctx, vRec, vid)) continue;
        const vaultTitle = vRec?.title || knownMeta.get(vid)?.title || vid;
        const vaultScope: KnowledgeVaultScope = vRec?.scope ?? 'project';
        const storageOrigin: KnowledgeVaultOrigin = vRec?.storageOrigin ?? knownMeta.get(vid)?.origin ?? 'local';

        const pages = repository.listWikiPages(ctx.workspaceId, vid);
        const assets = repository.listProjectAssets(ctx.workspaceId, vid, { limit: 150 });
        const referencedAssets = new Set<string>();
        const pageMap = new Map(pages.map((p) => [p.path.toLowerCase(), p]));
        const inbound = new Map<string, number>();

        for (const p of pages) {
          for (const u of p.sourceAssetUris) referencedAssets.add(u);
          for (const link of p.links) {
            const target = resolveWikiLinkToPath(link).toLowerCase();
            if (pageMap.has(target)) {
              inbound.set(target, (inbound.get(target) ?? 0) + 1);
            } else {
              lintIssueCount += 1;
              items.push({
                id: `broken:${vid}:${p.path}:${link}`,
                vaultId: vid,
                vaultTitle,
                vaultScope,
                storageOrigin,
                kind: 'broken_link',
                path: p.path,
                title: p.title,
                summary: `存在断链 [[${link}]]，目标页面尚未创建`,
                updatedAtMs: p.updatedAtMs,
              });
            }
          }
        }

        for (const a of assets) {
          if (!referencedAssets.has(a.uri)) {
            uncompiledRawCount += 1;
            items.push({
              id: `raw:${vid}:${a.id}`,
              vaultId: vid,
              vaultTitle,
              vaultScope,
              storageOrigin,
              kind: 'uncompiled_raw',
              path: `raw/${a.name}`,
              title: a.name,
              summary: `不可变原典（${Math.max(1, Math.round(a.sizeBytes / 1024))} KB），尚未 Ingest 编译至 wiki/sources/`,
              assetUri: a.uri,
              updatedAtMs: a.updatedAtMs,
            });
          }
        }

        for (const p of pages) {
          const sec = classifyWikiSection(p.path);
          if (sec === 'schema' || sec === 'navigation') continue;
          if (p.path === 'wiki/concepts/overview.md' || p.path === 'wiki/entities/workflows.md') continue;
          if ((inbound.get(p.path.toLowerCase()) ?? 0) === 0) {
            lintIssueCount += 1;
            items.push({
              id: `orphan:${vid}:${p.path}`,
              vaultId: vid,
              vaultTitle,
              vaultScope,
              storageOrigin,
              kind: 'orphan_page',
              path: p.path,
              title: p.title,
              summary: p.summary || '孤立页（暂无其他页面引用），建议归入 wiki/index.md 或挂载给 SOP 节点',
              updatedAtMs: p.updatedAtMs,
            });
          }
        }
      }

      items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      return {
        totalCount: items.length,
        uncompiledRawCount,
        lintIssueCount,
        items: items.slice(0, 80),
      };
    },
  };
}
