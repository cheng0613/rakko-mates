import { z } from 'zod';

export const DOMAIN_EVENT_TOPICS = [
  'identity.budget_policy.changed',
  'identity.lease.changed',
  'model.usage.incurred',
  'model.budget.threshold_reached',
  'node.status.changed',
  'session.event.appended',
  'session.turn.settled',
  'session.approval.requested',
  'orca.team.updated',
  'orca.worker.updated',
  'orca.board.updated',
  'workflow.run.updated',
  'workflow.human_gate.waiting',
  'cua.timeline.step',
  'cua.takeover.requested',
  'app.release.published',
  'app.suspended',
  'schedule.fired',
] as const;

export const DomainEventTopicSchema = z.enum(DOMAIN_EVENT_TOPICS);
export type DomainEventTopic = z.infer<typeof DomainEventTopicSchema>;

export const DomainEventPayloads = {
  'identity.budget_policy.changed': z.object({
    scopeKind: z.enum(['org', 'workspace', 'user', 'run']),
    scopeId: z.string().min(1),
    limitMicros: z.number().int().nonnegative(),
    period: z.enum(['daily', 'monthly', 'run']),
  }),
  'identity.lease.changed': z.object({
    resourceKey: z.string().min(1),
    holderUserId: z.string().min(1),
    action: z.enum(['acquired', 'renewed', 'released', 'taken_over']),
  }),
  'model.usage.incurred': z.object({
    sessionId: z.string().min(1).optional(),
    rootRunId: z.string().min(1).optional(),
    costMicros: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
  'model.budget.threshold_reached': z.object({
    scopeKind: z.enum(['org', 'workspace', 'user', 'run']),
    scopeId: z.string().min(1),
    rootRunId: z.string().min(1).optional(),
    spentMicros: z.number().int().nonnegative(),
    limitMicros: z.number().int().nonnegative(),
  }),
  'node.status.changed': z.object({
    nodeId: z.string().min(1),
    status: z.enum(['online', 'offline', 'degraded']),
    capabilities: z.record(z.unknown()).optional(),
  }),
  'session.event.appended': z.object({
    sessionId: z.string().min(1),
    seq: z.number().int().nonnegative(),
    eventType: z.string().min(1),
    origin: z.enum(['user', 'assistant', 'tool', 'system', 'dify']),
  }),
  'session.turn.settled': z.object({
    sessionId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    turnId: z.string().min(1),
    dispatchEpoch: z.number().int().nonnegative().optional(),
    outcome: z.enum(['ok', 'aborted', 'failed']),
    tailText: z.string().optional(),
  }),
  'session.approval.requested': z.object({
    approvalId: z.string().min(1),
    sessionId: z.string().min(1),
    toolName: z.string().min(1),
    riskLevel: z.enum(['low', 'medium', 'high', 'critical']),
  }),
  'orca.team.updated': z.object({
    teamId: z.string().min(1),
    status: z.enum(['active', 'paused', 'completed', 'ended']),
    summary: z.string().optional(),
  }),
  'orca.worker.updated': z.object({
    teamId: z.string().min(1),
    workerId: z.string().min(1),
    status: z.enum(['provisioning', 'idle', 'running', 'paused', 'archived', 'provisioning_failed']),
    epoch: z.number().int().nonnegative(),
    diffStat: z.object({ files: z.number().int(), added: z.number().int(), removed: z.number().int() }).optional(),
  }),
  'orca.board.updated': z.object({
    teamId: z.string().min(1),
    changedTaskIds: z.array(z.string().min(1)),
    unlockedTaskIds: z.array(z.string().min(1)),
  }),
  'workflow.run.updated': z.object({
    runId: z.string().min(1),
    status: z.enum(['queued', 'running', 'waiting_human', 'succeeded', 'failed', 'cancelled']),
    currentStepIds: z.array(z.string().min(1)),
    spentMicros: z.number().int().nonnegative(),
  }),
  'workflow.human_gate.waiting': z.object({
    runId: z.string().min(1),
    stepRunId: z.string().min(1),
    approverRoles: z.array(z.string().min(1)),
  }),
  'cua.timeline.step': z.object({
    cuaSessionId: z.string().min(1),
    stepIndex: z.number().int().nonnegative(),
    action: z.string().min(1),
    thumbUri: z.string().min(1).optional(),
  }),
  'cua.takeover.requested': z.object({
    cuaSessionId: z.string().min(1),
    category: z.enum(['captcha', 'login', 'sensitive_action', 'stalled']),
    reason: z.string().min(1),
  }),
  'app.release.published': z.object({
    appId: z.string().min(1),
    version: z.string().min(1),
    channel: z.enum(['draft', 'beta', 'stable']),
  }),
  'app.suspended': z.object({
    appId: z.string().min(1),
    reason: z.string().optional(),
  }),
  'schedule.fired': z.object({
    scheduleId: z.string().min(1),
    fireKey: z.string().min(1),
    actionSpec: z.record(z.unknown()),
  }),
} as const;

export type DomainEventPayloadMap = {
  [K in DomainEventTopic]: z.infer<(typeof DomainEventPayloads)[K]>;
};

export const DomainEventEnvelopeBaseSchema = z.object({
  eventId: z.string().min(1),
  topic: DomainEventTopicSchema,
  aggregateId: z.string().min(1),
  aggregateVersion: z.number().int().nonnegative(),
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  traceId: z.string().min(1),
  occurredAt: z.number().int().nonnegative(),
  payload: z.unknown(),
});
export type DomainEventEnvelope<T extends DomainEventTopic = DomainEventTopic> = {
  eventId: string;
  topic: T;
  aggregateId: string;
  aggregateVersion: number;
  orgId: string;
  workspaceId: string;
  traceId: string;
  occurredAt: number;
  payload: DomainEventPayloadMap[T];
};

export function parseDomainEvent<T extends DomainEventTopic>(
  raw: unknown,
): DomainEventEnvelope<T> {
  const env = DomainEventEnvelopeBaseSchema.parse(raw);
  const payload = DomainEventPayloads[env.topic].parse(env.payload);
  return { ...env, payload } as DomainEventEnvelope<T>;
}
