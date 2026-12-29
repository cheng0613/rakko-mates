import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ID_PREFIXES,
  createPrefixedId,
  type PermissionMode,
  type RuntimeKind,
  type TurnImageAttachment,
} from '@rakko/contracts';
import { redactString } from '@rakko/service-kit';
import {
  AgentStartupStoppedError,
  type AdapterCapabilities,
  type AdapterSessionHandle,
  type AgentAdapter,
  type CanonicalAgentEvent,
  type StartAdapterSessionInput,
} from './types.js';

export interface BinaryProbeInfo {
  installed: boolean;
  binaryPath?: string;
  version?: string;
}

const probeCache = new Map<string, { atMs: number; info: BinaryProbeInfo }>();

/** Cross-platform PATH probe for external CLI binaries (zero shell execution). */
export function resolveBinaryOnPath(binary: string): string | null {
  if (path.isAbsolute(binary) && fs.existsSync(binary)) return binary;
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary.toLowerCase().endsWith(ext.toLowerCase()) ? binary : `${binary}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function isBinaryOnPath(binary: string): boolean {
  return resolveBinaryOnPath(binary) !== null;
}

/** Cached version + path probe (60s TTL) for UI harness diagnostics. */
export function probeBinaryDetails(binary: string): BinaryProbeInfo {
  const cached = probeCache.get(binary);
  if (cached && Date.now() - cached.atMs < 60_000) return cached.info;
  const resolved = resolveBinaryOnPath(binary);
  if (!resolved) {
    const info: BinaryProbeInfo = { installed: false };
    probeCache.set(binary, { atMs: Date.now(), info });
    return info;
  }
  let version: string | undefined;
  try {
    const out = execFileSync(resolved, ['--version'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    version = out.split(/\r?\n/)[0]?.slice(0, 64);
  } catch {
    // Some CLIs fail --version without TTY; binary is still installed
  }
  const info: BinaryProbeInfo = {
    installed: true,
    binaryPath: resolved,
    ...(version ? { version } : {}),
  };
  probeCache.set(binary, { atMs: Date.now(), info });
  return info;
}

function killCliPidTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Already exited
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited
  }
}

export interface FakeTurnScript {
  deltas?: string[];
  thinking?: string[];
  toolCall?: { toolName: string; input: unknown; ok: boolean; errorCode?: string };
  failWith?: { errorCode: string; message: string };
  delayMs?: number;
}

/** Deterministic scripted test double for CI L2 testing without live LLM keys (M1-05). */
export class FakeHarnessAdapter implements AgentAdapter {
  readonly kind: RuntimeKind;
  readonly capabilities: AdapterCapabilities;
  private readonly scripts: FakeTurnScript[];
  private scriptCursor = 0;
  readonly receivedPrompts: string[] = [];
  readonly receivedImages: TurnImageAttachment[][] = [];
  readonly receivedSystemAppendices: string[] = [];
  readonly receivedSteers: string[] = [];
  readonly receivedCompactInstructions: string[] = [];
  private readonly contextWindowOverride?: number;

  constructor(opts?: {
    kind?: RuntimeKind;
    supportsSteer?: boolean;
    scripts?: FakeTurnScript[];
    contextWindowOverride?: number;
  }) {
    this.kind = opts?.kind ?? 'pi';
    this.capabilities = {
      supportsSteer: opts?.supportsSteer ?? true,
      supportsResume: true,
      supportsNativeMcp: true,
      supportsPolicyHook: true,
      supportsCompact: true,
    };
    this.scripts = opts?.scripts ?? [{ deltas: ['Done.'] }];
    if (opts?.contextWindowOverride !== undefined) {
      this.contextWindowOverride = opts.contextWindowOverride;
    }
  }

  async startSession(input: StartAdapterSessionInput): Promise<AdapterSessionHandle> {
    if (input.startupSignal?.aborted) throw new AgentStartupStoppedError();
    if (input.systemAppendix) this.receivedSystemAppendices.push(input.systemAppendix);
    const nativeSessionId = input.resumeNativeSessionId ?? `fake_${this.kind}_${createPrefixedId(ID_PREFIXES.session)}`;
    const self = this;

    return {
      sessionId: input.sessionId,
      harness: this.kind,
      nativeSessionId,

      async sendTurn(turnId, prompt, onEvent, opts) {
        self.receivedPrompts.push(prompt);
        self.receivedImages.push(opts?.images ? [...opts.images] : []);
        const script = self.scripts[Math.min(self.scriptCursor++, self.scripts.length - 1)] ?? { deltas: ['OK'] };
        onEvent({
          type: 'turn.started',
          turnId,
          ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
        });
        if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs));
        for (const t of script.thinking ?? []) {
          onEvent({ type: 'assistant.thinking.delta', turnId, text: t });
        }
        if (script.toolCall) {
          const toolCallId = `tc_${Date.now()}`;
          onEvent({
            type: 'tool.call.started',
            turnId,
            toolCallId,
            toolName: script.toolCall.toolName,
            input: script.toolCall.input,
          });
          onEvent({
            type: 'tool.call.completed',
            turnId,
            toolCallId,
            toolName: script.toolCall.toolName,
            ok: script.toolCall.ok,
            ...(script.toolCall.errorCode ? { errorCode: script.toolCall.errorCode } : {}),
          });
        }
        if (script.failWith) {
          onEvent({
            type: 'turn.failed',
            turnId,
            ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
            errorCode: script.failWith.errorCode,
            message: script.failWith.message,
          });
          return;
        }
        let full = '';
        for (const d of script.deltas ?? []) {
          full += d;
          onEvent({ type: 'assistant.text.delta', turnId, text: d });
        }
        onEvent({
          type: 'turn.completed',
          turnId,
          ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
          text: full,
        });
      },

      ...(this.capabilities.supportsSteer
        ? {
            async steer(message: string) {
              self.receivedSteers.push(message);
              return { accepted: true };
            },
          }
        : {}),

      async compact(customInstructions?: string) {
        self.receivedCompactInstructions.push(customInstructions ?? '');
        return { compacted: true, summary: 'Compacted fake session context.' };
      },

      async getStats() {
        return {
          inputTokens: self.receivedPrompts.length * 100,
          outputTokens: self.receivedPrompts.length * 50,
          contextTokens: self.receivedPrompts.length * 150,
          contextWindow: self.contextWindowOverride ?? 128_000,
          messageCount: self.receivedPrompts.length * 2,
        };
      },

      async interrupt() {},
      async close() {},
    };
  }
}

interface ParsedCliLine {
  nativeSessionId?: string;
  events: CanonicalAgentEvent[];
  finalTextFallback?: string;
}

/** Real schema parser for Claude Code (`claude -p --output-format stream-json --verbose`). */
export function parseClaudeCodeJsonLine(turnId: string, rec: Record<string, unknown>): ParsedCliLine {
  const events: CanonicalAgentEvent[] = [];
  const nativeSessionId = typeof rec.session_id === 'string' ? rec.session_id : undefined;

  if (rec.type === 'assistant' && rec.message && typeof rec.message === 'object') {
    const content = (rec.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          events.push({ type: 'assistant.thinking.delta', turnId, text: block.thinking });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          events.push({ type: 'assistant.text.delta', turnId, text: block.text });
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          events.push({
            type: 'tool.call.started',
            turnId,
            toolCallId: String(block.id ?? `tc_${Date.now()}`),
            toolName: block.name,
            input: block.input,
          });
        }
      }
    }
  } else if (rec.type === 'user' && rec.message && typeof rec.message === 'object') {
    const content = (rec.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block.type === 'tool_result') {
          events.push({
            type: 'tool.call.completed',
            turnId,
            toolCallId: String(block.tool_use_id ?? ''),
            toolName: String(block.name ?? 'tool'),
            ok: !block.is_error,
            output: block.content,
          });
        }
      }
    }
  } else if (rec.type === 'result' && typeof rec.result === 'string') {
    return { ...(nativeSessionId ? { nativeSessionId } : {}), events, finalTextFallback: rec.result };
  }

  return { ...(nativeSessionId ? { nativeSessionId } : {}), events };
}

/** Real schema parser for Codex (`codex exec --json`). */
export function parseCodexJsonLine(turnId: string, rec: Record<string, unknown>): ParsedCliLine {
  const events: CanonicalAgentEvent[] = [];
  const nativeSessionId =
    typeof rec.thread_id === 'string'
      ? rec.thread_id
      : typeof rec.session_id === 'string'
        ? rec.session_id
        : undefined;

  const item = rec.item as Record<string, unknown> | undefined;
  if (rec.type === 'item.started' && item) {
    if (item.type === 'command_execution' || item.type === 'mcp_tool_call' || item.type === 'file_change') {
      events.push({
        type: 'tool.call.started',
        turnId,
        toolCallId: String(item.id ?? `tc_${Date.now()}`),
        toolName: String(item.tool ?? item.type),
        input: item.command ?? item.arguments ?? item.changes ?? item,
      });
    }
  } else if (rec.type === 'item.completed' && item) {
    if (item.type === 'reasoning' && typeof item.text === 'string') {
      events.push({ type: 'assistant.thinking.delta', turnId, text: item.text });
    } else if (item.type === 'agent_message' && typeof item.text === 'string') {
      events.push({ type: 'assistant.text.delta', turnId, text: item.text });
    } else if (item.type === 'command_execution' || item.type === 'mcp_tool_call' || item.type === 'file_change') {
      events.push({
        type: 'tool.call.completed',
        turnId,
        toolCallId: String(item.id ?? ''),
        toolName: String(item.tool ?? item.type),
        ok: item.status !== 'failed' && item.exit_code !== 1,
        output: item.aggregated_output ?? item.result ?? item.changes,
      });
    }
  } else if (typeof rec.text === 'string') {
    events.push({ type: 'assistant.text.delta', turnId, text: rec.text });
  }

  return { ...(nativeSessionId ? { nativeSessionId } : {}), events };
}

/** Real schema parser for OpenCode (`opencode run --format json`). */
export function parseOpenCodeJsonLine(turnId: string, rec: Record<string, unknown>): ParsedCliLine {
  const events: CanonicalAgentEvent[] = [];
  const nativeSessionId =
    typeof rec.sessionID === 'string'
      ? rec.sessionID
      : typeof rec.session_id === 'string'
        ? rec.session_id
        : undefined;
  const part = rec.part as Record<string, unknown> | undefined;

  if (rec.type === 'text' && typeof part?.text === 'string') {
    events.push({ type: 'assistant.text.delta', turnId, text: part.text });
  } else if (rec.type === 'reasoning' && typeof part?.text === 'string') {
    events.push({ type: 'assistant.thinking.delta', turnId, text: part.text });
  } else if (rec.type === 'tool_use' && part) {
    const state = (part.state ?? {}) as Record<string, unknown>;
    const toolName = String(part.tool ?? 'tool');
    const toolCallId = String(part.callID ?? part.id ?? `tc_${Date.now()}`);
    events.push({
      type: 'tool.call.started',
      turnId,
      toolCallId,
      toolName,
      input: state.input ?? part.input,
    });
    if (state.status === 'completed' || state.status === 'error') {
      events.push({
        type: 'tool.call.completed',
        turnId,
        toolCallId,
        toolName,
        ok: state.status === 'completed',
        output: state.output ?? state.error,
      });
    }
  } else if (rec.type === 'error') {
    const errObj = rec.error as { message?: string; data?: { message?: string } } | undefined;
    events.push({
      type: 'turn.failed',
      turnId,
      errorCode: 'INTERNAL_ERROR',
      message: errObj?.data?.message ?? errObj?.message ?? JSON.stringify(rec.error ?? rec),
    });
  }

  return { ...(nativeSessionId ? { nativeSessionId } : {}), events };
}

/** Shared CLI subprocess helper for external JSONL harnesses (Claude Code / Codex / OpenCode / ACP). */
function createCliJsonlAdapter(config: {
  kind: 'claude-code' | 'codex' | 'opencode' | 'acp';
  binary: string;
  buildArgs: (opts: {
    prompt: string;
    workingDir: string;
    permissionMode: PermissionMode;
    resumeId?: string;
  }) => string[];
  parseLine: (turnId: string, rec: Record<string, unknown>) => ParsedCliLine;
  capabilities: AdapterCapabilities;
}): AgentAdapter {
  return {
    kind: config.kind,
    capabilities: config.capabilities,

    async startSession(input) {
      if (input.startupSignal?.aborted) throw new AgentStartupStoppedError();
      let nativeSessionId = input.resumeNativeSessionId;
      let activeChild: ChildProcess | null = null;
      let interrupted = false;

      return {
        sessionId: input.sessionId,
        harness: config.kind,
        get nativeSessionId() {
          return nativeSessionId;
        },

        async sendTurn(turnId, prompt, onEvent, opts) {
          interrupted = false;
          onEvent({
            type: 'turn.started',
            turnId,
            ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
          });

          const resolvedBin = resolveBinaryOnPath(config.binary) ?? config.binary;
          const args = config.buildArgs({
            prompt,
            workingDir: path.resolve(input.workingDir),
            permissionMode: input.permissionMode,
            ...(nativeSessionId ? { resumeId: nativeSessionId } : {}),
          });
          // On Windows, .cmd/.bat shims require shell: true or cmd.exe wrapper
          const needsShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedBin);
          const child = spawn(resolvedBin, args, {
            cwd: path.resolve(input.workingDir),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            shell: needsShell,
          });
          activeChild = child;

          let text = '';
          let finalTextFallback = '';
          let stdoutBuf = '';
          let stderrTail = '';
          let sawExplicitFailure = false;

          await new Promise<void>((resolve) => {
            const handleLine = (rawLine: string) => {
              const line = rawLine.replace(/\r$/, '').trim();
              if (!line) return;
              try {
                const rec = JSON.parse(line) as Record<string, unknown>;
                const parsed = config.parseLine(turnId, rec);
                if (parsed.nativeSessionId) nativeSessionId = parsed.nativeSessionId;
                if (parsed.finalTextFallback) finalTextFallback = parsed.finalTextFallback;
                for (const ev of parsed.events) {
                  if (ev.type === 'assistant.text.delta') text += ev.text;
                  if (ev.type === 'turn.failed') sawExplicitFailure = true;
                  onEvent(ev);
                }
              } catch {
                text += `${line}\n`;
                onEvent({ type: 'assistant.text.delta', turnId, text: `${line}\n` });
              }
            };

            child.stdout?.on('data', (chunk: Buffer) => {
              stdoutBuf += chunk.toString('utf8');
              let idx: number;
              while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
                handleLine(stdoutBuf.slice(0, idx));
                stdoutBuf = stdoutBuf.slice(idx + 1);
              }
            });

            child.stderr?.on('data', (chunk: Buffer) => {
              stderrTail = (stderrTail + redactString(chunk.toString('utf8'))).slice(-4096);
            });

            child.on('error', (err) => {
              activeChild = null;
              onEvent({
                type: 'turn.failed',
                turnId,
                ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                errorCode: 'NODE_OFFLINE',
                message: `Harness "${config.kind}" binary "${config.binary}" failed to start: ${err.message}`,
              });
              resolve();
            });

            child.on('exit', (code) => {
              activeChild = null;
              if (stdoutBuf.trim()) handleLine(stdoutBuf);
              const effectiveText = text || finalTextFallback;
              if (interrupted) {
                onEvent({
                  type: 'turn.interrupted',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  reason: 'user_interrupt',
                });
              } else if (code === 0 && !sawExplicitFailure) {
                onEvent({
                  type: 'turn.completed',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  text: effectiveText,
                });
              } else if (!sawExplicitFailure) {
                const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-400)}` : '';
                onEvent({
                  type: 'turn.failed',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  errorCode: 'INTERNAL_ERROR',
                  message: `Harness "${config.kind}" exited with code ${code ?? -1}${detail}`,
                });
              }
              resolve();
            });
          });
        },

        async interrupt() {
          interrupted = true;
          killCliPidTree(activeChild?.pid);
        },

        async close() {
          killCliPidTree(activeChild?.pid);
          activeChild = null;
        },
      };
    },
  };
}

export function createClaudeCodeAdapter(binary = 'claude'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'claude-code',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: ({ prompt, permissionMode, resumeId }) => {
      const permArgs =
        permissionMode === 'read-only'
          ? ['--permission-mode', 'plan']
          : permissionMode === 'full-access'
            ? ['--dangerously-skip-permissions']
            : ['--permission-mode', 'acceptEdits'];
      return [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        ...permArgs,
        ...(resumeId ? ['--resume', resumeId] : []),
      ];
    },
    parseLine: parseClaudeCodeJsonLine,
  });
}

export function createCodexAdapter(binary = 'codex'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'codex',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: ({ prompt, permissionMode, resumeId }) => {
      if (resumeId) {
        return ['exec', 'resume', resumeId, '--json', prompt];
      }
      const permArgs =
        permissionMode === 'read-only'
          ? ['-s', 'read-only']
          : permissionMode === 'full-access'
            ? ['--dangerously-bypass-approvals-and-sandbox']
            : ['--full-auto'];
      return ['exec', '--json', ...permArgs, prompt];
    },
    parseLine: parseCodexJsonLine,
  });
}

export function createOpenCodeAdapter(binary = 'opencode'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'opencode',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: ({ prompt, workingDir, permissionMode, resumeId }) => [
      'run',
      '--format',
      'json',
      '--dir',
      workingDir,
      '--thinking',
      ...(permissionMode === 'full-access' ? ['--auto'] : []),
      ...(resumeId ? ['-s', resumeId] : []),
      prompt,
    ],
    parseLine: parseOpenCodeJsonLine,
  });
}

export function createAcpAdapter(binary = 'acp-agent'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'acp',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: ({ prompt }) => ['--prompt', prompt],
    parseLine: (turnId, rec) => {
      const events: CanonicalAgentEvent[] = [];
      if (typeof rec.text === 'string') events.push({ type: 'assistant.text.delta', turnId, text: rec.text });
      else if (typeof rec.result === 'string') events.push({ type: 'assistant.text.delta', turnId, text: rec.result });
      return { ...(typeof rec.session_id === 'string' ? { nativeSessionId: rec.session_id } : {}), events };
    },
  });
}
