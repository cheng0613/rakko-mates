import { describe, expect, it } from 'vitest';
import {
  ID_PREFIXES,
  createPrefixedId,
  type CuaObserveResult,
  type CuaSessionRecord,
  type RequestContext,
} from '@rakko/contracts';
import { HttpRpcTransport, InMemoryEventBus, InProcessTransport, ServiceRegistry } from '@rakko/service-kit';
import { CuaSandboxRepository } from './db/repository.js';
import { createCuaSandboxService, registerCuaSandboxEndpoints } from './domain/service.js';
import { startCuaSandboxServer } from './server.js';
import { createFakeBrowserDriver } from './testing/fake-browser-driver.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_cua_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: createPrefixedId(ID_PREFIXES.workspace),
    actorUserId: createPrefixedId(ID_PREFIXES.user),
    actorRole: 'owner',
    ...overrides,
  };
}

describe('@rakko/service-cua-sandbox (Stage B3 · CUA-01 ~ CUA-08 · SVC-05)', () => {
  it('CUA-01: allocates browser_cdp, scales DOM bounds & clicks into viewport/physical pixels, rejects non-browser targets', async () => {
    const driver = createFakeBrowserDriver({
      defaultViewport: { width: 640, height: 400, deviceScaleFactor: 2 },
    });
    const svc = createCuaSandboxService({ repository: new CuaSandboxRepository(':memory:'), driver });
    const ctx = makeCtx();

    try {
      await expect(svc.allocateTarget(ctx, { targetKind: 'sandbox_docker' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(svc.allocateTarget(ctx, { url: 'file:///etc/passwd' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });

      const session = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/app/rel_1/' });
      expect(session.status).toBe('active');
      expect(session.viewport).toEqual({ width: 640, height: 400, deviceScaleFactor: 2 });

      const obs = await svc.observe(ctx, { cuaSessionId: session.id, includeScreenshot: true });
      expect(obs.elements[0]?.ref).toBe('#e1');
      // Viewport x=100, width=120 on 640px viewport => logical x=200, width=240 on 1280px logical canvas
      expect(obs.elements[0]?.bounds).toEqual({ x: 200, y: 160, width: 240, height: 80 });
      expect(obs.screenshot?.width).toBe(1280);
      expect(obs.screenshot?.height).toBe(800);

      await svc.executeAction(ctx, {
        action: 'click',
        cuaSessionId: session.id,
        snapshotId: obs.snapshotId,
        elementRef: '#e1',
      });
      const clickCall = driver.calls.find((c) => c.method === 'click');
      expect(clickCall?.args.x).toBe(160);
      expect(clickCall?.args.y).toBe(100);
      expect(clickCall?.args.physicalPoint).toEqual({ x: 320, y: 200 });
    } finally {
      await svc.close();
    }
  });

  it('CUA-01: throws NODE_OFFLINE when browser driver is unavailable', async () => {
    const driver = createFakeBrowserDriver({ available: false });
    const svc = createCuaSandboxService({ repository: new CuaSandboxRepository(':memory:'), driver });
    try {
      await expect(svc.allocateTarget(makeCtx(), { url: 'http://127.0.0.1:3742/' })).rejects.toMatchObject({
        code: 'NODE_OFFLINE',
      });
    } finally {
      await svc.close();
    }
  });

  it('CUA-02: invalidates snapshot on major visual change and rejects stale snapshot without touching page', async () => {
    const driver = createFakeBrowserDriver({
      onAction(call, screen) {
        if (call.method === 'click') {
          screen.screenHash = 'ffffffffffffffff';
        }
      },
    });
    const svc = createCuaSandboxService({ repository: new CuaSandboxRepository(':memory:'), driver });
    const ctx = makeCtx();

    try {
      const session = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/' });
      const obs = await svc.observe(ctx, { cuaSessionId: session.id });

      const first = await svc.executeAction(ctx, {
        action: 'click',
        cuaSessionId: session.id,
        snapshotId: obs.snapshotId,
        elementRef: '#e1',
      });
      expect(first.snapshotInvalidated).toBe(true);
      expect(first.mustObserve).toBe(true);

      const clicksBefore = driver.calls.filter((c) => c.method === 'click').length;
      await expect(
        svc.executeAction(ctx, {
          action: 'click',
          cuaSessionId: session.id,
          snapshotId: obs.snapshotId,
          elementRef: '#e1',
        }),
      ).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
      expect(driver.calls.filter((c) => c.method === 'click')).toHaveLength(clicksBefore);
    } finally {
      await svc.close();
    }
  });

  it('CUA-03 & CUA-06: warns at 4 unchanged steps, auto-triggers takeover at 7, blocks until resumed with epoch bump', async () => {
    const driver = createFakeBrowserDriver();
    const bus = new InMemoryEventBus();
    const topics: string[] = [];
    bus.subscribe('cua.takeover.requested', async (ev) => {
      topics.push(ev.topic);
    });
    const svc = createCuaSandboxService({
      repository: new CuaSandboxRepository(':memory:'),
      driver,
      eventBus: bus,
    });
    const ctx = makeCtx();

    try {
      const session = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/' });
      const obs = await svc.observe(ctx, { cuaSessionId: session.id });

      let lastResult;
      for (let i = 1; i <= 7; i++) {
        lastResult = await svc.executeAction(ctx, {
          action: 'click',
          cuaSessionId: session.id,
          snapshotId: obs.snapshotId,
          elementRef: '#e1',
        });
        if (i === 4) {
          expect(lastResult.stuck.level).toBe('warn');
          expect(lastResult.warning).toContain('4 consecutive steps');
        }
        // Wait steps never increment stuck counter
        if (i === 4) {
          const waitRes = await svc.executeAction(ctx, {
            action: 'wait',
            cuaSessionId: session.id,
            ms: 10,
          });
          expect(waitRes.stuck.consecutiveNoChange).toBe(4);
        }
      }

      expect(lastResult?.stuck.level).toBe('abort');
      expect(lastResult?.takeoverId).toBeTruthy();
      expect(topics).toEqual(['cua.takeover.requested']);

      await expect(
        svc.executeAction(ctx, {
          action: 'wait',
          cuaSessionId: session.id,
          ms: 10,
        }),
      ).rejects.toMatchObject({ code: 'HUMAN_TAKEOVER_REQUIRED' });

      const resumed = await svc.resumeFromTakeover(ctx, { cuaSessionId: session.id });
      expect(resumed.session.status).toBe('active');
      expect(resumed.session.takeoverEpoch).toBe(1);
      expect(resumed.takeover.status).toBe('resumed');
      expect(resumed.latestSnapshot.snapshotId).not.toBe(obs.snapshotId);

      // Resuming when no takeover is pending throws CONFLICT
      await expect(svc.resumeFromTakeover(ctx, { cuaSessionId: session.id })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    } finally {
      await svc.close();
    }
  });

  it('CUA-04: records strictly monotonic 0-based timeline steps and enforces maxStepsPerSession', async () => {
    const driver = createFakeBrowserDriver();
    const bus = new InMemoryEventBus();
    const stepEvents: number[] = [];
    bus.subscribe('cua.timeline.step', async (ev) => {
      stepEvents.push(Number((ev.payload as { stepIndex: number }).stepIndex));
    });
    const svc = createCuaSandboxService({
      repository: new CuaSandboxRepository(':memory:'),
      driver,
      eventBus: bus,
      maxStepsPerSession: 2,
    });
    const ctx = makeCtx();

    try {
      const session = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/' });
      await svc.executeAction(ctx, { action: 'wait', cuaSessionId: session.id, ms: 5 });
      await svc.executeAction(ctx, { action: 'wait', cuaSessionId: session.id, ms: 5 });

      await expect(
        svc.executeAction(ctx, { action: 'wait', cuaSessionId: session.id, ms: 5 }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      const steps = await svc.listTimelineSteps(ctx, { cuaSessionId: session.id });
      expect(steps.map((s) => [s.stepIndex, s.outcome])).toEqual([
        [0, 'ok'],
        [1, 'ok'],
        [2, 'rejected'],
      ]);
      expect(stepEvents).toEqual([0, 1, 2]);
    } finally {
      await svc.close();
    }
  });

  it('CUA-05: releaseTarget is idempotent, gcOrphanContainers reclaims idle targets, attachNoVnc reports unsupported', async () => {
    let clock = 1_760_000_000_000;
    const driver = createFakeBrowserDriver();
    const svc = createCuaSandboxService({
      repository: new CuaSandboxRepository(':memory:'),
      driver,
      now: () => clock,
      orphanTtlMs: 1000,
    });
    const ctx = makeCtx();

    try {
      const s1 = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/a' });
      const s2 = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/b' });
      expect(driver.openSessions.size).toBe(2);

      expect((await svc.attachNoVnc(ctx, { cuaSessionId: s1.id })).supported).toBe(false);

      const rel1 = await svc.releaseTarget(ctx, { cuaSessionId: s1.id });
      const rel2 = await svc.releaseTarget(ctx, { cuaSessionId: s1.id });
      expect(rel1.released).toBe(true);
      expect(rel2.released).toBe(true);
      expect(driver.openSessions.size).toBe(1);

      clock += 2000;
      const gc = await svc.gcOrphanContainers(ctx);
      expect(gc).toEqual({ scanned: 1, reclaimed: 1 });
      expect(driver.openSessions.size).toBe(0);
      expect((await svc.getSession(ctx, { cuaSessionId: s2.id })).status).toBe('released');
    } finally {
      await svc.close();
    }
  });

  it('CUA-07 & CUA-08: enforces open_url URL policy and redacts secretRef from persisted timeline and SQLite', async () => {
    const driver = createFakeBrowserDriver();
    const repo = new CuaSandboxRepository(':memory:');
    const svc = createCuaSandboxService({
      repository: repo,
      driver,
      urlPolicy: { denyHosts: ['evil.example.com'], denyPrivateNetwork: true, allowedOrigins: ['http://127.0.0.1:3742'] },
    });
    const ctx = makeCtx();

    try {
      const session = await svc.allocateTarget(ctx, { url: 'http://127.0.0.1:3742/login' });
      await expect(
        svc.executeAction(ctx, { action: 'open_url', cuaSessionId: session.id, url: 'https://evil.example.com/' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        svc.executeAction(ctx, { action: 'open_url', cuaSessionId: session.id, url: 'http://169.254.169.254/' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await svc.registerSecretRef(ctx, {
        cuaSessionId: session.id,
        secretRef: 'admin_pass',
        value: 'SuperSecret!99',
      });
      const obs = await svc.observe(ctx, { cuaSessionId: session.id });
      await svc.executeAction(ctx, {
        action: 'type',
        cuaSessionId: session.id,
        snapshotId: obs.snapshotId,
        elementRef: '#e2',
        secretRef: 'admin_pass',
        pressEnter: true,
      });

      const typeCall = driver.calls.find((c) => c.method === 'type');
      expect(typeCall?.args.text).toBe('SuperSecret!99');

      const steps = await svc.listTimelineSteps(ctx, { cuaSessionId: session.id });
      expect(JSON.stringify(steps)).not.toContain('SuperSecret!99');
      const rawRow = repo.db
        .prepare("SELECT args_redacted_json FROM cua_timeline_steps WHERE action = 'type' LIMIT 1")
        .get() as { args_redacted_json: string };
      expect(rawRow.args_redacted_json).not.toContain('SuperSecret!99');
      expect(rawRow.args_redacted_json).toContain('[REDACTED]');
    } finally {
      await svc.close();
    }
  });

  it('B3-01 runAcceptanceCheck: executes steps + evaluates DOM checks (pass & fail) and always releases target', async () => {
    const driver = createFakeBrowserDriver({
      onAction(call, screen) {
        if (call.method === 'click') {
          screen.domText = 'Order #42 confirmed and saved.';
          screen.title = 'Confirmed · Rakko Demo';
          screen.screenHash = 'abcdef0123456789';
        }
      },
    });
    const svc = createCuaSandboxService({ repository: new CuaSandboxRepository(':memory:'), driver });
    const ctx = makeCtx();

    try {
      const ok = await svc.runAcceptanceCheck(ctx, {
        url: 'http://127.0.0.1:3742/app/rel_demo/',
        steps: [{ action: 'click', elementRef: '#e1' }],
        checks: [
          { kind: 'element_visible', selector: '#e1' },
          { kind: 'text_contains', text: 'Order #42 confirmed' },
          { kind: 'title_contains', text: 'Confirmed' },
        ],
      });
      expect(ok.passed).toBe(true);
      expect(ok.status).toBe('completed');
      expect(ok.failedChecks).toEqual([]);
      expect(ok.screenshots).toHaveLength(1);
      expect(ok.timelineSteps).toHaveLength(1);
      expect(driver.openSessions.size).toBe(0);

      const bad = await svc.runAcceptanceCheck(ctx, {
        url: 'http://127.0.0.1:3742/app/rel_demo/',
        checks: [{ kind: 'text_contains', text: 'Never Appears' }],
      });
      expect(bad.passed).toBe(false);
      expect(bad.status).toBe('failed');
      expect(bad.failedChecks).toHaveLength(1);
      expect(driver.openSessions.size).toBe(0);
    } finally {
      await svc.close();
    }
  });

  it('SVC-02 & SVC-05: supports InProcessTransport and standalone HTTP/RPC server with /healthz', async () => {
    const driver = createFakeBrowserDriver();
    const svc = createCuaSandboxService({ repository: new CuaSandboxRepository(':memory:'), driver });
    const registry = new ServiceRegistry();
    registerCuaSandboxEndpoints(registry, svc);
    const inProc = new InProcessTransport({ registry, strictBoundary: true });
    const ctx = makeCtx();

    try {
      const allocated = await inProc.invoke<CuaSessionRecord>('cua-sandbox', 'allocateTarget', ctx, {
        url: 'http://127.0.0.1:3742/inproc',
      });
      const obs = await inProc.invoke<CuaObserveResult>('cua-sandbox', 'observe', ctx, {
        cuaSessionId: allocated.id,
      });
      expect(obs.cuaSessionId).toBe(allocated.id);
      await inProc.invoke('cua-sandbox', 'releaseTarget', ctx, { cuaSessionId: allocated.id });
    } finally {
      await svc.close();
    }

    const serverDriver = createFakeBrowserDriver();
    const srv = await startCuaSandboxServer({ driver: serverDriver, internalSecret: 'cua-sec' });
    try {
      const health = await fetch(`${srv.baseUrl}/healthz`);
      expect(health.status).toBe(200);
      const httpTransport = new HttpRpcTransport({
        baseUrls: { 'cua-sandbox': srv.baseUrl },
        internalSecret: 'cua-sec',
      });
      const allocated = await httpTransport.invoke<CuaSessionRecord>('cua-sandbox', 'allocateTarget', ctx, {
        url: 'http://127.0.0.1:3742/http-rpc',
      });
      const obs = await httpTransport.invoke<CuaObserveResult>('cua-sandbox', 'observe', ctx, {
        cuaSessionId: allocated.id,
      });
      expect(obs.url).toBe('http://127.0.0.1:3742/http-rpc');
      await httpTransport.invoke('cua-sandbox', 'releaseTarget', ctx, { cuaSessionId: allocated.id });
      expect(serverDriver.openSessions.size).toBe(0);
    } finally {
      await srv.close();
    }
  });
});
