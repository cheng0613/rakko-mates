import { RakkoError, type KbOwnerKind, type ProjectAssetRecord } from '@rakko/contracts';
import type { StoredProjectAsset } from '../db/repository.js';
import {
  MAX_PROJECT_ASSET_BYTES,
  buildUntrustedKbPromptBlock,
  chunkTextDocument,
  inferAssetKind,
  isIndexableTextAsset,
  parseAssetUri,
  readBlobIfExists,
  removeBlobIfExists,
  sha256Buffer,
  writeDedupedBlob,
} from '../kb-assets.js';
import { normalizeMemorySlug } from '../memory.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type AssetsKbContextSlice = Pick<
  KnowledgeMemoryService,
  | 'assetPut'
  | 'assetGet'
  | 'assetList'
  | 'assetDelete'
  | 'kbCreate'
  | 'kbList'
  | 'kbUploadDoc'
  | 'kbListDocs'
  | 'kbDeleteDoc'
  | 'kbSearch'
  | 'contextArchive'
  | 'contextList'
  | 'contextSearch'
>;

function stripAssetStorage(asset: StoredProjectAsset): ProjectAssetRecord {
  const { blobPath: _b, inlineText: _t, inlineBase64: _d, ...pub } = asset;
  return pub;
}

export function createAssetsKbContextDomain(deps: KmDomainDeps): AssetsKbContextSlice {
  const { repository, assetsRootDir, getNowMs, assertVaultAccess } = deps;

  return {
    // --- B0-02 Project Assets ---

    async assetPut(ctx, input) {
      const projectId = input.projectId.trim();
      const name = input.name.trim();
      if (!projectId || !name) {
        throw new RakkoError('INVALID_PARAMS', 'projectId and asset name are required', { traceId: ctx.traceId });
      }
      assertVaultAccess(ctx, projectId, 'write');
      if (input.textContent === undefined && input.dataBase64 === undefined) {
        throw new RakkoError('INVALID_PARAMS', 'Either textContent or dataBase64 must be provided', {
          traceId: ctx.traceId,
        });
      }

      let rawBuf: Buffer;
      let decodedText: string | undefined;
      if (input.textContent !== undefined) {
        decodedText = input.textContent;
        rawBuf = Buffer.from(input.textContent, 'utf8');
      } else {
        const cleaned = input.dataBase64!.replace(/^data:[^;]+;base64,/, '');
        rawBuf = Buffer.from(cleaned, 'base64');
      }

      if (rawBuf.length > MAX_PROJECT_ASSET_BYTES) {
        throw new RakkoError(
          'INVALID_PARAMS',
          `Asset size (${rawBuf.length} bytes) exceeds 10MB limit (${MAX_PROJECT_ASSET_BYTES} bytes)`,
          { traceId: ctx.traceId },
        );
      }

      const mimeType = (input.mimeType ?? (decodedText !== undefined ? 'text/markdown' : 'application/octet-stream')).trim();
      const kind = inferAssetKind(name, mimeType, input.kind);
      const sha256 = sha256Buffer(rawBuf);
      const isText = decodedText !== undefined || isIndexableTextAsset(name, mimeType);
      if (decodedText === undefined && isText) {
        decodedText = rawBuf.toString('utf8');
      }

      const shouldIndex =
        Boolean(input.indexInKb ?? (kind === 'document' && isText)) && isText && Boolean(decodedText?.trim());
      const blobPath = assetsRootDir ? writeDedupedBlob(assetsRootDir, sha256, rawBuf) : undefined;
      const nowMs = getNowMs();

      const stored = repository.insertProjectAsset({
        workspaceId: ctx.workspaceId,
        projectId,
        name,
        kind,
        mimeType,
        sizeBytes: rawBuf.length,
        sha256,
        ...(blobPath ? { blobPath } : {}),
        ...(decodedText !== undefined ? { inlineText: decodedText.slice(0, 65_536) } : {}),
        ...(!blobPath && decodedText === undefined ? { inlineBase64: rawBuf.toString('base64') } : {}),
        textIndexed: shouldIndex,
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        nowMs,
      });

      if (shouldIndex && decodedText) {
        const kb = repository.upsertKnowledgeBase({
          workspaceId: ctx.workspaceId,
          ownerKind: 'project',
          ownerId: projectId,
          slug: 'default',
          title: '项目知识库',
          description: '项目文档、代码规范与可检索资产',
          nowMs,
        });
        const chunks = chunkTextDocument(decodedText);
        if (chunks.length > 0) {
          repository.upsertKbDocumentHotUpdate({
            kbId: kb.id,
            workspaceId: ctx.workspaceId,
            sourceName: name,
            mimeType,
            sha256,
            sizeBytes: rawBuf.length,
            assetId: stored.id,
            chunks,
            nowMs,
          });
        }
      }

      return stripAssetStorage(stored);
    },

    async assetGet(ctx, input) {
      const parsed = parseAssetUri(input.uriOrId);
      const stored = repository.getProjectAssetById(parsed.assetId);
      if (!stored || stored.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Project asset "${input.uriOrId}" not found`, { traceId: ctx.traceId });
      }
      if (parsed.projectId && stored.projectId !== parsed.projectId) {
        throw new RakkoError('NOT_FOUND', `Asset URI project mismatch for "${input.uriOrId}"`, {
          traceId: ctx.traceId,
        });
      }
      assertVaultAccess(ctx, stored.projectId, 'read');
      const asset = stripAssetStorage(stored);
      if (input.includeContent === false) {
        return { asset };
      }

      const isText = isIndexableTextAsset(stored.name, stored.mimeType);
      const diskBuf = readBlobIfExists(stored.blobPath);
      if (diskBuf) {
        return isText
          ? { asset, textContent: diskBuf.toString('utf8') }
          : { asset, dataBase64: diskBuf.toString('base64') };
      }
      return {
        asset,
        ...(stored.inlineText !== undefined ? { textContent: stored.inlineText } : {}),
        ...(stored.inlineBase64 !== undefined ? { dataBase64: stored.inlineBase64 } : {}),
      };
    },

    async assetList(ctx, input) {
      assertVaultAccess(ctx, input.projectId.trim(), 'read');
      return repository
        .listProjectAssets(ctx.workspaceId, input.projectId, {
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .map(stripAssetStorage);
    },

    async assetDelete(ctx, input) {
      const existing = repository.getProjectAssetById(input.assetId);
      if (existing && existing.workspaceId === ctx.workspaceId) {
        assertVaultAccess(ctx, existing.projectId, 'write');
      }
      const res = repository.deleteProjectAsset(ctx.workspaceId, input.assetId);
      if (res.orphanBlobPath) {
        removeBlobIfExists(res.orphanBlobPath);
      }
      return { deleted: res.deleted };
    },

    // --- B0-02 Lightweight Knowledge Base (KM-03 / SEC-08) ---

    async kbCreate(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      return repository.upsertKnowledgeBase({
        workspaceId: ctx.workspaceId,
        ownerKind: input.ownerKind,
        ownerId: input.ownerId.trim(),
        slug,
        title: input.title.trim() || slug,
        ...(input.description !== undefined ? { description: input.description } : {}),
        nowMs: getNowMs(),
      });
    },

    async kbList(ctx, input) {
      return repository.listKnowledgeBases(ctx.workspaceId, input);
    },

    async kbUploadDoc(ctx, input) {
      const sourceName = input.sourceName.trim();
      const content = input.content.replace(/\r\n/g, '\n');
      if (!sourceName || !content.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'sourceName and non-empty document content are required', {
          traceId: ctx.traceId,
        });
      }

      let kb = input.kbId ? repository.getKnowledgeBaseById(input.kbId) : null;
      if (kb && kb.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Knowledge base "${input.kbId}" not found`, { traceId: ctx.traceId });
      }
      if (!kb) {
        const ownerKind: KbOwnerKind = input.ownerKind ?? (input.ownerId ? 'project' : 'workspace');
        const ownerId = input.ownerId?.trim() || ctx.workspaceId;
        const kbSlug = normalizeMemorySlug(input.kbSlug ?? 'default');
        kb = repository.upsertKnowledgeBase({
          workspaceId: ctx.workspaceId,
          ownerKind,
          ownerId,
          slug: kbSlug,
          title: ownerKind === 'project' ? '项目知识库' : '工作区知识库',
          nowMs: getNowMs(),
        });
      }

      const buf = Buffer.from(content, 'utf8');
      const sha256 = sha256Buffer(buf);
      const chunks = chunkTextDocument(content);
      return repository.upsertKbDocumentHotUpdate({
        kbId: kb.id,
        workspaceId: ctx.workspaceId,
        sourceName,
        mimeType: input.mimeType ?? 'text/markdown',
        sha256,
        sizeBytes: buf.length,
        ...(input.assetId ? { assetId: input.assetId } : {}),
        chunks,
        nowMs: getNowMs(),
      });
    },

    async kbListDocs(ctx, input) {
      const kb = repository.getKnowledgeBaseById(input.kbId);
      if (!kb || kb.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Knowledge base "${input.kbId}" not found`, { traceId: ctx.traceId });
      }
      return repository.listKbDocuments(kb.id);
    },

    async kbDeleteDoc(ctx, input) {
      return { deleted: repository.deleteKbDocument(ctx.workspaceId, input.docId) };
    },

    async kbSearch(ctx, input) {
      let kbIds: string[] = [];
      if (input.kbId) {
        const kb = repository.getKnowledgeBaseById(input.kbId);
        if (kb && kb.workspaceId === ctx.workspaceId) kbIds = [kb.id];
      } else {
        const kbs = repository.listKnowledgeBases(ctx.workspaceId, {
          ...(input.ownerKind ? { ownerKind: input.ownerKind } : {}),
          ...(input.ownerId ? { ownerId: input.ownerId } : {}),
          ...(input.kbSlug ? { slug: normalizeMemorySlug(input.kbSlug) } : {}),
        });
        kbIds = kbs.map((k) => k.id);
      }

      const hits = repository.searchKbChunks(kbIds, input.query, input.limit ?? 8);
      return {
        hits,
        promptBlock: buildUntrustedKbPromptBlock(hits.map((h) => h.wrappedXml)),
      };
    },

    // --- B0-03 Project Context Timeline ---

    async contextArchive(ctx, input) {
      const projectId = input.projectId.trim();
      const title = input.title.trim();
      if (!projectId || !title) {
        throw new RakkoError('INVALID_PARAMS', 'projectId and title are required', { traceId: ctx.traceId });
      }
      assertVaultAccess(ctx, projectId, 'write');
      return repository.upsertProjectContextEntry({
        workspaceId: ctx.workspaceId,
        projectId,
        kind: input.kind,
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
        title,
        summary: input.summary.trim(),
        ...(input.filesTouched ? { filesTouched: input.filesTouched } : {}),
        ...(input.commandsRun ? { commandsRun: input.commandsRun } : {}),
        ...(input.assetUris ? { assetUris: input.assetUris } : {}),
        nowMs: getNowMs(),
      });
    },

    async contextList(ctx, input) {
      assertVaultAccess(ctx, input.projectId, 'read');
      return repository.listProjectContextEntries(ctx.workspaceId, input.projectId, input.limit ?? 30);
    },

    async contextSearch(ctx, input) {
      assertVaultAccess(ctx, input.projectId, 'read');
      return repository.searchProjectContextEntries(ctx.workspaceId, input.projectId, input.query, input.limit ?? 15);
    },
  };
}
