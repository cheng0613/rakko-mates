import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { ID_PREFIXES, createPrefixedId } from '@rakko/contracts';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { OrcaCoordinatorRepository } from './db/repository.js';
import {
  createOrcaCoordinatorService,
  registerOrcaCoordinatorEndpoints,
  type OrcaRuntimeDeps,
} from './domain/service.js';

export interface OrcaCoordinatorServerOptions {
  dbPath?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
  runtime?: OrcaRuntimeDeps;
}

const defaultNoopRuntime: OrcaRuntimeDeps = {
  async createWorkerSession() {
    return { id: createPrefixedId(ID_PREFIXES.session) };
  },
  async sendSessionTurn() {},
};

/** Standalone HTTP/RPC process entrypoint for services/orca-coordinator (SVC-05). */
export async function startOrcaCoordinatorServer(opts: OrcaCoordinatorServerOptions = {}) {
  const repository = new OrcaCoordinatorRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const service = createOrcaCoordinatorService({
    repository,
    runtime: opts.runtime ?? defaultNoopRuntime,
    eventBus,
  });
  const registry = new ServiceRegistry();
  registerOrcaCoordinatorEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'orca-coordinator',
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
      await service.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repository.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = await startOrcaCoordinatorServer({
    port: Number(process.env.PORT ?? 3756),
    dbPath: process.env.RAKKO_ORCA_DB ?? ':memory:',
  });
  console.log(`[service:orca-coordinator] listening on ${handle.baseUrl}`);
}
