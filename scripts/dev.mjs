#!/usr/bin/env node
/**
 * One-command local dev launcher: starts Solo Daemon (3741/3742) + Vite Web UI (5173)
 * and prints the ready-to-open tokenized 5173 URL. Zero external dependencies.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DAEMON_CLI = path.join(REPO_ROOT, 'apps', 'solo-daemon', 'dist', 'cli.js');
const VITE_BIN = path.join(REPO_ROOT, 'apps', 'web', 'node_modules', 'vite', 'bin', 'vite.js');
const WEB_PORT = process.env.RAKKO_WEB_PORT || '5173';
const shouldBuild = process.argv.includes('--build') || !fs.existsSync(DAEMON_CLI);

if (shouldBuild) {
  console.log('[dev] Building workspace TypeScript packages (tsc -b)...');
  const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin, '-b'], { cwd: REPO_ROOT, stdio: 'inherit' });
}

function killTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Already exited
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited
  }
}

function prefixStream(stream, prefix, onLine) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      console.log(`${prefix} ${line}`);
      onLine?.(line);
    }
  });
}

const children = [];
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    killTree(child.pid);
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const daemon = spawn(process.execPath, [DAEMON_CLI], {
  cwd: REPO_ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
children.push(daemon);

prefixStream(daemon.stdout, '[daemon]', (line) => {
  const m = line.match(/Token:\s+(rk_local_\S+)/);
  if (m) {
    console.log(`\n[dev] Open Web UI: http://127.0.0.1:${WEB_PORT}/?token=${m[1]}\n`);
  }
});
prefixStream(daemon.stderr, '[daemon]');

const web = spawn(
  process.execPath,
  [VITE_BIN, path.join(REPO_ROOT, 'apps', 'web'), '--host', '127.0.0.1', '--port', WEB_PORT, '--strictPort'],
  {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  },
);
children.push(web);

prefixStream(web.stdout, '[web]');
prefixStream(web.stderr, '[web]');

daemon.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`[dev] Solo Daemon exited (code ${code ?? 'null'}), stopping dev servers.`);
    shutdown(code ?? 1);
  }
});
web.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`[dev] Vite exited (code ${code ?? 'null'}), stopping dev servers.`);
    shutdown(code ?? 1);
  }
});
