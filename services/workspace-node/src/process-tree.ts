import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Spawns a child process configured for reliable process-tree cleanup across Windows & POSIX.
 * POSIX uses detached process groups (PGID); Windows uses PID-scoped tree termination.
 */
export function spawnManagedProcess(command: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  return spawn(command, args, {
    ...options,
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

/**
 * Terminates a process and all its descendant processes (WN-06).
 * Strictly PID-scoped (never kills by image name).
 */
export async function killProcessTree(pid: number, graceMs = 300): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Process may already have exited
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
  }
}
