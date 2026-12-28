import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type DomainEventEnvelope,
  type RequestContext,
} from '@rakko/contracts';
import {
  HttpRpcTransport,
  InMemoryEventBus,
  InMemoryOutboxStore,
  InProcessTransport,
  OutboxRelay,
  ServiceRegistry,
  createHttpRpcServer,
  createLogger,
  type EventBus,
} from './index.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_svc_kit_01',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
    ...overrides,
  };
}

describe('@rakko/service-kit (SVC-02 / SVC-03 / SVC-04)', () => {
  it('SVC-02: achieves 100% parity between InProcessTransport and HttpRpcTransport and rejects non-cloneable args', async () => {
    const registry = new ServiceRegistry();
    registry.register('orca-coordinator', 'pingTask', async (ctx, input: { name: string }) => {
      if (input.name === 'boom') {
        throw new RakkoError('QUEUE_CHANGED', 'Concurrent queue update', { traceId: ctx.traceId });
      }
      return { echoed: input.name, traceId: ctx.traceId };
    });

    const inProc = new InProcessTransport({ registry });
    const server = createHttpRpcServer({
      registry,
      serviceName: 'orca-coordinator',
      internalSecret: 'sec_internal_test',
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const httpRpc = new HttpRpcTransport({
        baseUrls: { 'orca-coordinator': `http://127.0.0.1:${port}` },
        internalSecret: 'sec_internal_test',
      });

      const ctx = makeCtx({ traceId: 'tr_parity_99' });
      const r1 = await inProc.invoke('orca-coordinator', 'pingTask', ctx, { name: 'alpha' });
      const r2 = await httpRpc.invoke('orca-coordinator', 'pingTask', ctx, { name: 'alpha' });
      expect(r1).toEqual(r2);
      expect(r1).toEqual({ echoed: 'alpha', traceId: 'tr_parity_99' });

      const e1 = await inProc.invoke('orca-coordinator', 'pingTask', ctx, { name: 'boom' }).catch((e) => e);
      const e2 = await httpRpc.invoke('orca-coordinator', 'pingTask', ctx, { name: 'boom' }).catch((e) => e);
      expect(e1).toBeInstanceOf(RakkoError);
      expect(e2).toBeInstanceOf(RakkoError);
      expect((e1 as RakkoError).toPayload()).toEqual((e2 as RakkoError).toPayload());

      // Strict boundary check blocks passing functions across services even in-process
      await expect(
        inProc.invoke('orca-coordinator', 'pingTask', ctx, { fn: () => 'bad' }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      // Healthz endpoint check (SVC-05 base)
      const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'orca-coordinator' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('SVC-03: delivers outbox events after transient EventBus outage and deduplicates replays', async () => {
    const store = new InMemoryOutboxStore();
    const realBus = new InMemoryEventBus();
    const received: string[] = [];
    realBus.subscribe('orca.board.updated', (ev) => {
      received.push(ev.eventId);
    });

    let busDown = true;
    const flakyBus: EventBus = {
      subscribe: (t, h) => realBus.subscribe(t, h),
      async publish(ev) {
        if (busDown) throw new Error('NATS unavailable');
        await realBus.publish(ev);
      },
    };

    const event: DomainEventEnvelope<'orca.board.updated'> = {
      eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
      topic: 'orca.board.updated',
      aggregateId: createPrefixedId(ID_PREFIXES.orcaTeam),
      aggregateVersion: 1,
      orgId: createPrefixedId(ID_PREFIXES.organization),
      workspaceId: createPrefixedId(ID_PREFIXES.workspace),
      traceId: 'tr_outbox',
      occurredAt: Date.now(),
      payload: { teamId: 'tm_1', changedTaskIds: ['tsk_1'], unlockedTaskIds: ['tsk_2'] },
    };

    await store.enqueue(event);
    const relay = new OutboxRelay(store, flakyBus);

    const first = await relay.flushOnce();
    expect(first).toEqual({ delivered: 0, failed: 1 });
    expect(received).toHaveLength(0);

    busDown = false;
    const second = await relay.flushOnce();
    expect(second).toEqual({ delivered: 1, failed: 0 });
    expect(received).toEqual([event.eventId]);

    // Duplicate publish with identical eventId must be ignored by consumer dedup
    await realBus.publish(event);
    expect(received).toEqual([event.eventId]);
  });

  it('SVC-04: deduplicates concurrent and sequential retries by Idempotency-Key', async () => {
    let executions = 0;
    const registry = new ServiceRegistry();
    registry.register('orca-coordinator', 'createWorkers', async (_ctx, input: { count: number }) => {
      executions += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { created: input.count, seq: executions };
    });

    const transport = new InProcessTransport({ registry });
    const ctx = makeCtx({ idempotencyKey: 'idem_create_workers_1' });

    const [a, b] = await Promise.all([
      transport.invoke('orca-coordinator', 'createWorkers', ctx, { count: 2 }),
      transport.invoke('orca-coordinator', 'createWorkers', ctx, { count: 2 }),
    ]);
    const c = await transport.invoke('orca-coordinator', 'createWorkers', ctx, { count: 2 });

    expect(executions).toBe(1);
    expect(a).toEqual({ created: 2, seq: 1 });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('redacts API keys and secret fields in structured logs', () => {
    const lines: string[] = [];
    const log = createLogger('model-gateway', (l) => lines.push(l));
    log.info('Calling upstream with sk-1234567890abcdefghij', {
      apiKey: 'secret-value',
      nested: { token: 'abc', safe: 'ok' },
    });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.msg).toBe('Calling upstream with [REDACTED]');
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect(parsed.nested).toEqual({ token: '[REDACTED]', safe: 'ok' });
  });
});
