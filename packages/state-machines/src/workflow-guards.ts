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
