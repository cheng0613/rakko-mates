import {
  CUA_LOGICAL_CANVAS,
  CUA_MAX_OBSERVE_ELEMENTS,
  CUA_SNAPSHOT_TTL_MS,
  CuaActionInputSchema,
  CuaDesktopTargetKindSchema,
  CuaTakeoverCategorySchema,
  CuaUrlPolicySchema,
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type CuaAcceptanceReport,
  type CuaActionInput,
  type CuaActionKind,
  type CuaActionResult,
  type CuaActionStep,
  type CuaCheck,
  type CuaCheckResult,
  type CuaDesktopTargetKind,
  type CuaElementRef,
  type CuaGcResult,
  type CuaLogicalSize,
  type CuaNoVncAttachResult,
  type CuaObserveResult,
  type CuaScreenshot,
  type CuaSessionRecord,
  type CuaSessionStatus,
  type CuaTakeoverCategory,
  type CuaTakeoverRecord,
  type CuaTimelineStepRecord,
  type CuaToolName,
  type CuaUrlPolicy,
  type CuaViewport,
  type RequestContext,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import {
  CuaSecretVault,
  CuaSnapshotTracker,
  createCuaCoordinateMapper,
  createStuckLoopDetector,
  evaluateCuaChecks,
  evaluateCuaUrlPolicy,
  hammingDistanceHex64,
  type CuaCoordinateMapper,
  type CuaStuckLoopDetector,
} from '@rakko/state-machines';
import { z } from 'zod';
import type { CuaSandboxRepository } from '../db/repository.js';
import type { CuaBrowserDriver, CuaBrowserSession } from './browser-driver.js';

export interface CuaSandboxServiceOptions {
  repository: CuaSandboxRepository;
  driver: CuaBrowserDriver;
  eventBus?: EventBus;
  urlPolicy?: CuaUrlPolicy;
  maxStepsPerSession?: number;
  orphanTtlMs?: number;
  snapshotTtlMs?: number;
  now?: () => number;
}

export interface AllocateTargetInput {
  targetKind?: CuaDesktopTargetKind;
  url?: string;
  viewport?: CuaViewport;
  logicalSize?: CuaLogicalSize;
  ownerSessionId?: string;
  urlPolicy?: CuaUrlPolicy;
}

export interface ObserveTargetInput {
  cuaSessionId: string;
  includeDomTree?: boolean;
  includeScreenshot?: boolean;
  screenshotFormat?: 'png' | 'jpeg';
}

export interface RunAcceptanceCheckInput {
  url: string;
  runId?: string;
  nodeId?: string;
  prompt?: string;
  ownerSessionId?: string;
  includeScreenshot?: boolean;
  steps?: CuaActionStep[];
  checks?: CuaCheck[];
  urlPolicy?: CuaUrlPolicy;
}

export interface RunAcceptanceCheckOutput {
  cuaSessionId: string;
  status: 'completed' | 'failed';
  passed: boolean;
  url: string;
  title: string;
  snapshotId: string;
  screenHash: string;
  screenshots: CuaScreenshot[];
  elements: CuaElementRef[];
  checks: CuaCheckResult[];
  failedChecks: string[];
  report: CuaAcceptanceReport;
  extractedData: Record<string, unknown>;
  timelineSteps: CuaTimelineStepRecord[];
}

export interface CuaSandboxService {
  readonly repository: CuaSandboxRepository;
  allocateTarget(ctx: RequestContext, input: AllocateTargetInput): Promise<CuaSessionRecord>;
  releaseTarget(ctx: RequestContext, input: { cuaSessionId: string }): Promise<{ released: boolean; session?: CuaSessionRecord }>;
  observe(ctx: RequestContext, input: ObserveTargetInput): Promise<CuaObserveResult>;
  executeAction(ctx: RequestContext, input: CuaActionInput): Promise<CuaActionResult>;
  requestHumanTakeover(
    ctx: RequestContext,
    input: { cuaSessionId: string; category: CuaTakeoverCategory; reason: string },
  ): Promise<{ session: CuaSessionRecord; takeover: CuaTakeoverRecord }>;
  resumeFromTakeover(
    ctx: RequestContext,
    input: { cuaSessionId: string; takeoverId?: string },
  ): Promise<{ session: CuaSessionRecord; takeover: CuaTakeoverRecord; latestSnapshot: CuaObserveResult }>;
  listTimelineSteps(
    ctx: RequestContext,
    input: { cuaSessionId: string; afterStepIndex?: number; limit?: number },
  ): Promise<CuaTimelineStepRecord[]>;
  attachNoVnc(ctx: RequestContext, input: { cuaSessionId: string }): Promise<CuaNoVncAttachResult>;
  gcOrphanContainers(ctx: RequestContext, input?: { maxIdleMs?: number }): Promise<CuaGcResult>;
  getSession(ctx: RequestContext, input: { cuaSessionId: string }): Promise<CuaSessionRecord>;
  listSessions(
    ctx: RequestContext,
    input?: { status?: CuaSessionStatus; ownerSessionId?: string; limit?: number },
  ): Promise<CuaSessionRecord[]>;
  listTakeovers(ctx: RequestContext, input: { cuaSessionId: string }): Promise<CuaTakeoverRecord[]>;
  registerSecretRef(ctx: RequestContext, input: { cuaSessionId: string; secretRef: string; value: string }): Promise<{ registered: true }>;
  runAcceptanceCheck(ctx: RequestContext, input: RunAcceptanceCheckInput): Promise<RunAcceptanceCheckOutput>;
  assertCurrentPage(
    ctx: RequestContext,
    input: { cuaSessionId: string; checks: CuaCheck[]; includeScreenshot?: boolean },
  ): Promise<{
    cuaSessionId: string;
    passed: boolean;
    checks: CuaCheckResult[];
    failedChecks: string[];
    snapshotId: string;
    url: string;
    title: string;
    screenshots: CuaScreenshot[];
  }>;
  getActiveSessionForOwner(ctx: RequestContext, ownerSessionId: string): CuaSessionRecord | undefined;
  close(): Promise<void>;
}

interface ActiveCuaRuntime {
  session: CuaBrowserSession;
  mapper: CuaCoordinateMapper;
  tracker: CuaSnapshotTracker;
  stuck: CuaStuckLoopDetector;
  vault: CuaSecretVault;
  elements: Map<string, CuaElementRef>;
  urlPolicy?: CuaUrlPolicy;
  lastSnapshotIssuedAtMs: number;
  lastTouchedAtMs: number;
  mutex: Promise<void>;
}

const TOOL_FOR_ACTION: Record<CuaActionKind, CuaToolName> = {
  click: 'cua_click',
  type: 'cua_type',
  hotkey: 'cua_hotkey',
  scroll: 'cua_scroll',
  drag: 'cua_drag',
  open_url: 'cua_open_url',
  wait: 'cua_wait',
};

function mergeUrlPolicies(base?: CuaUrlPolicy, override?: CuaUrlPolicy): CuaUrlPolicy | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  const allowHosts = override.allowHosts ?? base.allowHosts;
  const denyHosts = [...new Set([...(base.denyHosts ?? []), ...(override.denyHosts ?? [])])];
  const allowedOrigins = [
    ...new Set([
      ...(base.allowedOrigins ?? []),
      ...(base.allowLoopbackOrigins ?? []),
      ...(override.allowedOrigins ?? []),
      ...(override.allowLoopbackOrigins ?? []),
    ]),
  ];
  const denyPrivateNetwork = override.denyPrivateNetwork ?? base.denyPrivateNetwork;
  return {
    ...(allowHosts ? { allowHosts } : {}),
    ...(denyHosts.length > 0 ? { denyHosts } : {}),
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(denyPrivateNetwork !== undefined ? { denyPrivateNetwork } : {}),
  };
}

export function createCuaSandboxService(opts: CuaSandboxServiceOptions): CuaSandboxService {
  const { repository, driver, eventBus } = opts;
  const now = opts.now ?? (() => Date.now());
  const maxStepsPerSession = opts.maxStepsPerSession ?? 200;
  const orphanTtlMs = opts.orphanTtlMs ?? 30 * 60 * 1000;
  const snapshotTtlMs = opts.snapshotTtlMs ?? CUA_SNAPSHOT_TTL_MS;
  const runtimes = new Map<string, ActiveCuaRuntime>();

  const mustGetSession = (ctx: RequestContext, cuaSessionId: string): CuaSessionRecord => {
    const rec = repository.getSession(cuaSessionId);
    if (!rec || rec.workspaceId !== ctx.workspaceId) {
      throw new RakkoError('NOT_FOUND', `CUA session "${cuaSessionId}" not found`);
    }
    return rec;
  };

  const mustGetRuntime = (cuaSessionId: string): ActiveCuaRuntime => {
    const rt = runtimes.get(cuaSessionId);
    if (!rt) {
      throw new RakkoError('CONFLICT', `CUA session "${cuaSessionId}" is not active or has been released`);
    }
    return rt;
  };

  const withSessionLock = async <T>(rt: ActiveCuaRuntime, fn: () => Promise<T>): Promise<T> => {
    const prev = rt.mutex;
    let release!: () => void;
    rt.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const publishEvent = async (
    ctx: RequestContext,
    event:
      | { topic: 'cua.timeline.step'; payload: { cuaSessionId: string; stepIndex: number; action: string; thumbUri?: string } }
      | { topic: 'cua.takeover.requested'; payload: { cuaSessionId: string; category: CuaTakeoverCategory; reason: string } },
  ): Promise<void> => {
    if (!eventBus) return;
    try {
      await eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: event.topic,
        aggregateId: event.payload.cuaSessionId,
        aggregateVersion: 1,
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        traceId: ctx.traceId,
        occurredAt: now(),
        payload: event.payload,
      } as Parameters<EventBus['publish']>[0]);
    } catch (err) {
      console.warn(`[cua-sandbox] Failed to publish ${event.topic}:`, err);
    }
  };

  const observeInternal = async (
    ctx: RequestContext,
    rec: CuaSessionRecord,
    rt: ActiveCuaRuntime,
    input: { includeDomTree?: boolean; includeScreenshot?: boolean; screenshotFormat?: 'png' | 'jpeg' },
  ): Promise<CuaObserveResult> => {
    const snap = await rt.session.snapshot({
      includeDomTree: input.includeDomTree !== false,
      ...(input.includeScreenshot !== undefined ? { includeScreenshot: input.includeScreenshot } : {}),
      ...(input.screenshotFormat ? { screenshotFormat: input.screenshotFormat } : {}),
    });

    const truncated = snap.elements.length > CUA_MAX_OBSERVE_ELEMENTS;
    const bounded = snap.elements.slice(0, CUA_MAX_OBSERVE_ELEMENTS);
    rt.elements.clear();
    const elements: CuaElementRef[] = bounded.map((raw, idx) => {
      const ref = `#e${idx + 1}`;
      const el: CuaElementRef = {
        ref,
        tag: raw.tag,
        ...(raw.role ? { role: raw.role } : {}),
        ...(raw.name ? { name: raw.name } : {}),
        ...(raw.text !== undefined ? { text: raw.text } : {}),
        bounds: rt.mapper.boundsViewportToLogical(raw.bounds),
      };
      rt.elements.set(ref, el);
      return el;
    });

    const issuedAtMs = now();
    const snapshotId = rt.tracker.issue(snap.screenHash);
    rt.lastSnapshotIssuedAtMs = issuedAtMs;
    rt.lastTouchedAtMs = issuedAtMs;

    repository.updateSession(rec.id, {
      url: snap.url,
      title: snap.title,
      snapshotId,
      screenHash: snap.screenHash,
      updatedAtMs: issuedAtMs,
    });

    return {
      cuaSessionId: rec.id,
      snapshotId,
      url: snap.url,
      title: snap.title,
      logicalSize: rec.logicalSize,
      viewport: snap.viewport,
      elements,
      truncated,
      ...(snap.domText !== undefined ? { domText: snap.domText } : {}),
      ...(snap.screenshot ? { screenshot: snap.screenshot } : {}),
      screenHash: snap.screenHash,
      issuedAtMs,
    };
  };

  const triggerTakeoverInternal = async (
    ctx: RequestContext,
    cuaSessionId: string,
    rt: ActiveCuaRuntime,
    category: CuaTakeoverCategory,
    reason: string,
  ): Promise<{ session: CuaSessionRecord; takeover: CuaTakeoverRecord }> => {
    const ts = now();
    rt.tracker.invalidate();
    rt.elements.clear();
    const safeReason = rt.vault.redactString(reason);
    const takeover: CuaTakeoverRecord = repository.createTakeover({
      id: createPrefixedId(ID_PREFIXES.cuaTakeover),
      cuaSessionId,
      category,
      reason: safeReason,
      status: 'pending',
      createdAtMs: ts,
    });
    const updated = repository.updateSession(cuaSessionId, {
      status: 'awaiting_human',
      snapshotId: null,
      activeTakeoverId: takeover.id,
      updatedAtMs: ts,
    })!;
    await publishEvent(ctx, {
      topic: 'cua.takeover.requested',
      payload: { cuaSessionId, category, reason: safeReason },
    });
    return { session: updated, takeover };
  };

  const service: CuaSandboxService = {
    repository,

    async allocateTarget(ctx, input) {
      const targetKind = CuaDesktopTargetKindSchema.parse(input.targetKind ?? 'browser_cdp');
      if (targetKind !== 'browser_cdp') {
        throw new RakkoError(
          'FORBIDDEN',
          `Target kind "${targetKind}" is not enabled in Stage B3; only "browser_cdp" is supported`,
        );
      }

      const effectivePolicy = mergeUrlPolicies(opts.urlPolicy, input.urlPolicy ? CuaUrlPolicySchema.parse(input.urlPolicy) : undefined);
      const initialUrl = input.url ?? 'about:blank';
      if (input.url) {
        const decision = evaluateCuaUrlPolicy(input.url, effectivePolicy);
        if (!decision.allowed) {
          throw new RakkoError('FORBIDDEN', decision.reason ?? `URL "${input.url}" denied by CUA URL policy`);
        }
      }

      const logicalSize = input.logicalSize ?? CUA_LOGICAL_CANVAS;
      let browserSession: CuaBrowserSession;
      try {
        browserSession = await driver.launch({
          ...(input.url ? { url: input.url } : {}),
          ...(input.viewport ? { viewport: input.viewport } : {}),
        });
      } catch (err) {
        if (err instanceof RakkoError) throw err;
        throw new RakkoError(
          'NODE_OFFLINE',
          `Failed to launch browser_cdp target: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const ts = now();
      const id = createPrefixedId(ID_PREFIXES.cuaSession);
      const mapper = createCuaCoordinateMapper({ logicalSize, viewport: browserSession.viewport });
      const rec = repository.createSession({
        id,
        workspaceId: ctx.workspaceId,
        targetKind,
        status: 'active',
        url: initialUrl,
        logicalSize,
        viewport: browserSession.viewport,
        takeoverEpoch: 0,
        stepCount: 0,
        ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
        createdAtMs: ts,
        updatedAtMs: ts,
      });

      runtimes.set(id, {
        session: browserSession,
        mapper,
        tracker: new CuaSnapshotTracker(),
        stuck: createStuckLoopDetector(),
        vault: new CuaSecretVault(),
        elements: new Map(),
        ...(effectivePolicy ? { urlPolicy: effectivePolicy } : {}),
        lastSnapshotIssuedAtMs: 0,
        lastTouchedAtMs: ts,
        mutex: Promise.resolve(),
      });

      return rec;
    },

    async releaseTarget(ctx, input) {
      const rec = repository.getSession(input.cuaSessionId);
      if (!rec || rec.workspaceId !== ctx.workspaceId) {
        return { released: false };
      }
      const rt = runtimes.get(rec.id);
      if (rt) {
        runtimes.delete(rec.id);
        rt.vault.clear();
        rt.elements.clear();
        await rt.session.close().catch(() => {});
      }
      if (rec.status === 'released') {
        return { released: true, session: rec };
      }
      const ts = now();
      const updated = repository.updateSession(rec.id, {
        status: 'released',
        snapshotId: null,
        activeTakeoverId: null,
        updatedAtMs: ts,
        releasedAtMs: ts,
      })!;
      return { released: true, session: updated };
    },

    async observe(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      if (rec.status === 'released') {
        throw new RakkoError('CONFLICT', `CUA session "${rec.id}" has already been released`);
      }
      const rt = mustGetRuntime(rec.id);
      return withSessionLock(rt, () => observeInternal(ctx, rec, rt, input));
    },

    async executeAction(ctx, rawInput) {
      const parsed = CuaActionInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new RakkoError('INVALID_PARAMS', 'Invalid CUA action input', {
          details: parsed.error.flatten(),
        });
      }
      const input = parsed.data;
      const rec = mustGetSession(ctx, input.cuaSessionId);
      const rt = mustGetRuntime(rec.id);

      return withSessionLock(rt, async () => {
        const startedAt = now();
        rt.lastTouchedAtMs = startedAt;
        const freshRec = repository.getSession(rec.id)!;

        const recordRejected = async (
          errorCode: string,
          message: string,
          target?: CuaTimelineStepRecord['target'],
        ): Promise<never> => {
          const stepIndex = repository.nextStepIndex(freshRec.id);
          const safeArgs = rt.vault.redact(input) as Record<string, unknown>;
          const step: CuaTimelineStepRecord = {
            id: createPrefixedId(ID_PREFIXES.sessionEvent),
            cuaSessionId: freshRec.id,
            stepIndex,
            action: input.action,
            toolName: TOOL_FOR_ACTION[input.action],
            ...(target ? { target } : {}),
            argsRedacted: safeArgs,
            outcome: 'rejected',
            errorCode,
            durationMs: Math.max(0, now() - startedAt),
            ...(rt.tracker.currentSnapshotId ? { snapshotBeforeId: rt.tracker.currentSnapshotId } : {}),
            createdAtMs: now(),
          };
          repository.appendTimelineStep(step);
          await publishEvent(ctx, {
            topic: 'cua.timeline.step',
            payload: { cuaSessionId: freshRec.id, stepIndex, action: input.action },
          });
          throw new RakkoError(errorCode as ConstructorParameters<typeof RakkoError>[0], rt.vault.redactString(message));
        };

        if (freshRec.status === 'awaiting_human') {
          await recordRejected(
            'HUMAN_TAKEOVER_REQUIRED',
            `CUA session "${freshRec.id}" is awaiting human takeover resolution (${freshRec.activeTakeoverId ?? 'pending'})`,
          );
        }
        if (freshRec.status === 'released') {
          await recordRejected('CONFLICT', `CUA session "${freshRec.id}" is already released`);
        }
        if (freshRec.stepCount >= maxStepsPerSession) {
          await recordRejected(
            'CONFLICT',
            `CUA session "${freshRec.id}" reached maxStepsPerSession (${maxStepsPerSession})`,
          );
        }

        const requiresSnapshot =
          input.action === 'click' ||
          input.action === 'type' ||
          input.action === 'hotkey' ||
          input.action === 'scroll' ||
          input.action === 'drag';
        const snapshotBeforeId = rt.tracker.currentSnapshotId ?? undefined;

        if (requiresSnapshot) {
          const presented = 'snapshotId' in input ? input.snapshotId : undefined;
          const isExpired =
            rt.lastSnapshotIssuedAtMs > 0 && now() - rt.lastSnapshotIssuedAtMs > snapshotTtlMs;
          if (!presented || isExpired || !rt.tracker.isFresh(presented)) {
            await recordRejected(
              'STALE_SNAPSHOT',
              `Snapshot "${presented ?? 'missing'}" is stale or expired; call cua_observe before ${input.action}`,
            );
          }
        }

        if (input.action === 'open_url') {
          const decision = evaluateCuaUrlPolicy(input.url, rt.urlPolicy);
          if (!decision.allowed) {
            await recordRejected('FORBIDDEN', decision.reason ?? `URL "${input.url}" denied by URL policy`);
          }
        }

        // Resolve logical target & secret BEFORE mutating browser state
        let targetMeta: CuaTimelineStepRecord['target'];
        let clickPointLogical: { x: number; y: number } | undefined;
        let resolvedTypeText: string | undefined;

        if (input.action === 'click') {
          if (input.elementRef) {
            const el = rt.elements.get(input.elementRef);
            if (!el) {
              await recordRejected('INVALID_PARAMS', `Unknown elementRef "${input.elementRef}" in current snapshot`, {
                elementRef: input.elementRef,
              });
            }
            clickPointLogical = {
              x: el!.bounds.x + el!.bounds.width / 2,
              y: el!.bounds.y + el!.bounds.height / 2,
            };
            targetMeta = { elementRef: input.elementRef, x: clickPointLogical.x, y: clickPointLogical.y };
          } else {
            clickPointLogical = rt.mapper.clampLogical({ x: input.x!, y: input.y! });
            targetMeta = { x: clickPointLogical.x, y: clickPointLogical.y };
          }
        } else if (input.action === 'type') {
          if (input.elementRef) {
            const el = rt.elements.get(input.elementRef);
            if (!el) {
              await recordRejected('INVALID_PARAMS', `Unknown elementRef "${input.elementRef}" in current snapshot`, {
                elementRef: input.elementRef,
              });
            }
            clickPointLogical = {
              x: el!.bounds.x + el!.bounds.width / 2,
              y: el!.bounds.y + el!.bounds.height / 2,
            };
            targetMeta = { elementRef: input.elementRef, x: clickPointLogical.x, y: clickPointLogical.y };
          }
          if (input.secretRef) {
            const secret = rt.vault.resolve(input.secretRef);
            if (secret === undefined) {
              await recordRejected('NOT_FOUND', `Secret ref "${input.secretRef}" is not registered in host vault`);
            }
            resolvedTypeText = secret;
          } else {
            resolvedTypeText = input.text ?? '';
          }
        }

        const beforeSnap = await rt.session.snapshot({ includeDomTree: false, includeScreenshot: false });
        const screenHashBefore = freshRec.screenHash ?? beforeSnap.screenHash;

        try {
          if (input.action === 'click') {
            const vp = rt.mapper.logicalToViewport(clickPointLogical!);
            const phys = rt.mapper.roundPhysical(clickPointLogical!);
            await rt.session.click(vp, {
              ...(input.button ? { button: input.button } : {}),
              ...(input.count ? { count: input.count } : {}),
              physicalPoint: phys,
            });
          } else if (input.action === 'type') {
            if (clickPointLogical) {
              const vp = rt.mapper.logicalToViewport(clickPointLogical);
              const phys = rt.mapper.roundPhysical(clickPointLogical);
              await rt.session.click(vp, { button: 'left', count: 1, physicalPoint: phys });
            }
            await rt.session.type(resolvedTypeText!, {
              ...(input.clearFirst ? { clearFirst: true } : {}),
              ...(input.pressEnter ? { pressEnter: true } : {}),
            });
          } else if (input.action === 'hotkey') {
            await rt.session.hotkey(input.keys);
          } else if (input.action === 'scroll') {
            const pt = rt.mapper.clampLogical({
              x: input.x ?? freshRec.logicalSize.width / 2,
              y: input.y ?? freshRec.logicalSize.height / 2,
            });
            await rt.session.scroll(rt.mapper.logicalToViewport(pt), input.deltaX, input.deltaY);
          } else if (input.action === 'drag') {
            const fromVp = rt.mapper.logicalToViewport(rt.mapper.clampLogical(input.from));
            const toVp = rt.mapper.logicalToViewport(rt.mapper.clampLogical(input.to));
            await rt.session.drag(fromVp, toVp);
          } else if (input.action === 'open_url') {
            await rt.session.openUrl(input.url, input.waitUntil);
          } else if (input.action === 'wait') {
            await rt.session.wait(input.ms);
          }
        } catch (err) {
          const safeMsg = rt.vault.redactString(err instanceof Error ? err.message : String(err));
          const stepIndex = repository.nextStepIndex(freshRec.id);
          const safeArgs = rt.vault.redact(input) as Record<string, unknown>;
          if (input.action === 'type' && input.secretRef) {
            safeArgs.text = '[REDACTED]';
            safeArgs.secretRef = '[REDACTED]';
          }
          repository.appendTimelineStep({
            id: createPrefixedId(ID_PREFIXES.sessionEvent),
            cuaSessionId: freshRec.id,
            stepIndex,
            action: input.action,
            toolName: TOOL_FOR_ACTION[input.action],
            ...(targetMeta ? { target: targetMeta } : {}),
            argsRedacted: safeArgs,
            outcome: 'error',
            errorCode: 'INTERNAL_ERROR',
            screenHashBefore,
            durationMs: Math.max(0, now() - startedAt),
            ...(snapshotBeforeId ? { snapshotBeforeId } : {}),
            createdAtMs: now(),
          });
          throw new RakkoError('INTERNAL_ERROR', `CUA ${input.action} failed: ${safeMsg}`);
        }

        const afterSnap = await rt.session.snapshot({ includeDomTree: false, includeScreenshot: false });
        const screenHashAfter = afterSnap.screenHash;
        const distance = hammingDistanceHex64(screenHashBefore, screenHashAfter);
        const stuck = rt.stuck.record({
          before: screenHashBefore,
          after: screenHashAfter,
          isWait: input.action === 'wait',
        });

        const urlChanged = afterSnap.url !== freshRec.url;
        const snapshotInvalidated = input.action === 'open_url' || urlChanged || distance > 4;
        if (snapshotInvalidated) {
          rt.tracker.invalidate();
          rt.elements.clear();
        }

        let takeoverId: string | undefined;
        let warning: string | undefined;
        if (stuck.level === 'warn') {
          warning = `Screen unchanged for ${stuck.consecutiveNoChange} consecutive steps; re-observe or try a different strategy.`;
        } else if (stuck.level === 'abort') {
          const triggered = await triggerTakeoverInternal(
            ctx,
            freshRec.id,
            rt,
            'stalled',
            `CUA loop stalled after ${stuck.consecutiveNoChange} consecutive unchanged actions`,
          );
          takeoverId = triggered.takeover.id;
          warning = `Stuck loop aborted after ${stuck.consecutiveNoChange} unchanged steps; human takeover ${takeoverId} requested.`;
        }

        const ts = now();
        const nextStepCount = freshRec.stepCount + 1;
        const stepIndex = repository.nextStepIndex(freshRec.id);
        const safeArgs = rt.vault.redact(input) as Record<string, unknown>;
        if (input.action === 'type' && input.secretRef) {
          safeArgs.text = '[REDACTED]';
          safeArgs.secretRef = '[REDACTED]';
        }
        const snapshotAfterId = rt.tracker.currentSnapshotId ?? '';

        repository.appendTimelineStep({
          id: createPrefixedId(ID_PREFIXES.sessionEvent),
          cuaSessionId: freshRec.id,
          stepIndex,
          action: input.action,
          toolName: TOOL_FOR_ACTION[input.action],
          ...(targetMeta ? { target: targetMeta } : {}),
          argsRedacted: safeArgs,
          outcome: 'ok',
          screenHashBefore,
          screenHashAfter,
          hammingDistance: distance,
          stuckCount: stuck.consecutiveNoChange,
          durationMs: Math.max(0, ts - startedAt),
          ...(snapshotBeforeId ? { snapshotBeforeId } : {}),
          ...(snapshotAfterId ? { snapshotAfterId } : {}),
          createdAtMs: ts,
        });

        repository.updateSession(freshRec.id, {
          url: afterSnap.url,
          title: afterSnap.title,
          screenHash: screenHashAfter,
          ...(snapshotInvalidated ? { snapshotId: null } : {}),
          stepCount: nextStepCount,
          updatedAtMs: ts,
        });

        await publishEvent(ctx, {
          topic: 'cua.timeline.step',
          payload: { cuaSessionId: freshRec.id, stepIndex, action: input.action },
        });

        return {
          cuaSessionId: freshRec.id,
          stepIndex,
          action: input.action,
          snapshotId: snapshotAfterId,
          snapshotInvalidated: snapshotInvalidated || Boolean(takeoverId),
          mustObserve: snapshotInvalidated || Boolean(takeoverId),
          screenHash: screenHashAfter,
          stuck,
          ...(warning ? { warning } : {}),
          ...(takeoverId ? { takeoverId } : {}),
        };
      });
    },

    async requestHumanTakeover(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      const rt = mustGetRuntime(rec.id);
      const category = CuaTakeoverCategorySchema.parse(input.category);
      return withSessionLock(rt, () => triggerTakeoverInternal(ctx, rec.id, rt, category, input.reason));
    },

    async resumeFromTakeover(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      const rt = mustGetRuntime(rec.id);
      return withSessionLock(rt, async () => {
        const fresh = repository.getSession(rec.id)!;
        const targetTakeoverId = input.takeoverId ?? fresh.activeTakeoverId;
        if (fresh.status !== 'awaiting_human' || !targetTakeoverId) {
          throw new RakkoError('CONFLICT', `CUA session "${rec.id}" has no active human takeover to resume`);
        }
        const tk = repository.getTakeover(targetTakeoverId);
        if (!tk || tk.cuaSessionId !== rec.id || tk.status !== 'pending') {
          throw new RakkoError('NOT_FOUND', `Pending takeover "${targetTakeoverId}" not found for session "${rec.id}"`);
        }

        const ts = now();
        const resumedTakeover = repository.resumeTakeover(tk.id, ts)!;
        const nextEpoch = rt.tracker.bumpTakeoverEpoch();
        rt.stuck.reset();
        rt.elements.clear();

        const activeRec = repository.updateSession(rec.id, {
          status: 'active',
          takeoverEpoch: nextEpoch,
          activeTakeoverId: null,
          snapshotId: null,
          screenHash: null,
          updatedAtMs: ts,
        })!;

        const latestSnapshot = await observeInternal(ctx, activeRec, rt, { includeDomTree: true });
        return {
          session: repository.getSession(rec.id)!,
          takeover: resumedTakeover,
          latestSnapshot,
        };
      });
    },

    async listTimelineSteps(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      return repository.listTimelineSteps(rec.id, {
        ...(input.afterStepIndex !== undefined ? { afterStepIndex: input.afterStepIndex } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    },

    async attachNoVnc(ctx, input) {
      mustGetSession(ctx, input.cuaSessionId);
      return {
        supported: false,
        reason: 'noVNC interactive takeover is reserved for Stage D sandbox_docker targets; browser_cdp uses DOM/screenshot takeover.',
      };
    },

    async gcOrphanContainers(ctx, input) {
      const maxIdleMs = input?.maxIdleMs ?? orphanTtlMs;
      const cutoff = now() - maxIdleMs;
      const candidates = repository.listNonReleasedSessions(ctx.workspaceId);
      let reclaimed = 0;

      for (const rec of candidates) {
        const rt = runtimes.get(rec.id);
        const lastActive = rt ? rt.lastTouchedAtMs : rec.updatedAtMs;
        if (!rt || lastActive <= cutoff) {
          if (rt) {
            runtimes.delete(rec.id);
            rt.vault.clear();
            rt.elements.clear();
            await rt.session.close().catch(() => {});
          }
          const ts = now();
          repository.updateSession(rec.id, {
            status: 'released',
            snapshotId: null,
            activeTakeoverId: null,
            updatedAtMs: ts,
            releasedAtMs: ts,
          });
          reclaimed += 1;
        }
      }

      return { scanned: candidates.length, reclaimed };
    },

    async getSession(ctx, input) {
      return mustGetSession(ctx, input.cuaSessionId);
    },

    async listSessions(ctx, input) {
      return repository.listSessions(ctx.workspaceId, input);
    },

    async listTakeovers(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      return repository.listTakeovers(rec.id);
    },

    async registerSecretRef(ctx, input) {
      const rec = mustGetSession(ctx, input.cuaSessionId);
      const rt = mustGetRuntime(rec.id);
      rt.vault.register(input.secretRef, input.value);
      return { registered: true };
    },

    async runAcceptanceCheck(ctx, input) {
      const session = await service.allocateTarget(ctx, {
        targetKind: 'browser_cdp',
        url: input.url,
        ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
        ...(input.urlPolicy ? { urlPolicy: input.urlPolicy } : {}),
      });

      let stepFailure: string | undefined;
      try {
        if (input.steps && input.steps.length > 0) {
          for (const rawStep of input.steps) {
            const obs = await service.observe(ctx, { cuaSessionId: session.id, includeDomTree: true });
            const stepObj: Record<string, unknown> = {
              ...rawStep,
              cuaSessionId: session.id,
              snapshotId: obs.snapshotId,
            };
            // Convenience fuzzy match: if selector/name is passed instead of #eN, resolve from current elements
            if (!stepObj.elementRef && typeof rawStep.selector === 'string') {
              const needle = String(rawStep.selector).toLowerCase();
              const hit = obs.elements.find(
                (el) =>
                  el.ref.toLowerCase() === needle ||
                  (el.name ?? '').toLowerCase().includes(needle) ||
                  (el.text ?? '').toLowerCase().includes(needle),
              );
              if (hit) stepObj.elementRef = hit.ref;
            }
            try {
              await service.executeAction(ctx, stepObj as CuaActionInput);
            } catch (err) {
              stepFailure = `Step "${rawStep.action}" failed: ${err instanceof Error ? err.message : String(err)}`;
              break;
            }
          }
        }

        const finalObs = await service.observe(ctx, {
          cuaSessionId: session.id,
          includeDomTree: true,
          includeScreenshot: input.includeScreenshot !== false,
        });

        const evalResult =
          input.checks && input.checks.length > 0
            ? evaluateCuaChecks({
                checks: input.checks,
                url: finalObs.url,
                title: finalObs.title,
                elements: finalObs.elements,
                ...(finalObs.domText !== undefined ? { domText: finalObs.domText } : {}),
              })
            : { passed: true, checks: [] as CuaCheckResult[], failedChecks: [] as string[] };

        const failedChecks = [...(stepFailure ? [stepFailure] : []), ...evalResult.failedChecks];
        const passed = !stepFailure && evalResult.passed;
        const screenshots = finalObs.screenshot ? [finalObs.screenshot] : [];
        const report: CuaAcceptanceReport = {
          cuaSessionId: session.id,
          passed,
          checks: evalResult.checks,
          failedChecks,
          screenshots,
        };
        const timelineSteps = repository.listTimelineSteps(session.id);

        return {
          cuaSessionId: session.id,
          status: passed ? 'completed' : 'failed',
          passed,
          url: finalObs.url,
          title: finalObs.title,
          snapshotId: finalObs.snapshotId,
          screenHash: finalObs.screenHash,
          screenshots,
          elements: finalObs.elements,
          checks: evalResult.checks,
          failedChecks,
          report,
          extractedData: {
            url: finalObs.url,
            title: finalObs.title,
            elementCount: finalObs.elements.length,
            ...(input.prompt ? { prompt: input.prompt } : {}),
            ...(input.runId ? { runId: input.runId } : {}),
            ...(input.nodeId ? { nodeId: input.nodeId } : {}),
            report,
          },
          timelineSteps,
        };
      } finally {
        await service.releaseTarget(ctx, { cuaSessionId: session.id }).catch(() => {});
      }
    },

    async assertCurrentPage(ctx, input) {
      const obs = await service.observe(ctx, {
        cuaSessionId: input.cuaSessionId,
        includeDomTree: true,
        ...(input.includeScreenshot !== undefined ? { includeScreenshot: input.includeScreenshot } : {}),
      });
      const evalRes = evaluateCuaChecks({
        checks: input.checks,
        url: obs.url,
        title: obs.title,
        elements: obs.elements,
        ...(obs.domText !== undefined ? { domText: obs.domText } : {}),
      });
      return {
        cuaSessionId: input.cuaSessionId,
        passed: evalRes.passed,
        checks: evalRes.checks,
        failedChecks: evalRes.failedChecks,
        snapshotId: obs.snapshotId,
        url: obs.url,
        title: obs.title,
        screenshots: obs.screenshot ? [obs.screenshot] : [],
      };
    },

    getActiveSessionForOwner(ctx, ownerSessionId) {
      const active = repository.listSessions(ctx.workspaceId, { ownerSessionId, status: 'active', limit: 1 })[0];
      if (active && runtimes.has(active.id)) return active;
      const awaiting = repository.listSessions(ctx.workspaceId, { ownerSessionId, status: 'awaiting_human', limit: 1 })[0];
      if (awaiting && runtimes.has(awaiting.id)) return awaiting;
      return undefined;
    },

    async close() {
      for (const [id, rt] of runtimes) {
        runtimes.delete(id);
        rt.vault.clear();
        rt.elements.clear();
        await rt.session.close().catch(() => {});
      }
      repository.close();
    },
  };

  return service;
}

const AllocateSchema = z.object({
  targetKind: CuaDesktopTargetKindSchema.optional(),
  url: z.string().optional(),
  viewport: z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      deviceScaleFactor: z.number().positive(),
    })
    .optional(),
  logicalSize: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  ownerSessionId: z.string().min(1).optional(),
  urlPolicy: CuaUrlPolicySchema.optional(),
});

export function registerCuaSandboxEndpoints(registry: ServiceRegistry, service: CuaSandboxService): void {
  registry.register('cua-sandbox', 'allocateTarget', (ctx, raw) =>
    service.allocateTarget(ctx, AllocateSchema.parse(raw ?? {}) as AllocateTargetInput),
  );
  registry.register('cua-sandbox', 'releaseTarget', (ctx, raw: { cuaSessionId: string }) =>
    service.releaseTarget(ctx, raw),
  );
  registry.register('cua-sandbox', 'observe', (ctx, raw: ObserveTargetInput) => service.observe(ctx, raw));
  registry.register('cua-sandbox', 'executeAction', (ctx, raw: CuaActionInput) => service.executeAction(ctx, raw));
  registry.register(
    'cua-sandbox',
    'requestHumanTakeover',
    (ctx, raw: { cuaSessionId: string; category: CuaTakeoverCategory; reason: string }) =>
      service.requestHumanTakeover(ctx, raw),
  );
  registry.register(
    'cua-sandbox',
    'resumeFromTakeover',
    (ctx, raw: { cuaSessionId: string; takeoverId?: string }) => service.resumeFromTakeover(ctx, raw),
  );
  registry.register(
    'cua-sandbox',
    'listTimelineSteps',
    (ctx, raw: { cuaSessionId: string; afterStepIndex?: number; limit?: number }) =>
      service.listTimelineSteps(ctx, raw),
  );
  registry.register('cua-sandbox', 'attachNoVnc', (ctx, raw: { cuaSessionId: string }) => service.attachNoVnc(ctx, raw));
  registry.register('cua-sandbox', 'gcOrphanContainers', (ctx, raw?: { maxIdleMs?: number }) =>
    service.gcOrphanContainers(ctx, raw),
  );
  registry.register('cua-sandbox', 'getSession', (ctx, raw: { cuaSessionId: string }) => service.getSession(ctx, raw));
  registry.register(
    'cua-sandbox',
    'listSessions',
    (ctx, raw?: { status?: CuaSessionStatus; ownerSessionId?: string; limit?: number }) =>
      service.listSessions(ctx, raw),
  );
  registry.register('cua-sandbox', 'listTakeovers', (ctx, raw: { cuaSessionId: string }) =>
    service.listTakeovers(ctx, raw),
  );
  registry.register(
    'cua-sandbox',
    'registerSecretRef',
    (ctx, raw: { cuaSessionId: string; secretRef: string; value: string }) => service.registerSecretRef(ctx, raw),
  );
  registry.register('cua-sandbox', 'runAcceptanceCheck', (ctx, raw: RunAcceptanceCheckInput) =>
    service.runAcceptanceCheck(ctx, raw),
  );
}
