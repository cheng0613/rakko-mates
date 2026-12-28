import {
  parseDomainEvent,
  type DomainEventEnvelope,
  type DomainEventTopic,
} from '@rakko/contracts';

export type EventHandler = (event: DomainEventEnvelope) => Promise<void> | void;

export interface EventBus {
  publish(event: DomainEventEnvelope): Promise<void>;
  subscribe(topic: DomainEventTopic | '*', handler: EventHandler): () => void;
}

export class InMemoryEventBus implements EventBus {
  private readonly handlers = new Map<DomainEventTopic | '*', Set<EventHandler>>();
  private readonly deliveredIds = new Set<string>();
  private readonly maxDedupSize: number;

  constructor(maxDedupSize = 10_000) {
    this.maxDedupSize = maxDedupSize;
  }

  subscribe(topic: DomainEventTopic | '*', handler: EventHandler): () => void {
    let set = this.handlers.get(topic);
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  async publish(rawEvent: DomainEventEnvelope): Promise<void> {
    const event = parseDomainEvent(rawEvent);
    if (this.deliveredIds.has(event.eventId)) return;

    const targets = [
      ...(this.handlers.get(event.topic) ?? []),
      ...(this.handlers.get('*') ?? []),
    ];
    for (const handler of targets) {
      await handler(event);
    }

    this.deliveredIds.add(event.eventId);
    if (this.deliveredIds.size > this.maxDedupSize) {
      const oldest = this.deliveredIds.values().next().value;
      if (oldest !== undefined) this.deliveredIds.delete(oldest);
    }
  }
}

export interface OutboxRecord {
  id: string;
  topic: DomainEventTopic;
  payloadJson: string;
  createdAtMs: number;
  publishedAtMs: number | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxStore {
  enqueue(event: DomainEventEnvelope): Promise<OutboxRecord>;
  listPending(limit?: number): Promise<OutboxRecord[]>;
  markPublished(id: string, publishedAtMs: number): Promise<void>;
  markFailed(id: string, errorMessage: string): Promise<void>;
}

export class InMemoryOutboxStore implements OutboxStore {
  private readonly records: OutboxRecord[] = [];

  async enqueue(event: DomainEventEnvelope): Promise<OutboxRecord> {
    const parsed = parseDomainEvent(event);
    const rec: OutboxRecord = {
      id: parsed.eventId,
      topic: parsed.topic,
      payloadJson: JSON.stringify(parsed),
      createdAtMs: Date.now(),
      publishedAtMs: null,
      attempts: 0,
      lastError: null,
    };
    this.records.push(rec);
    return rec;
  }

  async listPending(limit = 100): Promise<OutboxRecord[]> {
    return this.records.filter((r) => r.publishedAtMs === null).slice(0, limit);
  }

  async markPublished(id: string, publishedAtMs: number): Promise<void> {
    const rec = this.records.find((r) => r.id === id);
    if (rec) {
      rec.publishedAtMs = publishedAtMs;
      rec.lastError = null;
    }
  }

  async markFailed(id: string, errorMessage: string): Promise<void> {
    const rec = this.records.find((r) => r.id === id);
    if (rec) {
      rec.attempts += 1;
      rec.lastError = errorMessage;
    }
  }
}

export class OutboxRelay {
  private readonly store: OutboxStore;
  private readonly bus: EventBus;

  constructor(store: OutboxStore, bus: EventBus) {
    this.store = store;
    this.bus = bus;
  }

  async flushOnce(limit = 100): Promise<{ delivered: number; failed: number }> {
    const pending = await this.store.listPending(limit);
    let delivered = 0;
    let failed = 0;
    for (const rec of pending) {
      try {
        const event = parseDomainEvent(JSON.parse(rec.payloadJson));
        await this.bus.publish(event);
        await this.store.markPublished(rec.id, Date.now());
        delivered += 1;
      } catch (err) {
        failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        await this.store.markFailed(rec.id, message);
      }
    }
    return { delivered, failed };
  }
}
