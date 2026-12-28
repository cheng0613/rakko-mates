import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { ModelGatewayRepository } from './db/repository.js';
import {
  createModelGatewayService,
  registerModelGatewayEndpoints,
  type ProviderRouteSpec,
  type SemanticModelGroup,
  type UpstreamExecutor,
} from './domain/service.js';

export interface ModelGatewayServerOptions {
  dbPath?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
  routes?: Record<SemanticModelGroup, ProviderRouteSpec[]>;
  upstreamExecutor?: UpstreamExecutor;
}

/** Standalone HTTP/RPC process entrypoint for services/model-gateway (SVC-05). */
export async function startModelGatewayServer(opts: ModelGatewayServerOptions = {}) {
  const repository = new ModelGatewayRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const service = createModelGatewayService({
    repository,
    eventBus,
    ...(opts.routes ? { routes: opts.routes } : {}),
    ...(opts.upstreamExecutor ? { upstreamExecutor: opts.upstreamExecutor } : {}),
  });
  const registry = new ServiceRegistry();
  registerModelGatewayEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'model-gateway',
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
      repository.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = await startModelGatewayServer({
    port: Number(process.env.PORT ?? 3752),
    dbPath: process.env.RAKKO_GATEWAY_DB ?? ':memory:',
  });
  console.log(`[service:model-gateway] listening on ${handle.baseUrl}`);
}
