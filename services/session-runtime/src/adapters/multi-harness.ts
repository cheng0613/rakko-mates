import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ID_PREFIXES, createPrefixedId, type RuntimeKind } from '@rakko/contracts';

/** Cross-platform PATH probe for external CLI binaries (zero shell execution). */
export function isBinaryOnPath(binary: string): boolean {
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary.toLowerCase().endsWith(ext.toLowerCase()) ? binary : `${binary}${ext}`);
      if (fs.existsSync(candidate)) return true;
    }
  }
  return false;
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
import {
  AgentStartupStoppedError,
  type AdapterCapabilities,
  type AdapterSessionHandle,
  type AgentAdapter,
  type CanonicalAgentEvent,
  type StartAdapterSessionInput,
} from './types.js';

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
  readonly receivedSteers: string[] = [];

  constructor(opts?: {
    kind?: RuntimeKind;
    supportsSteer?: boolean;
    scripts?: FakeTurnScript[];
  }) {
    this.kind = opts?.kind ?? 'pi';
    this.capabilities = {
      supportsSteer: opts?.supportsSteer ?? true,
      supportsResume: true,
      supportsNativeMcp: true,
      supportsPolicyHook: true,
    };
    this.scripts = opts?.scripts ?? [{ deltas: ['Done.'] }];
  }

  async startSession(input: StartAdapterSessionInput): Promise<AdapterSessionHandle> {
    if (input.startupSignal?.aborted) throw new AgentStartupStoppedError();
    const nativeSessionId = input.resumeNativeSessionId ?? `fake_${this.kind}_${createPrefixedId(ID_PREFIXES.session)}`;
    const self = this;

    return {
      sessionId: input.sessionId,
      harness: this.kind,
      nativeSessionId,

      async sendTurn(turnId, prompt, onEvent, opts) {
        self.receivedPrompts.push(prompt);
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

      async interrupt() {},
      async close() {},
    };
  }
}

/** Shared CLI subprocess helper for external JSONL harnesses (Claude Code / Codex). */
function createCliJsonlAdapter(config: {
  kind: 'claude-code' | 'codex' | 'acp';
  binary: string;
  buildArgs: (prompt: string, resumeId?: string) => string[];
  capabilities: AdapterCapabilities;
}): AgentAdapter {
  return {
    kind: config.kind,
    capabilities: config.capabilities,

    async startSession(input) {
      if (input.startupSignal?.aborted) throw new AgentStartupStoppedError();
      let nativeSessionId = input.resumeNativeSessionId;
      let activeChild: ChildProcess | null = null;

      return {
        sessionId: input.sessionId,
        harness: config.kind,
        get nativeSessionId() {
          return nativeSessionId;
        },

        async sendTurn(turnId, prompt, onEvent, opts) {
          onEvent({
            type: 'turn.started',
            turnId,
            ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
          });

          const child = spawn(config.binary, config.buildArgs(prompt, nativeSessionId), {
            cwd: input.workingDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          activeChild = child;

          let text = '';
          let buffer = '';
          await new Promise<void>((resolve) => {
            child.stdout?.on('data', (chunk: Buffer) => {
              buffer += chunk.toString('utf8');
              let idx: number;
              while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
                buffer = buffer.slice(idx + 1);
                if (!line) continue;
                try {
                  const rec = JSON.parse(line) as Record<string, unknown>;
                  if (typeof rec.session_id === 'string') nativeSessionId = rec.session_id;
                  if (rec.type === 'tool_use' && typeof rec.name === 'string') {
                    onEvent({
                      type: 'tool.call.started',
                      turnId,
                      toolCallId: String(rec.id ?? `tc_${Date.now()}`),
                      toolName: rec.name,
                      input: rec.input,
                    });
                  } else if (rec.type === 'tool_result') {
                    onEvent({
                      type: 'tool.call.completed',
                      turnId,
                      toolCallId: String(rec.tool_use_id ?? ''),
                      toolName: String(rec.name ?? 'tool'),
                      ok: !rec.is_error,
                      output: rec.content,
                    });
                  } else if (typeof rec.result === 'string') {
                    text += rec.result;
                    onEvent({ type: 'assistant.text.delta', turnId, text: rec.result });
                  } else if (typeof rec.text === 'string') {
                    text += rec.text;
                    onEvent({ type: 'assistant.text.delta', turnId, text: rec.text });
                  }
                } catch {
                  text += `${line}\n`;
                  onEvent({ type: 'assistant.text.delta', turnId, text: `${line}\n` });
                }
              }
            });

            child.on('error', (err) => {
              activeChild = null;
              onEvent({
                type: 'turn.failed',
                turnId,
                ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                errorCode: 'NODE_OFFLINE',
                message: `Harness "${config.kind}" binary "${config.binary}" failed: ${err.message}`,
              });
              resolve();
            });

            child.on('exit', (code) => {
              activeChild = null;
              if (code === 0) {
                onEvent({
                  type: 'turn.completed',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  text,
                });
              } else {
                onEvent({
                  type: 'turn.failed',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  errorCode: 'INTERNAL_ERROR',
                  message: `Harness "${config.kind}" exited with code ${code ?? -1}`,
                });
              }
              resolve();
            });
          });
        },

        async interrupt() {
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
    buildArgs: (prompt, resumeId) => [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      ...(resumeId ? ['--resume', resumeId] : []),
    ],
  });
}

export function createCodexAdapter(binary = 'codex'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'codex',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: (prompt) => ['exec', '--json', prompt],
  });
}

export function createAcpAdapter(binary = 'acp-agent'): AgentAdapter {
  return createCliJsonlAdapter({
    kind: 'acp',
    binary,
    capabilities: { supportsSteer: false, supportsResume: true, supportsNativeMcp: true, supportsPolicyHook: false },
    buildArgs: (prompt) => ['--prompt', prompt],
  });
}
