import { RakkoError } from '@rakko/contracts';

export type TaskNodeStatus = 'pending' | 'ready' | 'in_progress' | 'in_review' | 'done' | 'blocked' | 'cancelled';

export interface TaskNodeInput {
  id: string;
  title: string;
  dependsOn?: string[];
}

export interface TaskBoardNode {
  id: string;
  title: string;
  status: TaskNodeStatus;
  dependsOn: string[];
}

/** Kahn topological sort with cycle & missing-reference detection. */
export function validateTaskDag(nodes: ReadonlyArray<{ id: string; dependsOn: readonly string[] }>): string[] {
  const byId = new Map<string, readonly string[]>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw new RakkoError('ALREADY_EXISTS', `Duplicate task id "${node.id}"`);
    }
    byId.set(node.id, node.dependsOn);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    const seenDeps = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        throw new RakkoError('DAG_CYCLE_DETECTED', `Task "${node.id}" cannot depend on itself`);
      }
      if (!byId.has(dep)) {
        throw new RakkoError('INVALID_PARAMS', `Task "${node.id}" depends on unknown task "${dep}"`);
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      dependents.get(dep)!.push(node.id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== nodes.length) {
    throw new RakkoError('DAG_CYCLE_DETECTED', 'Cycle detected in Task Board DAG');
  }
  return order;
}

export function createInitialTaskBoard(inputs: readonly TaskNodeInput[]): TaskBoardNode[] {
  const normalized = inputs.map((t) => ({
    id: t.id,
    title: t.title,
    dependsOn: [...new Set(t.dependsOn ?? [])],
  }));
  validateTaskDag(normalized);
  return normalized.map((t) => ({
    ...t,
    status: t.dependsOn.length === 0 ? 'ready' : 'pending',
  }));
}

export function completeTaskAndUnlock(
  nodes: readonly TaskBoardNode[],
  completedTaskId: string,
): { nodes: TaskBoardNode[]; unlockedTaskIds: string[] } {
  const target = nodes.find((n) => n.id === completedTaskId);
  if (!target) {
    throw new RakkoError('NOT_FOUND', `Task "${completedTaskId}" not found`);
  }

  const nextNodes = nodes.map((n) =>
    n.id === completedTaskId ? { ...n, status: 'done' as const } : { ...n },
  );
  const doneIds = new Set(nextNodes.filter((n) => n.status === 'done').map((n) => n.id));
  const unlockedTaskIds: string[] = [];

  for (const node of nextNodes) {
    if (node.status === 'pending' && node.dependsOn.every((dep) => doneIds.has(dep))) {
      node.status = 'ready';
      unlockedTaskIds.push(node.id);
    }
  }

  return { nodes: nextNodes, unlockedTaskIds };
}
