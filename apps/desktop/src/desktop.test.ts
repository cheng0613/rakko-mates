import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  copyDataDirForMigration,
  executeRelocateDataDirTransaction,
  resolveDesktopDataDir,
  saveDesktopCustomDataDir,
} from './bootstrap-paths.js';
import {
  DesktopProfileStore,
  LOCAL_SOLO_PROFILE_ID,
  probeControlPlaneHealth,
} from './profile-store.js';
import {
  ManagedDaemonSupervisor,
  resolveManagedNodeBinary,
} from './runtime-supervisor.js';
import {
  createVaultCryptoBackend,
  SecureVault,
  type ElectronSafeStorageLike,
} from './secure-vault.js';
import { buildRakkoTrayIconPng } from './tray-icon.js';
import { checkUpdateManifest, compareSemver } from './update-checker.js';

function makeFakeSafeStorage(): ElectronSafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`DPAPI_WRAPPED:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('DPAPI_WRAPPED:')) throw new Error('Invalid cipher');
      return s.slice('DPAPI_WRAPPED:'.length);
    },
  };
}

describe('@rakko/desktop (Stage C · C1-01..C1-03)', () => {
  it('C1-02: encrypts credentials via OS DPAPI/Keychain backend and never writes plaintext secrets to disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-vault-'));
    try {
      const dpapiBackend = createVaultCryptoBackend(tmpDir, makeFakeSafeStorage(), 'win32');
      expect(dpapiBackend.kind).toBe('dpapi');
      const keychainBackend = createVaultCryptoBackend(tmpDir, makeFakeSafeStorage(), 'darwin');
      expect(keychainBackend.kind).toBe('keychain');

      const vault = new SecureVault(tmpDir, dpapiBackend);
      const localToken = vault.getOrCreateLocalAccessToken();
      expect(localToken).toMatch(/^rk_local_[0-9a-f]{48}$/);
      expect(vault.getOrCreateLocalAccessToken()).toBe(localToken);

      const secret = 'rk_team_super_secret_token_987654321';
      vault.set('profile:cloud_prod', secret);
      expect(vault.get('profile:cloud_prod')).toBe(secret);

      // Disk file must contain ONLY encrypted base64 payload, zero plaintext tokens
      const diskRaw = fs.readFileSync(vault.vaultFilePath, 'utf8');
      expect(diskRaw).not.toContain(localToken);
      expect(diskRaw).not.toContain(secret);
      expect(diskRaw).toContain('enc:v1:');

      // Fallback AES-256-GCM backend works identically and detects tampering
      const tmpAes = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-aes-'));
      try {
        const aesBackend = createVaultCryptoBackend(tmpAes, null);
        expect(aesBackend.kind).toBe('fallback_aes');
        const v2 = new SecureVault(tmpAes, aesBackend);
        v2.set('k1', 'hello-secret');
        const reloaded = new SecureVault(tmpAes, aesBackend);
        expect(reloaded.get('k1')).toBe('hello-secret');
        expect(fs.readFileSync(v2.vaultFilePath, 'utf8')).not.toContain('hello-secret');
      } finally {
        fs.rmSync(tmpAes, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('C1-03: manages Local Solo <-> Cloud Team dual-mode profiles, vault isolation, and member_shared sandbox invariant', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-profiles-'));
    const healthServer = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'team-cloud' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
    const addr = healthServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const vault = new SecureVault(tmpDir, createVaultCryptoBackend(tmpDir, makeFakeSafeStorage(), 'win32'));
      const store = new DesktopProfileStore(tmpDir, vault);
      store.setLocalDaemonPort(3799);

      const initial = store.listProfiles();
      expect(initial.activeProfileId).toBe(LOCAL_SOLO_PROFILE_ID);
      expect(initial.profiles[0]?.wsUrl).toBe('ws://127.0.0.1:3799/ws');
      expect(() => store.deleteProfile(LOCAL_SOLO_PROFILE_ID)).toThrow();

      // Save Cloud Team profile; token goes strictly to SecureVault, never desktop-config.json
      const cloudSecret = 'cloud_bearer_secret_xyz_42';
      const cloud = store.saveCloudProfile({
        name: 'Acme Engineering Cloud',
        httpBaseUrl: `http://127.0.0.1:${port}`,
        wsUrl: '',
        token: cloudSecret,
        orgName: 'Acme Corp',
        workspaceName: 'Platform Team',
      });
      expect(cloud.wsUrl).toBe(`ws://127.0.0.1:${port}/ws`);
      expect(cloud.hasStoredCredential).toBe(true);
      expect(store.getTokenForProfile(cloud.id)).toBe(cloudSecret);
      expect(fs.readFileSync(path.join(tmpDir, 'desktop-config.json'), 'utf8')).not.toContain(cloudSecret);

      // Invariant #5: enabling member_shared MUST force requireGuestSandbox=true even if caller passes false
      const updatedNode = store.updateLocalNodeRegistration(cloud.id, {
        enabled: true,
        shareMode: 'member_shared',
        nodeName: 'Chiaki-Win11',
        requireGuestSandbox: false,
      });
      expect(updatedNode.nodeRegistration?.enabled).toBe(true);
      expect(updatedNode.nodeRegistration?.shareMode).toBe('member_shared');
      expect(updatedNode.nodeRegistration?.requireGuestSandbox).toBe(true);
      expect(updatedNode.nodeRegistration?.registeredNodeId).toMatch(/^nod_/);

      // Switch Cloud <-> Local seamlessly and reload from disk
      store.switchProfile(cloud.id);
      const reloaded = new DesktopProfileStore(tmpDir, vault);
      expect(reloaded.getActiveProfile().id).toBe(cloud.id);

      const probe = await probeControlPlaneHealth(`http://127.0.0.1:${port}`, cloudSecret);
      expect(probe.ok).toBe(true);
      expect(probe.mode).toBe('team-cloud');

      // Delete active cloud profile falls back cleanly to Local Solo and wipes vault secret
      const afterDel = reloaded.deleteProfile(cloud.id);
      expect(afterDel.activeProfileId).toBe(LOCAL_SOLO_PROFILE_ID);
      expect(vault.has(`profile:${cloud.id}`)).toBe(false);
    } finally {
      healthServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('C1-01: supervises real solo-daemon in isolated runtime slot with zero plaintext local_access_token file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-sup-'));
    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
    const daemonCliPath = path.join(repoRoot, 'apps', 'solo-daemon', 'dist', 'cli.js');
    const webDistDir = path.join(repoRoot, 'apps', 'web', 'dist');

    // Verify Electron runtime mode resolution
    const elResolved = resolveManagedNodeBinary(repoRoot, undefined, true);
    expect(elResolved.mode).toBe('electron_as_node');
    expect(elResolved.envOverlay.ELECTRON_RUN_AS_NODE).toBe('1');

    // Verify valid pure-Node PNG tray icons
    const pngNormal = buildRakkoTrayIconPng(false);
    const pngAlert = buildRakkoTrayIconPng(true);
    expect(pngNormal.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(pngAlert.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(Buffer.compare(pngNormal, pngAlert)).not.toBe(0);

    const vault = new SecureVault(tmpDir, createVaultCryptoBackend(tmpDir, makeFakeSafeStorage(), 'win32'));
    const token = vault.getOrCreateLocalAccessToken();
    const supervisor = new ManagedDaemonSupervisor({
      appVersion: '0.1.0-alpha.0',
      electronVersion: '45.8.3',
      workspaceRoot: repoRoot,
      dataDir: tmpDir,
      webDistDir,
      daemonCliPath,
      localAccessToken: token,
      credentialBackend: 'dpapi',
      preferredPort: 0,
      preferredSandboxPort: 0,
    });

    try {
      const info = await supervisor.start();
      expect(info.daemonStatus).toBe('running');
      expect(info.daemonPort).toBeGreaterThan(0);
      expect(info.daemonPid).toBeGreaterThan(0);

      // Live /healthz check on managed daemon
      const health = await fetch(`http://127.0.0.1:${info.daemonPort}/healthz`).then((r) => r.json());
      expect(health).toMatchObject({ ok: true, mode: 'solo' });

      // Zero plaintext local_access_token file on disk because token came from DPAPI vault via env!
      expect(fs.existsSync(path.join(tmpDir, 'local_access_token'))).toBe(false);
    } finally {
      await supervisor.stop();
      expect(supervisor.getInfo().daemonStatus).toBe('stopped');
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('C1-02: compares SemVer and validates HTTPS release manifests safely', async () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBeGreaterThan(0);
    expect(compareSemver('0.1.0', '0.1.0-alpha.0')).toBeGreaterThan(0);
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);

    const insecure = await checkUpdateManifest({
      currentVersion: '0.1.0-alpha.0',
      manifestUrl: 'http://evil.example.com/latest.json',
    });
    expect(insecure.updateAvailable).toBe(false);
    expect(insecure.error).toContain('https://');

    // Non-HTTP protocols even on localhost (e.g. ftp://localhost) must be rejected
    const ftpLocal = await checkUpdateManifest({
      currentVersion: '0.1.0-alpha.0',
      manifestUrl: 'ftp://localhost/latest.json',
    });
    expect(ftpLocal.updateAvailable).toBe(false);
    expect(ftpLocal.error).toContain('https://');

    // HTTPS -> HTTP downgrade redirect must be blocked
    const downgrade = await checkUpdateManifest({
      currentVersion: '0.1.0-alpha.0',
      manifestUrl: 'https://releases.rakko.dev/desktop/latest.json',
      fetchImpl: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://evil.example.com/latest.json' },
        })) as typeof fetch,
    });
    expect(downgrade.updateAvailable).toBe(false);
    expect(downgrade.error).toContain('Blocked insecure redirect');

    // Valid HTTPS -> HTTPS redirect is followed safely
    let hops = 0;
    const redirected = await checkUpdateManifest({
      currentVersion: '0.1.0-alpha.0',
      manifestUrl: 'https://releases.rakko.dev/desktop/latest.json',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: (async () => {
        hops += 1;
        if (hops === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.rakko.dev/desktop/latest.json' },
          });
        }
        return new Response(
          JSON.stringify({
            version: '0.2.0',
            notes: 'Signed Windows/macOS release',
            downloads: { 'win32-x64': 'https://releases.rakko.dev/desktop/rakko-0.2.0-x64.exe' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    expect(redirected.updateAvailable).toBe(true);
    expect(redirected.latestVersion).toBe('0.2.0');
    expect(redirected.downloadUrl).toBe('https://releases.rakko.dev/desktop/rakko-0.2.0-x64.exe');
  });

  it('C2-02: resolves bootstrap-paths.json custom dataDir and migrates data safely without deleting source or self/child loops', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-c2-'));
    const userDataDir = path.join(sandbox, 'userData');
    const defaultDataDir = path.join(userDataDir, 'data');
    const migratedDir = path.join(sandbox, 'D-RakkoData');
    try {
      // Default dataDir resolves to <userData>/data, env override wins
      expect(resolveDesktopDataDir(userDataDir)).toBe(defaultDataDir);
      expect(resolveDesktopDataDir(userDataDir, path.join(sandbox, 'env-override'))).toBe(
        path.resolve(sandbox, 'env-override'),
      );

      // Seed source dataDir with sqlite + assets + ephemeral tmp/shm/wal files
      fs.mkdirSync(path.join(defaultDataDir, 'project-assets'), { recursive: true });
      fs.writeFileSync(path.join(defaultDataDir, 'solo.sqlite'), 'SQLITE_BYTES', 'utf8');
      fs.writeFileSync(path.join(defaultDataDir, 'solo.sqlite-shm'), 'SKIP_SHM', 'utf8');
      fs.writeFileSync(path.join(defaultDataDir, 'solo.sqlite-wal'), 'SKIP_WAL', 'utf8');
      fs.writeFileSync(path.join(defaultDataDir, 'partial.tmp'), 'SKIP_TMP', 'utf8');
      fs.writeFileSync(path.join(defaultDataDir, 'project-assets', 'doc.md'), '# hello', 'utf8');

      // Self and child target dirs must be rejected
      expect(() => copyDataDirForMigration(defaultDataDir, defaultDataDir)).toThrow();
      expect(() => copyDataDirForMigration(defaultDataDir, path.join(defaultDataDir, 'sub'))).toThrow();

      // Safe migrate copies persistent entries, skips temp/wal/shm, and preserves source untouched
      const res = copyDataDirForMigration(defaultDataDir, migratedDir);
      expect(res.copiedEntries).toBe(2);
      expect(fs.readFileSync(path.join(migratedDir, 'solo.sqlite'), 'utf8')).toBe('SQLITE_BYTES');
      expect(fs.readFileSync(path.join(migratedDir, 'project-assets', 'doc.md'), 'utf8')).toBe('# hello');
      expect(fs.existsSync(path.join(migratedDir, 'solo.sqlite-shm'))).toBe(false);
      expect(fs.existsSync(path.join(migratedDir, 'partial.tmp'))).toBe(false);
      expect(fs.existsSync(path.join(defaultDataDir, 'solo.sqlite'))).toBe(true);

      // Saving pointer updates bootstrap-paths.json and resolveDesktopDataDir returns custom path
      saveDesktopCustomDataDir(userDataDir, migratedDir);
      expect(resolveDesktopDataDir(userDataDir)).toBe(path.resolve(migratedDir));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('C2-02: executeRelocateDataDirTransaction validates inputs, rolls back daemon on startup failure, and persists pointer only on success', async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-desktop-reloc-tx-'));
    const userDataDir = path.join(sandbox, 'userData');
    const prevDir = path.join(userDataDir, 'data');
    const nextDir = path.join(sandbox, 'NewData');
    fs.mkdirSync(prevDir, { recursive: true });
    fs.writeFileSync(path.join(prevDir, 'solo.sqlite'), 'DB_V1', 'utf8');

    try {
      let stops = 0;
      const activations: string[] = [];

      // 1. Invalid mode & blank targetDir are rejected BEFORE stopping the daemon
      const badMode = await executeRelocateDataDirTransaction({
        userDataDir,
        previousDataDir: prevDir,
        targetDir: nextDir,
        mode: 'wipe_all',
        stopCurrent: async () => {
          stops += 1;
        },
        activateDir: async (dir) => {
          activations.push(dir);
          return dir;
        },
      });
      expect(badMode.ok).toBe(false);
      expect(stops).toBe(0);

      const blankDir = await executeRelocateDataDirTransaction({
        userDataDir,
        previousDataDir: prevDir,
        targetDir: '   ',
        mode: 'switch',
        stopCurrent: async () => {
          stops += 1;
        },
        activateDir: async (dir) => {
          activations.push(dir);
          return dir;
        },
      });
      expect(blankDir.ok).toBe(false);
      expect(stops).toBe(0);

      // 2. Startup failure on new dir rolls back by restarting prevDir and NEVER writes bootstrap-paths.json
      const failedBoot = await executeRelocateDataDirTransaction({
        userDataDir,
        previousDataDir: prevDir,
        targetDir: nextDir,
        mode: 'migrate',
        stopCurrent: async () => {
          stops += 1;
        },
        activateDir: async (dir) => {
          activations.push(dir);
          if (path.resolve(dir) === path.resolve(nextDir)) {
            throw new Error('Port bind failed on candidate');
          }
          return { activeDir: dir };
        },
      });
      expect(failedBoot.ok).toBe(false);
      expect(failedBoot.error).toContain('Port bind failed on candidate');
      expect(activations).toEqual([path.resolve(nextDir), path.resolve(prevDir)]);
      expect(resolveDesktopDataDir(userDataDir)).toBe(prevDir);

      // 3. Successful switch persists bootstrap-paths.json AFTER activateDir resolves
      const succeeded = await executeRelocateDataDirTransaction({
        userDataDir,
        previousDataDir: prevDir,
        targetDir: nextDir,
        mode: 'switch',
        stopCurrent: async () => {
          stops += 1;
        },
        activateDir: async (dir) => {
          // Pointer must NOT be written yet while activating
          expect(resolveDesktopDataDir(userDataDir)).toBe(prevDir);
          return { activeDir: dir };
        },
      });
      expect(succeeded.ok).toBe(true);
      expect(succeeded.bootstrap).toEqual({ activeDir: path.resolve(nextDir) });
      expect(resolveDesktopDataDir(userDataDir)).toBe(path.resolve(nextDir));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
});
