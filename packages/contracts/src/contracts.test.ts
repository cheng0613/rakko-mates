import { describe, expect, it } from 'vitest';
import {
  ClientWsFrameSchema,
  CuaActionInputSchema,
  CuaActionNodeConfigSchema,
  CuaCheckSchema,
  CuaObserveResultSchema,
  CuaScreenHashSchema,
  CuaSnapshotIdSchema,
  DOMAIN_EVENT_TOPICS,
  ID_PREFIXES,
  MICROS_PER_USD,
  RAKKO_ERROR_CODES,
  RAKKO_ERROR_META,
  RakkoAppManifestSchema,
  RakkoError,
  RequestContextSchema,
  ServerWsFrameSchema,
  TeammateRecordSchema,
  WikiPageRecordSchema,
  WorkflowDslV1Schema,
  createPrefixedId,
  isPrefixedId,
  microsToUsd,
  parseDomainEvent,
  prefixedIdSchema,
  toRakkoError,
  usdToMicros,
} from './index.js';

describe('@rakko/contracts', () => {
  it('generates valid monotonic prefixed ULIDs for all 45 entities', () => {
    const prefixes = Object.values(ID_PREFIXES);
    expect(prefixes).toHaveLength(45);

    const fixedTime = 1_760_000_000_000;
    const id1 = createPrefixedId(ID_PREFIXES.session, fixedTime);
    const id2 = createPrefixedId(ID_PREFIXES.session, fixedTime);
    expect(isPrefixedId(id1, ID_PREFIXES.session)).toBe(true);
    expect(isPrefixedId(id2, ID_PREFIXES.session)).toBe(true);
    expect(id2 > id1).toBe(true);
    expect(prefixedIdSchema(ID_PREFIXES.session).safeParse(id1).success).toBe(true);
    expect(prefixedIdSchema(ID_PREFIXES.orcaTeam).safeParse(id1).success).toBe(false);
  });

  it('defines all 23 standard error codes with HTTP metadata and serialization', () => {
    expect(RAKKO_ERROR_CODES).toHaveLength(23);
    for (const code of RAKKO_ERROR_CODES) {
      expect(RAKKO_ERROR_META[code].httpStatus).toBeGreaterThanOrEqual(400);
    }
    const err = new RakkoError('QUEUE_CHANGED', 'Queue version mismatch', { traceId: 'tr_1' });
    expect(err.httpStatus).toBe(409);
    expect(err.retryable).toBe(true);
    expect(err.toPayload()).toEqual({
      code: 'QUEUE_CHANGED',
      message: 'Queue version mismatch',
      retryable: true,
      traceId: 'tr_1',
    });
    expect(toRakkoError(new Error('boom'), 'tr_2').code).toBe('INTERNAL_ERROR');
  });

  it('converts USD and integer micro-USD accurately', () => {
    expect(MICROS_PER_USD).toBe(1_000_000);
    expect(usdToMicros(0.15)).toBe(150_000);
    expect(microsToUsd(150_000)).toBe(0.15);
    expect(() => usdToMicros(-1)).toThrow(RangeError);
  });

  it('validates RequestContext and WS frames', () => {
    const ctx = RequestContextSchema.parse({
      traceId: 'tr_01',
      orgId: createPrefixedId(ID_PREFIXES.organization),
      workspaceId: createPrefixedId(ID_PREFIXES.workspace),
      actorUserId: createPrefixedId(ID_PREFIXES.user),
      actorRole: 'owner',
    });
    expect(ctx.actorRole).toBe('owner');

    const sub = ClientWsFrameSchema.parse({
      type: 'stream.subscribe',
      subscriptionId: 'sub_1',
      channel: { kind: 'session', sessionId: 'ses_1', afterSeq: 0 },
    });
    expect(sub.type).toBe('stream.subscribe');

    const res = ServerWsFrameSchema.parse({
      type: 'rpc.res',
      id: 'req_1',
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Denied' },
    });
    expect(res.type).toBe('rpc.res');
  });

  it('validates all 18 domain event topics and payloads', () => {
    expect(DOMAIN_EVENT_TOPICS).toHaveLength(18);
    const ev = parseDomainEvent({
      eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
      topic: 'orca.board.updated',
      aggregateId: createPrefixedId(ID_PREFIXES.orcaTeam),
      aggregateVersion: 2,
      orgId: createPrefixedId(ID_PREFIXES.organization),
      workspaceId: createPrefixedId(ID_PREFIXES.workspace),
      traceId: 'tr_board',
      occurredAt: Date.now(),
      payload: { teamId: 'tm_1', changedTaskIds: ['tsk_1'], unlockedTaskIds: ['tsk_2'] },
    });
    expect(ev.topic).toBe('orca.board.updated');
  });

  it('validates Workflow DSL v1 and rakko.app.json manifest', () => {
    const wf = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'feature-dev-and-qa', version: 1 },
      nodes: [
        { id: 'plan', type: 'teammate_agent', config: { teammateSlug: 'tech-lead' }, ui: { x: 80, y: 120 } },
        { id: 'build', type: 'orca_team', config: { teamBlueprintSlug: 'squad' }, ui: { x: 360, y: 120 } },
      ],
      edges: [{ from: 'plan', to: 'build' }],
    });
    expect(wf.limits.maxCallDepth).toBe(3);

    const manifest = RakkoAppManifestSchema.parse({
      manifestVersion: 1,
      slug: 'invoice-reviewer',
      name: '发票智能核验助手',
      version: '1.2.0',
      entry: 'index.html',
      surfaces: ['sidebar', 'chat-card', 'standalone-url'],
      capabilities: {
        kvStorage: { scope: 'per-user', maxMb: 10 },
        aiCompletion: { allowedTiers: ['fast', 'standard'] },
        workflows: ['invoice-audit-flow'],
      },
    });
    expect(manifest.capabilities.networkDomains).toEqual([]);
  });

  it('validates unified AI/Human Teammates and Project LLM Wiki records (B2.5)', () => {
    const humanTm = TeammateRecordSchema.parse({
      id: createPrefixedId(ID_PREFIXES.teammate),
      orgId: 'org_1',
      workspaceId: 'ws_1',
      slug: 'zhang-approver',
      displayName: '张工（架构审批）',
      kind: 'human',
      roleCategory: 'reviewer',
      visibility: 'workspace',
      version: 1,
      personaPrompt: '负责架构变更与发布前审批',
      defaultHarness: 'pi',
      modelPolicy: { primaryRoute: 'standard', fallbackRoutes: [] },
      permissionMode: 'read-only',
      worktreeMode: 'shared_root',
      humanProfile: { email: 'zhang@example.com', title: 'Principal Architect', notifyChannel: 'inbox' },
      createdBy: 'usr_1',
      createdAtMs: 1,
      updatedAtMs: 1,
    });
    expect(humanTm.kind).toBe('human');
    expect(humanTm.wikiWritePaths).toEqual(['wiki/**']);

    const wiki = WikiPageRecordSchema.parse({
      id: createPrefixedId(ID_PREFIXES.wikiPage),
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      path: 'wiki/index.md',
      title: '项目知识总览',
      content: '# Index\n参见 [[architecture]]',
      links: ['architecture'],
      sourceAssetUris: ['asset://prj_1/ast_1'],
      version: 1,
      updatedBy: 'usr_1',
      createdAtMs: 1,
      updatedAtMs: 1,
    });
    expect(wiki.links).toEqual(['architecture']);

    // B2.6: sub_workflow node + contextPolicy
    const subDsl = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'parent-release' },
      contextPolicy: {
        pinnedWikiPaths: ['wiki/architecture.md'],
        snapshotMode: 'pin_on_run_start',
      },
      nodes: [{ id: 'qa_sub', type: 'sub_workflow', config: { workflowSlug: 'qa-smoke' } }],
    });
    expect(subDsl.nodes[0]?.type).toBe('sub_workflow');
    expect(subDsl.contextPolicy?.snapshotMode).toBe('pin_on_run_start');
  });

  it('validates Stage B3 CUA browser_cdp contracts (CUA-01 ~ CUA-08)', () => {
    expect(CuaSnapshotIdSchema.safeParse('snp_0123456789ab').success).toBe(true);
    expect(CuaSnapshotIdSchema.safeParse('ab12').success).toBe(true);
    expect(CuaSnapshotIdSchema.safeParse('BAD!').success).toBe(false);

    expect(CuaScreenHashSchema.safeParse('0123456789abcdef').success).toBe(true);
    expect(CuaScreenHashSchema.safeParse('0123').success).toBe(false);

    expect(
      CuaActionInputSchema.safeParse({
        action: 'click',
        cuaSessionId: 'cus_1',
        snapshotId: 'snp_0123456789ab',
        elementRef: '#e1',
      }).success,
    ).toBe(true);
    expect(
      CuaActionInputSchema.safeParse({
        action: 'click',
        cuaSessionId: 'cus_1',
      }).success,
    ).toBe(false);
    expect(
      CuaActionInputSchema.safeParse({
        action: 'type',
        cuaSessionId: 'cus_1',
      }).success,
    ).toBe(false);
    expect(
      CuaActionInputSchema.safeParse({
        action: 'type',
        cuaSessionId: 'cus_1',
        secretRef: 'login_password',
      }).success,
    ).toBe(true);

    const observe = CuaObserveResultSchema.parse({
      cuaSessionId: 'cus_1',
      snapshotId: 'snp_0123456789ab',
      url: 'http://127.0.0.1:3742/app/rel_1/',
      title: 'Demo App',
      logicalSize: { width: 1280, height: 800 },
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      elements: [{ ref: '#e1', tag: 'button', role: 'button', name: 'Submit', bounds: { x: 10, y: 20, width: 80, height: 32 } }],
      truncated: false,
      screenHash: '0123456789abcdef',
      issuedAtMs: 1_760_000_000_000,
    });
    expect(observe.elements[0]?.ref).toBe('#e1');

    for (const chk of [
      { kind: 'element_exists', selector: '#e1' },
      { kind: 'element_visible', selector: 'role=button[name~=Submit]' },
      { kind: 'text_contains', text: 'Ready' },
      { kind: 'url_matches', pattern: '/app/' },
      { kind: 'title_contains', expected: 'Demo' },
      { kind: 'element_value', selector: '#e2', expected: '42' },
    ]) {
      expect(CuaCheckSchema.safeParse(chk).success).toBe(true);
    }

    const nodeCfg = CuaActionNodeConfigSchema.parse({
      url: 'http://127.0.0.1:3742/app/rel_1/',
      steps: [{ action: 'click', elementRef: '#e1' }],
      checks: [{ kind: 'text_contains', text: 'Saved' }],
      captureScreenshot: true,
    });
    expect(nodeCfg.steps).toHaveLength(1);
    expect(nodeCfg.checks).toHaveLength(1);
  });
});
