#!/usr/bin/env node
/**
 * License Compliance Gate (M0-02 · SEC-07)
 * Hard-blocks AGPL, GPL (excluding LGPL), SSPL, and forbidden cua-perception
 * across both workspace node_modules and managed .runtime-cache installs.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FORBIDDEN_LICENSE_RE = /\b(?:AGPL|SSPL|GPL)(?:-[0-9.]+)?\b/i;

function scanNodeModules(nmDir, summary, hits) {
  if (!fs.existsSync(nmDir)) return;

  const pnpmStore = path.join(nmDir, '.pnpm');
  if (fs.existsSync(pnpmStore)) {
    let foundPnpmPackages = false;
    for (const entry of fs.readdirSync(pnpmStore)) {
      const innerNm = path.join(pnpmStore, entry, 'node_modules');
      if (fs.existsSync(innerNm)) {
        foundPnpmPackages = true;
        scanFlatNodeModules(innerNm, summary, hits, false);
      }
    }
    if (foundPnpmPackages) return;
  }

  scanFlatNodeModules(nmDir, summary, hits, true);
}

function scanFlatNodeModules(nmDir, summary, hits, recurseNested = false) {
  for (const entry of fs.readdirSync(nmDir)) {
    if (entry.startsWith('.')) continue;
    const full = path.join(nmDir, entry);
    let dirs = [];
    if (entry.startsWith('@')) {
      try {
        dirs = fs.readdirSync(full).map((sub) => path.join(full, sub));
      } catch {
        continue;
      }
    } else {
      dirs = [full];
    }

    for (const pkgDir of dirs) {
      const pkgJsonPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        const name = pkg.name || path.basename(pkgDir);
        const version = pkg.version || '0.0.0';
        const lic =
          typeof pkg.license === 'string'
            ? pkg.license
            : pkg.license && typeof pkg.license.type === 'string'
              ? pkg.license.type
              : JSON.stringify(pkg.license || 'UNKNOWN');

        summary.total += 1;
        summary.byLicense[lic] = (summary.byLicense[lic] || 0) + 1;

        if (name.toLowerCase().includes('cua-perception')) {
          hits.push(`${name}@${version} [FORBIDDEN_PACKAGE] (${lic})`);
          continue;
        }

        // Allow LGPL; hard-block GPL/AGPL/SSPL unless dual-licensed with permissive option
        const stripped = lic.replace(/\bLGPL(?:-[0-9.]+)?\b/gi, '');
        if (FORBIDDEN_LICENSE_RE.test(stripped)) {
          const hasPermissiveOr = /\bOR\b/i.test(stripped) && /\b(?:MIT|Apache-2\.0|BSD|ISC|0BSD)\b/i.test(stripped);
          if (!hasPermissiveOr) {
            hits.push(`${name}@${version} (${lic})`);
          }
        }
      } catch {
        // Ignore non-JSON package manifests in test fixtures
      }

      if (recurseNested) {
        const nestedNm = path.join(pkgDir, 'node_modules');
        if (fs.existsSync(nestedNm)) {
          scanFlatNodeModules(nestedNm, summary, hits, true);
        }
      }
    }
  }
}

export function auditDirectoryLicenses(rootDir) {
  const summary = { total: 0, byLicense: {} };
  const hits = [];
  scanNodeModules(path.join(rootDir, 'node_modules'), summary, hits);
  return { summary, hits };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll('\\', '/')}` || process.argv[1]?.endsWith('check-licenses.mjs')) {
  const summary = { total: 0, byLicense: {} };
  const hits = [];

  scanNodeModules(path.join(REPO_ROOT, 'node_modules'), summary, hits);

  const runtimeCacheRoot = path.join(REPO_ROOT, '.runtime-cache');
  if (fs.existsSync(runtimeCacheRoot)) {
    for (const runtime of fs.readdirSync(runtimeCacheRoot)) {
      const rtDir = path.join(runtimeCacheRoot, runtime);
      if (!fs.statSync(rtDir).isDirectory()) continue;
      for (const ver of fs.readdirSync(rtDir)) {
        const verDir = path.join(rtDir, ver);
        if (fs.statSync(verDir).isDirectory()) {
          scanNodeModules(path.join(verDir, 'node_modules'), summary, hits);
        }
      }
    }
  }

  if (hits.length > 0) {
    console.error(`\n[check:licenses] FAILED — forbidden copyleft/AGPL/GPL/SSPL dependency detected:\n`);
    for (const h of hits) console.error(`  - ${h}`);
    process.exit(1);
  }

  console.log(
    `[check:licenses] OK — audited ${summary.total} package instances (0 AGPL/GPL/SSPL). Breakdown:`,
    summary.byLicense,
  );
}
