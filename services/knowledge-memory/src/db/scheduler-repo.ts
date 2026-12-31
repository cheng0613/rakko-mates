import type { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  createPrefixedId,
  type ScheduleActionKind,
  type ScheduleConcurrencyPolicy,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
  type ScheduleTriggerKind,
  type ScheduleTriggerSource,
} from '@rakko/contracts';
import type { StoredSchedule } from './schema.js';

export function createSchedulerRepo(db: DatabaseSync) {
  function mapScheduleRow(r: Record<string, unknown>): StoredSchedule {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      workspaceId: String(r.workspace_id),
      name: String(r.name),
      enabled: Number(r.enabled) === 1,
      triggerKind: String(r.trigger_kind) as ScheduleTriggerKind,
      ...(r.cron_expr ? { cronExpr: String(r.cron_expr) } : {}),
      timezone: String(r.timezone ?? 'UTC'),
      exactTiming: Number(r.exact_timing) === 1,
      ...(r.interval_sec !== null && r.interval_sec !== undefined ? { intervalSec: Number(r.interval_sec) } : {}),
      ...(r.run_at_ms !== null && r.run_at_ms !== undefined ? { runAtMs: Number(r.run_at_ms) } : {}),
      ...(r.event_topic ? { eventTopic: String(r.event_topic) } : {}),
      webhookSecretSet: Boolean(r.webhook_secret_enc),
      ...(r.webhook_secret_enc ? { webhookSecretEnc: String(r.webhook_secret_enc) } : {}),
      concurrencyPolicy: String(r.concurrency_policy ?? 'skip') as ScheduleConcurrencyPolicy,
      actionKind: String(r.action_kind) as ScheduleActionKind,
      actionConfig: JSON.parse(String(r.action_config_json ?? '{}')) as Record<string, unknown>,
      ...(r.last_fired_at_ms !== null && r.last_fired_at_ms !== undefined
        ? { lastFiredAtMs: Number(r.last_fired_at_ms) }
        : {}),
      ...(r.next_run_at_ms !== null && r.next_run_at_ms !== undefined ? { nextRunAtMs: Number(r.next_run_at_ms) } : {}),
      createdBy: String(r.created_by),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  function mapScheduleRunRow(r: Record<string, unknown>): ScheduleRunRecord {
    return {
      id: String(r.id),
      scheduleId: String(r.schedule_id),
      workspaceId: String(r.workspace_id),
      fireKey: String(r.fire_key),
      status: String(r.status) as ScheduleRunStatus,
      triggerSource: String(r.trigger_source) as ScheduleTriggerSource,
      ...(r.result_summary ? { resultSummary: String(r.result_summary) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      startedAtMs: Number(r.started_at_ms),
      ...(r.finished_at_ms !== null && r.finished_at_ms !== undefined ? { finishedAtMs: Number(r.finished_at_ms) } : {}),
    };
  }

  function getScheduleById(scheduleId: string): StoredSchedule | undefined {
    const row = db.prepare('SELECT * FROM km_schedules WHERE id = ?').get(scheduleId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapScheduleRow(row) : undefined;
  }

  return {
    upsertSchedule(input: {
      id?: string;
      orgId: string;
      workspaceId: string;
      name: string;
      enabled: boolean;
      triggerKind: ScheduleTriggerKind;
      cronExpr?: string;
      timezone: string;
      exactTiming: boolean;
      intervalSec?: number;
      runAtMs?: number;
      eventTopic?: string;
      webhookSecretEnc?: string;
      concurrencyPolicy: ScheduleConcurrencyPolicy;
      actionKind: ScheduleActionKind;
      actionConfig: Record<string, unknown>;
      nextRunAtMs?: number;
      createdBy: string;
      nowMs: number;
    }): StoredSchedule {
      const existing = input.id ? getScheduleById(input.id) : undefined;
      const id = existing ? existing.id : input.id || createPrefixedId(ID_PREFIXES.schedule, input.nowMs);
      if (existing) {
        db.prepare(
          `UPDATE km_schedules SET
             name = ?, enabled = ?, trigger_kind = ?, cron_expr = ?, timezone = ?, exact_timing = ?,
             interval_sec = ?, run_at_ms = ?, event_topic = ?, webhook_secret_enc = ?,
             concurrency_policy = ?, action_kind = ?, action_config_json = ?, next_run_at_ms = ?, updated_at_ms = ?
           WHERE id = ?`,
        ).run(
          input.name,
          input.enabled ? 1 : 0,
          input.triggerKind,
          input.cronExpr ?? null,
          input.timezone,
          input.exactTiming ? 1 : 0,
          input.intervalSec ?? null,
          input.runAtMs ?? null,
          input.eventTopic ?? null,
          input.webhookSecretEnc ?? existing.webhookSecretEnc ?? null,
          input.concurrencyPolicy,
          input.actionKind,
          JSON.stringify(input.actionConfig),
          input.nextRunAtMs ?? null,
          input.nowMs,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO km_schedules(
             id, org_id, workspace_id, name, enabled, trigger_kind, cron_expr, timezone, exact_timing,
             interval_sec, run_at_ms, event_topic, webhook_secret_enc, concurrency_policy,
             action_kind, action_config_json, last_fired_at_ms, next_run_at_ms, created_by, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        ).run(
          id,
          input.orgId,
          input.workspaceId,
          input.name,
          input.enabled ? 1 : 0,
          input.triggerKind,
          input.cronExpr ?? null,
          input.timezone,
          input.exactTiming ? 1 : 0,
          input.intervalSec ?? null,
          input.runAtMs ?? null,
          input.eventTopic ?? null,
          input.webhookSecretEnc ?? null,
          input.concurrencyPolicy,
          input.actionKind,
          JSON.stringify(input.actionConfig),
          input.nextRunAtMs ?? null,
          input.createdBy,
          input.nowMs,
          input.nowMs,
        );
      }
      return getScheduleById(id)!;
    },

    getScheduleById,

    listSchedules(workspaceId: string): StoredSchedule[] {
      const rows = db
        .prepare('SELECT * FROM km_schedules WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
        .all(workspaceId) as Record<string, unknown>[];
      return rows.map((r) => mapScheduleRow(r));
    },

    listDueSchedules(nowMs: number): StoredSchedule[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_schedules
           WHERE enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
           ORDER BY next_run_at_ms ASC`,
        )
        .all(nowMs) as Record<string, unknown>[];
      return rows.map((r) => mapScheduleRow(r));
    },

    listEventSchedules(workspaceId: string, topic: string): StoredSchedule[] {
      const rows = db
        .prepare(
          `SELECT * FROM km_schedules
           WHERE workspace_id = ? AND enabled = 1 AND trigger_kind = 'domain_event' AND event_topic = ?`,
        )
        .all(workspaceId, topic) as Record<string, unknown>[];
      return rows.map((r) => mapScheduleRow(r));
    },

    updateScheduleRuntime(
      scheduleId: string,
      patch: { enabled?: boolean; lastFiredAtMs?: number; nextRunAtMs?: number | null; updatedAtMs: number },
    ): StoredSchedule | undefined {
      const existing = getScheduleById(scheduleId);
      if (!existing) return undefined;
      db.prepare(
        `UPDATE km_schedules SET enabled = ?, last_fired_at_ms = ?, next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
      ).run(
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.lastFiredAtMs !== undefined ? patch.lastFiredAtMs : (existing.lastFiredAtMs ?? null),
        patch.nextRunAtMs === null ? null : (patch.nextRunAtMs ?? existing.nextRunAtMs ?? null),
        patch.updatedAtMs,
        scheduleId,
      );
      return getScheduleById(scheduleId);
    },

    deleteSchedule(workspaceId: string, scheduleId: string): boolean {
      const res = db
        .prepare('DELETE FROM km_schedules WHERE workspace_id = ? AND id = ?')
        .run(workspaceId, scheduleId);
      if (Number(res.changes) > 0) {
        db.prepare('DELETE FROM km_schedule_runs WHERE schedule_id = ?').run(scheduleId);
        return true;
      }
      return false;
    },

    hasRunningScheduleRun(scheduleId: string): boolean {
      const row = db
        .prepare("SELECT 1 AS hit FROM km_schedule_runs WHERE schedule_id = ? AND status = 'running' LIMIT 1")
        .get(scheduleId) as { hit?: number } | undefined;
      return Boolean(row?.hit);
    },

    /** Atomic idempotent fire_key claim via UNIQUE(fire_key) constraint (KM-06). Returns null if already claimed. */
    claimScheduleRun(input: {
      scheduleId: string;
      workspaceId: string;
      fireKey: string;
      status: ScheduleRunStatus;
      triggerSource: ScheduleTriggerSource;
      resultSummary?: string;
      startedAtMs: number;
      finishedAtMs?: number;
    }): ScheduleRunRecord | null {
      const id = createPrefixedId(ID_PREFIXES.sessionEvent, input.startedAtMs);
      const res = db
        .prepare(
          `INSERT OR IGNORE INTO km_schedule_runs(
             id, schedule_id, workspace_id, fire_key, status, trigger_source, result_summary, error, started_at_ms, finished_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          id,
          input.scheduleId,
          input.workspaceId,
          input.fireKey,
          input.status,
          input.triggerSource,
          input.resultSummary ?? null,
          input.startedAtMs,
          input.finishedAtMs ?? null,
        );
      if (Number(res.changes) === 0) return null;
      const row = db.prepare('SELECT * FROM km_schedule_runs WHERE id = ?').get(id) as Record<string, unknown>;
      return mapScheduleRunRow(row);
    },

    finishScheduleRun(
      runId: string,
      patch: { status: ScheduleRunStatus; resultSummary?: string; error?: string; finishedAtMs: number },
    ): ScheduleRunRecord | undefined {
      db.prepare(
        `UPDATE km_schedule_runs SET status = ?, result_summary = COALESCE(?, result_summary), error = ?, finished_at_ms = ? WHERE id = ?`,
      ).run(patch.status, patch.resultSummary ?? null, patch.error ?? null, patch.finishedAtMs, runId);
      const row = db.prepare('SELECT * FROM km_schedule_runs WHERE id = ?').get(runId) as
        | Record<string, unknown>
        | undefined;
      return row ? mapScheduleRunRow(row) : undefined;
    },

    cancelRunningScheduleRuns(scheduleId: string, finishedAtMs: number): void {
      db.prepare(
        `UPDATE km_schedule_runs SET status = 'skipped', error = 'Replaced by newer trigger', finished_at_ms = ?
         WHERE schedule_id = ? AND status = 'running'`,
      ).run(finishedAtMs, scheduleId);
    },

    listScheduleRuns(workspaceId: string, scheduleId?: string, limit = 40): ScheduleRunRecord[] {
      const rows = scheduleId
        ? (db
            .prepare(
              `SELECT * FROM km_schedule_runs WHERE workspace_id = ? AND schedule_id = ?
               ORDER BY started_at_ms DESC LIMIT ?`,
            )
            .all(workspaceId, scheduleId, limit) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT * FROM km_schedule_runs WHERE workspace_id = ?
               ORDER BY started_at_ms DESC LIMIT ?`,
            )
            .all(workspaceId, limit) as Record<string, unknown>[]);
      return rows.map((r) => mapScheduleRunRow(r));
    },
  };
}

export type SchedulerRepo = ReturnType<typeof createSchedulerRepo>;
