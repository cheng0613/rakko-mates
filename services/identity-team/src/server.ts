import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { IdentityTeamRepository } from './db/repository.js';
import { createIdentityTeamService, registerIdentityTeamEndpoints } from './domain/service.js';

export interface IdentityTeamServerOptions {
  dbPath?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
}

/** Standalone HTTP/RPC process entrypoint for services/identity-team (SVC-05). */
export async function startIdentityTeamServer(opts: IdentityTeamServerOptions = {}) {
  const repository = new IdentityTeamRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const service = createIdentityTeamService({ repository, eventBus });
  const registry = new ServiceRegistry();
  registerIdentityTeamEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'identity-team',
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
  const handle = await startIdentityTeamServer({
    port: Number(process.env.PORT ?? 3751),
    dbPath: process.env.RAKKO_IDENTITY_DB ?? ':memory:',
  });
  console.log(`[service:identity-team] listening on ${handle.baseUrl}`);
}
