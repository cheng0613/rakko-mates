import {
  MEMORY_INDEX_HARD_LIMIT_BYTES,
  MEMORY_INDEX_SOFT_LIMIT_BYTES,
  MEMORY_SHARD_HARD_LIMIT_BYTES,
  MEMORY_SHARD_SOFT_LIMIT_BYTES,
  RakkoError,
  type McpServerRecord,
  type McpToolFingerprintRecord,
  type McpToolRosterEntry,
  type MemoryCategory,
  type MemoryEntryRecord,
  type MemoryScope,
  type MemoryWriteResult,
  type RequestContext,
} from '@rakko/contracts';
import type { StoredMcpServer } from '../db/repository.js';
import {
  assertMemoryWritable,
  buildMemoryScopeKey,
  evaluateMemoryIndexBudget,
  formatUtcDay,
  normalizeMemorySlug,
  renderMemoryIndexMarkdown,
  renderMemoryShardMarkdown,
  resolveCanonicalProjectRoot,
  syncMemoryDiskMirror,
} from '../memory.js';
import { computeMcpToolFingerprint, type McpServerSecrets } from '../mcp-gateway.js';
import { buildSkillsListResult, discoverAllSkills } from '../skills.js';
import type { KmDomainDeps, KnowledgeMemoryService } from './types.js';

export type MemorySkillsMcpSlice = Pick<
  KnowledgeMemoryService,
  | 'getPromptMemoryIndex'
  | 'memoryList'
  | 'memoryRead'
  | 'memorySearch'
  | 'memoryWrite'
  | 'memoryDelete'
  | 'memoryConsolidate'
  | 'listSkills'
  | 'loadSkill'
  | 'saveWorkspaceSkill'
  | 'deleteWorkspaceSkill'
  | 'setProjectTrust'
  | 'listTrustedProjects'
  | 'mcpRegister'
  | 'mcpListServers'
  | 'mcpDeleteServer'
  | 'mcpSyncTools'
  | 'mcpListTools'
  | 'mcpDescribeTool'
  | 'mcpCallTool'
  | 'mcpApproveDrift'
  | 'buildPromptEcosystemAppendix'
>;

function stripSecrets(server: StoredMcpServer): McpServerRecord {
  const { secretsEnc: _hidden, ...pub } = server;
  return pub;
}

function parseNameFromFilename(raw: string): { name: string; categoryHint?: MemoryCategory } {
  const cleaned = raw.trim().replace(/\.md$/i, '');
  const m = cleaned.match(/^(user|feedback|project|reference)_(.+)$/);
  if (m) {
    return { categoryHint: m[1] as MemoryCategory, name: normalizeMemorySlug(m[2]!) };
  }
  return { name: normalizeMemorySlug(cleaned) };
}

function resolveDefaultMemoryScope(category: MemoryCategory, explicit?: MemoryScope): MemoryScope {
  if (explicit) return explicit;
  return category === 'user' ? 'user' : 'project';
}

export function createMemorySkillsMcpDomain(deps: KmDomainDeps): MemorySkillsMcpSlice {
  const { repository, memoryRootDir, userSkillsDir, secretCipher, mcpTransport, getNowMs } = deps;

  const decryptSecrets = (server: StoredMcpServer): McpServerSecrets => {
    if (!server.secretsEnc) return {};
    try {
      const json = secretCipher.decrypt(server.secretsEnc);
      const parsed = JSON.parse(json) as McpServerSecrets;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      throw new RakkoError('INTERNAL_ERROR', `Failed to decrypt credentials for MCP server "${server.slug}"`);
    }
  };

  const resolveScopeOrThrow = (
    ctx: RequestContext,
    scope: MemoryScope,
    workingDir?: string,
    teammateId?: string,
  ): { scopeKey: string; heading: string; canonicalProjectRoot?: string } => {
    const resolved = buildMemoryScopeKey(ctx, scope, {
      ...(workingDir ? { workingDir } : {}),
      ...(teammateId ? { teammateId } : {}),
    });
    if (!resolved.eligible || !resolved.scopeKey) {
      throw new RakkoError(
        'INVALID_PARAMS',
        'Project memory is unavailable for ephemeral temporary directories; use scope "user" or open a project directory.',
        { traceId: ctx.traceId },
      );
    }
    const heading =
      scope === 'user'
        ? 'Memory Index — user'
        : scope === 'project'
          ? 'Memory Index — project'
          : 'Memory Index — teammate';
    return {
      scopeKey: resolved.scopeKey,
      heading,
      ...(resolved.canonicalProjectRoot ? { canonicalProjectRoot: resolved.canonicalProjectRoot } : {}),
    };
  };

  const validateAndWriteMemory = (
    ctx: RequestContext,
    scope: MemoryScope,
    scopeKey: string,
    heading: string,
    input: {
      category: MemoryCategory;
      name: string;
      title: string;
      description: string;
      body: string;
      mode?: 'create' | 'update' | 'upsert';
      excludeNames?: Set<string>;
    },
  ): MemoryWriteResult => {
    const slug = normalizeMemorySlug(input.name);
    const title = input.title.trim();
    const description = input.description.replace(/\r?\n/g, ' ').trim();
    const body = input.body.replace(/\r\n/g, '\n').trim();
    if (!title || !description) {
      throw new RakkoError('INVALID_PARAMS', 'Memory title and one-line description are required', {
        traceId: ctx.traceId,
      });
    }

    const existingList = repository
      .listMemoryEntries(scope, scopeKey)
      .filter((e) => !input.excludeNames?.has(e.name));
    const existing = existingList.find((e) => e.name === slug);
    const mode = input.mode ?? 'upsert';
    if (mode === 'create' && existing) {
      throw new RakkoError('ALREADY_EXISTS', `Memory entry "${slug}" already exists in scope "${scope}"`, {
        traceId: ctx.traceId,
      });
    }
    if (mode === 'update' && !existing) {
      throw new RakkoError('NOT_FOUND', `Memory entry "${slug}" not found in scope "${scope}"`, {
        traceId: ctx.traceId,
      });
    }

    const nowMs = getNowMs();
    const updatedDay = formatUtcDay(nowMs);
    const candidateEntry: MemoryEntryRecord = {
      id: existing?.id ?? 'mem_preview',
      scope,
      scopeKey,
      category: input.category,
      name: slug,
      title,
      description,
      body,
      updatedDay,
      updatedAtMs: nowMs,
    };

    const shardBytes = Buffer.byteLength(renderMemoryShardMarkdown(candidateEntry), 'utf8');
    if (shardBytes > MEMORY_SHARD_HARD_LIMIT_BYTES) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Memory shard (${shardBytes} bytes) exceeds hard limit (${MEMORY_SHARD_HARD_LIMIT_BYTES} bytes).`,
        {
          traceId: ctx.traceId,
          details: {
            sizeBytes: shardBytes,
            softLimitBytes: MEMORY_SHARD_SOFT_LIMIT_BYTES,
            hardLimitBytes: MEMORY_SHARD_HARD_LIMIT_BYTES,
          },
        },
      );
    }

    const candidateEntries = [
      ...existingList.filter((e) => e.name !== slug),
      candidateEntry,
    ].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    const candidateIndexMd = renderMemoryIndexMarkdown(candidateEntries, heading);
    const indexBytes = Buffer.byteLength(candidateIndexMd, 'utf8');
    if (indexBytes > MEMORY_INDEX_HARD_LIMIT_BYTES) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Memory index (${indexBytes} bytes) exceeds 12KB hard limit (${MEMORY_INDEX_HARD_LIMIT_BYTES} bytes). Consolidate or delete entries first.`,
        {
          traceId: ctx.traceId,
          details: {
            sizeBytes: indexBytes,
            softLimitBytes: MEMORY_INDEX_SOFT_LIMIT_BYTES,
            hardLimitBytes: MEMORY_INDEX_HARD_LIMIT_BYTES,
          },
        },
      );
    }

    if (input.excludeNames) {
      for (const srcName of input.excludeNames) {
        if (srcName !== slug) {
          repository.deleteMemoryEntry(scope, scopeKey, srcName);
        }
      }
    }

    const saved = repository.upsertMemoryEntry({
      scope,
      scopeKey,
      category: input.category,
      name: slug,
      title,
      description,
      body,
      updatedDay,
      nowMs,
    });

    const latestEntries = repository.listMemoryEntries(scope, scopeKey);
    syncMemoryDiskMirror(memoryRootDir, scope, scopeKey, latestEntries, heading);

    if (indexBytes > MEMORY_INDEX_SOFT_LIMIT_BYTES) {
      return {
        entry: saved,
        warning: 'index-size-exceeded',
        warningDetail: {
          sizeBytes: indexBytes,
          softLimitBytes: MEMORY_INDEX_SOFT_LIMIT_BYTES,
          hardLimitBytes: MEMORY_INDEX_HARD_LIMIT_BYTES,
        },
      };
    }
    if (shardBytes > MEMORY_SHARD_SOFT_LIMIT_BYTES) {
      return {
        entry: saved,
        warning: 'shard-size-exceeded',
        warningDetail: {
          sizeBytes: shardBytes,
          softLimitBytes: MEMORY_SHARD_SOFT_LIMIT_BYTES,
          hardLimitBytes: MEMORY_SHARD_HARD_LIMIT_BYTES,
        },
      };
    }
    return { entry: saved };
  };

  const resolveProjectTrustState = (ctx: RequestContext, workingDir?: string) => {
    const resolved = resolveCanonicalProjectRoot(workingDir);
    const canonicalProjectRoot = resolved.eligible ? resolved.canonicalRoot : undefined;
    const normalizedRoot = canonicalProjectRoot
      ? process.platform === 'win32'
        ? canonicalProjectRoot.replace(/\\/g, '/').toLowerCase()
        : canonicalProjectRoot
      : undefined;
    const trustRecord = normalizedRoot ? repository.getProjectTrust(ctx.workspaceId, normalizedRoot) : null;
    return {
      canonicalProjectRoot,
      normalizedRoot,
      projectTrusted: Boolean(trustRecord?.trusted),
    };
  };

  const syncSingleServerTools = async (
    server: StoredMcpServer,
  ): Promise<{ server: McpServerRecord; tools: McpToolFingerprintRecord[]; driftedCount: number }> => {
    const secrets = decryptSecrets(server);
    try {
      const discovered = await mcpTransport.listTools({
        transport: server.transport,
        ...(server.command ? { command: server.command } : {}),
        args: server.args,
        ...(server.url ? { url: server.url } : {}),
        secrets,
      });
      let driftedCount = 0;

      for (const tool of discovered) {
        const { inputSchemaJson, sha256 } = computeMcpToolFingerprint(tool);
        const existing = repository.getToolFingerprint(server.id, server.slug, tool.name);
        if (!existing) {
          repository.upsertApprovedToolFingerprint({
            serverId: server.id,
            toolName: tool.name,
            description: tool.description,
            inputSchemaJson,
            sha256,
          });
        } else if (existing.sha256 !== sha256) {
          // KM-05: Tool description or schema mutated without approval -> freeze immediately!
          driftedCount += 1;
          repository.markToolFingerprintDrifted({
            serverId: server.id,
            toolName: tool.name,
            driftedDescription: tool.description,
            driftedInputSchemaJson: inputSchemaJson,
            driftedSha256: sha256,
          });
        } else if (existing.status === 'schema_drifted') {
          driftedCount += 1;
        }
      }

      repository.updateMcpServerSyncMeta(server.id, { lastSyncedAtMs: getNowMs(), lastError: null });
      const updatedServer = repository.getMcpServerById(server.id)!;
      const tools = repository.listToolFingerprints(server.id, server.slug);
      return {
        server: stripSecrets(updatedServer),
        tools,
        driftedCount: tools.filter((t) => t.status === 'schema_drifted').length,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      repository.updateMcpServerSyncMeta(server.id, { lastError: msg });
      throw err;
    }
  };

  const slice: MemorySkillsMcpSlice = {
    async getPromptMemoryIndex(ctx, input) {
      const userScope = buildMemoryScopeKey(ctx, 'user');
      const userEntries = repository.listMemoryEntries('user', userScope.scopeKey);
      const userMarkdown = renderMemoryIndexMarkdown(userEntries, 'Memory Index — user');

      const projScope = buildMemoryScopeKey(ctx, 'project', {
        ...(input?.workingDir ? { workingDir: input.workingDir } : {}),
      });
      const projectEntries = projScope.eligible
        ? repository.listMemoryEntries('project', projScope.scopeKey)
        : [];
      const projectMarkdown = renderMemoryIndexMarkdown(projectEntries, 'Memory Index — project');

      const combinedParts = [userMarkdown.trim(), projectMarkdown.trim()].filter(Boolean);
      return {
        userMarkdown,
        projectMarkdown,
        combinedMarkdown: combinedParts.join('\n\n'),
        ...(projScope.canonicalProjectRoot ? { canonicalProjectRoot: projScope.canonicalProjectRoot } : {}),
        projectEligible: projScope.eligible,
        userBudget: evaluateMemoryIndexBudget(userMarkdown),
        projectBudget: evaluateMemoryIndexBudget(projectMarkdown),
        entryCount: userEntries.length + projectEntries.length,
      };
    },

    async memoryList(ctx, input) {
      const results: MemoryEntryRecord[] = [];
      if (!input?.scope || input.scope === 'user') {
        const u = buildMemoryScopeKey(ctx, 'user');
        results.push(...repository.listMemoryEntries('user', u.scopeKey));
      }
      if (!input?.scope || input.scope === 'project') {
        const p = buildMemoryScopeKey(ctx, 'project', {
          ...(input?.workingDir ? { workingDir: input.workingDir } : {}),
        });
        if (p.eligible) {
          results.push(...repository.listMemoryEntries('project', p.scopeKey));
        }
      }
      if (input?.scope === 'teammate') {
        const t = buildMemoryScopeKey(ctx, 'teammate', {
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        results.push(...repository.listMemoryEntries('teammate', t.scopeKey));
      }
      return results;
    },

    async memoryRead(ctx, input) {
      const parsed = input.filename
        ? parseNameFromFilename(input.filename)
        : input.name
          ? { name: normalizeMemorySlug(input.name) }
          : null;
      if (!parsed) {
        throw new RakkoError('INVALID_PARAMS', 'Either name or filename is required', { traceId: ctx.traceId });
      }

      const scopesToTry: MemoryScope[] = input.scope ? [input.scope] : ['project', 'user'];
      for (const sc of scopesToTry) {
        const resolved = buildMemoryScopeKey(ctx, sc, {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        if (!resolved.eligible) continue;
        const found = repository.getMemoryEntryByName(sc, resolved.scopeKey, parsed.name);
        if (found) return found;
      }
      throw new RakkoError('NOT_FOUND', `Memory entry "${parsed.name}" not found`, { traceId: ctx.traceId });
    },

    async memorySearch(ctx, input) {
      const targets: Array<{ scope: MemoryScope; scopeKey: string }> = [];
      if (!input.scope || input.scope === 'user') {
        targets.push({ scope: 'user', scopeKey: buildMemoryScopeKey(ctx, 'user').scopeKey });
      }
      if (!input.scope || input.scope === 'project') {
        const p = buildMemoryScopeKey(ctx, 'project', {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
        });
        if (p.eligible) targets.push({ scope: 'project', scopeKey: p.scopeKey });
      }
      return repository.searchMemoryEntries(targets, input.query, input.limit ?? 12);
    },

    async memoryWrite(ctx, input) {
      assertMemoryWritable(ctx);
      const scope = resolveDefaultMemoryScope(input.category, input.scope);
      const { scopeKey, heading } = resolveScopeOrThrow(ctx, scope, input.workingDir, input.teammateId);
      return validateAndWriteMemory(ctx, scope, scopeKey, heading, {
        category: input.category,
        name: input.name,
        title: input.title,
        description: input.description,
        body: input.body,
        ...(input.mode ? { mode: input.mode } : {}),
      });
    },

    async memoryDelete(ctx, input) {
      assertMemoryWritable(ctx);
      const scopesToTry: MemoryScope[] = input.scope ? [input.scope] : ['project', 'user'];
      const slug = normalizeMemorySlug(input.name);
      for (const sc of scopesToTry) {
        const resolved = buildMemoryScopeKey(ctx, sc, {
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.teammateId ? { teammateId: input.teammateId } : {}),
        });
        if (!resolved.eligible) continue;
        const removed = repository.deleteMemoryEntry(sc, resolved.scopeKey, slug);
        if (removed) {
          const remaining = repository.listMemoryEntries(sc, resolved.scopeKey);
          const heading =
            sc === 'user' ? 'Memory Index — user' : sc === 'project' ? 'Memory Index — project' : 'Memory Index — teammate';
          syncMemoryDiskMirror(memoryRootDir, sc, resolved.scopeKey, remaining, heading);
          return { deleted: true };
        }
      }
      return { deleted: false };
    },

    async memoryConsolidate(ctx, input) {
      assertMemoryWritable(ctx);
      if (input.sources.length === 0) {
        throw new RakkoError('INVALID_PARAMS', 'At least one source entry is required for consolidation', {
          traceId: ctx.traceId,
        });
      }
      const { scopeKey, heading } = resolveScopeOrThrow(ctx, input.scope, input.workingDir, input.teammateId);
      const excludeNames = new Set(input.sources.map((s) => parseNameFromFilename(s).name));
      const existingBefore = repository.listMemoryEntries(input.scope, scopeKey);
      const matchedCount = existingBefore.filter((e) => excludeNames.has(e.name)).length;

      const writeRes = validateAndWriteMemory(ctx, input.scope, scopeKey, heading, {
        ...input.target,
        mode: 'upsert',
        excludeNames,
      });
      return { ...writeRes, removedCount: matchedCount };
    },

    // --- A4-02 Skills ---

    async listSkills(ctx, input) {
      const trust = resolveProjectTrustState(ctx, input?.workingDir);
      const workspaceSkills = repository.listWorkspaceSkills(ctx.workspaceId);
      const { resolvedMap, untrustedProjectSkillCount } = discoverAllSkills({
        workspaceSkills,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        ...(userSkillsDir ? { userSkillsDir } : {}),
      });
      return buildSkillsListResult({
        resolvedMap,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        untrustedProjectSkillCount,
        ...(input?.budgetBytes !== undefined ? { budgetBytes: input.budgetBytes } : {}),
      });
    },

    async loadSkill(ctx, input) {
      const slug = input.slug.trim().toLowerCase();
      const trust = resolveProjectTrustState(ctx, input.workingDir);
      const workspaceSkills = repository.listWorkspaceSkills(ctx.workspaceId);
      const { resolvedMap } = discoverAllSkills({
        workspaceSkills,
        ...(trust.canonicalProjectRoot ? { canonicalProjectRoot: trust.canonicalProjectRoot } : {}),
        projectTrusted: trust.projectTrusted,
        ...(userSkillsDir ? { userSkillsDir } : {}),
      });
      const found = resolvedMap.get(slug);
      if (!found) {
        throw new RakkoError('NOT_FOUND', `Skill "${slug}" not found or requires project trust approval`, {
          traceId: ctx.traceId,
        });
      }
      return found;
    },

    async saveWorkspaceSkill(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      const row = repository.upsertWorkspaceSkill({
        workspaceId: ctx.workspaceId,
        slug,
        name: input.name.trim() || slug,
        description: input.description.replace(/\r?\n/g, ' ').trim(),
        content: input.content,
      });
      return {
        slug: row.slug,
        name: row.name,
        description: row.description,
        updatedAtMs: row.updatedAtMs,
      };
    },

    async deleteWorkspaceSkill(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      return { deleted: repository.deleteWorkspaceSkill(ctx.workspaceId, slug) };
    },

    async setProjectTrust(ctx, input) {
      const trust = resolveProjectTrustState(ctx, input.workingDir);
      if (!trust.normalizedRoot) {
        throw new RakkoError('INVALID_PARAMS', `Directory "${input.workingDir}" cannot be resolved as a project root`, {
          traceId: ctx.traceId,
        });
      }
      return repository.setProjectTrust({
        workspaceId: ctx.workspaceId,
        canonicalRepoRoot: trust.normalizedRoot,
        trusted: input.trusted,
        trustedByUserId: ctx.actorUserId,
      });
    },

    async listTrustedProjects(ctx) {
      return repository.listTrustedProjects(ctx.workspaceId);
    },

    // --- A4-03 External MCP Gateway ---

    async mcpRegister(ctx, input) {
      const slug = normalizeMemorySlug(input.slug);
      if (input.transport === 'stdio' && !input.command?.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'stdio MCP server requires a command', { traceId: ctx.traceId });
      }
      if (input.transport === 'streamable-http' && !input.url?.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'streamable-http MCP server requires a URL', { traceId: ctx.traceId });
      }
      let secretsEnc: string | undefined;
      if (input.env || input.headers) {
        secretsEnc = secretCipher.encrypt(
          JSON.stringify({
            ...(input.env ? { env: input.env } : {}),
            ...(input.headers ? { headers: input.headers } : {}),
          }),
        );
      }
      const saved = repository.upsertMcpServer({
        workspaceId: ctx.workspaceId,
        slug,
        name: input.name.trim() || slug,
        transport: input.transport,
        ...(input.command ? { command: input.command.trim() } : {}),
        ...(input.args ? { args: input.args } : {}),
        ...(input.url ? { url: input.url.trim() } : {}),
        ...(secretsEnc !== undefined ? { secretsEnc } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
      });

      if (input.autoSync !== false && saved.enabled) {
        try {
          const synced = await syncSingleServerTools(saved);
          return { server: synced.server, tools: synced.tools };
        } catch {
          // Registration still succeeds even if remote MCP is temporarily offline; lastError is recorded.
          const latest = repository.getMcpServerById(saved.id)!;
          return {
            server: stripSecrets(latest),
            tools: repository.listToolFingerprints(saved.id, saved.slug),
          };
        }
      }
      return {
        server: stripSecrets(saved),
        tools: repository.listToolFingerprints(saved.id, saved.slug),
      };
    },

    async mcpListServers(ctx) {
      return repository.listMcpServers(ctx.workspaceId).map(stripSecrets);
    },

    async mcpDeleteServer(ctx, input) {
      return { deleted: repository.deleteMcpServer(ctx.workspaceId, input.serverId) };
    },

    async mcpSyncTools(ctx, input) {
      const server = repository.getMcpServerById(input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      return syncSingleServerTools(server);
    },

    async mcpListTools(ctx, input) {
      const servers = input?.serverId
        ? [repository.getMcpServerById(input.serverId)].filter(
            (s): s is StoredMcpServer => Boolean(s && s.workspaceId === ctx.workspaceId),
          )
        : repository.listMcpServers(ctx.workspaceId).filter((s) => s.enabled);

      const allowFilter = input?.allowedQualifiedTools ? new Set(input.allowedQualifiedTools) : null;
      const out: McpToolRosterEntry[] = [];
      for (const s of servers) {
        const serverAllow = s.allowedTools ? new Set(s.allowedTools) : null;
        const fps = repository.listToolFingerprints(s.id, s.slug);
        for (const fp of fps) {
          if (serverAllow && !serverAllow.has(fp.toolName)) continue;
          const qualifiedName = `${s.slug}.${fp.toolName}`;
          if (allowFilter && !allowFilter.has(qualifiedName)) continue;
          if (!input?.includeDrifted && fp.status === 'schema_drifted') continue;
          out.push({
            serverId: s.id,
            serverSlug: s.slug,
            serverName: s.name,
            toolName: fp.toolName,
            qualifiedName,
            shortDescription: fp.description.replace(/\s+/g, ' ').trim().slice(0, 120),
            status: fp.status,
            sha256: fp.sha256,
          });
        }
      }
      return out;
    },

    async mcpDescribeTool(ctx, input) {
      const server =
        repository.getMcpServerById(input.serverId) ?? repository.getMcpServerBySlug(ctx.workspaceId, input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" not found on MCP server "${server.slug}"`, {
          traceId: ctx.traceId,
        });
      }
      return fp;
    },

    async mcpCallTool(ctx, input) {
      const server =
        repository.getMcpServerById(input.serverId) ?? repository.getMcpServerBySlug(ctx.workspaceId, input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      if (!server.enabled) {
        throw new RakkoError('FORBIDDEN', `MCP server "${server.slug}" is disabled`, { traceId: ctx.traceId });
      }
      if (server.allowedTools && !server.allowedTools.includes(input.toolName)) {
        throw new RakkoError('FORBIDDEN', `Tool "${input.toolName}" is not in server "${server.slug}" allowlist`, {
          traceId: ctx.traceId,
        });
      }
      const qualified = `${server.slug}.${input.toolName}`;
      if (input.allowedQualifiedTools && !input.allowedQualifiedTools.includes(qualified)) {
        throw new RakkoError('FORBIDDEN', `Tool "${qualified}" is not permitted for this session`, {
          traceId: ctx.traceId,
        });
      }

      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" is not registered; sync server tools first`, {
          traceId: ctx.traceId,
        });
      }
      // KM-05: Hard block any drifted tool until explicitly re-approved by user/admin!
      if (fp.status === 'schema_drifted') {
        throw new RakkoError(
          'MCP_SCHEMA_DRIFTED',
          `Tool "${qualified}" is frozen due to unapproved schema/description drift (SHA-256 mismatch). Review diff and approve before calling.`,
          {
            traceId: ctx.traceId,
            details: {
              serverId: server.id,
              toolName: fp.toolName,
              approvedSha256: fp.sha256,
              driftedSha256: fp.driftedSha256,
            },
          },
        );
      }

      const secrets = decryptSecrets(server);
      const res = await mcpTransport.callTool(
        {
          transport: server.transport,
          ...(server.command ? { command: server.command } : {}),
          args: server.args,
          ...(server.url ? { url: server.url } : {}),
          secrets,
        },
        input.toolName,
        input.arguments ?? {},
      );
      return {
        serverId: server.id,
        toolName: input.toolName,
        isError: res.isError,
        content: res.content,
      };
    },

    async mcpApproveDrift(ctx, input) {
      const server = repository.getMcpServerById(input.serverId);
      if (!server || server.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `MCP server "${input.serverId}" not found`, { traceId: ctx.traceId });
      }
      const fp = repository.getToolFingerprint(server.id, server.slug, input.toolName);
      if (!fp) {
        throw new RakkoError('NOT_FOUND', `Tool "${input.toolName}" not found on server "${server.slug}"`, {
          traceId: ctx.traceId,
        });
      }
      if (fp.status === 'schema_drifted' && fp.driftedSha256) {
        repository.upsertApprovedToolFingerprint({
          serverId: server.id,
          toolName: fp.toolName,
          description: fp.driftedDescription ?? fp.description,
          inputSchemaJson: fp.driftedInputSchemaJson ?? fp.inputSchemaJson,
          sha256: fp.driftedSha256,
        });
      }
      return repository.getToolFingerprint(server.id, server.slug, fp.toolName)!;
    },

    async buildPromptEcosystemAppendix(ctx, input) {
      const sections: string[] = [];

      // 1. Compact Memory Index (KM-01 / KM-02)
      if (input?.readProjectMemory !== false) {
        const memIdx = await slice.getPromptMemoryIndex(ctx, input);
        if (memIdx.combinedMarkdown) {
          sections.push(
            [
              '[Rakko Long-Term Memory Index]',
              'Use memory_read(name) for full details, memory_search(query) to search, and memory_write(...) to persist durable user preferences or project rules.',
              memIdx.combinedMarkdown,
            ].join('\n'),
          );
        }
      }

      // 1b. Teammate dedicated memory notes (if teammateId specified)
      if (input?.teammateId) {
        const tmMems = repository.listMemoryEntries('teammate', input.teammateId);
        if (tmMems.length > 0) {
          sections.push(
            [
              `[Teammate Dedicated Memory (${input.teammateId})]`,
              ...tmMems.slice(0, 12).map((m) => `- ${m.name}: ${m.title} — ${m.description}`),
            ].join('\n'),
          );
        }
      }

      // 2. Compact 3KB Skills Roster (KM-04), honoring teammate boundSkills if configured
      const skillsRes = await slice.listSkills(ctx, input);
      if (input?.boundSkills && input.boundSkills.length > 0) {
        const boundSet = new Set(input.boundSkills);
        const matched = skillsRes.skills.filter((s) => boundSet.has(s.slug));
        if (matched.length > 0) {
          sections.push(
            [
              '# Bound Teammate Skills (call skill_load(slug) before applying)',
              ...matched.map((s) => `- ${s.slug}: ${s.description}`),
            ].join('\n'),
          );
        }
      } else if (skillsRes.rosterMarkdown) {
        sections.push(skillsRes.rosterMarkdown.trim());
      }

      // 3. Lightweight External MCP Roster (KM-05), filtered by teammate allowedMcpTools
      const mcpTools = await slice.mcpListTools(ctx, {
        includeDrifted: false,
        ...(Array.isArray(input?.allowedMcpTools) ? { allowedQualifiedTools: input.allowedMcpTools } : {}),
      });
      if (mcpTools.length > 0) {
        const mcpLines = [
          '# External MCP Tools (call mcp_describe_tool before mcp_call_tool)',
          ...mcpTools.slice(0, 40).map((t) => `- ${t.qualifiedName}: ${t.shortDescription}`),
        ];
        sections.push(mcpLines.join('\n'));
      }

      if (input?.boundPlugins && input.boundPlugins.length > 0) {
        sections.push(
          [
            '# Bound Node Plugins / Hosted Apps',
            ...input.boundPlugins.map((p) => `- ${p}`),
          ].join('\n'),
        );
      }

      // 4. B0 Lightweight Project Asset Hub & KB Roster (on-demand pointers, zero context bloat)
      if (input?.projectId) {
        const assets = repository.listProjectAssets(ctx.workspaceId, input.projectId, { limit: 15 });
        const kbs = repository.listKnowledgeBases(ctx.workspaceId, {
          ownerKind: 'project',
          ownerId: input.projectId,
        });
        const totalDocs = kbs.reduce((acc, k) => acc + k.docCount, 0);
        const recentCtx = repository.listProjectContextEntries(ctx.workspaceId, input.projectId, 5);
        if (assets.length > 0 || totalDocs > 0 || recentCtx.length > 0) {
          const hubLines: string[] = [
            `# Project Asset Hub & Context (projectId=${input.projectId})`,
            'Use kb_search(query) to search project docs (results wrapped as trusted="false"), project_asset_list/read/put to inspect or save shared artifacts (asset:// URIs), and project_context_list(query?) to inspect prior session work ledgers.',
          ];
          if (totalDocs > 0) {
            hubLines.push(`- Knowledge Base: ${totalDocs} indexed document(s) across ${kbs.length} KB(s)`);
          }
          if (assets.length > 0) {
            hubLines.push(
              `- Project Assets / raw/ (${assets.length} shown): ${assets
                .slice(0, 8)
                .map((a) => `${a.name} (${a.uri})`)
                .join(', ')}`,
            );
          }
          if (recentCtx.length > 0) {
            hubLines.push(
              `- Recent Session Contexts: ${recentCtx
                .slice(0, 4)
                .map((c) => `${c.title} [${c.kind}]`)
                .join(' | ')}`,
            );
          }
          sections.push(hubLines.join('\n'));
        }

        // 5. B2.5 / B2.6 Project LLM Wiki L0 Route Map (<=3KB compact overview)
        const wikiPrompt = await deps.getService().wikiGetPromptIndex(ctx, { projectId: input.projectId, maxBytes: 3072 });
        if (wikiPrompt.promptBlock) {
          const pinNote = input.contextSnapshotId
            ? `\n[Context Snapshot Pinned: ${input.contextSnapshotId} — pass asOfSnapshotId="${input.contextSnapshotId}" to project_context_locate for consistent run-start context]`
            : '';
          sections.push(`${wikiPrompt.promptBlock}${pinNote}`);
        }
      }

      return sections.join('\n\n').trim();
    },
  };

  return slice;
}
