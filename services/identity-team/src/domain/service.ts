import crypto from 'node:crypto';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type ActorRole,
  type RequestContext,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import {
  IdentityTeamRepository,
  type AuditLogEntry,
  type BudgetPolicyRecord,
  type ControlLeaseRecord,
  type SoloTenantRecord,
} from '../db/repository.js';

const ROLE_RANK: Record<ActorRole, number> = {
  viewer: 1,
  operator: 2,
  builder: 3,
  admin: 4,
  owner: 5,
};

export interface IdentityTeamServiceDeps {
  repository: IdentityTeamRepository;
  eventBus?: EventBus;
}

export interface IdentityTeamService {
  readonly repository: IdentityTeamRepository;
  resolveContext(ctx: RequestContext): Promise<{ mode: 'solo'; tenant: SoloTenantRecord; actorRole: ActorRole }>;
  checkPermission(ctx: RequestContext, input: { minRole: ActorRole }): Promise<{ allowed: boolean }>;
  checkNodeAccess(
    ctx: RequestContext,
    input: { ownership: 'personal' | 'member_shared' | 'workspace_shared'; ownerUserId: string; hasShareGrant?: boolean },
  ): Promise<{ allowed: boolean }>;
  acquireControlLease(
    ctx: RequestContext,
    input: { resourceKey: string; ttlMs?: number },
  ): Promise<ControlLeaseRecord>;
  renewControlLease(
    ctx: RequestContext,
    input: { resourceKey: string; leaseToken: string; ttlMs?: number },
  ): Promise<ControlLeaseRecord>;
  releaseControlLease(ctx: RequestContext, input: { resourceKey: string; leaseToken: string }): Promise<{ released: boolean }>;
  forceTakeoverLease(
    ctx: RequestContext,
    input: { resourceKey: string; reason: string; ttlMs?: number },
  ): Promise<ControlLeaseRecord>;
  setBudgetPolicy(
    ctx: RequestContext,
    input: { scopeKind: 'org' | 'workspace' | 'user' | 'run'; scopeId: string; period: 'daily' | 'monthly' | 'run'; limitMicros: number },
  ): Promise<BudgetPolicyRecord>;
  appendAuditLog(
    ctx: RequestContext,
    input: { action: string; resourceType: string; resourceId: string; metadata?: Record<string, unknown> },
  ): Promise<AuditLogEntry>;
  listAuditLogs(ctx: RequestContext, input?: { limit?: number }): Promise<AuditLogEntry[]>;
}

export function createIdentityTeamService(deps: IdentityTeamServiceDeps): IdentityTeamService {
  const { repository, eventBus } = deps;
  const soloTenant = repository.getOrCreateSoloTenant();

  const publishLeaseChange = async (
    ctx: RequestContext,
    resourceKey: string,
    holderUserId: string,
    action: 'acquired' | 'renewed' | 'released' | 'taken_over',
  ) => {
    if (!eventBus) return;
    await eventBus.publish({
      eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
      topic: 'identity.lease.changed',
      aggregateId: resourceKey,
      aggregateVersion: Date.now(),
      orgId: ctx.orgId,
      workspaceId: ctx.workspaceId,
      traceId: ctx.traceId,
      occurredAt: Date.now(),
      payload: { resourceKey, holderUserId, action },
    });
  };

  return {
    repository,

    async resolveContext(ctx) {
      return { mode: 'solo', tenant: soloTenant, actorRole: ctx.actorRole };
    },

    async checkPermission(ctx, input) {
      return { allowed: ROLE_RANK[ctx.actorRole] >= ROLE_RANK[input.minRole] };
    },

    async checkNodeAccess(ctx, input) {
      if (input.ownership === 'workspace_shared') return { allowed: true };
      if (input.ownership === 'personal') {
        return { allowed: input.ownerUserId === ctx.actorUserId };
      }
      return { allowed: input.ownerUserId === ctx.actorUserId || Boolean(input.hasShareGrant) };
    },

    async acquireControlLease(ctx, input) {
      const now = Date.now();
      const ttlMs = input.ttlMs ?? 60_000;
      const existing = repository.getLease(input.resourceKey);
      if (existing && existing.expiresAtMs > now && existing.holderUserId !== ctx.actorUserId) {
        throw new RakkoError(
          'CONFLICT',
          `Control lease "${input.resourceKey}" is currently held by ${existing.holderUserId}`,
          { traceId: ctx.traceId, details: { holderUserId: existing.holderUserId } },
        );
      }
      const lease: ControlLeaseRecord = {
        resourceKey: input.resourceKey,
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        holderUserId: ctx.actorUserId,
        leaseToken: `lease_${crypto.randomBytes(16).toString('hex')}`,
        expiresAtMs: now + ttlMs,
      };
      repository.saveLease(lease);
      await publishLeaseChange(ctx, lease.resourceKey, lease.holderUserId, 'acquired');
      return lease;
    },

    async renewControlLease(ctx, input) {
      const existing = repository.getLease(input.resourceKey);
      if (!existing || existing.leaseToken !== input.leaseToken || existing.holderUserId !== ctx.actorUserId) {
        throw new RakkoError('FORBIDDEN', `Cannot renew lease "${input.resourceKey}"`, { traceId: ctx.traceId });
      }
      const renewed: ControlLeaseRecord = { ...existing, expiresAtMs: Date.now() + (input.ttlMs ?? 60_000) };
      repository.saveLease(renewed);
      await publishLeaseChange(ctx, renewed.resourceKey, renewed.holderUserId, 'renewed');
      return renewed;
    },

    async releaseControlLease(ctx, input) {
      const existing = repository.getLease(input.resourceKey);
      if (!existing) return { released: false };
      if (existing.leaseToken !== input.leaseToken || existing.holderUserId !== ctx.actorUserId) {
        throw new RakkoError('FORBIDDEN', `Cannot release lease "${input.resourceKey}"`, { traceId: ctx.traceId });
      }
      repository.deleteLease(input.resourceKey);
      await publishLeaseChange(ctx, input.resourceKey, ctx.actorUserId, 'released');
      return { released: true };
    },

    async forceTakeoverLease(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.admin) {
        throw new RakkoError('FORBIDDEN', 'Only admin or owner can force takeover a control lease', {
          traceId: ctx.traceId,
        });
      }
      const previous = repository.getLease(input.resourceKey);
      const lease: ControlLeaseRecord = {
        resourceKey: input.resourceKey,
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        holderUserId: ctx.actorUserId,
        leaseToken: `lease_${crypto.randomBytes(16).toString('hex')}`,
        expiresAtMs: Date.now() + (input.ttlMs ?? 60_000),
      };
      repository.saveLease(lease);
      repository.appendAuditLog({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        traceId: ctx.traceId,
        action: 'control_lease.force_takeover',
        resourceType: 'control_lease',
        resourceId: input.resourceKey,
        metadata: { previousHolder: previous?.holderUserId ?? null, reason: input.reason },
      });
      await publishLeaseChange(ctx, lease.resourceKey, lease.holderUserId, 'taken_over');
      return lease;
    },

    async setBudgetPolicy(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.admin) {
        throw new RakkoError('FORBIDDEN', 'Only admin or owner can modify budget policies', { traceId: ctx.traceId });
      }
      if (!Number.isSafeInteger(input.limitMicros) || input.limitMicros < 0) {
        throw new RakkoError('INVALID_PARAMS', 'limitMicros must be a non-negative safe integer', {
          traceId: ctx.traceId,
        });
      }
      const policy = repository.upsertBudgetPolicy({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        period: input.period,
        limitMicros: input.limitMicros,
      });
      repository.appendAuditLog({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        traceId: ctx.traceId,
        action: 'budget_policy.updated',
        resourceType: 'budget_policy',
        resourceId: `${input.scopeKind}:${input.scopeId}:${input.period}`,
        metadata: { limitMicros: input.limitMicros },
      });
      if (eventBus) {
        await eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
          topic: 'identity.budget_policy.changed',
          aggregateId: policy.id,
          aggregateVersion: policy.updatedAtMs,
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          traceId: ctx.traceId,
          occurredAt: Date.now(),
          payload: {
            scopeKind: policy.scopeKind,
            scopeId: policy.scopeId,
            limitMicros: policy.limitMicros,
            period: policy.period,
          },
        });
      }
      return policy;
    },

    async appendAuditLog(ctx, input) {
      return repository.appendAuditLog({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        traceId: ctx.traceId,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        metadata: input.metadata ?? {},
      });
    },

    async listAuditLogs(ctx, input) {
      return repository.listAuditLogs(ctx.workspaceId, input?.limit ?? 50);
    },
  };
}

export function registerIdentityTeamEndpoints(registry: ServiceRegistry, service: IdentityTeamService): void {
  registry.register('identity-team', 'resolveContext', (ctx) => service.resolveContext(ctx));
  registry.register('identity-team', 'checkPermission', (ctx, i) =>
    service.checkPermission(ctx, i as { minRole: ActorRole }),
  );
  registry.register('identity-team', 'checkNodeAccess', (ctx, i) =>
    service.checkNodeAccess(
      ctx,
      i as { ownership: 'personal' | 'member_shared' | 'workspace_shared'; ownerUserId: string; hasShareGrant?: boolean },
    ),
  );
  registry.register('identity-team', 'acquireControlLease', (ctx, i) =>
    service.acquireControlLease(ctx, i as { resourceKey: string; ttlMs?: number }),
  );
  registry.register('identity-team', 'renewControlLease', (ctx, i) =>
    service.renewControlLease(ctx, i as { resourceKey: string; leaseToken: string; ttlMs?: number }),
  );
  registry.register('identity-team', 'releaseControlLease', (ctx, i) =>
    service.releaseControlLease(ctx, i as { resourceKey: string; leaseToken: string }),
  );
  registry.register('identity-team', 'forceTakeoverLease', (ctx, i) =>
    service.forceTakeoverLease(ctx, i as { resourceKey: string; reason: string; ttlMs?: number }),
  );
  registry.register('identity-team', 'setBudgetPolicy', (ctx, i) =>
    service.setBudgetPolicy(
      ctx,
      i as { scopeKind: 'org' | 'workspace' | 'user' | 'run'; scopeId: string; period: 'daily' | 'monthly' | 'run'; limitMicros: number },
    ),
  );
  registry.register('identity-team', 'appendAuditLog', (ctx, i) =>
    service.appendAuditLog(
      ctx,
      i as { action: string; resourceType: string; resourceId: string; metadata?: Record<string, unknown> },
    ),
  );
  registry.register('identity-team', 'listAuditLogs', (ctx, i) =>
    service.listAuditLogs(ctx, i as { limit?: number } | undefined),
  );
}
