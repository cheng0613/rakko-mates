import crypto from 'node:crypto';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type ActorRole,
  type ExternalWikiRef,
  type HumanTeammateProfile,
  type PermissionMode,
  type ProjectTeammateBinding,
  type RequestContext,
  type RuntimeKind,
  type TeamBlueprintMember,
  type TeamBlueprintRecord,
  type TeammateKind,
  type TeammateModelPolicy,
  type TeammateRecord,
  type TeammateRoleCategory,
  type TeammateWorktreeMode,
  type WorkflowVisibility,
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

  // B2-02 / B2.5: Unified AI & Human Teammates, Project Bindings & TeamBlueprints
  upsertTeammate(
    ctx: RequestContext,
    input: {
      slug: string;
      displayName: string;
      avatar?: string | undefined;
      kind?: TeammateKind | undefined;
      roleCategory?: TeammateRoleCategory | undefined;
      visibility?: WorkflowVisibility | undefined;
      personaPrompt?: string | undefined;
      defaultHarness?: RuntimeKind | undefined;
      modelPolicy?: Partial<TeammateModelPolicy> | undefined;
      permissionMode?: PermissionMode | undefined;
      worktreeMode?: TeammateWorktreeMode | undefined;
      boundSkills?: string[] | undefined;
      allowedMcpTools?: string[] | '*' | undefined;
      boundPlugins?: string[] | undefined;
      cuaEnabled?: boolean | undefined;
      readProjectMemory?: boolean | undefined;
      writeProjectMemory?: boolean | undefined;
      wikiWritePaths?: string[] | undefined;
      externalWikiRefs?: ExternalWikiRef[] | undefined;
      dedicatedMemoryScope?: string | undefined;
      humanProfile?: Partial<HumanTeammateProfile> | undefined;
      bindProjectId?: string | undefined;
    },
  ): Promise<TeammateRecord>;
  listTeammates(
    ctx: RequestContext,
    input?: { includeAllVersions?: boolean | undefined; kind?: TeammateKind | undefined },
  ): Promise<TeammateRecord[]>;
  searchTeammates(
    ctx: RequestContext,
    input?: {
      query?: string | undefined;
      kind?: TeammateKind | undefined;
      roleCategory?: TeammateRoleCategory | undefined;
      projectId?: string | undefined;
      limit?: number | undefined;
    },
  ): Promise<Array<TeammateRecord & { score: number; boundToProject: boolean }>>;
  getTeammate(
    ctx: RequestContext,
    input: { slugOrId: string; version?: number | undefined },
  ): Promise<TeammateRecord>;
  deleteTeammate(ctx: RequestContext, input: { slugOrId: string }): Promise<{ deleted: boolean }>;
  bindProjectTeammate(
    ctx: RequestContext,
    input: {
      projectId: string;
      teammateSlugOrId: string;
      roleOverride?: string | undefined;
      wikiWritePathsOverride?: string[] | undefined;
    },
  ): Promise<{ binding: ProjectTeammateBinding; teammate: TeammateRecord }>;
  listProjectTeammates(
    ctx: RequestContext,
    input: { projectId: string },
  ): Promise<Array<{ binding: ProjectTeammateBinding; teammate: TeammateRecord }>>;
  unbindProjectTeammate(
    ctx: RequestContext,
    input: { projectId: string; teammateSlugOrId: string },
  ): Promise<{ unbound: boolean }>;

  upsertTeamBlueprint(
    ctx: RequestContext,
    input: {
      slug: string;
      name: string;
      description?: string | undefined;
      visibility?: WorkflowVisibility | undefined;
      leadTeammateSlug?: string | undefined;
      members: TeamBlueprintMember[];
      defaultBudgetCapMicros?: number | undefined;
      defaultBatchWindowMs?: number | undefined;
      collaborationRules?: string | undefined;
    },
  ): Promise<TeamBlueprintRecord>;
  listTeamBlueprints(
    ctx: RequestContext,
    input?: { includeAllVersions?: boolean | undefined },
  ): Promise<TeamBlueprintRecord[]>;
  getTeamBlueprint(
    ctx: RequestContext,
    input: { slugOrId: string; version?: number | undefined },
  ): Promise<TeamBlueprintRecord>;
  deleteTeamBlueprint(ctx: RequestContext, input: { slugOrId: string }): Promise<{ deleted: boolean }>;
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

    // --- B2-02: AI Digital Teammates & TeamBlueprints ---

    async upsertTeammate(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to author teammates', { traceId: ctx.traceId });
      }
      const visibility = input.visibility ?? 'workspace';
      if (visibility === 'org' && ROLE_RANK[ctx.actorRole] < ROLE_RANK.admin) {
        throw new RakkoError('FORBIDDEN', 'Only admin or owner can publish org-wide teammates', { traceId: ctx.traceId });
      }
      const slug = input.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (slug.length < 2) {
        throw new RakkoError('INVALID_PARAMS', `Invalid teammate slug "${input.slug}"`, { traceId: ctx.traceId });
      }
      const kind: TeammateKind = input.kind ?? 'ai';
      const wikiWritePaths =
        input.wikiWritePaths && input.wikiWritePaths.length > 0
          ? input.wikiWritePaths.map((p) => p.trim()).filter(Boolean)
          : ['wiki/**'];
      const rec = repository.upsertTeammate({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        slug,
        displayName: input.displayName.trim() || slug,
        ...(input.avatar ? { avatar: input.avatar } : {}),
        kind,
        roleCategory: input.roleCategory ?? (kind === 'human' ? 'reviewer' : 'developer'),
        visibility,
        personaPrompt: input.personaPrompt ?? '',
        defaultHarness: input.defaultHarness ?? 'pi',
        modelPolicy: {
          primaryRoute: input.modelPolicy?.primaryRoute ?? 'standard',
          fallbackRoutes: input.modelPolicy?.fallbackRoutes ?? [],
          ...(input.modelPolicy?.reasoningEffort ? { reasoningEffort: input.modelPolicy.reasoningEffort } : {}),
        },
        permissionMode: input.permissionMode ?? (kind === 'human' ? 'read-only' : 'workspace-write'),
        worktreeMode: input.worktreeMode ?? (kind === 'human' ? 'shared_root' : 'isolated_worktree'),
        boundSkills: input.boundSkills ?? [],
        allowedMcpTools: input.allowedMcpTools ?? '*',
        boundPlugins: input.boundPlugins ?? [],
        cuaEnabled: Boolean(input.cuaEnabled),
        readProjectMemory: input.readProjectMemory ?? true,
        writeProjectMemory: input.writeProjectMemory ?? false,
        wikiWritePaths: wikiWritePaths.length > 0 ? wikiWritePaths : ['wiki/**'],
        externalWikiRefs: Array.isArray(input.externalWikiRefs) ? input.externalWikiRefs : [],
        ...(input.dedicatedMemoryScope ? { dedicatedMemoryScope: input.dedicatedMemoryScope } : {}),
        ...(kind === 'human'
          ? {
              humanProfile: {
                ...(input.humanProfile?.userId ? { userId: input.humanProfile.userId } : {}),
                ...(input.humanProfile?.email ? { email: input.humanProfile.email } : {}),
                ...(input.humanProfile?.title ? { title: input.humanProfile.title } : {}),
                notifyChannel: input.humanProfile?.notifyChannel ?? 'inbox',
              },
            }
          : {}),
        createdBy: ctx.actorUserId,
      });
      if (input.bindProjectId) {
        repository.bindProjectTeammate({
          workspaceId: ctx.workspaceId,
          projectId: input.bindProjectId,
          teammateId: rec.id,
          teammateSlug: rec.slug,
          addedBy: ctx.actorUserId,
        });
      }
      repository.appendAuditLog({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        traceId: ctx.traceId,
        action: 'teammate.upserted',
        resourceType: 'teammate',
        resourceId: rec.id,
        metadata: { slug: rec.slug, kind: rec.kind, version: rec.version, visibility: rec.visibility },
      });
      return rec;
    },

    async listTeammates(ctx, input) {
      const all = repository.listTeammates(ctx.workspaceId, {
        ...(input?.includeAllVersions ? { includeAllVersions: true } : {}),
      });
      return input?.kind ? all.filter((t) => t.kind === input.kind) : all;
    },

    async searchTeammates(ctx, input) {
      const all = repository.listTeammates(ctx.workspaceId);
      const boundSlugs = new Set(
        input?.projectId ? repository.listProjectTeammates(ctx.workspaceId, input.projectId).map((b) => b.teammateSlug) : [],
      );
      const q = (input?.query ?? '').trim().toLowerCase();
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      const scored = all
        .filter((t) => (!input?.kind || t.kind === input.kind) && (!input?.roleCategory || t.roleCategory === input.roleCategory))
        .map((t) => {
          const boundToProject = boundSlugs.has(t.slug);
          if (tokens.length === 0) {
            return { ...t, score: boundToProject ? 10 : 5, boundToProject };
          }
          const haystack = [
            t.slug,
            t.displayName,
            t.roleCategory,
            t.personaPrompt,
            ...t.boundSkills,
            ...(t.boundPlugins ?? []),
            t.humanProfile?.title ?? '',
            t.humanProfile?.email ?? '',
          ]
            .join(' ')
            .toLowerCase();
          let score = 0;
          if (t.slug.toLowerCase() === q) score += 100;
          else if (t.slug.toLowerCase().includes(q) || t.displayName.toLowerCase().includes(q)) score += 40;
          for (const tok of tokens) {
            if (haystack.includes(tok)) score += 15;
          }
          if (score > 0 && boundToProject) score += 10;
          return { ...t, score, boundToProject };
        })
        .filter((item) => tokens.length === 0 || item.score > 0)
        .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
      return scored.slice(0, Math.min(50, input?.limit ?? 20));
    },

    async bindProjectTeammate(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to bind project teammates', {
          traceId: ctx.traceId,
        });
      }
      const tm = repository.getTeammate(ctx.workspaceId, input.teammateSlugOrId);
      if (!tm) {
        throw new RakkoError('NOT_FOUND', `Teammate "${input.teammateSlugOrId}" not found`, { traceId: ctx.traceId });
      }
      const binding = repository.bindProjectTeammate({
        workspaceId: ctx.workspaceId,
        projectId: input.projectId,
        teammateId: tm.id,
        teammateSlug: tm.slug,
        ...(input.roleOverride ? { roleOverride: input.roleOverride } : {}),
        ...(input.wikiWritePathsOverride ? { wikiWritePathsOverride: input.wikiWritePathsOverride } : {}),
        addedBy: ctx.actorUserId,
      });
      return { binding, teammate: tm };
    },

    async listProjectTeammates(ctx, input) {
      const bindings = repository.listProjectTeammates(ctx.workspaceId, input.projectId);
      const out: Array<{ binding: ProjectTeammateBinding; teammate: TeammateRecord }> = [];
      for (const b of bindings) {
        const tm = repository.getTeammate(ctx.workspaceId, b.teammateSlug);
        if (tm) out.push({ binding: b, teammate: tm });
      }
      return out;
    },

    async unbindProjectTeammate(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to unbind project teammates', {
          traceId: ctx.traceId,
        });
      }
      return { unbound: repository.unbindProjectTeammate(ctx.workspaceId, input.projectId, input.teammateSlugOrId) };
    },

    async getTeammate(ctx, input) {
      const rec = repository.getTeammate(ctx.workspaceId, input.slugOrId, input.version);
      if (!rec) {
        throw new RakkoError('NOT_FOUND', `Teammate "${input.slugOrId}" not found`, { traceId: ctx.traceId });
      }
      return rec;
    },

    async deleteTeammate(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to delete teammates', { traceId: ctx.traceId });
      }
      const deleted = repository.deleteTeammate(ctx.workspaceId, input.slugOrId);
      if (deleted) {
        repository.appendAuditLog({
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          actorUserId: ctx.actorUserId,
          traceId: ctx.traceId,
          action: 'teammate.deleted',
          resourceType: 'teammate',
          resourceId: input.slugOrId,
          metadata: {},
        });
      }
      return { deleted };
    },

    async upsertTeamBlueprint(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to author team blueprints', {
          traceId: ctx.traceId,
        });
      }
      const visibility = input.visibility ?? 'workspace';
      if (visibility === 'org' && ROLE_RANK[ctx.actorRole] < ROLE_RANK.admin) {
        throw new RakkoError('FORBIDDEN', 'Only admin or owner can publish org-wide blueprints', {
          traceId: ctx.traceId,
        });
      }
      const slug = input.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (slug.length < 2 || !input.members || input.members.length === 0) {
        throw new RakkoError('INVALID_PARAMS', 'TeamBlueprint requires valid slug and at least 1 member', {
          traceId: ctx.traceId,
        });
      }
      const rec = repository.upsertTeamBlueprint({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        slug,
        name: input.name.trim() || slug,
        ...(input.description ? { description: input.description } : {}),
        visibility,
        ...(input.leadTeammateSlug ? { leadTeammateSlug: input.leadTeammateSlug } : {}),
        members: input.members.map((m) => ({
          teammateSlug: m.teammateSlug,
          ...(m.label ? { label: m.label } : {}),
          count: Math.max(1, Math.min(8, m.count ?? 1)),
          ...(m.overridePermission ? { overridePermission: m.overridePermission } : {}),
          ...(m.worktreeMode ? { worktreeMode: m.worktreeMode } : {}),
        })),
        ...(input.defaultBudgetCapMicros !== undefined ? { defaultBudgetCapMicros: input.defaultBudgetCapMicros } : {}),
        defaultBatchWindowMs: input.defaultBatchWindowMs ?? 1500,
        ...(input.collaborationRules ? { collaborationRules: input.collaborationRules } : {}),
        createdBy: ctx.actorUserId,
      });
      repository.appendAuditLog({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        traceId: ctx.traceId,
        action: 'team_blueprint.upserted',
        resourceType: 'team_blueprint',
        resourceId: rec.id,
        metadata: { slug: rec.slug, version: rec.version, memberCount: rec.members.length },
      });
      return rec;
    },

    async listTeamBlueprints(ctx, input) {
      return repository.listTeamBlueprints(ctx.workspaceId, {
        ...(input?.includeAllVersions ? { includeAllVersions: true } : {}),
      });
    },

    async getTeamBlueprint(ctx, input) {
      const rec = repository.getTeamBlueprint(ctx.workspaceId, input.slugOrId, input.version);
      if (!rec) {
        throw new RakkoError('NOT_FOUND', `TeamBlueprint "${input.slugOrId}" not found`, { traceId: ctx.traceId });
      }
      return rec;
    },

    async deleteTeamBlueprint(ctx, input) {
      if (ROLE_RANK[ctx.actorRole] < ROLE_RANK.builder) {
        throw new RakkoError('FORBIDDEN', 'Requires builder role or above to delete blueprints', { traceId: ctx.traceId });
      }
      const deleted = repository.deleteTeamBlueprint(ctx.workspaceId, input.slugOrId);
      if (deleted) {
        repository.appendAuditLog({
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          actorUserId: ctx.actorUserId,
          traceId: ctx.traceId,
          action: 'team_blueprint.deleted',
          resourceType: 'team_blueprint',
          resourceId: input.slugOrId,
          metadata: {},
        });
      }
      return { deleted };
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
  registry.register('identity-team', 'upsertTeammate', (ctx, i) =>
    service.upsertTeammate(ctx, i as Parameters<IdentityTeamService['upsertTeammate']>[1]),
  );
  registry.register('identity-team', 'listTeammates', (ctx, i) =>
    service.listTeammates(ctx, i as { includeAllVersions?: boolean; kind?: TeammateKind } | undefined),
  );
  registry.register('identity-team', 'searchTeammates', (ctx, i) =>
    service.searchTeammates(ctx, i as Parameters<IdentityTeamService['searchTeammates']>[1]),
  );
  registry.register('identity-team', 'getTeammate', (ctx, i) =>
    service.getTeammate(ctx, i as { slugOrId: string; version?: number }),
  );
  registry.register('identity-team', 'deleteTeammate', (ctx, i) =>
    service.deleteTeammate(ctx, i as { slugOrId: string }),
  );
  registry.register('identity-team', 'bindProjectTeammate', (ctx, i) =>
    service.bindProjectTeammate(ctx, i as Parameters<IdentityTeamService['bindProjectTeammate']>[1]),
  );
  registry.register('identity-team', 'listProjectTeammates', (ctx, i) =>
    service.listProjectTeammates(ctx, i as { projectId: string }),
  );
  registry.register('identity-team', 'unbindProjectTeammate', (ctx, i) =>
    service.unbindProjectTeammate(ctx, i as { projectId: string; teammateSlugOrId: string }),
  );
  registry.register('identity-team', 'upsertTeamBlueprint', (ctx, i) =>
    service.upsertTeamBlueprint(ctx, i as Parameters<IdentityTeamService['upsertTeamBlueprint']>[1]),
  );
  registry.register('identity-team', 'listTeamBlueprints', (ctx, i) =>
    service.listTeamBlueprints(ctx, i as { includeAllVersions?: boolean } | undefined),
  );
  registry.register('identity-team', 'getTeamBlueprint', (ctx, i) =>
    service.getTeamBlueprint(ctx, i as { slugOrId: string; version?: number }),
  );
  registry.register('identity-team', 'deleteTeamBlueprint', (ctx, i) =>
    service.deleteTeamBlueprint(ctx, i as { slugOrId: string }),
  );
}
