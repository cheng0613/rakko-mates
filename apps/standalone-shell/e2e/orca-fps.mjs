#!/usr/bin/env node
/**
 * Optional Stage B3-02 E2E Frame-Rate Verification (UX-02: 4 Workers >= 55 FPS).
 * Dynamically loads `playwright-core` (not a workspace dependency); skips gracefully in zero-browser CI.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const ORCA_DIST_DIR = path.join(REPO_ROOT, 'apps', 'standalone-shell', 'dist', 'orca');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function findSystemChrome() {
  if (process.env.RAKKO_CUA_CHROME_PATH && fs.existsSync(process.env.RAKKO_CUA_CHROME_PATH)) {
    return process.env.RAKKO_CUA_CHROME_PATH;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  return candidates.find((p) => fs.existsSync(p));
}

function buildMockWorkers() {
  const now = new Date().toISOString();
  return [1, 2, 3, 4].map((idx) => ({
    id: `owk_e2e_${idx}`,
    teamId: 'otm_e2e_01',
    sessionId: `ses_e2e_w${idx}`,
    label: `worker-${idx}`,
    role: ['architect', 'backend', 'frontend', 'qa'][idx - 1],
    status: 'running',
    harness: 'pi',
    modelGroup: 'default',
    permissionMode: 'auto',
    worktreeMode: 'shared',
    executionNodeId: 'nod_local',
    dispatchEpoch: 1,
    createdAt: now,
    updatedAt: now,
  }));
}

function startStaticAndMockServer(distDir) {
  const now = new Date().toISOString();
  const mockTeam = {
    id: 'otm_e2e_01',
    leadSessionId: 'ses_e2e_lead',
    title: 'Standalone 4-Worker FPS Gate',
    workingDir: '.',
    status: 'active',
    defaultPermissionMode: 'auto',
    createdAt: now,
    updatedAt: now,
  };
  const mockWorkers = buildMockWorkers();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname.startsWith('/internal/rpc/orca-coordinator/')) {
      const rpcMethod = url.pathname.split('/').pop();
      let result = [];
      if (rpcMethod === 'listTeams') result = [mockTeam];
      else if (rpcMethod === 'listWorkers') result = mockWorkers;
      else if (rpcMethod === 'listSavedTeams') result = [];
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, result }));
      return;
    }

    const reqPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const fullPath = path.resolve(distDir, reqPath);
    if (!fullPath.startsWith(distDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  let playwright;
  try {
    playwright = await import('playwright-core');
  } catch {
    console.log('[e2e:standalone] SKIP: optional runtime "playwright-core" is not installed (install to run real Chromium UX-02 FPS gate).');
    process.exit(0);
  }

  if (!fs.existsSync(path.join(ORCA_DIST_DIR, 'index.html'))) {
    console.error('[e2e:standalone] Missing dist/orca bundle. Run `pnpm standalone:build orca` first.');
    process.exit(1);
  }

  const executablePath = findSystemChrome();
  const server = await startStaticAndMockServer(ORCA_DIST_DIR);
  let browser;
  try {
    browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    const url = `${server.baseUrl}/?serviceUrl=${encodeURIComponent(server.baseUrl)}`;
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('.rk-standalone-shell[data-standalone-module="orca"]', { timeout: 10_000 });

    const metrics = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const timestamps = [];
          function step(ts) {
            timestamps.push(ts);
            if (timestamps.length >= 60) {
              const elapsedMs = timestamps[timestamps.length - 1] - timestamps[0];
              const fps = elapsedMs > 0 ? ((timestamps.length - 1) * 1000) / elapsedMs : 60;
              resolve({ frames: timestamps.length, elapsedMs, fps });
              return;
            }
            requestAnimationFrame(step);
          }
          requestAnimationFrame(step);
        }),
    );

    if (errors.length > 0) {
      throw new Error(`Page errors during standalone Orca render: ${errors.join('; ')}`);
    }
    console.log(
      `[e2e:standalone] Orca standalone 4-worker render sampled ${metrics.frames} frames in ${metrics.elapsedMs.toFixed(1)}ms -> ${metrics.fps.toFixed(1)} FPS`,
    );
    if (metrics.fps < 55) {
      throw new Error(`UX-02 FPS gate failed: ${metrics.fps.toFixed(1)} FPS < 55 FPS`);
    }
    console.log('[e2e:standalone] OK — UX-02 (>= 55 FPS) passed.');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Executable doesn't exist|Failed to launch/i.test(msg)) {
      console.log(`[e2e:standalone] SKIP: No Chromium executable available (${msg}).`);
      process.exit(0);
    }
    console.error(`[e2e:standalone] FAILED: ${msg}`);
    process.exit(1);
  } finally {
    await browser?.close();
    await server.close();
  }
}

await main();
