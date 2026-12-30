import { RakkoError } from '@rakko/contracts';

export type QueueDirection = 'lead_to_worker' | 'worker_to_lead';
export type QueueItemStatus = 'pending' | 'paused' | 'dispatched' | 'cancelled';

export interface OrcaQueueItem {
  id: string;
  direction: QueueDirection;
  content: string;
  status: QueueItemStatus;
  priority: number;
  silent?: boolean;
}

export interface OrcaQueueState {
  version: number;
  items: OrcaQueueItem[];
}

function assertVersion(state: OrcaQueueState, expectedVersion?: number): void {
  if (expectedVersion !== undefined && expectedVersion !== state.version) {
    throw new RakkoError(
      'QUEUE_CHANGED',
      `Queue version conflict: expected ${expectedVersion}, actual ${state.version}`,
    );
  }
}

function assertMutableItem(item: OrcaQueueItem | undefined, id: string): OrcaQueueItem {
  if (!item) throw new RakkoError('NOT_FOUND', `Queue item "${id}" not found`);
  if (item.status === 'dispatched') {
    throw new RakkoError('ALREADY_DISPATCHED', `Queue item "${id}" was already dispatched`);
  }
  if (item.status === 'cancelled') {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Queue item "${id}" is already cancelled`);
  }
  return item;
}

export function updateQueuedMessage(
  state: OrcaQueueState,
  id: string,
  content: string,
  expectedVersion?: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  const existing = state.items.find((i) => i.id === id);
  assertMutableItem(existing, id);
  return {
    version: state.version + 1,
    items: state.items.map((i) => (i.id === id ? { ...i, content } : i)),
  };
}

export function cancelQueuedMessage(
  state: OrcaQueueState,
  id: string,
  expectedVersion?: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  const existing = state.items.find((i) => i.id === id);
  assertMutableItem(existing, id);
  return {
    version: state.version + 1,
    items: state.items.map((i) => (i.id === id ? { ...i, status: 'cancelled' } : i)),
  };
}

export function mergeQueuedMessages(
  state: OrcaQueueState,
  ids: readonly string[],
  mergedContent: string,
  expectedVersion: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length < 2) {
    throw new RakkoError('INVALID_PARAMS', 'mergeQueuedMessages requires at least 2 distinct items');
  }
  const primaryId = uniqueIds[0]!;
  for (const id of uniqueIds) {
    assertMutableItem(state.items.find((i) => i.id === id), id);
  }
  const removeSet = new Set(uniqueIds.slice(1));
  return {
    version: state.version + 1,
    items: state.items.map((item) => {
      if (item.id === primaryId) return { ...item, content: mergedContent };
      if (removeSet.has(item.id)) return { ...item, status: 'cancelled' };
      return item;
    }),
  };
}

export function moveQueuedMessage(
  state: OrcaQueueState,
  id: string,
  targetPendingIndex: number,
  expectedVersion?: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  const item = assertMutableItem(state.items.find((i) => i.id === id), id);
  const active = state.items.filter((i) => i.status === 'pending' || i.status === 'paused');
  const inactive = state.items.filter((i) => i.status !== 'pending' && i.status !== 'paused');
  const withoutTarget = active.filter((i) => i.id !== id);
  const clamped = Math.max(0, Math.min(targetPendingIndex, withoutTarget.length));
  withoutTarget.splice(clamped, 0, item);
  return {
    version: state.version + 1,
    items: [...withoutTarget, ...inactive],
  };
}

/** Cindy-aligned per-item hold: pauses only this message while other pending items continue draining. */
export function holdQueuedMessage(
  state: OrcaQueueState,
  id: string,
  expectedVersion?: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  assertMutableItem(state.items.find((i) => i.id === id), id);
  return {
    version: state.version + 1,
    items: state.items.map((i) => (i.id === id ? { ...i, status: 'paused' } : i)),
  };
}

/** Cindy-aligned per-item release: restores a held message to pending at its original position. */
export function releaseQueuedMessage(
  state: OrcaQueueState,
  id: string,
  expectedVersion?: number,
): OrcaQueueState {
  assertVersion(state, expectedVersion);
  assertMutableItem(state.items.find((i) => i.id === id), id);
  return {
    version: state.version + 1,
    items: state.items.map((i) => (i.id === id ? { ...i, status: 'pending' } : i)),
  };
}

export function dequeueNextPending(state: OrcaQueueState): {
  state: OrcaQueueState;
  dispatched: OrcaQueueItem | null;
  remainingQueueNote: string | null;
} {
  const next = state.items.find((i) => i.status === 'pending');
  if (!next) {
    return { state, dispatched: null, remainingQueueNote: null };
  }
  const updatedItems: OrcaQueueItem[] = state.items.map((i) =>
    i.id === next.id ? { ...i, status: 'dispatched' } : i,
  );
  const remaining = updatedItems.filter((i) => i.status === 'pending' || i.status === 'paused');
  const remainingQueueNote =
    remaining.length > 0
      ? `(Queue note: ${remaining.length} more queued — ${remaining
          .map((r) => `${r.id}: "${r.content.slice(0, 60)}"`)
          .join('; ')})`
      : null;

  return {
    state: { version: state.version + 1, items: updatedItems },
    dispatched: { ...next, status: 'dispatched' },
    remainingQueueNote,
  };
}
