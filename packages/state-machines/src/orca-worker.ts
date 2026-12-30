import { RakkoError } from '@rakko/contracts';

export type WorkerStatus = 'created' | 'idle' | 'running' | 'error' | 'hibernated' | 'archived';
export type TurnOutcome = 'completed' | 'stopped_by_user' | 'failed';

export interface WorkerMachineState {
  status: WorkerStatus;
  activeDispatchEpoch: number;
  reportFulfilled: boolean;
  lastError?: string;
}

export interface SettleTurnResult {
  state: WorkerMachineState;
  needsFallbackReport: boolean;
}

export interface HibernateGuards {
  hasQueuedMessages: boolean;
  hasPendingApprovalOrQuestion: boolean;
  hasActiveControlLease: boolean;
  isResumable: boolean;
}

export function createInitialWorkerState(): WorkerMachineState {
  return { status: 'created', activeDispatchEpoch: 0, reportFulfilled: false };
}

export function markWorkerReady(state: WorkerMachineState): WorkerMachineState {
  if (state.status !== 'created') {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Cannot mark worker ready from "${state.status}"`);
  }
  return { ...state, status: 'idle' };
}

export function acceptWorkerDispatch(state: WorkerMachineState): WorkerMachineState {
  if (state.status !== 'idle' && state.status !== 'error' && state.status !== 'hibernated') {
    throw new RakkoError('WORKER_NOT_READY', `Worker in "${state.status}" cannot accept immediate dispatch`);
  }
  return {
    status: 'running',
    activeDispatchEpoch: state.activeDispatchEpoch + 1,
    reportFulfilled: false,
  };
}

/** Delivery of send_to_lead fulfills the report obligation without ending the turn. */
export function recordWorkerReport(state: WorkerMachineState, dispatchEpoch: number): WorkerMachineState {
  if (dispatchEpoch !== state.activeDispatchEpoch) {
    throw new RakkoError(
      'STALE_DISPATCH_EPOCH',
      `Stale report epoch ${dispatchEpoch} (active ${state.activeDispatchEpoch})`,
    );
  }
  if (state.status !== 'running') {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Cannot record report in "${state.status}"`);
  }
  return { ...state, reportFulfilled: true };
}

/** Only turn_end / agent_settled commits terminal idle/error state with epoch fencing. */
export function settleWorkerTurn(
  state: WorkerMachineState,
  dispatchEpoch: number,
  outcome: TurnOutcome,
  errorMessage?: string,
): SettleTurnResult {
  if (dispatchEpoch !== state.activeDispatchEpoch) {
    throw new RakkoError(
      'STALE_DISPATCH_EPOCH',
      `Stale turn_end epoch ${dispatchEpoch} (active ${state.activeDispatchEpoch})`,
    );
  }
  if (state.status !== 'running') {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Cannot settle turn from "${state.status}"`);
  }

  const needsFallbackReport = !state.reportFulfilled && outcome !== 'stopped_by_user';
  if (outcome === 'failed') {
    return {
      state: {
        status: 'error',
        activeDispatchEpoch: state.activeDispatchEpoch,
        reportFulfilled: state.reportFulfilled || needsFallbackReport,
        ...(errorMessage ? { lastError: errorMessage } : {}),
      },
      needsFallbackReport,
    };
  }

  return {
    state: {
      status: 'idle',
      activeDispatchEpoch: state.activeDispatchEpoch,
      reportFulfilled: state.reportFulfilled || needsFallbackReport,
    },
    needsFallbackReport,
  };
}

export function canHibernateWorker(state: WorkerMachineState, guards: HibernateGuards): boolean {
  if (state.status !== 'idle' && state.status !== 'error') return false;
  if (guards.hasQueuedMessages) return false;
  if (guards.hasPendingApprovalOrQuestion) return false;
  if (guards.hasActiveControlLease) return false;
  return guards.isResumable;
}

export function hibernateWorker(state: WorkerMachineState, guards: HibernateGuards): WorkerMachineState {
  if (!canHibernateWorker(state, guards)) {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Worker in "${state.status}" is not eligible for hibernation`);
  }
  return { ...state, status: 'hibernated' };
}

export function archiveWorker(state: WorkerMachineState): WorkerMachineState {
  if (state.status !== 'idle' && state.status !== 'error' && state.status !== 'hibernated') {
    throw new RakkoError('INVALID_STATE_TRANSITION', `Cannot archive worker in "${state.status}"`);
  }
  return { ...state, status: 'archived' };
}

/**
 * 64KB UTF-16 surrogate-safe rolling tail buffer for worker fallback reports (Spec 01 §5.1 / CT-04).
 */
export class CapturedTextBuffer {
  private buf = '';
  private truncated = false;
  readonly maxChars: number;

  constructor(maxChars = 64 * 1024) {
    this.maxChars = maxChars;
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.buf += chunk;
    if (this.buf.length > this.maxChars) {
      let cut = this.buf.length - this.maxChars;
      // Avoid slicing in the middle of a UTF-16 surrogate pair
      const code = this.buf.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff && cut < this.buf.length - 1) {
        cut += 1;
      }
      this.buf = this.buf.slice(cut);
      this.truncated = true;
    }
  }

  getText(): string {
    return this.buf;
  }

  wasTruncated(): boolean {
    return this.truncated;
  }

  clear(): void {
    this.buf = '';
    this.truncated = false;
  }
}
