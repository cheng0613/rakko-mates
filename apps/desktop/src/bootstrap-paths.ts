import fs from 'node:fs';
import path from 'node:path';

export interface DesktopBootstrapPaths {
  version: 1;
  customDataDir?: string;
  updatedAtMs: number;
}

const BOOTSTRAP_FILE = 'bootstrap-paths.json';

function normalizeCompare(p: string): string {
  const abs = path.resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function readDesktopBootstrapPaths(userDataDir: string): DesktopBootstrapPaths | null {
  const filePath = path.join(userDataDir, BOOTSTRAP_FILE);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DesktopBootstrapPaths>;
    if (parsed && parsed.version === 1) {
      return {
        version: 1,
        ...(typeof parsed.customDataDir === 'string' && parsed.customDataDir.trim()
          ? { customDataDir: path.resolve(parsed.customDataDir.trim()) }
          : {}),
        updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : Date.now(),
      };
    }
  } catch {
    // Ignore malformed bootstrap pointer
  }
  return null;
}

export function resolveDesktopDataDir(userDataDir: string, envOverride?: string): string {
  if (envOverride?.trim()) {
    return path.resolve(envOverride.trim());
  }
  const saved = readDesktopBootstrapPaths(userDataDir);
  if (saved?.customDataDir) {
    return saved.customDataDir;
  }
  return path.join(userDataDir, 'data');
}

export function saveDesktopCustomDataDir(userDataDir: string, targetDir: string): string {
  const absTarget = path.resolve(targetDir.trim());
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(absTarget, { recursive: true });
  const payload: DesktopBootstrapPaths = {
    version: 1,
    customDataDir: absTarget,
    updatedAtMs: Date.now(),
  };
  const filePath = path.join(userDataDir, BOOTSTRAP_FILE);
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return absTarget;
}

/**
 * Safely copies existing app data directory contents into targetDir without deleting sourceDir.
 * Rejects self/child copy loops.
 */
export function copyDataDirForMigration(sourceDir: string, targetDir: string): { copiedEntries: number } {
  const absSrc = path.resolve(sourceDir);
  const absDst = path.resolve(targetDir);
  const normSrc = normalizeCompare(absSrc);
  const normDst = normalizeCompare(absDst);

  if (normSrc === normDst) {
    throw new Error('目标数据目录与当前目录相同，无需迁移');
  }
  if (normDst.startsWith(`${normSrc}/`)) {
    throw new Error('目标数据目录不能位于当前数据目录内部');
  }

  fs.mkdirSync(absDst, { recursive: true });
  if (!fs.existsSync(absSrc)) {
    return { copiedEntries: 0 };
  }

  let copiedEntries = 0;
  for (const ent of fs.readdirSync(absSrc, { withFileTypes: true })) {
    if (ent.name.endsWith('.tmp') || ent.name === 'solo.sqlite-shm' || ent.name === 'solo.sqlite-wal') {
      continue;
    }
    const srcPath = path.join(absSrc, ent.name);
    const dstPath = path.join(absDst, ent.name);
    fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
    copiedEntries += 1;
  }
  return { copiedEntries };
}

export function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const c = normalizeCompare(candidate);
  const b = normalizeCompare(base);
  return c === b || c.startsWith(`${b}/`);
}

export interface RelocateDataDirTransactionOptions<TBoot = unknown> {
  userDataDir: string;
  previousDataDir: string;
  targetDir: unknown;
  mode: unknown;
  stopCurrent: () => Promise<void>;
  activateDir: (dir: string) => Promise<TBoot>;
  copyFn?: (sourceDir: string, targetDir: string) => { copiedEntries: number };
}

export interface RelocateDataDirTransactionResult<TBoot = unknown> {
  ok: boolean;
  previousDataDir: string;
  newDataDir: string;
  mode: 'migrate' | 'switch';
  bootstrap?: TBoot;
  error?: string;
}

/**
 * Transactional data-dir relocation with strict input validation and rollback:
 * 1. Validates non-empty targetDir & exact mode ('migrate' | 'switch') BEFORE stopping daemon.
 * 2. Activates and boots the new data dir BEFORE persisting bootstrap-paths.json.
 * 3. On any failure after stopping, rolls back by re-activating previousDataDir so the daemon never stays dead.
 */
export async function executeRelocateDataDirTransaction<TBoot>(
  opts: RelocateDataDirTransactionOptions<TBoot>,
): Promise<RelocateDataDirTransactionResult<TBoot>> {
  const { userDataDir, previousDataDir, stopCurrent, activateDir } = opts;
  const copyFn = opts.copyFn ?? copyDataDirForMigration;
  const safeMode: 'migrate' | 'switch' = opts.mode === 'migrate' ? 'migrate' : 'switch';

  if (opts.mode !== 'migrate' && opts.mode !== 'switch') {
    return {
      ok: false,
      previousDataDir,
      newDataDir: typeof opts.targetDir === 'string' ? opts.targetDir : '',
      mode: safeMode,
      error: `Invalid relocation mode "${String(opts.mode)}"; expected "migrate" or "switch"`,
    };
  }
  const trimmedTarget = typeof opts.targetDir === 'string' ? opts.targetDir.trim() : '';
  if (!trimmedTarget) {
    return {
      ok: false,
      previousDataDir,
      newDataDir: '',
      mode: opts.mode,
      error: '目标数据目录不能为空',
    };
  }
  const absTarget = path.resolve(trimmedTarget);
  const absPrev = path.resolve(previousDataDir);
  if (normalizeCompare(absTarget) === normalizeCompare(absPrev)) {
    return {
      ok: false,
      previousDataDir,
      newDataDir: absTarget,
      mode: opts.mode,
      error: '目标数据目录与当前目录相同',
    };
  }
  if (opts.mode === 'migrate' && isPathInsideOrEqual(absTarget, absPrev)) {
    return {
      ok: false,
      previousDataDir,
      newDataDir: absTarget,
      mode: opts.mode,
      error: '目标数据目录不能位于当前数据目录内部',
    };
  }

  let stopped = false;
  try {
    await stopCurrent();
    stopped = true;
    if (opts.mode === 'migrate') {
      copyFn(absPrev, absTarget);
    } else {
      fs.mkdirSync(absTarget, { recursive: true });
    }
    const bootstrap = await activateDir(absTarget);
    const savedDir = saveDesktopCustomDataDir(userDataDir, absTarget);
    return {
      ok: true,
      previousDataDir,
      newDataDir: savedDir,
      mode: opts.mode,
      bootstrap,
    };
  } catch (err) {
    const primaryMsg = err instanceof Error ? err.message : String(err);
    if (stopped) {
      try {
        await stopCurrent();
      } catch {
        // Ignore cleanup failure on aborted candidate
      }
      try {
        await activateDir(absPrev);
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        return {
          ok: false,
          previousDataDir,
          newDataDir: absTarget,
          mode: opts.mode,
          error: `${primaryMsg}（回滚重启原引擎也失败：${rbMsg}）`,
        };
      }
    }
    return {
      ok: false,
      previousDataDir,
      newDataDir: absTarget,
      mode: opts.mode,
      error: primaryMsg,
    };
  }
}
