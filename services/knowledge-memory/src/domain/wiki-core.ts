import fs from 'node:fs';
import path from 'node:path';
import {
  RakkoError,
  type CrossProjectSearchHit,
  type WikiLintIssue,
  type WikiPageRecord,
} from '@rakko/contracts';
import {
  buildWikiPromptBlock,
  extractAssetUris,
  extractWikiLinks,
  inferWikiSummary,
  inferWikiTitle,
  isWikiPathAllowed,
  normalizeWikiPath,
  resolveWikiLinkToPath,
} from '../wiki-helpers.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type WikiCoreSlice = Pick<
  KnowledgeMemoryService,
  | 'wikiEnsureIndex'
  | 'wikiList'
  | 'wikiRead'
  | 'wikiWrite'
  | 'wikiDelete'
  | 'wikiSearch'
  | 'wikiLog'
  | 'wikiLint'
  | 'wikiGetPromptIndex'
  | 'wikiExportToDir'
  | 'wikiIngestRaw'
  | 'wikiSearchAcrossProjects'
  | 'wikiReadCrossProject'
  | 'wikiArchiveProject'
>;

function buildStarterSchemaContent(projTitle: string): string {
  return [
    `# ${projTitle} · LLM Wiki Schema (SCHEMA.md)`,
    '',
    '本知识库遵循主流 3 层 **LLM Wiki** 规范：',
    '1. **`raw/` 原典层（不可变）**：所有原始需求、会议纪要、对话记录、文档与图片只追加保存在 `raw/`（`asset://`），Agent 只读绝不修改。',
    '2. **`wiki/` 知识层（持续编译）**：维护互链 Markdown 页面，目录划分：`wiki/sources/`（原典摘要）、`wiki/concepts/`（需求/架构/规格）、`wiki/entities/`（模块/接口/伙伴）、`wiki/outputs/`（运行总结与归档）。',
    '3. **`index.md` 与 `log.md`**：查询前先读 `wiki/index.md` 再按需下钻；每次 Ingest / 更新同步登记目录并追加 `wiki/log.md`。',
    '',
    '## 标准三动作',
    '- **Ingest**：新资料进入 `raw/` 后编译摘要至 `wiki/sources/<slug>.md`（附 `asset://` 溯源），更新相关主题页及 `wiki/index.md`、`wiki/log.md`。',
    '- **Query**：先读 `wiki/index.md` 定位相关页面，再按需读正文或只读下钻 `raw/` 原典；有价值结论沉淀回 `wiki/`。',
    '- **Lint**：定期巡检未编译 `raw/` 原典、断链与孤立页。',
  ].join('\n');
}

export function createWikiCoreDomain(deps: KmDomainDeps): WikiCoreSlice {
  const { repository, getNowMs, fastSummarize, canReadVault, assertVaultAccess } = deps;

  const slice: WikiCoreSlice = {
    // --- B2.5 / B2.8: Mainstream 3-Layer Project LLM Wiki (SCHEMA.md + raw/ + wiki/) ---

    async wikiEnsureIndex(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) {
        throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      }
      assertVaultAccess(ctx, projectId, 'write');
      const existing = repository.getWikiPage(ctx.workspaceId, projectId, 'wiki/index.md');
      if (existing) {
        // Ensure SCHEMA.md exists for pre-B2.8 projects without overwriting existing content
        if (!repository.getWikiPage(ctx.workspaceId, projectId, 'SCHEMA.md')) {
          const now = getNowMs();
          const projTitle = input.projectName?.trim() || projectId;
          const schemaContent = buildStarterSchemaContent(projTitle);
          repository.upsertWikiPage({
            workspaceId: ctx.workspaceId,
            projectId,
            path: 'SCHEMA.md',
            title: 'SCHEMA.md · 知识库公约',
            summary: '主流 3 层 LLM Wiki 约定：raw/ 只读原典、wiki/ 互链知识页与 Ingest/Query/Lint 规则',
            content: schemaContent,
            links: extractWikiLinks(schemaContent),
            sourceAssetUris: [],
            tags: ['schema'],
            updatedBy: ctx.actorUserId,
            nowMs: now,
          });
        }
        return existing;
      }
      const now = getNowMs();
      const dateStr = new Date(now).toISOString().slice(0, 10);
      const projTitle = input.projectName?.trim() || projectId;
      const starterPages: Array<{ path: string; title: string; summary: string; tags: string[]; content: string }> = [
        {
          path: 'SCHEMA.md',
          title: 'SCHEMA.md · 知识库公约',
          summary: '主流 3 层 LLM Wiki 约定：raw/ 只读原典、wiki/ 互链知识页与 Ingest/Query/Lint 规则',
          tags: ['schema'],
          content: buildStarterSchemaContent(projTitle),
        },
        {
          path: 'wiki/index.md',
          title: `${projTitle} · 总目录 (index.md)`,
          summary: 'LLM Wiki 主目录：按 Sources / Concepts / Entities / Outputs 索引全项目页面',
          tags: ['index'],
          content: [
            `# ${projTitle} · LLM Wiki 总目录`,
            '',
            '遵循 [[SCHEMA]] 公约：查询前先读本目录按需下钻；原典资料保存在不可变 `raw/` 区，操作记录见 [[log]]。',
            '',
            '## Sources (原典摘要)',
            '*(投入 `raw/` 并执行 Ingest 编译后的原典摘要页将自动登记于此)*',
            '',
            '## Concepts (主题与规格)',
            '- [[concepts/overview]] — 项目背景、目标与核心约束',
            '- [[architecture]] — 系统架构设计与关键契约',
            '',
            '## Entities (实体与分工)',
            '- [[entities/workflows]] — 关联 SOP 流程与伙伴职责分工',
            '',
            '## Outputs (产出与归档)',
            '*(高价值问答结论、SOP 运行摘要与结项归档报告沉淀于此)*',
          ].join('\n'),
        },
        {
          path: 'wiki/log.md',
          title: '操作日志 (log.md)',
          summary: '只追加时间线日志：记录每次 Ingest / Query / Lint 与重要更新',
          tags: ['log'],
          content: [
            `# ${projTitle} · Wiki Log`,
            '',
            `## [${dateStr}] ingest | 初始化项目 LLM Wiki`,
            `- 创建标准 3 层结构：\`SCHEMA.md\`、\`wiki/index.md\`、\`wiki/log.md\` 与 \`raw/\` 原典区。`,
          ].join('\n'),
        },
        {
          path: 'wiki/concepts/overview.md',
          title: `${projTitle} · 项目概览`,
          summary: '项目背景、目标范围与核心约束',
          tags: ['concepts', 'overview'],
          content: [
            `# ${projTitle} · 项目概览`,
            '',
            '## 目标与背景',
            '- 待补充：在 `raw/` 投入原始需求后执行 Ingest，或通过对话 @伙伴 / @流程 自动完善。',
            '',
            '## 关键约束',
            '- 原始资料统一保留在只读 `raw/`，变更与结论沉淀至 `wiki/`。',
          ].join('\n'),
        },
        {
          path: 'wiki/entities/workflows.md',
          title: '关联 SOP 流程与伙伴分工',
          summary: '项目绑定的 SOP 流程独立 ID、伙伴边界与审批返工记录',
          tags: ['entities', 'workflows'],
          content: ['# 关联 SOP 流程与伙伴分工', '', '- 在此维护项目绑定的 SOP 流程、AI/真人伙伴职责与协作边界。'].join(
            '\n',
          ),
        },
      ];

      let indexPage: WikiPageRecord | undefined;
      for (const spec of starterPages) {
        const exists = repository.getWikiPage(ctx.workspaceId, projectId, spec.path);
        if (exists) {
          if (spec.path === 'wiki/index.md') indexPage = exists;
          continue;
        }
        const { page } = repository.upsertWikiPage({
          workspaceId: ctx.workspaceId,
          projectId,
          path: spec.path,
          title: spec.title,
          summary: spec.summary,
          content: spec.content,
          links: extractWikiLinks(spec.content),
          sourceAssetUris: extractAssetUris(spec.content),
          tags: spec.tags,
          updatedBy: ctx.actorUserId,
          nowMs: now,
        });
        if (spec.path === 'wiki/index.md') indexPage = page;
      }
      repository.appendWikiLog({
        workspaceId: ctx.workspaceId,
        projectId,
        action: 'create',
        pagePath: 'wiki/index.md',
        summary: `初始化项目「${projTitle}」主流 3 层 LLM Wiki (SCHEMA.md + wiki/ + raw/)`,
        actor: ctx.actorUserId,
        nowMs: now,
      });
      return indexPage!;
    },

    async wikiList(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      return repository.listWikiPages(ctx.workspaceId, projectId, input.prefix?.trim() || undefined);
    },

    async wikiRead(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'read');
      const pagePath = normalizeWikiPath(input.path);
      if (input.version !== undefined) {
        const rev = repository.getWikiRevision(ctx.workspaceId, projectId, pagePath, input.version);
        if (rev) {
          return {
            id: rev.pageId,
            workspaceId: rev.workspaceId,
            projectId: rev.projectId,
            path: rev.path,
            title: rev.title,
            summary: rev.summary,
            content: rev.content,
            links: rev.links,
            sourceAssetUris: rev.sourceAssetUris,
            tags: rev.tags,
            version: rev.version,
            updatedBy: rev.actor,
            ...(rev.teammateSlug ? { updatedByTeammate: rev.teammateSlug } : {}),
            createdAtMs: rev.createdAtMs,
            updatedAtMs: rev.createdAtMs,
          };
        }
        const cur = repository.getWikiPage(ctx.workspaceId, projectId, pagePath);
        if (cur && cur.version === input.version) return cur;
        throw new RakkoError('NOT_FOUND', `Wiki page "${pagePath}" v${input.version} not found`, {
          traceId: ctx.traceId,
        });
      }
      const page = repository.getWikiPage(ctx.workspaceId, projectId, pagePath);
      if (!page) {
        throw new RakkoError('NOT_FOUND', `Wiki page "${pagePath}" not found in project "${projectId}"`, {
          traceId: ctx.traceId,
        });
      }
      return page;
    },

    async wikiWrite(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'write');
      const pagePath = normalizeWikiPath(input.path);
      if (!isWikiPathAllowed(pagePath, input.allowedWritePaths)) {
        throw new RakkoError(
          'FORBIDDEN',
          `Teammate "${input.teammateSlug ?? ctx.actorUserId}" is not allowed to write wiki path "${pagePath}"`,
          { traceId: ctx.traceId },
        );
      }
      const content = input.content.replace(/\r\n/g, '\n');
      if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        throw new RakkoError('INVALID_PARAMS', 'Wiki page content exceeds 512KB limit', { traceId: ctx.traceId });
      }
      const now = getNowMs();
      const title = input.title?.trim() || inferWikiTitle(pagePath, content);
      const summary = input.summary?.trim() || inferWikiSummary(content);
      const links = extractWikiLinks(content);
      const sourceAssetUris = extractAssetUris(content);
      const { page, created } = repository.upsertWikiPage({
        workspaceId: ctx.workspaceId,
        projectId,
        path: pagePath,
        title,
        summary,
        content,
        links,
        sourceAssetUris,
        tags: input.tags ?? [],
        updatedBy: ctx.actorUserId,
        ...(input.teammateSlug ? { updatedByTeammate: input.teammateSlug } : {}),
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
        ...(input.logSummary?.trim() ? { commitMessage: input.logSummary.trim() } : {}),
        nowMs: now,
      });
      repository.appendWikiLog({
        workspaceId: ctx.workspaceId,
        projectId,
        action: created ? 'create' : 'update',
        pagePath,
        summary: input.logSummary?.trim() || `${created ? '新建' : '更新'}页面「${title}」(v${page.version})`,
        actor: ctx.actorUserId,
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        nowMs: now,
      });
      return { page, created };
    },

    async wikiDelete(ctx, input) {
      const projectId = input.projectId.trim();
      assertVaultAccess(ctx, projectId, 'write');
      const pagePath = normalizeWikiPath(input.path);
      if (!isWikiPathAllowed(pagePath, input.allowedWritePaths)) {
        throw new RakkoError(
          'FORBIDDEN',
          `Teammate "${input.teammateSlug ?? ctx.actorUserId}" is not allowed to delete wiki path "${pagePath}"`,
          { traceId: ctx.traceId },
        );
      }
      const deleted = repository.deleteWikiPage(ctx.workspaceId, projectId, pagePath);
      if (deleted) {
        repository.appendWikiLog({
          workspaceId: ctx.workspaceId,
          projectId,
          action: 'delete',
          pagePath,
          summary: `删除页面 ${pagePath}`,
          actor: ctx.actorUserId,
          ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
          nowMs: getNowMs(),
        });
      }
      return { deleted };
    },

    async wikiSearch(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      return repository.searchWikiPages(ctx.workspaceId, projectId, input.query, input.limit ?? 15);
    },

    async wikiLog(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      return repository.listWikiLogs(ctx.workspaceId, projectId, input.limit ?? 50);
    },

    async wikiLint(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const pageMap = new Map(pages.map((p) => [p.path.toLowerCase(), p]));
      const inboundCount = new Map<string, number>();
      const referencedAssets = new Set<string>();
      const issues: WikiLintIssue[] = [];

      if (!pageMap.has('schema.md')) {
        issues.push({
          kind: 'missing_schema',
          pagePath: 'SCHEMA.md',
          message: '缺少知识库公约文件 SCHEMA.md，建议初始化以规范各 Agent 的 Ingest / Query / Lint 行为。',
        });
      }

      if (!pageMap.has('wiki/index.md')) {
        issues.push({
          kind: 'missing_index',
          pagePath: 'wiki/index.md',
          message: '缺少项目总索引页 wiki/index.md，建议先初始化总览页。',
        });
      }

      for (const page of pages) {
        for (const uri of page.sourceAssetUris) referencedAssets.add(uri);
        for (const link of page.links) {
          const resolved = resolveWikiLinkToPath(link).toLowerCase();
          if (!pageMap.has(resolved)) {
            issues.push({
              kind: 'broken_link',
              pagePath: page.path,
              target: link,
              message: `页面 ${page.path} 存在断链 [[${link}]]（目标 ${resolveWikiLinkToPath(link)} 尚不存在）。`,
            });
          } else {
            inboundCount.set(resolved, (inboundCount.get(resolved) ?? 0) + 1);
          }
        }
      }

      for (const page of pages) {
        const lower = page.path.toLowerCase();
        if (
          lower !== 'wiki/index.md' &&
          lower !== 'schema.md' &&
          lower !== 'wiki/log.md' &&
          (inboundCount.get(lower) ?? 0) === 0
        ) {
          issues.push({
            kind: 'orphan_page',
            pagePath: page.path,
            message: `页面 ${page.path} 未被任何其他页面或 wiki/index.md 链接，建议归入索引。`,
          });
        }
      }

      for (const asset of assets) {
        if (!referencedAssets.has(asset.uri)) {
          issues.push({
            kind: 'unreferenced_asset',
            pagePath: `raw/${asset.name}`,
            target: asset.uri,
            message: `raw/ 原典「${asset.name}」(${asset.uri}) 尚未 Ingest 编译进 wiki/sources/。`,
          });
        }
      }

      const now = getNowMs();
      repository.appendWikiLog({
        workspaceId: ctx.workspaceId,
        projectId,
        action: 'lint',
        pagePath: 'wiki/index.md',
        summary: `Wiki 体检完成：检查 ${pages.length} 页与 ${assets.length} 个静态资源，发现 ${issues.length} 项待整理`,
        actor: ctx.actorUserId,
        nowMs: now,
      });

      return {
        projectId,
        checkedPages: pages.length,
        checkedAssets: assets.length,
        issues,
        checkedAtMs: now,
      };
    },

    async wikiGetPromptIndex(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'read');
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const referencedAssets = new Set<string>();
      for (const p of pages) {
        for (const uri of p.sourceAssetUris) referencedAssets.add(uri);
      }
      const pendingRawCount = assets.filter((a) => !referencedAssets.has(a.uri)).length;
      return buildWikiPromptBlock(projectId, pages, assets.length, input.maxBytes ?? 3584, pendingRawCount);
    },

    async wikiExportToDir(ctx, input) {
      const projectId = input.projectId.trim();
      const absBase = path.resolve(input.targetDir);
      if (!projectId || !input.targetDir.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'projectId and targetDir are required', { traceId: ctx.traceId });
      }
      assertVaultAccess(ctx, projectId, 'read');
      const exportRoot = path.join(absBase, '.rakko', 'wiki');
      fs.mkdirSync(exportRoot, { recursive: true });
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      for (const p of pages) {
        const rel = p.path.startsWith('wiki/') ? p.path.slice('wiki/'.length) : p.path;
        const full = path.join(exportRoot, ...rel.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, `${p.content.replace(/\r\n/g, '\n')}\n`, 'utf8');
      }
      const logs = repository.listWikiLogs(ctx.workspaceId, projectId, 100);
      const logMd = [
        '# Project LLM Wiki Log',
        '',
        ...logs.flatMap((l) => [
          `## [${new Date(l.createdAtMs).toISOString().slice(0, 10)}] ${l.action} | ${l.pagePath}`,
          `- ${l.summary}${l.teammateSlug ? ` (@${l.teammateSlug})` : ''}`,
          '',
        ]),
      ].join('\n');
      fs.writeFileSync(path.join(exportRoot, 'log.md'), logMd, 'utf8');

      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 200 });
      const rawDir = path.join(exportRoot, 'raw');
      fs.mkdirSync(rawDir, { recursive: true });
      fs.writeFileSync(
        path.join(rawDir, 'manifest.json'),
        `${JSON.stringify(
          assets.map((a) => ({
            id: a.id,
            uri: a.uri,
            name: a.name,
            kind: a.kind,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
            tags: a.tags,
          })),
          null,
          2,
        )}\n`,
        'utf8',
      );
      repository.appendWikiLog({
        workspaceId: ctx.workspaceId,
        projectId,
        action: 'export',
        pagePath: 'wiki/index.md',
        summary: `已镜像导出 ${pages.length} 个 Wiki 页面与 ${assets.length} 个资产清单至 .rakko/wiki`,
        actor: ctx.actorUserId,
        nowMs: getNowMs(),
      });
      return {
        exportRoot: exportRoot.replaceAll('\\', '/'),
        pagesWritten: pages.length,
        assetsManifestCount: assets.length,
      };
    },

    async wikiIngestRaw(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'write');
      await slice.wikiEnsureIndex(ctx, { projectId });
      const assetContent = await deps.getService().assetGet(ctx, {
        uriOrId: input.assetUriOrId.trim(),
        includeContent: true,
      });
      const asset = assetContent.asset;
      if (asset.projectId !== projectId) {
        throw new RakkoError('FORBIDDEN', `Raw source "${asset.uri}" does not belong to project "${projectId}"`, {
          traceId: ctx.traceId,
        });
      }

      const rawSlug = asset.name
        .replace(/\.[^.]+$/, '')
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      const slug = rawSlug && /[a-z0-9]/.test(rawSlug) ? rawSlug : `source-${asset.id.slice(-8).toLowerCase()}`;
      const sourcePagePath = `wiki/sources/${slug}.md`;
      const now = getNowMs();
      const dateStr = new Date(now).toISOString().slice(0, 10);
      const rawText = (assetContent.textContent ?? '').replace(/\r\n/g, '\n').trim();

      let compiledBy: 'llm_fast' | 'deterministic' = 'deterministic';
      let bodyMd = '';
      let oneLineSummary = '';

      if (rawText && fastSummarize) {
        try {
          const schemaPage = repository.getWikiPage(ctx.workspaceId, projectId, 'SCHEMA.md');
          const indexPage = repository.getWikiPage(ctx.workspaceId, projectId, 'wiki/index.md');
          const llmOut = await fastSummarize(ctx, {
            systemPrompt: [
              'You are compiling an immutable raw/ source into a concise, accurate Markdown summary page for a mainstream LLM Wiki (Karpathy style).',
              'Rules: preserve concrete names, numbers, requirements, API paths, and constraints verbatim; cite the source asset URI; add relevant [[wikilinks]]; NEVER invent dates, numbers, or facts not present in the raw source; keep the first summary sentence concise without repeating asset:// URI.',
              schemaPage ? `[SCHEMA.md]\n${schemaPage.content.slice(0, 1000)}` : '',
              indexPage ? `[Current wiki/index.md]\n${indexPage.content.slice(0, 1200)}` : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            userPrompt: `Raw source: raw/${asset.name} (${asset.uri})\n\n${rawText.slice(0, 16_000)}\n\nOutput clean Markdown starting with "## 核心摘要", "## 关键要点与约束", and "## 关联页面" (using [[...]] links).`,
            maxTokens: 900,
          });
          if (llmOut.trim().length > 40) {
            bodyMd = llmOut.trim();
            compiledBy = 'llm_fast';
            oneLineSummary = inferWikiSummary(bodyMd);
          }
        } catch {
          // Smooth fallback to deterministic structured summary
        }
      }

      if (!bodyMd) {
        if (rawText) {
          const lines = rawText
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
          const headings = lines.filter((l) => l.startsWith('#')).slice(0, 8);
          const highlights = lines
            .filter((l) => !l.startsWith('#'))
            .slice(0, 8)
            .map((l) => `- ${l.replace(/^[-*•]\s*/, '').slice(0, 200)}`);
          oneLineSummary = (lines.find((l) => !l.startsWith('#')) ?? asset.name).slice(0, 120);
          bodyMd = [
            '## 核心摘要',
            oneLineSummary,
            ...(headings.length > 0 ? ['', '## 原文结构', ...headings.map((h) => `- ${h.replace(/^#+\s*/, '')}`)] : []),
            ...(highlights.length > 0 ? ['', '## 关键摘录', ...highlights] : []),
            '',
            '## 关联页面',
            '- [[concepts/overview]]',
          ].join('\n');
        } else {
          oneLineSummary = `二进制/图片原典 ${asset.name} (${asset.mimeType}, ${asset.sizeBytes} bytes)`;
          bodyMd = ['## 核心摘要', oneLineSummary, '', '## 关联页面', '- [[concepts/overview]]'].join('\n');
        }
      }

      const fullContent = [
        `# 原典摘要 · ${asset.name}`,
        '',
        `- 原典来源：\`${asset.uri}\`（不可变 \`raw/${asset.name}\`）`,
        `- 媒体类型：\`${asset.mimeType}\` · 大小：${asset.sizeBytes} B · 编译方式：\`${compiledBy}\` · 日期：${dateStr}`,
        '',
        bodyMd,
      ].join('\n');

      const { page } = await slice.wikiWrite(ctx, {
        projectId,
        path: sourcePagePath,
        title: `原典摘要 · ${asset.name}`,
        summary: oneLineSummary || `原典 ${asset.name} 编译摘要`,
        content: fullContent,
        tags: ['source', compiledBy, ...asset.tags.slice(0, 3)],
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        logSummary: `Ingest 编译原典 raw/${asset.name} → ${sourcePagePath} (${compiledBy})`,
      });

      let updatedIndex = false;
      if (input.autoUpdateIndex !== false) {
        const idxPage = repository.getWikiPage(ctx.workspaceId, projectId, 'wiki/index.md');
        const linkToken = `[[sources/${slug}]]`;
        if (idxPage && !idxPage.content.includes(linkToken)) {
          const cleanSummary = oneLineSummary
            .replace(/`?asset:\/\/[^\s`)]+`?/g, '')
            .replace(/`/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 90);
          const entryLine = `- ${linkToken} — ${cleanSummary || asset.name} (\`${asset.uri}\`)`;
          const marker = '## Sources (原典摘要)';
          const nextIdxContent = idxPage.content.includes(marker)
            ? idxPage.content.replace(marker, `${marker}\n${entryLine}`)
            : `${idxPage.content.trimEnd()}\n\n${marker}\n${entryLine}\n`;
          await slice.wikiWrite(ctx, {
            projectId,
            path: 'wiki/index.md',
            title: idxPage.title,
            summary: idxPage.summary,
            content: nextIdxContent,
            tags: idxPage.tags,
            logSummary: `在 wiki/index.md 登记原典摘要 ${linkToken}`,
          });
          updatedIndex = true;
        }
      }

      // Append standard Karpathy timeline entry to wiki/log.md
      const logPage = repository.getWikiPage(ctx.workspaceId, projectId, 'wiki/log.md');
      const logBlock = [
        `## [${dateStr}] ingest | ${asset.name}`,
        `- 编译原典 \`${asset.uri}\` → [[sources/${slug}]] (${compiledBy})`,
      ].join('\n');
      const nextLogContent = logPage
        ? `${logPage.content.trimEnd()}\n\n${logBlock}\n`
        : `# Wiki Log\n\n${logBlock}\n`;
      await slice.wikiWrite(ctx, {
        projectId,
        path: 'wiki/log.md',
        title: '操作日志 (log.md)',
        summary: `记录 Ingest 编译 ${asset.name}`,
        content: nextLogContent,
        tags: ['log'],
        logSummary: `追加 wiki/log.md Ingest 记录`,
      });
      repository.appendWikiLog({
        workspaceId: ctx.workspaceId,
        projectId,
        action: 'ingest',
        pagePath: sourcePagePath,
        summary: `Ingest 编译原典 raw/${asset.name} (${compiledBy})`,
        actor: ctx.actorUserId,
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        nowMs: now,
      });

      return {
        projectId,
        assetId: asset.id,
        assetUri: asset.uri,
        sourcePagePath,
        sourcePageVersion: page.version,
        updatedIndex,
        compiledBy,
        summary: oneLineSummary,
      };
    },

    async wikiSearchAcrossProjects(ctx, input) {
      const q = input.query.trim();
      if (!q) return [];
      const limit = input.limit ?? 30;
      const vaultsById = new Map(repository.listKnowledgeVaults(ctx.workspaceId).map((v) => [v.id, v]));
      const allowedExplicitIds =
        input.projectIds && input.projectIds.length > 0
          ? input.projectIds.filter((pid) => canReadVault(ctx, vaultsById.get(pid), pid))
          : undefined;
      if (allowedExplicitIds && allowedExplicitIds.length === 0) return [];
      const filterOpts = {
        ...(allowedExplicitIds ? { projectIds: allowedExplicitIds } : {}),
        limit: Math.min(200, Math.max(limit * 4, 60)),
      };
      const wikiHits = repository
        .searchWikiAcrossWorkspace(ctx.workspaceId, q, filterOpts)
        .filter((w) => canReadVault(ctx, vaultsById.get(w.projectId), w.projectId));
      const rawHits = repository
        .searchRawAssetsAcrossWorkspace(ctx.workspaceId, q, filterOpts)
        .filter((r) => canReadVault(ctx, vaultsById.get(r.projectId), r.projectId));
      const combined: CrossProjectSearchHit[] = [
        ...wikiHits.map((w) => ({
          projectId: w.projectId,
          source: 'wiki' as const,
          path: w.path,
          title: w.title,
          snippet: w.snippet,
          version: w.version,
          updatedAtMs: w.updatedAtMs,
        })),
        ...rawHits.map((r) => ({
          projectId: r.projectId,
          source: 'raw_source' as const,
          path: `raw/${r.name}`,
          title: r.name,
          snippet: r.snippet,
          assetUri: r.uri,
          updatedAtMs: r.updatedAtMs,
        })),
      ];
      combined.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      return combined.slice(0, limit);
    },

    async wikiReadCrossProject(ctx, input) {
      const maxChars = Math.max(800, input.maxChars ?? 12_000);
      const chunks: string[] = [];
      let pagesLoaded = 0;
      let truncated = false;
      let used = 0;

      for (const ref of input.refs) {
        const extProjId = ref.projectId.trim();
        if (!extProjId) continue;
        if (!canReadVault(ctx, repository.getKnowledgeVault(ctx.workspaceId, extProjId), extProjId)) {
          continue;
        }
        const snap = ref.snapshotId
          ? repository.getContextSnapshot(ctx.workspaceId, ref.snapshotId)
          : undefined;
        if (ref.snapshotId && (!snap || snap.projectId !== extProjId)) continue;
        const targetPaths =
          ref.paths.length > 0
            ? [...new Set(ref.paths.map((p) => normalizeWikiPath(p)))]
            : ['wiki/index.md', 'wiki/overview.md'];

        for (const wp of targetPaths) {
          const pinnedVer = snap?.wikiManifest[wp];
          const page =
            pinnedVer !== undefined
              ? await slice.wikiRead(ctx, { projectId: extProjId, path: wp, version: pinnedVer }).catch(() => null)
              : await slice.wikiRead(ctx, { projectId: extProjId, path: wp }).catch(() => null);
          if (!page) continue;
          const projLabel = (ref.projectName?.trim() || extProjId).replace(/"/g, "'");
          const safePath = page.path.replace(/"/g, "'");
          const wrapped = [
            `<external_project_wiki project="${projLabel}" projectId="${extProjId}" path="${safePath}" version="${page.version}" readonly="true">`,
            page.content.trim(),
            '</external_project_wiki>',
          ].join('\n');
          if (used + wrapped.length > maxChars) {
            const remain = maxChars - used;
            if (remain > 220) {
              chunks.push(`${wrapped.slice(0, remain - 40)}\n…(truncated)\n</external_project_wiki>`);
              pagesLoaded += 1;
            }
            truncated = true;
            break;
          }
          chunks.push(wrapped);
          used += wrapped.length;
          pagesLoaded += 1;
        }
        if (truncated) break;
      }

      const promptBlock =
        chunks.length > 0
          ? `[Cross-Project Readonly Knowledge Mount · SEC-08 Isolated]\n${chunks.join('\n\n')}`
          : '';
      return { promptBlock, pagesLoaded, truncated };
    },

    async wikiArchiveProject(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      assertVaultAccess(ctx, projectId, 'write');
      const now = getNowMs();
      await slice.wikiEnsureIndex(ctx, { projectId, ...(input.projectName ? { projectName: input.projectName } : {}) });
      const pages = repository.listWikiPages(ctx.workspaceId, projectId);
      const assets = repository.listProjectAssets(ctx.workspaceId, projectId, { limit: 100 });
      const recentCtx = repository.listProjectContextEntries(ctx.workspaceId, projectId, 12);
      const dateStr = new Date(now).toISOString().slice(0, 10);
      const archivePagePath = `wiki/archive/archive-${dateStr}.md`;
      const title = `${input.projectName?.trim() || projectId} · 结项归档总结 (${dateStr})`;
      const content = [
        `# ${title}`,
        '',
        `- 归档时间：${new Date(now).toISOString()}`,
        `- 知识库页面数：${pages.length} · 静态资产数：${assets.length}`,
        ...(input.gitHeadSha ? [`- Git Commit：\`${input.gitHeadSha}\``] : []),
        ...(input.summaryNote?.trim() ? ['', '## 归档说明', input.summaryNote.trim()] : []),
        '',
        '## 知识库页面清单',
        ...pages.slice(0, 40).map((p) => `- \`${p.path}\` (v${p.version}) — ${p.title}`),
        ...(assets.length > 0
          ? ['', '## 原始静态资产（L1 raw/）', ...assets.slice(0, 30).map((a) => `- \`${a.uri}\` · ${a.name} (${a.mimeType})`)]
          : []),
        ...(recentCtx.length > 0
          ? [
              '',
              '## 近期关键轨迹与结论（L4）',
              ...recentCtx.slice(0, 8).map((c) => `- **${c.title}**：${c.summary.slice(0, 180)}`),
            ]
          : []),
      ].join('\n');

      await slice.wikiWrite(ctx, {
        projectId,
        path: archivePagePath,
        title,
        summary: `项目结项归档报告（${pages.length} 页文档 / ${assets.length} 份资产）`,
        content,
        tags: ['archive', 'L5'],
        logSummary: `生成项目结项归档总结 ${archivePagePath}`,
      });

      const snapshot = await deps.getService().contextSnapshotCreate(ctx, {
        projectId,
        label: `归档里程碑 · ${dateStr}`,
        ...(input.gitHeadSha ? { gitHeadSha: input.gitHeadSha } : {}),
        notes: input.summaryNote?.trim() || `项目结项自动固化不可变快照（${archivePagePath}）`,
      });

      return {
        projectId,
        archivePagePath,
        snapshotId: snapshot.id,
        pagesCount: pages.length + 1,
        assetsCount: assets.length,
        archivedAtMs: now,
      };
    },
  };

  return slice;
}
