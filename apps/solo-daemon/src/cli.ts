import path from 'node:path';
import { createSoloDaemon } from './daemon.js';

const port = Number(process.env.RAKKO_PORT ?? 3741);
const dataDir = path.resolve(process.env.RAKKO_DATA_DIR ?? path.join(process.cwd(), '.rakko-data'));

const daemon = await createSoloDaemon({ port, dataDir });

console.log(`[rakko:solo-daemon] Listening on ${daemon.baseUrl}`);
console.log(`[rakko:solo-daemon] Healthz:   ${daemon.baseUrl}/healthz`);
console.log(`[rakko:solo-daemon] WebSocket: ${daemon.wsUrl}`);
console.log(`[rakko:solo-daemon] TokenFile: ${path.join(dataDir, 'local_access_token')}`);
console.log(`[rakko:solo-daemon] Token:     ${daemon.localAccessToken}`);

const shutdown = async () => {
  await daemon.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
