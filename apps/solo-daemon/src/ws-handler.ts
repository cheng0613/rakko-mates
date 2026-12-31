import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ClientWsFrameSchema,
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  toRakkoError,
  type ServerWsFrame,
  type ServiceName,
  type StreamChannel,
} from '@rakko/contracts';
import type { InProcessTransport, StructuredLogger } from '@rakko/service-kit';
import type { CuaSandboxService } from '@rakko/service-cua-sandbox';
import type { OrcaCoordinatorService } from '@rakko/service-orca-coordinator';
import type { WorkflowOrchestratorService } from '@rakko/service-workflow-orchestrator';
import type { WorkspaceNodeService } from '@rakko/service-workspace-node';
import type { SoloDatabase, StoredSessionEvent } from './db.js';
import {
  LOOPBACK_HOST_RE,
  MAX_WS_PAYLOAD_BYTES,
  extractRequestToken,
  isOriginAllowed,
  timingSafeTokenMatch,
} from './routes/http-utils.js';

export interface WsAttachDeps {
  db: SoloDatabase;
  transport: InProcessTransport;
  workspaceNode: WorkspaceNodeService;
  orcaCoordinator: OrcaCoordinatorService;
  workflowOrchestrator: WorkflowOrchestratorService;
  cuaSandbox?: CuaSandboxService;
  logger: StructuredLogger;
  localAccessToken: string;
  allowedOrigins?: string[];
}

export interface WsHub {
  emitSessionEventToSubscribers(stored: StoredSessionEvent): void;
  emitSessionTopic(sessionId: string, topic: string, data: unknown): void;
  emitEphemeralSessionDelta(sessionId: string, data: unknown): void;
  emitOrcaTeamEvent(teamId: string, topic: string, data: unknown): void;
  emitWorkflowRunEvent(runId: string, topic: string, data: unknown): void;
  emitCuaSessionEvent(cuaSessionId: string, topic: string, data: unknown): void;
  attach(server: http.Server, deps: WsAttachDeps): void;
  close(): Promise<void>;
}

function sendFrame(ws: WebSocket, frame: ServerWsFrame): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

export function createWsHub(): WsHub {
  const clientSubs = new Map<WebSocket, Map<string, StreamChannel>>();
  let wss: WebSocketServer | null = null;

  const emitSessionEventToSubscribers = (stored: StoredSessionEvent) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'session' && channel.sessionId === stored.sessionId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic: stored.topic,
            seq: stored.seq,
            data: stored.data,
          });
        }
      }
    }
  };

  const emitSessionTopic = (sessionId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'session' && channel.sessionId === sessionId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const emitEphemeralSessionDelta = (sessionId: string, data: unknown) => {
    emitSessionTopic(sessionId, 'session.delta', data);
  };

  const emitOrcaTeamEvent = (teamId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'orca_team' && channel.teamId === teamId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const emitWorkflowRunEvent = (runId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'workflow_run' && channel.runId === runId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const emitCuaSessionEvent = (cuaSessionId: string, topic: string, data: unknown) => {
    for (const [ws, subs] of clientSubs) {
      for (const [subscriptionId, channel] of subs) {
        if (channel.kind === 'cua_session' && channel.cuaSessionId === cuaSessionId) {
          sendFrame(ws, {
            type: 'stream.event',
            subscriptionId,
            topic,
            data,
          });
        }
      }
    }
  };

  const attach = (server: http.Server, deps: WsAttachDeps) => {
    const {
      db,
      transport,
      workspaceNode,
      orcaCoordinator,
      workflowOrchestrator,
      cuaSandbox,
      logger,
      localAccessToken,
      allowedOrigins,
    } = deps;

    const wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    wss = wsServer;

    server.on('upgrade', (req, socket, head) => {
      const reqHost = req.headers.host ?? '';
      const origin = req.headers.origin;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname !== '/ws' || !LOOPBACK_HOST_RE.test(reqHost) || !isOriginAllowed(origin, allowedOrigins)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const providedToken = extractRequestToken(req, url);
      if (!timingSafeTokenMatch(providedToken, localAccessToken)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wsServer.handleUpgrade(req, socket, head, (ws) => {
        wsServer.emit('connection', ws, req);
      });
    });

    wsServer.on('connection', (ws) => {
      const subs = new Map<string, StreamChannel>();
      const ptyUnsubs = new Map<string, () => void>();
      const ptyClientToServer = new Map<string, string>();
      clientSubs.set(ws, subs);

      ws.on('close', () => {
        clientSubs.delete(ws);
        for (const unsub of ptyUnsubs.values()) unsub();
        ptyUnsubs.clear();
        ptyClientToServer.clear();
      });

      ws.on('message', async (raw) => {
        let json: unknown;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          sendFrame(ws, {
            type: 'rpc.res',
            id: 'parse',
            ok: false,
            error: new RakkoError('INVALID_PARAMS', 'Invalid JSON frame').toPayload(),
          });
          return;
        }

        const parsed = ClientWsFrameSchema.safeParse(json);
        if (!parsed.success) {
          const frameId =
            json && typeof json === 'object' && 'id' in json && typeof (json as { id: unknown }).id === 'string'
              ? (json as { id: string }).id
              : 'unknown';
          sendFrame(ws, {
            type: 'rpc.res',
            id: frameId,
            ok: false,
            error: new RakkoError('INVALID_PARAMS', 'Invalid WebSocket frame', {
              details: parsed.error.flatten(),
            }).toPayload(),
          });
          return;
        }

        const frame = parsed.data;
        if (frame.type === 'ping') {
          sendFrame(ws, { type: 'pong', ts: frame.ts });
          return;
        }

        if (frame.type === 'stream.subscribe') {
          subs.set(frame.subscriptionId, frame.channel);
          if (frame.channel.kind === 'session') {
            const missed = db.listSessionEventsAfter(frame.channel.sessionId, frame.channel.afterSeq);
            for (const ev of missed) {
              sendFrame(ws, {
                type: 'stream.event',
                subscriptionId: frame.subscriptionId,
                topic: ev.topic,
                seq: ev.seq,
                data: ev.data,
              });
            }
          } else if (frame.channel.kind === 'orca_team') {
            const snap = await orcaCoordinator
              .getTeam(db.createRequestContext(`tr_sub_${Date.now()}`), { teamId: frame.channel.teamId })
              .catch(() => null);
            if (snap) {
              sendFrame(ws, {
                type: 'stream.event',
                subscriptionId: frame.subscriptionId,
                topic: 'orca.team.updated',
                data: snap,
              });
            }
          } else if (frame.channel.kind === 'workflow_run') {
            const snap = await workflowOrchestrator
              .getRun(db.createRequestContext(`tr_sub_${Date.now()}`), { runId: frame.channel.runId })
              .catch(() => null);
            if (snap) {
              sendFrame(ws, {
                type: 'stream.event',
                subscriptionId: frame.subscriptionId,
                topic: 'workflow.run.updated',
                data: snap,
              });
            }
          } else if (frame.channel.kind === 'cua_session' && cuaSandbox) {
            const snap = await cuaSandbox
              .getSession(db.createRequestContext(`tr_sub_${Date.now()}`), {
                cuaSessionId: frame.channel.cuaSessionId,
              })
              .catch(() => null);
            if (snap) {
              sendFrame(ws, {
                type: 'stream.event',
                subscriptionId: frame.subscriptionId,
                topic: 'cua.session.snapshot',
                data: snap,
              });
            }
          }
          return;
        }

        if (frame.type === 'stream.unsubscribe') {
          subs.delete(frame.subscriptionId);
          return;
        }

        if (frame.type === 'pty.open') {
          try {
            const info = workspaceNode.ptyManager.open({
              cwd: frame.cwd,
              cols: frame.cols,
              rows: frame.rows,
            });
            const unsub = workspaceNode.ptyManager.subscribe(
              info.ptyId,
              (chunk) => {
                sendFrame(ws, {
                  type: 'pty.data',
                  ptyId: frame.ptyId,
                  dataBase64: Buffer.from(chunk, 'utf8').toString('base64'),
                });
              },
              (exitCode) => {
                sendFrame(ws, { type: 'pty.exit', ptyId: frame.ptyId, exitCode });
                ptyUnsubs.delete(frame.ptyId);
                ptyClientToServer.delete(frame.ptyId);
              },
            );
            ptyUnsubs.set(frame.ptyId, () => {
              unsub();
              void workspaceNode.ptyManager.close(info.ptyId);
            });
            ptyClientToServer.set(frame.ptyId, info.ptyId);
          } catch (err) {
            sendFrame(ws, {
              type: 'pty.exit',
              ptyId: frame.ptyId,
              exitCode: 1,
            });
            logger.warn('PTY open failed', { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (frame.type === 'pty.resize') {
          const realId = ptyClientToServer.get(frame.ptyId);
          if (realId) {
            workspaceNode.ptyManager.resize(realId, frame.cols, frame.rows);
          }
          return;
        }

        if (frame.type === 'pty.data') {
          const realId = ptyClientToServer.get(frame.ptyId);
          if (realId) {
            try {
              workspaceNode.ptyManager.write(realId, Buffer.from(frame.dataBase64, 'base64').toString('utf8'));
            } catch {
              // PTY closed
            }
          }
          return;
        }

        if (frame.type === 'pty.close') {
          const unsub = ptyUnsubs.get(frame.ptyId);
          unsub?.();
          ptyUnsubs.delete(frame.ptyId);
          ptyClientToServer.delete(frame.ptyId);
          return;
        }

        if (frame.type === 'rpc.req') {
          const traceId = createPrefixedId(ID_PREFIXES.sessionEvent);
          const dotIdx = frame.method.indexOf('.');
          if (dotIdx <= 0 || dotIdx === frame.method.length - 1) {
            sendFrame(ws, {
              type: 'rpc.res',
              id: frame.id,
              ok: false,
              error: new RakkoError('INVALID_PARAMS', `Method must be "<service>.<method>": "${frame.method}"`, {
                traceId,
              }).toPayload(),
            });
            return;
          }
          const service = frame.method.slice(0, dotIdx) as ServiceName;
          const method = frame.method.slice(dotIdx + 1);
          const ctx = db.createRequestContext(traceId, frame.idempotencyKey);
          try {
            const result = await transport.invoke(service, method, ctx, frame.params);
            sendFrame(ws, { type: 'rpc.res', id: frame.id, ok: true, result });
          } catch (err) {
            sendFrame(ws, {
              type: 'rpc.res',
              id: frame.id,
              ok: false,
              error: toRakkoError(err, traceId).toPayload(),
            });
          }
        }
      });
    });
  };

  const close = async () => {
    if (!wss) return;
    const activeWss = wss;
    wss = null;
    for (const ws of activeWss.clients) {
      ws.terminate();
    }
    await new Promise<void>((resolve) => activeWss.close(() => resolve()));
  };

  return {
    emitSessionEventToSubscribers,
    emitSessionTopic,
    emitEphemeralSessionDelta,
    emitOrcaTeamEvent,
    emitWorkflowRunEvent,
    emitCuaSessionEvent,
    attach,
    close,
  };
}
