import { z } from 'zod';

export const RAKKO_ERROR_CODES = [
  'INVALID_PARAMS',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'CONFLICT',
  'ALREADY_DISPATCHED',
  'QUEUE_CHANGED',
  'STALE_DISPATCH_EPOCH',
  'WORKER_NOT_READY',
  'DAG_CYCLE_DETECTED',
  'INVALID_STATE_TRANSITION',
  'CALL_DEPTH_EXCEEDED',
  'BUDGET_CAP_EXCEEDED',
  'SHARE_QUOTA_EXCEEDED',
  'PERMISSION_REAPPROVAL_REQUIRED',
  'MEMORY_WRITE_FORBIDDEN_FOR_WORKER',
  'MCP_SCHEMA_DRIFTED',
  'NODE_OFFLINE',
  'RATE_LIMITED',
  'STALE_SNAPSHOT',
  'HUMAN_TAKEOVER_REQUIRED',
  'INTERNAL_ERROR',
] as const;

export const RakkoErrorCodeSchema = z.enum(RAKKO_ERROR_CODES);
export type RakkoErrorCode = z.infer<typeof RakkoErrorCodeSchema>;

export interface RakkoErrorMeta {
  readonly httpStatus: number;
  readonly retryable: boolean | 'conditional';
}

export const RAKKO_ERROR_META: Record<RakkoErrorCode, RakkoErrorMeta> = {
  INVALID_PARAMS: { httpStatus: 400, retryable: false },
  UNAUTHORIZED: { httpStatus: 401, retryable: false },
  FORBIDDEN: { httpStatus: 403, retryable: false },
  NOT_FOUND: { httpStatus: 404, retryable: false },
  ALREADY_EXISTS: { httpStatus: 409, retryable: false },
  CONFLICT: { httpStatus: 409, retryable: 'conditional' },
  ALREADY_DISPATCHED: { httpStatus: 409, retryable: false },
  QUEUE_CHANGED: { httpStatus: 409, retryable: true },
  STALE_DISPATCH_EPOCH: { httpStatus: 409, retryable: false },
  WORKER_NOT_READY: { httpStatus: 409, retryable: true },
  DAG_CYCLE_DETECTED: { httpStatus: 422, retryable: false },
  INVALID_STATE_TRANSITION: { httpStatus: 422, retryable: false },
  CALL_DEPTH_EXCEEDED: { httpStatus: 429, retryable: false },
  BUDGET_CAP_EXCEEDED: { httpStatus: 402, retryable: false },
  SHARE_QUOTA_EXCEEDED: { httpStatus: 402, retryable: false },
  PERMISSION_REAPPROVAL_REQUIRED: { httpStatus: 412, retryable: false },
  MEMORY_WRITE_FORBIDDEN_FOR_WORKER: { httpStatus: 403, retryable: false },
  MCP_SCHEMA_DRIFTED: { httpStatus: 412, retryable: false },
  NODE_OFFLINE: { httpStatus: 503, retryable: true },
  RATE_LIMITED: { httpStatus: 429, retryable: true },
  STALE_SNAPSHOT: { httpStatus: 409, retryable: false },
  HUMAN_TAKEOVER_REQUIRED: { httpStatus: 428, retryable: false },
  INTERNAL_ERROR: { httpStatus: 500, retryable: 'conditional' },
};

export const RakkoErrorPayloadSchema = z.object({
  code: RakkoErrorCodeSchema,
  message: z.string().min(1),
  retryable: z.boolean().optional(),
  traceId: z.string().min(1).optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  details: z.unknown().optional(),
});
export type RakkoErrorPayload = z.infer<typeof RakkoErrorPayloadSchema>;

export class RakkoError extends Error {
  readonly code: RakkoErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly traceId?: string;
  readonly retryAfterMs?: number;
  readonly details?: unknown;

  constructor(
    code: RakkoErrorCode,
    message: string,
    opts?: {
      retryable?: boolean;
      traceId?: string;
      retryAfterMs?: number;
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'RakkoError';
    this.code = code;
    const meta = RAKKO_ERROR_META[code];
    this.httpStatus = meta.httpStatus;
    this.retryable = opts?.retryable ?? meta.retryable === true;
    if (opts?.traceId !== undefined) this.traceId = opts.traceId;
    if (opts?.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts?.details !== undefined) this.details = opts.details;
  }

  toPayload(): RakkoErrorPayload {
    const out: RakkoErrorPayload = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.traceId !== undefined) out.traceId = this.traceId;
    if (this.retryAfterMs !== undefined) out.retryAfterMs = this.retryAfterMs;
    if (this.details !== undefined) out.details = this.details;
    return out;
  }
}

export function toRakkoError(err: unknown, traceId?: string): RakkoError {
  if (err instanceof RakkoError) {
    if (traceId && !err.traceId) {
      return new RakkoError(err.code, err.message, {
        retryable: err.retryable,
        traceId,
        ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      });
    }
    return err;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  return new RakkoError('INTERNAL_ERROR', message || 'Internal server error', {
    ...(traceId ? { traceId } : {}),
    cause: err,
  });
}
