import { z } from 'zod';
import { PermissionModeSchema } from './context.js';
import { RuntimeKindSchema } from './runtime.js';

/** Stage B1: Cindy-aligned Orca multi-agent collaboration contracts (ADR-0003 / Spec 01 v1.1). */
export const OrcaTeamStatusSchema = z.enum(['active', 'ended']);
export type OrcaTeamStatus = z.infer<typeof OrcaTeamStatusSchema>;

export const OrcaWorkerStatusSchema = z.enum([
  'created',
  'idle',
  'running',
  'error',
  'hibernated',
  'archived',
]);
export type OrcaWorkerStatus = z.infer<typeof OrcaWorkerStatusSchema>;

export const OrcaWorktreeModeSchema = z.enum(['isolated_worktree', 'shared_root']);
export type OrcaWorktreeMode = z.infer<typeof OrcaWorktreeModeSchema>;

export const OrcaDiffDispositionSchema = z.enum(['merge', 'keep_branch', 'discard']);
export type OrcaDiffDisposition = z.infer<typeof OrcaDiffDispositionSchema>;

export const OrcaDeliveryModeSchema = z.enum(['queue', 'steer']);
export type OrcaDeliveryMode = z.infer<typeof OrcaDeliveryModeSchema>;

export const OrcaReportStatusHintSchema = z.enum(['in_review', 'blocked', 'info']);
export type OrcaReportStatusHint = z.infer<typeof OrcaReportStatusHintSchema>;

export const OrcaQueueDirectionSchema = z.enum(['lead_to_worker', 'worker_to_lead']);
export type OrcaQueueDirection = z.infer<typeof OrcaQueueDirectionSchema>;

export const OrcaQueueStatusSchema = z.enum(['pending', 'paused', 'dispatched', 'cancelled']);
export type OrcaQueueStatus = z.infer<typeof OrcaQueueStatusSchema>;

export const OrcaTeamRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().optional(),
  leadSessionId: z.string().min(1),
  title: z.string().min(1),
  defaultPermissionMode: PermissionModeSchema,
  status: OrcaTeamStatusSchema,
  focusedWorkerId: z.string().optional(),
  workingDir: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type OrcaTeamRecord = z.infer<typeof OrcaTeamRecordSchema>;

export const OrcaWorkerDiffStatSchema = z.object({
  files: z.number().int().nonnegative(),
  dirty: z.boolean(),
});
export type OrcaWorkerDiffStat = z.infer<typeof OrcaWorkerDiffStatSchema>;

export const OrcaWorkerRecordSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  role: z.string().min(1),
  label: z.string().min(1),
  harness: RuntimeKindSchema,
  modelGroup: z.string().min(1),
  permissionMode: PermissionModeSchema,
  executionNodeId: z.string().min(1),
  worktreeMode: OrcaWorktreeModeSchema,
  worktreeId: z.string().optional(),
  worktreeBranch: z.string().optional(),
  workingDir: z.string().min(1),
  status: OrcaWorkerStatusSchema,
  activeDispatchEpoch: z.number().int().nonnegative(),
  reportFulfilled: z.boolean(),
  queuePaused: z.boolean(),
  pendingQueueCount: z.number().int().nonnegative().default(0),
  lastError: z.string().optional(),
  humanIntervenedAtMs: z.number().int().optional(),
  humanInterventionSummary: z.string().optional(),
  diffStat: OrcaWorkerDiffStatSchema.optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type OrcaWorkerRecord = z.infer<typeof OrcaWorkerRecordSchema>;

export const OrcaQueueMessageRecordSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  targetSessionId: z.string().min(1),
  senderSessionId: z.string().optional(),
  workerId: z.string().optional(),
  direction: OrcaQueueDirectionSchema,
  content: z.string(),
  delivery: OrcaDeliveryModeSchema,
  status: OrcaQueueStatusSchema,
  position: z.number().int().nonnegative(),
  priority: z.number().int(),
  batchId: z.string().optional(),
  silent: z.boolean(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type OrcaQueueMessageRecord = z.infer<typeof OrcaQueueMessageRecordSchema>;

export const OrcaWorkerQueueSnapshotSchema = z.object({
  workerId: z.string().min(1),
  targetSessionId: z.string().min(1),
  isWorking: z.boolean(),
  queuePaused: z.boolean(),
  version: z.number().int().nonnegative(),
  messages: z.array(OrcaQueueMessageRecordSchema),
});
export type OrcaWorkerQueueSnapshot = z.infer<typeof OrcaWorkerQueueSnapshotSchema>;

export const OrcaReportRecordSchema = z.object({
  id: z.string().min(1),
  teamId: z.string().min(1),
  workerId: z.string().min(1),
  workerLabel: z.string().min(1),
  workerRole: z.string().min(1),
  dispatchEpoch: z.number().int().nonnegative(),
  statusHint: OrcaReportStatusHintSchema,
  content: z.string(),
  artifacts: z.array(z.string()).default([]),
  silent: z.boolean(),
  createdAtMs: z.number().int(),
});
export type OrcaReportRecord = z.infer<typeof OrcaReportRecordSchema>;

export const OrcaSavedTeamMemberSpecSchema = z.object({
  role: z.string().min(1),
  label: z.string().optional(),
  harness: RuntimeKindSchema.optional(),
  modelGroup: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  worktreeMode: OrcaWorktreeModeSchema.optional(),
});
export type OrcaSavedTeamMemberSpec = z.infer<typeof OrcaSavedTeamMemberSpecSchema>;

export const OrcaSavedTeamRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  revision: z.number().int().positive(),
  defaultPermissionMode: PermissionModeSchema,
  members: z.array(OrcaSavedTeamMemberSpecSchema),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type OrcaSavedTeamRecord = z.infer<typeof OrcaSavedTeamRecordSchema>;

export interface OrcaCallerBinding {
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  teamId: string;
  sessionId: string;
  orcaRole: 'lead' | 'worker';
  workerId?: string;
  executionNodeId: string;
}

/** Canonical B1 Cindy-aligned tool lists used by both Pi bridge and CT-02 prompt parity tests. */
export const ORCA_LEAD_TOOL_NAMES = [
  'start_team',
  'create_workers',
  'list_workers',
  'switch_focus',
  'send_to_worker',
  'interrupt_worker',
  'get_worker_queue_status',
  'update_queued_message',
  'cancel_queued_message',
  'merge_queued_messages',
  'move_queued_message',
  'hold_queued_message',
  'release_queue_hold',
  'steer_queued_message',
  'update_worker',
  'set_worker_runtime',
  'idle_worker',
  'archive_worker',
  'end_team',
  'wait_for_batch',
  'read_report',
  'list_saved_teams',
  'save_team',
  'delete_saved_team',
] as const;

export const ORCA_WORKER_TOOL_NAMES = ['send_to_lead'] as const;
