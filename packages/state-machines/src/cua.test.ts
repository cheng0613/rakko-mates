import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CuaElementRef } from '@rakko/contracts';
import {
  CuaSecretVault,
  CuaSnapshotTracker,
  computeDHash,
  computeSnapshotId,
  createCuaCoordinateMapper,
  createStuckLoopDetector,
  evaluateCuaChecks,
  evaluateCuaUrlPolicy,
  hammingDistanceHex64,
} from './cua.js';

function makeGradient(width: number, height: number, fn: (x: number, y: number) => number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      out[y * width + x] = Math.max(0, Math.min(255, Math.round(fn(x, y))));
    }
  }
  return out;
}

describe('CUA pure state machines', () => {
  describe('CUA-01 coordinate scaling', () => {
    it('maps logical coordinates to physical pixels at 1x and 2x DPR', () => {
      const logicalSize = { width: 1280, height: 800 };
      const m1 = createCuaCoordinateMapper({
        logicalSize,
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      });
      expect(m1.logicalToPhysical({ x: 640, y: 400 })).toEqual({ x: 640, y: 400 });
      expect(m1.physicalToLogical({ x: 640, y: 400 })).toEqual({ x: 640, y: 400 });

      const m2 = createCuaCoordinateMapper({
        logicalSize,
        viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
      });
      expect(m2.logicalToPhysical({ x: 640, y: 400 })).toEqual({ x: 1280, y: 800 });
      expect(m2.roundPhysical({ x: 640, y: 400 })).toEqual({ x: 1280, y: 800 });
      expect(m2.physicalToLogical({ x: 1280, y: 800 })).toEqual({ x: 640, y: 400 });
    });

    it('handles non-uniform aspect ratios independently on each axis', () => {
      const logicalSize = { width: 1280, height: 800 };
      const viewport = { width: 1366, height: 768, deviceScaleFactor: 1 };
      const mapper = createCuaCoordinateMapper({ logicalSize, viewport });
      expect(mapper.mapping.scaleX).toBeCloseTo(1366 / 1280, 10);
      expect(mapper.mapping.scaleY).toBeCloseTo(768 / 800, 10);
      expect(mapper.logicalToViewport({ x: 1280, y: 800 })).toEqual({ x: 1366, y: 768 });

      const original = { x: 900, y: 210 };
      const physical = mapper.roundPhysical(original);
      const back = mapper.physicalToLogical(physical);
      expect(Math.abs(back.x - original.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.y - original.y)).toBeLessThanOrEqual(1);
    });

    it('keeps logical <-> physical round-trip error <= 1px across DPRs and viewports (property)', () => {
      const mapperArb = fc.record({
        viewportWidth: fc.integer({ min: 800, max: 2560 }),
        viewportHeight: fc.integer({ min: 600, max: 1600 }),
        deviceScaleFactor: fc.constantFrom(1, 2),
        x: fc.integer({ min: 0, max: 1279 }),
        y: fc.integer({ min: 0, max: 799 }),
      });

      fc.assert(
        fc.property(mapperArb, ({ viewportWidth, viewportHeight, deviceScaleFactor, x, y }) => {
          const mapper = createCuaCoordinateMapper({
            logicalSize: { width: 1280, height: 800 },
            viewport: { width: viewportWidth, height: viewportHeight, deviceScaleFactor },
          });
          const original = { x, y };
          const physical = mapper.roundPhysical(original);
          expect(Number.isInteger(physical.x)).toBe(true);
          expect(Number.isInteger(physical.y)).toBe(true);
          expect(physical.x).toBeGreaterThanOrEqual(0);
          expect(physical.y).toBeGreaterThanOrEqual(0);
          expect(physical.x).toBeLessThan(viewportWidth * deviceScaleFactor);
          expect(physical.y).toBeLessThan(viewportHeight * deviceScaleFactor);

          const back = mapper.physicalToLogical(physical);
          expect(Math.abs(back.x - original.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(back.y - original.y)).toBeLessThanOrEqual(1);

          const exact = mapper.physicalToLogical(mapper.logicalToPhysical(original));
          expect(exact.x).toBeCloseTo(original.x, 9);
          expect(exact.y).toBeCloseTo(original.y, 9);
        }),
        { numRuns: 120 },
      );
    });

    it('maps viewport bounds into logical canvas coordinates', () => {
      const mapper = createCuaCoordinateMapper({
        logicalSize: { width: 1280, height: 800 },
        viewport: { width: 640, height: 400, deviceScaleFactor: 2 },
      });
      const logical = mapper.boundsViewportToLogical({ x: 64, y: 40, width: 128, height: 80 });
      expect(logical).toEqual({ x: 128, y: 80, width: 256, height: 160 });
    });
  });

  describe('CUA-03 perceptual hash & stuck detection', () => {
    it('computes stable 16-hex dHash and detects visual changes via Hamming distance', () => {
      const base = makeGradient(18, 16, (x, y) => x * 10 + y * 2);
      const same = makeGradient(18, 16, (x, y) => x * 10 + y * 2);
      const inverted = makeGradient(18, 16, (x, y) => 255 - (x * 10 + y * 2));
      const vertical = makeGradient(18, 16, (_x, y) => y * 14);

      const hBase = computeDHash(base, 18, 16);
      const hSame = computeDHash(same, 18, 16);
      const hInv = computeDHash(inverted, 18, 16);
      const hVert = computeDHash(vertical, 18, 16);

      expect(hBase).toMatch(/^[0-9a-f]{16}$/);
      expect(hSame).toBe(hBase);
      expect(hammingDistanceHex64(hBase, hSame)).toBe(0);
      expect(hammingDistanceHex64(hBase, hInv)).toBe(64);
      expect(hammingDistanceHex64(hBase, hVert)).toBeGreaterThan(4);
      expect(hammingDistanceHex64('0000000000000000', 'ffffffffffffffff')).toBe(64);
      expect(() => hammingDistanceHex64('xyz', hBase)).toThrow();
    });

    it('warns after 4 unchanged non-wait steps and aborts after 7, resetting on visual change', () => {
      const detector = createStuckLoopDetector();
      const a = '0f0f0f0f0f0f0f0f';
      const b = '0f0f0f0f0f0f0f0e';

      expect(detector.record({ before: a, after: b }).level).toBe('ok');
      expect(detector.record({ before: a, after: b }).level).toBe('ok');
      expect(detector.record({ before: a, after: b }).level).toBe('ok');
      const warn = detector.record({ before: a, after: b });
      expect(warn.level).toBe('warn');
      expect(warn.consecutiveNoChange).toBe(4);

      const duringWait = detector.record({ before: a, after: b, isWait: true });
      expect(duringWait.consecutiveNoChange).toBe(4);
      expect(duringWait.level).toBe('warn');

      expect(detector.record({ before: a, after: b }).consecutiveNoChange).toBe(5);
      expect(detector.record({ before: a, after: b }).consecutiveNoChange).toBe(6);
      const abort = detector.record({ before: a, after: b });
      expect(abort.level).toBe('abort');
      expect(abort.consecutiveNoChange).toBe(7);

      const changed = detector.record({ before: a, after: 'aaaaaaaaaaaaaaaa' });
      expect(changed.consecutiveNoChange).toBe(0);
      expect(changed.level).toBe('ok');
      detector.reset();
      expect(detector.consecutiveNoChange).toBe(0);
    });
  });

  describe('CUA-02 snapshot freshness', () => {
    it('issues deterministic snapshot ids tied to hash, epoch, and observe sequence', () => {
      const hash = '0123456789abcdef';
      const id1 = computeSnapshotId({ screenHash: hash, takeoverEpoch: 0, observeSeq: 1 });
      const id2 = computeSnapshotId({ screenHash: hash, takeoverEpoch: 0, observeSeq: 1 });
      const id3 = computeSnapshotId({ screenHash: hash, takeoverEpoch: 1, observeSeq: 1 });
      expect(id1).toBe(id2);
      expect(id1).not.toBe(id3);
      expect(id1.startsWith('snp_')).toBe(true);
    });

    it('rejects stale snapshots after invalidation and takeover epoch bumps', () => {
      const tracker = new CuaSnapshotTracker();
      const first = tracker.issue('0123456789abcdef');
      expect(tracker.isFresh(first)).toBe(true);
      expect(tracker.isFresh(undefined)).toBe(false);
      expect(tracker.isFresh('snp_deadbeefcafe')).toBe(false);

      tracker.invalidate();
      expect(tracker.currentSnapshotId).toBeNull();
      expect(tracker.isFresh(first)).toBe(false);

      const second = tracker.issue('0123456789abcdef');
      expect(tracker.isFresh(second)).toBe(true);
      expect(tracker.isFresh(first)).toBe(false);

      expect(tracker.bumpTakeoverEpoch()).toBe(1);
      expect(tracker.isFresh(second)).toBe(false);
      const third = tracker.issue('0123456789abcdef');
      expect(third).not.toBe(second);
      expect(tracker.isFresh(third)).toBe(true);
    });
  });

  describe('CUA-08 secret redaction', () => {
    it('resolves secret refs for typing but redacts secrets from any persisted payload', () => {
      const vault = new CuaSecretVault();
      vault.register('login_password', 'hunter2-super-secret');
      expect(vault.has('login_password')).toBe(true);
      expect(vault.resolve('login_password')).toBe('hunter2-super-secret');

      const redacted = vault.redact({
        action: 'type',
        text: 'hunter2-super-secret',
        note: 'filled hunter2-super-secret into field',
        nested: [{ url: 'https://user:hunter2-super-secret@example.com' }],
        password: 'plain-should-be-hidden',
        secretRef: 'login_password',
      }) as Record<string, unknown>;

      const serialized = JSON.stringify(redacted);
      expect(serialized).not.toContain('hunter2-super-secret');
      expect(serialized).not.toContain('plain-should-be-hidden');
      expect(redacted.password).toBe('[REDACTED]');
      expect(redacted.note).toBe('filled [REDACTED] into field');
      expect(redacted.secretRef).toBe('[REDACTED]');
      expect(vault.redactString('token=hunter2-super-secret')).toBe('token=[REDACTED]');

      vault.clear();
      expect(vault.has('login_password')).toBe(false);
    });
  });

  describe('CUA-07 URL policy', () => {
    it('allows http/https on loopback preview URLs and rejects dangerous schemes', () => {
      expect(evaluateCuaUrlPolicy('http://127.0.0.1:4123/app/rel_x/?surface=sidebar').allowed).toBe(true);
      expect(evaluateCuaUrlPolicy('https://example.com/path').allowed).toBe(true);
      expect(evaluateCuaUrlPolicy('file:///etc/passwd').allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('javascript:alert(1)').allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('data:text/html,<h1>x</h1>').allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('not a url').allowed).toBe(false);
    });

    it('enforces allowHosts, denyHosts, and private-network origin allowlisting', () => {
      const policy = {
        allowHosts: ['localhost', '*.example.com'],
        denyHosts: ['evil.example.com', '*.internal.test'],
      };
      expect(evaluateCuaUrlPolicy('https://app.example.com/x', policy).allowed).toBe(true);
      expect(evaluateCuaUrlPolicy('http://localhost:3000/', policy).allowed).toBe(true);
      expect(evaluateCuaUrlPolicy('https://evil.example.com/x', policy).allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('https://other.test/x', policy).allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('http://svc.internal.test/x', policy).allowed).toBe(false);

      const strictPolicy = {
        denyPrivateNetwork: true,
        allowedOrigins: ['http://127.0.0.1:3742'],
      };
      expect(evaluateCuaUrlPolicy('http://127.0.0.1:3742/app/rel_1/', strictPolicy).allowed).toBe(true);
      expect(evaluateCuaUrlPolicy('http://127.0.0.1:9999/secret', strictPolicy).allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('http://169.254.169.254/latest/meta-data', strictPolicy).allowed).toBe(false);
      expect(evaluateCuaUrlPolicy('https://docs.example.com/ok', strictPolicy).allowed).toBe(true);
    });
  });

  describe('evaluateCuaChecks deterministic DOM assertions', () => {
    const sampleElements: CuaElementRef[] = [
      {
        ref: '#e1',
        tag: 'button',
        role: 'button',
        name: 'Submit Order',
        text: 'Submit Order',
        bounds: { x: 100, y: 200, width: 120, height: 36 },
      },
      {
        ref: '#e2',
        tag: 'input',
        role: 'textbox',
        name: 'Quantity',
        text: '42',
        bounds: { x: 100, y: 120, width: 200, height: 32 },
      },
      {
        ref: '#e3',
        tag: 'div',
        role: 'alert',
        name: 'Hidden Toast',
        text: 'hidden',
        bounds: { x: 0, y: 0, width: 0, height: 0 },
      },
    ];

    it('passes all 6 assertion kinds when conditions match', () => {
      const report = evaluateCuaChecks({
        url: 'http://127.0.0.1:3742/app/rel_1/checkout?ok=1',
        title: 'Checkout · Rakko App',
        elements: sampleElements,
        domText: 'Order summary ready. Submit Order now.',
        checks: [
          { kind: 'element_exists', selector: '#e1' },
          { kind: 'element_visible', selector: 'role=button[name~=Submit]' },
          { kind: 'text_contains', text: 'Order summary ready' },
          { kind: 'url_matches', pattern: '/\\/checkout\\?ok=1$/' },
          { kind: 'title_contains', text: 'Checkout' },
          { kind: 'element_value', selector: '#e2', expected: '42' },
        ],
      });
      expect(report.passed).toBe(true);
      expect(report.failedChecks).toEqual([]);
      expect(report.checks).toHaveLength(6);
      expect(report.checks.every((c) => c.passed)).toBe(true);
    });

    it('fails deterministically with stable failure diagnostics across all 6 kinds', () => {
      const report = evaluateCuaChecks({
        url: 'http://127.0.0.1:3742/app/rel_1/login',
        title: 'Sign In',
        elements: sampleElements,
        domText: 'Please sign in first.',
        checks: [
          { kind: 'element_exists', selector: '#e99' },
          { kind: 'element_visible', selector: '#e3' },
          { kind: 'text_contains', text: 'Order confirmed' },
          { kind: 'url_matches', pattern: '/checkout' },
          { kind: 'title_contains', text: 'Dashboard' },
          { kind: 'element_value', selector: '#e2', expected: '99' },
        ],
      });
      expect(report.passed).toBe(false);
      expect(report.failedChecks).toHaveLength(6);
      expect(report.failedChecks[0]).toContain('element_exists failed');
      expect(report.failedChecks[1]).toContain('element_visible failed');
      expect(report.failedChecks[2]).toContain('text_contains failed');
      expect(report.failedChecks[3]).toContain('url_matches failed');
      expect(report.failedChecks[4]).toContain('title_contains failed');
      expect(report.failedChecks[5]).toContain('element_value failed');
    });
  });
});
