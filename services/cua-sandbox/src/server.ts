import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { CuaSandboxRepository } from './db/repository.js';
import type { CuaBrowserDriver } from './domain/browser-driver.js';
import { createCuaSandboxService, registerCuaSandboxEndpoints } from './domain/service.js';
import { PlaywrightBrowserDriver } from './playwright-driver.js';

export interface CuaSandboxServerOptions {
  dbPath?: string;
  driver?: CuaBrowserDriver;
  port?: number;
  host?: string;
  internalSecret?: string;
}

/** Standalone HTTP/RPC process entrypoint for services/cua-sandbox (SVC-05). */
export async function startCuaSandboxServer(opts: CuaSandboxServerOptions = {}) {
  const repository = new CuaSandboxRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const driver = opts.driver ?? new PlaywrightBrowserDriver();
  const service = createCuaSandboxService({ repository, driver, eventBus });
  const registry = new ServiceRegistry();
  registerCuaSandboxEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'cua-sandbox',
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
  const handle = await startCuaSandboxServer({
    port: Number(process.env.PORT ?? 3757),
    dbPath: process.env.RAKKO_CUA_SANDBOX_DB ?? ':memory:',
  });
  console.log(`[service:cua-sandbox] listening on ${handle.baseUrl}`);
}
