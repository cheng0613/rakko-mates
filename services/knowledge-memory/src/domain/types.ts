import type {
  ContextSnapshotDiff,
  ContextSnapshotRecord,
  CrossProjectSearchHit,
  ExternalWikiRef,
  KbDocumentRecord,
  KbOwnerKind,
  KbSearchResult,
  KnowledgeBaseRecord,
  KnowledgeInboxSummary,
  KnowledgeVaultOrigin,
  KnowledgeVaultRecord,
  KnowledgeVaultScope,
  McpServerRecord,
  McpToolCallResult,
  McpToolFingerprintRecord,
  McpToolRosterEntry,
  MemoryCategory,
  MemoryEntryRecord,
  MemoryScope,
  MemorySearchHit,
  MemoryWriteResult,
  ProjectAssetContent,
  ProjectAssetKind,
  ProjectAssetRecord,
  ProjectContextEntry,
  ProjectContextKind,
  ProjectContextLocateResult,
  ProjectContextLocateSource,
  ProjectTrustRecord,
  PromptMemoryIndex,
  RequestContext,
  ScheduleActionKind,
  ScheduleConcurrencyPolicy,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleTriggerKind,
  SkillDocument,
  SkillListResult,
  WikiArchiveResult,
  WikiDiffResult,
  WikiGraphSnapshot,
  WikiIndexPromptBlock,
  WikiIngestResult,
  WikiLintReport,
  WikiLogEntry,
  WikiNeighborsResult,
  WikiPageRecord,
  WikiRevisionRecord,
  WikiSearchHit,
} from '@rakko/contracts';
import type { EventBus } from '@rakko/service-kit';
import type { KnowledgeMemoryRepository } from '../db/repository.js';
import type { McpTransportDriver } from '../mcp-gateway.js';

export interface SecretCipherAdapter {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export interface KnowledgeMemoryServiceOptions {
  repository: KnowledgeMemoryRepository;
  eventBus?: EventBus;
  /** Optional directory for lazy Markdown shard + MEMORY.md mirroring (never created until first write). */
  memoryRootDir?: string;
  /** Optional directory for SHA-256 content-addressed project asset blobs. */
  assetsRootDir?: string;
  /** Optional override for user-layer skills directory (defaults to ~/.rakko/skills). */
  userSkillsDir?: string;
  /** AES-256-GCM cipher for encrypting external MCP credentials at rest. */
  secretCipher?: SecretCipherAdapter;
  /** Optional MCP transport driver override for testing. */
  mcpTransport?: McpTransportDriver;
  /** Optional clock override for deterministic KM-02/KM-06/KM-07 tests. */
  nowMs?: () => number;
  /** Optional action executor callback for Scheduler fires (run_workflow / start_orca_team / create_session). */
  onScheduleFire?: (
    ctx: RequestContext,
    schedule: ScheduleRecord,
    payload: { fireKey: string; triggerSource: 'timer' | 'webhook' | 'event' | 'manual'; webhookPayload?: unknown },
  ) => Promise<string | void>;
  /** Optional L4-injected fast LLM summarizer for mainstream LLM Wiki Ingest compilation (falls back to deterministic). */
  fastSummarize?: (
    ctx: RequestContext,
    input: { systemPrompt: string; userPrompt: string; maxTokens?: number },
  ) => Promise<string>;
}

export interface KnowledgeMemoryService {
  readonly repository: KnowledgeMemoryRepository;

  // A4-01: Cross-engine Long-Term Memory
  getPromptMemoryIndex(ctx: RequestContext, input?: { workingDir?: string | undefined }): Promise<PromptMemoryIndex>;
  memoryList(
    ctx: RequestContext,
    input?: { scope?: MemoryScope | undefined; workingDir?: string | undefined; teammateId?: string | undefined },
  ): Promise<MemoryEntryRecord[]>;
  memoryRead(
    ctx: RequestContext,
    input: {
      scope?: MemoryScope | undefined;
      name?: string | undefined;
      filename?: string | undefined;
      workingDir?: string | undefined;
      teammateId?: string | undefined;
    },
  ): Promise<MemoryEntryRecord>;
  memorySearch(
    ctx: RequestContext,
    input: {
      query: string;
      scope?: MemoryScope | undefined;
      workingDir?: string | undefined;
      limit?: number | undefined;
    },
  ): Promise<MemorySearchHit[]>;
  memoryWrite(
    ctx: RequestContext,
    input: {
      scope?: MemoryScope | undefined;
      category: MemoryCategory;
      name: string;
      title: string;
      description: string;
      body: string;
      mode?: 'create' | 'update' | 'upsert' | undefined;
      workingDir?: string | undefined;
      teammateId?: string | undefined;
    },
  ): Promise<MemoryWriteResult>;
  memoryDelete(
    ctx: RequestContext,
    input: {
      scope?: MemoryScope | undefined;
      name: string;
      workingDir?: string | undefined;
      teammateId?: string | undefined;
    },
  ): Promise<{ deleted: boolean }>;
  memoryConsolidate(
    ctx: RequestContext,
    input: {
      scope: MemoryScope;
      sources: string[];
      target: { category: MemoryCategory; name: string; title: string; description: string; body: string };
      workingDir?: string | undefined;
      teammateId?: string | undefined;
    },
  ): Promise<MemoryWriteResult & { removedCount: number }>;

  // A4-02: Skills Progressive Disclosure & Project Trust Gate
  listSkills(
    ctx: RequestContext,
    input?: { workingDir?: string | undefined; budgetBytes?: number | undefined },
  ): Promise<SkillListResult>;
  loadSkill(ctx: RequestContext, input: { slug: string; workingDir?: string | undefined }): Promise<SkillDocument>;
  saveWorkspaceSkill(
    ctx: RequestContext,
    input: { slug: string; name: string; description: string; content: string },
  ): Promise<{ slug: string; name: string; description: string; updatedAtMs: number }>;
  deleteWorkspaceSkill(ctx: RequestContext, input: { slug: string }): Promise<{ deleted: boolean }>;
  setProjectTrust(ctx: RequestContext, input: { workingDir: string; trusted: boolean }): Promise<ProjectTrustRecord>;
  listTrustedProjects(ctx: RequestContext): Promise<ProjectTrustRecord[]>;

  // A4-03: External MCP Gateway & Anti-Poisoning Fingerprint Guard
  mcpRegister(
    ctx: RequestContext,
    input: {
      slug: string;
      name: string;
      transport: 'stdio' | 'streamable-http';
      command?: string | undefined;
      args?: string[] | undefined;
      url?: string | undefined;
      env?: Record<string, string> | undefined;
      headers?: Record<string, string> | undefined;
      enabled?: boolean | undefined;
      allowedTools?: string[] | undefined;
      autoSync?: boolean | undefined;
    },
  ): Promise<{ server: McpServerRecord; tools: McpToolFingerprintRecord[] }>;
  mcpListServers(ctx: RequestContext): Promise<McpServerRecord[]>;
  mcpDeleteServer(ctx: RequestContext, input: { serverId: string }): Promise<{ deleted: boolean }>;
  mcpSyncTools(
    ctx: RequestContext,
    input: { serverId: string },
  ): Promise<{ server: McpServerRecord; tools: McpToolFingerprintRecord[]; driftedCount: number }>;
  mcpListTools(
    ctx: RequestContext,
    input?: {
      serverId?: string | undefined;
      includeDrifted?: boolean | undefined;
      allowedQualifiedTools?: string[] | undefined;
    },
  ): Promise<McpToolRosterEntry[]>;
  mcpDescribeTool(
    ctx: RequestContext,
    input: { serverId: string; toolName: string },
  ): Promise<McpToolFingerprintRecord>;
  mcpCallTool(
    ctx: RequestContext,
    input: {
      serverId: string;
      toolName: string;
      arguments?: Record<string, unknown> | undefined;
      allowedQualifiedTools?: string[] | undefined;
    },
  ): Promise<McpToolCallResult>;
  mcpApproveDrift(
    ctx: RequestContext,
    input: { serverId: string; toolName: string },
  ): Promise<McpToolFingerprintRecord>;

  // B0-02: Project Asset Hub (asset://<projectId>/<assetId> + SHA-256 dedup)
  assetPut(
    ctx: RequestContext,
    input: {
      projectId: string;
      name: string;
      kind?: ProjectAssetKind | undefined;
      mimeType?: string | undefined;
      textContent?: string | undefined;
      dataBase64?: string | undefined;
      indexInKb?: boolean | undefined;
      sourceSessionId?: string | undefined;
      sourceRunId?: string | undefined;
      sourceNodeId?: string | undefined;
      tags?: string[] | undefined;
    },
  ): Promise<ProjectAssetRecord>;
  assetGet(
    ctx: RequestContext,
    input: { uriOrId: string; includeContent?: boolean | undefined },
  ): Promise<ProjectAssetContent>;
  assetList(
    ctx: RequestContext,
    input: { projectId: string; kind?: ProjectAssetKind | undefined; limit?: number | undefined },
  ): Promise<ProjectAssetRecord[]>;
  assetDelete(ctx: RequestContext, input: { assetId: string }): Promise<{ deleted: boolean }>;

  // B0-02: Lightweight Platform Knowledge Base (FTS5 + Atomic Hot-Update + SEC-08 trusted="false")
  kbCreate(
    ctx: RequestContext,
    input: {
      ownerKind: KbOwnerKind;
      ownerId: string;
      slug: string;
      title: string;
      description?: string | undefined;
    },
  ): Promise<KnowledgeBaseRecord>;
  kbList(
    ctx: RequestContext,
    input?: { ownerKind?: KbOwnerKind | undefined; ownerId?: string | undefined; slug?: string | undefined },
  ): Promise<KnowledgeBaseRecord[]>;
  kbUploadDoc(
    ctx: RequestContext,
    input: {
      kbId?: string | undefined;
      ownerKind?: KbOwnerKind | undefined;
      ownerId?: string | undefined;
      kbSlug?: string | undefined;
      sourceName: string;
      content: string;
      mimeType?: string | undefined;
      assetId?: string | undefined;
    },
  ): Promise<KbDocumentRecord>;
  kbListDocs(ctx: RequestContext, input: { kbId: string }): Promise<KbDocumentRecord[]>;
  kbDeleteDoc(ctx: RequestContext, input: { docId: string }): Promise<{ deleted: boolean }>;
  kbSearch(
    ctx: RequestContext,
    input: {
      query: string;
      kbId?: string | undefined;
      kbSlug?: string | undefined;
      ownerKind?: KbOwnerKind | undefined;
      ownerId?: string | undefined;
      limit?: number | undefined;
    },
  ): Promise<KbSearchResult>;

  // B0-03: Project Context Timeline Archive (work ledgers, handovers, turn summaries, notes)
  contextArchive(
    ctx: RequestContext,
    input: {
      projectId: string;
      kind: ProjectContextKind;
      title: string;
      summary: string;
      sourceSessionId?: string | undefined;
      sourceRunId?: string | undefined;
      sourceNodeId?: string | undefined;
      filesTouched?: string[] | undefined;
      commandsRun?: string[] | undefined;
      assetUris?: string[] | undefined;
    },
  ): Promise<ProjectContextEntry>;
  contextList(
    ctx: RequestContext,
    input: { projectId: string; limit?: number | undefined },
  ): Promise<ProjectContextEntry[]>;
  contextSearch(
    ctx: RequestContext,
    input: { projectId: string; query: string; limit?: number | undefined },
  ): Promise<ProjectContextEntry[]>;

  // B2.5: Project LLM Wiki (raw/ assets + wiki/ linked Markdown + log.md)
  wikiEnsureIndex(
    ctx: RequestContext,
    input: { projectId: string; projectName?: string | undefined },
  ): Promise<WikiPageRecord>;
  wikiList(
    ctx: RequestContext,
    input: { projectId: string; prefix?: string | undefined },
  ): Promise<WikiPageRecord[]>;
  wikiRead(
    ctx: RequestContext,
    input: { projectId: string; path: string; version?: number | undefined },
  ): Promise<WikiPageRecord>;
  wikiWrite(
    ctx: RequestContext,
    input: {
      projectId: string;
      path: string;
      content: string;
      title?: string | undefined;
      summary?: string | undefined;
      tags?: string[] | undefined;
      teammateSlug?: string | undefined;
      allowedWritePaths?: string[] | undefined;
      sourceRunId?: string | undefined;
      sourceNodeId?: string | undefined;
      logSummary?: string | undefined;
    },
  ): Promise<{ page: WikiPageRecord; created: boolean }>;
  wikiDelete(
    ctx: RequestContext,
    input: {
      projectId: string;
      path: string;
      teammateSlug?: string | undefined;
      allowedWritePaths?: string[] | undefined;
    },
  ): Promise<{ deleted: boolean }>;
  wikiSearch(
    ctx: RequestContext,
    input: { projectId: string; query: string; limit?: number | undefined },
  ): Promise<WikiSearchHit[]>;
  wikiLog(
    ctx: RequestContext,
    input: { projectId: string; limit?: number | undefined },
  ): Promise<WikiLogEntry[]>;
  wikiLint(ctx: RequestContext, input: { projectId: string }): Promise<WikiLintReport>;
  wikiGetPromptIndex(
    ctx: RequestContext,
    input: { projectId: string; maxBytes?: number | undefined },
  ): Promise<WikiIndexPromptBlock>;
  wikiExportToDir(
    ctx: RequestContext,
    input: { projectId: string; targetDir: string },
  ): Promise<{ exportRoot: string; pagesWritten: number; assetsManifestCount: number }>;
  wikiIngestRaw(
    ctx: RequestContext,
    input: {
      projectId: string;
      assetUriOrId: string;
      autoUpdateIndex?: boolean | undefined;
      teammateSlug?: string | undefined;
    },
  ): Promise<WikiIngestResult>;
  wikiSearchAcrossProjects(
    ctx: RequestContext,
    input: {
      query: string;
      projectIds?: string[] | undefined;
      limit?: number | undefined;
    },
  ): Promise<CrossProjectSearchHit[]>;
  wikiReadCrossProject(
    ctx: RequestContext,
    input: { refs: ExternalWikiRef[]; maxChars?: number | undefined },
  ): Promise<{ promptBlock: string; pagesLoaded: number; truncated: boolean }>;
  wikiArchiveProject(
    ctx: RequestContext,
    input: {
      projectId: string;
      projectName?: string | undefined;
      summaryNote?: string | undefined;
      gitHeadSha?: string | undefined;
    },
  ): Promise<WikiArchiveResult>;

  // B2.6-C: Versioned Wiki Revisions, Context Snapshots & L0/L1/L2 Locator
  wikiHistory(
    ctx: RequestContext,
    input: { projectId: string; path?: string | undefined; limit?: number | undefined },
  ): Promise<WikiRevisionRecord[]>;
  wikiReadVersion(
    ctx: RequestContext,
    input: { projectId: string; path: string; version: number },
  ): Promise<WikiRevisionRecord>;
  wikiDiff(
    ctx: RequestContext,
    input: { projectId: string; path: string; fromVersion: number; toVersion: number },
  ): Promise<WikiDiffResult>;
  wikiRevert(
    ctx: RequestContext,
    input: {
      projectId: string;
      path: string;
      targetVersion: number;
      teammateSlug?: string | undefined;
      allowedWritePaths?: string[] | undefined;
      reason?: string | undefined;
    },
  ): Promise<{ page: WikiPageRecord; revertedFromVersion: number }>;
  contextSnapshotCreate(
    ctx: RequestContext,
    input: {
      projectId: string;
      label: string;
      sourceRunId?: string | undefined;
      gitHeadSha?: string | undefined;
      notes?: string | undefined;
    },
  ): Promise<ContextSnapshotRecord>;
  contextSnapshotList(
    ctx: RequestContext,
    input: { projectId: string; limit?: number | undefined },
  ): Promise<ContextSnapshotRecord[]>;
  contextSnapshotGet(ctx: RequestContext, input: { snapshotId: string }): Promise<ContextSnapshotRecord>;
  contextSnapshotDiff(
    ctx: RequestContext,
    input: { projectId: string; fromSnapshotId: string; toSnapshotId: string },
  ): Promise<ContextSnapshotDiff>;
  projectContextLocate(
    ctx: RequestContext,
    input: {
      projectId: string;
      query: string;
      sources?: ProjectContextLocateSource[] | undefined;
      asOfSnapshotId?: string | undefined;
      tags?: string[] | undefined;
      includeHistory?: boolean | undefined;
      expandLinks?: boolean | undefined;
      limit?: number | undefined;
    },
  ): Promise<ProjectContextLocateResult>;
  resolveNodeContextBlock(
    ctx: RequestContext,
    input: {
      projectId: string;
      readWikiPaths: string[];
      pinnedWikiPaths: string[];
      externalWikiRefs?: ExternalWikiRef[] | undefined;
      contextSnapshotId?: string | undefined;
      injectReworkLessons?: boolean | undefined;
      maxContextTokens?: number | undefined;
      expandLinksHops?: 0 | 1 | undefined;
      summaryFallback?: boolean | undefined;
    },
  ): Promise<string>;
  wikiGetGraphSnapshot(
    ctx: RequestContext,
    input: { projectId: string },
  ): Promise<WikiGraphSnapshot>;
  wikiGetNeighbors(
    ctx: RequestContext,
    input: {
      projectId: string;
      path: string;
      depth?: 1 | 2 | undefined;
      includeBacklinks?: boolean | undefined;
    },
  ): Promise<WikiNeighborsResult>;
  listWikiRevisionsForRun(
    ctx: RequestContext,
    input: { projectId: string; runId: string },
  ): Promise<WikiRevisionRecord[]>;

  // B2.10: Multi-Vault Knowledge Spaces & Unified Inbox
  vaultList(
    ctx: RequestContext,
    input?: {
      scope?: KnowledgeVaultScope | undefined;
      storageOrigin?: KnowledgeVaultOrigin | undefined;
    },
  ): Promise<KnowledgeVaultRecord[]>;
  vaultCreate(
    ctx: RequestContext,
    input: {
      scope: KnowledgeVaultScope;
      title: string;
      description?: string | undefined;
      storageOrigin?: KnowledgeVaultOrigin | undefined;
      projectId?: string | undefined;
      pinned?: boolean | undefined;
      readonly?: boolean | undefined;
    },
  ): Promise<KnowledgeVaultRecord>;
  vaultUpdate(
    ctx: RequestContext,
    input: {
      vaultId: string;
      title?: string | undefined;
      description?: string | undefined;
      storageOrigin?: KnowledgeVaultOrigin | undefined;
      pinned?: boolean | undefined;
      readonly?: boolean | undefined;
      mountedProjectIds?: string[] | undefined;
      upsertProjectTitle?: string | undefined;
    },
  ): Promise<KnowledgeVaultRecord>;
  vaultDelete(ctx: RequestContext, input: { vaultId: string }): Promise<{ deleted: boolean }>;
  vaultInboxSummary(
    ctx: RequestContext,
    input?: {
      knownProjects?: Array<{ id: string; name: string; storageOrigin?: KnowledgeVaultOrigin | undefined }> | undefined;
    },
  ): Promise<KnowledgeInboxSummary>;

  /** Compact cache-friendly system appendix combining Memory Index + 3KB Skills Roster + External MCP Roster + Project Hub + Project LLM Wiki. */
  buildPromptEcosystemAppendix(
    ctx: RequestContext,
    input?: {
      workingDir?: string | undefined;
      projectId?: string | undefined;
      boundSkills?: string[] | undefined;
      allowedMcpTools?: string[] | '*' | undefined;
      boundPlugins?: string[] | undefined;
      contextSnapshotId?: string | undefined;
      readProjectMemory?: boolean | undefined;
      teammateId?: string | undefined;
    },
  ): Promise<string>;

  // B2-03: Scheduler & Webhook/Event Triggers (KM-06 / KM-07)
  scheduleUpsert(
    ctx: RequestContext,
    input: {
      scheduleId?: string | undefined;
      name: string;
      enabled?: boolean | undefined;
      triggerKind: ScheduleTriggerKind;
      cronExpr?: string | undefined;
      timezone?: string | undefined;
      exactTiming?: boolean | undefined;
      intervalSec?: number | undefined;
      runAtMs?: number | undefined;
      eventTopic?: string | undefined;
      webhookSecret?: string | undefined;
      concurrencyPolicy?: ScheduleConcurrencyPolicy | undefined;
      actionKind: ScheduleActionKind;
      actionConfig?: Record<string, unknown> | undefined;
    },
  ): Promise<ScheduleRecord>;
  scheduleList(ctx: RequestContext): Promise<ScheduleRecord[]>;
  scheduleDelete(ctx: RequestContext, input: { scheduleId: string }): Promise<{ deleted: boolean }>;
  scheduleToggle(ctx: RequestContext, input: { scheduleId: string; enabled: boolean }): Promise<ScheduleRecord>;
  scheduleListRuns(
    ctx: RequestContext,
    input?: { scheduleId?: string | undefined; limit?: number | undefined },
  ): Promise<ScheduleRunRecord[]>;
  scheduleTriggerManual(
    ctx: RequestContext,
    input: { scheduleId: string; fireKey?: string | undefined },
  ): Promise<{ fired: boolean; duplicate?: boolean; run?: ScheduleRunRecord }>;
  scheduleTriggerWebhook(
    ctx: RequestContext,
    input: {
      scheduleId: string;
      rawBody: string;
      signatureHex: string;
      timestampSec: number;
    },
  ): Promise<{ fired: boolean; duplicate?: boolean; run?: ScheduleRunRecord }>;
  tickSchedules(ctx: RequestContext, nowOverrideMs?: number): Promise<ScheduleRunRecord[]>;
  startSchedulerLoop(ctxFactory: () => RequestContext, pollMs?: number): void;
  stopSchedulerLoop(): void;
}

/** Shared internal dependency bag injected into each cohesive domain slice. */
export interface KmDomainDeps {
  readonly repository: KnowledgeMemoryRepository;
  readonly eventBus?: EventBus | undefined;
  readonly memoryRootDir?: string | undefined;
  readonly assetsRootDir?: string | undefined;
  readonly userSkillsDir?: string | undefined;
  readonly secretCipher: SecretCipherAdapter;
  readonly mcpTransport: McpTransportDriver;
  readonly getNowMs: () => number;
  readonly onScheduleFire?: KnowledgeMemoryServiceOptions['onScheduleFire'] | undefined;
  readonly fastSummarize?: KnowledgeMemoryServiceOptions['fastSummarize'] | undefined;
  readonly defaultPersonalVaultId: (actorUserId: string) => string;
  readonly isPersonalVaultId: (targetId: string) => boolean;
  readonly canReadVault: (
    ctx: RequestContext,
    vault: KnowledgeVaultRecord | undefined,
    targetId?: string,
  ) => boolean;
  readonly assertVaultAccess: (ctx: RequestContext, targetId: string, mode: 'read' | 'write') => void;
  readonly getService: () => KnowledgeMemoryService;
}
