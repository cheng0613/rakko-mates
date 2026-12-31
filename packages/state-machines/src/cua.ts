import type {
  CuaBounds,
  CuaCheck,
  CuaCheckResult,
  CuaElementRef,
  CuaLogicalSize,
  CuaPoint,
  CuaStuckState,
  CuaUrlPolicy,
  CuaViewport,
} from '@rakko/contracts';

/**
 * Pure CUA geometry, snapshot, stuck-loop, secret redaction, URL policy & DOM assertion primitives
 * (CUA-01 / CUA-02 / CUA-03 / CUA-06 / CUA-07 / CUA-08).
 * Zero IO, deterministic, safe for property-based + unit tests.
 */

export interface CuaCoordinateMapping {
  readonly logicalSize: CuaLogicalSize;
  readonly viewport: CuaViewport;
  /** logical -> CSS viewport scale (x / y may differ for non-uniform aspect ratios). */
  readonly scaleX: number;
  readonly scaleY: number;
  readonly deviceScaleFactor: number;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
}

export interface CuaCoordinateMapper {
  readonly mapping: CuaCoordinateMapping;
  /** Logical canvas coords -> CSS viewport coords (DPR-independent). */
  logicalToViewport(point: CuaPoint): CuaPoint;
  viewportToLogical(point: CuaPoint): CuaPoint;
  /** Logical canvas coords -> physical device pixels. */
  logicalToPhysical(point: CuaPoint): CuaPoint;
  physicalToLogical(point: CuaPoint): CuaPoint;
  /** Logical canvas coords -> integer physical pixels clamped inside the viewport. */
  roundPhysical(point: CuaPoint): { x: number; y: number };
  boundsViewportToLogical(bounds: CuaBounds): CuaBounds;
  clampLogical(point: CuaPoint): CuaPoint;
}

export function createCuaCoordinateMapper(input: {
  logicalSize: CuaLogicalSize;
  viewport: CuaViewport;
}): CuaCoordinateMapper {
  const { logicalSize, viewport } = input;
  if (
    logicalSize.width <= 0 ||
    logicalSize.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    viewport.deviceScaleFactor <= 0
  ) {
    throw new Error('Invalid CUA coordinate mapping: all dimensions and deviceScaleFactor must be positive');
  }
  const scaleX = viewport.width / logicalSize.width;
  const scaleY = viewport.height / logicalSize.height;
  const deviceScaleFactor = viewport.deviceScaleFactor;
  const physicalWidth = viewport.width * deviceScaleFactor;
  const physicalHeight = viewport.height * deviceScaleFactor;
  const mapping: CuaCoordinateMapping = {
    logicalSize,
    viewport,
    scaleX,
    scaleY,
    deviceScaleFactor,
    physicalWidth,
    physicalHeight,
  };
  const clampLogical = (point: CuaPoint): CuaPoint => ({
    x: Math.min(Math.max(point.x, 0), logicalSize.width),
    y: Math.min(Math.max(point.y, 0), logicalSize.height),
  });
  return {
    mapping,
    logicalToViewport: (point) => ({ x: point.x * scaleX, y: point.y * scaleY }),
    viewportToLogical: (point) => ({ x: point.x / scaleX, y: point.y / scaleY }),
    logicalToPhysical: (point) => ({
      x: point.x * scaleX * deviceScaleFactor,
      y: point.y * scaleY * deviceScaleFactor,
    }),
    physicalToLogical: (point) => ({
      x: point.x / (scaleX * deviceScaleFactor),
      y: point.y / (scaleY * deviceScaleFactor),
    }),
    roundPhysical: (point) => {
      const physical = {
        x: point.x * scaleX * deviceScaleFactor,
        y: point.y * scaleY * deviceScaleFactor,
      };
      return {
        x: Math.min(Math.max(Math.round(physical.x), 0), Math.max(0, Math.floor(physicalWidth) - 1)),
        y: Math.min(Math.max(Math.round(physical.y), 0), Math.max(0, Math.floor(physicalHeight) - 1)),
      };
    },
    boundsViewportToLogical: (bounds) => ({
      x: bounds.x / scaleX,
      y: bounds.y / scaleY,
      width: bounds.width / scaleX,
      height: bounds.height / scaleY,
    }),
    clampLogical,
  };
}

const HEX64_RE = /^[0-9a-f]{16}$/;

function assertHex64(value: string, label: string): void {
  if (!HEX64_RE.test(value)) {
    throw new Error(`${label} must be a 16-char lowercase hex perceptual hash`);
  }
}

/** Average-sample the source grayscale image into 9x8 cells and compute a 64-bit difference hash. */
export function computeDHash(gray: Uint8Array | readonly number[], width: number, height: number): string {
  if (width <= 0 || height <= 0) {
    throw new Error('computeDHash requires positive dimensions');
  }
  if (gray.length < width * height) {
    throw new Error(`computeDHash requires ${width * height} pixels, got ${gray.length}`);
  }
  const cells = new Float64Array(9 * 8);
  for (let ty = 0; ty < 8; ty++) {
    const y0 = Math.floor((ty * height) / 8);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor(((ty + 1) * height) / 8)));
    for (let tx = 0; tx < 9; tx++) {
      const x0 = Math.floor((tx * width) / 9);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor(((tx + 1) * width) / 9)));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += Number(gray[y * width + x] ?? 0);
          count += 1;
        }
      }
      cells[ty * 9 + tx] = count > 0 ? sum / count : 0;
    }
  }
  let hex = '';
  let nibble = 0;
  let bitCount = 0;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const bit = (cells[y * 9 + x + 1] ?? 0) > (cells[y * 9 + x] ?? 0) ? 1 : 0;
      nibble = ((nibble << 1) | bit) & 0xf;
      bitCount += 1;
      if (bitCount === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bitCount = 0;
      }
    }
  }
  return hex;
}

/** 64-bit Hamming distance between two 16-hex-char perceptual hashes (0..64). */
export function hammingDistanceHex64(a: string, b: string): number {
  assertHex64(a, 'a');
  assertHex64(b, 'b');
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let xor = Number.parseInt(a[i] ?? '0', 16) ^ Number.parseInt(b[i] ?? '0', 16);
    while (xor > 0) {
      distance += xor & 1;
      xor >>= 1;
    }
  }
  return distance;
}

export interface CuaStuckLoopOptions {
  /** Max Hamming distance still considered "visually unchanged". */
  hammingThreshold?: number;
  /** Consecutive unchanged non-wait actions before warning. */
  warnAfter?: number;
  /** Consecutive unchanged non-wait actions before aborting into human takeover. */
  abortAfter?: number;
}

export interface CuaStuckLoopDetector {
  record(input: { before: string; after: string; isWait?: boolean }): CuaStuckState;
  reset(): void;
  readonly consecutiveNoChange: number;
}

/** Stuck-loop detection from per-step perceptual screen hashes (CUA-03). Wait steps never count. */
export function createStuckLoopDetector(opts: CuaStuckLoopOptions = {}): CuaStuckLoopDetector {
  const threshold = opts.hammingThreshold ?? 4;
  const warnAfter = opts.warnAfter ?? 4;
  const abortAfter = opts.abortAfter ?? 7;
  if (warnAfter < 1 || abortAfter < warnAfter) {
    throw new Error('Invalid stuck detector thresholds: require 1 <= warnAfter <= abortAfter');
  }
  let consecutive = 0;
  const levelFor = (count: number): CuaStuckState['level'] =>
    count >= abortAfter ? 'abort' : count >= warnAfter ? 'warn' : 'ok';
  return {
    get consecutiveNoChange() {
      return consecutive;
    },
    reset() {
      consecutive = 0;
    },
    record(input) {
      if (input.isWait) {
        return { consecutiveNoChange: consecutive, level: levelFor(consecutive) };
      }
      const distance = hammingDistanceHex64(input.before, input.after);
      if (distance <= threshold) {
        consecutive += 1;
      } else {
        consecutive = 0;
      }
      return { consecutiveNoChange: consecutive, level: levelFor(consecutive), hammingDistance: distance };
    },
  };
}

const FNV_OFFSET_A = 0x811c9dc5;
const FNV_OFFSET_B = 0x01000193;

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Short deterministic snapshot id tied to screen content, takeover epoch, and observe sequence. */
export function computeSnapshotId(input: {
  screenHash: string;
  takeoverEpoch: number;
  observeSeq: number;
}): string {
  assertHex64(input.screenHash, 'screenHash');
  const material = `${input.screenHash}:${input.takeoverEpoch}:${input.observeSeq}`;
  const a = fnv1a32(material, FNV_OFFSET_A).toString(16).padStart(8, '0');
  const b = fnv1a32(material, FNV_OFFSET_B).toString(16).padStart(8, '0');
  return `snp_${(a + b).slice(0, 12)}`;
}

/** Tracks the single valid observation snapshot for a CUA session (CUA-02 / CUA-06). */
export class CuaSnapshotTracker {
  private snapshotId: string | null;
  private takeoverEpoch: number;
  private observeSeq: number;

  constructor(initial?: { snapshotId?: string | null; takeoverEpoch?: number; observeSeq?: number }) {
    this.snapshotId = initial?.snapshotId ?? null;
    this.takeoverEpoch = initial?.takeoverEpoch ?? 0;
    this.observeSeq = initial?.observeSeq ?? 0;
  }

  get currentSnapshotId(): string | null {
    return this.snapshotId;
  }

  get currentTakeoverEpoch(): number {
    return this.takeoverEpoch;
  }

  get currentObserveSeq(): number {
    return this.observeSeq;
  }

  /** Issue a fresh snapshot id for a new observation. */
  issue(screenHash: string, opts?: { keepSeq?: boolean }): string {
    if (!opts?.keepSeq) {
      this.observeSeq += 1;
    }
    const id = computeSnapshotId({
      screenHash,
      takeoverEpoch: this.takeoverEpoch,
      observeSeq: this.observeSeq,
    });
    this.snapshotId = id;
    return id;
  }

  /** Invalidate the current snapshot (e.g. screen changed after an action). */
  invalidate(): void {
    this.snapshotId = null;
  }

  /** Resume after human takeover: bump epoch and require a brand-new observation. */
  bumpTakeoverEpoch(): number {
    this.takeoverEpoch += 1;
    this.snapshotId = null;
    this.observeSeq = 0;
    return this.takeoverEpoch;
  }

  isFresh(presented: string | undefined): boolean {
    if (!presented || !this.snapshotId) return false;
    return presented === this.snapshotId;
  }
}

const SECRET_KEY_RE = /(?:secret|password|passwd|passcode|token|api[_-]?key|authorization|credential)/i;
const REDACTED = '[REDACTED]';

/** In-memory host secret vault: resolves `secretRef` for typing, redacts everything persisted/emitted (CUA-08). */
export class CuaSecretVault {
  private readonly values = new Map<string, string>();

  register(ref: string, value: string): void {
    if (!ref) throw new Error('secretRef is required');
    if (!value) throw new Error('secret value is required');
    this.values.set(ref, value);
  }

  has(ref: string): boolean {
    return this.values.has(ref);
  }

  resolve(ref: string): string | undefined {
    return this.values.get(ref);
  }

  get size(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  redact(input: unknown): unknown {
    const secrets = [...this.values.values()].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
    const scrub = (text: string): string => {
      let out = text;
      for (const secret of secrets) {
        if (out.includes(secret)) {
          out = out.split(secret).join(REDACTED);
        }
      }
      return out;
    };
    const walk = (value: unknown, depth: number): unknown => {
      if (depth > 8) return '[TRUNCATED]';
      if (typeof value === 'string') return scrub(value);
      if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
        return value;
      }
      if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
      if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
          out[key] = SECRET_KEY_RE.test(key) ? REDACTED : walk(val, depth + 1);
        }
        return out;
      }
      return REDACTED;
    };
    return walk(input, 0);
  }

  redactString(text: string): string {
    let out = text;
    for (const secret of this.values.values()) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join(REDACTED);
      }
    }
    return out;
  }
}

export interface CuaUrlPolicyDecision {
  allowed: boolean;
  reason?: string;
  host?: string;
}

function hostMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase().trim();
  if (!pat) return false;
  if (pat.startsWith('*.')) return host.endsWith(pat.slice(1));
  return host === pat;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(h)) return true;
  const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(?:fc|fd|fe80:)/i.test(h)) return true;
  return false;
}

function normalizeOrigin(raw: string): string | null {
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

/** Enforce http/https scheme, private-network guard, and optional host/origin allow/deny lists (CUA-07). */
export function evaluateCuaUrlPolicy(rawUrl: string, policy?: CuaUrlPolicy): CuaUrlPolicyDecision {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'Invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Scheme "${parsed.protocol}" is not allowed; only http/https`,
      host: parsed.hostname,
    };
  }
  const hostname = parsed.hostname;
  const origin = parsed.origin.toLowerCase();
  if (policy?.denyHosts?.some((pattern) => hostMatches(hostname, pattern))) {
    return { allowed: false, reason: `Host "${hostname}" is denied by URL policy`, host: hostname };
  }

  const allowedOrigins = new Set<string>();
  for (const raw of [...(policy?.allowedOrigins ?? []), ...(policy?.allowLoopbackOrigins ?? [])]) {
    const norm = normalizeOrigin(raw);
    if (norm) allowedOrigins.add(norm);
  }
  const explicitlyAllowedOrigin = allowedOrigins.has(origin);
  const explicitlyAllowedHost = Boolean(policy?.allowHosts?.some((pattern) => hostMatches(hostname, pattern)));

  if (policy?.denyPrivateNetwork === true && isPrivateOrLoopbackHost(hostname)) {
    if (!explicitlyAllowedOrigin && !explicitlyAllowedHost) {
      return {
        allowed: false,
        reason: `Private/loopback host "${hostname}" is blocked by URL policy (not in allowedOrigins/allowHosts)`,
        host: hostname,
      };
    }
  }

  if (policy?.allowHosts && policy.allowHosts.length > 0 && !explicitlyAllowedOrigin) {
    if (!explicitlyAllowedHost) {
      return { allowed: false, reason: `Host "${hostname}" is not in the allowed host list`, host: hostname };
    }
  }

  return { allowed: true, host: hostname };
}

const ROLE_SELECTOR_RE = /^role=([a-zA-Z0-9_-]+)(?:\[name(~=|=)["']?([^"'\]]+)["']?\])?$/i;

function matchCuaSelector(elements: readonly CuaElementRef[], rawSelector: string): CuaElementRef | undefined {
  const selector = rawSelector.trim();
  if (!selector) return undefined;

  if (/^#e\d+$/i.test(selector)) {
    const lower = selector.toLowerCase();
    return elements.find((el) => el.ref.toLowerCase() === lower);
  }

  const roleMatch = ROLE_SELECTOR_RE.exec(selector);
  if (roleMatch) {
    const targetRole = (roleMatch[1] ?? '').toLowerCase();
    const op = roleMatch[2];
    const targetName = (roleMatch[3] ?? '').toLowerCase();
    return elements.find((el) => {
      const elRole = (el.role ?? el.tag).toLowerCase();
      if (elRole !== targetRole) return false;
      if (!op) return true;
      const label = (el.name ?? el.text ?? '').toLowerCase();
      return op === '~=' ? label.includes(targetName) : label === targetName;
    });
  }

  const needle = selector.toLowerCase();
  return elements.find((el) => {
    const tag = el.tag.toLowerCase();
    const name = (el.name ?? '').toLowerCase();
    const text = (el.text ?? '').toLowerCase();
    return tag === needle || name.includes(needle) || text.includes(needle);
  });
}

function isVisibleElement(el: CuaElementRef): boolean {
  return el.bounds.width > 0 && el.bounds.height > 0;
}

/** Deterministic DOM & page acceptance assertion evaluator for Stage B3 `runAcceptanceCheck` (zero IO). */
export function evaluateCuaChecks(input: {
  checks: readonly CuaCheck[];
  url: string;
  title?: string;
  elements: readonly CuaElementRef[];
  domText?: string;
}): { passed: boolean; checks: CuaCheckResult[]; failedChecks: string[] } {
  const results: CuaCheckResult[] = [];
  const failedChecks: string[] = [];

  for (const check of input.checks) {
    if (check.kind === 'element_exists') {
      const hit = matchCuaSelector(input.elements, check.selector);
      const passed = Boolean(hit);
      const message = passed
        ? `Matched ${hit!.ref} (${hit!.tag})`
        : `element_exists failed: no element matching "${check.selector}"`;
      results.push({ check, passed, message, ...(hit ? { actual: hit.ref } : {}) });
      if (!passed) failedChecks.push(message);
      continue;
    }

    if (check.kind === 'element_visible') {
      const hit = matchCuaSelector(input.elements, check.selector);
      const passed = Boolean(hit && isVisibleElement(hit));
      const message = passed
        ? `Visible ${hit!.ref} (${hit!.bounds.width}x${hit!.bounds.height})`
        : hit
          ? `element_visible failed: "${check.selector}" matched ${hit.ref} with zero bounds`
          : `element_visible failed: no element matching "${check.selector}"`;
      results.push({ check, passed, message, ...(hit ? { actual: `${hit.bounds.width}x${hit.bounds.height}` } : {}) });
      if (!passed) failedChecks.push(message);
      continue;
    }

    if (check.kind === 'text_contains') {
      const expected = check.text ?? check.expected ?? check.value ?? '';
      let actual = input.domText ?? '';
      if (check.selector) {
        const hit = matchCuaSelector(input.elements, check.selector);
        actual = hit ? [hit.name, hit.text].filter(Boolean).join(' ') : '';
      } else if (!actual) {
        actual = input.elements.map((e) => [e.name, e.text].filter(Boolean).join(' ')).join('\n');
      }
      const passed = expected.length > 0 && actual.includes(expected);
      const message = passed
        ? `Found text "${expected}"`
        : `text_contains failed: expected "${expected}"${check.selector ? ` in "${check.selector}"` : ''}`;
      results.push({ check, passed, message, actual: actual.slice(0, 200) });
      if (!passed) failedChecks.push(message);
      continue;
    }

    if (check.kind === 'url_matches') {
      const pattern = check.pattern ?? check.expected ?? check.value ?? '';
      let passed = false;
      if (pattern.length > 0) {
        if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
          try {
            passed = new RegExp(pattern.slice(1, -1)).test(input.url);
          } catch {
            passed = input.url.includes(pattern);
          }
        } else {
          passed = input.url.includes(pattern);
        }
      }
      const message = passed
        ? `URL matched "${pattern}"`
        : `url_matches failed: "${input.url}" did not match "${pattern}"`;
      results.push({ check, passed, message, actual: input.url });
      if (!passed) failedChecks.push(message);
      continue;
    }

    if (check.kind === 'title_contains') {
      const expected = check.text ?? check.expected ?? check.value ?? '';
      const actual = input.title ?? '';
      const passed = expected.length > 0 && actual.includes(expected);
      const message = passed
        ? `Title contained "${expected}"`
        : `title_contains failed: "${actual}" did not contain "${expected}"`;
      results.push({ check, passed, message, actual });
      if (!passed) failedChecks.push(message);
      continue;
    }

    if (check.kind === 'element_value') {
      const expected = check.expected ?? check.value ?? '';
      const hit = matchCuaSelector(input.elements, check.selector);
      const actual = hit ? (hit.text ?? hit.name ?? '') : '';
      const passed = Boolean(hit) && actual === expected;
      const message = passed
        ? `Element "${check.selector}" matched value "${expected}"`
        : `element_value failed: "${check.selector}" actual="${actual}", expected="${expected}"`;
      results.push({ check, passed, message, actual });
      if (!passed) failedChecks.push(message);
    }
  }

  return {
    passed: failedChecks.length === 0,
    checks: results,
    failedChecks,
  };
}
