#!/usr/bin/env node
/**
 * Managed Pi Runtime Installer & Fail-Closed Integrity Verifier
 * Analogous to Cindy's managed vendor ensure step:
 *  - Reads tools/runtimes/pi/manifest.json
 *  - Downloads tarball & verifies SRI sha512 integrity (fail-closed)
 *  - Installs into isolated .runtime-cache/pi/<version>/ without polluting root node_modules
 *  - Audits all transitive dependency licenses (0 AGPL/GPL/SSPL) before promoting
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditDirectoryLicenses } from '../../../scripts/check-licenses.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
export const DEFAULT_MANIFEST_PATH = path.join(THIS_DIR, 'manifest.json');
export const DEFAULT_CACHE_ROOT = path.join(REPO_ROOT, '.runtime-cache', 'pi');

function parseSemver(v) {
  const clean = String(v).replace(/^[>=^~\s]+/, '').split('-')[0];
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function assertNodeVersion(minNodeVersion) {
  const cur = parseSemver(process.versions.node);
  const req = parseSemver(minNodeVersion);
  for (let i = 0; i < 3; i++) {
    if (cur[i] > req[i]) return;
    if (cur[i] < req[i]) {
      throw new Error(
        `[runtimes:pi] Node.js >= ${minNodeVersion} required for Pi runtime; found v${process.versions.node}.`,
      );
    }
  }
}

export function computeSriSha512(buffer) {
  return `sha512-${crypto.createHash('sha512').update(buffer).digest('base64')}`;
}

export function loadPiManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(raw);
  const required = ['runtime', 'package', 'version', 'cliEntry', 'minNodeVersion', 'dist'];
  for (const k of required) {
    if (!manifest[k]) throw new Error(`[runtimes:pi] Invalid manifest: missing "${k}"`);
  }
  if (!manifest.dist.tarball || !manifest.dist.integrity) {
    throw new Error('[runtimes:pi] Invalid manifest: dist.tarball and dist.integrity are required');
  }
  return manifest;
}

export async function ensurePiRuntime(options = {}) {
  const manifest = options.manifest ?? loadPiManifest(options.manifestPath ?? DEFAULT_MANIFEST_PATH);
  const cacheRoot = path.resolve(options.cacheRoot ?? DEFAULT_CACHE_ROOT);
  const force = Boolean(options.force);

  assertNodeVersion(manifest.minNodeVersion);

  const targetDir = path.join(cacheRoot, manifest.version);
  const cliPath = path.join(targetDir, 'node_modules', manifest.package, manifest.cliEntry);
  const markerPath = path.join(targetDir, '.verified.json');

  if (!force && fs.existsSync(markerPath) && fs.existsSync(cliPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (
        marker.version === manifest.version &&
        marker.integrity === manifest.dist.integrity &&
        marker.package === manifest.package
      ) {
        return {
          status: 'cached',
          version: manifest.version,
          installRoot: targetDir,
          cliPath,
          integrity: manifest.dist.integrity,
        };
      }
    } catch {
      // Corrupt marker -> reinstall cleanly
    }
  }

  fs.mkdirSync(cacheRoot, { recursive: true });
  console.log(`[runtimes:pi] Downloading ${manifest.package}@${manifest.version} ...`);
  const resp = await fetch(manifest.dist.tarball);
  if (!resp.ok) {
    throw new Error(`[runtimes:pi] Failed to download tarball (${resp.status} ${resp.statusText}): ${manifest.dist.tarball}`);
  }
  const tarballBuf = Buffer.from(await resp.arrayBuffer());

  // Fail-closed SRI SHA-512 verification
  const actualIntegrity = computeSriSha512(tarballBuf);
  if (actualIntegrity !== manifest.dist.integrity) {
    throw new Error(
      `[runtimes:pi] INTEGRITY MISMATCH (fail-closed)!\n  Expected: ${manifest.dist.integrity}\n  Actual:   ${actualIntegrity}`,
    );
  }
  console.log(`[runtimes:pi] Verified SHA-512 integrity (${tarballBuf.length} bytes).`);

  const stagingDir = path.join(cacheRoot, `.staging-${manifest.version}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const tgzName = 'pi-coding-agent.tgz';
    const tgzPath = path.join(stagingDir, tgzName);
    fs.writeFileSync(tgzPath, tarballBuf);

    const isolatedPkg = {
      name: `rakko-managed-pi-${manifest.version.replace(/[^0-9A-Za-z-]/g, '-')}`,
      private: true,
      type: 'module',
      dependencies: {
        [manifest.package]: `file:./${tgzName}`,
      },
    };
    fs.writeFileSync(path.join(stagingDir, 'package.json'), `${JSON.stringify(isolatedPkg, null, 2)}\n`, 'utf8');
    // Use nodeLinker: hoisted so the installed runtime directory has zero Windows NTFS junctions
    // and remains 100% relocatable across atomic rename and release packaging.
    fs.writeFileSync(
      path.join(stagingDir, 'pnpm-workspace.yaml'),
      'packages: []\nnodeLinker: hoisted\nallowBuilds:\n  protobufjs: true\n  esbuild: true\n',
      'utf8',
    );

    console.log(`[runtimes:pi] Installing isolated runtime into staging directory ...`);
    const installEnv = {
      ...process.env,
      npm_config_manage_package_manager_versions: 'false',
    };
    const proc =
      process.platform === 'win32'
        ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm install --prod --prefer-offline'], {
            cwd: stagingDir,
            env: installEnv,
            stdio: 'pipe',
            encoding: 'utf8',
          })
        : spawnSync('pnpm', ['install', '--prod', '--prefer-offline'], {
            cwd: stagingDir,
            env: installEnv,
            stdio: 'pipe',
            encoding: 'utf8',
          });

    if (proc.status !== 0) {
      throw new Error(
        `[runtimes:pi] pnpm install failed (exit ${proc.status}):\n${proc.stdout ?? ''}\n${proc.stderr ?? ''}`,
      );
    }

    const stagedCli = path.join(stagingDir, 'node_modules', manifest.package, manifest.cliEntry);
    if (!fs.existsSync(stagedCli)) {
      throw new Error(`[runtimes:pi] Expected CLI entry missing after install: ${stagedCli}`);
    }

    // Audit transitive dependency licenses before promotion (SEC-07)
    const { summary, hits } = auditDirectoryLicenses(stagingDir);
    if (summary.total === 0) {
      throw new Error('[runtimes:pi] License audit scanned 0 packages — refusing to promote unverified runtime.');
    }
    if (hits.length > 0) {
      throw new Error(
        `[runtimes:pi] License audit FAILED (AGPL/GPL/SSPL detected in Pi dependency tree):\n  - ${hits.join('\n  - ')}`,
      );
    }
    console.log(`[runtimes:pi] License audit passed (${summary.total} packages, 0 AGPL/GPL/SSPL).`);

    // Remove local tarball copy to keep cache lean, write verification marker
    fs.rmSync(tgzPath, { force: true });
    const marker = {
      runtime: manifest.runtime,
      package: manifest.package,
      version: manifest.version,
      integrity: manifest.dist.integrity,
      cliEntry: manifest.cliEntry,
      licenseSummary: summary.byLicense,
      verifiedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(stagingDir, '.verified.json'), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');

    // Promote atomically (clean existing target first if forced/corrupt)
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.renameSync(stagingDir, targetDir);

    // Post-promotion sanity check (catches broken symlinks/junctions on Windows)
    if (!fs.existsSync(cliPath)) {
      throw new Error(`[runtimes:pi] Relocated CLI entry unreachable after promotion: ${cliPath}`);
    }

    return {
      status: 'installed',
      version: manifest.version,
      installRoot: targetDir,
      cliPath,
      integrity: manifest.dist.integrity,
    };
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

function parseCliArgs(argv) {
  const args = { force: false, manifestPath: DEFAULT_MANIFEST_PATH, cacheRoot: DEFAULT_CACHE_ROOT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--manifest' && argv[i + 1]) args.manifestPath = argv[++i];
    else if (argv[i] === '--cache-root' && argv[i + 1]) args.cacheRoot = argv[++i];
  }
  return args;
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url))) {
  const opts = parseCliArgs(process.argv.slice(2));
  try {
    const res = await ensurePiRuntime(opts);
    console.log(
      `[runtimes:pi] Ready (${res.status}): pi@${res.version}\n  CLI: ${res.cliPath}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
