import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type RequestContext } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  IdentityTeamRepository,
  SecretCipher,
  createIdentityTeamService,
  loadOrCreateLocalMasterKey,
} from './index.js';
import { startIdentityTeamServer } from './server.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_id_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
    ...overrides,
  };
}

describe('@rakko/service-identity-team (M1-01 · SEC-02 / SEC-04 / SVC-05)', () => {
  it('SEC-02: encrypts secrets with AES-256-GCM random nonce, detects tampering, and supports key rotation', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-kek-'));
    try {
      const k1 = loadOrCreateLocalMasterKey(tmpDir);
      const k1Again = loadOrCreateLocalMasterKey(tmpDir);
      expect(k1.equals(k1Again)).toBe(true);

      if (process.platform === 'win32') {
        const dpapiFile = path.join(tmpDir, 'master.key.dpapi');
        expect(fs.existsSync(dpapiFile)).toBe(true);
        const onDisk = fs.readFileSync(dpapiFile, 'utf8');
        expect(onDisk.startsWith('dpapi:')).toBe(true);
        expect(onDisk).not.toContain(k1.toString('hex'));
        expect(onDisk).not.toContain(k1.toString('base64'));
      }

      const cipherV1 = new SecretCipher(k1, 1);
      const c1 = cipherV1.encrypt('sk-live-secret-api-key');
      const c2 = cipherV1.encrypt('sk-live-secret-api-key');
      expect(c1).not.toBe(c2);
      expect(c1).not.toContain('sk-live-secret-api-key');
      expect(cipherV1.decrypt(c1)).toBe('sk-live-secret-api-key');

      // Tampering fails authentication
      const tampered = `${c1.slice(0, -2)}AA`;
      expect(() => cipherV1.decrypt(tampered)).toThrow(/decryption failed/i);

      // Rotation: v2 cipher can still decrypt v1 envelopes
      const k2 = crypto.randomBytes(32);
      const cipherV2 = new SecretCipher(k2, 2, { 1: k1 });
      expect(cipherV2.decrypt(c1)).toBe('sk-live-secret-api-key');
      const c3 = cipherV2.encrypt('new-secret');
      expect(c3.startsWith('v1:2:')).toBe(true);
      expect(cipherV2.decrypt(c3)).toBe('new-secret');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('SEC-04: records immutable audit logs on lease takeover & budget policy updates and enforces lease conflicts', async () => {
    const repo = new IdentityTeamRepository(':memory:');
    const svc = createIdentityTeamService({ repository: repo });
    const ownerCtx = makeCtx({ traceId: 'tr_owner_1', actorRole: 'owner' });
    const otherCtx = makeCtx({
      orgId: ownerCtx.orgId,
      workspaceId: ownerCtx.workspaceId,
      actorRole: 'operator',
      traceId: 'tr_op_1',
    });

    try {
      const lease = await svc.acquireControlLease(otherCtx, { resourceKey: 'worker:wrk_1', ttlMs: 30_000 });
      expect(lease.holderUserId).toBe(otherCtx.actorUserId);

      // Another user cannot acquire while active
      await expect(
        svc.acquireControlLease(ownerCtx, { resourceKey: 'worker:wrk_1' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      // Admin/owner force takeover succeeds and writes audit log with traceId + actorUserId
      const taken = await svc.forceTakeoverLease(ownerCtx, {
        resourceKey: 'worker:wrk_1',
        reason: 'Emergency intervention',
      });
      expect(taken.holderUserId).toBe(ownerCtx.actorUserId);

      await svc.setBudgetPolicy(ownerCtx, {
        scopeKind: 'workspace',
        scopeId: ownerCtx.workspaceId,
        period: 'daily',
        limitMicros: 5_000_000,
      });

      const logs = await svc.listAuditLogs(ownerCtx, { limit: 10 });
      expect(logs.map((l) => l.action)).toEqual(['budget_policy.updated', 'control_lease.force_takeover']);
      expect(logs[0]?.traceId).toBe('tr_owner_1');
      expect(logs[1]?.actorUserId).toBe(ownerCtx.actorUserId);
    } finally {
      repo.close();
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startIdentityTeamServer({ internalSecret: 'sec_id_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'identity-team' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'identity-team': handle.baseUrl },
        internalSecret: 'sec_id_test',
      });
      const ctx = makeCtx({ traceId: 'tr_standalone_id' });
      const res = await rpc.invoke<{ mode: string }>('identity-team', 'resolveContext', ctx, {});
      expect(res.mode).toBe('solo');
    } finally {
      await handle.close();
    }
  });

  it('B2-02 (WT-06): manages versioned Teammates & TeamBlueprints with 5-level RBAC guards', async () => {
    const repo = new IdentityTeamRepository(':memory:');
    const svc = createIdentityTeamService({ repository: repo });
    const builderCtx = makeCtx({ traceId: 'tr_bdr_1', actorRole: 'builder' });
    const viewerCtx = makeCtx({
      orgId: builderCtx.orgId,
      workspaceId: builderCtx.workspaceId,
      actorRole: 'viewer',
      traceId: 'tr_vwr_1',
    });
    const adminCtx = makeCtx({
      orgId: builderCtx.orgId,
      workspaceId: builderCtx.workspaceId,
      actorRole: 'admin',
      traceId: 'tr_adm_1',
    });

    try {
      // Viewer cannot author teammates
      await expect(
        svc.upsertTeammate(viewerCtx, { slug: 'dev-1', displayName: 'Dev', personaPrompt: 'Write clean TS' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Builder can author workspace teammate but cannot promote visibility='org'
      await expect(
        svc.upsertTeammate(builderCtx, {
          slug: 'org-sec',
          displayName: 'Sec',
          visibility: 'org',
          personaPrompt: 'Audit',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const v1 = await svc.upsertTeammate(builderCtx, {
        slug: 'senior-dev',
        displayName: 'Senior Dev',
        roleCategory: 'developer',
        personaPrompt: 'Build modular TypeScript.',
        modelPolicy: { primaryRoute: 'expert', fallbackRoutes: ['standard'] },
        allowedMcpTools: ['github.get_pr'],
      });
      expect(v1.version).toBe(1);
      expect(v1.id).toMatch(/^tmt_/);

      const v2 = await svc.upsertTeammate(adminCtx, {
        slug: 'senior-dev',
        displayName: 'Senior Dev v2',
        visibility: 'org',
        roleCategory: 'developer',
        personaPrompt: 'Build modular TypeScript with tests.',
      });
      expect(v2.version).toBe(2);
      expect((await svc.listTeammates(viewerCtx)).map((t) => t.version)).toEqual([2]);
      expect((await svc.listTeammates(viewerCtx, { includeAllVersions: true })).length).toBe(2);

      const bp = await svc.upsertTeamBlueprint(builderCtx, {
        slug: 'core-squad',
        name: 'Core Delivery Squad',
        leadTeammateSlug: 'senior-dev',
        members: [{ teammateSlug: 'senior-dev', label: 'dev-pi', count: 2, worktreeMode: 'isolated_worktree' }],
        defaultBudgetCapMicros: 5_000_000,
      });
      expect(bp.id).toMatch(/^bp_/);
      expect(bp.version).toBe(1);
      expect((await svc.getTeamBlueprint(viewerCtx, { slugOrId: 'core-squad' })).members[0]?.count).toBe(2);

      expect((await svc.deleteTeamBlueprint(builderCtx, { slugOrId: 'core-squad' })).deleted).toBe(true);
      expect((await svc.deleteTeammate(builderCtx, { slugOrId: 'senior-dev' })).deleted).toBe(true);
    } finally {
      repo.close();
    }
  });

  it('B2.5: supports unified AI & Human teammates, Reuse-First search, and project teammate bindings', async () => {
    const repo = new IdentityTeamRepository(':memory:');
    const svc = createIdentityTeamService({ repository: repo });
    const ctx = makeCtx({ actorRole: 'builder', traceId: 'tr_b25_tm' });
    const projectId = 'prj_alpha_01';

    try {
      const codingAi = await svc.upsertTeammate(ctx, {
        slug: 'coding-expert',
        displayName: '全栈编码专家',
        kind: 'ai',
        roleCategory: 'developer',
        personaPrompt: '专注 TypeScript 与 React 架构实现',
        wikiWritePaths: ['wiki/features/**'],
        boundSkills: ['vue'],
      });
      expect(codingAi.kind).toBe('ai');
      expect(codingAi.wikiWritePaths).toEqual(['wiki/features/**']);

      const humanReviewer = await svc.upsertTeammate(ctx, {
        slug: 'zhang-approver',
        displayName: '张工（架构审批）',
        kind: 'human',
        personaPrompt: '代码规范与上线风险把关',
        humanProfile: { email: 'zhang@example.com', title: 'Principal Architect', notifyChannel: 'inbox' },
        bindProjectId: projectId,
      });
      expect(humanReviewer.kind).toBe('human');
      expect(humanReviewer.humanProfile?.email).toBe('zhang@example.com');

      // Reuse-First search finds coding-expert from workspace pool & ranks bound project teammates higher
      const foundAi = await svc.searchTeammates(ctx, { query: 'TypeScript', kind: 'ai', projectId });
      expect(foundAi[0]?.slug).toBe('coding-expert');
      expect(foundAi[0]?.boundToProject).toBe(false);

      await svc.bindProjectTeammate(ctx, {
        projectId,
        teammateSlugOrId: 'coding-expert',
        wikiWritePathsOverride: ['wiki/api/**'],
      });
      const bound = await svc.listProjectTeammates(ctx, { projectId });
      expect(bound.map((b) => b.teammate.slug)).toEqual(['zhang-approver', 'coding-expert']);
      expect(bound[1]?.binding.wikiWritePathsOverride).toEqual(['wiki/api/**']);

      expect((await svc.unbindProjectTeammate(ctx, { projectId, teammateSlugOrId: 'coding-expert' })).unbound).toBe(true);
      expect((await svc.listProjectTeammates(ctx, { projectId })).map((b) => b.teammate.slug)).toEqual(['zhang-approver']);
    } finally {
      repo.close();
    }
  });
});
