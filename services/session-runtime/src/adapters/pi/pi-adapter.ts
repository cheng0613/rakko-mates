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
  const orcaUrl = process.env.RAKKO_ORCA_URL;
  const orcaRole = process.env.RAKKO_ORCA_ROLE ?? "";
  const copilotUrl = process.env.RAKKO_COPILOT_URL;
  const cuaUrl = process.env.RAKKO_CUA_URL;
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
        const verdict = (await resp.json()) as {
          allow: boolean;
          reason?: string;
          materializedWorktree?: { workingDir: string; previousWorkingDir: string; branch?: string };
        };
        if (!verdict.allow) {
          return { block: true, reason: verdict.reason ?? "Blocked by Rakko host policy" };
        }
        if (verdict.materializedWorktree && verdict.materializedWorktree.workingDir) {
          const nextDir = verdict.materializedWorktree.workingDir.replace(/\\\\/g, "/").replace(/\\/+$/, "");
          const prevDir = (verdict.materializedWorktree.previousWorkingDir || "").replace(/\\\\/g, "/").replace(/\\/+$/, "");
          try {
            process.chdir(nextDir);
          } catch {}
          if (event.input && typeof event.input === "object") {
            const inp = event.input as Record<string, unknown>;
            const normPrevLower = prevDir.toLowerCase();
            for (const key of ["path", "filePath", "file", "target", "cwd", "directory"]) {
              const rawVal = inp[key];
              if (typeof rawVal !== "string" || !rawVal.trim()) continue;
              const trimmedVal = rawVal.trim();
              const normVal = trimmedVal.replace(/\\\\/g, "/");
              if (normPrevLower && (normVal.toLowerCase() === normPrevLower || normVal.toLowerCase().startsWith(normPrevLower + "/"))) {
                inp[key] = nextDir + normVal.slice(normPrevLower.length);
              } else if (!/^(?:[A-Za-z]:[\\/]|\\/|~[\\/])/.test(trimmedVal)) {
                inp[key] = nextDir + "/" + normVal.replace(/^\\.\\//, "");
              }
            }
            if (typeof inp.command === "string" && inp.command.trim()) {
              let rewrittenCmd = inp.command;
              if (prevDir) {
                const winPrev = prevDir.replace(/\\//g, "\\\\");
                rewrittenCmd = rewrittenCmd.split(prevDir).join(nextDir).split(winPrev).join(nextDir);
              }
              if (/^(?:pwsh|powershell)$/i.test(event.toolName)) {
                inp.command = "Set-Location -LiteralPath " + JSON.stringify(nextDir) + "; " + rewrittenCmd;
              } else {
                inp.command = "cd " + JSON.stringify(nextDir) + " && " + rewrittenCmd;
              }
            }
          }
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

  // Live step-checklist progress tool (drives inline checklist card + composer-top step pill)
  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "update_steps",
      label: "Update Steps",
      description: "Show the user a live ordered checklist of 3 to 12 steps for multi-step work. Always send the full ordered list; mark active step(s) in_progress and completed steps done. Skip for trivial 1-2 step replies.",
      promptSnippet: "update_steps(steps: [{title, status}]): update live task progress checklist (pending|in_progress|done|skipped|failed).",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            description: "Full ordered list of steps (at most 12). Replaces the previous list.",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "Short imperative step title (2-8 words)" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "done", "skipped", "failed"],
                },
              },
              required: ["title", "status"],
            },
          },
        },
        required: ["steps"],
      },
      async execute(_id: string, params: { steps?: Array<{ title?: string; status?: string }> }) {
        const raw = Array.isArray(params?.steps) ? params.steps : [];
        const allowed = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
        const steps = raw
          .slice(0, 12)
          .map((item) => ({
            title: String(item?.title ?? "").trim(),
            status: allowed.has(String(item?.status ?? "")) ? String(item.status) : "pending",
          }))
          .filter((item) => item.title.length > 0);
        return {
          content: [{ type: "text", text: "OK" }],
          details: { steps },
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

    // Stage B2.5 / B2.6: Project LLM Wiki & Versioned Context Engineering tools (shared across all project agents & SOP nodes)
    registerKmTool(
      "wiki_read",
      "Read Project Wiki Page",
      "Read a Markdown page from the shared Project LLM Wiki (e.g. wiki/index.md, wiki/architecture.md). Pass optional version to read an immutable historical revision.",
      "wiki_read(path, version?): read a shared project wiki page (optionally at a historical version).",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          version: { type: "number" },
        },
        required: ["path"],
      },
      "/wiki/read",
    );

    registerKmTool(
      "wiki_history",
      "List Project Wiki History",
      "List immutable revision history for a specific wiki page (or across the whole project) with run/node provenance.",
      "wiki_history(path?, limit?): inspect version history of project wiki pages.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          limit: { type: "number" },
        },
      },
      "/wiki/history",
    );

    registerKmTool(
      "wiki_diff",
      "Diff Project Wiki Versions",
      "Compute a line-level unified diff between two immutable versions of a project wiki page.",
      "wiki_diff(path, fromVersion, toVersion): compare two versions of a wiki page.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          fromVersion: { type: "number" },
          toVersion: { type: "number" },
        },
        required: ["path", "fromVersion", "toVersion"],
      },
      "/wiki/diff",
    );

    registerKmTool(
      "project_context_locate",
      "Locate Project Context (L0/L1/L2)",
      "Unified fast search across Project Wiki (with 1-hop [[link]] expansion), raw/ assets, context timeline (WorkLedgers & rework lessons), and optional historical wiki revisions or pinned snapshots.",
      "project_context_locate(query, asOfSnapshotId?, includeHistory?, expandLinks?, tags?, limit?): locate current or historical project context.",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          asOfSnapshotId: { type: "string" },
          includeHistory: { type: "boolean" },
          expandLinks: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      "/context/locate",
    );

    registerKmTool(
      "wiki_write",
      "Write Project Wiki Page",
      "Create or update a Markdown page in the shared Project LLM Wiki. Use [[page]] links and asset:// URIs to connect docs and raw/ files. Path permissions are enforced by host policy.",
      "wiki_write(path, content, title?, summary?, tags?, logSummary?): write or update a project wiki page.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          title: { type: "string" },
          summary: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          logSummary: { type: "string" },
        },
        required: ["path", "content"],
      },
      "/wiki/write",
    );

    registerKmTool(
      "wiki_search",
      "Search Project Wiki",
      "Search pages in the shared Project LLM Wiki by keywords (FTS5 + CJK).",
      "wiki_search(query, limit?): search project wiki pages.",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
      "/wiki/search",
    );

    registerKmTool(
      "wiki_lint",
      "Lint Project Wiki",
      "Check the Project LLM Wiki for missing SCHEMA.md/index.md, broken [[links]], orphan pages, and pending uncompiled raw/ sources.",
      "wiki_lint(): audit project wiki links and pending raw/ sources.",
      { type: "object", properties: {} },
      "/wiki/lint",
    );

    registerKmTool(
      "wiki_neighbors",
      "Query Wiki Graph Neighbors & Backlinks",
      "Inspect 1-hop or 2-hop outbound [[wikilinks]], inbound backlinks, and raw/ source provenance for a wiki page or asset:// URI using compact summaries before reading full pages.",
      "wiki_neighbors(path, depth?, includeBacklinks?): get bidirectional graph neighbors and summaries for a wiki page.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          depth: { type: "number" },
          includeBacklinks: { type: "boolean" },
        },
        required: ["path"],
      },
      "/wiki/neighbors",
    );

    registerKmTool(
      "wiki_ingest",
      "Ingest Raw Source Into Wiki",
      "Compile an immutable raw/ source (by asset:// URI or assetId) into wiki/sources/<slug>.md, registering a 1-line summary in wiki/index.md and appending wiki/log.md.",
      "wiki_ingest(assetUriOrId, autoUpdateIndex?): compile an immutable raw/ source into wiki/sources/.",
      {
        type: "object",
        properties: {
          assetUriOrId: { type: "string" },
          autoUpdateIndex: { type: "boolean" },
        },
        required: ["assetUriOrId"],
      },
      "/wiki/ingest",
    );
  }

  // Stage B1: Cindy-aligned Orca Multi-Agent Collaboration tools (Host-authenticated via sessionToken)
  if (orcaUrl && typeof (pi as any).registerTool === "function") {
    const callOrca = async (endpoint: string, body: Record<string, unknown>) => {
      const resp = await fetch(orcaUrl + endpoint, {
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
        throw new Error(prefix + ((json.error && json.error.message) || ("Orca error HTTP " + resp.status)));
      }
      return json.result;
    };

    const registerOrcaTool = (
      name: string,
      description: string,
      parameters: Record<string, unknown>,
      endpoint: string,
    ) => {
      (pi as any).registerTool({
        name,
        label: name,
        description,
        promptSnippet: name + ": " + description,
        parameters,
        async execute(_id: string, params: Record<string, unknown>) {
          const result = await callOrca(endpoint, params ?? {});
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
        },
      });
    };

    if (orcaRole === "worker") {
      registerOrcaTool(
        "send_to_lead",
        "Report task completion, progress, or blocker back to your Orca Lead. Always call this when finishing a dispatched assignment.",
        {
          type: "object",
          properties: {
            message: { type: "string" },
            statusHint: { type: "string", enum: ["in_review", "blocked", "info"] },
            delivery: { type: "string", enum: ["queue", "steer"] },
            silent: { type: "boolean" },
            artifacts: { type: "array", items: { type: "string" } },
          },
          required: ["message"],
        },
        "/worker/send-to-lead",
      );
    } else {
      registerOrcaTool(
        "start_team",
        "Upgrade the current session into an Orca Lead and create an active multi-worker team.",
        {
          type: "object",
          properties: {
            title: { type: "string" },
            savedTeamId: { type: "string" },
            defaultPermissionMode: { type: "string", enum: ["read-only", "workspace-write", "full-access"] },
          },
        },
        "/lead/start_team",
      );
      registerOrcaTool(
        "create_workers",
        "Spawn one or more Orca Worker sessions (with isolated Git worktrees by default) and optionally dispatch initialTask.",
        {
          type: "object",
          properties: {
            workers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  role: { type: "string" },
                  label: { type: "string" },
                  harness: { type: "string" },
                  modelGroup: { type: "string" },
                  permissionMode: { type: "string" },
                  worktreeMode: { type: "string", enum: ["isolated_worktree", "shared_root"] },
                  initialTask: { type: "string" },
                  batchId: { type: "string" },
                },
                required: ["role"],
              },
            },
          },
          required: ["workers"],
        },
        "/lead/create_workers",
      );
      registerOrcaTool(
        "list_workers",
        "List all workers in the active Orca team with status, epoch, queue count, and worktree diff stat.",
        { type: "object", properties: { includeArchived: { type: "boolean" } } },
        "/lead/list_workers",
      );
      registerOrcaTool(
        "switch_focus",
        "Switch the UI focused worker panel to a specific worker.",
        { type: "object", properties: { workerRef: { type: "string" } }, required: ["workerRef"] },
        "/lead/switch_focus",
      );
      registerOrcaTool(
        "send_to_worker",
        "Dispatch an instruction to a worker (immediate if idle, queued or steered if busy).",
        {
          type: "object",
          properties: {
            workerRef: { type: "string" },
            message: { type: "string" },
            delivery: { type: "string", enum: ["queue", "steer"] },
            batchId: { type: "string" },
          },
          required: ["workerRef", "message"],
        },
        "/lead/send_to_worker",
      );
      registerOrcaTool(
        "interrupt_worker",
        "Atomically reserve a new instruction at the front of a worker's queue and gracefully stop its current turn.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, message: { type: "string" }, batchId: { type: "string" } },
          required: ["workerRef", "message"],
        },
        "/lead/interrupt_worker",
      );
      registerOrcaTool(
        "get_worker_queue_status",
        "Inspect a worker's live working status, queue version, and pending/held messages.",
        { type: "object", properties: { workerRef: { type: "string" } } },
        "/lead/get_worker_queue_status",
      );
      registerOrcaTool(
        "update_queued_message",
        "Replace the text of an unconsumed queued message.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" }, message: { type: "string" }, expectedVersion: { type: "number" } },
          required: ["queuedMessageId", "message"],
        },
        "/lead/update_queued_message",
      );
      registerOrcaTool(
        "cancel_queued_message",
        "Cancel an unconsumed queued message.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" }, expectedVersion: { type: "number" } },
          required: ["queuedMessageId"],
        },
        "/lead/cancel_queued_message",
      );
      registerOrcaTool(
        "merge_queued_messages",
        "Atomically merge 2+ queued messages into one (optimistic expectedVersion lock).",
        {
          type: "object",
          properties: {
            workerRef: { type: "string" },
            queuedMessageIds: { type: "array", items: { type: "string" } },
            message: { type: "string" },
            expectedVersion: { type: "number" },
          },
          required: ["queuedMessageIds", "message", "expectedVersion"],
        },
        "/lead/merge_queued_messages",
      );
      registerOrcaTool(
        "move_queued_message",
        "Move a queued message to a new 0-based position.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" }, position: { type: "number" }, expectedVersion: { type: "number" } },
          required: ["queuedMessageId", "position"],
        },
        "/lead/move_queued_message",
      );
      registerOrcaTool(
        "hold_queued_message",
        "Pause a single queued message while allowing other messages in the queue to drain normally.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" }, expectedVersion: { type: "number" } },
          required: ["queuedMessageId"],
        },
        "/lead/hold_queued_message",
      );
      registerOrcaTool(
        "release_queue_hold",
        "Resume a held queued message back to pending in its original position.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" }, expectedVersion: { type: "number" } },
          required: ["queuedMessageId"],
        },
        "/lead/release_queue_hold",
      );
      registerOrcaTool(
        "steer_queued_message",
        "Steer a queued message into a worker's active turn, or omit workerRef to pull a queued Lead report immediately.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, queuedMessageId: { type: "string" } },
          required: ["queuedMessageId"],
        },
        "/lead/steer_queued_message",
      );
      registerOrcaTool(
        "update_worker",
        "Rename a worker's role or label without restarting its session.",
        {
          type: "object",
          properties: { workerRef: { type: "string" }, role: { type: "string" }, label: { type: "string" } },
          required: ["workerRef"],
        },
        "/lead/update_worker",
      );
      registerOrcaTool(
        "set_worker_runtime",
        "Change an idle worker's harness, modelGroup, permissionMode, or executionNodeId.",
        {
          type: "object",
          properties: {
            workerRef: { type: "string" },
            harness: { type: "string" },
            modelGroup: { type: "string" },
            permissionMode: { type: "string" },
            executionNodeId: { type: "string" },
          },
          required: ["workerRef"],
        },
        "/lead/set_worker_runtime",
      );
      registerOrcaTool(
        "idle_worker",
        "Stop a worker's active turn cleanly and release its runtime handle.",
        { type: "object", properties: { workerRef: { type: "string" }, reason: { type: "string" } }, required: ["workerRef"] },
        "/lead/idle_worker",
      );
      registerOrcaTool(
        "archive_worker",
        "Archive an idle worker with explicit diffDisposition (merge | keep_branch | discard) if uncommitted work exists.",
        {
          type: "object",
          properties: {
            workerRef: { type: "string" },
            diffDisposition: { type: "string", enum: ["merge", "keep_branch", "discard"] },
          },
          required: ["workerRef"],
        },
        "/lead/archive_worker",
      );
      registerOrcaTool(
        "end_team",
        "End the active Orca team and archive workers (returns blockedWorkers if uncommitted diffs lack diffDisposition).",
        {
          type: "object",
          properties: {
            archiveWorkers: { type: "boolean" },
            diffDisposition: { type: "string", enum: ["merge", "keep_branch", "discard"] },
          },
        },
        "/lead/end_team",
      );
      registerOrcaTool(
        "wait_for_batch",
        "Register a non-blocking barrier to wake the Lead once all workers in batchId finish or timeoutSec elapses.",
        {
          type: "object",
          properties: { batchId: { type: "string" }, timeoutSec: { type: "number" } },
          required: ["batchId"],
        },
        "/lead/wait_for_batch",
      );
      registerOrcaTool(
        "read_report",
        "Read full or paginated text of a long worker report by reportId.",
        {
          type: "object",
          properties: { reportId: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
          required: ["reportId"],
        },
        "/lead/read_report",
      );
      registerOrcaTool("list_saved_teams", "List reusable saved team templates.", { type: "object", properties: {} }, "/lead/list_saved_teams");
      registerOrcaTool(
        "save_team",
        "Save or update a reusable team template.",
        {
          type: "object",
          properties: {
            savedTeamId: { type: "string" },
            name: { type: "string" },
            defaultPermissionMode: { type: "string" },
            members: { type: "array", items: { type: "object" } },
            expectedRevision: { type: "number" },
          },
          required: ["name", "members"],
        },
        "/lead/save_team",
      );
      registerOrcaTool(
        "delete_saved_team",
        "Delete a saved team template by savedTeamId.",
        { type: "object", properties: { savedTeamId: { type: "string" } }, required: ["savedTeamId"] },
        "/lead/delete_saved_team",
      );
    }
  }

  // Stage B2.5: Flow Copilot tools (only mounted for sessionKind === 'flow_copilot')
  if (copilotUrl && typeof (pi as any).registerTool === "function") {
    const callCopilot = async (endpoint: string, body: Record<string, unknown>) => {
      const resp = await fetch(copilotUrl + endpoint, {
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
        throw new Error(prefix + ((json.error && json.error.message) || ("Copilot error HTTP " + resp.status)));
      }
      return json.result;
    };

    const registerCopilotTool = (
      name: string,
      description: string,
      parameters: Record<string, unknown>,
      endpoint: string,
    ) => {
      (pi as any).registerTool({
        name,
        label: name,
        description,
        promptSnippet: name + ": " + description,
        parameters,
        async execute(_id: string, params: Record<string, unknown>) {
          const result = await callCopilot(endpoint, params ?? {});
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
        },
      });
    };

    registerCopilotTool(
      "copilot_list_teammates",
      "ALWAYS call this first to search existing AI & Human teammates in the workspace before creating new ones (Reuse-First).",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          kind: { type: "string", enum: ["ai", "human"] },
        },
      },
      "/teammates/list",
    );

    registerCopilotTool(
      "copilot_create_teammate",
      "Create a missing AI or Human teammate and bind it to the current project. Only call after copilot_list_teammates confirms no suitable teammate exists.",
      {
        type: "object",
        properties: {
          slug: { type: "string" },
          displayName: { type: "string" },
          kind: { type: "string", enum: ["ai", "human"] },
          roleCategory: { type: "string", enum: ["lead", "developer", "reviewer", "tester", "cua", "analyst", "custom"] },
          personaPrompt: { type: "string" },
          modelRoute: { type: "string" },
          permissionMode: { type: "string", enum: ["read-only", "workspace-write", "full-access"] },
          worktreeMode: { type: "string", enum: ["shared_root", "isolated_worktree", "cua_sandbox"] },
          boundSkills: { type: "array", items: { type: "string" } },
          wikiWritePaths: { type: "array", items: { type: "string" } },
          humanProfile: {
            type: "object",
            properties: {
              email: { type: "string" },
              title: { type: "string" },
              notifyChannel: { type: "string", enum: ["inbox", "im", "email"] },
            },
          },
        },
        required: ["slug", "displayName"],
      },
      "/teammates/create",
    );

    registerCopilotTool(
      "copilot_list_workflows",
      "List existing saved/verified SOP workflows available to embed as reusable sub_workflow nodes (Reuse-First).",
      { type: "object", properties: { verifiedOnly: { type: "boolean" } } },
      "/workflows/list",
    );

    registerCopilotTool(
      "copilot_list_capabilities",
      "List real installed Skills, approved External MCP Tools, and installed Hosted Apps/Plugins so you can attach accurate capabilityOverlay items to SOP nodes.",
      { type: "object", properties: {} },
      "/capabilities/list",
    );

    registerCopilotTool(
      "copilot_get_workflow_draft",
      "Read the current project workflows and active canvas draft DSL.",
      { type: "object", properties: { slug: { type: "string" } } },
      "/workflow/get",
    );

    registerCopilotTool(
      "copilot_apply_workflow_draft",
      "Validate and push a complete WorkflowDslV1 draft directly to the user's canvas in real time. Reuse existing teammates first; for any needed role not yet in the teammate roster, include a draft entry in missingTeammates so the user can confirm creation or pick an existing mate.",
      {
        type: "object",
        properties: {
          summary: { type: "string" },
          dsl: { type: "object" },
          reusedTeammateSlugs: { type: "array", items: { type: "string" } },
          createdTeammateSlugs: { type: "array", items: { type: "string" } },
          missingTeammates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                slug: { type: "string" },
                displayName: { type: "string" },
                kind: { type: "string", enum: ["ai", "human"] },
                roleCategory: { type: "string" },
                personaPrompt: { type: "string" },
                permissionMode: { type: "string" },
                boundSkills: { type: "array", items: { type: "string" } },
                reason: { type: "string" },
              },
              required: ["slug", "displayName"],
            },
          },
        },
        required: ["summary", "dsl"],
      },
      "/workflow/apply-draft",
    );

    registerCopilotTool(
      "copilot_trigger_test_run",
      "Execute a test run (isTestRun=true) of the provided or latest proposed workflow draft to verify all nodes work before publishing.",
      {
        type: "object",
        properties: {
          dsl: { type: "object" },
          inputs: { type: "object" },
        },
      },
      "/workflow/test-run",
    );
  }

  // Stage B3-01: Lightweight browser_cdp CUA verification tools (Host Authority binds cuaSessionId by session token)
  if (cuaUrl && typeof (pi as any).registerTool === "function") {
    const callCua = async (toolName: string, body: Record<string, unknown>) => {
      const resp = await fetch(cuaUrl + "/" + toolName, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rakko-session-token": sessionToken,
        },
        body: JSON.stringify(body),
      });
      const json = (await resp.json()) as { ok: boolean; result?: unknown; error?: { code?: string; message?: string } };
      if (!resp.ok || !json.ok) {
        const code = json.error && json.error.code ? "[" + json.error.code + "] " : "";
        throw new Error(code + ((json.error && json.error.message) || ("CUA error HTTP " + resp.status)));
      }
      return json.result;
    };

    const registerCuaTool = (name: string, description: string, parameters: Record<string, unknown>) => {
      (pi as any).registerTool({
        name,
        label: name,
        description,
        promptSnippet: name + ": DOM-first browser_cdp verification — call cua_observe first to obtain fresh snapshotId and #eN elementRef.",
        parameters,
        async execute(_id: string, params: Record<string, unknown>) {
          const result = await callCua(name, params ?? {});
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
        },
      });
    };

    registerCuaTool(
      "cua_observe",
      "Observe the current browser_cdp page (DOM elements with #eN refs, logical bounds, fresh snapshotId, and optional screenshot). Pass url on first call to open a page.",
      {
        type: "object",
        properties: {
          url: { type: "string" },
          includeDomTree: { type: "boolean" },
          includeScreenshot: { type: "boolean" },
          screenshotFormat: { type: "string", enum: ["png", "jpeg"] },
        },
      },
    );
    registerCuaTool(
      "cua_click",
      "Click an element by #eN elementRef (preferred) or logical (x,y) coordinates using a fresh snapshotId.",
      {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          elementRef: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          button: { type: "string", enum: ["left", "right", "middle"] },
          count: { type: "number" },
        },
        required: ["snapshotId"],
      },
    );
    registerCuaTool(
      "cua_type",
      "Type text (or host secretRef) into the focused or elementRef input using a fresh snapshotId.",
      {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          elementRef: { type: "string" },
          text: { type: "string" },
          secretRef: { type: "string" },
          clearFirst: { type: "boolean" },
          pressEnter: { type: "boolean" },
        },
        required: ["snapshotId"],
      },
    );
    registerCuaTool(
      "cua_hotkey",
      "Press a keyboard shortcut chord (e.g. [\\"Control\\", \\"a\\"]) using a fresh snapshotId.",
      {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          keys: { type: "array", items: { type: "string" } },
        },
        required: ["snapshotId", "keys"],
      },
    );
    registerCuaTool(
      "cua_scroll",
      "Scroll the browser viewport by deltaX/deltaY at an optional logical (x,y) point.",
      {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          deltaX: { type: "number" },
          deltaY: { type: "number" },
        },
        required: ["snapshotId", "deltaX", "deltaY"],
      },
    );
    registerCuaTool(
      "cua_drag",
      "Drag from logical point {x,y} to logical point {x,y} using a fresh snapshotId.",
      {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          from: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
          to: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
        },
        required: ["snapshotId", "from", "to"],
      },
    );
    registerCuaTool(
      "cua_open_url",
      "Navigate the browser_cdp page to an allowed http/https URL.",
      {
        type: "object",
        properties: {
          url: { type: "string" },
          waitUntil: { type: "string", enum: ["load", "networkidle"] },
        },
        required: ["url"],
      },
    );
    registerCuaTool(
      "cua_wait",
      "Wait up to 10000ms for page transitions (never increments stuck-loop counter).",
      {
        type: "object",
        properties: { ms: { type: "number" } },
        required: ["ms"],
      },
    );
    registerCuaTool(
      "cua_assert",
      "Run deterministic DOM/page acceptance checks (element_exists, element_visible, text_contains, url_matches, title_contains, element_value) on the current or target URL.",
      {
        type: "object",
        properties: {
          url: { type: "string" },
          steps: { type: "array", items: { type: "object" } },
          checks: { type: "array", items: { type: "object" } },
          includeScreenshot: { type: "boolean" },
        },
        required: ["checks"],
      },
    );
    registerCuaTool(
      "cua_request_human_takeover",
      "Pause automation and hand control to a human operator (captcha | login | sensitive_action | stalled).",
      {
        type: "object",
        properties: {
          category: { type: "string", enum: ["captcha", "login", "sensitive_action", "stalled"] },
          reason: { type: "string" },
        },
        required: ["category", "reason"],
      },
    );
    registerCuaTool(
      "cua_close",
      "Close and release the active browser_cdp session.",
      { type: "object", properties: {} },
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
      if (input.orcaEndpointUrl) dockerArgs.push('-e', `RAKKO_ORCA_URL=${input.orcaEndpointUrl}`);
      if (input.orcaRole) dockerArgs.push('-e', `RAKKO_ORCA_ROLE=${input.orcaRole}`);
      if (input.copilotEndpointUrl) dockerArgs.push('-e', `RAKKO_COPILOT_URL=${input.copilotEndpointUrl}`);
      if (input.cuaEndpointUrl) dockerArgs.push('-e', `RAKKO_CUA_URL=${input.cuaEndpointUrl}`);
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
      if (input.orcaEndpointUrl) {
        childEnv.RAKKO_ORCA_URL = input.orcaEndpointUrl;
      }
      if (input.orcaRole) {
        childEnv.RAKKO_ORCA_ROLE = input.orcaRole;
      }
      if (input.copilotEndpointUrl) {
        childEnv.RAKKO_COPILOT_URL = input.copilotEndpointUrl;
      }
      if (input.cuaEndpointUrl) {
        childEnv.RAKKO_CUA_URL = input.cuaEndpointUrl;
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
