import http from 'node:http';
import {
  RakkoError,
  RakkoErrorPayloadSchema,
  RequestContextSchema,
  toRakkoError,
  type RequestContext,
  type ServiceName,
} from '@rakko/contracts';

export interface SchemaParser<T> {
  parse(value: unknown): T;
}

export type ServiceHandler<TInput = unknown, TOutput = unknown> = (
  ctx: RequestContext,
  input: TInput,
) => Promise<TOutput>;

export interface ServiceEndpointSpec<TInput = unknown, TOutput = unknown> {
  handler: ServiceHandler<TInput, TOutput>;
  inputSchema?: SchemaParser<TInput>;
  outputSchema?: SchemaParser<TOutput>;
}

export interface ServiceTransport {
  invoke<TOutput = unknown>(
    service: ServiceName,
    method: string,
    ctx: RequestContext,
    input: unknown,
  ): Promise<TOutput>;
}

export interface IdempotencyRecord {
  ok: boolean;
  value?: unknown;
  error?: ReturnType<RakkoError['toPayload']>;
  expiresAtMs: number;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyRecord | undefined>;
  set(key: string, record: IdempotencyRecord): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const rec = this.records.get(key);
    if (!rec) return undefined;
    if (Date.now() > rec.expiresAtMs) {
      this.records.delete(key);
      return undefined;
    }
    return rec;
  }

  async set(key: string, record: IdempotencyRecord): Promise<void> {
    this.records.set(key, record);
  }
}

function cloneBoundary<T>(value: T, label: string, traceId: string): T {
  try {
    return structuredClone(value);
  } catch (cause) {
    throw new RakkoError(
      'INVALID_PARAMS',
      `Cross-service ${label} must be JSON/structured-cloneable (no functions, handles, or shared live objects).`,
      { traceId, cause },
    );
  }
}

function endpointKey(service: ServiceName, method: string): string {
  return `${service}.${method}`;
}

export class ServiceRegistry {
  private readonly endpoints = new Map<string, ServiceEndpointSpec>();

  register<TInput, TOutput>(
    service: ServiceName,
    method: string,
    spec: ServiceEndpointSpec<TInput, TOutput> | ServiceHandler<TInput, TOutput>,
  ): void {
    const normalized: ServiceEndpointSpec =
      typeof spec === 'function' ? { handler: spec as ServiceHandler } : (spec as ServiceEndpointSpec);
    this.endpoints.set(endpointKey(service, method), normalized);
  }

  get(service: ServiceName, method: string): ServiceEndpointSpec | undefined {
    return this.endpoints.get(endpointKey(service, method));
  }
}

export interface InProcessTransportOptions {
  registry: ServiceRegistry;
  /** Enforce RequestContext validation + structuredClone across service boundaries (default true). */
  strictBoundary?: boolean;
  idempotencyStore?: IdempotencyStore;
  idempotencyTtlMs?: number;
}

export class InProcessTransport implements ServiceTransport {
  private readonly registry: ServiceRegistry;
  private readonly strictBoundary: boolean;
  private readonly idempotencyStore: IdempotencyStore;
  private readonly idempotencyTtlMs: number;
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(opts: InProcessTransportOptions) {
    this.registry = opts.registry;
    this.strictBoundary = opts.strictBoundary ?? true;
    this.idempotencyStore = opts.idempotencyStore ?? new InMemoryIdempotencyStore();
    this.idempotencyTtlMs = opts.idempotencyTtlMs ?? 24 * 60 * 60 * 1000;
  }

  async invoke<TOutput = unknown>(
    service: ServiceName,
    method: string,
    rawCtx: RequestContext,
    rawInput: unknown,
  ): Promise<TOutput> {
    const parsedCtx = RequestContextSchema.safeParse(rawCtx);
    if (!parsedCtx.success) {
      throw new RakkoError('INVALID_PARAMS', 'Invalid RequestContext', {
        details: parsedCtx.error.flatten(),
      });
    }
    const ctx = parsedCtx.data;

    const endpoint = this.registry.get(service, method);
    if (!endpoint) {
      throw new RakkoError('NOT_FOUND', `Service endpoint not found: ${service}.${method}`, {
        traceId: ctx.traceId,
      });
    }

    const inputClone = this.strictBoundary ? cloneBoundary(rawInput, 'input', ctx.traceId) : rawInput;
    let validatedInput = inputClone;
    if (endpoint.inputSchema) {
      try {
        validatedInput = endpoint.inputSchema.parse(inputClone);
      } catch (cause) {
        throw new RakkoError('INVALID_PARAMS', `Invalid input for ${service}.${method}`, {
          traceId: ctx.traceId,
          cause,
        });
      }
    }

    const idemKey = ctx.idempotencyKey ? `${service}:${method}:${ctx.orgId}:${ctx.idempotencyKey}` : undefined;
    if (idemKey) {
      const cached = await this.idempotencyStore.get(idemKey);
      if (cached) {
        if (cached.ok) {
          return (this.strictBoundary ? cloneBoundary(cached.value, 'output', ctx.traceId) : cached.value) as TOutput;
        }
        const e = cached.error!;
        throw new RakkoError(e.code, e.message, {
          ...(e.retryable !== undefined ? { retryable: e.retryable } : {}),
          traceId: ctx.traceId,
          ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
          ...(e.details !== undefined ? { details: e.details } : {}),
        });
      }
      const existing = this.inFlight.get(idemKey);
      if (existing) {
        const value = await existing;
        return (this.strictBoundary ? cloneBoundary(value, 'output', ctx.traceId) : value) as TOutput;
      }
    }

    const run = async (): Promise<unknown> => {
      try {
        const result = await endpoint.handler(ctx, validatedInput);
        const checkedOutput = endpoint.outputSchema ? endpoint.outputSchema.parse(result) : result;
        const outputClone = this.strictBoundary ? cloneBoundary(checkedOutput, 'output', ctx.traceId) : checkedOutput;
        if (idemKey) {
          await this.idempotencyStore.set(idemKey, {
            ok: true,
            value: outputClone,
            expiresAtMs: Date.now() + this.idempotencyTtlMs,
          });
        }
        return outputClone;
      } catch (err) {
        const rakkoErr = toRakkoError(err, ctx.traceId);
        if (idemKey && !rakkoErr.retryable) {
          await this.idempotencyStore.set(idemKey, {
            ok: false,
            error: rakkoErr.toPayload(),
            expiresAtMs: Date.now() + this.idempotencyTtlMs,
          });
        }
        throw rakkoErr;
      }
    };

    const promise = run();
    if (idemKey) {
      this.inFlight.set(idemKey, promise);
      promise.finally(() => this.inFlight.delete(idemKey)).catch(() => {});
    }
    return (await promise) as TOutput;
  }
}

export interface HttpRpcServerOptions {
  registry: ServiceRegistry;
  serviceName: ServiceName;
  internalSecret?: string;
  idempotencyStore?: IdempotencyStore;
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new RakkoError('INVALID_PARAMS', 'RPC body exceeds limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (cause) {
        reject(new RakkoError('INVALID_PARAMS', 'Invalid JSON body', { cause }));
      }
    });
    req.on('error', reject);
  });
}

export function createHttpRpcServer(opts: HttpRpcServerOptions): http.Server {
  const dispatcher = new InProcessTransport({
    registry: opts.registry,
    strictBoundary: true,
    ...(opts.idempotencyStore ? { idempotencyStore: opts.idempotencyStore } : {}),
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: opts.serviceName }));
      return;
    }

    const match = /^\/internal\/rpc\/([a-z0-9-]+)\/([a-zA-Z0-9_]+)$/.exec(url.pathname);
    if (req.method !== 'POST' || !match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
      return;
    }

    const [, service, method] = match;
    if (opts.internalSecret) {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${opts.internalSecret}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid internal secret' } }));
        return;
      }
    }

    const rawCtxHeader = req.headers['x-rakko-context'];
    const traceHeader = typeof req.headers['x-rakko-trace-id'] === 'string' ? req.headers['x-rakko-trace-id'] : undefined;
    try {
      if (typeof rawCtxHeader !== 'string') {
        throw new RakkoError('INVALID_PARAMS', 'Missing x-rakko-context header', {
          ...(traceHeader ? { traceId: traceHeader } : {}),
        });
      }
      const ctxJson = JSON.parse(Buffer.from(rawCtxHeader, 'base64url').toString('utf8')) as RequestContext;
      const idemHeader = req.headers['idempotency-key'];
      const ctx: RequestContext =
        typeof idemHeader === 'string' && !ctxJson.idempotencyKey
          ? { ...ctxJson, idempotencyKey: idemHeader }
          : ctxJson;
      const body = await readJsonBody(req);
      const result = await dispatcher.invoke(service as ServiceName, method!, ctx, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      const rakkoErr = toRakkoError(err, traceHeader);
      res.writeHead(rakkoErr.httpStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: rakkoErr.toPayload() }));
    }
  });
}

export interface HttpRpcTransportOptions {
  baseUrls: Partial<Record<ServiceName, string>>;
  internalSecret?: string;
  timeoutMs?: number;
}

export class HttpRpcTransport implements ServiceTransport {
  private readonly baseUrls: Partial<Record<ServiceName, string>>;
  private readonly internalSecret?: string;
  private readonly timeoutMs: number;

  constructor(opts: HttpRpcTransportOptions) {
    this.baseUrls = opts.baseUrls;
    if (opts.internalSecret !== undefined) this.internalSecret = opts.internalSecret;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async invoke<TOutput = unknown>(
    service: ServiceName,
    method: string,
    rawCtx: RequestContext,
    input: unknown,
  ): Promise<TOutput> {
    const parsedCtx = RequestContextSchema.safeParse(rawCtx);
    if (!parsedCtx.success) {
      throw new RakkoError('INVALID_PARAMS', 'Invalid RequestContext', {
        details: parsedCtx.error.flatten(),
      });
    }
    const ctx = parsedCtx.data;

    const baseUrl = this.baseUrls[service];
    if (!baseUrl) {
      throw new RakkoError('NODE_OFFLINE', `No HTTP RPC baseUrl configured for service "${service}"`, {
        traceId: ctx.traceId,
      });
    }

    // Validate serializability consistently with InProcessTransport before hitting the wire.
    const serializedInput = cloneBoundary(input, 'input', ctx.traceId);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-rakko-trace-id': ctx.traceId,
      'x-rakko-context': Buffer.from(JSON.stringify(ctx), 'utf8').toString('base64url'),
    };
    if (ctx.idempotencyKey) headers['idempotency-key'] = ctx.idempotencyKey;
    if (this.internalSecret) headers['authorization'] = `Bearer ${this.internalSecret}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/internal/rpc/${service}/${method}`, {
        method: 'POST',
        headers,
        body: serializedInput === undefined ? '' : JSON.stringify(serializedInput),
        signal: controller.signal,
      });
      const payload = (await response.json()) as { ok: boolean; result?: TOutput; error?: unknown };
      if (payload.ok) {
        return payload.result as TOutput;
      }
      const parsedErr = RakkoErrorPayloadSchema.safeParse(payload.error);
      if (parsedErr.success) {
        const e = parsedErr.data;
        throw new RakkoError(e.code, e.message, {
          ...(e.retryable !== undefined ? { retryable: e.retryable } : {}),
          traceId: e.traceId ?? ctx.traceId,
          ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
          ...(e.details !== undefined ? { details: e.details } : {}),
        });
      }
      throw new RakkoError('INTERNAL_ERROR', `RPC failed with HTTP ${response.status}`, {
        traceId: ctx.traceId,
      });
    } catch (err) {
      if (err instanceof RakkoError) throw err;
      throw new RakkoError('NODE_OFFLINE', `Failed to reach ${service}.${method}`, {
        traceId: ctx.traceId,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
