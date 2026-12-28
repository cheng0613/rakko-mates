import type { ChildProcess } from 'node:child_process';
import { ID_PREFIXES, RakkoError, createPrefixedId } from '@rakko/contracts';
import { killProcessTree, spawnManagedProcess } from './process-tree.js';

export const PTY_RING_BUFFER_BYTES = 256 * 1024;
export const PTY_COALESCE_MS = 16;

const STRIP_ENV_RE = /(?:API_KEY|SECRET|TOKEN|MASTER_KEY|PASSWORD|RAKKO_LLM_)/i;

/** Fixed-capacity UTF-8 byte ring buffer (256 KB) for instant terminal replay on reconnect (WN-07). */
export class OutputRingBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(maxBytes = PTY_RING_BUFFER_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(data: string | Buffer): void {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (buf.length === 0) return;
    if (buf.length >= this.maxBytes) {
      this.chunks = [buf.subarray(buf.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  snapshot(): string {
    return Buffer.concat(this.chunks, this.totalBytes).toString('utf8');
  }

  sizeBytes(): number {
    return this.totalBytes;
  }
}

export interface PtySessionInfo {
  ptyId: string;
  cwd: string;
  pid: number;
  worktreeId?: string;
}

interface ActivePty {
  info: PtySessionInfo;
  proc: ChildProcess;
  ring: OutputRingBuffer;
  listeners: Set<(chunk: string) => void>;
  exitListeners: Set<(exitCode: number) => void>;
  pendingText: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

function buildSafeShellEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIP_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Interactive shell manager with 256KB ring buffer, 16ms backpressure coalescing,
 * env secret stripping, and PID-scoped process tree cleanup (WN-06 / WN-07).
 * shortcut: uses piped interactive shell for zero-C++-build cross-platform reliability; swap in optional node-pty ConPTY driver when native prebuilds are enabled.
 */
export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly coalesceMs: number;

  constructor(coalesceMs = PTY_COALESCE_MS) {
    this.coalesceMs = coalesceMs;
  }

  open(opts: { cwd: string; worktreeId?: string; shell?: string }): PtySessionInfo {
    const ptyId = createPrefixedId(ID_PREFIXES.session);
    const isWin = process.platform === 'win32';
    const command = opts.shell ?? (isWin ? 'powershell.exe' : process.env.SHELL ?? '/bin/sh');
    const args = isWin ? ['-NoLogo', '-NoProfile'] : [];

    const proc = spawnManagedProcess(command, args, {
      cwd: opts.cwd,
      env: buildSafeShellEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const info: PtySessionInfo = {
      ptyId,
      cwd: opts.cwd,
      pid: proc.pid ?? -1,
      ...(opts.worktreeId ? { worktreeId: opts.worktreeId } : {}),
    };

    const active: ActivePty = {
      info,
      proc,
      ring: new OutputRingBuffer(PTY_RING_BUFFER_BYTES),
      listeners: new Set(),
      exitListeners: new Set(),
      pendingText: '',
      flushTimer: null,
    };

    const scheduleFlush = (chunk: Buffer) => {
      active.ring.push(chunk);
      active.pendingText += chunk.toString('utf8');
      if (!active.flushTimer) {
        active.flushTimer = setTimeout(() => {
          active.flushTimer = null;
          const batch = active.pendingText;
          active.pendingText = '';
          if (batch) {
            for (const fn of active.listeners) fn(batch);
          }
        }, this.coalesceMs);
      }
    };

    proc.stdout?.on('data', scheduleFlush);
    proc.stderr?.on('data', scheduleFlush);
    proc.on('exit', (code) => {
      if (active.flushTimer) {
        clearTimeout(active.flushTimer);
        active.flushTimer = null;
      }
      if (active.pendingText) {
        const tail = active.pendingText;
        active.pendingText = '';
        for (const fn of active.listeners) fn(tail);
      }
      for (const fn of active.exitListeners) fn(code ?? 0);
      this.sessions.delete(ptyId);
    });

    this.sessions.set(ptyId, active);
    return info;
  }

  write(ptyId: string, input: string): void {
    const s = this.sessions.get(ptyId);
    if (!s || !s.proc.stdin?.writable) {
      throw new RakkoError('NOT_FOUND', `PTY session "${ptyId}" not active`);
    }
    s.proc.stdin.write(input);
  }

  getReplayBuffer(ptyId: string): string {
    const s = this.sessions.get(ptyId);
    if (!s) throw new RakkoError('NOT_FOUND', `PTY session "${ptyId}" not active`);
    return s.ring.snapshot();
  }

  subscribe(ptyId: string, onData: (chunk: string) => void, onExit?: (code: number) => void): () => void {
    const s = this.sessions.get(ptyId);
    if (!s) throw new RakkoError('NOT_FOUND', `PTY session "${ptyId}" not active`);
    s.listeners.add(onData);
    if (onExit) s.exitListeners.add(onExit);
    return () => {
      s.listeners.delete(onData);
      if (onExit) s.exitListeners.delete(onExit);
    };
  }

  async close(ptyId: string): Promise<void> {
    const s = this.sessions.get(ptyId);
    if (!s) return;
    if (s.flushTimer) clearTimeout(s.flushTimer);
    this.sessions.delete(ptyId);
    if (s.info.pid > 0) {
      await killProcessTree(s.info.pid);
    }
  }

  async closeByWorktree(worktreeId: string): Promise<void> {
    const ids = [...this.sessions.values()]
      .filter((s) => s.info.worktreeId === worktreeId)
      .map((s) => s.info.ptyId);
    await Promise.all(ids.map((id) => this.close(id)));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
