import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, createPrefixedId, type ServerWsFrame } from '@rakko/contracts';
import { createSoloDaemon } from './daemon.js';

function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function collectFrames(ws: WebSocket, count: number, timeoutMs = 3000): Promise<ServerWsFrame[]> {
  return new Promise((resolve, reject) => {
    const frames: ServerWsFrame[] = [];
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for ${count} frames (received ${frames.length})`));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      frames.push(JSON.parse(raw.toString('utf8')) as ServerWsFrame);
      if (frames.length >= count) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(frames);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('@rakko/solo-daemon (M0-06 · SEC-01 / UX-01)', () => {
  it('initializes SQLite WAL + FTS5, persists default Solo tenant, and enforces SEC-01 loopback/token guards', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-solo-'));
    const daemon1 = await createSoloDaemon({ dataDir: tmpDir });
    const tenant1 = daemon1.db.tenant;
    try {
      const health = (await fetch(`${daemon1.baseUrl}/healthz`).then((r) => r.json())) as {
        ok: boolean;
        db: string;
        fts5: boolean;
        tenant: typeof tenant1;
      };
      expect(health).toMatchObject({ ok: true, db: 'sqlite-wal', fts5: true, tenant: tenant1 });

      // Cross-site Origin must be rejected on both HTTP & WS (SEC-01)
      const evilOriginHttp = await fetch(`${daemon1.baseUrl}/healthz`, {
        headers: { origin: 'https://evil.example' },
      });
      expect(evilOriginHttp.status).toBe(403);

      // DNS Rebinding Host header must be rejected (SEC-01)
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        import('node:http').then(({ default: http }) => {
          const req = http.request(
            { host: '127.0.0.1', port: daemon1.port, path: '/healthz', headers: { Host: 'evil.com' } },
            (res) => resolve(res.statusCode ?? 0),
          );
          req.on('error', reject);
          req.end();
        });
      });
      expect(rebindStatus).toBe(403);

      // /api/* requires local_access_token (SEC-01)
      expect((await fetch(`${daemon1.baseUrl}/api/context`)).status).toBe(401);
      const authedApi = await fetch(`${daemon1.baseUrl}/api/context`, {
        headers: { authorization: `Bearer ${daemon1.localAccessToken}` },
      });
      expect(authedApi.status).toBe(200);

      await expect(
        openWs(`${daemon1.wsUrl}?token=${daemon1.localAccessToken}`, { origin: 'https://evil.example' }),
      ).rejects.toThrow(/403/);

      // Missing/bad token must be rejected (SEC-01)
      await expect(openWs(`${daemon1.wsUrl}?token=wrong_token`)).rejects.toThrow(/401/);
    } finally {
      await daemon1.close();
    }

    // Reopening same dataDir preserves exact Solo tenant IDs and token
    const daemon2 = await createSoloDaemon({ dataDir: tmpDir });
    try {
      expect(daemon2.db.tenant).toEqual(tenant1);
      expect(daemon2.localAccessToken).toBe(daemon1.localAccessToken);
    } finally {
      await daemon2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports WS RPC, ping/pong, and gapless afterSeq replay across disconnect (UX-01)', async () => {
    const daemon = await createSoloDaemon();
    const sessionId = createPrefixedId(ID_PREFIXES.session);

    try {
      const ws1 = await openWs(`${daemon.wsUrl}?token=${daemon.localAccessToken}`, {
        origin: 'http://127.0.0.1:5173',
      });

      // Ping/pong + RPC roundtrip
      const pongPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'ping', ts: 12345 }));
      expect(await pongPromise).toEqual([{ type: 'pong', ts: 12345 }]);

      const rpcPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'rpc.req', id: 'r1', method: 'identity-team.resolveContext' }));
      const [rpcRes] = await rpcPromise;
      expect(rpcRes).toMatchObject({ type: 'rpc.res', id: 'r1', ok: true });

      const routesPromise = collectFrames(ws1, 1);
      ws1.send(JSON.stringify({ type: 'rpc.req', id: 'r2', method: 'model-gateway.listRoutes' }));
      const [routesRes] = await routesPromise;
      expect(routesRes).toMatchObject({ type: 'rpc.res', id: 'r2', ok: true });

      // Subscribe and receive initial 3 live events
      ws1.send(
        JSON.stringify({
          type: 'stream.subscribe',
          subscriptionId: 'sub_1',
          channel: { kind: 'session', sessionId, afterSeq: 0 },
        }),
      );
      const live3 = collectFrames(ws1, 3);
      for (let i = 1; i <= 3; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { text: `chunk-${i}` });
      }
      const receivedLive = await live3;
      const lastSeq = receivedLive[2]?.type === 'stream.event' ? receivedLive[2].seq! : 0;
      expect(lastSeq).toBe(3);

      // Simulate disconnect while 20 events happen server-side
      ws1.close();
      await new Promise((r) => setTimeout(r, 30));
      for (let i = 4; i <= 23; i++) {
        daemon.appendSessionEvent(sessionId, 'session.event.appended', { text: `offline-${i}` });
      }

      // Reconnect with afterSeq = 3 -> receives exact 20 missed events (seq 4..23), ordered, no duplicates
      const ws2 = await openWs(`${daemon.wsUrl}?token=${daemon.localAccessToken}`);
      const replay20 = collectFrames(ws2, 20);
      ws2.send(
        JSON.stringify({
          type: 'stream.subscribe',
          subscriptionId: 'sub_2',
          channel: { kind: 'session', sessionId, afterSeq: lastSeq },
        }),
      );
      const replayed = await replay20;
      const seqs = replayed.map((f) => (f.type === 'stream.event' ? f.seq : -1));
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 4));
      ws2.close();
    } finally {
      await daemon.close();
    }
  });
});
