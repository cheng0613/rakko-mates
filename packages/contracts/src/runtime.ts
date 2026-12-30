import { z } from 'zod';

export const RuntimeKindSchema = z.enum(['pi', 'claude-code', 'codex', 'opencode', 'acp', 'cua-external']);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const SidebarTagColorSchema = z.enum([
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'terracotta',
]);
export type SidebarTagColor = z.infer<typeof SidebarTagColorSchema>;

export const ProjectSourceKindSchema = z.enum(['local_dir', 'git_repo']);
export type ProjectSourceKind = z.infer<typeof ProjectSourceKindSchema>;

export const ProjectPreferredModeSchema = z.enum(['workflow', 'orca', 'chat']);
export type ProjectPreferredMode = z.infer<typeof ProjectPreferredModeSchema>;

export const ProjectDeploymentTargetSchema = z.enum(['local', 'cloud_ready']);
export type ProjectDeploymentTarget = z.infer<typeof ProjectDeploymentTargetSchema>;

export const SessionKindSchema = z.enum(['chat', 'project_control', 'orca_lead', 'orca_worker', 'workflow_node', 'flow_copilot']);
export type SessionKind = z.infer<typeof SessionKindSchema>;

export const WorkspaceDriverKindSchema = z.enum(['local_worktree', 'docker_sandbox', 'cloud_runner', 'ssh']);
export type WorkspaceDriverKind = z.infer<typeof WorkspaceDriverKindSchema>;

export const WorktreeCreationPolicySchema = z.enum(['on_demand', 'eager', 'direct']);
export type WorktreeCreationPolicy = z.infer<typeof WorktreeCreationPolicySchema>;

export const GitBranchEntrySchema = z.object({
  name: z.string().min(1),
  isRemote: z.boolean(),
  isCurrent: z.boolean().default(false),
  isRecommended: z.boolean().default(false),
  commitSha: z.string().optional(),
  aheadCount: z.number().int().nonnegative().optional(),
  behindCount: z.number().int().nonnegative().optional(),
});
export type GitBranchEntry = z.infer<typeof GitBranchEntrySchema>;

export const GitExistingWorktreeEntrySchema = z.object({
  path: z.string().min(1),
  relPath: z.string().min(1),
  branch: z.string().min(1),
  commitSha: z.string().optional(),
  dirtyCount: z.number().int().nonnegative(),
  isMain: z.boolean().default(false),
  worktreeId: z.string().optional(),
});
export type GitExistingWorktreeEntry = z.infer<typeof GitExistingWorktreeEntrySchema>;

export const GitWorkspaceSyncStatusSchema = z.enum(['up_to_date', 'behind', 'ahead', 'diverged', 'no_remote', 'unknown']);
export type GitWorkspaceSyncStatus = z.infer<typeof GitWorkspaceSyncStatusSchema>;

export const GitWorkspaceInspectionSchema = z.object({
  isGit: z.boolean(),
  repoRoot: z.string().optional(),
  currentBranch: z.string().optional(),
  defaultRemoteRef: z.string().optional(),
  hasRemote: z.boolean(),
  syncStatus: GitWorkspaceSyncStatusSchema,
  aheadCount: z.number().int().nonnegative().default(0),
  behindCount: z.number().int().nonnegative().default(0),
  existingWorktrees: z.array(GitExistingWorktreeEntrySchema),
  remoteBranches: z.array(GitBranchEntrySchema),
  localBranches: z.array(GitBranchEntrySchema),
  checkedAtMs: z.number().int(),
});
export type GitWorkspaceInspection = z.infer<typeof GitWorkspaceInspectionSchema>;

export const WorktreePolicyStateSchema = z.object({
  globalDefault: WorktreeCreationPolicySchema,
  projectOverride: WorktreeCreationPolicySchema.nullable(),
  effectivePolicy: WorktreeCreationPolicySchema,
  defaultBaseRef: z.string().nullable().optional(),
});
export type WorktreePolicyState = z.infer<typeof WorktreePolicyStateSchema>;

export interface WorkspaceDriverCapability {
  kind: WorkspaceDriverKind;
  available: boolean;
  label: string;
  detail?: string;
}

export const TurnImageAttachmentSchema = z.object({
  type: z.literal('image'),
  data: z.string().min(1),
  mimeType: z.string().min(1),
});
export type TurnImageAttachment = z.infer<typeof TurnImageAttachmentSchema>;

export const ManagedRuntimeManifestSchema = z.object({
  runtime: z.literal('pi'),
  package: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, 'Must be valid SemVer'),
  previousVersion: z.string().nullable(),
  channel: z.enum(['stable', 'beta', 'canary']),
  license: z.string().min(1),
  cliEntry: z.string().min(1),
  minNodeVersion: z.string().min(1),
  bridgeProtocolVersion: z.number().int().positive(),
  verifiedAt: z.string().min(1),
  dist: z.object({
    tarball: z.string().url(),
    integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+=*$/, 'Must be SRI sha512 integrity'),
  }),
});
export type ManagedRuntimeManifest = z.infer<typeof ManagedRuntimeManifestSchema>;

export const RuntimeSelectionModeSchema = z.enum(['bundled', 'managed', 'custom']);
export type RuntimeSelectionMode = z.infer<typeof RuntimeSelectionModeSchema>;

export const RuntimeCurrentPointerSchema = z.object({
  runtime: z.literal('pi'),
  mode: RuntimeSelectionModeSchema,
  activeVersion: z.string().nullable(),
  previousVersion: z.string().nullable(),
  customCliPath: z.string().nullable(),
  updatedAt: z.string().min(1),
});
export type RuntimeCurrentPointer = z.infer<typeof RuntimeCurrentPointerSchema>;

export interface ResolvedPiRuntime {
  runtime: 'pi';
  version: string;
  source: 'session_pin' | 'managed' | 'custom' | 'bundled';
  cliPath: string;
  installRoot: string;
}

export interface NodeHarnessCapability {
  kind: RuntimeKind;
  version: string;
  source: 'bundled' | 'managed' | 'custom';
  healthy: boolean;
}

export interface SessionWorkLedger {
  sessionId: string;
  filesTouched: string[];
  commandsRun: string[];
  conclusions: string[];
  compactedCount: number;
  lastCompactedSeq: number;
  updatedAtMs: number;
}

export type QueuedTurnStatus = 'queued' | 'dispatched' | 'cancelled';

export interface QueuedTurnAttachment {
  name: string;
  mimeType: string;
  dataUrl?: string;
  textExcerpt?: string;
}

export interface QueuedTurnRecord {
  id: string;
  sessionId: string;
  prompt: string;
  attachments?: QueuedTurnAttachment[];
  position: number;
  status: QueuedTurnStatus;
  createdAtMs: number;
}

export interface SessionCheckpointRecord {
  id: string;
  sessionId: string;
  turnId: string;
  seq: number;
  promptPreview: string;
  gitRef?: string;
  workingDir: string;
  createdAtMs: number;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  seq: number;
  role: string;
  snippet: string;
  createdAtMs: number;
}
