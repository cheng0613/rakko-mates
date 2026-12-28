import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId } from '@rakko/contracts';
import { RakkoWsClient, type StreamEventMessage, type WsConstructor } from '@rakko/ui-host-sdk';
import { createSoloDaemon } from './daemon.js';

describe('RakkoWsClient reconnect + afterSeq catch-up (M0-07 · UX-01)', () => {
  it('automatically reconnects with exponential backoff and catches up missed events with zero duplicates', async () => {
    const daemon = await createSoloDaemon();
    const sessionId = createPrefixedId(ID_PREFIXES.session);
    const received: StreamEventMessage[] = [];

    const client = new RakkoWsClient({
      url: daemon.wsUrl,
      token: daemon.localAccessToken,
      WebSocketImpl: WebSocket as unknown as WsConstructor,
      initialBackoffMs: 20,
      maxBackoffMs: 100,
    });

    try {
      await client.connect();
      client.subscribeSession(sessionId, 0, (ev) => {
        received.push(ev);
      });

      // Wait briefly for subscribe frame then emit 3 live events
      await new Promise((r) => setTimeout(r, 30));
      for (let i = 1; i <= 3; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { n: i });
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(received.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(client.getLastAppliedSeq(sessionId)).toBe(3);

      // Force-drop active client socket while daemon stays up and generates 20 offline events
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((client as unknown as { ws: { close(): void } }).ws).close();
      for (let i = 4; i <= 23; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { n: i });
      }

      // Wait for automatic reconnect and afterSeq catch-up
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2500;
        const poll = () => {
          if (received.length >= 23) return resolve();
          if (Date.now() > deadline) return reject(new Error(`Only received ${received.length}/23 events`));
          setTimeout(poll, 20);
        };
        poll();
      });

      expect(received.map((e) => e.seq)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
      expect(client.getLastAppliedSeq(sessionId)).toBe(23);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
