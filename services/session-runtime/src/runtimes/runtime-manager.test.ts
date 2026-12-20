import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiRuntimeVersionManager } from './runtime-manager.js';

const tmpDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-pi-rt-'));
  tmpDirs.push(dir);
  return dir;
}

function seedFakePiVersion(baseDir: string, version: string): string {
  const cliPath = path.join(
    baseDir,
    version,
    'node_modules',
    '@earendil-works',
    'pi-coding-agent',
    'dist',
    'bundle',
    'cli.js',
  );
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, `// fake pi ${version}\n`, 'utf8');
  return cliPath;
}

function writeManifest(manifestPath: string, version: string): void {
  const manifest = {
    runtime: 'pi',
    package: '@earendil-works/pi-coding-agent',
    version,
    previousVersion: null,
    channel: 'stable',
    license: 'MIT',
    cliEntry: 'dist/bundle/cli.js',
    minNodeVersion: '22.19.0',
    bridgeProtocolVersion: 1,
    verifiedAt: '2026-12-20T00:00:00Z',
    dist: {
      tarball: `https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${version}.tgz`,
      integrity: 'sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg==',
    },
  };
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PiRuntimeVersionManager', () => {
  it('resolves bundled version by default and switches/rolls back atomically', () => {
    const root = createTempDir();
    const manifestPath = path.join(root, 'tools', 'runtimes', 'pi', 'manifest.json');
    const bundledVersionsRoot = path.join(root, '.runtime-cache', 'pi');
    const userRuntimeRoot = path.join(root, 'data', 'runtimes', 'pi');

    writeManifest(manifestPath, '1.10.0');
    const bundledCli = seedFakePiVersion(bundledVersionsRoot, '1.10.0');
    const managedCli = seedFakePiVersion(path.join(userRuntimeRoot, 'versions'), '1.11.0');

    const manager = new PiRuntimeVersionManager({
      bundledManifestPath: manifestPath,
      bundledVersionsRoot,
      userRuntimeRoot,
    });

    // 1) Default resolves to bundled
    const defaultRes = manager.resolve();
    expect(defaultRes.source).toBe('bundled');
    expect(defaultRes.version).toBe('1.10.0');
    expect(defaultRes.cliPath).toBe(bundledCli);

    // 2) Switch active managed version to 1.11.0
    const ptr = manager.setActiveManagedVersion('1.11.0');
    expect(ptr.mode).toBe('managed');
    expect(ptr.activeVersion).toBe('1.11.0');
    expect(ptr.previousVersion).toBe('1.10.0');

    const managedRes = manager.resolve();
    expect(managedRes.source).toBe('managed');
    expect(managedRes.version).toBe('1.11.0');
    expect(managedRes.cliPath).toBe(managedCli);

    // 3) Explicit session pin overrides current.json
    const pinnedRes = manager.resolve({ sessionPinnedVersion: '1.10.0' });
    expect(pinnedRes.source).toBe('session_pin');
    expect(pinnedRes.version).toBe('1.10.0');
    expect(pinnedRes.cliPath).toBe(bundledCli);

    // 4) Rollback returns to bundled 1.10.0 cleanly
    const rolled = manager.rollback();
    expect(rolled.mode).toBe('bundled');
    expect(manager.resolve().version).toBe('1.10.0');
    expect(manager.listInstalledVersions()).toHaveLength(2);
  });

  it('rejects path traversal in sessionId and version identifiers', () => {
    const root = createTempDir();
    const manifestPath = path.join(root, 'manifest.json');
    writeManifest(manifestPath, '1.10.0');

    const manager = new PiRuntimeVersionManager({
      bundledManifestPath: manifestPath,
      bundledVersionsRoot: path.join(root, 'cache'),
      userRuntimeRoot: path.join(root, 'user'),
    });

    expect(() => manager.getAgentHomeDir('../escape')).toThrow(/Invalid sessionId/);
    expect(() => manager.resolve({ sessionPinnedVersion: '../../etc' })).toThrow(/Invalid Pi runtime version/);
  });
});
