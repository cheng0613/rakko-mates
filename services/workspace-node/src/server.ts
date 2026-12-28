import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { WorkspaceNodeRepository } from './db/repository.js';
import { createWorkspaceNodeService, registerWorkspaceNodeEndpoints } from './domain/service.js';

export interface WorkspaceNodeServerOptions {
  dbPath?: string;
  worktreesRoot?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
}

/** Standalone HTTP/RPC process entrypoint for services/workspace-node (SVC-05). */
export async function startWorkspaceNodeServer(opts: WorkspaceNodeServerOptions = {}) {
  const repository = new WorkspaceNodeRepository(opts.dbPath ?? ':memory:');
  const service = createWorkspaceNodeService({
    repository,
    worktreesRoot: opts.worktreesRoot ?? path.join(os.tmpdir(), 'rakko-worktrees'),
  });
  const registry = new ServiceRegistry();
  registerWorkspaceNodeEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'workspace-node',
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
  const handle = await startWorkspaceNodeServer({
    port: Number(process.env.PORT ?? 3753),
  });
  console.log(`[service:workspace-node] listening on ${handle.baseUrl}`);
}
