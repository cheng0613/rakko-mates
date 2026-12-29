import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createSoloDaemon } from './daemon.js';
import { runSoloBackup, runSoloDoctor, runSoloRestore } from './ops-cli.js';

describe('@rakko/solo-daemon Ops CLI (A3-04 · SEC-05)', () => {
  it('creates verified VACUUM INTO backups, restores integrity-checked DBs, and rejects tampered backups', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-ops-bk-'));
    const daemon = await createSoloDaemon({ dataDir, port: 0, sandboxPort: 0 });
    try {
      const ctx = daemon.db.createRequestContext('tr_ops_bk');
      const s1 = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Session Before Backup',
        workingDir: dataDir,
      });
      await daemon.sessionRuntime.appendEvent(ctx, {
        sessionId: s1.id,
        topic: 'session.event.appended',
        data: { role: 'user', text: 'Critical saved data' },
      });

      const backupPath = path.join(dataDir, 'backups', 'snap-1.sqlite');
      const bk = runSoloBackup({ dataDir, outPath: backupPath });
      expect(fs.existsSync(bk.backupPath)).toBe(true);
      expect(fs.existsSync(bk.manifestPath)).toBe(true);
      expect(bk.tableCounts.sr_sessions).toBe(1);

      // Mutate live DB after backup
      await daemon.sessionRuntime.createSession(ctx, {
        title: 'Session After Backup',
        workingDir: dataDir,
      });
      await daemon.close();

      // Tampering check: copy backup + corrupt a byte -> restore must fail closed on SHA-256 mismatch
      const tamperedPath = path.join(dataDir, 'backups', 'tampered.sqlite');
      fs.copyFileSync(bk.backupPath, tamperedPath);
      fs.copyFileSync(bk.manifestPath, `${tamperedPath}.manifest.json`);
      fs.appendFileSync(tamperedPath, 'CORRUPT');
      expect(() => runSoloRestore({ dataDir, backupPath: tamperedPath })).toThrow(/SHA-256 mismatch/i);

      // Restore valid backup -> live DB returns strictly to pre-mutation 1-session state
      const restored = runSoloRestore({ dataDir, backupPath: bk.backupPath });
      expect(restored.integrityOk).toBe(true);
      expect(restored.previousBackupPath && fs.existsSync(restored.previousBackupPath)).toBe(true);

      const verifyDb = new DatabaseSync(path.join(dataDir, 'solo.sqlite'), { readOnly: true });
      try {
        const rows = verifyDb.prepare('SELECT title FROM sr_sessions').all() as Array<{ title: string }>;
        expect(rows.map((r) => r.title)).toEqual(['Session Before Backup']);
      } finally {
        verifyDb.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('SEC-05: produces strictly redacted doctor diagnostic bundle with zero leaked secrets or tokens', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-ops-doc-'));
    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
    const prevKey = process.env.RAKKO_LLM_API_KEY;
    const plantedApiKey = 'sk-supersecretapikey1234567890abcdef';
    const plantedLocalToken = 'rk_local_deadbeefcafebabe1234567890abcdef';
    const plantedMasterHex = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';

    process.env.RAKKO_LLM_API_KEY = plantedApiKey;
    try {
      const daemon = await createSoloDaemon({
        dataDir,
        port: 0,
        sandboxPort: 0,
        localAccessToken: plantedLocalToken,
      });
      // Plant a realistic secret-bearing audit log entry and secret files on disk
      await daemon.identityTeam.appendAuditLog(daemon.db.createRequestContext('tr_ops_doc'), {
        action: 'test.secret_guard',
        resourceType: 'session',
        resourceId: 'ses_test',
        metadata: { note: `Authorization Bearer ${plantedApiKey}` },
      });
      await daemon.close();
      fs.writeFileSync(path.join(dataDir, 'local_access_token'), `${plantedLocalToken}\n`, 'utf8');
      fs.writeFileSync(path.join(dataDir, 'master.key'), plantedMasterHex, 'utf8');

      const bundlePath = path.join(dataDir, 'diag-bundle.json');
      const result = runSoloDoctor({ dataDir, repoRoot, bundlePath });
      expect(result.bundlePath).toBe(bundlePath);
      expect(fs.existsSync(bundlePath)).toBe(true);
      expect(result.checks.find((c) => c.name === 'node_runtime')?.ok).toBe(true);
      expect(result.checks.find((c) => c.name === 'sqlite_database')?.ok).toBe(true);

      const rawBundle = fs.readFileSync(bundlePath, 'utf8');
      expect(rawBundle).not.toContain(plantedApiKey);
      expect(rawBundle).not.toContain(plantedLocalToken);
      expect(rawBundle).not.toContain(plantedMasterHex);
      expect(rawBundle).toContain('"RAKKO_LLM_API_KEY"');
      expect(rawBundle).toContain('"sensitive": true');
    } finally {
      if (prevKey === undefined) delete process.env.RAKKO_LLM_API_KEY;
      else process.env.RAKKO_LLM_API_KEY = prevKey;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
