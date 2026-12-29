import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import {
  FakeHarnessAdapter,
  createAcpAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpenCodeAdapter,
} from './adapters/multi-harness.js';
import type { AgentAdapter } from './adapters/types.js';
import type { RuntimeKind } from '@rakko/contracts';
import { SessionRuntimeRepository } from './db/repository.js';
import { createSessionRuntimeService, registerSessionRuntimeEndpoints } from './domain/service.js';

export interface SessionRuntimeServerOptions {
  dbPath?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
  adapters?: Partial<Record<RuntimeKind, AgentAdapter>>;
}

/** Standalone HTTP/RPC process entrypoint for services/session-runtime (SVC-05). */
export async function startSessionRuntimeServer(opts: SessionRuntimeServerOptions = {}) {
  const repository = new SessionRuntimeRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const adapters: Partial<Record<RuntimeKind, AgentAdapter>> = opts.adapters ?? {
    pi: new FakeHarnessAdapter({ kind: 'pi' }),
    opencode: createOpenCodeAdapter(),
    'claude-code': createClaudeCodeAdapter(),
    codex: createCodexAdapter(),
    acp: createAcpAdapter(),
  };

  const service = createSessionRuntimeService({ repository, adapters, eventBus });
  const registry = new ServiceRegistry();
  registerSessionRuntimeEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'session-runtime',
    ...(opts.internalSecret ? { internalSecret: opts.internalSecret } : {}),
  });

  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://${host}:${port}`,
    service,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = await startSessionRuntimeServer({ port: Number(process.env.PORT ?? 3754) });
  console.log(`[service:session-runtime] listening on ${handle.baseUrl}`);
}
