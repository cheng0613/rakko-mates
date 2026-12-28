import {
  RakkoError,
  ServerWsFrameSchema,
  type ClientWsFrame,
  type ServerWsFrame,
} from '@rakko/contracts';

export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener(type: string, listener: (ev: unknown) => void): void;
}

export type WsConstructor = new (url: string) => WsLike;

export interface StreamEventMessage {
  subscriptionId: string;
  topic: string;
  seq?: number;
  data: unknown;
}

export interface RakkoWsClientOptions {
  url: string;
  token: string;
  WebSocketImpl?: WsConstructor;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onStateChange?: (state: WsConnectionState) => void;
}

interface SessionSubEntry {
  subscriptionId: string;
  sessionId: string;
  lastAppliedSeq: number;
  onEvent: (event: StreamEventMessage) => void;
}

const WS_OPEN = 1;

/**
 * Reconnecting WebSocket client with monotonic `afterSeq` cursor tracking & dedup (UX-01).
 * Works identically in browsers (globalThis.WebSocket) and Node tests (ws).
 */
export class RakkoWsClient {
  private readonly url: string;
  private readonly token: string;
  private readonly WebSocketImpl: WsConstructor;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onStateChange?: (state: WsConnectionState) => void;

  private ws: WsLike | null = null;
  private state: WsConnectionState = 'disconnected';
  private closedManually = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private nextReqId = 1;
  private nextSubId = 1;

  private readonly pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly sessionSubs = new Map<string, SessionSubEntry>();
  private readonly seenSeqBySub = new Map<string, Set<number>>();

  constructor(opts: RakkoWsClientOptions) {
    this.url = opts.url;
    this.token = opts.token;
    const ctor = opts.WebSocketImpl ?? (globalThis.WebSocket as unknown as WsConstructor | undefined);
    if (!ctor) {
      throw new Error('No WebSocket implementation available');
    }
    this.WebSocketImpl = ctor;
    this.initialBackoffMs = opts.initialBackoffMs ?? 100;
    this.maxBackoffMs = opts.maxBackoffMs ?? 5000;
    if (opts.onStateChange) this.onStateChange = opts.onStateChange;
  }

  getState(): WsConnectionState {
    return this.state;
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  connect(): Promise<void> {
    this.closedManually = false;
    return this.openSocket();
  }

  private openSocket(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const sep = this.url.includes('?') ? '&' : '?';
    const fullUrl = `${this.url}${sep}token=${encodeURIComponent(this.token)}`;
    const ws = new this.WebSocketImpl(fullUrl);
    this.ws = ws;

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const onOpen = () => {
        this.reconnectAttempt = 0;
        this.setState('connected');
        // Resubscribe every active session stream from its lastAppliedSeq (UX-01).
        for (const sub of this.sessionSubs.values()) {
          this.sendFrame({
            type: 'stream.subscribe',
            subscriptionId: sub.subscriptionId,
            channel: { kind: 'session', sessionId: sub.sessionId, afterSeq: sub.lastAppliedSeq },
          });
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const onMessage = (ev: unknown) => {
        const rawData =
          ev && typeof ev === 'object' && 'data' in ev ? (ev as { data: unknown }).data : ev;
        const text = typeof rawData === 'string' ? rawData : String(rawData);
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          return;
        }
        const frameRes = ServerWsFrameSchema.safeParse(parsedJson);
        if (!frameRes.success) return;
        this.handleFrame(frameRes.data);
      };

      const onClose = () => {
        if (this.ws === ws) this.ws = null;
        for (const [id, p] of this.pendingRpc) {
          p.reject(new RakkoError('NODE_OFFLINE', 'WebSocket disconnected before RPC response'));
          this.pendingRpc.delete(id);
        }
        if (this.closedManually) {
          this.setState('disconnected');
          return;
        }
        this.scheduleReconnect();
      };

      const onError = () => {
        if (!settled && this.reconnectAttempt === 0) {
          settled = true;
          reject(new RakkoError('NODE_OFFLINE', `Failed to connect to ${this.url}`));
        }
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onError);
    });
  }

  private scheduleReconnect(): void {
    this.setState('reconnecting');
    const delay = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedManually) {
        this.openSocket().catch(() => {});
      }
    }, delay);
  }

  private handleFrame(frame: ServerWsFrame): void {
    if (frame.type === 'rpc.res') {
      const pending = this.pendingRpc.get(frame.id);
      if (!pending) return;
      this.pendingRpc.delete(frame.id);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        const e = frame.error;
        pending.reject(
          new RakkoError(e.code, e.message, {
            ...(e.retryable !== undefined ? { retryable: e.retryable } : {}),
            ...(e.traceId !== undefined ? { traceId: e.traceId } : {}),
            ...(e.details !== undefined ? { details: e.details } : {}),
          }),
        );
      }
      return;
    }

    if (frame.type === 'stream.event') {
      const sub = this.sessionSubs.get(frame.subscriptionId);
      if (!sub) return;
      if (frame.seq !== undefined) {
        let seen = this.seenSeqBySub.get(frame.subscriptionId);
        if (!seen) {
          seen = new Set();
          this.seenSeqBySub.set(frame.subscriptionId, seen);
        }
        if (seen.has(frame.seq)) return;
        seen.add(frame.seq);
        if (frame.seq > sub.lastAppliedSeq) {
          sub.lastAppliedSeq = frame.seq;
        }
      }
      sub.onEvent({
        subscriptionId: frame.subscriptionId,
        topic: frame.topic,
        ...(frame.seq !== undefined ? { seq: frame.seq } : {}),
        data: frame.data,
      });
    }
  }

  private sendFrame(frame: ClientWsFrame): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      throw new RakkoError('NODE_OFFLINE', 'WebSocket is not connected');
    }
    this.ws.send(JSON.stringify(frame));
  }

  rpc<TResult = unknown>(method: string, params?: unknown, idempotencyKey?: string): Promise<TResult> {
    const id = `req_${this.nextReqId++}`;
    return new Promise<TResult>((resolve, reject) => {
      try {
        this.pendingRpc.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        this.sendFrame({
          type: 'rpc.req',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
      } catch (err) {
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  subscribeSession(
    sessionId: string,
    afterSeq: number,
    onEvent: (event: StreamEventMessage) => void,
  ): () => void {
    const subscriptionId = `sub_${this.nextSubId++}`;
    const entry: SessionSubEntry = {
      subscriptionId,
      sessionId,
      lastAppliedSeq: afterSeq,
      onEvent,
    };
    this.sessionSubs.set(subscriptionId, entry);
    this.seenSeqBySub.set(subscriptionId, new Set());

    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.sendFrame({
        type: 'stream.subscribe',
        subscriptionId,
        channel: { kind: 'session', sessionId, afterSeq },
      });
    }

    return () => {
      this.sessionSubs.delete(subscriptionId);
      this.seenSeqBySub.delete(subscriptionId);
      if (this.ws && this.ws.readyState === WS_OPEN) {
        this.sendFrame({ type: 'stream.unsubscribe', subscriptionId });
      }
    };
  }

  getLastAppliedSeq(sessionId: string): number {
    for (const sub of this.sessionSubs.values()) {
      if (sub.sessionId === sessionId) return sub.lastAppliedSeq;
    }
    return 0;
  }

  close(): void {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.setState('disconnected');
  }
}
