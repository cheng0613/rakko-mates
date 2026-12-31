import { z } from 'zod';
import { ExternalWikiRefSchema } from './knowledge-memory.js';

export const WorkflowVisibilitySchema = z.enum(['personal', 'workspace', 'org']);
export type WorkflowVisibility = z.infer<typeof WorkflowVisibilitySchema>;

export const WorkflowTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual') }),
  z.object({ type: z.literal('webhook'), secretRef: z.string().min(1).optional() }),
  z.object({ type: z.literal('cron'), expr: z.string().min(1) }),
]);
export type WorkflowTrigger = z.infer<typeof WorkflowTriggerSchema>;

export const WorkflowLimitsSchema = z.object({
  maxDurationSec: z.number().int().positive().default(3600),
  maxBudgetUsd: z.number().nonnegative().default(15),
  maxCallDepth: z.number().int().min(1).max(3).default(3),
  maxSteps: z.number().int().positive().default(120),
});
export type WorkflowLimits = z.infer<typeof WorkflowLimitsSchema>;

export const WorkflowInputSpecSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'object', 'array']),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
});

export const WorkflowNodeUiSchema = z.object({
  x: z.number(),
  y: z.number(),
  collapsed: z.boolean().optional(),
  groupId: z.string().optional(),
});

export const WORKFLOW_NODE_TYPES = [
  'teammate_agent',
  'sub_workflow',
  'orca_team',
  'dify_app',
  'cua_action',
  'deterministic',
  'control',
  'human_gate',
] as const;

export const WorkflowNodeTypeSchema = z.enum(WORKFLOW_NODE_TYPES);
export type WorkflowNodeType = z.infer<typeof WorkflowNodeTypeSchema>;

/** B2.6-B: Node-level capability overlay applied on top of a base Teammate profile. */
export const WorkflowCapabilityOverlaySchema = z.object({
  extraSkills: z.array(z.string().min(1)).default([]),
  disabledSkills: z.array(z.string().min(1)).default([]),
  extraMcpTools: z.array(z.string().min(1)).default([]),
  extraPlugins: z.array(z.string().min(1)).default([]),
  permissionMode: z.enum(['read-only', 'workspace-write', 'full-access']).optional(),
  worktreeMode: z.enum(['shared_root', 'isolated_worktree', 'cua_sandbox']).optional(),
  modelGroup: z.string().min(1).optional(),
  promptAppendix: z.string().optional(),
});
export type WorkflowCapabilityOverlay = z.infer<typeof WorkflowCapabilityOverlaySchema>;

/** B2.6-C: SOP-level Context Engineering policy (L0/L1/L2 pinning & auto-snapshots). */
export const WorkflowContextPolicySchema = z.object({
  pinnedWikiPaths: z.array(z.string().min(1)).default([]),
  snapshotMode: z.enum(['live_latest', 'pin_on_run_start']).default('live_latest'),
  maxContextTokens: z.number().int().positive().default(6000),
  autoSnapshotOnComplete: z.boolean().default(true),
});
export type WorkflowContextPolicy = z.infer<typeof WorkflowContextPolicySchema>;

/** B2.6-C / B2.7-1: Node-level Context Engineering policy (Select / Isolate / Write / Compress + Cross-Project Mount). */
export const WorkflowNodeContextConfigSchema = z.object({
  readWikiPaths: z.array(z.string().min(1)).default([]),
  externalWikiRefs: z.array(ExternalWikiRefSchema).optional(),
  upstreamMode: z.enum(['full', 'summary_and_assets', 'selected_nodes']).default('full'),
  upstreamNodeIds: z.array(z.string().min(1)).default([]),
  injectReworkLessons: z.boolean().default(true),
  writeWikiPath: z.string().min(1).optional(),
  maxContextTokens: z.number().int().positive().optional(),
  /** B2.9: Auto-attach 1-hop outbound + backlink neighbor summaries (0 disables, 1 default). */
  expandLinksHops: z.number().int().min(0).max(1).optional(),
  /** B2.9: Gracefully downgrade readWikiPaths to compact summary + coordinate when approaching token budget. */
  summaryFallback: z.boolean().optional(),
});
export type WorkflowNodeContextConfig = z.infer<typeof WorkflowNodeContextConfigSchema>;

export const WorkflowNodeSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, 'Invalid node id'),
  type: WorkflowNodeTypeSchema,
  label: z.string().min(1).optional(),
  config: z.record(z.unknown()).default({}),
  desktopTarget: z.record(z.unknown()).optional(),
  ui: WorkflowNodeUiSchema.optional(),
});
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

export const WorkflowEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  condition: z.string().optional(),
});
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

export const WorkflowDslV1Schema = z.object({
  apiVersion: z.literal('rakko.dev/v1'),
  kind: z.literal('Workflow'),
  metadata: z.object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid workflow slug'),
    name: z.string().min(1).optional(),
    version: z.number().int().positive().default(1),
    visibility: WorkflowVisibilitySchema.default('workspace'),
  }),
  triggers: z.array(WorkflowTriggerSchema).default([{ type: 'manual' }]),
  limits: WorkflowLimitsSchema.default({}),
  contextPolicy: WorkflowContextPolicySchema.optional(),
  inputs: z.record(WorkflowInputSpecSchema).default({}),
  nodes: z.array(WorkflowNodeSchema).min(1),
  edges: z.array(WorkflowEdgeSchema).default([]),
});
export type WorkflowDslV1 = z.infer<typeof WorkflowDslV1Schema>;

/** Stage B2-01: LoopForge-style Workflow persistence, Checkpoint Run & Human Gate contracts (Spec 02). */
export const WorkflowDriverSchema = z.enum(['rakko_native', 'dify_external']);
export type WorkflowDriver = z.infer<typeof WorkflowDriverSchema>;

export const WorkflowDefinitionStatusSchema = z.enum(['draft', 'published', 'archived']);
export type WorkflowDefinitionStatus = z.infer<typeof WorkflowDefinitionStatusSchema>;

export const WorkflowRecordSchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  slug: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
  driver: WorkflowDriverSchema,
  isDefault: z.boolean(),
  shadowVersion: z.number().int().positive().optional(),
  status: WorkflowDefinitionStatusSchema,
  visibility: WorkflowVisibilitySchema,
  definition: WorkflowDslV1Schema,
  lastVerifiedRunId: z.string().min(1).optional(),
  lastVerifiedAtMs: z.number().int().optional(),
  /** B2.7-2: Relation to queried projectId when listed in project scope */
  bindingKind: z.enum(['owned', 'bound', 'global']).optional(),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type WorkflowRecord = z.infer<typeof WorkflowRecordSchema>;

export const WorkflowNodeContextModeSchema = z.enum(['fresh', 'resume_on_rework', 'share_run_session']);
export type WorkflowNodeContextMode = z.infer<typeof WorkflowNodeContextModeSchema>;

export const MissingTeammateDraftSchema = z.object({
  slug: z.string().min(1),
  displayName: z.string().min(1),
  kind: z.enum(['ai', 'human']).default('ai'),
  roleCategory: z.enum(['lead', 'developer', 'reviewer', 'tester', 'cua', 'analyst', 'custom']).default('developer'),
  personaPrompt: z.string().default(''),
  permissionMode: z.enum(['read-only', 'workspace-write', 'full-access']).default('workspace-write'),
  boundSkills: z.array(z.string()).default([]),
  reason: z.string().optional(),
});
export type MissingTeammateDraft = z.infer<typeof MissingTeammateDraftSchema>;

export const WorkflowDraftProposalSchema = z.object({
  proposalId: z.string().min(1),
  projectId: z.string().optional(),
  workflowSlug: z.string().optional(),
  summary: z.string().min(1),
  dsl: WorkflowDslV1Schema,
  createdTeammateSlugs: z.array(z.string()).default([]),
  reusedTeammateSlugs: z.array(z.string()).default([]),
  missingTeammates: z.array(MissingTeammateDraftSchema).default([]),
});
export type WorkflowDraftProposal = z.infer<typeof WorkflowDraftProposalSchema>;

/** B2.7-2: Independent project <-> workflow binding preserving each workflow's own wf_* ID. */
export const ProjectWorkflowBindingSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  workflowId: z.string().min(1),
  workflowSlug: z.string().min(1),
  pinnedVersion: z.number().int().positive().optional(),
  isDefault: z.boolean().default(false),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type ProjectWorkflowBinding = z.infer<typeof ProjectWorkflowBindingSchema>;

export const WorkflowRunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_human',
  'succeeded',
  'failed',
  'cancelled',
]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const WorkflowStepStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_human',
  'retrying',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
]);
export type WorkflowStepStatus = z.infer<typeof WorkflowStepStatusSchema>;

export const HumanGateDecisionSchema = z.enum(['approve', 'reject_fail', 'reject_to_node']);
export type HumanGateDecision = z.infer<typeof HumanGateDecisionSchema>;

export const WorkflowStepRunRecordSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  nodeType: WorkflowNodeTypeSchema,
  attempt: z.number().int().positive(),
  status: WorkflowStepStatusSchema,
  sessionId: z.string().min(1).optional(),
  childRunId: z.string().min(1).optional(),
  reusedFromStepId: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  previewAssetUris: z.array(z.string()).default([]),
  costMicros: z.number().int().nonnegative().default(0),
  startedAtMs: z.number().int().optional(),
  finishedAtMs: z.number().int().optional(),
});
export type WorkflowStepRunRecord = z.infer<typeof WorkflowStepRunRecordSchema>;

export const WorkflowRunRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  workflowId: z.string().min(1),
  workflowSlug: z.string().min(1),
  workflowVersion: z.number().int().positive(),
  projectId: z.string().optional(),
  workingDir: z.string().min(1),
  workspaceRunId: z.string().optional(),
  parentRunId: z.string().optional(),
  replayFromNodeId: z.string().optional(),
  contextSnapshotId: z.string().optional(),
  rootRunId: z.string().min(1),
  callStackDepth: z.number().int().nonnegative(),
  actorUserId: z.string().min(1),
  isTestRun: z.boolean().default(false),
  status: WorkflowRunStatusSchema,
  inputs: z.record(z.unknown()).default({}),
  definitionSnapshot: WorkflowDslV1Schema,
  budgetCapMicros: z.number().int().nonnegative(),
  spentMicros: z.number().int().nonnegative().default(0),
  previewUrls: z.array(z.string()).default([]),
  previewAssetUris: z.array(z.string()).default([]),
  pendingGateNodeId: z.string().optional(),
  error: z.string().optional(),
  startedAtMs: z.number().int(),
  finishedAtMs: z.number().int().optional(),
  updatedAtMs: z.number().int(),
});
export type WorkflowRunRecord = z.infer<typeof WorkflowRunRecordSchema>;

/** B2.6-A: Same-screen Human Gate review evidence bundle (Git diff, previews, assets, wiki diffs). */
export const WorkflowGateWikiChangeSchema = z.object({
  path: z.string().min(1),
  title: z.string().min(1),
  version: z.number().int().positive(),
  summary: z.string(),
  diffPreview: z.string().optional(),
});
export type WorkflowGateWikiChange = z.infer<typeof WorkflowGateWikiChangeSchema>;

export const WorkflowGateEvidenceSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  workingDir: z.string().min(1),
  gitBranch: z.string().optional(),
  gitDiff: z.string().default(''),
  changedFiles: z.array(z.string()).default([]),
  previewUrls: z.array(z.string()).default([]),
  previewAssetUris: z.array(z.string()).default([]),
  wikiChanges: z.array(WorkflowGateWikiChangeSchema).default([]),
  childRunId: z.string().optional(),
  collectedAtMs: z.number().int(),
});
export type WorkflowGateEvidence = z.infer<typeof WorkflowGateEvidenceSchema>;
