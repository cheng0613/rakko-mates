import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { DesktopCredentialBackend, DesktopRuntimeSlotInfo } from '@rakko/contracts';

export interface ManagedRuntimeOptions {
  appVersion: string;
  electronVersion: string;
  workspaceRoot: string;
  dataDir: string;
  webDistDir: string;
  daemonCliPath: string;
  localAccessToken: string;
  credentialBackend: DesktopCredentialBackend;
  preferredPort?: number;
  preferredSandboxPort?: number;
  managedNodeBin?: string;
  onStatusChange?: (info: DesktopRuntimeSlotInfo) => void;
}

export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

export async function findAvailableLoopbackPort(preferred: number): Promise<number> {
  if (preferred > 0 && (await isPortFree(preferred))) {
    return preferred;
  }
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate loopback port'));
        return;
      }
      const allocated = addr.port;
      srv.close(() => resolve(allocated));
    });
  });
}

export function resolveManagedNodeBinary(
  workspaceRoot: string,
  explicitBin?: string,
  isElectronRuntime = Boolean(process.versions.electron),
): { command: string; envOverlay: Record<string, string>; mode: DesktopRuntimeSlotInfo['nodeRuntimeMode'] } {
  if (explicitBin && fs.existsSync(explicitBin)) {
    return { command: explicitBin, envOverlay: {}, mode: 'bundled_slot' };
  }
  const slotBin = path.join(
    workspaceRoot,
    'runtimes',
    'node',
    process.platform === 'win32' ? 'node.exe' : path.join('bin', 'node'),
  );
  if (fs.existsSync(slotBin)) {
    return { command: slotBin, envOverlay: {}, mode: 'bundled_slot' };
  }
  if (isElectronRuntime) {
    // Electron 45 bundles Node 24 with native node:sqlite; ELECTRON_RUN_AS_NODE gives a zero-host-Node isolation slot
    return {
      command: process.execPath,
      envOverlay: { ELECTRON_RUN_AS_NODE: '1' },
      mode: 'electron_as_node',
    };
  }
  return { command: process.execPath, envOverlay: {}, mode: 'system_node' };
}

export function resolveManagedPiSlot(workspaceRoot: string, dataDir: string): { dir: string; installed: boolean } {
  const candidates = [
    path.join(workspaceRoot, '.runtime-cache', 'pi'),
    path.join(workspaceRoot, 'runtimes', 'pi'),
    path.join(dataDir, 'runtimes', 'pi'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      try {
        const entries = fs.readdirSync(dir);
        if (entries.length > 0) return { dir, installed: true };
      } catch {
        // Continue checking candidates
      }
    }
  }
  return { dir: candidates[0]!, installed: false };
}

/**
 * Kills a managed child process tree strictly by exact PID (NEVER by image name like pi.exe).
 */
export function killManagedProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Process already exited
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already exited
    }
  }
}

/**
 * Supervises the embedded solo-daemon process inside the managed Node + Pi runtime slot.
 */
export class ManagedDaemonSupervisor {
  private readonly opts: ManagedRuntimeOptions;
  private child: ChildProcess | null = null;
  private stopping = false;
  private restartAttempts = 0;
  private info: DesktopRuntimeSlotInfo;

  constructor(opts: ManagedRuntimeOptions) {
    this.opts = opts;
    const nodeResolved = resolveManagedNodeBinary(opts.workspaceRoot, opts.managedNodeBin);
    const piSlot = resolveManagedPiSlot(opts.workspaceRoot, opts.dataDir);
    this.info = {
      appVersion: opts.appVersion,
      electronVersion: opts.electronVersion,
      nodeVersion: process.versions.node,
      nodeRuntimeMode: nodeResolved.mode,
      piRuntimeDir: piSlot.dir,
      piInstalled: piSlot.installed,
      daemonPort: opts.preferredPort ?? 3741,
      sandboxPort: opts.preferredSandboxPort ?? 3742,
      daemonStatus: 'stopped',
      credentialBackend: opts.credentialBackend,
      platform: process.platform,
      arch: process.arch,
    };
  }

  getInfo(): DesktopRuntimeSlotInfo {
    return { ...this.info };
  }

  private setInfo(patch: Partial<DesktopRuntimeSlotInfo>): void {
    this.info = { ...this.info, ...patch };
    this.opts.onStatusChange?.(this.getInfo());
  }

  async start(): Promise<DesktopRuntimeSlotInfo> {
    if (this.child && this.info.daemonStatus === 'running') {
      return this.getInfo();
    }
    this.stopping = false;
    this.restartAttempts = 0;
    return this.spawnAndAwaitReady();
  }

  async restart(): Promise<DesktopRuntimeSlotInfo> {
    await this.stop();
    this.stopping = false;
    this.restartAttempts = 0;
    return this.spawnAndAwaitReady();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    if (child?.pid) {
      const waitClosed =
        child.exitCode === null
          ? new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1500);
              child.once('close', () => {
                clearTimeout(t);
                resolve();
              });
            })
          : Promise.resolve();
      killManagedProcessTree(child.pid);
      await waitClosed;
    }
    const { daemonPid: _ignored, ...rest } = this.info;
    this.info = { ...rest, daemonStatus: 'stopped' };
    this.opts.onStatusChange?.(this.getInfo());
  }

  private async spawnAndAwaitReady(): Promise<DesktopRuntimeSlotInfo> {
    const port = await findAvailableLoopbackPort(this.opts.preferredPort ?? 3741);
    let sandboxPort = await findAvailableLoopbackPort(this.opts.preferredSandboxPort ?? 3742);
    if (sandboxPort === port) {
      sandboxPort = await findAvailableLoopbackPort(0);
    }

    const nodeResolved = resolveManagedNodeBinary(this.opts.workspaceRoot, this.opts.managedNodeBin);
    const piSlot = resolveManagedPiSlot(this.opts.workspaceRoot, this.opts.dataDir);
    const { daemonError: _clearErr, ...baseInfo } = this.info;
    this.info = {
      ...baseInfo,
      nodeRuntimeMode: nodeResolved.mode,
      piRuntimeDir: piSlot.dir,
      piInstalled: piSlot.installed,
      daemonPort: port,
      sandboxPort,
      daemonStatus: 'starting',
    };
    this.opts.onStatusChange?.(this.getInfo());

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...nodeResolved.envOverlay,
      RAKKO_PORT: String(port),
      RAKKO_SANDBOX_PORT: String(sandboxPort),
      RAKKO_DATA_DIR: this.opts.dataDir,
      RAKKO_WEB_DIST_DIR: this.opts.webDistDir,
      // Passed strictly via process env in memory; silent log prevents stdout token leakage
      RAKKO_LOCAL_ACCESS_TOKEN: this.opts.localAccessToken,
      RAKKO_SILENT_TOKEN_LOG: '1',
    };

    const child = spawn(nodeResolved.command, [this.opts.daemonCliPath], {
      cwd: this.opts.workspaceRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    this.child = child;

    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1200);
    });

    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      const errMsg = `Managed daemon exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.setInfo({ daemonStatus: 'error', daemonError: stderrTail.trim() || errMsg });
      if (this.restartAttempts < 3) {
        this.restartAttempts += 1;
        const delayMs = 800 * this.restartAttempts;
        setTimeout(() => {
          if (!this.stopping) {
            void this.spawnAndAwaitReady().catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              this.setInfo({ daemonStatus: 'error', daemonError: message });
            });
          }
        }, delayMs);
      }
    });

    const healthUrl = `http://127.0.0.1:${port}/healthz`;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (this.stopping) {
        return this.getInfo();
      }
      if (!this.child || this.child.exitCode !== null) {
        throw new Error(stderrTail.trim() || `Managed solo-daemon exited before becoming healthy (code=${child.exitCode})`);
      }
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          this.setInfo({
            ...(child.pid ? { daemonPid: child.pid } : {}),
            daemonPort: port,
            sandboxPort,
            daemonStatus: 'running',
          });
          return this.getInfo();
        }
      } catch {
        // Still booting
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    await this.stop();
    throw new Error(`Timed out waiting for managed solo-daemon on ${healthUrl}`);
  }
}
