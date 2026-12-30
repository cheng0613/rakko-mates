import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { InMemoryEventBus, ServiceRegistry, createHttpRpcServer } from '@rakko/service-kit';
import { WorkflowOrchestratorRepository } from './db/repository.js';
import {
  createWorkflowOrchestratorService,
  registerWorkflowOrchestratorEndpoints,
  type WorkflowRuntimeDeps,
} from './domain/service.js';

export interface StartWorkflowOrchestratorServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  internalSecret?: string;
  runtime?: WorkflowRuntimeDeps;
}

/** Standalone HTTP/RPC process entrypoint for services/workflow-orchestrator (SVC-05). */
export async function startWorkflowOrchestratorServer(opts: StartWorkflowOrchestratorServerOptions = {}) {
  const repository = new WorkflowOrchestratorRepository(opts.dbPath ?? ':memory:');
  const eventBus = new InMemoryEventBus();
  const service = createWorkflowOrchestratorService({
    repository,
    eventBus,
    ...(opts.runtime ? { runtime: opts.runtime } : {}),
  });
  const registry = new ServiceRegistry();
  registerWorkflowOrchestratorEndpoints(registry, service);

  const server = createHttpRpcServer({
    registry,
    serviceName: 'workflow-orchestrator',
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
  const handle = await startWorkflowOrchestratorServer({
    port: Number(process.env.PORT ?? 3757),
    dbPath: process.env.RAKKO_WORKFLOW_DB ?? ':memory:',
  });
  console.log(`[service:workflow-orchestrator] listening on ${handle.baseUrl}`);
}
