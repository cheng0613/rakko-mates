import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { AppHostingRepository } from './db/repository.js';
import { createAppHostingService, registerAppHostingEndpoints } from './domain/service.js';

export interface AppHostingServerOptions {
  dbPath?: string;
  artifactsRoot?: string;
  appDataRoot?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
}

/** Standalone HTTP/RPC process entrypoint for services/app-hosting (SVC-05). */
export async function startAppHostingServer(opts: AppHostingServerOptions = {}) {
  const repository = new AppHostingRepository(opts.dbPath ?? ':memory:');
  const baseTmp = path.join(os.tmpdir(), 'rakko-app-hosting');
  const service = createAppHostingService({
    repository,
    artifactsRoot: opts.artifactsRoot ?? path.join(baseTmp, 'artifacts'),
    appDataRoot: opts.appDataRoot ?? path.join(baseTmp, 'app-data'),
  });
  const registry = new ServiceRegistry();
  registerAppHostingEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'app-hosting',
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
  const handle = await startAppHostingServer({
    port: Number(process.env.PORT ?? 3756),
  });
  console.log(`[service:app-hosting] listening on ${handle.baseUrl}`);
}
