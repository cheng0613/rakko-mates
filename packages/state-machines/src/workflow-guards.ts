import {
  RakkoError,
  type CallContext,
  type PermissionMode,
  type TeammateWorktreeMode,
  type WikiDiffLine,
  type WorkflowCapabilityOverlay,
  type WorkflowDslV1,
} from '@rakko/contracts';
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

  const cmp = trimmed.match(/^([a-zA-Z0-9_.\[\]]+)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/);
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
    case '===':
    case '==':
      return leftVal === rightVal;
    case '!==':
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

/**
 * B2.6-A: Static cycle & depth check for `sub_workflow` references across workflow DSLs.
 * Enforces acyclic composition and hard `maxCallDepth <= 3` invariant.
 */
export function detectSubWorkflowCycle(
  rootSlug: string,
  dslBySlug: ReadonlyMap<string, WorkflowDslV1>,
  maxDepth: number = MAX_ALLOWED_CALL_DEPTH,
): { maxDepthReached: number } {
  const effectiveMax = Math.min(maxDepth, MAX_ALLOWED_CALL_DEPTH);
  let maxDepthReached = 0;

  const visit = (slug: string, stack: string[], depth: number): void => {
    if (depth > effectiveMax) {
      throw new RakkoError(
        'CALL_DEPTH_EXCEEDED',
        `Sub-workflow nesting depth (${depth}) exceeds hard cap ${effectiveMax}: ${[...stack, slug].join(' -> ')}`,
      );
    }
    if (depth > maxDepthReached) maxDepthReached = depth;
    const dsl = dslBySlug.get(slug);
    if (!dsl) return;
    const nextStack = [...stack, slug];
    for (const node of dsl.nodes) {
      if (node.type !== 'sub_workflow') continue;
      const childSlug = typeof node.config.workflowSlug === 'string' ? node.config.workflowSlug.trim() : '';
      if (!childSlug) continue;
      if (nextStack.includes(childSlug)) {
        throw new RakkoError(
          'DAG_CYCLE_DETECTED',
          `Sub-workflow cycle detected: ${[...nextStack, childSlug].join(' -> ')}`,
        );
      }
      visit(childSlug, nextStack, depth + 1);
    }
  };

  visit(rootSlug, [], 0);
  return { maxDepthReached };
}

export interface MergedNodeCapabilities {
  effectiveSkills: string[];
  effectiveMcpTools: '*' | string[];
  effectivePlugins: string[];
  effectivePermissionMode: PermissionMode;
  effectiveWorktreeMode: TeammateWorktreeMode;
  effectiveModelGroup: string;
  promptAppendix: string;
}

/**
 * B2.6-B: Deterministic overlay merge of a base Teammate profile + node-level Capability Overlay.
 */
export function mergeCapabilityOverlay(
  base: {
    boundSkills?: string[] | undefined;
    allowedMcpTools?: '*' | string[] | undefined;
    boundPlugins?: string[] | undefined;
    permissionMode?: PermissionMode | undefined;
    worktreeMode?: TeammateWorktreeMode | undefined;
    primaryRoute?: string | undefined;
  } | null,
  overlay?: Partial<WorkflowCapabilityOverlay> | null,
): MergedNodeCapabilities {
  const disabled = new Set(overlay?.disabledSkills ?? []);
  const skillSet = new Set<string>();
  for (const s of base?.boundSkills ?? []) {
    if (s && !disabled.has(s)) skillSet.add(s);
  }
  for (const s of overlay?.extraSkills ?? []) {
    if (s && !disabled.has(s)) skillSet.add(s);
  }

  let effectiveMcpTools: '*' | string[];
  if (base?.allowedMcpTools === '*') {
    effectiveMcpTools = '*';
  } else {
    const mcpSet = new Set<string>([...(base?.allowedMcpTools ?? []), ...(overlay?.extraMcpTools ?? [])].filter(Boolean));
    effectiveMcpTools = [...mcpSet];
  }

  const pluginSet = new Set<string>([...(base?.boundPlugins ?? []), ...(overlay?.extraPlugins ?? [])].filter(Boolean));

  return {
    effectiveSkills: [...skillSet],
    effectiveMcpTools,
    effectivePlugins: [...pluginSet],
    effectivePermissionMode: overlay?.permissionMode ?? base?.permissionMode ?? 'workspace-write',
    effectiveWorktreeMode: overlay?.worktreeMode ?? base?.worktreeMode ?? 'shared_root',
    effectiveModelGroup: overlay?.modelGroup ?? base?.primaryRoute ?? 'standard',
    promptAppendix: (overlay?.promptAppendix ?? '').trim(),
  };
}

/**
 * B2.6-A: Layered topological auto-layout for React Flow canvas nodes (left-to-right).
 */
export function computeAutoLayoutPositions(
  dsl: WorkflowDslV1,
  opts?: { xGap?: number; yGap?: number; startX?: number; startY?: number },
): Record<string, { x: number; y: number }> {
  const xGap = opts?.xGap ?? 260;
  const yGap = opts?.yGap ?? 136;
  const startX = opts?.startX ?? 48;
  const startY = opts?.startY ?? 72;

  const parents = new Map<string, string[]>();
  for (const n of dsl.nodes) parents.set(n.id, []);
  for (const e of dsl.edges) {
    if (e.condition?.startsWith('loop:')) continue;
    parents.get(e.to)?.push(e.from);
  }

  let topo: string[];
  try {
    topo = validateWorkflowGraph(dsl);
  } catch {
    topo = dsl.nodes.map((n) => n.id);
  }

  const layerByNode = new Map<string, number>();
  for (const id of topo) {
    const ps = parents.get(id) ?? [];
    const layer = ps.length === 0 ? 0 : Math.max(...ps.map((p) => (layerByNode.get(p) ?? 0) + 1));
    layerByNode.set(id, layer);
  }

  const buckets = new Map<number, string[]>();
  for (const id of topo) {
    const l = layerByNode.get(id) ?? 0;
    const arr = buckets.get(l) ?? [];
    arr.push(id);
    buckets.set(l, arr);
  }

  const positions: Record<string, { x: number; y: number }> = {};
  for (const [layer, ids] of buckets.entries()) {
    ids.forEach((id, rowIdx) => {
      positions[id] = {
        x: Math.round(startX + layer * xGap),
        y: Math.round(startY + rowIdx * yGap),
      };
    });
  }
  return positions;
}

/**
 * B2.6-C: Compact deterministic LCS line diff for Wiki version comparison & Human Gate review.
 */
export function computeLineDiff(
  fromText: string,
  toText: string,
): { lines: WikiDiffLine[]; addedLines: number; removedLines: number; unifiedText: string } {
  const a = fromText === '' ? [] : fromText.replace(/\r\n/g, '\n').split('\n');
  const b = toText === '' ? [] : toText.replace(/\r\n/g, '\n').split('\n');
  const m = a.length;
  const n = b.length;

  // Guard against quadratic memory on huge files: fallback to block diff above 600 lines
  if (m * n > 360_000) {
    const lines: WikiDiffLine[] = [
      ...a.map((text, idx) => ({ kind: 'remove' as const, text, oldLine: idx + 1 })),
      ...b.map((text, idx) => ({ kind: 'add' as const, text, newLine: idx + 1 })),
    ];
    return {
      lines,
      addedLines: b.length,
      removedLines: a.length,
      unifiedText: lines.map((l) => `${l.kind === 'add' ? '+' : '-'}${l.text}`).join('\n'),
    };
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i]![j] = (dp[i + 1]![j + 1] ?? 0) + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0);
      }
    }
  }

  const lines: WikiDiffLine[] = [];
  let i = 0;
  let j = 0;
  let addedLines = 0;
  let removedLines = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
      lines.push({ kind: 'remove', text: a[i]!, oldLine: i + 1 });
      removedLines += 1;
      i += 1;
    } else {
      lines.push({ kind: 'add', text: b[j]!, newLine: j + 1 });
      addedLines += 1;
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: 'remove', text: a[i]!, oldLine: i + 1 });
    removedLines += 1;
    i += 1;
  }
  while (j < n) {
    lines.push({ kind: 'add', text: b[j]!, newLine: j + 1 });
    addedLines += 1;
    j += 1;
  }

  const unifiedText = lines
    .map((l) => `${l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' '}${l.text}`)
    .join('\n');

  return { lines, addedLines, removedLines, unifiedText };
}
