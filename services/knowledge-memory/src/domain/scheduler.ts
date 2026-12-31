import crypto from 'node:crypto';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type RequestContext,
  type ScheduleRunRecord,
} from '@rakko/contracts';
import { buildScheduleFireKey, computeNextCronTimestamp } from '@rakko/state-machines';
import type { StoredSchedule } from '../db/repository.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type SchedulerSlice = Pick<
  KnowledgeMemoryService,
  | 'scheduleUpsert'
  | 'scheduleList'
  | 'scheduleDelete'
  | 'scheduleToggle'
  | 'scheduleListRuns'
  | 'scheduleTriggerManual'
  | 'scheduleTriggerWebhook'
  | 'tickSchedules'
  | 'startSchedulerLoop'
  | 'stopSchedulerLoop'
>;

export function createSchedulerDomain(deps: KmDomainDeps): SchedulerSlice {
  const { repository, eventBus, secretCipher, getNowMs, onScheduleFire } = deps;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;

  async function executeScheduleFire(
    ctx: RequestContext,
    sched: StoredSchedule,
    fireKey: string,
    triggerSource: 'timer' | 'webhook' | 'event' | 'manual',
    nowMs: number,
    webhookPayload?: unknown,
  ): Promise<{ fired: boolean; duplicate?: boolean; run?: ScheduleRunRecord }> {
    const isBusy = repository.hasRunningScheduleRun(sched.id);
    if (isBusy && sched.concurrencyPolicy === 'skip') {
      const skipped = repository.claimScheduleRun({
        scheduleId: sched.id,
        workspaceId: sched.workspaceId,
        fireKey,
        status: 'skipped',
        triggerSource,
        resultSummary: 'Skipped due to concurrency_policy=skip (previous run still active)',
        startedAtMs: nowMs,
        finishedAtMs: nowMs,
      });
      if (!skipped) return { fired: false, duplicate: true };
      return { fired: false, run: skipped };
    }
    if (isBusy && sched.concurrencyPolicy === 'replace') {
      repository.cancelRunningScheduleRuns(sched.id, nowMs);
    }

    const claimed = repository.claimScheduleRun({
      scheduleId: sched.id,
      workspaceId: sched.workspaceId,
      fireKey,
      status: 'running',
      triggerSource,
      startedAtMs: nowMs,
    });
    if (!claimed) {
      return { fired: false, duplicate: true };
    }

    const { webhookSecretEnc: _omit, ...pubSched } = sched;
    try {
      let summary = `Triggered ${sched.actionKind}`;
      if (onScheduleFire) {
        const resText = await onScheduleFire(ctx, pubSched, {
          fireKey,
          triggerSource,
          ...(webhookPayload !== undefined ? { webhookPayload } : {}),
        });
        if (resText) summary = resText;
      }
      if (eventBus) {
        await eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent, getNowMs()),
          topic: 'schedule.fired',
          aggregateId: sched.id,
          aggregateVersion: nowMs,
          orgId: sched.orgId,
          workspaceId: sched.workspaceId,
          traceId: ctx.traceId,
          occurredAt: getNowMs(),
          payload: {
            scheduleId: sched.id,
            fireKey,
            actionSpec: { kind: sched.actionKind, config: sched.actionConfig },
          },
        });
      }
      const done = repository.finishScheduleRun(claimed.id, {
        status: 'succeeded',
        resultSummary: summary,
        finishedAtMs: getNowMs(),
      });
      return { fired: true, run: done ?? claimed };
    } catch (err) {
      const failed = repository.finishScheduleRun(claimed.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        finishedAtMs: getNowMs(),
      });
      return { fired: false, run: failed ?? claimed };
    }
  }

  const slice: SchedulerSlice = {
    async scheduleUpsert(ctx, input) {
      const now = getNowMs();
      const enabled = input.enabled ?? true;
      let nextRunAtMs: number | undefined;
      if (enabled) {
        if (input.triggerKind === 'cron') {
          if (!input.cronExpr?.trim()) {
            throw new RakkoError('INVALID_PARAMS', 'cron trigger requires cronExpr', { traceId: ctx.traceId });
          }
          nextRunAtMs = computeNextCronTimestamp(input.cronExpr.trim(), now);
        } else if (input.triggerKind === 'interval') {
          const sec = input.intervalSec ?? 60;
          if (sec < 60) {
            throw new RakkoError('INVALID_PARAMS', 'intervalSec must be at least 60 seconds', { traceId: ctx.traceId });
          }
          nextRunAtMs = now + sec * 1000;
        } else if (input.triggerKind === 'one_shot') {
          if (!input.runAtMs || input.runAtMs <= 0) {
            throw new RakkoError('INVALID_PARAMS', 'one_shot trigger requires runAtMs', { traceId: ctx.traceId });
          }
          nextRunAtMs = input.runAtMs;
        }
      }
      const webhookSecretEnc = input.webhookSecret ? secretCipher.encrypt(input.webhookSecret) : undefined;
      const saved = repository.upsertSchedule({
        ...(input.scheduleId ? { id: input.scheduleId } : {}),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        name: input.name.trim() || '未命名调度',
        enabled,
        triggerKind: input.triggerKind,
        ...(input.cronExpr?.trim() ? { cronExpr: input.cronExpr.trim() } : {}),
        timezone: input.timezone?.trim() || 'UTC',
        exactTiming: Boolean(input.exactTiming),
        ...(input.intervalSec !== undefined ? { intervalSec: input.intervalSec } : {}),
        ...(input.runAtMs !== undefined ? { runAtMs: input.runAtMs } : {}),
        ...(input.eventTopic?.trim() ? { eventTopic: input.eventTopic.trim() } : {}),
        ...(webhookSecretEnc ? { webhookSecretEnc } : {}),
        concurrencyPolicy: input.concurrencyPolicy ?? 'skip',
        actionKind: input.actionKind,
        actionConfig: input.actionConfig ?? {},
        ...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
        createdBy: ctx.actorUserId,
        nowMs: now,
      });
      const { webhookSecretEnc: _omit, ...pub } = saved;
      return pub;
    },

    async scheduleList(ctx) {
      return repository.listSchedules(ctx.workspaceId).map(({ webhookSecretEnc: _omit, ...pub }) => pub);
    },

    async scheduleDelete(ctx, input) {
      return { deleted: repository.deleteSchedule(ctx.workspaceId, input.scheduleId) };
    },

    async scheduleToggle(ctx, input) {
      const existing = repository.getScheduleById(input.scheduleId);
      if (!existing || existing.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      const now = getNowMs();
      let nextRunAtMs: number | null = existing.nextRunAtMs ?? null;
      if (input.enabled && existing.triggerKind === 'cron' && existing.cronExpr) {
        nextRunAtMs = computeNextCronTimestamp(existing.cronExpr, now);
      } else if (input.enabled && existing.triggerKind === 'interval' && existing.intervalSec) {
        nextRunAtMs = now + existing.intervalSec * 1000;
      } else if (!input.enabled) {
        nextRunAtMs = null;
      }
      const updated = repository.updateScheduleRuntime(existing.id, {
        enabled: input.enabled,
        nextRunAtMs,
        updatedAtMs: now,
      })!;
      const { webhookSecretEnc: _omit, ...pub } = updated;
      return pub;
    },

    async scheduleListRuns(ctx, input) {
      return repository.listScheduleRuns(ctx.workspaceId, input?.scheduleId, input?.limit ?? 40);
    },

    async scheduleTriggerManual(ctx, input) {
      const sched = repository.getScheduleById(input.scheduleId);
      if (!sched || sched.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      const now = getNowMs();
      const fireKey = input.fireKey?.trim() || `manual:${sched.id}:${now}`;
      return executeScheduleFire(ctx, sched, fireKey, 'manual', now);
    },

    async scheduleTriggerWebhook(ctx, input) {
      const sched = repository.getScheduleById(input.scheduleId);
      if (!sched || sched.triggerKind !== 'webhook') {
        throw new RakkoError('NOT_FOUND', `Webhook schedule "${input.scheduleId}" not found`, { traceId: ctx.traceId });
      }
      if (!sched.enabled) {
        throw new RakkoError('FORBIDDEN', `Webhook schedule "${sched.id}" is disabled`, { traceId: ctx.traceId });
      }
      // KM-07: ±5 minute anti-replay window + HMAC-SHA256 timingSafeEqual signature check
      const nowMs = getNowMs();
      const skewMs = Math.abs(nowMs - input.timestampSec * 1000);
      if (!Number.isFinite(input.timestampSec) || skewMs > 5 * 60 * 1000) {
        throw new RakkoError('UNAUTHORIZED', 'Webhook timestamp expired or outside ±5 minute replay window', {
          traceId: ctx.traceId,
        });
      }
      if (!sched.webhookSecretEnc) {
        throw new RakkoError('UNAUTHORIZED', 'Webhook schedule has no signing secret configured', {
          traceId: ctx.traceId,
        });
      }
      const secret = secretCipher.decrypt(sched.webhookSecretEnc);
      const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(`${input.timestampSec}.${input.rawBody}`)
        .digest('hex');
      const supplied = input.signatureHex.trim().replace(/^sha256=/i, '').toLowerCase();
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const suppliedBuf = /^[0-9a-f]+$/.test(supplied) ? Buffer.from(supplied, 'hex') : Buffer.alloc(0);
      if (suppliedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
        throw new RakkoError('FORBIDDEN', 'Invalid webhook HMAC-SHA256 signature', { traceId: ctx.traceId });
      }
      const bodyHash = crypto.createHash('sha256').update(input.rawBody).digest('hex').slice(0, 16);
      const fireKey = `wh:${sched.id}:${input.timestampSec}:${bodyHash}`;
      let parsedPayload: unknown = input.rawBody;
      try {
        parsedPayload = JSON.parse(input.rawBody);
      } catch {
        // Raw string payload
      }
      return executeScheduleFire(ctx, sched, fireKey, 'webhook', nowMs, parsedPayload);
    },

    async tickSchedules(ctx, nowOverrideMs) {
      const now = nowOverrideMs ?? getNowMs();
      const due = repository.listDueSchedules(now);
      const runs: ScheduleRunRecord[] = [];
      for (const sched of due) {
        const windowMs = sched.nextRunAtMs ?? now;
        const fireKey = buildScheduleFireKey(sched.id, windowMs);
        let nextRunAtMs: number | null = null;
        let nextEnabled = sched.enabled;
        if (sched.triggerKind === 'cron' && sched.cronExpr) {
          nextRunAtMs = computeNextCronTimestamp(sched.cronExpr, Math.max(now, windowMs));
        } else if (sched.triggerKind === 'interval' && sched.intervalSec) {
          nextRunAtMs = Math.max(now, windowMs) + sched.intervalSec * 1000;
        } else if (sched.triggerKind === 'one_shot') {
          nextEnabled = false;
          nextRunAtMs = null;
        }
        repository.updateScheduleRuntime(sched.id, {
          enabled: nextEnabled,
          lastFiredAtMs: now,
          nextRunAtMs,
          updatedAtMs: now,
        });
        const res = await executeScheduleFire(ctx, sched, fireKey, 'timer', now);
        if (res.run) runs.push(res.run);
      }
      return runs;
    },

    startSchedulerLoop(ctxFactory, pollMs = 15_000) {
      if (schedulerTimer) return;
      schedulerTimer = setInterval(() => {
        void slice.tickSchedules(ctxFactory()).catch(() => {});
      }, Math.max(1000, pollMs));
      schedulerTimer.unref?.();
    },

    stopSchedulerLoop() {
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
    },
  };

  return slice;
}
