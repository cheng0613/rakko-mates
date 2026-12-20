#!/usr/bin/env node
/**
 * Managed Pi Runtime Version Updater (Fail-Closed)
 * Analogous to Cindy's tools/pi/update.mjs:
 *  - Queries npm registry for latest or explicit --version
 *  - Validates permissive license + SRI sha512 integrity + transitive license audit
 *  - Supports --check (read-only) and --dry-run (verify without writing manifest.json)
 *  - Records previousVersion for one-click rollback
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MANIFEST_PATH, ensurePiRuntime, loadPiManifest } from './ensure.mjs';

const FORBIDDEN_LICENSE_RE = /\b(?:AGPL|SSPL|GPL)(?:-[0-9.]+)?\b/i;

function parseArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    version: 'latest',
    manifestPath: DEFAULT_MANIFEST_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (a === '--manifest' && argv[i + 1]) opts.manifestPath = argv[++i];
  }
  return opts;
}

async function fetchNpmPackageMeta(pkgName, versionOrTag) {
  const encodedPkg = pkgName.replace('/', '%2F');
  const url = `https://registry.npmjs.org/${encodedPkg}/${encodeURIComponent(versionOrTag)}`;
  const resp = await fetch(url, { headers: { accept: 'application/json' } });
  if (!resp.ok) {
    throw new Error(`[runtimes:pi:update] Registry lookup failed (${resp.status}) for ${pkgName}@${versionOrTag}`);
  }
  return await resp.json();
}

function assertPermissiveLicense(license) {
  const licStr = typeof license === 'string' ? license : JSON.stringify(license ?? 'UNKNOWN');
  const stripped = licStr.replace(/\bLGPL(?:-[0-9.]+)?\b/gi, '');
  if (FORBIDDEN_LICENSE_RE.test(stripped)) {
    throw new Error(`[runtimes:pi:update] Refusing update: forbidden license "${licStr}"`);
  }
  return licStr;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const current = loadPiManifest(opts.manifestPath);

  console.log(
    `[runtimes:pi:update] Current pin: ${current.package}@${current.version} (querying "${opts.version}") ...`,
  );

  const meta = await fetchNpmPackageMeta(current.package, opts.version);
  const targetVersion = meta.version;
  const license = assertPermissiveLicense(meta.license);
  const tarball = meta.dist?.tarball;
  const integrity = meta.dist?.integrity;

  if (!targetVersion || !tarball || !integrity || !integrity.startsWith('sha512-')) {
    throw new Error(
      `[runtimes:pi:update] Registry metadata incomplete or missing sha512 integrity for ${current.package}@${opts.version}`,
    );
  }

  const minNodeVersion = String(meta.engines?.node ?? current.minNodeVersion).replace(/^[>=^~\s]+/, '');
  const cliEntry =
    typeof meta.bin === 'string'
      ? meta.bin
      : meta.bin && typeof meta.bin.pi === 'string'
        ? meta.bin.pi
        : current.cliEntry;

  if (opts.check) {
    const upToDate = targetVersion === current.version && integrity === current.dist.integrity;
    console.log(
      JSON.stringify(
        {
          package: current.package,
          currentVersion: current.version,
          targetVersion,
          upToDate,
          license,
          integrityMatch: integrity === current.dist.integrity,
        },
        null,
        2,
      ),
    );
    return;
  }

  const candidateManifest = {
    ...current,
    version: targetVersion,
    previousVersion: targetVersion === current.version ? current.previousVersion : current.version,
    license,
    cliEntry,
    minNodeVersion,
    verifiedAt: new Date().toISOString(),
    dist: {
      tarball,
      integrity,
    },
  };

  // Download, SHA-512 verify, install isolated copy, and audit transitive licenses before updating pin
  const ensured = await ensurePiRuntime({ manifest: candidateManifest });
  console.log(`[runtimes:pi:update] Candidate ${targetVersion} verified (${ensured.status}) at ${ensured.installRoot}`);

  if (opts.dryRun) {
    console.log('[runtimes:pi:update] --dry-run enabled; manifest.json was NOT modified.');
    return;
  }

  const tmpPath = `${opts.manifestPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(candidateManifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, opts.manifestPath);

  console.log(
    `[runtimes:pi:update] Updated ${path.relative(process.cwd(), opts.manifestPath)} -> ${current.version} => ${targetVersion}`,
  );
  console.log('[runtimes:pi:update] Next step: run "pnpm runtimes:gate:pi" to verify full RPC & policy compatibility.');
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
