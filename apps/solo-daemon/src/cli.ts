import fs from 'node:fs';
import path from 'node:path';
import { resolveModelPricing, type ProviderRouteSpec, type SemanticModelGroup } from '@rakko/service-model-gateway';
import { createSoloDaemon } from './daemon.js';
import { runSoloBackup, runSoloDoctor, runSoloRestore } from './ops-cli.js';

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

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

const cliArgs = process.argv.slice(2);
const subcmd = cliArgs[0] && !cliArgs[0].startsWith('-') ? cliArgs[0] : 'serve';
const dataDir = path.resolve(
  readFlag(cliArgs, '--data-dir') ?? process.env.RAKKO_DATA_DIR ?? path.join(process.cwd(), '.rakko-data'),
);
const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');

if (subcmd === 'backup') {
  const outPath = readFlag(cliArgs, '--out');
  const res = runSoloBackup({ dataDir, ...(outPath ? { outPath } : {}) });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (subcmd === 'restore') {
  const backupPath = cliArgs[1] && !cliArgs[1].startsWith('-') ? cliArgs[1] : readFlag(cliArgs, '--from');
  if (!backupPath) {
    console.error('Usage: rakko restore <backup-sqlite-path> [--data-dir <dir>]');
    process.exit(1);
  }
  const res = runSoloRestore({ dataDir, backupPath });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (subcmd === 'doctor') {
  const bundleFlagIdx = cliArgs.indexOf('--bundle');
  let bundlePath: string | undefined;
  if (bundleFlagIdx >= 0) {
    const next = cliArgs[bundleFlagIdx + 1];
    bundlePath =
      next && !next.startsWith('-')
        ? next
        : path.join(dataDir, `doctor-bundle-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  }
  const res = runSoloDoctor({ dataDir, repoRoot, ...(bundlePath ? { bundlePath } : {}) });
  for (const c of res.checks) {
    console.log(`[${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}`);
  }
  if (res.bundlePath) {
    console.log(`[rakko:doctor] Redacted diagnostic bundle written to: ${res.bundlePath}`);
  }
  process.exit(res.healthy ? 0 : 1);
}

const port = Number(process.env.RAKKO_PORT ?? 3741);
const sandboxPort = optionalIntEnv('RAKKO_SANDBOX_PORT');
const envAccessToken = process.env.RAKKO_LOCAL_ACCESS_TOKEN?.trim() || undefined;
const webDistDir = process.env.RAKKO_WEB_DIST_DIR?.trim() || undefined;
const silentTokenLog = process.env.RAKKO_SILENT_TOKEN_LOG === '1';
const allowedOrigins = (process.env.RAKKO_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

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
  ...(sandboxPort !== undefined ? { sandboxPort } : {}),
  ...(envAccessToken ? { localAccessToken: envAccessToken } : {}),
  ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
  ...(webDistDir ? { webDistDir } : {}),
  ...(modelRoutes ? { modelRoutes } : {}),
});

console.log(
  `[rakko:solo-daemon:ready] ${JSON.stringify({
    port: daemon.port,
    sandboxPort: daemon.sandboxPort,
    baseUrl: daemon.baseUrl,
    wsUrl: daemon.wsUrl,
    sandboxOrigin: daemon.sandboxOrigin,
  })}`,
);
console.log(`[rakko:solo-daemon] Listening on ${daemon.baseUrl}`);
if (!silentTokenLog) {
  console.log(`[rakko:solo-daemon] Web App:   ${daemon.baseUrl}/?token=${daemon.localAccessToken}`);
} else {
  console.log(`[rakko:solo-daemon] Web App:   ${daemon.baseUrl}/ (token managed by OS vault)`);
}
console.log(`[rakko:solo-daemon] AppSandbox:${daemon.sandboxOrigin}`);
console.log(`[rakko:solo-daemon] Healthz:   ${daemon.baseUrl}/healthz`);
console.log(`[rakko:solo-daemon] WebSocket: ${daemon.wsUrl}`);
if (!silentTokenLog) {
  console.log(`[rakko:solo-daemon] TokenFile: ${path.join(dataDir, 'local_access_token')}`);
  console.log(`[rakko:solo-daemon] Token:     ${daemon.localAccessToken}`);
}
console.log(
  `[rakko:solo-daemon] LLM Route: ${modelRoutes ? `${process.env.RAKKO_LLM_MODEL} @ ${process.env.RAKKO_LLM_BASE_URL}` : 'not configured (.env.local)'}`,
);

const shutdown = async () => {
  await daemon.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
