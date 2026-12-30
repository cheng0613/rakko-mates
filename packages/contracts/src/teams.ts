import { z } from 'zod';
import { PermissionModeSchema } from './context.js';
import { ExternalWikiRefSchema } from './knowledge-memory.js';
import { OrcaWorktreeModeSchema } from './orca.js';
import { ReasoningEffortSchema, RuntimeKindSchema } from './runtime.js';
import { WorkflowVisibilitySchema } from './workflow.js';

/** Stage B2-02 / B2.5-01: AI & Human Unified Teammates, Project Bindings & TeamBlueprints (Spec 02 §5). */
export const TeammateKindSchema = z.enum(['ai', 'human']);
export type TeammateKind = z.infer<typeof TeammateKindSchema>;

export const HumanTeammateProfileSchema = z.object({
  userId: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  notifyChannel: z.enum(['inbox', 'im', 'email']).default('inbox'),
});
export type HumanTeammateProfile = z.infer<typeof HumanTeammateProfileSchema>;

export const TeammateRoleCategorySchema = z.enum([
  'lead',
  'developer',
  'reviewer',
  'tester',
  'cua',
  'analyst',
  'custom',
]);
export type TeammateRoleCategory = z.infer<typeof TeammateRoleCategorySchema>;

export const TeammateWorktreeModeSchema = z.enum(['shared_root', 'isolated_worktree', 'cua_sandbox']);
export type TeammateWorktreeMode = z.infer<typeof TeammateWorktreeModeSchema>;

export const TeammateModelPolicySchema = z.object({
  primaryRoute: z.string().min(1).default('standard'),
  fallbackRoutes: z.array(z.string().min(1)).default([]),
  reasoningEffort: ReasoningEffortSchema.optional(),
});
export type TeammateModelPolicy = z.infer<typeof TeammateModelPolicySchema>;

export const TeammateRecordSchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid teammate slug'),
  displayName: z.string().min(1),
  avatar: z.string().optional(),
  kind: TeammateKindSchema.default('ai'),
  roleCategory: TeammateRoleCategorySchema,
  visibility: WorkflowVisibilitySchema,
  version: z.number().int().positive(),
  personaPrompt: z.string(),
  defaultHarness: RuntimeKindSchema,
  modelPolicy: TeammateModelPolicySchema,
  permissionMode: PermissionModeSchema,
  worktreeMode: TeammateWorktreeModeSchema,
  boundSkills: z.array(z.string()).default([]),
  allowedMcpTools: z.union([z.literal('*'), z.array(z.string())]).default('*'),
  boundPlugins: z.array(z.string()).default([]),
  cuaEnabled: z.boolean().default(false),
  readProjectMemory: z.boolean().default(true),
  writeProjectMemory: z.boolean().default(false),
  wikiWritePaths: z.array(z.string().min(1)).default(['wiki/**']),
  externalWikiRefs: z.array(ExternalWikiRefSchema).optional(),
  dedicatedMemoryScope: z.string().optional(),
  humanProfile: HumanTeammateProfileSchema.optional(),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type TeammateRecord = z.infer<typeof TeammateRecordSchema>;

export const ProjectTeammateBindingSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  teammateId: z.string().min(1),
  teammateSlug: z.string().min(1),
  roleOverride: z.string().optional(),
  wikiWritePathsOverride: z.array(z.string().min(1)).optional(),
  addedBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type ProjectTeammateBinding = z.infer<typeof ProjectTeammateBindingSchema>;

export const TeamBlueprintMemberSchema = z.object({
  teammateSlug: z.string().min(1),
  label: z.string().optional(),
  count: z.number().int().min(1).max(8).default(1),
  overridePermission: PermissionModeSchema.optional(),
  worktreeMode: OrcaWorktreeModeSchema.optional(),
});
export type TeamBlueprintMember = z.infer<typeof TeamBlueprintMemberSchema>;

export const TeamBlueprintRecordSchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid team blueprint slug'),
  name: z.string().min(1),
  description: z.string().optional(),
  visibility: WorkflowVisibilitySchema,
  version: z.number().int().positive(),
  leadTeammateSlug: z.string().optional(),
  members: z.array(TeamBlueprintMemberSchema).min(1),
  defaultBudgetCapMicros: z.number().int().nonnegative().optional(),
  defaultBatchWindowMs: z.number().int().positive().default(1500),
  collaborationRules: z.string().optional(),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type TeamBlueprintRecord = z.infer<typeof TeamBlueprintRecordSchema>;
