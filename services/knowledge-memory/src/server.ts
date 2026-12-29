import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { KnowledgeMemoryRepository } from './db/repository.js';
import { createKnowledgeMemoryService, registerKnowledgeMemoryEndpoints } from './domain/service.js';

export interface KnowledgeMemoryServerOptions {
  dbPath?: string;
  memoryRootDir?: string;
  assetsRootDir?: string;
  userSkillsDir?: string;
  port?: number;
  host?: string;
  internalSecret?: string;
}

/** Standalone HTTP/RPC process entrypoint for services/knowledge-memory (SVC-05). */
export async function startKnowledgeMemoryServer(opts: KnowledgeMemoryServerOptions = {}) {
  const repository = new KnowledgeMemoryRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const service = createKnowledgeMemoryService({
    repository,
    eventBus,
    ...(opts.memoryRootDir ? { memoryRootDir: opts.memoryRootDir } : {}),
    ...(opts.assetsRootDir ? { assetsRootDir: opts.assetsRootDir } : {}),
    ...(opts.userSkillsDir ? { userSkillsDir: opts.userSkillsDir } : {}),
  });
  const registry = new ServiceRegistry();
  registerKnowledgeMemoryEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'knowledge-memory',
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
  const handle = await startKnowledgeMemoryServer({
    port: Number(process.env.PORT ?? 3753),
    dbPath: process.env.RAKKO_KNOWLEDGE_MEMORY_DB ?? ':memory:',
  });
  console.log(`[service:knowledge-memory] listening on ${handle.baseUrl}`);
}
