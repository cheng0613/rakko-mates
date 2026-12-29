import { RakkoError, type CallContext, type WorkflowDslV1 } from '@rakko/contracts';
import { validateTaskDag } from './task-board-dag.js';

export const MAX_ALLOWED_CALL_DEPTH = 3;

export function validateWorkflowGraph(dsl: WorkflowDslV1): string[] {
  if (dsl.limits.maxCallDepth > MAX_ALLOWED_CALL_DEPTH) {
    throw new RakkoError(
      'CALL_DEPTH_EXCEEDED',
      `Workflow maxCallDepth (${dsl.limits.maxCallDepth}) exceeds hard cap ${MAX_ALLOWED_CALL_DEPTH}`,
    );
  }

  const nodeIds = new Set(dsl.nodes.map((n) => n.id));
  const depsByNode = new Map<string, string[]>();
  for (const node of dsl.nodes) depsByNode.set(node.id, []);

  for (const edge of dsl.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      throw new RakkoError('INVALID_PARAMS', `Edge "${edge.from} -> ${edge.to}" references unknown node`);
    }
    // Explicit bounded rework edges (condition starts with "loop:") are allowed; all other edges must be acyclic.
    if (edge.condition?.startsWith('loop:')) continue;
    depsByNode.get(edge.to)!.push(edge.from);
  }

  return validateTaskDag(dsl.nodes.map((n) => ({ id: n.id, dependsOn: depsByNode.get(n.id)! })));
}

export function guardNestedCall(
  parent: CallContext,
  opts?: { spentMicros?: number; childBudgetCapMicros?: number },
): CallContext {
  const effectiveMax = Math.min(parent.maxCallDepth, MAX_ALLOWED_CALL_DEPTH);
  const nextDepth = parent.callStackDepth + 1;
  if (nextDepth > effectiveMax) {
    throw new RakkoError(
      'CALL_DEPTH_EXCEEDED',
      `Nested call depth ${nextDepth} exceeds limit ${effectiveMax} for rootRunId ${parent.rootRunId}`,
    );
  }

  const spent = opts?.spentMicros ?? 0;
  if (parent.budgetCapMicros !== undefined && spent >= parent.budgetCapMicros) {
    throw new RakkoError(
      'BUDGET_CAP_EXCEEDED',
      `Run budget exhausted (${spent} >= ${parent.budgetCapMicros} micros) for rootRunId ${parent.rootRunId}`,
    );
  }

  const remaining =
    parent.budgetCapMicros !== undefined ? Math.max(0, parent.budgetCapMicros - spent) : undefined;
  const childCap =
    remaining !== undefined && opts?.childBudgetCapMicros !== undefined
      ? Math.min(remaining, opts.childBudgetCapMicros)
      : (opts?.childBudgetCapMicros ?? remaining);

  return {
    rootRunId: parent.rootRunId,
    callStackDepth: nextDepth,
    maxCallDepth: effectiveMax,
    ...(childCap !== undefined ? { budgetCapMicros: childCap } : {}),
  };
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor', 'eval', 'Function', 'process', 'globalThis']);
const SAFE_EXPR_PATH_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+|\[\d+\])*$/;

/** Safe dotted/indexed property lookup blocking prototype traversal & code injection (WT-01). */
export function resolveSafeTemplatePath(
  expr: string,
  scope: Record<string, unknown>,
  opts?: { allowSecrets?: boolean },
): unknown {
  const trimmed = expr.trim();
  if (!SAFE_EXPR_PATH_RE.test(trimmed)) {
    throw new RakkoError('INVALID_PARAMS', `Unsafe template expression "${trimmed}"`);
  }
  const tokens = trimmed.replace(/\[(\d+)\]/g, '.$1').split('.');
  if (tokens[0] === 'secrets' && !opts?.allowSecrets) {
    return '[REDACTED_SECRET]';
  }
  let cur: unknown = scope;
  for (const seg of tokens) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new RakkoError('FORBIDDEN', `Forbidden template path segment "${seg}"`);
    }
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** Evaluates {{ ... }} templates recursively without eval/Function (WT-01). */
export function evaluateSafeTemplate(
  value: unknown,
  scope: Record<string, unknown>,
  opts?: { allowSecrets?: boolean },
): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
    if (whole) {
      return resolveSafeTemplatePath(whole[1]!, scope, opts);
    }
    return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, inner: string) => {
      const resolved = resolveSafeTemplatePath(inner, scope, opts);
      if (resolved === undefined || resolved === null) return '';
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => evaluateSafeTemplate(item, scope, opts));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = evaluateSafeTemplate(v, scope, opts);
    }
    return out;
  }
  return value;
}

function parseLiteralToken(raw: string): unknown {
  const t = raw.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  return undefined;
}

/** Evaluates safe edge conditions (`status == 'succeeded'`, `decision == 'approved'`, `output.exitCode == 0`). */
export function evaluateEdgeCondition(
  condition: string | undefined,
  context: { status: string; decision?: string; output?: unknown; loopTag?: string },
): boolean {
  if (!condition || !condition.trim()) {
    return context.status === 'succeeded';
  }
  const trimmed = condition.trim();
  if (trimmed.startsWith('loop:')) {
    return Boolean(context.loopTag && context.loopTag === trimmed.slice('loop:'.length));
  }

  // Support simple conjunctions/disjunctions without eval
  if (trimmed.includes('&&')) {
    return trimmed.split('&&').every((part) => evaluateEdgeCondition(part, context));
  }
  if (trimmed.includes('||')) {
    return trimmed.split('||').some((part) => evaluateEdgeCondition(part, context));
  }

  const cmp = trimmed.match(/^([a-zA-Z0-9_.\[\]]+)\s*(==|!=|>=|<=|>|<)\s*(.+)$/);
  if (!cmp) {
    throw new RakkoError('INVALID_PARAMS', `Unsupported edge condition "${trimmed}"`);
  }
  const [, leftExpr, op, rightRaw] = cmp;
  const scope: Record<string, unknown> = {
    status: context.status,
    ...(context.decision !== undefined ? { decision: context.decision } : {}),
    ...(context.output !== undefined ? { output: context.output } : {}),
  };
  const leftVal = resolveSafeTemplatePath(leftExpr!, scope);
  const literal = parseLiteralToken(rightRaw!);
  const rightVal = literal !== undefined || rightRaw!.trim() === 'null' ? literal : resolveSafeTemplatePath(rightRaw!, scope);

  switch (op) {
    case '==':
      return leftVal === rightVal;
    case '!=':
      return leftVal !== rightVal;
    case '>':
      return typeof leftVal === 'number' && typeof rightVal === 'number' && leftVal > rightVal;
    case '>=':
      return typeof leftVal === 'number' && typeof rightVal === 'number' && leftVal >= rightVal;
    case '<':
      return typeof leftVal === 'number' && typeof rightVal === 'number' && leftVal < rightVal;
    case '<=':
      return typeof leftVal === 'number' && typeof rightVal === 'number' && leftVal <= rightVal;
    default:
      return false;
  }
}

/** Computes all strict upstream ancestors of `targetNodeId` (ignoring `loop:` back-edges) for Replay-from-Node (WT-04). */
export function computeUpstreamAncestors(dsl: WorkflowDslV1, targetNodeId: string): Set<string> {
  const parents = new Map<string, string[]>();
  for (const n of dsl.nodes) parents.set(n.id, []);
  for (const e of dsl.edges) {
    if (e.condition?.startsWith('loop:')) continue;
    parents.get(e.to)?.push(e.from);
  }
  const visited = new Set<string>();
  const stack = [...(parents.get(targetNodeId) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const p of parents.get(cur) ?? []) {
      if (!visited.has(p)) stack.push(p);
    }
  }
  return visited;
}

/** Computes `sourceNodeId` plus all forward-reachable downstream nodes (ignoring `loop:` edges) for `reject_to_node` rework. */
export function computeDownstreamNodes(dsl: WorkflowDslV1, sourceNodeId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const n of dsl.nodes) children.set(n.id, []);
  for (const e of dsl.edges) {
    if (e.condition?.startsWith('loop:')) continue;
    children.get(e.from)?.push(e.to);
  }
  const visited = new Set<string>();
  const stack = [sourceNodeId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const c of children.get(cur) ?? []) {
      if (!visited.has(c)) stack.push(c);
    }
  }
  return visited;
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(',')) {
    const [rangePart, stepRaw] = part.trim().split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new RakkoError('INVALID_PARAMS', `Invalid cron step in "${field}"`);
    }
    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) result.add(v);
      continue;
    }
    const dash = rangePart!.indexOf('-');
    if (dash > -1) {
      const start = Number(rangePart!.slice(0, dash));
      const end = Number(rangePart!.slice(dash + 1));
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
        throw new RakkoError('INVALID_PARAMS', `Invalid cron range "${part}"`);
      }
      for (let v = start; v <= end; v += step) result.add(v);
    } else {
      const val = Number(rangePart);
      if (!Number.isInteger(val) || val < min || val > max) {
        throw new RakkoError('INVALID_PARAMS', `Invalid cron value "${part}"`);
      }
      result.add(val);
    }
  }
  return result;
}

/** Computes next matching UTC timestamp (ms) for a standard 5-field cron expression (`min hour dom month dow`). */
export function computeNextCronTimestamp(cronExpr: string, afterMs: number): number {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new RakkoError('INVALID_PARAMS', `Cron expression must have 5 fields, got "${cronExpr}"`);
  }
  const minutes = parseCronField(parts[0]!, 0, 59);
  const hours = parseCronField(parts[1]!, 0, 23);
  const doms = parseCronField(parts[2]!, 1, 31);
  const months = parseCronField(parts[3]!, 1, 12);
  const dows = parseCronField(parts[4]!, 0, 6);

  // Advance to the start of the next whole minute
  let cursorMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxSteps = 60 * 24 * 366; // Search up to 1 year ahead
  for (let i = 0; i < maxSteps; i += 1) {
    const d = new Date(cursorMs);
    if (
      months.has(d.getUTCMonth() + 1) &&
      doms.has(d.getUTCDate()) &&
      dows.has(d.getUTCDay()) &&
      hours.has(d.getUTCHours()) &&
      minutes.has(d.getUTCMinutes())
    ) {
      return cursorMs;
    }
    cursorMs += 60_000;
  }
  throw new RakkoError('INVALID_PARAMS', `No matching timestamp within 1 year for cron "${cronExpr}"`);
}

/** Deterministic idempotent fire key for Scheduler windows (KM-06). */
export function buildScheduleFireKey(scheduleId: string, windowEpochMs: number): string {
  return `${scheduleId}:${Math.floor(windowEpochMs / 1000)}`;
}
