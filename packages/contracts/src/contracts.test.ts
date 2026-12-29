import { describe, expect, it } from 'vitest';
import {
  ClientWsFrameSchema,
  DOMAIN_EVENT_TOPICS,
  ID_PREFIXES,
  MICROS_PER_USD,
  RAKKO_ERROR_CODES,
  RAKKO_ERROR_META,
  RakkoAppManifestSchema,
  RakkoError,
  RequestContextSchema,
  ServerWsFrameSchema,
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
  it('generates valid monotonic prefixed ULIDs for all 35 entities', () => {
    const prefixes = Object.values(ID_PREFIXES);
    expect(prefixes).toHaveLength(35);

    const fixedTime = 1_760_000_000_000;
    const id1 = createPrefixedId(ID_PREFIXES.session, fixedTime);
    const id2 = createPrefixedId(ID_PREFIXES.session, fixedTime);
    expect(isPrefixedId(id1, ID_PREFIXES.session)).toBe(true);
    expect(isPrefixedId(id2, ID_PREFIXES.session)).toBe(true);
    expect(id2 > id1).toBe(true);
    expect(prefixedIdSchema(ID_PREFIXES.session).safeParse(id1).success).toBe(true);
    expect(prefixedIdSchema(ID_PREFIXES.orcaTeam).safeParse(id1).success).toBe(false);
  });

  it('defines all 21 standard error codes with HTTP metadata and serialization', () => {
    expect(RAKKO_ERROR_CODES).toHaveLength(21);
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
});
