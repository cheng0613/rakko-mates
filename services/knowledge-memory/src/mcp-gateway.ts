import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { RakkoError, type McpTransportKind } from '@rakko/contracts';

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerSecrets {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface McpRuntimeTarget {
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  url?: string;
  secrets: McpServerSecrets;
}

export interface McpTransportDriver {
  listTools(target: McpRuntimeTarget, timeoutMs?: number): Promise<DiscoveredMcpTool[]>;
  callTool(
    target: McpRuntimeTarget,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ isError: boolean; content: unknown }>;
}

const STRIP_HOST_ENVS = ['RAKKO_MASTER_KEY', 'RAKKO_INTERNAL_SECRET', 'RAKKO_LOCAL_ACCESS_TOKEN'];

/** Deterministic deep key-sorted JSON stringify for SHA-256 anti-poisoning fingerprints (KM-05). */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${canonicalJsonStringify(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

/** Computes canonical SHA-256 fingerprint over (name, description, inputSchema) to detect MCP tool poisoning (KM-05). */
export function computeMcpToolFingerprint(tool: DiscoveredMcpTool): {
  inputSchemaJson: string;
  sha256: string;
} {
  const inputSchemaJson = canonicalJsonStringify(tool.inputSchema ?? { type: 'object', properties: {} });
  const canonicalPayload = canonicalJsonStringify({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: JSON.parse(inputSchemaJson),
  });
  const sha256 = crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
  return { inputSchemaJson, sha256 };
}

function killPidTreeBestEffort(pid: number | undefined): void {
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
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
}

async function runStdioJsonRpcSession<T>(
  target: McpRuntimeTarget,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  if (!target.command?.trim()) {
    throw new RakkoError('INVALID_PARAMS', 'stdio MCP server requires a command');
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIP_HOST_ENVS) delete env[key];
  if (target.secrets.env) {
    for (const [k, v] of Object.entries(target.secrets.env)) {
      env[k] = v;
    }
  }

  return await new Promise<T>((resolve, reject) => {
    const child = spawn(target.command!, target.args ?? [], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let stdoutBuf = '';
    let stderrTail = '';
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      killPidTreeBestEffort(child.pid);
      if (err) reject(err);
      else resolve(value as T);
    };

    const timer = setTimeout(() => {
      finish(new RakkoError('NODE_OFFLINE', `MCP stdio request "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on('error', (err) => {
      finish(new RakkoError('NODE_OFFLINE', `Failed to spawn MCP stdio server: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (!settled) {
        finish(
          new RakkoError(
            'NODE_OFFLINE',
            `MCP stdio server exited (code ${code ?? 'null'}) before responding${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
          ),
        );
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1024);
    });

    const sendJson = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`, 'utf8');
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      let nl = stdoutBuf.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).replace(/\r$/, '').trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf('\n');
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const errMsg = (msg.error as { message?: string }).message ?? 'MCP initialize failed';
            finish(new RakkoError('INTERNAL_ERROR', errMsg));
            return;
          }
          sendJson({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          sendJson({ jsonrpc: '2.0', id: 2, method, params });
        } else if (msg.id === 2) {
          if (msg.error) {
            const errMsg = (msg.error as { message?: string }).message ?? `MCP method ${method} failed`;
            finish(new RakkoError('INTERNAL_ERROR', errMsg));
            return;
          }
          finish(null, msg.result as T);
          return;
        }
      }
    });

    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'rakko-knowledge-memory', version: '0.1.0' },
      },
    });
  });
}

async function postStreamableHttpRpc<T>(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  sessionId?: string,
): Promise<{ result?: T; sessionId?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const nextSessionId = resp.headers.get('mcp-session-id') ?? sessionId;
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new RakkoError('NODE_OFFLINE', `MCP HTTP server returned ${resp.status}: ${txt.slice(0, 240)}`);
    }
    const ct = resp.headers.get('content-type') ?? '';
    const raw = await resp.text();
    if (!raw.trim()) {
      return { ...(nextSessionId ? { sessionId: nextSessionId } : {}) };
    }

    let parsed: Record<string, unknown> | null = null;
    if (ct.includes('text/event-stream')) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const candidate = JSON.parse(payload) as Record<string, unknown>;
          if ('result' in candidate || 'error' in candidate) parsed = candidate;
        } catch {
          // Ignore non-JSON SSE chunks
        }
      }
    } else {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    }

    if (parsed?.error) {
      const errMsg = (parsed.error as { message?: string }).message ?? 'MCP HTTP RPC error';
      throw new RakkoError('INTERNAL_ERROR', errMsg);
    }
    return {
      result: parsed?.result as T,
      ...(nextSessionId ? { sessionId: nextSessionId } : {}),
    };
  } catch (err) {
    if (err instanceof RakkoError) throw err;
    throw new RakkoError('NODE_OFFLINE', `MCP HTTP call failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function runHttpJsonRpcSession<T>(
  target: McpRuntimeTarget,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  if (!target.url?.trim()) {
    throw new RakkoError('INVALID_PARAMS', 'streamable-http MCP server requires a url');
  }
  const headers = target.secrets.headers ?? {};
  const initRes = await postStreamableHttpRpc(
    target.url,
    headers,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'rakko-knowledge-memory', version: '0.1.0' },
      },
    },
    timeoutMs,
  );
  const callRes = await postStreamableHttpRpc<T>(
    target.url,
    headers,
    { jsonrpc: '2.0', id: 2, method, params },
    timeoutMs,
    initRes.sessionId,
  );
  return callRes.result as T;
}

/** Default zero-dependency MCP JSON-RPC 2.0 client supporting stdio & streamable-http. */
export const defaultMcpTransportDriver: McpTransportDriver = {
  async listTools(target, timeoutMs) {
    const res =
      target.transport === 'stdio'
        ? await runStdioJsonRpcSession<{ tools?: Array<Record<string, unknown>> }>(target, 'tools/list', {}, timeoutMs)
        : await runHttpJsonRpcSession<{ tools?: Array<Record<string, unknown>> }>(target, 'tools/list', {}, timeoutMs);

    const rawTools = Array.isArray(res?.tools) ? res.tools : [];
    return rawTools
      .filter((t) => typeof t.name === 'string' && t.name.trim().length > 0)
      .map((t) => ({
        name: String(t.name),
        description: typeof t.description === 'string' ? t.description : '',
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
            ? (t.inputSchema as Record<string, unknown>)
            : { type: 'object', properties: {} },
      }));
  },

  async callTool(target, toolName, args, timeoutMs) {
    const res =
      target.transport === 'stdio'
        ? await runStdioJsonRpcSession<{ isError?: boolean; content?: unknown }>(
            target,
            'tools/call',
            { name: toolName, arguments: args },
            timeoutMs,
          )
        : await runHttpJsonRpcSession<{ isError?: boolean; content?: unknown }>(
            target,
            'tools/call',
            { name: toolName, arguments: args },
            timeoutMs,
          );
    return {
      isError: Boolean(res?.isError),
      content: res?.content ?? res ?? null,
    };
  },
};
