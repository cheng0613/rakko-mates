import { z } from 'zod';

export const ActorRoleSchema = z.enum(['owner', 'admin', 'builder', 'operator', 'viewer']);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const PermissionModeSchema = z.enum(['read-only', 'workspace-write', 'full-access']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const ChannelOriginSchema = z.object({
  channel: z.string().min(1),
  externalUserId: z.string().min(1),
  verified: z.boolean(),
});
export type ChannelOrigin = z.infer<typeof ChannelOriginSchema>;

export const CallContextSchema = z.object({
  rootRunId: z.string().min(1),
  callStackDepth: z.number().int().nonnegative(),
  maxCallDepth: z.number().int().positive().default(3),
  budgetCapMicros: z.number().int().nonnegative().optional(),
});
export type CallContext = z.infer<typeof CallContextSchema>;

export const OrcaRoleSchema = z.enum(['lead', 'worker']);
export type OrcaRole = z.infer<typeof OrcaRoleSchema>;

export const RequestContextSchema = z.object({
  traceId: z.string().min(1),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  actorUserId: z.string().min(1),
  actorRole: ActorRoleSchema,
  orcaRole: OrcaRoleSchema.optional(),
  idempotencyKey: z.string().min(1).optional(),
  channelOrigin: ChannelOriginSchema.optional(),
  callContext: CallContextSchema.optional(),
});
export type RequestContext = z.infer<typeof RequestContextSchema>;

/** 1 USD = 1_000_000 micro-USD. All ledgers and budget counters store integer micros. */
export const MICROS_PER_USD = 1_000_000;

export function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new RangeError(`Invalid USD amount: ${usd}`);
  }
  return Math.round(usd * MICROS_PER_USD);
}

export function microsToUsd(micros: number): number {
  if (!Number.isSafeInteger(micros)) {
    throw new RangeError(`Expected safe integer micro-USD: ${micros}`);
  }
  return micros / MICROS_PER_USD;
}
