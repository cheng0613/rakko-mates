import fs from 'node:fs';
import path from 'node:path';
import { resolveModelPricing, type ProviderRouteSpec, type SemanticModelGroup } from '@rakko/service-model-gateway';
import { createSoloDaemon } from './daemon.js';

function loadLocalEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function optionalIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

loadLocalEnvFile(path.join(process.cwd(), '.env.local'));

const port = Number(process.env.RAKKO_PORT ?? 3741);
const dataDir = path.resolve(process.env.RAKKO_DATA_DIR ?? path.join(process.cwd(), '.rakko-data'));

let modelRoutes: Record<SemanticModelGroup, ProviderRouteSpec[]> | undefined;
if (process.env.RAKKO_LLM_BASE_URL && process.env.RAKKO_LLM_MODEL) {
  const pricing = resolveModelPricing(process.env.RAKKO_LLM_MODEL, {
    ...(optionalIntEnv('RAKKO_LLM_INPUT_MICROS_PER_1K') !== undefined
      ? { inputMicrosPer1k: optionalIntEnv('RAKKO_LLM_INPUT_MICROS_PER_1K')! }
      : {}),
    ...(optionalIntEnv('RAKKO_LLM_OUTPUT_MICROS_PER_1K') !== undefined
      ? { outputMicrosPer1k: optionalIntEnv('RAKKO_LLM_OUTPUT_MICROS_PER_1K')! }
      : {}),
    ...(optionalIntEnv('RAKKO_LLM_CACHE_READ_MICROS_PER_1K') !== undefined
      ? { cacheReadMicrosPer1k: optionalIntEnv('RAKKO_LLM_CACHE_READ_MICROS_PER_1K')! }
      : {}),
  });
  const route: ProviderRouteSpec = {
    providerId: 'local-openai',
    protocol: 'openai-chat',
    baseUrl: process.env.RAKKO_LLM_BASE_URL,
    modelId: process.env.RAKKO_LLM_MODEL,
    ...(process.env.RAKKO_LLM_API_KEY ? { apiKey: process.env.RAKKO_LLM_API_KEY } : {}),
    ...pricing,
  };
  modelRoutes = {
    fast: [route],
    standard: [route],
    expert: [route],
    'vision-cua': [route],
  };
}

const daemon = await createSoloDaemon({
  port,
  dataDir,
  ...(modelRoutes ? { modelRoutes } : {}),
});

console.log(`[rakko:solo-daemon] Listening on ${daemon.baseUrl}`);
console.log(`[rakko:solo-daemon] Web App:   ${daemon.baseUrl}/?token=${daemon.localAccessToken}`);
console.log(`[rakko:solo-daemon] AppSandbox:${daemon.sandboxOrigin}`);
console.log(`[rakko:solo-daemon] Healthz:   ${daemon.baseUrl}/healthz`);
console.log(`[rakko:solo-daemon] WebSocket: ${daemon.wsUrl}`);
console.log(`[rakko:solo-daemon] TokenFile: ${path.join(dataDir, 'local_access_token')}`);
console.log(`[rakko:solo-daemon] Token:     ${daemon.localAccessToken}`);
console.log(
  `[rakko:solo-daemon] LLM Route: ${modelRoutes ? `${process.env.RAKKO_LLM_MODEL} @ ${process.env.RAKKO_LLM_BASE_URL}` : 'not configured (.env.local)'}`,
);

const shutdown = async () => {
  await daemon.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
