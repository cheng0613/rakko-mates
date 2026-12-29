import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets, redactString } from '@rakko/service-kit';
import { PiRuntimeVersionManager } from '@rakko/service-session-runtime';
import { listWorkspaceDriverCapabilities } from '@rakko/service-workspace-node';

export interface BackupResult {
  backupPath: string;
  manifestPath: string;
  sha256: string;
  sizeBytes: number;
  tableCounts: Record<string, number>;
  createdAt: string;
}

export interface RestoreResult {
  restoredPath: string;
  previousBackupPath?: string;
  sha256: string;
  integrityOk: boolean;
}

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorResult {
  healthy: boolean;
  checks: DoctorCheckItem[];
  report: Record<string, unknown>;
  bundlePath?: string;
}

const KNOWN_TABLES = [
  'sr_sessions',
  'sr_session_events',
  'sr_checkpoints',
  'sr_turn_queue',
  'wn_projects',
  'wn_worktrees',
  'mg_providers',
  'mg_usage_ledger',
  'app_apps',
  'app_releases',
  'id_audit_logs',
] as const;

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function collectTableCounts(db: DatabaseSync): Record<string, number> {
  const existing = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => String(r.name)),
  );
  const counts: Record<string, number> = {};
  for (const tbl of KNOWN_TABLES) {
    if (!existing.has(tbl)) continue;
    try {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as { cnt: number };
      counts[tbl] = Number(row.cnt);
    } catch {
      // Skip unreadable table
    }
  }
  return counts;
}

function checkIntegrity(dbPath: string): { ok: boolean; detail: string } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    const msg = String(row?.integrity_check ?? 'unknown');
    return { ok: msg.toLowerCase() === 'ok', detail: msg };
  } finally {
    db.close();
  }
}

/**
 * Hot consistent SQLite backup using `VACUUM INTO` + SHA-256 manifest (A3-04 / SEC-05).
 */
export function runSoloBackup(opts: { dataDir: string; outPath?: string }): BackupResult {
  const dbPath = path.join(path.resolve(opts.dataDir), 'solo.sqlite');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database not found at "${dbPath}"`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.resolve(
    opts.outPath ?? path.join(opts.dataDir, 'backups', `solo-backup-${stamp}.sqlite`),
  );
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  if (fs.existsSync(backupPath)) {
    fs.rmSync(backupPath, { force: true });
  }

  const db = new DatabaseSync(dbPath);
  let tableCounts: Record<string, number> = {};
  try {
    const escapedTarget = backupPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedTarget}'`);
    tableCounts = collectTableCounts(db);
  } finally {
    db.close();
  }

  const sha256 = sha256File(backupPath);
  const sizeBytes = fs.statSync(backupPath).size;
  const createdAt = new Date().toISOString();
  const manifestPath = `${backupPath}.manifest.json`;
  const manifest = {
    version: 1,
    createdAt,
    sha256,
    sizeBytes,
    tableCounts,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { backupPath, manifestPath, sha256, sizeBytes, tableCounts, createdAt };
}

/**
 * Verifies backup integrity (and sibling SHA-256 manifest if present) before restoring `solo.sqlite` (A3-04 / SEC-05).
 */
export function runSoloRestore(opts: { dataDir: string; backupPath: string }): RestoreResult {
  const absBackup = path.resolve(opts.backupPath);
  if (!fs.existsSync(absBackup)) {
    throw new Error(`Backup file not found: "${absBackup}"`);
  }

  const actualSha = sha256File(absBackup);
  const manifestPath = `${absBackup}.manifest.json`;
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { sha256?: string };
    if (manifest.sha256 && manifest.sha256 !== actualSha) {
      throw new Error(
        `Backup SHA-256 mismatch: expected ${manifest.sha256}, got ${actualSha}`,
      );
    }
  }

  const preCheck = checkIntegrity(absBackup);
  if (!preCheck.ok) {
    throw new Error(`Backup failed SQLite integrity_check: ${preCheck.detail}`);
  }

  const absDataDir = path.resolve(opts.dataDir);
  fs.mkdirSync(absDataDir, { recursive: true });
  const targetDb = path.join(absDataDir, 'solo.sqlite');
  let previousBackupPath: string | undefined;

  if (fs.existsSync(targetDb)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    previousBackupPath = path.join(absDataDir, `solo.sqlite.pre-restore-${stamp}.bak`);
    fs.copyFileSync(targetDb, previousBackupPath);
  }
  // Remove stale WAL/SHM sidecars so SQLite never replays old WAL frames onto the restored DB.
  fs.rmSync(`${targetDb}-wal`, { force: true });
  fs.rmSync(`${targetDb}-shm`, { force: true });
  fs.copyFileSync(absBackup, targetDb);

  const postCheck = checkIntegrity(targetDb);
  if (!postCheck.ok) {
    throw new Error(`Restored database failed integrity_check: ${postCheck.detail}`);
  }

  return {
    restoredPath: targetDb,
    ...(previousBackupPath ? { previousBackupPath } : {}),
    sha256: actualSha,
    integrityOk: true,
  };
}

/**
 * Collects system/runtime/SQLite/driver health checks and writes a strictly redacted diagnostic bundle (A3-04 / SEC-05).
 * Never reads master.key, local_access_token, .env.local, or encrypted provider secrets.
 */
export function runSoloDoctor(opts: {
  dataDir: string;
  repoRoot: string;
  bundlePath?: string;
}): DoctorResult {
  const absDataDir = path.resolve(opts.dataDir);
  const dbPath = path.join(absDataDir, 'solo.sqlite');
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js runtime check
  const majorNode = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'node_runtime',
    ok: majorNode >= 22,
    detail: `Node ${process.version} on ${process.platform}/${process.arch}`,
  });

  // 2. Managed Pi runtime check
  let piInfo: Record<string, unknown> = { installed: false };
  try {
    const pm = new PiRuntimeVersionManager({
      bundledManifestPath: path.join(opts.repoRoot, 'tools', 'runtimes', 'pi', 'manifest.json'),
      bundledVersionsRoot: path.join(opts.repoRoot, '.runtime-cache', 'pi'),
      userRuntimeRoot: path.join(absDataDir, 'runtimes', 'pi'),
    });
    const resolved = pm.resolve();
    piInfo = {
      installed: true,
      version: resolved.version,
      source: resolved.source,
    };
    checks.push({
      name: 'pi_runtime',
      ok: true,
      detail: `Pi ${resolved.version} (${resolved.source})`,
    });
  } catch (err) {
    checks.push({
      name: 'pi_runtime',
      ok: false,
      detail: redactString(err instanceof Error ? err.message : String(err)),
    });
  }

  // 3. SQLite health + FTS5 + redacted recent errors
  let dbReport: Record<string, unknown> = { exists: false };
  if (fs.existsSync(dbPath)) {
    try {
      const integrity = checkIntegrity(dbPath);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const journalRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
        const tableCounts = collectTableCounts(db);
        const ftsRow = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sr_session_events_fts'")
          .get() as { name?: string } | undefined;

        let recentAuditActions: Array<Record<string, unknown>> = [];
        try {
          const rows = db
            .prepare('SELECT action, target_type, created_at_ms FROM id_audit_logs ORDER BY created_at_ms DESC LIMIT 20')
            .all() as Array<Record<string, unknown>>;
          recentAuditActions = rows.map((r) => redactSecrets(r) as Record<string, unknown>);
        } catch {
          // Table may not exist yet
        }

        let recentErrorSessions = 0;
        try {
          const row = db
            .prepare("SELECT COUNT(*) AS cnt FROM sr_sessions WHERE status = 'error'")
            .get() as { cnt: number };
          recentErrorSessions = Number(row.cnt);
        } catch {
          // Table may not exist yet
        }

        dbReport = {
          exists: true,
          sizeBytes: fs.statSync(dbPath).size,
          journalMode: String(journalRow?.journal_mode ?? 'unknown'),
          integrityOk: integrity.ok,
          fts5Indexed: Boolean(ftsRow?.name),
          tableCounts,
          errorSessionCount: recentErrorSessions,
          recentAuditActions,
        };
        checks.push({
          name: 'sqlite_database',
          ok: integrity.ok,
          detail: `integrity=${integrity.detail}, journal=${dbReport.journalMode}, fts5=${String(dbReport.fts5Indexed)}`,
        });
      } finally {
        db.close();
      }
    } catch (err) {
      checks.push({
        name: 'sqlite_database',
        ok: false,
        detail: redactString(err instanceof Error ? err.message : String(err)),
      });
    }
  } else {
    checks.push({
      name: 'sqlite_database',
      ok: true,
      detail: 'Not initialized yet (first launch will create solo.sqlite)',
    });
  }

  // 4. Workspace drivers (Local Worktree + Docker Desktop)
  const drivers = listWorkspaceDriverCapabilities(true).map((d) => ({
    kind: d.kind,
    available: d.available,
    detail: d.detail ? redactString(d.detail) : undefined,
  }));
  checks.push({
    name: 'workspace_drivers',
    ok: drivers.some((d) => d.kind === 'local_worktree' && d.available),
    detail: drivers.map((d) => `${d.kind}:${d.available ? 'ok' : 'off'}`).join(', '),
  });

  // 5. Data directory file listing (names + sizes only; NEVER read key/token files)
  let dataDirEntries: Array<{ name: string; sizeBytes: number; sensitive: boolean }> = [];
  if (fs.existsSync(absDataDir)) {
    try {
      dataDirEntries = fs.readdirSync(absDataDir, { withFileTypes: true }).map((d) => {
        const full = path.join(absDataDir, d.name);
        const sensitive = /(?:master\.key|local_access_token|\.env)/i.test(d.name);
        let sizeBytes = 0;
        if (d.isFile()) {
          try {
            sizeBytes = fs.statSync(full).size;
          } catch {
            // Ignore stat error
          }
        }
        return { name: d.name, sizeBytes, sensitive };
      });
    } catch {
      // Ignore directory read error
    }
  }

  // 6. Configured RAKKO_* env variable names ONLY (zero values exported!)
  const configuredEnvKeys = Object.keys(process.env)
    .filter((k) => k.startsWith('RAKKO_') && Boolean(process.env[k]))
    .sort();

  const rawReport: Record<string, unknown> = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    system: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
    },
    checks,
    piRuntime: piInfo,
    database: dbReport,
    workspaceDrivers: drivers,
    dataDirEntries,
    configuredEnvKeys,
  };

  // Defense-in-depth redaction over entire structured report & serialized JSON
  const redactedReport = redactSecrets(rawReport) as Record<string, unknown>;
  const healthy = checks.every((c) => c.ok);

  let bundlePath: string | undefined;
  if (opts.bundlePath) {
    bundlePath = path.resolve(opts.bundlePath);
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    const serialized = redactString(`${JSON.stringify(redactedReport, null, 2)}\n`);
    fs.writeFileSync(bundlePath, serialized, 'utf8');
  }

  return {
    healthy,
    checks,
    report: redactedReport,
    ...(bundlePath ? { bundlePath } : {}),
  };
}
