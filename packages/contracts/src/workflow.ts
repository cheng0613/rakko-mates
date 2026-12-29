import { z } from 'zod';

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
  'orca_team',
  'dify_app',
  'cua_action',
  'deterministic',
  'control',
  'human_gate',
] as const;

export const WorkflowNodeTypeSchema = z.enum(WORKFLOW_NODE_TYPES);
export type WorkflowNodeType = z.infer<typeof WorkflowNodeTypeSchema>;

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
  inputs: z.record(WorkflowInputSpecSchema).default({}),
  nodes: z.array(WorkflowNodeSchema).min(1),
  edges: z.array(WorkflowEdgeSchema).default([]),
});
export type WorkflowDslV1 = z.infer<typeof WorkflowDslV1Schema>;
