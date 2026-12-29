import path from 'node:path';
import { PiRuntimeVersionManager } from '@rakko/service-session-runtime';

export function createDefaultSoloPiRuntimeManager(repoRoot: string, dataDir: string): PiRuntimeVersionManager {
  return new PiRuntimeVersionManager({
    bundledManifestPath: path.join(repoRoot, 'tools', 'runtimes', 'pi', 'manifest.json'),
    bundledVersionsRoot: path.join(repoRoot, '.runtime-cache', 'pi'),
    userRuntimeRoot: path.join(dataDir, 'runtimes', 'pi'),
  });
}

export * from './db.js';
export * from './daemon.js';
export * from './ops-cli.js';
