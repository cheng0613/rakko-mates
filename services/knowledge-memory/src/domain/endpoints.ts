import { z } from 'zod';
import {
  ExternalWikiRefSchema,
  KbOwnerKindSchema,
  KnowledgeVaultOriginSchema,
  KnowledgeVaultScopeSchema,
  McpTransportKindSchema,
  MemoryCategorySchema,
  MemoryScopeSchema,
  ProjectAssetKindSchema,
  ProjectContextKindSchema,
  ProjectContextLocateSourceSchema,
  ScheduleActionKindSchema,
  ScheduleConcurrencyPolicySchema,
  ScheduleTriggerKindSchema,
} from '@rakko/contracts';
import type { ServiceRegistry } from '@rakko/service-kit';
import type { KnowledgeMemoryService } from './types.js';

const MemoryWriteSchema = z.object({
  scope: MemoryScopeSchema.optional(),
  category: MemoryCategorySchema,
  name: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  body: z.string(),
  mode: z.enum(['create', 'update', 'upsert']).optional(),
  workingDir: z.string().optional(),
  teammateId: z.string().optional(),
});

const MemoryConsolidateSchema = z.object({
  scope: MemoryScopeSchema,
  sources: z.array(z.string().min(1)).min(1),
  target: z.object({
    category: MemoryCategorySchema,
    name: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1),
    body: z.string(),
  }),
  workingDir: z.string().optional(),
  teammateId: z.string().optional(),
});

const McpRegisterSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  transport: McpTransportKindSchema,
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  env: z.record(z.string()).optional(),
  headers: z.record(z.string()).optional(),
  enabled: z.boolean().optional(),
  allowedTools: z.array(z.string()).optional(),
  autoSync: z.boolean().optional(),
});

export function registerKnowledgeMemoryEndpoints(registry: ServiceRegistry, service: KnowledgeMemoryService): void {
  registry.register('knowledge-memory', 'getPromptMemoryIndex', (ctx, raw) => {
    const input = z.object({ workingDir: z.string().optional() }).optional().parse(raw);
    return service.getPromptMemoryIndex(ctx, input);
  });

  registry.register('knowledge-memory', 'memoryList', (ctx, raw) => {
    const input = z
      .object({
        scope: MemoryScopeSchema.optional(),
        workingDir: z.string().optional(),
        teammateId: z.string().optional(),
      })
      .optional()
      .parse(raw);
    return service.memoryList(ctx, input);
  });

  registry.register('knowledge-memory', 'memoryRead', (ctx, raw) => {
    const input = z
      .object({
        scope: MemoryScopeSchema.optional(),
        name: z.string().optional(),
        filename: z.string().optional(),
        workingDir: z.string().optional(),
        teammateId: z.string().optional(),
      })
      .parse(raw);
    return service.memoryRead(ctx, input);
  });

  registry.register('knowledge-memory', 'memorySearch', (ctx, raw) => {
    const input = z
      .object({
        query: z.string().min(1),
        scope: MemoryScopeSchema.optional(),
        workingDir: z.string().optional(),
        limit: z.number().int().positive().max(50).optional(),
      })
      .parse(raw);
    return service.memorySearch(ctx, input);
  });

  registry.register('knowledge-memory', 'memoryWrite', (ctx, raw) => {
    const input = MemoryWriteSchema.parse(raw);
    return service.memoryWrite(ctx, input);
  });

  registry.register('knowledge-memory', 'memoryDelete', (ctx, raw) => {
    const input = z
      .object({
        scope: MemoryScopeSchema.optional(),
        name: z.string().min(1),
        workingDir: z.string().optional(),
        teammateId: z.string().optional(),
      })
      .parse(raw);
    return service.memoryDelete(ctx, input);
  });

  registry.register('knowledge-memory', 'memoryConsolidate', (ctx, raw) => {
    const input = MemoryConsolidateSchema.parse(raw);
    return service.memoryConsolidate(ctx, input);
  });

  registry.register('knowledge-memory', 'listSkills', (ctx, raw) => {
    const input = z
      .object({ workingDir: z.string().optional(), budgetBytes: z.number().int().positive().optional() })
      .optional()
      .parse(raw);
    return service.listSkills(ctx, input);
  });

  registry.register('knowledge-memory', 'loadSkill', (ctx, raw) => {
    const input = z.object({ slug: z.string().min(1), workingDir: z.string().optional() }).parse(raw);
    return service.loadSkill(ctx, input);
  });

  registry.register('knowledge-memory', 'saveWorkspaceSkill', (ctx, raw) => {
    const input = z
      .object({
        slug: z.string().min(1),
        name: z.string().min(1),
        description: z.string().min(1),
        content: z.string().min(1),
      })
      .parse(raw);
    return service.saveWorkspaceSkill(ctx, input);
  });

  registry.register('knowledge-memory', 'deleteWorkspaceSkill', (ctx, raw) => {
    const input = z.object({ slug: z.string().min(1) }).parse(raw);
    return service.deleteWorkspaceSkill(ctx, input);
  });

  registry.register('knowledge-memory', 'setProjectTrust', (ctx, raw) => {
    const input = z.object({ workingDir: z.string().min(1), trusted: z.boolean() }).parse(raw);
    return service.setProjectTrust(ctx, input);
  });

  registry.register('knowledge-memory', 'listTrustedProjects', (ctx) => service.listTrustedProjects(ctx));

  registry.register('knowledge-memory', 'mcpRegister', (ctx, raw) => {
    const input = McpRegisterSchema.parse(raw);
    return service.mcpRegister(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpListServers', (ctx) => service.mcpListServers(ctx));

  registry.register('knowledge-memory', 'mcpDeleteServer', (ctx, raw) => {
    const input = z.object({ serverId: z.string().min(1) }).parse(raw);
    return service.mcpDeleteServer(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpSyncTools', (ctx, raw) => {
    const input = z.object({ serverId: z.string().min(1) }).parse(raw);
    return service.mcpSyncTools(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpListTools', (ctx, raw) => {
    const input = z
      .object({
        serverId: z.string().optional(),
        includeDrifted: z.boolean().optional(),
        allowedQualifiedTools: z.array(z.string()).optional(),
      })
      .optional()
      .parse(raw);
    return service.mcpListTools(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpDescribeTool', (ctx, raw) => {
    const input = z.object({ serverId: z.string().min(1), toolName: z.string().min(1) }).parse(raw);
    return service.mcpDescribeTool(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpCallTool', (ctx, raw) => {
    const input = z
      .object({
        serverId: z.string().min(1),
        toolName: z.string().min(1),
        arguments: z.record(z.unknown()).optional(),
        allowedQualifiedTools: z.array(z.string()).optional(),
      })
      .parse(raw);
    return service.mcpCallTool(ctx, input);
  });

  registry.register('knowledge-memory', 'mcpApproveDrift', (ctx, raw) => {
    const input = z.object({ serverId: z.string().min(1), toolName: z.string().min(1) }).parse(raw);
    return service.mcpApproveDrift(ctx, input);
  });

  // Stage B0: Project Assets, Lightweight FTS5 KB & Context Timeline endpoints
  registry.register('knowledge-memory', 'assetPut', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1),
        kind: ProjectAssetKindSchema.optional(),
        mimeType: z.string().optional(),
        textContent: z.string().optional(),
        dataBase64: z.string().optional(),
        indexInKb: z.boolean().optional(),
        sourceSessionId: z.string().optional(),
        sourceRunId: z.string().optional(),
        sourceNodeId: z.string().optional(),
        tags: z.array(z.string()).optional(),
      })
      .parse(raw);
    return service.assetPut(ctx, input);
  });

  registry.register('knowledge-memory', 'assetGet', (ctx, raw) => {
    const input = z
      .object({
        uriOrId: z.string().min(1),
        includeContent: z.boolean().optional(),
      })
      .parse(raw);
    return service.assetGet(ctx, input);
  });

  registry.register('knowledge-memory', 'assetList', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        kind: ProjectAssetKindSchema.optional(),
        limit: z.number().int().positive().max(200).optional(),
      })
      .parse(raw);
    return service.assetList(ctx, input);
  });

  registry.register('knowledge-memory', 'assetDelete', (ctx, raw) => {
    const input = z.object({ assetId: z.string().min(1) }).parse(raw);
    return service.assetDelete(ctx, input);
  });

  registry.register('knowledge-memory', 'kbCreate', (ctx, raw) => {
    const input = z
      .object({
        ownerKind: KbOwnerKindSchema,
        ownerId: z.string().min(1),
        slug: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
      })
      .parse(raw);
    return service.kbCreate(ctx, input);
  });

  registry.register('knowledge-memory', 'kbList', (ctx, raw) => {
    const input = z
      .object({
        ownerKind: KbOwnerKindSchema.optional(),
        ownerId: z.string().optional(),
        slug: z.string().optional(),
      })
      .optional()
      .parse(raw);
    return service.kbList(ctx, input);
  });

  registry.register('knowledge-memory', 'kbUploadDoc', (ctx, raw) => {
    const input = z
      .object({
        kbId: z.string().optional(),
        ownerKind: KbOwnerKindSchema.optional(),
        ownerId: z.string().optional(),
        kbSlug: z.string().optional(),
        sourceName: z.string().min(1),
        content: z.string().min(1),
        mimeType: z.string().optional(),
        assetId: z.string().optional(),
      })
      .parse(raw);
    return service.kbUploadDoc(ctx, input);
  });

  registry.register('knowledge-memory', 'kbListDocs', (ctx, raw) => {
    const input = z.object({ kbId: z.string().min(1) }).parse(raw);
    return service.kbListDocs(ctx, input);
  });

  registry.register('knowledge-memory', 'kbDeleteDoc', (ctx, raw) => {
    const input = z.object({ docId: z.string().min(1) }).parse(raw);
    return service.kbDeleteDoc(ctx, input);
  });

  registry.register('knowledge-memory', 'kbSearch', (ctx, raw) => {
    const input = z
      .object({
        query: z.string().min(1),
        kbId: z.string().optional(),
        kbSlug: z.string().optional(),
        ownerKind: KbOwnerKindSchema.optional(),
        ownerId: z.string().optional(),
        limit: z.number().int().positive().max(30).optional(),
      })
      .parse(raw);
    return service.kbSearch(ctx, input);
  });

  registry.register('knowledge-memory', 'contextArchive', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        kind: ProjectContextKindSchema,
        title: z.string().min(1),
        summary: z.string(),
        sourceSessionId: z.string().optional(),
        sourceRunId: z.string().optional(),
        sourceNodeId: z.string().optional(),
        filesTouched: z.array(z.string()).optional(),
        commandsRun: z.array(z.string()).optional(),
        assetUris: z.array(z.string()).optional(),
      })
      .parse(raw);
    return service.contextArchive(ctx, input);
  });

  registry.register('knowledge-memory', 'contextList', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        limit: z.number().int().positive().max(100).optional(),
      })
      .parse(raw);
    return service.contextList(ctx, input);
  });

  registry.register('knowledge-memory', 'contextSearch', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        query: z.string(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .parse(raw);
    return service.contextSearch(ctx, input);
  });

  // B2.5: Project LLM Wiki RPC endpoints
  registry.register('knowledge-memory', 'wikiEnsureIndex', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1), projectName: z.string().optional() }).parse(raw);
    return service.wikiEnsureIndex(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiList', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1), prefix: z.string().optional() }).parse(raw);
    return service.wikiList(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiRead', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        version: z.number().int().positive().optional(),
      })
      .parse(raw);
    return service.wikiRead(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiWrite', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        content: z.string(),
        title: z.string().optional(),
        summary: z.string().optional(),
        tags: z.array(z.string()).optional(),
        teammateSlug: z.string().optional(),
        allowedWritePaths: z.array(z.string()).optional(),
        sourceRunId: z.string().optional(),
        sourceNodeId: z.string().optional(),
        logSummary: z.string().optional(),
      })
      .parse(raw);
    return service.wikiWrite(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiDelete', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        teammateSlug: z.string().optional(),
        allowedWritePaths: z.array(z.string()).optional(),
      })
      .parse(raw);
    return service.wikiDelete(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiSearch', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        query: z.string().min(1),
        limit: z.number().int().positive().max(50).optional(),
      })
      .parse(raw);
    return service.wikiSearch(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiLog', (ctx, raw) => {
    const input = z
      .object({ projectId: z.string().min(1), limit: z.number().int().positive().max(100).optional() })
      .parse(raw);
    return service.wikiLog(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiLint', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1) }).parse(raw);
    return service.wikiLint(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiGetPromptIndex', (ctx, raw) => {
    const input = z
      .object({ projectId: z.string().min(1), maxBytes: z.number().int().positive().optional() })
      .parse(raw);
    return service.wikiGetPromptIndex(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiExportToDir', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1), targetDir: z.string().min(1) }).parse(raw);
    return service.wikiExportToDir(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiIngestRaw', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        assetUriOrId: z.string().min(1),
        autoUpdateIndex: z.boolean().optional(),
        teammateSlug: z.string().optional(),
      })
      .parse(raw);
    return service.wikiIngestRaw(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiSearchAcrossProjects', (ctx, raw) => {
    const input = z
      .object({
        query: z.string().min(1),
        projectIds: z.array(z.string().min(1)).optional(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .parse(raw);
    return service.wikiSearchAcrossProjects(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiReadCrossProject', (ctx, raw) => {
    const input = z
      .object({
        refs: z.array(ExternalWikiRefSchema).min(1),
        maxChars: z.number().int().positive().max(48_000).optional(),
      })
      .parse(raw);
    return service.wikiReadCrossProject(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiArchiveProject', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        projectName: z.string().optional(),
        summaryNote: z.string().optional(),
        gitHeadSha: z.string().optional(),
      })
      .parse(raw);
    return service.wikiArchiveProject(ctx, input);
  });

  // B2.6-C: Immutable Wiki Revisions, Context Snapshots & Unified L0/L1/L2 Locator endpoints
  registry.register('knowledge-memory', 'wikiHistory', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().optional(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .parse(raw);
    return service.wikiHistory(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiReadVersion', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        version: z.number().int().positive(),
      })
      .parse(raw);
    return service.wikiReadVersion(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiDiff', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        fromVersion: z.number().int().positive(),
        toVersion: z.number().int().positive(),
      })
      .parse(raw);
    return service.wikiDiff(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiRevert', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        targetVersion: z.number().int().positive(),
        teammateSlug: z.string().optional(),
        allowedWritePaths: z.array(z.string()).optional(),
        reason: z.string().optional(),
      })
      .parse(raw);
    return service.wikiRevert(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiGetGraphSnapshot', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1) }).parse(raw);
    return service.wikiGetGraphSnapshot(ctx, input);
  });

  registry.register('knowledge-memory', 'wikiGetNeighbors', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        path: z.string().min(1),
        depth: z.union([z.literal(1), z.literal(2)]).optional(),
        includeBacklinks: z.boolean().optional(),
      })
      .parse(raw);
    return service.wikiGetNeighbors(ctx, input);
  });

  // B2.10: Multi-Vault Knowledge Spaces & Unified Inbox
  registry.register('knowledge-memory', 'vaultList', (ctx, raw) => {
    const input = z
      .object({
        scope: KnowledgeVaultScopeSchema.optional(),
        storageOrigin: KnowledgeVaultOriginSchema.optional(),
      })
      .optional()
      .parse(raw);
    return service.vaultList(ctx, input);
  });

  registry.register('knowledge-memory', 'vaultCreate', (ctx, raw) => {
    const input = z
      .object({
        scope: KnowledgeVaultScopeSchema,
        title: z.string().min(1).max(120),
        description: z.string().max(400).optional(),
        storageOrigin: KnowledgeVaultOriginSchema.optional(),
        projectId: z.string().min(1).optional(),
        pinned: z.boolean().optional(),
        readonly: z.boolean().optional(),
      })
      .parse(raw);
    return service.vaultCreate(ctx, input);
  });

  registry.register('knowledge-memory', 'vaultUpdate', (ctx, raw) => {
    const input = z
      .object({
        vaultId: z.string().min(1),
        title: z.string().min(1).max(120).optional(),
        description: z.string().max(400).optional(),
        storageOrigin: KnowledgeVaultOriginSchema.optional(),
        pinned: z.boolean().optional(),
        readonly: z.boolean().optional(),
        mountedProjectIds: z.array(z.string().min(1)).optional(),
        upsertProjectTitle: z.string().min(1).max(120).optional(),
      })
      .parse(raw);
    return service.vaultUpdate(ctx, input);
  });

  registry.register('knowledge-memory', 'vaultDelete', (ctx, raw) => {
    const input = z.object({ vaultId: z.string().min(1) }).parse(raw);
    return service.vaultDelete(ctx, input);
  });

  registry.register('knowledge-memory', 'vaultInboxSummary', (ctx, raw) => {
    const input = z
      .object({
        knownProjects: z
          .array(
            z.object({
              id: z.string().min(1),
              name: z.string().min(1),
              storageOrigin: KnowledgeVaultOriginSchema.optional(),
            }),
          )
          .optional(),
      })
      .optional()
      .parse(raw);
    return service.vaultInboxSummary(ctx, input);
  });

  registry.register('knowledge-memory', 'contextSnapshotCreate', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        label: z.string().min(1),
        sourceRunId: z.string().optional(),
        gitHeadSha: z.string().optional(),
        notes: z.string().optional(),
      })
      .parse(raw);
    return service.contextSnapshotCreate(ctx, input);
  });

  registry.register('knowledge-memory', 'contextSnapshotList', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        limit: z.number().int().positive().max(100).optional(),
      })
      .parse(raw);
    return service.contextSnapshotList(ctx, input);
  });

  registry.register('knowledge-memory', 'contextSnapshotGet', (ctx, raw) => {
    const input = z.object({ snapshotId: z.string().min(1) }).parse(raw);
    return service.contextSnapshotGet(ctx, input);
  });

  registry.register('knowledge-memory', 'contextSnapshotDiff', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        fromSnapshotId: z.string().min(1),
        toSnapshotId: z.string().min(1),
      })
      .parse(raw);
    return service.contextSnapshotDiff(ctx, input);
  });

  registry.register('knowledge-memory', 'projectContextLocate', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        query: z.string(),
        sources: z.array(ProjectContextLocateSourceSchema).optional(),
        asOfSnapshotId: z.string().optional(),
        tags: z.array(z.string()).optional(),
        includeHistory: z.boolean().optional(),
        expandLinks: z.boolean().optional(),
        limit: z.number().int().positive().max(40).optional(),
      })
      .parse(raw);
    return service.projectContextLocate(ctx, input);
  });

  // B2-03: Scheduler & Triggers
  registry.register('knowledge-memory', 'scheduleUpsert', (ctx, raw) => {
    const input = z
      .object({
        scheduleId: z.string().optional(),
        name: z.string().min(1),
        enabled: z.boolean().optional(),
        triggerKind: ScheduleTriggerKindSchema,
        cronExpr: z.string().optional(),
        timezone: z.string().optional(),
        exactTiming: z.boolean().optional(),
        intervalSec: z.number().int().min(60).optional(),
        runAtMs: z.number().int().optional(),
        eventTopic: z.string().optional(),
        webhookSecret: z.string().optional(),
        concurrencyPolicy: ScheduleConcurrencyPolicySchema.optional(),
        actionKind: ScheduleActionKindSchema,
        actionConfig: z.record(z.unknown()).optional(),
      })
      .parse(raw);
    return service.scheduleUpsert(ctx, input);
  });

  registry.register('knowledge-memory', 'scheduleList', (ctx) => service.scheduleList(ctx));

  registry.register('knowledge-memory', 'scheduleDelete', (ctx, raw) => {
    const input = z.object({ scheduleId: z.string().min(1) }).parse(raw);
    return service.scheduleDelete(ctx, input);
  });

  registry.register('knowledge-memory', 'scheduleToggle', (ctx, raw) => {
    const input = z.object({ scheduleId: z.string().min(1), enabled: z.boolean() }).parse(raw);
    return service.scheduleToggle(ctx, input);
  });

  registry.register('knowledge-memory', 'scheduleListRuns', (ctx, raw) => {
    const input = z
      .object({ scheduleId: z.string().optional(), limit: z.number().int().positive().max(100).optional() })
      .optional()
      .parse(raw);
    return service.scheduleListRuns(ctx, input);
  });

  registry.register('knowledge-memory', 'scheduleTriggerManual', (ctx, raw) => {
    const input = z.object({ scheduleId: z.string().min(1), fireKey: z.string().optional() }).parse(raw);
    return service.scheduleTriggerManual(ctx, input);
  });

  registry.register('knowledge-memory', 'scheduleTriggerWebhook', (ctx, raw) => {
    const input = z
      .object({
        scheduleId: z.string().min(1),
        rawBody: z.string(),
        signatureHex: z.string(),
        timestampSec: z.number(),
      })
      .parse(raw);
    return service.scheduleTriggerWebhook(ctx, input);
  });
}
