import { z } from 'zod';

/** Stage B2-03: Scheduler & Event/Webhook Trigger contracts (Spec 09 §6 · KM-06 / KM-07). */
export const ScheduleTriggerKindSchema = z.enum(['cron', 'interval', 'one_shot', 'webhook', 'domain_event']);
export type ScheduleTriggerKind = z.infer<typeof ScheduleTriggerKindSchema>;

export const ScheduleConcurrencyPolicySchema = z.enum(['skip', 'queue', 'replace']);
export type ScheduleConcurrencyPolicy = z.infer<typeof ScheduleConcurrencyPolicySchema>;

export const ScheduleActionKindSchema = z.enum([
  'run_workflow',
  'start_orca_team',
  'create_session',
  'send_to_session',
]);
export type ScheduleActionKind = z.infer<typeof ScheduleActionKindSchema>;

export const ScheduleRecordSchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  triggerKind: ScheduleTriggerKindSchema,
  cronExpr: z.string().optional(),
  timezone: z.string().default('UTC'),
  exactTiming: z.boolean().default(false),
  intervalSec: z.number().int().min(60).optional(),
  runAtMs: z.number().int().optional(),
  eventTopic: z.string().optional(),
  webhookSecretSet: z.boolean().default(false),
  concurrencyPolicy: ScheduleConcurrencyPolicySchema.default('skip'),
  actionKind: ScheduleActionKindSchema,
  actionConfig: z.record(z.unknown()).default({}),
  lastFiredAtMs: z.number().int().optional(),
  nextRunAtMs: z.number().int().optional(),
  createdBy: z.string().min(1),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type ScheduleRecord = z.infer<typeof ScheduleRecordSchema>;

export const ScheduleRunStatusSchema = z.enum(['running', 'succeeded', 'failed', 'skipped']);
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatusSchema>;

export const ScheduleTriggerSourceSchema = z.enum(['timer', 'webhook', 'event', 'manual']);
export type ScheduleTriggerSource = z.infer<typeof ScheduleTriggerSourceSchema>;

export const ScheduleRunRecordSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  workspaceId: z.string().min(1),
  fireKey: z.string().min(1),
  status: ScheduleRunStatusSchema,
  triggerSource: ScheduleTriggerSourceSchema,
  resultSummary: z.string().optional(),
  error: z.string().optional(),
  startedAtMs: z.number().int(),
  finishedAtMs: z.number().int().optional(),
});
export type ScheduleRunRecord = z.infer<typeof ScheduleRunRecordSchema>;
