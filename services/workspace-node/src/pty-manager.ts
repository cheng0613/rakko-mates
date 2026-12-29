import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ID_PREFIXES, RakkoError, createPrefixedId } from '@rakko/contracts';
import { killProcessTree, spawnManagedProcess } from './process-tree.js';

export const PTY_RING_BUFFER_BYTES = 256 * 1024;
export const PTY_COALESCE_MS = 16;

const STRIP_ENV_RE = /(?:API_KEY|SECRET|TOKEN|MASTER_KEY|PASSWORD|RAKKO_LLM_)/i;

interface NodePtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void };
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name?: string; cols?: number; rows?: number; cwd?: string; env?: Record<string, string> },
  ): NodePtyProcess;
}

let cachedNodePty: NodePtyModule | null | undefined;
function loadNodePty(): NodePtyModule | null {
  if (cachedNodePty !== undefined) return cachedNodePty;
  const req = createRequire(import.meta.url);
  for (const pkg of ['@lydell/node-pty', 'node-pty']) {
    try {
      cachedNodePty = req(pkg) as NodePtyModule;
      return cachedNodePty;
    } catch {
      // Try next PTY provider
    }
  }
  cachedNodePty = null;
  return cachedNodePty;
}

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
  driver: 'conpty' | 'pty' | 'pipe';
  worktreeId?: string;
}

interface ActivePty {
  info: PtySessionInfo;
  nativePty?: NodePtyProcess;
  pipeProc?: ChildProcess;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  ring: OutputRingBuffer;
  listeners: Set<(chunk: string) => void>;
  exitListeners: Set<(exitCode: number) => void>;
  pendingText: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

function buildSafeShellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIP_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Real interactive PTY manager using native `node-pty` (Windows ConPTY / POSIX PTY)
 * with 256KB ring buffer, 16ms backpressure coalescing, env secret stripping,
 * resize support, and PID-scoped process tree cleanup (WN-06 / WN-07).
 * Falls back cleanly to piped shell only when native prebuilds are unavailable.
 */
export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly pendingCloses = new Set<Promise<void>>();
  private readonly coalesceMs: number;

  constructor(coalesceMs = PTY_COALESCE_MS) {
    this.coalesceMs = coalesceMs;
  }

  open(opts: { cwd: string; worktreeId?: string; shell?: string; cols?: number; rows?: number }): PtySessionInfo {
    const ptyId = createPrefixedId(ID_PREFIXES.session);
    const isWin = process.platform === 'win32';
    const command = opts.shell ?? (isWin ? 'powershell.exe' : process.env.SHELL ?? '/bin/sh');
    const args = isWin ? ['-NoLogo'] : [];
    const resolvedCwd = path.resolve(opts.cwd);
    const safeEnv = buildSafeShellEnv();

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((r) => {
      resolveExit = r;
    });
    const active: ActivePty = {
      info: {
        ptyId,
        cwd: resolvedCwd,
        pid: -1,
        driver: 'pipe',
        ...(opts.worktreeId ? { worktreeId: opts.worktreeId } : {}),
      },
      exited: false,
      exitPromise,
      resolveExit,
      ring: new OutputRingBuffer(PTY_RING_BUFFER_BYTES),
      listeners: new Set(),
      exitListeners: new Set(),
      pendingText: '',
      flushTimer: null,
    };

    const scheduleFlush = (chunk: string | Buffer) => {
      active.ring.push(chunk);
      active.pendingText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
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

    const handleExit = (exitCode: number) => {
      if (active.exited) return;
      active.exited = true;
      if (active.flushTimer) {
        clearTimeout(active.flushTimer);
        active.flushTimer = null;
      }
      if (active.pendingText) {
        const tail = active.pendingText;
        active.pendingText = '';
        for (const fn of active.listeners) fn(tail);
      }
      for (const fn of active.exitListeners) fn(exitCode);
      this.sessions.delete(ptyId);
      active.resolveExit();
    };

    const nodePty = loadNodePty();
    if (nodePty) {
      try {
        const ptyProc = nodePty.spawn(command, args, {
          name: 'xterm-256color',
          cols: opts.cols ?? 100,
          rows: opts.rows ?? 30,
          cwd: resolvedCwd,
          env: safeEnv,
        });
        active.nativePty = ptyProc;
        active.info.pid = ptyProc.pid;
        active.info.driver = isWin ? 'conpty' : 'pty';
        ptyProc.onData((data) => scheduleFlush(data));
        ptyProc.onExit((ev) => handleExit(ev.exitCode));
        this.sessions.set(ptyId, active);
        return active.info;
      } catch {
        // Fall through to piped shell if ConPTY fails in restricted environment
      }
    }

    const pipeProc = spawnManagedProcess(command, isWin ? ['-NoLogo', '-NoProfile'] : [], {
      cwd: resolvedCwd,
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    active.pipeProc = pipeProc;
    active.info.pid = pipeProc.pid ?? -1;
    active.info.driver = 'pipe';
    pipeProc.stdout?.on('data', scheduleFlush);
    pipeProc.stderr?.on('data', scheduleFlush);
    pipeProc.on('exit', (code) => handleExit(code ?? 0));

    this.sessions.set(ptyId, active);
    return active.info;
  }

  write(ptyId: string, input: string): void {
    const s = this.sessions.get(ptyId);
    if (!s) throw new RakkoError('NOT_FOUND', `PTY session "${ptyId}" not active`);
    if (s.nativePty) {
      s.nativePty.write(input);
      return;
    }
    if (!s.pipeProc?.stdin?.writable) {
      throw new RakkoError('NOT_FOUND', `PTY session "${ptyId}" stdin closed`);
    }
    s.pipeProc.stdin.write(input);
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const s = this.sessions.get(ptyId);
    if (!s || !s.nativePty) return;
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    try {
      s.nativePty.resize(safeCols, safeRows);
    } catch {
      // Ignore resize race on exiting PTY
    }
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
    const task = (async () => {
      if (s.nativePty) {
        try {
          s.nativePty.kill();
        } catch {
          // Already exited
        }
      }
      if (s.info.pid > 0) {
        await killProcessTree(s.info.pid);
      }
      await Promise.race([s.exitPromise, new Promise<void>((r) => setTimeout(r, 400))]);
      if (process.platform === 'win32') {
        await new Promise<void>((r) => setTimeout(r, 60));
      }
    })();
    this.pendingCloses.add(task);
    try {
      await task;
    } finally {
      this.pendingCloses.delete(task);
    }
  }

  async closeByWorktree(worktreeId: string): Promise<void> {
    const ids = [...this.sessions.values()]
      .filter((s) => s.info.worktreeId === worktreeId)
      .map((s) => s.info.ptyId);
    await Promise.all(ids.map((id) => this.close(id)));
  }

  async closeAll(): Promise<void> {
    await Promise.all([
      ...[...this.sessions.keys()].map((id) => this.close(id)),
      ...this.pendingCloses,
    ]);
  }
}
