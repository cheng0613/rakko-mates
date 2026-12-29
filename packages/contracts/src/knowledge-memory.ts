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
