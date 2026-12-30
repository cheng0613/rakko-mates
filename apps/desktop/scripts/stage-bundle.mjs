#!/usr/bin/env node
/**
 * Stages a self-contained rakko-runtime bundle inside apps/desktop/stage/
 * ready for electron-builder Windows (NSIS/Portable) and macOS (DMG/ZIP) packaging.
 */
import fs from 'node:fs';
import path from 'node:path';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const STAGE_DIR = path.join(DESKTOP_DIR, 'stage');

function copyDirIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
  return true;
}

fs.rmSync(STAGE_DIR, { recursive: true, force: true });
fs.mkdirSync(STAGE_DIR, { recursive: true });

const webDist = path.join(REPO_ROOT, 'apps', 'web', 'dist');
const daemonDist = path.join(REPO_ROOT, 'apps', 'solo-daemon', 'dist');
if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  console.error('[desktop:stage] Missing apps/web/dist/index.html — run pnpm --filter @rakko/web build first.');
  process.exit(1);
}
if (!fs.existsSync(path.join(daemonDist, 'cli.js'))) {
  console.error('[desktop:stage] Missing apps/solo-daemon/dist/cli.js — run pnpm exec tsc -b first.');
  process.exit(1);
}

copyDirIfExists(webDist, path.join(STAGE_DIR, 'apps', 'web', 'dist'));
copyDirIfExists(daemonDist, path.join(STAGE_DIR, 'apps', 'solo-daemon', 'dist'));
copyDirIfExists(path.join(REPO_ROOT, 'tools', 'runtimes', 'pi'), path.join(STAGE_DIR, 'tools', 'runtimes', 'pi'));
copyDirIfExists(path.join(REPO_ROOT, '.runtime-cache', 'pi'), path.join(STAGE_DIR, '.runtime-cache', 'pi'));

for (const group of ['packages', 'services']) {
  const groupRoot = path.join(REPO_ROOT, group);
  if (!fs.existsSync(groupRoot)) continue;
  for (const entry of fs.readdirSync(groupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(groupRoot, entry.name);
    const dstDir = path.join(STAGE_DIR, group, entry.name);
    const pkgJson = path.join(pkgDir, 'package.json');
    if (fs.existsSync(pkgJson)) {
      fs.mkdirSync(dstDir, { recursive: true });
      fs.copyFileSync(pkgJson, path.join(dstDir, 'package.json'));
    }
    copyDirIfExists(path.join(pkgDir, 'dist'), path.join(dstDir, 'dist'));
  }
}

const daemonPkg = path.join(REPO_ROOT, 'apps', 'solo-daemon', 'package.json');
fs.copyFileSync(daemonPkg, path.join(STAGE_DIR, 'apps', 'solo-daemon', 'package.json'));

const manifest = {
  stagedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  hasWebDist: fs.existsSync(path.join(STAGE_DIR, 'apps', 'web', 'dist', 'index.html')),
  hasDaemonCli: fs.existsSync(path.join(STAGE_DIR, 'apps', 'solo-daemon', 'dist', 'cli.js')),
  hasManagedPiCache: fs.existsSync(path.join(STAGE_DIR, '.runtime-cache', 'pi')),
};
fs.writeFileSync(path.join(STAGE_DIR, 'stage-manifest.json'), JSON.stringify(manifest, null, 2));
console.log('[desktop:stage] Staged desktop runtime bundle:', JSON.stringify(manifest));
