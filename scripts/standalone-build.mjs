#!/usr/bin/env node
/**
 * Stage B3-02 Mechanical Standalone Packaging & Bundle Isolation Verifier (UX-08 / SVC-08).
 * Builds each standalone single-module shell via Vite and verifies zero foreign UI or apps/web bleed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SHELL_DIR = path.join(REPO_ROOT, 'apps', 'standalone-shell');

const MODULES = [
  {
    id: 'orca',
    expectedMarker: 'ui-orca',
    forbiddenMarkers: ['ui-app-hosting', 'ui-knowledge', 'ui-workflow', 'ui-settings-team'],
  },
  {
    id: 'app-hosting',
    expectedMarker: 'ui-app-hosting',
    forbiddenMarkers: ['ui-orca', 'ui-knowledge', 'ui-workflow', 'ui-settings-team'],
  },
  {
    id: 'knowledge',
    expectedMarker: 'ui-knowledge',
    forbiddenMarkers: ['ui-orca', 'ui-app-hosting', 'ui-workflow', 'ui-settings-team'],
  },
];

const FORBIDDEN_MONOLITH_MARKERS = ['ProjectQuickPanels', 'apps/web/src'];

const shellRequire = createRequire(path.join(SHELL_DIR, 'package.json'));
const vitePkgPath = shellRequire.resolve('vite/package.json');
const viteBin = path.join(path.dirname(vitePkgPath), 'bin', 'vite.js');

const requestedArg = process.argv[2]?.trim().toLowerCase();
const targetModules = requestedArg
  ? MODULES.filter((m) => m.id === requestedArg)
  : MODULES;

if (targetModules.length === 0) {
  console.error(`[standalone:build] Unknown module "${requestedArg}". Expected one of: ${MODULES.map((m) => m.id).join(', ')}`);
  process.exit(1);
}

const failures = [];

for (const mod of targetModules) {
  console.log(`[standalone:build] Building module "${mod.id}" ...`);
  execFileSync(process.execPath, [viteBin, 'build'], {
    cwd: SHELL_DIR,
    env: {
      ...process.env,
      RAKKO_STANDALONE_MODULE: mod.id,
    },
    stdio: 'pipe',
  });

  const outDir = path.join(SHELL_DIR, 'dist', mod.id);
  const indexHtml = path.join(outDir, 'index.html');
  const assetsDir = path.join(outDir, 'assets');

  if (!fs.existsSync(indexHtml) || !fs.existsSync(assetsDir)) {
    failures.push(`[${mod.id}] Missing index.html or assets/ in ${outDir}`);
    continue;
  }

  const jsFiles = fs
    .readdirSync(assetsDir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(assetsDir, f));

  if (jsFiles.length === 0) {
    failures.push(`[${mod.id}] No emitted JS bundle found in ${assetsDir}`);
    continue;
  }

  let totalBytes = 0;
  let combinedBundle = '';
  for (const jsFile of jsFiles) {
    const text = fs.readFileSync(jsFile, 'utf8');
    totalBytes += Buffer.byteLength(text, 'utf8');
    combinedBundle += `\n${text}`;
  }

  if (!combinedBundle.includes(mod.expectedMarker)) {
    failures.push(`[${mod.id}] Expected module marker "${mod.expectedMarker}" not found in bundle.`);
  }

  for (const forbidden of [...mod.forbiddenMarkers, ...FORBIDDEN_MONOLITH_MARKERS]) {
    if (combinedBundle.includes(forbidden)) {
      failures.push(`[${mod.id}] Forbidden foreign/monolith marker "${forbidden}" leaked into standalone bundle!`);
    }
  }

  console.log(
    `[standalone:build]   ${mod.id}: ${jsFiles.length} JS chunk(s), ${(totalBytes / 1024).toFixed(1)} KiB — isolation verified`,
  );
}

if (failures.length > 0) {
  console.error(`\n[standalone:build] FAILED with ${failures.length} violation(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`[standalone:build] OK — verified ${targetModules.length} isolated standalone bundle(s) (UX-08).`);
