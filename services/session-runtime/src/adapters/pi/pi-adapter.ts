import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactString } from '@rakko/service-kit';
import { StrictLfJsonlFramer } from './lf-framer.js';
import {
  AgentStartupStoppedError,
  type AdapterCapabilities,
  type AdapterSessionHandle,
  type AgentAdapter,
  type CanonicalAgentEvent,
  type StartAdapterSessionInput,
} from '../types.js';

const STRIP_API_KEY_ENVS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'RAKKO_LLM_API_KEY',
  'RAKKO_MASTER_KEY',
];

/** Generates the rakko-pi-bridge extension loaded by `pi --mode rpc` (RT-02 / RT-03 / RT-06). */
export function buildPiBridgeExtensionSource(modelId: string): string {
  return `import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const proxyUrl = process.env.RAKKO_PROXY_URL;
  const sessionToken = process.env.RAKKO_SESSION_TOKEN ?? "";
  const reasoningEffort = process.env.RAKKO_REASONING_EFFORT ?? "";
  const policyUrl = process.env.RAKKO_POLICY_URL;
  const forgeUrl = process.env.RAKKO_FORGE_URL;
  const questionUrl = process.env.RAKKO_QUESTION_URL;
  const kmUrl = process.env.RAKKO_KM_URL;
  const appendixPath = process.env.RAKKO_SYSTEM_APPENDIX_PATH;

  if (proxyUrl) {
    pi.registerProvider("rakko-proxy", {
      baseUrl: proxyUrl,
      apiKey: "rakko-ephemeral-session-token",
      headers: {
        "x-rakko-session-token": sessionToken,
        ...(reasoningEffort ? { "x-rakko-reasoning-effort": reasoningEffort } : {}),
      },
      api: "openai-completions",
      models: [
        {
          id: ${JSON.stringify(modelId)},
          name: ${JSON.stringify(modelId)},
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 16384,
        },
      ],
    });
  }

  if (appendixPath) {
    let appendixText = "";
    try {
      appendixText = fs.readFileSync(appendixPath, "utf8").trim();
    } catch {
      appendixText = "";
    }
    if (appendixText) {
      pi.on("before_agent_start", (event) => {
        if (!event.systemPrompt.includes(appendixText)) {
          return { systemPrompt: event.systemPrompt + "\\n\\n" + appendixText };
        }
      });
    }
  }

  if (policyUrl) {
    pi.on("tool_call", async (event) => {
      try {
        const resp = await fetch(policyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-rakko-session-token": sessionToken,
          },
          body: JSON.stringify({ toolName: event.toolName, input: event.input }),
        });
        if (!resp.ok) {
          return { block: true, reason: "Host policy endpoint rejected request (HTTP " + resp.status + ")" };
        }
        const verdict = (await resp.json()) as { allow: boolean; reason?: string };
        if (!verdict.allow) {
          return { block: true, reason: verdict.reason ?? "Blocked by Rakko host policy" };
        }
      } catch (err) {
        return {
          block: true,
          reason: "Host policy check failed (fail-closed): " + (err instanceof Error ? err.message : String(err)),
        };
      }
    });
  }

  // rakko_app_forge tools (APP-04): Agent can validate manifests & pack draft/beta previews only (never stable/auto-approve)
  if (forgeUrl && typeof (pi as any).registerTool === "function") {
    const callForge = async (endpoint: string, body: Record<string, unknown>) => {
      const resp = await fetch(forgeUrl + endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rakko-session-token": sessionToken,
        },
        body: JSON.stringify(body),
      });
      const json = (await resp.json()) as { ok: boolean; result?: unknown; error?: { code?: string; message?: string } };
      if (!resp.ok || !json.ok) {
        throw new Error((json.error && json.error.message) || ("Forge error HTTP " + resp.status));
      }
      return json.result;
    };

    (pi as any).registerTool({
      name: "app_validate_manifest",
      label: "Validate Rakko App Manifest",
      description: "Run pre-flight validation on a local Rakko micro-app directory (rakko.app.json, MIME whitelist, size/file limits, and 8-dimension capability diff).",
      promptSnippet: "app_validate_manifest(sourceDir): validate rakko.app.json and static files before packaging.",
      parameters: {
        type: "object",
        properties: {
          sourceDir: { type: "string", description: "Absolute or workspace-relative directory containing rakko.app.json" },
        },
        required: ["sourceDir"],
      },
      async execute(_id: string, params: { sourceDir: string }) {
        const result = await callForge("/validate", { sourceDir: params.sourceDir });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
      },
    });

    (pi as any).registerTool({
      name: "app_pack_draft",
      label: "Pack Rakko App Draft Preview",
      description: "Pack a local micro-app directory into an isolated draft or beta preview release. Cannot promote to stable or auto-approve permissions (APP-04).",
      promptSnippet: "app_pack_draft(sourceDir, targetChannel?, changelog?, devDraftReload?): pack & publish micro-app preview to draft/beta.",
      parameters: {
        type: "object",
        properties: {
          sourceDir: { type: "string", description: "Directory containing rakko.app.json and app files" },
          targetChannel: { type: "string", enum: ["draft", "beta"], description: "Preview channel (draft or beta only)" },
          changelog: { type: "string", description: "Optional release notes" },
          devDraftReload: { type: "boolean", description: "Allow refreshing an existing draft version in place" },
        },
        required: ["sourceDir"],
      },
      async execute(_id: string, params: Record<string, unknown>) {
        const result = await callForge("/pack-draft", params);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
      },
    });
  }

  // Non-blocking async user decision prompt tool (RT-02 / A2-02)
  if (questionUrl && typeof (pi as any).registerTool === "function") {
    (pi as any).registerTool({
      name: "ask_user_question_async",
      label: "Ask User Question (Async)",
      description: "Post a structured decision question to the user without blocking the host event loop. Use when clarification or a choice is needed.",
      promptSnippet: "ask_user_question_async(prompt, options?): send an async decision card to the user UI.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Clear question for the user" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Optional quick-select choices",
          },
        },
        required: ["prompt"],
      },
      async execute(_id: string, params: { prompt: string; options?: string[] }) {
        const resp = await fetch(questionUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-rakko-session-token": sessionToken,
          },
          body: JSON.stringify({ prompt: params.prompt, options: Array.isArray(params.options) ? params.options : [] }),
        });
        const json = (await resp.json()) as { ok: boolean; result?: unknown; error?: { message?: string } };
        if (!resp.ok || !json.ok) {
          throw new Error((json.error && json.error.message) || ("Question endpoint HTTP " + resp.status));
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...((json.result as Record<string, unknown>) ?? {}),
                note: "Question sent to the user UI asynchronously. Pause dependent work until the user responds.",
              }),
            },
          ],
          details: json.result,
        };
      },
    });
  }

  // Stage A4: Knowledge-Memory, Skills & External MCP Gateway progressive tools (KM-01 / KM-04 / KM-05)
  if (kmUrl && typeof (pi as any).registerTool === "function") {
    const callKm = async (endpoint: string, body: Record<string, unknown>) => {
      const resp = await fetch(kmUrl + endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rakko-session-token": sessionToken,
        },
        body: JSON.stringify(body),
      });
      const json = (await resp.json()) as { ok: boolean; result?: unknown; error?: { code?: string; message?: string } };
      if (!resp.ok || !json.ok) {
        const prefix = json.error && json.error.code ? "[" + json.error.code + "] " : "";
        throw new Error(prefix + ((json.error && json.error.message) || ("KM error HTTP " + resp.status)));
      }
      return json.result;
    };

    const registerKmTool = (
      name: string,
      label: string,
      description: string,
      promptSnippet: string,
      parameters: Record<string, unknown>,
      endpoint: string,
    ) => {
      (pi as any).registerTool({
        name,
        label,
        description,
        promptSnippet,
        parameters,
        async execute(_id: string, params: Record<string, unknown>) {
          const result = await callKm(endpoint, params ?? {});
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
        },
      });
    };

    registerKmTool(
      "memory_read",
      "Read Long-Term Memory",
      "Read the full body of a user or project long-term memory entry by slug name or filename from the memory index.",
      "memory_read(name | filename, scope?): read full memory shard.",
      {
        type: "object",
        properties: {
          name: { type: "string" },
          filename: { type: "string" },
          scope: { type: "string", enum: ["user", "project"] },
        },
      },
      "/memory/read",
    );

    registerKmTool(
      "memory_search",
      "Search Long-Term Memory",
      "Search user and project long-term memories by keywords (FTS5 + CJK substring).",
      "memory_search(query, scope?, limit?): search persistent memories.",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          scope: { type: "string", enum: ["user", "project"] },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      "/memory/search",
    );

    registerKmTool(
      "memory_write",
      "Write Long-Term Memory",
      "Persist a reusable user preference, feedback rule, project context, or external reference. Forbidden for Orca Worker sessions.",
      "memory_write(category, name, title, description, body, scope?, mode?): create or update a memory entry.",
      {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["user", "project"] },
          category: { type: "string", enum: ["user", "feedback", "project", "reference"] },
          name: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          body: { type: "string" },
          mode: { type: "string", enum: ["create", "update", "upsert"] },
        },
        required: ["category", "name", "title", "description", "body"],
      },
      "/memory/write",
    );

    registerKmTool(
      "memory_delete",
      "Delete Long-Term Memory",
      "Delete an obsolete or superseded memory entry by slug name.",
      "memory_delete(name, scope?): remove a memory entry.",
      {
        type: "object",
        properties: {
          name: { type: "string" },
          scope: { type: "string", enum: ["user", "project"] },
        },
        required: ["name"],
      },
      "/memory/delete",
    );

    registerKmTool(
      "memory_consolidate",
      "Consolidate Long-Term Memories",
      "Atomically merge multiple memory entries into a single compact entry when approaching index size limits.",
      "memory_consolidate(scope, sources, target): merge memory entries.",
      {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["user", "project"] },
          sources: { type: "array", items: { type: "string" } },
          target: {
            type: "object",
            properties: {
              category: { type: "string", enum: ["user", "feedback", "project", "reference"] },
              name: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              body: { type: "string" },
            },
            required: ["category", "name", "title", "description", "body"],
          },
        },
        required: ["scope", "sources", "target"],
      },
      "/memory/consolidate",
    );

    registerKmTool(
      "skill_load",
      "Load Skill Instructions",
      "Read the full SKILL.md manual for a discovered skill slug on demand.",
      "skill_load(slug): load full instructions for a skill from the roster.",
      {
        type: "object",
        properties: { slug: { type: "string" } },
        required: ["slug"],
      },
      "/skills/load",
    );

    registerKmTool(
      "mcp_list_tools",
      "List External MCP Tools",
      "List approved tools across registered external MCP servers (lightweight roster).",
      "mcp_list_tools(serverId?): list approved external MCP tools.",
      {
        type: "object",
        properties: { serverId: { type: "string" } },
      },
      "/mcp/list-tools",
    );

    registerKmTool(
      "mcp_describe_tool",
      "Describe External MCP Tool Schema",
      "Fetch full description and JSON inputSchema for one external MCP tool before calling it.",
      "mcp_describe_tool(serverId, toolName): inspect full MCP tool schema.",
      {
        type: "object",
        properties: {
          serverId: { type: "string", description: "Server ID or slug" },
          toolName: { type: "string" },
        },
        required: ["serverId", "toolName"],
      },
      "/mcp/describe-tool",
    );

    registerKmTool(
      "mcp_call_tool",
      "Call External MCP Tool",
      "Invoke an approved external MCP tool via Rakko host gateway (credentials isolated, SHA-256 drift-protected).",
      "mcp_call_tool(serverId, toolName, arguments?): invoke external MCP tool.",
      {
        type: "object",
        properties: {
          serverId: { type: "string", description: "Server ID or slug" },
          toolName: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["serverId", "toolName"],
      },
      "/mcp/call-tool",
    );

    // Stage B0: Project Asset Hub, Lightweight FTS5 KB & Context Timeline tools (KM-03 / SEC-08)
    registerKmTool(
      "kb_search",
      "Search Project Knowledge Base",
      "Search indexed project/workspace documents (FTS5 + CJK). Returned chunks are wrapped with <retrieved_document trusted=\\"false\\"> reference tags.",
      "kb_search(query, kbSlug?, limit?): search project documents.",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          kbSlug: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      "/kb/search",
    );

    registerKmTool(
      "project_asset_list",
      "List Project Assets",
      "List static resources, documents, images, and shared artifacts (asset:// URIs) stored in the current project hub.",
      "project_asset_list(kind?, limit?): list shared project assets.",
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["static", "document", "artifact", "image"] },
          limit: { type: "number" },
        },
      },
      "/assets/list",
    );

    registerKmTool(
      "project_asset_read",
      "Read Project Asset",
      "Read a shared project asset by asset://<projectId>/<assetId> URI or asset ID.",
      "project_asset_read(uriOrId): read text content or metadata of a project asset.",
      {
        type: "object",
        properties: {
          uriOrId: { type: "string" },
        },
        required: ["uriOrId"],
      },
      "/assets/get",
    );

    registerKmTool(
      "project_asset_put",
      "Save Project Artifact / Asset",
      "Save a reusable text, markdown, code, or structured artifact into the project asset hub and receive an asset:// URI for downstream sessions or workflows.",
      "project_asset_put(name, content, kind?, mimeType?, indexInKb?, tags?): persist a project asset.",
      {
        type: "object",
        properties: {
          name: { type: "string" },
          content: { type: "string" },
          kind: { type: "string", enum: ["static", "document", "artifact", "image"] },
          mimeType: { type: "string" },
          indexInKb: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["name", "content"],
      },
      "/assets/put",
    );

    registerKmTool(
      "project_context_list",
      "List or Search Project Session Contexts",
      "Inspect prior session work ledgers (files touched, commands run, conclusions) and handover summaries archived in the current project.",
      "project_context_list(query?, limit?): read archived project session contexts.",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
      },
      "/context/list",
    );
  }
}
`;
}

export interface PiAdapterOptions {
  resolveCliPath: () => string;
  agentHomesRoot?: string;
  onStderr?: (redactedLine: string) => void;
}

function killPidTreeBestEffort(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Process may already have exited
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
}

export class PiAdapter implements AgentAdapter {
  readonly kind = 'pi' as const;
  readonly capabilities: AdapterCapabilities = {
    supportsSteer: true,
    supportsResume: true,
    supportsNativeMcp: true,
    supportsPolicyHook: true,
    supportsCompact: true,
  };

  private readonly resolveCliPath: () => string;
  private readonly agentHomesRoot: string;
  private readonly onStderr?: (line: string) => void;

  constructor(opts: PiAdapterOptions) {
    this.resolveCliPath = opts.resolveCliPath;
    this.agentHomesRoot = opts.agentHomesRoot ?? path.join(os.tmpdir(), 'rakko-pi-homes');
    if (opts.onStderr) this.onStderr = opts.onStderr;
  }

  async startSession(input: StartAdapterSessionInput): Promise<AdapterSessionHandle> {
    if (input.startupSignal?.aborted) {
      throw new AgentStartupStoppedError();
    }

    const sandbox = input.dockerSandbox;
    const hostAgentDir = sandbox
      ? path.resolve(sandbox.hostAgentDir)
      : path.join(this.agentHomesRoot, input.sessionId);
    fs.mkdirSync(hostAgentDir, { recursive: true });
    const hostBridgePath = path.join(hostAgentDir, 'rakko-pi-bridge.ts');
    fs.writeFileSync(hostBridgePath, buildPiBridgeExtensionSource(input.modelRef.modelId), 'utf8');

    let hostAppendixPath: string | undefined;
    if (input.systemAppendix?.trim()) {
      hostAppendixPath = path.join(hostAgentDir, 'system-appendix.txt');
      fs.writeFileSync(hostAppendixPath, input.systemAppendix.trim(), 'utf8');
    }

    const providerArg = input.proxyAuth ? 'rakko-proxy' : input.modelRef.providerId;
    let sessionFile: string;
    let child: ChildProcess;

    if (sandbox) {
      // Execute Pi strictly inside the isolated Docker container via `docker exec -i` (zero host env/secrets leaked).
      const cAgent = sandbox.containerAgentDir.replace(/\/+$/, '');
      const cBridgePath = `${cAgent}/rakko-pi-bridge.ts`;
      const cAppendixPath = hostAppendixPath ? `${cAgent}/system-appendix.txt` : undefined;
      sessionFile =
        input.resumeNativeSessionId && input.resumeNativeSessionId.startsWith(`${cAgent}/`)
          ? input.resumeNativeSessionId
          : `${cAgent}/session.jsonl`;

      const dockerArgs: string[] = [
        'exec',
        '-i',
        '-w',
        sandbox.containerWorkspaceDir,
        '-e',
        `HOME=${cAgent}`,
        '-e',
        `RAKKO_PERMISSION_MODE=${input.permissionMode}`,
      ];
      if (input.proxyAuth) {
        dockerArgs.push('-e', `RAKKO_PROXY_URL=${input.proxyAuth.baseUrl}`);
        dockerArgs.push('-e', `RAKKO_SESSION_TOKEN=${input.proxyAuth.sessionToken}`);
      }
      if (input.policyEndpointUrl) dockerArgs.push('-e', `RAKKO_POLICY_URL=${input.policyEndpointUrl}`);
      if (input.forgeEndpointUrl) dockerArgs.push('-e', `RAKKO_FORGE_URL=${input.forgeEndpointUrl}`);
      if (input.questionEndpointUrl) dockerArgs.push('-e', `RAKKO_QUESTION_URL=${input.questionEndpointUrl}`);
      if (input.kmEndpointUrl) dockerArgs.push('-e', `RAKKO_KM_URL=${input.kmEndpointUrl}`);
      if (cAppendixPath) dockerArgs.push('-e', `RAKKO_SYSTEM_APPENDIX_PATH=${cAppendixPath}`);
      if (input.reasoningEffort) dockerArgs.push('-e', `RAKKO_REASONING_EFFORT=${input.reasoningEffort}`);

      dockerArgs.push(
        sandbox.containerId,
        'node',
        sandbox.containerPiCliPath,
        '--mode',
        'rpc',
        '--session',
        sessionFile,
        '--no-extensions',
        '-e',
        cBridgePath,
        '--agent-dir',
        cAgent,
        '--provider',
        providerArg,
        '--model',
        input.modelRef.modelId,
      );

      child = spawn('docker', dockerArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      const cliPath = this.resolveCliPath();
      sessionFile =
        input.resumeNativeSessionId && input.resumeNativeSessionId.endsWith('.jsonl')
          ? input.resumeNativeSessionId
          : path.join(hostAgentDir, 'session.jsonl');

      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of STRIP_API_KEY_ENVS) delete childEnv[key];
      if (input.proxyAuth) {
        childEnv.RAKKO_PROXY_URL = input.proxyAuth.baseUrl;
        childEnv.RAKKO_SESSION_TOKEN = input.proxyAuth.sessionToken;
      }
      if (input.policyEndpointUrl) {
        childEnv.RAKKO_POLICY_URL = input.policyEndpointUrl;
      }
      if (input.forgeEndpointUrl) {
        childEnv.RAKKO_FORGE_URL = input.forgeEndpointUrl;
      }
      if (input.questionEndpointUrl) {
        childEnv.RAKKO_QUESTION_URL = input.questionEndpointUrl;
      }
      if (input.kmEndpointUrl) {
        childEnv.RAKKO_KM_URL = input.kmEndpointUrl;
      }
      if (hostAppendixPath) {
        childEnv.RAKKO_SYSTEM_APPENDIX_PATH = hostAppendixPath;
      }
      if (input.reasoningEffort) {
        childEnv.RAKKO_REASONING_EFFORT = input.reasoningEffort;
      }
      childEnv.RAKKO_PERMISSION_MODE = input.permissionMode;

      // Persistent --session JSONL enables native multi-turn continuity across restarts & idle release.
      const args = [
        cliPath,
        '--mode',
        'rpc',
        '--session',
        sessionFile,
        '--no-extensions',
        '-e',
        hostBridgePath,
        '--agent-dir',
        hostAgentDir,
        '--provider',
        providerArg,
        '--model',
        input.modelRef.modelId,
      ];

      child = spawn(process.execPath, args, {
        cwd: path.resolve(input.workingDir),
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }

    const framer = new StrictLfJsonlFramer();
    const listeners = new Set<(rec: Record<string, unknown>) => void>();
    let stderrTail = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const frame of framer.push(chunk)) {
        if (frame.ok) {
          for (const fn of listeners) fn(frame.record);
        } else {
          for (const fn of listeners) fn({ type: 'host_frame_error', code: frame.code, error: frame.error });
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const safe = redactString(chunk.toString('utf8'));
      stderrTail = (stderrTail + safe).slice(-2048);
      this.onStderr?.(safe);
    });

    const sendCmd = (cmd: Record<string, unknown>) => {
      if (!child.stdin?.writable) throw new Error('Pi RPC stdin is closed');
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
    };

    const waitForRecord = (pred: (rec: Record<string, unknown>) => boolean, timeoutMs = 15_000) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const onAbort = () => {
          cleanup();
          killPidTreeBestEffort(child.pid);
          reject(new AgentStartupStoppedError());
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('Pi RPC handshake timeout'));
        }, timeoutMs);
        const onRec = (rec: Record<string, unknown>) => {
          if (pred(rec)) {
            cleanup();
            resolve(rec);
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          listeners.delete(onRec);
          input.startupSignal?.removeEventListener('abort', onAbort);
        };
        listeners.add(onRec);
        input.startupSignal?.addEventListener('abort', onAbort, { once: true });
      });

    // Handshake: get_state
    const handshakeId = `hs_${Date.now()}`;
    sendCmd({ id: handshakeId, type: 'get_state' });
    const stateRes = await waitForRecord((r) => r.id === handshakeId);
    if (stateRes.success !== true) {
      killPidTreeBestEffort(child.pid);
      throw new Error(`Pi get_state handshake failed: ${JSON.stringify(stateRes)}`);
    }

    let cmdSeq = 1;
    let abortRequested = false;

    const handle: AdapterSessionHandle = {
      sessionId: input.sessionId,
      harness: 'pi',
      nativeSessionId: sessionFile,

      async sendTurn(turnId, prompt, onEvent, opts) {
        abortRequested = false;
        const promptId = `p_${cmdSeq++}`;
        onEvent({
          type: 'turn.started',
          turnId,
          ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
        });

        let accumulatedText = '';
        await new Promise<void>((resolve, reject) => {
          const onExit = (code: number | null) => {
            listeners.delete(onRec);
            const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-300)}` : '';
            onEvent({
              type: 'turn.failed',
              turnId,
              ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
              errorCode: 'INTERNAL_ERROR',
              message: `Pi process exited unexpectedly (code=${code ?? -1})${detail}`,
            });
            reject(new Error(`Pi process exited unexpectedly (code=${code ?? -1})${detail}`));
          };

          const onRec = (rec: Record<string, unknown>) => {
            const type = rec.type;
            if (type === 'host_frame_error') {
              onEvent({
                type: 'turn.failed',
                turnId,
                ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                errorCode: String(rec.code ?? 'INTERNAL_ERROR'),
                message: String(rec.error ?? 'Frame error'),
              });
              return;
            }
            if (type === 'message_update') {
              const ev = rec.assistantMessageEvent as Record<string, unknown> | undefined;
              if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
                accumulatedText += ev.delta;
                onEvent({ type: 'assistant.text.delta', turnId, text: ev.delta });
              } else if (ev?.type === 'thinking_delta' && typeof ev.delta === 'string') {
                onEvent({ type: 'assistant.thinking.delta', turnId, text: ev.delta });
              }
            } else if (type === 'tool_execution_start') {
              onEvent({
                type: 'tool.call.started',
                turnId,
                toolCallId: String(rec.toolCallId ?? ''),
                toolName: String(rec.toolName ?? ''),
                input: rec.args,
              });
            } else if (type === 'tool_execution_end') {
              onEvent({
                type: 'tool.call.completed',
                turnId,
                toolCallId: String(rec.toolCallId ?? ''),
                toolName: String(rec.toolName ?? ''),
                ok: !rec.isError,
                output: rec.result,
              });
            } else if (type === 'agent_settled') {
              // Authoritative Pi turn terminal signal (RT-01)
              child.off('exit', onExit);
              listeners.delete(onRec);
              if (abortRequested) {
                onEvent({
                  type: 'turn.interrupted',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  reason: 'user_abort',
                });
              } else {
                onEvent({
                  type: 'turn.completed',
                  turnId,
                  ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                  text: accumulatedText,
                });
              }
              resolve();
            } else if (rec.id === promptId && rec.success === false) {
              child.off('exit', onExit);
              listeners.delete(onRec);
              const msg = String(rec.error ?? 'Pi prompt rejected');
              onEvent({
                type: 'turn.failed',
                turnId,
                ...(opts?.dispatchEpoch !== undefined ? { dispatchEpoch: opts.dispatchEpoch } : {}),
                errorCode: 'INTERNAL_ERROR',
                message: msg,
              });
              reject(new Error(msg));
            }
          };

          child.once('exit', onExit);
          listeners.add(onRec);
          sendCmd({
            id: promptId,
            type: 'prompt',
            message: prompt,
            ...(opts?.images?.length ? { images: opts.images } : {}),
          });
        });
      },

      async steer(message) {
        const id = `st_${cmdSeq++}`;
        const replyPromise = waitForRecord((r) => r.id === id, 5_000);
        sendCmd({ id, type: 'steer', message });
        const reply = await replyPromise;
        return { accepted: reply.success === true };
      },

      async compact(customInstructions) {
        const id = `cmp_${cmdSeq++}`;
        const replyPromise = waitForRecord((r) => r.id === id, 45_000);
        sendCmd({
          id,
          type: 'compact',
          ...(customInstructions ? { customInstructions } : {}),
        });
        const reply = await replyPromise;
        const data = (reply.data ?? {}) as { summary?: string };
        return {
          compacted: reply.success === true,
          ...(typeof data.summary === 'string' ? { summary: data.summary } : {}),
        };
      },

      async getStats() {
        const id = `stats_${cmdSeq++}`;
        const replyPromise = waitForRecord((r) => r.id === id, 5_000);
        sendCmd({ id, type: 'get_session_stats' });
        const reply = await replyPromise;
        const d = (reply.data ?? {}) as {
          tokens?: { input?: number; output?: number; total?: number; context?: number };
          contextWindow?: number;
          totalMessages?: number;
          userMessages?: number;
          assistantMessages?: number;
        };
        const inputTokens = Number(d.tokens?.input ?? 0);
        const outputTokens = Number(d.tokens?.output ?? 0);
        const contextTokens = Number(d.tokens?.context ?? d.tokens?.total ?? inputTokens + outputTokens);
        return {
          inputTokens,
          outputTokens,
          contextTokens,
          contextWindow: Number(d.contextWindow ?? 128_000),
          messageCount: Number(d.totalMessages ?? (d.userMessages ?? 0) + (d.assistantMessages ?? 0)),
        };
      },

      async interrupt() {
        abortRequested = true;
        const id = `ab_${cmdSeq++}`;
        try {
          sendCmd({ id, type: 'abort' });
        } catch {
          killPidTreeBestEffort(child.pid);
        }
      },

      async close() {
        listeners.clear();
        if (child.stdin?.writable) child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            killPidTreeBestEffort(child.pid);
            resolve();
          }, 1500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
    };

    return handle;
  }
}
