import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ExternalWikiRefSchema,
  ID_PREFIXES,
  KbOwnerKindSchema,
  KnowledgeVaultOriginSchema,
  KnowledgeVaultScopeSchema,
  MEMORY_INDEX_HARD_LIMIT_BYTES,
  MEMORY_INDEX_SOFT_LIMIT_BYTES,
  MEMORY_SHARD_HARD_LIMIT_BYTES,
  MEMORY_SHARD_SOFT_LIMIT_BYTES,
  McpTransportKindSchema,
  MemoryCategorySchema,
  MemoryScopeSchema,
  ProjectAssetKindSchema,
  ProjectContextKindSchema,
  ProjectContextLocateSourceSchema,
  RakkoError,
  ScheduleActionKindSchema,
  ScheduleConcurrencyPolicySchema,
  ScheduleTriggerKindSchema,
  classifyWikiSection,
  createPrefixedId,
  type ContextSnapshotDiff,
  type ContextSnapshotDiffItem,
  type ContextSnapshotRecord,
  type CrossProjectSearchHit,
  type ExternalWikiRef,
  type KbDocumentRecord,
  type KbOwnerKind,
  type KbSearchResult,
  type KnowledgeBaseRecord,
  type KnowledgeInboxItem,
  type KnowledgeInboxSummary,
  type KnowledgeVaultOrigin,
  type KnowledgeVaultRecord,
  type KnowledgeVaultScope,
  type McpServerRecord,
  type McpToolCallResult,
  type McpToolFingerprintRecord,
  type McpToolRosterEntry,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryScope,
  type MemorySearchHit,
  type MemoryWriteResult,
  type ProjectAssetContent,
  type ProjectAssetKind,
  type ProjectAssetRecord,
  type ProjectContextEntry,
  type ProjectContextKind,
  type ProjectContextLocateHit,
  type ProjectContextLocateResult,
  type ProjectContextLocateSource,
  type ProjectTrustRecord,
  type PromptMemoryIndex,
  type RequestContext,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTriggerKind,
  type SkillDocument,
  type SkillListResult,
  type WikiArchiveResult,
  type WikiDiffResult,
  type WikiGraphEdge,
  type WikiGraphNode,
  type WikiGraphSnapshot,
  type WikiIndexPromptBlock,
  type WikiIngestResult,
  type WikiLintIssue,
  type WikiLintReport,
  type WikiLogEntry,
  type WikiNeighborEntry,
  type WikiNeighborsResult,
  type WikiPageRecord,
  type WikiRevisionRecord,
  type WikiSearchHit,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import { buildScheduleFireKey, computeLineDiff, computeNextCronTimestamp } from '@rakko/state-machines';
import {
  KnowledgeMemoryRepository,
  type StoredMcpServer,
  type StoredProjectAsset,
  type StoredSchedule,
} from '../db/repository.js';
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
import {
  assertMemoryWritable,
  buildMemoryScopeKey,
  evaluateMemoryIndexBudget,
  formatUtcDay,
  normalizeMemorySlug,
  renderMemoryIndexMarkdown,
  renderMemoryShardMarkdown,
  resolveCanonicalProjectRoot,
  syncMemoryDiskMirror,
} from '../memory.js';
import {
  computeMcpToolFingerprint,
  defaultMcpTransportDriver,
  type McpServerSecrets,
  type McpTransportDriver,
} from '../mcp-gateway.js';
import { buildSkillsListResult, discoverAllSkills } from '../skills.js';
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

export interface SecretCipherAdapter {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

function createEphemeralFallbackCipher(): SecretCipherAdapter {
  const key = crypto.randomBytes(32);
  return {
    encrypt(plaintext: string): string {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
    },
    decrypt(ciphertext: string): string {
      const [, ivB64, tagB64, encB64] = ciphertext.split(':');
      if (!ivB64 || !tagB64 || !encB64) throw new RakkoError('INTERNAL_ERROR', 'Corrupted MCP secret envelope');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');
    },
  };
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

function stripSecrets(server: StoredMcpServer): McpServerRecord {
  const { secretsEnc: _hidden, ...pub } = server;
  return pub;
}

function stripAssetStorage(asset: StoredProjectAsset): ProjectAssetRecord {
  const { blobPath: _b, inlineText: _t, inlineBase64: _d, ...pub } = asset;
  return pub;
}

function parseNameFromFilename(raw: string): { name: string; categoryHint?: MemoryCategory } {
  const cleaned = raw.trim().replace(/\.md$/i, '');
  const m = cleaned.match(/^(user|feedback|project|reference)_(.+)$/);
  if (m) {
    return { categoryHint: m[1] as MemoryCategory, name: normalizeMemorySlug(m[2]!) };
  }
  return { name: normalizeMemorySlug(cleaned) };
}

function resolveDefaultMemoryScope(category: MemoryCategory, explicit?: MemoryScope): MemoryScope {
  if (explicit) return explicit;
  return category === 'user' ? 'user' : 'project';
}

export function createKnowledgeMemoryService(opts: KnowledgeMemoryServiceOptions): KnowledgeMemoryService {
  const { repository, memoryRootDir, assetsRootDir, userSkillsDir } = opts;
  const secretCipher = opts.secretCipher ?? createEphemeralFallbackCipher();
  const mcpTransport = opts.mcpTransport ?? defaultMcpTransportDriver;
  const getNowMs = opts.nowMs ?? (() => Date.now());

  const defaultPersonalVaultId = (actorUserId: string): string =>
    `kvl_personal_${actorUserId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

  const isPersonalVaultId = (targetId: string): boolean => targetId.startsWith('kvl_personal_');

  const canReadVault = (
    ctx: RequestContext,
    vault: KnowledgeVaultRecord | undefined,
    targetId?: string,
  ): boolean => {
    const id = targetId ?? vault?.id ?? '';
    const isPersonal = vault?.scope === 'personal' || isPersonalVaultId(id);
    if (!isPersonal) return true;
    if (ctx.orcaRole === 'worker') return false;
    if (ctx.channelOrigin && !ctx.channelOrigin.verified) return false;
    if (vault?.ownerUserId) {
      if (vault.ownerUserId !== ctx.actorUserId) return false;
    } else if (isPersonalVaultId(id) && id !== defaultPersonalVaultId(ctx.actorUserId)) {
      return false;
    }
    return true;
  };

  const assertVaultAccess = (ctx: RequestContext, targetId: string, mode: 'read' | 'write'): void => {
    const trimmed = targetId.trim();
    if (!trimmed) return;
    const vault = repository.getKnowledgeVault(ctx.workspaceId, trimmed);
    const isPersonal = vault?.scope === 'personal' || isPersonalVaultId(trimmed);
    if (isPersonal) {
      if (ctx.orcaRole === 'worker') {
        throw new RakkoError(
          'FORBIDDEN',
          'Orca Worker sessions are isolated from personal knowledge vaults.',
          { traceId: ctx.traceId },
        );
      }
      if (ctx.channelOrigin && !ctx.channelOrigin.verified) {
        throw new RakkoError(
          'FORBIDDEN',
          'Unverified external sessions cannot access personal knowledge vaults.',
          { traceId: ctx.traceId },
        );
      }
      if (vault?.ownerUserId) {
        if (vault.ownerUserId !== ctx.actorUserId) {
          throw new RakkoError('FORBIDDEN', 'Personal knowledge vault belongs to another user.', {
            traceId: ctx.traceId,
          });
        }
      } else if (isPersonalVaultId(trimmed) && trimmed !== defaultPersonalVaultId(ctx.actorUserId)) {
        // Fail closed before the target user's personal vault row has even been materialized
        throw new RakkoError('FORBIDDEN', 'Personal knowledge vault belongs to another user.', {
          traceId: ctx.traceId,
        });
      }
    }
    if (vault && mode === 'write' && vault.readonly) {
      throw new RakkoError('FORBIDDEN', `Knowledge vault "${vault.title}" is read-only.`, {
        traceId: ctx.traceId,
      });
    }
  };

  const decryptSecrets = (server: StoredMcpServer): McpServerSecrets => {
    if (!server.secretsEnc) return {};
    try {
      const json = secretCipher.decrypt(server.secretsEnc);
      const parsed = JSON.parse(json) as McpServerSecrets;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      throw new RakkoError('INTERNAL_ERROR', `Failed to decrypt credentials for MCP server "${server.slug}"`);
    }
  };

  const resolveScopeOrThrow = (
    ctx: RequestContext,
    scope: MemoryScope,
    workingDir?: string,
    teammateId?: string,
  ): { scopeKey: string; heading: string; canonicalProjectRoot?: string } => {
    const resolved = buildMemoryScopeKey(ctx, scope, {
      ...(workingDir ? { workingDir } : {}),
      ...(teammateId ? { teammateId } : {}),
    });
    if (!resolved.eligible || !resolved.scopeKey) {
      throw new RakkoError(
        'INVALID_PARAMS',
        'Project memory is unavailable for ephemeral temporary directories; use scope "user" or open a project directory.',
        { traceId: ctx.traceId },
      );
    }
    const heading =
      scope === 'user'
        ? 'Memory Index — user'
        : scope === 'project'
          ? 'Memory Index — project'
          : 'Memory Index — teammate';
    return {
      scopeKey: resolved.scopeKey,
      heading,
      ...(resolved.canonicalProjectRoot ? { canonicalProjectRoot: resolved.canonicalProjectRoot } : {}),
    };
  };

  const validateAndWriteMemory = (
    ctx: RequestContext,
    scope: MemoryScope,
    scopeKey: string,
    heading: string,
    input: {
      category: MemoryCategory;
      name: string;
      title: string;
      description: string;
      body: string;
      mode?: 'create' | 'update' | 'upsert';
      excludeNames?: Set<string>;
    },
  ): MemoryWriteResult => {
    const slug = normalizeMemorySlug(input.name);
    const title = input.title.trim();
    const description = input.description.replace(/\r?\n/g, ' ').trim();
    const body = input.body.replace(/\r\n/g, '\n').trim();
    if (!title || !description) {
      throw new RakkoError('INVALID_PARAMS', 'Memory title and one-line description are required', {
        traceId: ctx.traceId,
      });
    }

    const existingList = repository
      .listMemoryEntries(scope, scopeKey)
      .filter((e) => !input.excludeNames?.has(e.name));
    const existing = existingList.find((e) => e.name === slug);
    const mode = input.mode ?? 'upsert';
    if (mode === 'create' && existing) {
      throw new RakkoError('ALREADY_EXISTS', `Memory entry "${slug}" already exists in scope "${scope}"`, {
        traceId: ctx.traceId,
      });
    }
    if (mode === 'update' && !existing) {
      throw new RakkoError('NOT_FOUND', `Memory entry "${slug}" not found in scope "${scope}"`, {
        traceId: ctx.traceId,
      });
    }

    const nowMs = getNowMs();
    const updatedDay = formatUtcDay(nowMs);
    const candidateEntry: MemoryEntryRecord = {
      id: existing?.id ?? 'mem_preview',
      scope,
      scopeKey,
      category: input.category,
      name: slug,
      title,
      description,
      body,
      updatedDay,
      updatedAtMs: nowMs,
    };

    const shardBytes = Buffer.byteLength(renderMemoryShardMarkdown(candidateEntry), 'utf8');
    if (shardBytes > MEMORY_SHARD_HARD_LIMIT_BYTES) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Memory shard (${shardBytes} bytes) exceeds hard limit (${MEMORY_SHARD_HARD_LIMIT_BYTES} bytes).`,
        {
          traceId: ctx.traceId,
          details: {
            sizeBytes: shardBytes,
            softLimitBytes: MEMORY_SHARD_SOFT_LIMIT_BYTES,
            hardLimitBytes: MEMORY_SHARD_HARD_LIMIT_BYTES,
          },
        },
      );
    }

    const candidateEntries = [
      ...existingList.filter((e) => e.name !== slug),
      candidateEntry,
    ].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    const candidateIndexMd = renderMemoryIndexMarkdown(candidateEntries, heading);
    const indexBytes = Buffer.byteLength(candidateIndexMd, 'utf8');
    if (indexBytes > MEMORY_INDEX_HARD_LIMIT_BYTES) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Memory index (${indexBytes} bytes) exceeds 12KB hard limit (${MEMORY_INDEX_HARD_LIMIT_BYTES} bytes). Consolidate or delete entries first.`,
        {
          traceId: ctx.traceId,
          details: {
            sizeBytes: indexBytes,
            softLimitBytes: MEMORY_INDEX_SOFT_LIMIT_BYTES,
            hardLimitBytes: MEMORY_INDEX_HARD_LIMIT_BYTES,
          },
        },
      );
    }

    if (input.excludeNames) {
      for (const srcName of input.excludeNames) {
        if (srcName !== slug) {
          repository.deleteMemoryEntry(scope, scopeKey, srcName);
        }
      }
    }

    const saved = repository.upsertMemoryEntry({
      scope,
      scopeKey,
      category: input.category,
      name: slug,
      title,
      description,
      body,
      updatedDay,
      nowMs,
    });

    const latestEntries = repository.listMemoryEntries(scope, scopeKey);
    syncMemoryDiskMirror(memoryRootDir, scope, scopeKey, latestEntries, heading);

    if (indexBytes > MEMORY_INDEX_SOFT_LIMIT_BYTES) {
      return {
        entry: saved,
        warning: 'index-size-exceeded',
        warningDetail: {
          sizeBytes: indexBytes,
          softLimitBytes: MEMORY_INDEX_SOFT_LIMIT_BYTES,
          hardLimitBytes: MEMORY_INDEX_HARD_LIMIT_BYTES,
        },
      };
    }
    if (shardBytes > MEMORY_SHARD_SOFT_LIMIT_BYTES) {
      return {
        entry: saved,
        warning: 'shard-size-exceeded',
        warningDetail: {
          sizeBytes: shardBytes,
          softLimitBytes: MEMORY_SHARD_SOFT_LIMIT_BYTES,
          hardLimitBytes: MEMORY_SHARD_HARD_LIMIT_BYTES,
        },
      };
    }
    return { entry: saved };
  };

  const resolveProjectTrustState = (ctx: RequestContext, workingDir?: string) => {
    const resolved = resolveCanonicalProjectRoot(workingDir);
    const canonicalProjectRoot = resolved.eligible ? resolved.canonicalRoot : undefined;
    const normalizedRoot = canonicalProjectRoot
      ? process.platform === 'win32'
        ? canonicalProjectRoot.replace(/\\/g, '/').toLowerCase()
        : canonicalProjectRoot
      : undefined;
    const trustRecord = normalizedRoot ? repository.getProjectTrust(ctx.workspaceId, normalizedRoot) : null;
    return {
      canonicalProjectRoot,
      normalizedRoot,
      projectTrusted: Boolean(trustRecord?.trusted),
    };
  };

  const syncSingleServerTools = async (
    server: StoredMcpServer,
  ): Promise<{ server: McpServerRecord; tools: McpToolFingerprintRecord[]; driftedCount: number }> => {
    const secrets = decryptSecrets(server);
    try {
      const discovered = await mcpTransport.listTools({
        transport: server.transport,
        ...(server.command ? { command: server.command } : {}),
        args: server.args,
        ...(server.url ? { url: server.url } : {}),
        secrets,
      });
      let driftedCount = 0;

      for (const tool of discovered) {
        const { inputSchemaJson, sha256 } = computeMcpToolFingerprint(tool);
        const existing = repository.getToolFingerprint(server.id, server.slug, tool.name);
        if (!existing) {
          repository.upsertApprovedToolFingerprint({
            serverId: server.id,
            toolName: tool.name,
            description: tool.description,
            inputSchemaJson,
            sha256,
          });
        } else if (existing.sha256 !== sha256) {
          // KM-05: Tool description or schema mutated without approval -> freeze immediately!
          driftedCount += 1;
          repository.markToolFingerprintDrifted({
            serverId: server.id,
            toolName: tool.name,
            driftedDescription: tool.description,
            driftedInputSchemaJson: inputSchemaJson,
            driftedSha256: sha256,
          });
        } else if (existing.status === 'schema_drifted') {
          driftedCount += 1;
        }
      }

      repository.updateMcpServerSyncMeta(server.id, { lastSyncedAtMs: getNowMs(), lastError: null });
      const updatedServer = repository.getMcpServerById(server.id)!;
      const tools = repository.listToolFingerprints(server.id, server.slug);
      return {
        server: stripSecrets(updatedServer),
        tools,
        driftedCount: tools.filter((t) => t.status === 'schema_drifted').length,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      repository.updateMcpServerSyncMeta(server.id, { lastError: msg });
      throw err;
    }
  };

  const service: KnowledgeMemoryService = {
    repository,

    async getPromptMemoryIndex(ctx, input) {
      const userScope = buildMemoryScopeKey(ctx, 'user');
      const userEntries = repository.listMemoryEntries('user', userScope.scopeKey);
      const userMarkdown = renderMemoryIndexMarkdown(userEntries, 'Memory Index — user');

      const projScope = buildMemoryScopeKey(ctx, 'project', {
        ...(input?.workingDir ? { workingDir: input.workingDir } : {}),
      });
      const projectEntries = projScope.eligible
        ? repository.listMemoryEntries('project', projScope.scopeKey)
        : [];
      const projectMarkdown = renderMemoryIndexMarkdown(projectEntries, 'Memory Index — project');

      const combinedParts = [userMarkdown.trim(), projectMarkdown.trim()].filter(Boolean);
      return {
        userMarkdown,
        projectMarkdown,
        combinedMarkdown: combinedParts.join('\n\n'),
        ...(projScope.canonicalProjectRoot ? { canonicalProjectRoot: projScope.canonicalProjectRoot } : {}),
        projectEligible: projScope.eligible,
        userBudget: evaluateMemoryIndexBudget(userMarkdown),
        projectBudget: evaluateMemoryIndexBudget(projectMarkdown),
        entryCount: userEntries.length + projectEntries.length,
      };
    },

    async memoryList(ctx, input) {
      const results: MemoryEntryRecord[] = [];
      if (!input?.scope || input.scope === 'user') {
        const u = buildMemoryScopeKey(ctx, 'user');
        results.push(...repository.listMemoryEntries('user', u.scopeKey));
      }
      if (!input?.scope || input.scope === 'project') {
        const p = buildMemoryScopeKey(ctx, 'project', {
          ...(input?.workingDir ? { workingDir: input.workingDir } : {}),
        });
        if (p.eligible) {
          results.push(...repository.listMemoryEntries('project', p.scopeKey));
        }
      }
      if (input?.scope === 'teammate') {
        const t = buildMemoryScopeKey(ctx, 'teammate', {
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        results.push(...repository.listMemoryEntries('teammate', t.scopeKey));
      }
      return results;
    },

    async memoryRead(ctx, input) {
      const parsed = input.filename
        ? parseNameFromFilename(input.filename)
        : input.name
          ? { name: normalizeMemorySlug(input.name) }
          : null;
      if (!parsed) {
        throw new RakkoError('INVALID_PARAMS', 'Either name or filename is required', { traceId: ctx.traceId });
      }

      const scopesToTry: MemoryScope[] = input.scope ? [input.scope] : ['project', 'user'];
      for (const sc of scopesToTry) {
        const resolved = buildMemoryScopeKey(ctx, sc, {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        if (!resolved.eligible) continue;
        const found = repository.getMemoryEntryByName(sc, resolved.scopeKey, parsed.name);
        if (found) return found;
      }
      throw new RakkoError('NOT_FOUND', `Memory entry "${parsed.name}" not found`, { traceId: ctx.traceId });
    },

    async memorySearch(ctx, input) {
      const targets: Array<{ scope: MemoryScope; scopeKey: string }> = [];
      if (!input.scope || input.scope === 'user') {
        targets.push({ scope: 'user', scopeKey: buildMemoryScopeKey(ctx, 'user').scopeKey });
      }
      if (!input.scope || input.scope === 'project') {
        const p = buildMemoryScopeKey(ctx, 'project', {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
        });
        if (p.eligible) targets.push({ scope: 'project', scopeKey: p.scopeKey });
      }
      return repository.searchMemoryEntries(targets, input.query, input.limit ?? 12);
    },

    async memoryWrite(ctx, input) {
      assertMemoryWritable(ctx);
      const scope = resolveDefaultMemoryScope(input.category, input.scope);
      const { scopeKey, heading } = resolveScopeOrThrow(ctx, scope, input.workingDir, input.teammateId);
      return validateAndWriteMemory(ctx, scope, scopeKey, heading, {
        category: input.category,
        name: input.name,
        title: input.title,
        description: input.description,
        body: input.body,
        ...(input.mode ? { mode: input.mode } : {}),
      });
    },

    async memoryDelete(ctx, input) {
      assertMemoryWritable(ctx);
      const scopesToTry: MemoryScope[] = input.scope ? [input.scope] : ['project', 'user'];
      const slug = normalizeMemorySlug(input.name);
      for (const sc of scopesToTry) {
        const resolved = buildMemoryScopeKey(ctx, sc, {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        if (!resolved.eligible) continue;
        const removed = repository.deleteMemoryEntry(sc, resolved.scopeKey, slug);
        if (removed) {
          const remaining = repository.listMemoryEntries(sc, resolved.scopeKey);
          const heading = sc === 'user' ? 'Memory Index — user' : sc === 'project' ? 'Memory Index — project' : 'Memory Index — teammate';
          syncMemoryDiskMirror(memoryRootDir, sc, resolved.scopeKey, remaining, heading);
          return { deleted: true };
        }
      }
      return { deleted: false };
    },

    async memoryConsolidate(ctx, input) {
      assertMemoryWritable(ctx);
      if (input.sources.length === 0) {
        throw new RakkoError('INVALID_PARAMS', 'At least one source entry is required for consolidation', {
          traceId: ctx.traceId,
        });
      }
      const { scopeKey, heading } = resolveScopeOrThrow(ctx, input.scope, input.workingDir, input.teammateId);
      const excludeNames = new Set(input.sources.map((s) => parseNameFromFilename(s).name));
      const existingBefore = repository.listMemoryEntries(input.scope, scopeKey);
      const matchedCount = existingBefore.filter((e) => excludeNames.has(e.name)).length;

      const writeRes = validateAndWriteMemory(ctx, input.scope, scopeKey, heading, {
        ...input.target,
        mode: 'upsert',
        excludeNames,
      });
      return { ...writeRes, removedCount: matchedCount };
    },

    // --- A4-02 Skills ---

    async listSkills(ctx, input) {
      const trust = resolveProjectTrustState(ctx, input?.workingDir);
      const workspaceSkills = repository.listWorkspaceSkills(ctx.workspaceId);
      const { resolvedMap, untrustedProjectSkillCount } = discoverAllSkills({
        workspaceSkills,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        ...(userSkillsDir ? { userSkillsDir } : {}),
      });
      return buildSkillsListResult({
        resolvedMap,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        untrustedProjectSkillCount,
        ...(input?.budgetBytes !== undefined ? { budgetBytes: input.budgetBytes } : {}),
      });
    },

    async loadSkill(ctx, input) {
      const slug = input.slug.trim().toLowerCase();
      const trust = resolveProjectTrustState(ctx, input.workingDir);
      const workspaceSkills = repository.listWorkspaceSkills(ctx.workspaceId);
      const { resolvedMap } = discoverAllSkills({
        workspaceSkills,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        ...(userSkillsDir ? { userSkillsDir } : {}),
      });
      const found = resolvedMap.get(slug);
      if (!found) {
        throw new RakkoError('NOT_FOUND', `Skill "${slug}" not found or requires project trust approval`, {
          traceId: ctx.traceId,
        });
      }
      return found;
    },

    async saveWorkspaceSkill(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      const row = repository.upsertWorkspaceSkill({
        workspaceId: ctx.workspaceId,
        slug,
        name: input.name.trim() || slug,
        description: input.description.replace(/\r?\n/g, ' ').trim(),
        content: input.content,
      });
      return {
        slug: row.slug,
        name: row.name,
        description: row.description,
        updatedAtMs: row.updatedAtMs,
      };
    },

    async deleteWorkspaceSkill(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      return { deleted: repository.deleteWorkspaceSkill(ctx.workspaceId, slug) };
    },

    async setProjectTrust(ctx, input) {
      const trust = resolveProjectTrustState(ctx, input.workingDir);
      if (!trust.normalizedRoot) {
        throw new RakkoError('INVALID_PARAMS', `Directory "${input.workingDir}" cannot be resolved as a project root`, {
          traceId: ctx.traceId,
        });
      }
      return repository.setProjectTrust({
        workspaceId: ctx.workspaceId,
        canonicalRepoRoot: trust.normalizedRoot,
        trusted: input.trusted,
        trustedByUserId: ctx.actorUserId,
      });
    },

    async listTrustedProjects(ctx) {
      return repository.listTrustedProjects(ctx.workspaceId);
    },

    // --- A4-03 External MCP Gateway ---

    async mcpRegister(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      if (input.transport === 'stdio' && !input.command?.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'stdio MCP server requires a command', { traceId: ctx.traceId });
      }
      if (input.transport === 'streamable-http' && !input.url?.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'streamable-http MCP server requires a URL', { traceId: ctx.traceId });
      }
      let secretsEnc: string | undefined;
      if (input.env || input.headers) {
        secretsEnc = secretCipher.encrypt(
          JSON.stringify({
            ...(input.env ? { env: input.env } : {}),
            ...(input.headers ? { headers: input.headers } : {}),
          }),
        );
      }
      const saved = repository.upsertMcpServer({
        workspaceId: ctx.workspaceId,
        slug,
        name: input.name.trim() || slug,
        transport: input.transport,
        ...(input.command ? { command: input.command.trim() } : {}),
        ...(input.args ? { args: input.args } : {}),
        ...(input.url ? { url: input.url.trim() } : {}),
        ...(secretsEnc !== undefined ? { secretsEnc } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
      });

      if (input.autoSync !== false && saved.enabled) {
        try {
          const synced = await syncSingleServerTools(saved);
          return { server: synced.server, tools: synced.tools };
        } catch {
          // Registration still succeeds even if remote MCP is temporarily offline; lastError is recorded.
          const latest = repository.getMcpServerById(saved.id)!;
          return {
            server: stripSecrets(latest),
            tools: repository.listToolFingerprints(saved.id, saved.slug),
          };
        }
      }
      return {
        server: stripSecrets(saved),
        tools: repository.listToolFingerprints(saved.id, saved.slug),
      };
    },

    async mcpListServers(ctx) {
      return repository.listMcpServers(ctx.workspaceId).map(stripSecrets);
    },

    async mcpDeleteServer(ctx, input) {
      return { deleted: repository.deleteMcpServer(ctx.workspaceId, input.serverId) };
    },

    async mcpSyncTools(ctx, input) {
      const server = repository.getMcpServerById(input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      return syncSingleServerTools(server);
    },

    async mcpListTools(ctx, input) {
      const servers = input?.serverId
        ? [repository.getMcpServerById(input.serverId)].filter(
            (s): s is StoredMcpServer => Boolean(s && s.workspaceId === ctx.workspaceId),
          )
        : repository.listMcpServers(ctx.workspaceId).filter((s) => s.enabled);

      const allowFilter = input?.allowedQualifiedTools ? new Set(input.allowedQualifiedTools) : null;
      const out: McpToolRosterEntry[] = [];
      for (const s of servers) {
        const serverAllow = s.allowedTools ? new Set(s.allowedTools) : null;
        const fps = repository.listToolFingerprints(s.id, s.slug);
        for (const fp of fps) {
          if (serverAllow && !serverAllow.has(fp.toolName)) continue;
          const qualifiedName = `${s.slug}.${fp.toolName}`;
          if (allowFilter && !allowFilter.has(qualifiedName)) continue;
          if (!input?.includeDrifted && fp.status === 'schema_drifted') continue;
          out.push({
            serverId: s.id,
            serverSlug: s.slug,
            serverName: s.name,
            toolName: fp.toolName,
            qualifiedName,
            shortDescription: fp.description.replace(/\s+/g, ' ').trim().slice(0, 120),
            status: fp.status,
            sha256: fp.sha256,
          });
        }
      }
      return out;
    },

    async mcpDescribeTool(ctx, input) {
      const server =
        repository.getMcpServerById(input.serverId) ?? repository.getMcpServerBySlug(ctx.workspaceId, input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" not found on MCP server "${server.slug}"`, {
          traceId: ctx.traceId,
        });
      }
      return fp;
    },

    async mcpCallTool(ctx, input) {
      const server =
        repository.getMcpServerById(input.serverId) ?? repository.getMcpServerBySlug(ctx.workspaceId, input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      if (!server.enabled) {
        throw new RakkoError('FORBIDDEN', `MCP server "${server.slug}" is disabled`, { traceId: ctx.traceId });
      }
      if (server.allowedTools && !server.allowedTools.includes(input.toolName)) {
        throw new RakkoError('FORBIDDEN', `Tool "${input.toolName}" is not in server "${server.slug}" allowlist`, {
          traceId: ctx.traceId,
        });
      }
      const qualified = `${server.slug}.${input.toolName}`;
      if (input.allowedQualifiedTools && !input.allowedQualifiedTools.includes(qualified)) {
        throw new RakkoError('FORBIDDEN', `Tool "${qualified}" is not permitted for this session`, {
          traceId: ctx.traceId,
        });
      }

      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" is not registered; sync server tools first`, {
          traceId: ctx.traceId,
        });
      }
      // KM-05: Hard block any drifted tool until explicitly re-approved by user/admin!
      if (fp.status === 'schema_drifted') {
        throw new RakkoError(
          'MCP_SCHEMA_DRIFTED',
          `Tool "${qualified}" is frozen due to unapproved schema/description drift (SHA-256 mismatch). Review diff and approve before calling.`,
          {
            traceId: ctx.traceId,
            details: {
              serverId: server.id,
              toolName: fp.toolName,
              approvedSha256: fp.sha256,
              driftedSha256: fp.driftedSha256,
            },
          },
        );
      }

      const secrets = decryptSecrets(server);
      const res = await mcpTransport.callTool(
        {
          transport: server.transport,
          ...(server.command ? { command: server.command } : {}),
          args: server.args,
          ...(server.url ? { url: server.url } : {}),
          secrets,
        },
        input.toolName,
        input.arguments ?? {},
      );
      return {
        serverId: server.id,
        toolName: input.toolName,
        isError: res.isError,
        content: res.content,
      };
    },

    async mcpApproveDrift(ctx, input) {
      const server = repository.getMcpServerById(input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" not found on server "${server.slug}"`, {
          traceId: ctx.traceId,
        });
      }
      if (fp.status === 'schema_drifted' && fp.driftedSha256) {
        repository.upsertApprovedToolFingerprint({
          serverId: server.id,
          toolName: fp.toolName,
          description: fp.driftedDescription ?? fp.description,
          inputSchemaJson: fp.driftedInputSchemaJson ?? fp.inputSchemaJson,
          sha256: fp.driftedSha256,
        });
      }
      return repository.getToolFingerprint(server.id, server.slug, fp.toolName)!;
    },

    async buildPromptEcosystemAppendix(ctx, input) {
      const sections: string[] = [];

      // 1. Compact Memory Index (KM-01 / KM-02)
      if (input?.readProjectMemory !== false) {
        const memIdx = await service.getPromptMemoryIndex(ctx, input);
        if (memIdx.combinedMarkdown) {
          sections.push(
            [
              '[Rakko Long-Term Memory Index]',
              'Use memory_read(name) for full details, memory_search(query) to search, and memory_write(...) to persist durable user preferences or project rules.',
              memIdx.combinedMarkdown,
            ].join('\n'),
          );
        }
      }

      // 1b. Teammate dedicated memory notes (if teammateId specified)
      if (input?.teammateId) {
        const tmMems = repository.listMemoryEntries('teammate', input.teammateId);
        if (tmMems.length > 0) {
          sections.push(
            [
              `[Teammate Dedicated Memory (${input.teammateId})]`,
              ...tmMems.slice(0, 12).map((m) => `- ${m.name}: ${m.title} — ${m.description}`),
            ].join('\n'),
          );
        }
      }

      // 2. Compact 3KB Skills Roster (KM-04), honoring teammate boundSkills if configured
      const skillsRes = await service.listSkills(ctx, input);
      if (input?.boundSkills && input.boundSkills.length > 0) {
        const boundSet = new Set(input.boundSkills);
        const matched = skillsRes.skills.filter((s) => boundSet.has(s.slug));
        if (matched.length > 0) {
          sections.push(
            [
              '# Bound Teammate Skills (call skill_load(slug) before applying)',
              ...matched.map((s) => `- ${s.slug}: ${s.description}`),
            ].join('\n'),
          );
        }
      } else if (skillsRes.rosterMarkdown) {
        sections.push(skillsRes.rosterMarkdown.trim());
      }

      // 3. Lightweight External MCP Roster (KM-05), filtered by teammate allowedMcpTools
      const mcpTools = await service.mcpListTools(ctx, {
        includeDrifted: false,
        ...(Array.isArray(input?.allowedMcpTools) ? { allowedQualifiedTools: input.allowedMcpTools } : {}),
      });
      if (mcpTools.length > 0) {
        const mcpLines = [
          '# External MCP Tools (call mcp_describe_tool before mcp_call_tool)',
          ...mcpTools.slice(0, 40).map((t) => `- ${t.qualifiedName}: ${t.shortDescription}`),
        ];
        sections.push(mcpLines.join('\n'));
      }

      if (input?.boundPlugins && input.boundPlugins.length > 0) {
        sections.push(
          [
            '# Bound Node Plugins / Hosted Apps',
            ...input.boundPlugins.map((p) => `- ${p}`),
          ].join('\n'),
        );
      }

      // 4. B0 Lightweight Project Asset Hub & KB Roster (on-demand pointers, zero context bloat)
      if (input?.projectId) {
        const assets = repository.listProjectAssets(ctx.workspaceId, input.projectId, { limit: 15 });
        const kbs = repository.listKnowledgeBases(ctx.workspaceId, {
          ownerKind: 'project',
          ownerId: input.projectId,
        });
        const totalDocs = kbs.reduce((acc, k) => acc + k.docCount, 0);
        const recentCtx = repository.listProjectContextEntries(ctx.workspaceId, input.projectId, 5);
        if (assets.length > 0 || totalDocs > 0 || recentCtx.length > 0) {
          const hubLines: string[] = [
            `# Project Asset Hub & Context (projectId=${input.projectId})`,
            'Use kb_search(query) to search project docs (results wrapped as trusted="false"), project_asset_list/read/put to inspect or save shared artifacts (asset:// URIs), and project_context_list(query?) to inspect prior session work ledgers.',
          ];
          if (totalDocs > 0) {
            hubLines.push(`- Knowledge Base: ${totalDocs} indexed document(s) across ${kbs.length} KB(s)`);
          }
          if (assets.length > 0) {
            hubLines.push(
              `- Project Assets / raw/ (${assets.length} shown): ${assets
                .slice(0, 8)
                .map((a) => `${a.name} (${a.uri})`)
                .join(', ')}`,
            );
          }
          if (recentCtx.length > 0) {
            hubLines.push(
              `- Recent Session Contexts: ${recentCtx
                .slice(0, 4)
                .map((c) => `${c.title} [${c.kind}]`)
                .join(' | ')}`,
            );
          }
          sections.push(hubLines.join('\n'));
        }

        // 5. B2.5 / B2.6 Project LLM Wiki L0 Route Map (<=3KB compact overview)
        const wikiPrompt = await service.wikiGetPromptIndex(ctx, { projectId: input.projectId, maxBytes: 3072 });
        if (wikiPrompt.promptBlock) {
          const pinNote = input.contextSnapshotId
            ? `\n[Context Snapshot Pinned: ${input.contextSnapshotId} — pass asOfSnapshotId="${input.contextSnapshotId}" to project_context_locate for consistent run-start context]`
            : '';
          sections.push(`${wikiPrompt.promptBlock}${pinNote}`);
        }
      }

      return sections.join('\n\n').trim();
    },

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

      const shouldIndex = Boolean(input.indexInKb ?? (kind === 'document' && isText)) && isText && Boolean(decodedText?.trim());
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
          const schemaContent = [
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
          content: [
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
          ].join('\n'),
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
          content: ['# 关联 SOP 流程与伙伴分工', '', '- 在此维护项目绑定的 SOP 流程、AI/真人伙伴职责与协作边界。'].join('\n'),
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
      await service.wikiEnsureIndex(ctx, { projectId });
      const assetContent = await service.assetGet(ctx, {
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

      if (rawText && opts.fastSummarize) {
        try {
          const schemaPage = repository.getWikiPage(ctx.workspaceId, projectId, 'SCHEMA.md');
          const indexPage = repository.getWikiPage(ctx.workspaceId, projectId, 'wiki/index.md');
          const llmOut = await opts.fastSummarize(ctx, {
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
          bodyMd = [
            '## 核心摘要',
            oneLineSummary,
            '',
            '## 关联页面',
            '- [[concepts/overview]]',
          ].join('\n');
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

      const { page } = await service.wikiWrite(ctx, {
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
          await service.wikiWrite(ctx, {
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
      await service.wikiWrite(ctx, {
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
      const fromRev = await service.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.fromVersion });
      const toRev = await service.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.toVersion });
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
      const targetRev = await service.wikiReadVersion(ctx, { projectId, path: pagePath, version: input.targetVersion });
      const { page } = await service.wikiWrite(ctx, {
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
      const fromSnap = await service.contextSnapshotGet(ctx, { snapshotId: input.fromSnapshotId });
      const toSnap = await service.contextSnapshotGet(ctx, { snapshotId: input.toSnapshotId });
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
          const snap = await service.contextSnapshotGet(ctx, { snapshotId: input.asOfSnapshotId });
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
                if (bl.id === top.page.id || blLower === 'wiki/index.md' || blLower === 'wiki/log.md' || blLower === 'schema.md') {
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

      const loadPage = async (wp: string): Promise<WikiPageRecord | null> => {
        const pinnedVer = snap?.wikiManifest[wp];
        return pinnedVer !== undefined
          ? service.wikiRead(ctx, { projectId, path: wp, version: pinnedVer }).catch(() => null)
          : service.wikiRead(ctx, { projectId, path: wp }).catch(() => null);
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
        const lessonsPage = await service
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
        const lessons = recent.filter((e) => /rework|打回|返工|lesson|教训/i.test(`${e.title} ${e.summary}`)).slice(0, 3);
        for (const l of lessons) {
          reworkLines.push(`- ${l.title}: ${l.summary.slice(0, 260)}`);
        }
        if (reworkLines.length > 0) {
          blocks.push(['### Prior Rework Lessons', ...reworkLines.slice(-6)].join('\n'));
        }
      }

      if (input.externalWikiRefs && input.externalWikiRefs.length > 0) {
        const ext = await service.wikiReadCrossProject(ctx, {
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
      const lint = await service.wikiLint(ctx, { projectId });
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

    // --- B2.10: Multi-Vault Knowledge Spaces & Unified Inbox ---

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
          await service.wikiEnsureIndex(ctx, { projectId: defId, projectName: '个人知识库' }).catch(() => {});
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
        await service.wikiEnsureIndex(ctx, { projectId: created.id, projectName: created.title }).catch(() => {});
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
        throw new RakkoError('FORBIDDEN', 'Project knowledge vaults follow project lifecycle and cannot be deleted independently.', {
          traceId: ctx.traceId,
        });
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
        (input?.knownProjects ?? []).map((p) => [p.id, { title: p.name, origin: p.storageOrigin ?? 'local' as KnowledgeVaultOrigin }]),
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
              ? await service.wikiRead(ctx, { projectId: extProjId, path: wp, version: pinnedVer }).catch(() => null)
              : await service.wikiRead(ctx, { projectId: extProjId, path: wp }).catch(() => null);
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
      await service.wikiEnsureIndex(ctx, { projectId, ...(input.projectName ? { projectName: input.projectName } : {}) });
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

      await service.wikiWrite(ctx, {
        projectId,
        path: archivePagePath,
        title,
        summary: `项目结项归档报告（${pages.length} 页文档 / ${assets.length} 份资产）`,
        content,
        tags: ['archive', 'L5'],
        logSummary: `生成项目结项归档总结 ${archivePagePath}`,
      });

      const snapshot = await service.contextSnapshotCreate(ctx, {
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

    // --- B2-03: Scheduler & HMAC Webhook Guard (KM-06 / KM-07) ---

    async scheduleUpsert(ctx, input) {
      const now = getNowMs();
      const enabled = input.enabled ?? true;
      let nextRunAtMs: number | undefined;
      if (enabled) {
        if (input.triggerKind === 'cron') {
          if (!input.cronExpr?.trim()) {
            throw new RakkoError('INVALID_PARAMS', 'cron trigger requires cronExpr', { traceId: ctx.traceId });
          }
          nextRunAtMs = computeNextCronTimestamp(input.cronExpr.trim(), now);
        } else if (input.triggerKind === 'interval') {
          const sec = input.intervalSec ?? 60;
          if (sec < 60) {
            throw new RakkoError('INVALID_PARAMS', 'intervalSec must be at least 60 seconds', { traceId: ctx.traceId });
          }
          nextRunAtMs = now + sec * 1000;
        } else if (input.triggerKind === 'one_shot') {
          if (!input.runAtMs || input.runAtMs <= 0) {
            throw new RakkoError('INVALID_PARAMS', 'one_shot trigger requires runAtMs', { traceId: ctx.traceId });
          }
          nextRunAtMs = input.runAtMs;
        }
      }
      const webhookSecretEnc = input.webhookSecret ? secretCipher.encrypt(input.webhookSecret) : undefined;
      const saved = repository.upsertSchedule({
        ...(input.scheduleId ? { id: input.scheduleId } : {}),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        name: input.name.trim() || '未命名调度',
        enabled,
        triggerKind: input.triggerKind,
        ...(input.cronExpr?.trim() ? { cronExpr: input.cronExpr.trim() } : {}),
        timezone: input.timezone?.trim() || 'UTC',
        exactTiming: Boolean(input.exactTiming),
        ...(input.intervalSec !== undefined ? { intervalSec: input.intervalSec } : {}),
        ...(input.runAtMs !== undefined ? { runAtMs: input.runAtMs } : {}),
        ...(input.eventTopic?.trim() ? { eventTopic: input.eventTopic.trim() } : {}),
        ...(webhookSecretEnc ? { webhookSecretEnc } : {}),
        concurrencyPolicy: input.concurrencyPolicy ?? 'skip',
        actionKind: input.actionKind,
        actionConfig: input.actionConfig ?? {},
        ...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
        createdBy: ctx.actorUserId,
        nowMs: now,
      });
      const { webhookSecretEnc: _omit, ...pub } = saved;
      return pub;
    },

    async scheduleList(ctx) {
      return repository.listSchedules(ctx.workspaceId).map(({ webhookSecretEnc: _omit, ...pub }) => pub);
    },

    async scheduleDelete(ctx, input) {
      return { deleted: repository.deleteSchedule(ctx.workspaceId, input.scheduleId) };
    },

    async scheduleToggle(ctx, input) {
      const existing = repository.getScheduleById(input.scheduleId);
      if (!existing || existing.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      const now = getNowMs();
      let nextRunAtMs: number | null = existing.nextRunAtMs ?? null;
      if (input.enabled && existing.triggerKind === 'cron' && existing.cronExpr) {
        nextRunAtMs = computeNextCronTimestamp(existing.cronExpr, now);
      } else if (input.enabled && existing.triggerKind === 'interval' && existing.intervalSec) {
        nextRunAtMs = now + existing.intervalSec * 1000;
      } else if (!input.enabled) {
        nextRunAtMs = null;
      }
      const updated = repository.updateScheduleRuntime(existing.id, {
        enabled: input.enabled,
        nextRunAtMs,
        updatedAtMs: now,
      })!;
      const { webhookSecretEnc: _omit, ...pub } = updated;
      return pub;
    },

    async scheduleListRuns(ctx, input) {
      return repository.listScheduleRuns(ctx.workspaceId, input?.scheduleId, input?.limit ?? 40);
    },

    async scheduleTriggerManual(ctx, input) {
      const sched = repository.getScheduleById(input.scheduleId);
      if (!sched || sched.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      const now = getNowMs();
      const fireKey = input.fireKey?.trim() || `manual:${sched.id}:${now}`;
      return executeScheduleFire(ctx, sched, fireKey, 'manual', now);
    },

    async scheduleTriggerWebhook(ctx, input) {
      const sched = repository.getScheduleById(input.scheduleId);
      if (!sched || sched.triggerKind !== 'webhook') {
        throw new RakkoError('NOT_FOUND', `Webhook schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      if (!sched.enabled) {
        throw new RakkoError('FORBIDDEN', `Webhook schedule "${sched.id}" is disabled`, { traceId: ctx.traceId });
      }
      // KM-07: ±5 minute anti-replay window + HMAC-SHA256 timingSafeEqual signature check
      const nowMs = getNowMs();
      const skewMs = Math.abs(nowMs - input.timestampSec * 1000);
      if (!Number.isFinite(input.timestampSec) || skewMs > 5 * 60 * 1000) {
        throw new RakkoError('UNAUTHORIZED', 'Webhook timestamp expired or outside ±5 minute replay window', {
          traceId: ctx.traceId,
        });
      }
      if (!sched.webhookSecretEnc) {
        throw new RakkoError('UNAUTHORIZED', 'Webhook schedule has no signing secret configured', {
          traceId: ctx.traceId,
        });
      }
      const secret = secretCipher.decrypt(sched.webhookSecretEnc);
      const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(`${input.timestampSec}.${input.rawBody}`)
        .digest('hex');
      const supplied = input.signatureHex.trim().replace(/^sha256=/i, '').toLowerCase();
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const suppliedBuf = /^[0-9a-f]+$/.test(supplied) ? Buffer.from(supplied, 'hex') : Buffer.alloc(0);
      if (suppliedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
        throw new RakkoError('FORBIDDEN', 'Invalid webhook HMAC-SHA256 signature', { traceId: ctx.traceId });
      }
      const bodyHash = crypto.createHash('sha256').update(input.rawBody).digest('hex').slice(0, 16);
      const fireKey = `wh:${sched.id}:${input.timestampSec}:${bodyHash}`;
      let parsedPayload: unknown = input.rawBody;
      try {
        parsedPayload = JSON.parse(input.rawBody);
      } catch {
        // Raw string payload
      }
      return executeScheduleFire(ctx, sched, fireKey, 'webhook', nowMs, parsedPayload);
    },

    async tickSchedules(ctx, nowOverrideMs) {
      const now = nowOverrideMs ?? getNowMs();
      const due = repository.listDueSchedules(now);
      const runs: ScheduleRunRecord[] = [];
      for (const sched of due) {
        const windowMs = sched.nextRunAtMs ?? now;
        const fireKey = buildScheduleFireKey(sched.id, windowMs);
        let nextRunAtMs: number | null = null;
        let nextEnabled = sched.enabled;
        if (sched.triggerKind === 'cron' && sched.cronExpr) {
          nextRunAtMs = computeNextCronTimestamp(sched.cronExpr, Math.max(now, windowMs));
        } else if (sched.triggerKind === 'interval' && sched.intervalSec) {
          nextRunAtMs = Math.max(now, windowMs) + sched.intervalSec * 1000;
        } else if (sched.triggerKind === 'one_shot') {
          nextEnabled = false;
          nextRunAtMs = null;
        }
        repository.updateScheduleRuntime(sched.id, {
          enabled: nextEnabled,
          lastFiredAtMs: now,
          nextRunAtMs,
          updatedAtMs: now,
        });
        const res = await executeScheduleFire(ctx, sched, fireKey, 'timer', now);
        if (res.run) runs.push(res.run);
      }
      return runs;
    },

    startSchedulerLoop(ctxFactory, pollMs = 15_000) {
      if (schedulerTimer) return;
      schedulerTimer = setInterval(() => {
        void service.tickSchedules(ctxFactory()).catch(() => {});
      }, Math.max(1000, pollMs));
      schedulerTimer.unref?.();
    },

    stopSchedulerLoop() {
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
    },
  };

  let schedulerTimer: ReturnType<typeof setInterval> | null = null;

  async function executeScheduleFire(
    ctx: RequestContext,
    sched: StoredSchedule,
    fireKey: string,
    triggerSource: 'timer' | 'webhook' | 'event' | 'manual',
    nowMs: number,
    webhookPayload?: unknown,
  ): Promise<{ fired: boolean; duplicate?: boolean; run?: ScheduleRunRecord }> {
    const isBusy = repository.hasRunningScheduleRun(sched.id);
    if (isBusy && sched.concurrencyPolicy === 'skip') {
      const skipped = repository.claimScheduleRun({
        scheduleId: sched.id,
        workspaceId: sched.workspaceId,
        fireKey,
        status: 'skipped',
        triggerSource,
        resultSummary: 'Skipped due to concurrency_policy=skip (previous run still active)',
        startedAtMs: nowMs,
        finishedAtMs: nowMs,
      });
      if (!skipped) return { fired: false, duplicate: true };
      return { fired: false, run: skipped };
    }
    if (isBusy && sched.concurrencyPolicy === 'replace') {
      repository.cancelRunningScheduleRuns(sched.id, nowMs);
    }

    const claimed = repository.claimScheduleRun({
      scheduleId: sched.id,
      workspaceId: sched.workspaceId,
      fireKey,
      status: 'running',
      triggerSource,
      startedAtMs: nowMs,
    });
    if (!claimed) {
      return { fired: false, duplicate: true };
    }

    const { webhookSecretEnc: _omit, ...pubSched } = sched;
    try {
      let summary = `Triggered ${sched.actionKind}`;
      if (opts.onScheduleFire) {
        const resText = await opts.onScheduleFire(ctx, pubSched, {
          fireKey,
          triggerSource,
          ...(webhookPayload !== undefined ? { webhookPayload } : {}),
        });
        if (resText) summary = resText;
      }
      if (opts.eventBus) {
        await opts.eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent, getNowMs()),
          topic: 'schedule.fired',
          aggregateId: sched.id,
          aggregateVersion: nowMs,
          orgId: sched.orgId,
          workspaceId: sched.workspaceId,
          traceId: ctx.traceId,
          occurredAt: getNowMs(),
          payload: {
            scheduleId: sched.id,
            fireKey,
            actionSpec: { kind: sched.actionKind, config: sched.actionConfig },
          },
        });
      }
      const done = repository.finishScheduleRun(claimed.id, {
        status: 'succeeded',
        resultSummary: summary,
        finishedAtMs: getNowMs(),
      });
      return { fired: true, run: done ?? claimed };
    } catch (err) {
      const failed = repository.finishScheduleRun(claimed.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        finishedAtMs: getNowMs(),
      });
      return { fired: false, run: failed ?? claimed };
    }
  }

  return service;
}

// --- RPC Schemas & Registration ---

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
