import { z } from 'zod';

/** A4-01: Cross-engine long-term memory contracts (KM-01 / KM-02 / CT-10). */
export const MEMORY_INDEX_SOFT_LIMIT_BYTES = 4_096;
export const MEMORY_INDEX_HARD_LIMIT_BYTES = 12_288;
export const MEMORY_SHARD_SOFT_LIMIT_BYTES = 8_192;
export const MEMORY_SHARD_HARD_LIMIT_BYTES = 32_768;

export const MemoryScopeSchema = z.enum(['user', 'project', 'teammate']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryCategorySchema = z.enum(['user', 'feedback', 'project', 'reference']);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryEntryRecordSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  scopeKey: z.string().min(1),
  category: MemoryCategorySchema,
  name: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  body: z.string(),
  updatedDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  updatedAtMs: z.number().int(),
});
export type MemoryEntryRecord = z.infer<typeof MemoryEntryRecordSchema>;

export const MemoryIndexBudgetSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  softLimitBytes: z.number().int().positive(),
  hardLimitBytes: z.number().int().positive(),
  warning: z.enum(['index-size-exceeded']).optional(),
});
export type MemoryIndexBudget = z.infer<typeof MemoryIndexBudgetSchema>;

export const PromptMemoryIndexSchema = z.object({
  userMarkdown: z.string(),
  projectMarkdown: z.string(),
  combinedMarkdown: z.string(),
  canonicalProjectRoot: z.string().optional(),
  projectEligible: z.boolean(),
  userBudget: MemoryIndexBudgetSchema,
  projectBudget: MemoryIndexBudgetSchema,
  entryCount: z.number().int().nonnegative(),
});
export type PromptMemoryIndex = z.infer<typeof PromptMemoryIndexSchema>;

export const MemorySearchHitSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  category: MemoryCategorySchema,
  name: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  snippet: z.string(),
  updatedDay: z.string(),
  rank: z.number(),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const MemoryWriteResultSchema = z.object({
  entry: MemoryEntryRecordSchema,
  warning: z.enum(['index-size-exceeded', 'shard-size-exceeded']).optional(),
  warningDetail: z
    .object({
      sizeBytes: z.number().int().nonnegative(),
      softLimitBytes: z.number().int().positive(),
      hardLimitBytes: z.number().int().positive(),
    })
    .optional(),
});
export type MemoryWriteResult = z.infer<typeof MemoryWriteResultSchema>;

/** A4-02: Skills progressive disclosure & project trust gate contracts (KM-04). */
export const SKILLS_ROSTER_BUDGET_BYTES = 3_072;

export const SkillSourceLayerSchema = z.enum(['builtin', 'workspace', 'project', 'user']);
export type SkillSourceLayer = z.infer<typeof SkillSourceLayerSchema>;

export const SkillSummarySchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  layer: SkillSourceLayerSchema,
  sourcePath: z.string().optional(),
  updatedAtMs: z.number().int().optional(),
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillDocumentSchema = SkillSummarySchema.extend({
  content: z.string(),
  supportingFiles: z.array(z.string()).default([]),
});
export type SkillDocument = z.infer<typeof SkillDocumentSchema>;

export const SkillListResultSchema = z.object({
  skills: z.array(SkillSummarySchema),
  rosterMarkdown: z.string(),
  rosterBytes: z.number().int().nonnegative(),
  rosterBudgetBytes: z.number().int().positive(),
  truncatedCount: z.number().int().nonnegative(),
  canonicalProjectRoot: z.string().optional(),
  projectTrusted: z.boolean(),
  untrustedProjectSkillCount: z.number().int().nonnegative(),
});
export type SkillListResult = z.infer<typeof SkillListResultSchema>;

export const ProjectTrustRecordSchema = z.object({
  workspaceId: z.string().min(1),
  canonicalRepoRoot: z.string().min(1),
  trusted: z.boolean(),
  trustedByUserId: z.string().min(1),
  updatedAtMs: z.number().int(),
});
export type ProjectTrustRecord = z.infer<typeof ProjectTrustRecordSchema>;

/** A4-03: External MCP Gateway & anti-tool-poisoning fingerprint contracts (KM-05). */
export const McpTransportKindSchema = z.enum(['stdio', 'streamable-http']);
export type McpTransportKind = z.infer<typeof McpTransportKindSchema>;

export const McpToolFingerprintStatusSchema = z.enum(['approved', 'schema_drifted']);
export type McpToolFingerprintStatus = z.infer<typeof McpToolFingerprintStatusSchema>;

export const McpServerRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  transport: McpTransportKindSchema,
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().optional(),
  hasSecrets: z.boolean(),
  enabled: z.boolean(),
  allowedTools: z.array(z.string()).optional(),
  lastSyncedAtMs: z.number().int().optional(),
  lastError: z.string().optional(),
  toolCount: z.number().int().nonnegative().default(0),
  driftedToolCount: z.number().int().nonnegative().default(0),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

export const McpToolFingerprintRecordSchema = z.object({
  serverId: z.string().min(1),
  serverSlug: z.string().min(1),
  toolName: z.string().min(1),
  description: z.string(),
  inputSchemaJson: z.string(),
  sha256: z.string().min(1),
  status: McpToolFingerprintStatusSchema,
  driftedDescription: z.string().optional(),
  driftedInputSchemaJson: z.string().optional(),
  driftedSha256: z.string().optional(),
  approvedAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type McpToolFingerprintRecord = z.infer<typeof McpToolFingerprintRecordSchema>;

export const McpToolRosterEntrySchema = z.object({
  serverId: z.string().min(1),
  serverSlug: z.string().min(1),
  serverName: z.string().min(1),
  toolName: z.string().min(1),
  qualifiedName: z.string().min(1),
  shortDescription: z.string(),
  status: McpToolFingerprintStatusSchema,
  sha256: z.string().min(1),
});
export type McpToolRosterEntry = z.infer<typeof McpToolRosterEntrySchema>;

export const McpToolCallResultSchema = z.object({
  serverId: z.string().min(1),
  toolName: z.string().min(1),
  isError: z.boolean(),
  content: z.unknown(),
});
export type McpToolCallResult = z.infer<typeof McpToolCallResultSchema>;

/** B0-01: Project Asset Hub, Lightweight FTS5 Knowledge Base & Context Timeline contracts (KM-03 / SEC-08). */
export const ProjectAssetKindSchema = z.enum(['static', 'document', 'artifact', 'image']);
export type ProjectAssetKind = z.infer<typeof ProjectAssetKindSchema>;

export const ProjectAssetRecordSchema = z.object({
  id: z.string().min(1),
  /** Canonical project-scoped reference URI: asset://<projectId>/<assetId> */
  uri: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  kind: ProjectAssetKindSchema,
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  textIndexed: z.boolean(),
  sourceSessionId: z.string().optional(),
  sourceRunId: z.string().optional(),
  sourceNodeId: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type ProjectAssetRecord = z.infer<typeof ProjectAssetRecordSchema>;

export const ProjectAssetContentSchema = z.object({
  asset: ProjectAssetRecordSchema,
  textContent: z.string().optional(),
  dataBase64: z.string().optional(),
});
export type ProjectAssetContent = z.infer<typeof ProjectAssetContentSchema>;

export const KbOwnerKindSchema = z.enum(['project', 'workspace', 'hosted_app', 'teammate']);
export type KbOwnerKind = z.infer<typeof KbOwnerKindSchema>;

export const KnowledgeBaseRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  ownerKind: KbOwnerKindSchema,
  ownerId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(''),
  docCount: z.number().int().nonnegative().default(0),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type KnowledgeBaseRecord = z.infer<typeof KnowledgeBaseRecordSchema>;

export const KbDocumentRecordSchema = z.object({
  id: z.string().min(1),
  kbId: z.string().min(1),
  workspaceId: z.string().min(1),
  sourceName: z.string().min(1),
  mimeType: z.string().min(1),
  sha256: z.string().min(1),
  activeVersion: z.number().int().positive(),
  chunkCount: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
  assetId: z.string().optional(),
  updatedAtMs: z.number().int(),
});
export type KbDocumentRecord = z.infer<typeof KbDocumentRecordSchema>;

export const KbSearchHitSchema = z.object({
  chunkId: z.string().min(1),
  kbId: z.string().min(1),
  kbSlug: z.string().min(1),
  docId: z.string().min(1),
  sourceName: z.string().min(1),
  docVersion: z.number().int().positive(),
  chunkIndex: z.number().int().nonnegative(),
  headingPath: z.string().optional(),
  content: z.string(),
  rank: z.number(),
  /** SEC-08: Always wrapped with <retrieved_document kb="..." source="..." trusted="false"> */
  wrappedXml: z.string().min(1),
});
export type KbSearchHit = z.infer<typeof KbSearchHitSchema>;

export const KbSearchResultSchema = z.object({
  hits: z.array(KbSearchHitSchema),
  promptBlock: z.string(),
});
export type KbSearchResult = z.infer<typeof KbSearchResultSchema>;

export const ProjectContextKindSchema = z.enum(['work_ledger', 'handover', 'turn_summary', 'note']);
export type ProjectContextKind = z.infer<typeof ProjectContextKindSchema>;

export const ProjectContextEntrySchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  kind: ProjectContextKindSchema,
  sourceSessionId: z.string().optional(),
  sourceRunId: z.string().optional(),
  sourceNodeId: z.string().optional(),
  title: z.string().min(1),
  summary: z.string(),
  filesTouched: z.array(z.string()).default([]),
  commandsRun: z.array(z.string()).default([]),
  assetUris: z.array(z.string()).default([]),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type ProjectContextEntry = z.infer<typeof ProjectContextEntrySchema>;

/** B2.5: Project LLM Wiki (raw/ assets + wiki/ linked Markdown + log.md) contracts. */
export const WikiPageRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  /** Canonical normalized path inside project wiki, e.g. "wiki/index.md", "wiki/features/auth.md" */
  path: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().default(''),
  content: z.string(),
  /** Extracted [[wiki-link]] targets */
  links: z.array(z.string()).default([]),
  /** Referenced raw/ asset:// URIs */
  sourceAssetUris: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  version: z.number().int().positive(),
  updatedBy: z.string().min(1),
  updatedByTeammate: z.string().optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type WikiPageRecord = z.infer<typeof WikiPageRecordSchema>;

export const WikiLogActionSchema = z.enum(['create', 'update', 'delete', 'ingest', 'query', 'lint', 'export']);
export type WikiLogAction = z.infer<typeof WikiLogActionSchema>;

export const WikiLogEntrySchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  action: WikiLogActionSchema,
  pagePath: z.string().min(1),
  summary: z.string(),
  actor: z.string().min(1),
  teammateSlug: z.string().optional(),
  sourceRunId: z.string().optional(),
  createdAtMs: z.number().int(),
});
export type WikiLogEntry = z.infer<typeof WikiLogEntrySchema>;

export const WikiSearchHitSchema = z.object({
  pageId: z.string().min(1),
  path: z.string().min(1),
  title: z.string().min(1),
  snippet: z.string(),
  rank: z.number(),
  updatedAtMs: z.number().int(),
});
export type WikiSearchHit = z.infer<typeof WikiSearchHitSchema>;

export const WikiLintIssueKindSchema = z.enum([
  'broken_link',
  'orphan_page',
  'unreferenced_asset',
  'missing_index',
  'missing_schema',
]);
export type WikiLintIssueKind = z.infer<typeof WikiLintIssueKindSchema>;

export const WikiLintIssueSchema = z.object({
  kind: WikiLintIssueKindSchema,
  pagePath: z.string().min(1),
  target: z.string().optional(),
  message: z.string().min(1),
});
export type WikiLintIssue = z.infer<typeof WikiLintIssueSchema>;

export const WikiLintReportSchema = z.object({
  projectId: z.string().min(1),
  checkedPages: z.number().int().nonnegative(),
  checkedAssets: z.number().int().nonnegative(),
  issues: z.array(WikiLintIssueSchema),
  checkedAtMs: z.number().int(),
});
export type WikiLintReport = z.infer<typeof WikiLintReportSchema>;

export const WikiIndexPromptBlockSchema = z.object({
  projectId: z.string().min(1),
  pageCount: z.number().int().nonnegative(),
  assetCount: z.number().int().nonnegative(),
  promptBlock: z.string(),
  truncated: z.boolean(),
  bytes: z.number().int().nonnegative(),
});
export type WikiIndexPromptBlock = z.infer<typeof WikiIndexPromptBlockSchema>;

/** B2.6-C: Immutable Wiki Page Revisions, Context Milestones & Unified L0/L1/L2 Locator. */
export const WikiRevisionRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  path: z.string().min(1),
  version: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string().default(''),
  content: z.string(),
  contentSha256: z.string().min(1),
  links: z.array(z.string()).default([]),
  sourceAssetUris: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  actor: z.string().min(1),
  teammateSlug: z.string().optional(),
  sourceRunId: z.string().optional(),
  sourceNodeId: z.string().optional(),
  commitMessage: z.string().default(''),
  createdAtMs: z.number().int(),
});
export type WikiRevisionRecord = z.infer<typeof WikiRevisionRecordSchema>;

export const WikiDiffLineSchema = z.object({
  kind: z.enum(['same', 'add', 'remove']),
  text: z.string(),
  oldLine: z.number().int().positive().optional(),
  newLine: z.number().int().positive().optional(),
});
export type WikiDiffLine = z.infer<typeof WikiDiffLineSchema>;

export const WikiDiffResultSchema = z.object({
  projectId: z.string().min(1),
  path: z.string().min(1),
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  addedLines: z.number().int().nonnegative(),
  removedLines: z.number().int().nonnegative(),
  lines: z.array(WikiDiffLineSchema),
  unifiedText: z.string(),
});
export type WikiDiffResult = z.infer<typeof WikiDiffResultSchema>;

export const ContextSnapshotRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  label: z.string().min(1),
  sourceRunId: z.string().optional(),
  gitHeadSha: z.string().optional(),
  /** Map of normalized wiki path -> pinned version number at snapshot time */
  wikiManifest: z.record(z.number().int().positive()).default({}),
  assetUris: z.array(z.string()).default([]),
  notes: z.string().default(''),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
});
export type ContextSnapshotRecord = z.infer<typeof ContextSnapshotRecordSchema>;

export const ContextSnapshotDiffItemSchema = z.object({
  path: z.string().min(1),
  change: z.enum(['added', 'removed', 'modified']),
  fromVersion: z.number().int().positive().optional(),
  toVersion: z.number().int().positive().optional(),
});
export type ContextSnapshotDiffItem = z.infer<typeof ContextSnapshotDiffItemSchema>;

export const ContextSnapshotDiffSchema = z.object({
  projectId: z.string().min(1),
  fromSnapshotId: z.string().min(1),
  toSnapshotId: z.string().min(1),
  wikiChanges: z.array(ContextSnapshotDiffItemSchema),
  addedAssets: z.array(z.string()),
  removedAssets: z.array(z.string()),
});
export type ContextSnapshotDiff = z.infer<typeof ContextSnapshotDiffSchema>;

export const ProjectContextLocateSourceSchema = z.enum(['wiki', 'wiki_history', 'asset', 'context_timeline']);
export type ProjectContextLocateSource = z.infer<typeof ProjectContextLocateSourceSchema>;

export const ProjectContextLocateHitSchema = z.object({
  source: ProjectContextLocateSourceSchema,
  /** Stable addressable coordinate: wiki://path@vN | asset://proj/id | ctx://id */
  coordinate: z.string().min(1),
  title: z.string().min(1),
  path: z.string().optional(),
  version: z.number().int().positive().optional(),
  snippet: z.string(),
  score: z.number(),
  tags: z.array(z.string()).default([]),
  sourceRunId: z.string().optional(),
  sourceNodeId: z.string().optional(),
  viaLinkFrom: z.string().optional(),
  viaRelation: z.enum(['outbound_link', 'backlink']).optional(),
  updatedAtMs: z.number().int(),
});
export type ProjectContextLocateHit = z.infer<typeof ProjectContextLocateHitSchema>;

export const ProjectContextLocateResultSchema = z.object({
  projectId: z.string().min(1),
  query: z.string(),
  asOfSnapshotId: z.string().optional(),
  hits: z.array(ProjectContextLocateHitSchema),
  totalSourcesChecked: z.number().int().nonnegative(),
});
export type ProjectContextLocateResult = z.infer<typeof ProjectContextLocateResultSchema>;

/** B2.7-1: 6-Layer Project LLM Wiki taxonomy (L0–L5), cross-project readonly refs, and archival snapshot result. */
export const WikiLayerIdSchema = z.enum([
  'L0_index',
  'L1_raw',
  'L2_domain',
  'L3_orchestration',
  'L4_activity',
  'L5_archive',
]);
export type WikiLayerId = z.infer<typeof WikiLayerIdSchema>;

export const WIKI_LAYER_META: Record<WikiLayerId, { code: string; label: string; description: string }> = {
  L0_index: { code: 'L0', label: '索引地图', description: '项目宪法、总览与双链导航（默认注入上下文）' },
  L1_raw: { code: 'L1', label: '原始资产', description: '原型图、截图、PRD 等只追加不可变静态资产' },
  L2_domain: { code: 'L2', label: '领域规格', description: '需求、架构、契约与 ADR 活文档' },
  L3_orchestration: { code: 'L3', label: '编排与经验', description: 'SOP 绑定、伙伴约定与审批返工教训' },
  L4_activity: { code: 'L4', label: '对话与轨迹', description: '会话 Work Ledger、SOP 运行摘要与操作账本' },
  L5_archive: { code: 'L5', label: '快照与归档', description: '里程碑不可变快照与结项归档报告' },
};

export function classifyWikiPathLayer(rawPath: string): WikiLayerId {
  const p = rawPath.trim().replace(/^\/+/, '').toLowerCase();
  if (p.startsWith('raw/') || p.startsWith('asset://')) return 'L1_raw';
  if (p === 'wiki/index.md' || p === 'wiki/overview.md' || p === 'index.md' || p === 'overview.md') return 'L0_index';
  if (p.startsWith('wiki/workflows/') || p.startsWith('wiki/teammates/') || p.startsWith('wiki/lessons/')) {
    return 'L3_orchestration';
  }
  if (p.startsWith('wiki/sessions/') || p.startsWith('wiki/runs/') || p === 'wiki/log.md') {
    return 'L4_activity';
  }
  if (p.startsWith('wiki/archive/') || p.startsWith('snapshots/')) {
    return 'L5_archive';
  }
  return 'L2_domain';
}

export const ExternalWikiRefSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string().optional(),
  paths: z.array(z.string().min(1)).default([]),
  snapshotId: z.string().min(1).optional(),
});
export type ExternalWikiRef = z.infer<typeof ExternalWikiRefSchema>;

export const WikiArchiveResultSchema = z.object({
  projectId: z.string().min(1),
  archivePagePath: z.string().min(1),
  snapshotId: z.string().min(1),
  pagesCount: z.number().int().nonnegative(),
  assetsCount: z.number().int().nonnegative(),
  archivedAtMs: z.number().int(),
});
export type WikiArchiveResult = z.infer<typeof WikiArchiveResultSchema>;

/** B2.8: Mainstream 3-layer LLM Wiki (SCHEMA.md + raw/ + wiki/) sections, Ingest & cross-project search contracts. */
export const WikiSectionIdSchema = z.enum(['schema', 'navigation', 'sources', 'concepts', 'entities', 'outputs']);
export type WikiSectionId = z.infer<typeof WikiSectionIdSchema>;

export const WIKI_SECTION_META: Record<WikiSectionId, { label: string; folder: string; description: string }> = {
  schema: { label: '公约 (SCHEMA.md)', folder: 'SCHEMA.md', description: '项目 Wiki 约定、页面模板与 Ingest/Query/Lint 规则' },
  navigation: { label: '总目录与日志', folder: 'wiki/index.md · log.md', description: '内容总目录与标准只追加时间线日志' },
  sources: { label: '原典摘要 (sources/)', folder: 'wiki/sources/', description: '由 raw/ 不可变原典 Ingest 编译生成的摘要页' },
  concepts: { label: '主题与规格 (concepts/)', folder: 'wiki/concepts/', description: '项目概览、需求拆解、架构设计与核心概念' },
  entities: { label: '实体与分工 (entities/)', folder: 'wiki/entities/', description: '模块、接口、SOP 绑定与伙伴职责' },
  outputs: { label: '产出与归档 (outputs/)', folder: 'wiki/outputs/', description: '高价值问答沉淀、SOP 运行总结与结项归档' },
};

export function classifyWikiSection(rawPath: string): WikiSectionId {
  const p = rawPath.trim().replace(/^\/+/, '').toLowerCase();
  if (p === 'schema.md' || p === 'wiki/schema.md') return 'schema';
  if (p === 'wiki/index.md' || p === 'wiki/log.md' || p === 'index.md' || p === 'log.md') return 'navigation';
  if (p.startsWith('wiki/sources/')) return 'sources';
  if (
    p.startsWith('wiki/entities/') ||
    p.startsWith('wiki/workflows/') ||
    p.startsWith('wiki/teammates/')
  ) {
    return 'entities';
  }
  if (
    p.startsWith('wiki/outputs/') ||
    p.startsWith('wiki/runs/') ||
    p.startsWith('wiki/sessions/') ||
    p.startsWith('wiki/archive/')
  ) {
    return 'outputs';
  }
  return 'concepts';
}

export const WikiIngestResultSchema = z.object({
  projectId: z.string().min(1),
  assetId: z.string().min(1),
  assetUri: z.string().min(1),
  sourcePagePath: z.string().min(1),
  sourcePageVersion: z.number().int().positive(),
  updatedIndex: z.boolean(),
  compiledBy: z.enum(['llm_fast', 'deterministic']),
  summary: z.string(),
});
export type WikiIngestResult = z.infer<typeof WikiIngestResultSchema>;

export const CrossProjectSearchHitSchema = z.object({
  projectId: z.string().min(1),
  source: z.enum(['wiki', 'raw_source']),
  path: z.string().min(1),
  title: z.string().min(1),
  snippet: z.string(),
  assetUri: z.string().optional(),
  version: z.number().int().positive().optional(),
  updatedAtMs: z.number().int(),
});
export type CrossProjectSearchHit = z.infer<typeof CrossProjectSearchHitSchema>;

/** B2.9: Lightweight Native Knowledge Graph & 1-2 hop bidirectional neighbor query contracts. */
export const WikiGraphNodeKindSchema = z.enum(['raw_asset', 'wiki_page', 'workflow_node', 'teammate']);
export type WikiGraphNodeKind = z.infer<typeof WikiGraphNodeKindSchema>;

export const WikiGraphEdgeKindSchema = z.enum(['compiled_from', 'wikilink', 'pins', 'reads', 'writes']);
export type WikiGraphEdgeKind = z.infer<typeof WikiGraphEdgeKindSchema>;

export const WikiGraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: WikiGraphNodeKindSchema,
  label: z.string().min(1),
  path: z.string().optional(),
  summary: z.string().default(''),
  section: WikiSectionIdSchema.optional(),
  version: z.number().int().positive().optional(),
  teammateSlug: z.string().optional(),
  workflowId: z.string().optional(),
  workflowSlug: z.string().optional(),
  nodeId: z.string().optional(),
  assetUri: z.string().optional(),
  lintIssue: WikiLintIssueKindSchema.optional(),
  updatedAtMs: z.number().int().optional(),
});
export type WikiGraphNode = z.infer<typeof WikiGraphNodeSchema>;

export const WikiGraphEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  kind: WikiGraphEdgeKindSchema,
  label: z.string().optional(),
});
export type WikiGraphEdge = z.infer<typeof WikiGraphEdgeSchema>;

export const WikiGraphSnapshotSchema = z.object({
  projectId: z.string().min(1),
  nodes: z.array(WikiGraphNodeSchema),
  edges: z.array(WikiGraphEdgeSchema),
  lintCount: z.number().int().nonnegative(),
  generatedAtMs: z.number().int(),
});
export type WikiGraphSnapshot = z.infer<typeof WikiGraphSnapshotSchema>;

export const WikiNeighborEntrySchema = z.object({
  path: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().default(''),
  version: z.number().int().positive().optional(),
  relation: z.enum(['outbound_link', 'backlink', 'raw_source', 'compiled_target']),
  depth: z.number().int().min(1).max(2),
  viaPath: z.string().optional(),
  assetUri: z.string().optional(),
});
export type WikiNeighborEntry = z.infer<typeof WikiNeighborEntrySchema>;

export const WikiNeighborsResultSchema = z.object({
  projectId: z.string().min(1),
  targetPath: z.string().min(1),
  targetTitle: z.string().optional(),
  targetSummary: z.string().default(''),
  depth: z.number().int().min(1).max(2),
  outbound: z.array(WikiNeighborEntrySchema),
  backlinks: z.array(WikiNeighborEntrySchema),
  rawSources: z.array(WikiNeighborEntrySchema),
});
export type WikiNeighborsResult = z.infer<typeof WikiNeighborsResultSchema>;

/** B2.10: Multi-Vault Knowledge Spaces (personal / project / team × local / cloud / synced) & Unified Inbox. */
export const KnowledgeVaultScopeSchema = z.enum(['personal', 'project', 'team']);
export type KnowledgeVaultScope = z.infer<typeof KnowledgeVaultScopeSchema>;

export const KnowledgeVaultOriginSchema = z.enum(['local', 'cloud', 'synced']);
export type KnowledgeVaultOrigin = z.infer<typeof KnowledgeVaultOriginSchema>;

export const KnowledgeVaultRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  scope: KnowledgeVaultScopeSchema,
  title: z.string().min(1).max(120),
  description: z.string().max(400).default(''),
  storageOrigin: KnowledgeVaultOriginSchema.default('local'),
  ownerUserId: z.string().optional(),
  projectId: z.string().optional(),
  pinned: z.boolean().default(false),
  readonly: z.boolean().default(false),
  mountedProjectIds: z.array(z.string()).default([]),
  pageCount: z.number().int().nonnegative().optional(),
  pendingRawCount: z.number().int().nonnegative().optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type KnowledgeVaultRecord = z.infer<typeof KnowledgeVaultRecordSchema>;

export const KnowledgeInboxItemKindSchema = z.enum(['uncompiled_raw', 'orphan_page', 'broken_link']);
export type KnowledgeInboxItemKind = z.infer<typeof KnowledgeInboxItemKindSchema>;

export const KnowledgeInboxItemSchema = z.object({
  id: z.string().min(1),
  vaultId: z.string().min(1),
  vaultTitle: z.string().min(1),
  vaultScope: KnowledgeVaultScopeSchema,
  storageOrigin: KnowledgeVaultOriginSchema,
  kind: KnowledgeInboxItemKindSchema,
  path: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().default(''),
  assetUri: z.string().optional(),
  updatedAtMs: z.number().int(),
});
export type KnowledgeInboxItem = z.infer<typeof KnowledgeInboxItemSchema>;

export const KnowledgeInboxSummarySchema = z.object({
  totalCount: z.number().int().nonnegative(),
  uncompiledRawCount: z.number().int().nonnegative(),
  lintIssueCount: z.number().int().nonnegative(),
  items: z.array(KnowledgeInboxItemSchema),
});
export type KnowledgeInboxSummary = z.infer<typeof KnowledgeInboxSummarySchema>;
