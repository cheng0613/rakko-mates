import crypto from 'node:crypto';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type RequestContext,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import {
  ModelGatewayRepository,
  hashSessionToken,
  type BudgetCounterRecord,
  type BudgetScopeKind,
  type BudgetScopeRef,
  type ProviderModelEntry,
  type SessionTokenRecord,
  type UsageLedgerEntry,
} from '../db/repository.js';
import {
  decodeSseChunk,
  encodeUpstreamRequest,
  type CanonicalLlmRequest,
  type CanonicalLlmResponse,
  type CanonicalStreamChunk,
  type CanonicalUsage,
  type ModelProtocol,
} from '../protocol-bridge.js';

export type SemanticModelGroup = 'fast' | 'standard' | 'expert' | 'vision-cua';

export interface ProviderRouteSpec {
  providerId: string;
  protocol: ModelProtocol;
  modelId: string;
  /** Upstream API key stays sealed inside model-gateway; never returned to callers or logs. */
  apiKey?: string;
  baseUrl?: string;
  inputMicrosPer1k: number;
  outputMicrosPer1k: number;
  cacheReadMicrosPer1k?: number;
}

export type UpstreamExecutor = (
  route: ProviderRouteSpec,
  req: CanonicalLlmRequest,
) => Promise<{ status: number; response?: CanonicalLlmResponse; errorMessage?: string }>;

export type UpstreamStreamExecutor = (
  route: ProviderRouteSpec,
  req: CanonicalLlmRequest,
  onChunk: (chunk: CanonicalStreamChunk) => void,
) => Promise<{ status: number; errorMessage?: string }>;

export interface SecretEncryptor {
  encrypt(plaintext: string): string;
  decrypt(envelope: string): string;
}

export interface ModelGatewayServiceDeps {
  repository: ModelGatewayRepository;
  routes?: Record<SemanticModelGroup, ProviderRouteSpec[]>;
  upstreamExecutor?: UpstreamExecutor;
  upstreamStreamExecutor?: UpstreamStreamExecutor;
  secretCipher?: SecretEncryptor;
  eventBus?: EventBus;
}

export interface IssueSessionTokenInput {
  sessionId: string;
  rootRunId?: string;
  allowedGroups: SemanticModelGroup[];
  ttlMs?: number;
}

export interface CompleteInput {
  sessionToken?: string;
  modelGroup: SemanticModelGroup;
  request: CanonicalLlmRequest;
  estimatedMicros?: number;
  sessionId?: string;
  rootRunId?: string;
}

export interface ProviderSummary {
  providerId: string;
  displayName?: string;
  enabled?: boolean;
  sortOrder?: number;
  allowRemoteCall?: boolean;
  modelGroup: SemanticModelGroup | 'all';
  protocol: ModelProtocol;
  baseUrl: string;
  modelId: string;
  models?: ProviderModelEntry[];
  customHeaders?: Record<string, string>;
  hasApiKey: boolean;
}

export interface ModelGatewayService {
  readonly repository: ModelGatewayRepository;
  issueSessionToken(
    ctx: RequestContext,
    input: IssueSessionTokenInput,
  ): Promise<{ sessionToken: string; expiresAtMs: number }>;
  validateSessionToken(rawToken: string, requestedGroup?: string): SessionTokenRecord;
  renewSessionToken(rawToken: string, ttlMs?: number): { renewed: boolean; expiresAtMs: number };
  revokeSessionToken(ctx: RequestContext, input: { sessionToken: string }): Promise<{ revoked: boolean }>;
  registerRunBudget(
    ctx: RequestContext,
    input: { rootRunId: string; limitMicros: number },
  ): Promise<BudgetCounterRecord>;
  setBudgetLimit(
    ctx: RequestContext,
    input: { scopeKind: BudgetScopeKind; scopeId: string; periodKey: string; limitMicros: number },
  ): Promise<BudgetCounterRecord>;
  getBudgetStatus(
    ctx: RequestContext,
    input: { scopeKind: BudgetScopeKind; scopeId: string; periodKey: string },
  ): Promise<BudgetCounterRecord | null>;
  listRoutes(): Promise<Array<{ group: SemanticModelGroup; targets: Array<{ providerId: string; protocol: ModelProtocol; modelId: string }> }>>;
  saveProviderConfig(
    ctx: RequestContext,
    input: {
      providerId?: string;
      displayName?: string;
      enabled?: boolean;
      sortOrder?: number;
      allowRemoteCall?: boolean;
      modelGroup?: SemanticModelGroup | 'all';
      protocol?: ModelProtocol;
      baseUrl: string;
      apiKey?: string;
      modelId?: string;
      models?: ProviderModelEntry[];
      customHeaders?: Record<string, string>;
      inputMicrosPer1k?: number;
      outputMicrosPer1k?: number;
      cacheReadMicrosPer1k?: number;
    },
  ): Promise<ProviderSummary>;
  listProviderConfigs(ctx: RequestContext): Promise<ProviderSummary[]>;
  deleteProviderConfig(ctx: RequestContext, input: { providerId: string }): Promise<{ deleted: boolean }>;
  testProviderConnection(
    ctx: RequestContext,
    input: {
      providerId?: string;
      protocol?: ModelProtocol;
      baseUrl: string;
      modelId: string;
      apiKey?: string;
      customHeaders?: Record<string, string>;
    },
  ): Promise<{ ok: boolean; status: number; latencyMs: number; message: string }>;
  fetchProviderModels(
    ctx: RequestContext,
    input: {
      providerId?: string;
      protocol?: ModelProtocol;
      baseUrl: string;
      apiKey?: string;
      customHeaders?: Record<string, string>;
    },
  ): Promise<{ ok: boolean; status: number; latencyMs: number; message: string; models: ProviderModelEntry[] }>;
  getActiveProviderSummary(ctx: RequestContext): Promise<ProviderSummary | null>;
  resolveRouteForProxy(
    rawSessionToken: string,
    requestedGroupOrModel?: string,
  ): { token: SessionTokenRecord; route: ProviderRouteSpec };
  resolveRoutesForProxy(
    rawSessionToken: string,
    requestedGroupOrModel?: string,
  ): { token: SessionTokenRecord; candidates: ProviderRouteSpec[]; modelGroup: SemanticModelGroup };
  reserveProxyBudget(
    ctx: RequestContext,
    input: { rootRunId?: string; estimatedMicros?: number },
  ): { reservedScopes: BudgetScopeRef[]; estimatedMicros: number };
  settleProxyBudget(
    ctx: RequestContext,
    input: {
      reservedScopes: readonly BudgetScopeRef[];
      estimatedMicros: number;
      actualMicros: number;
      ledger?: {
        sessionId?: string;
        rootRunId?: string;
        providerId: string;
        modelId: string;
        usage: CanonicalUsage;
      };
    },
  ): Promise<UsageLedgerEntry | undefined>;
  complete(
    ctx: RequestContext,
    input: CompleteInput,
  ): Promise<{ response: CanonicalLlmResponse; providerId: string; costMicros: number; fallbackUsed: boolean }>;
  stream(
    ctx: RequestContext,
    input: CompleteInput,
    onChunk: (chunk: CanonicalStreamChunk) => void,
  ): Promise<{
    text: string;
    thinking: string;
    model: string;
    providerId: string;
    usage: CanonicalUsage;
    costMicros: number;
    fallbackUsed: boolean;
  }>;
  recordPassthroughUsage(
    ctx: RequestContext,
    input: {
      sessionId?: string;
      rootRunId?: string;
      providerId: string;
      modelId: string;
      usage: CanonicalUsage;
      costMicros: number;
    },
  ): Promise<UsageLedgerEntry>;
  queryUsageLedger(
    ctx: RequestContext,
    input?: { rootRunId?: string; limit?: number },
  ): Promise<UsageLedgerEntry[]>;
}

export interface ModelPricingSpec {
  inputMicrosPer1k: number;
  outputMicrosPer1k: number;
  cacheReadMicrosPer1k: number;
}

const MODEL_PRICING_PATTERNS: Array<[RegExp, ModelPricingSpec]> = [
  [/claude.*opus/i, { inputMicrosPer1k: 15_000, outputMicrosPer1k: 75_000, cacheReadMicrosPer1k: 1_500 }],
  [/claude.*sonnet/i, { inputMicrosPer1k: 3_000, outputMicrosPer1k: 15_000, cacheReadMicrosPer1k: 300 }],
  [/claude.*haiku/i, { inputMicrosPer1k: 800, outputMicrosPer1k: 4_000, cacheReadMicrosPer1k: 80 }],
  [/gpt-4o-mini/i, { inputMicrosPer1k: 150, outputMicrosPer1k: 600, cacheReadMicrosPer1k: 75 }],
  [/gpt-4o|gpt-5/i, { inputMicrosPer1k: 2_500, outputMicrosPer1k: 10_000, cacheReadMicrosPer1k: 1_250 }],
  [/gemini.*flash/i, { inputMicrosPer1k: 150, outputMicrosPer1k: 600, cacheReadMicrosPer1k: 38 }],
  [/gemini.*pro/i, { inputMicrosPer1k: 1_250, outputMicrosPer1k: 5_000, cacheReadMicrosPer1k: 312 }],
  [/deepseek.*flash/i, { inputMicrosPer1k: 140, outputMicrosPer1k: 280, cacheReadMicrosPer1k: 14 }],
  [/deepseek/i, { inputMicrosPer1k: 270, outputMicrosPer1k: 1_100, cacheReadMicrosPer1k: 70 }],
];

export function inferProviderModelMeta(modelId: string, contextWindowHint?: number): ProviderModelEntry {
  const lower = modelId.toLowerCase();
  const isEmbedding = /embed|bge-|text-embedding|rerank|whisper|tts/i.test(lower);
  let vendor = '其他';
  if (/deepseek/i.test(lower)) vendor = '深度求索';
  else if (/minimax|abab/i.test(lower)) vendor = 'MINIMAX';
  else if (/claude|anthropic/i.test(lower)) vendor = 'Anthropic';
  else if (/gpt|o1|o3|o4|openai|chatgpt/i.test(lower)) vendor = 'OpenAI';
  else if (/gemini|gemma|google/i.test(lower)) vendor = 'Google';
  else if (/qwen|qwq/i.test(lower)) vendor = '通义千问';
  else if (/glm|chatglm|zhipu/i.test(lower)) vendor = '智谱';
  else if (/kimi|moonshot/i.test(lower)) vendor = 'Moonshot';
  else if (/doubao|seed/i.test(lower)) vendor = '字节豆包';
  else if (/llama|meta/i.test(lower)) vendor = 'Meta';
  else if (/grok|xai/i.test(lower)) vendor = 'xAI';
  else if (/mistral|mixtral|codestral/i.test(lower)) vendor = 'Mistral';
  else if (modelId.includes('/')) vendor = modelId.split('/')[0] || '其他';

  let contextWindow = contextWindowHint;
  if (!contextWindow) {
    if (/gemini.*(1\.5|2\.|2\.5|3)/i.test(lower)) contextWindow = 1_048_576;
    else if (/claude.*(3\.5|3\.7|4)/i.test(lower)) contextWindow = 200_000;
    else if (/deepseek.*v4/i.test(lower)) contextWindow = 500_000;
    else if (/deepseek|gpt-4o|gpt-5|o3|o4|qwen|kimi|glm-4|minimax/i.test(lower)) contextWindow = 128_000;
    else contextWindow = isEmbedding ? 8_192 : 128_000;
  }

  const reasoningEffort: ProviderModelEntry['reasoningEffort'] =
    /r1|o1|o3|o4|reasoner|thinking|opus|sonnet-4|pro|v4|qwq/i.test(lower) && !isEmbedding ? 'high' : '';
  const pricing = resolveModelPricing(modelId);
  return {
    id: modelId,
    vendor,
    kind: isEmbedding ? 'embedding' : 'chat',
    contextWindow,
    inputMicrosPer1k: pricing.inputMicrosPer1k,
    outputMicrosPer1k: pricing.outputMicrosPer1k,
    reasoningEffort,
    enabled: true,
  };
}

function normalizeProviderModels(models: ProviderModelEntry[] | undefined, fallbackModelId: string): ProviderModelEntry[] {
  const seen = new Set<string>();
  const list: ProviderModelEntry[] = [];
  for (const raw of models ?? []) {
    const id = raw.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const inferred = inferProviderModelMeta(id, raw.contextWindow);
    const vendor = raw.vendor?.trim() || inferred.vendor;
    const kind = raw.kind ?? inferred.kind;
    list.push({
      ...inferred,
      ...raw,
      id,
      ...(vendor ? { vendor } : {}),
      ...(kind ? { kind } : {}),
      enabled: raw.enabled !== false,
    });
  }
  if (list.length === 0 && fallbackModelId.trim()) {
    list.push(inferProviderModelMeta(fallbackModelId.trim()));
  }
  return list;
}

export function resolveModelPricing(
  modelId: string,
  overrides?: Partial<ModelPricingSpec>,
): ModelPricingSpec {
  const matched =
    MODEL_PRICING_PATTERNS.find(([re]) => re.test(modelId))?.[1] ?? {
      inputMicrosPer1k: 500,
      outputMicrosPer1k: 1_500,
      cacheReadMicrosPer1k: 50,
    };
  return {
    inputMicrosPer1k: overrides?.inputMicrosPer1k ?? matched.inputMicrosPer1k,
    outputMicrosPer1k: overrides?.outputMicrosPer1k ?? matched.outputMicrosPer1k,
    cacheReadMicrosPer1k: overrides?.cacheReadMicrosPer1k ?? matched.cacheReadMicrosPer1k,
  };
}

export function calculateCostMicros(route: ProviderRouteSpec, usage: CanonicalUsage): number {
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
  const cacheRate = route.cacheReadMicrosPer1k ?? Math.floor(route.inputMicrosPer1k / 10);
  const inputCost = (uncachedInput * route.inputMicrosPer1k) / 1000;
  const cacheCost = (usage.cacheReadTokens * cacheRate) / 1000;
  const outputCost = (usage.outputTokens * route.outputMicrosPer1k) / 1000;
  return Math.max(0, Math.round(inputCost + cacheCost + outputCost));
}

function currentDayPeriodKey(): string {
  return new Date().toISOString().slice(0, 10);
}

const DEFAULT_ROUTES: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
  fast: [{ providerId: 'default-local', protocol: 'openai-chat', modelId: 'gpt-4o-mini', inputMicrosPer1k: 150, outputMicrosPer1k: 600 }],
  standard: [{ providerId: 'default-local', protocol: 'anthropic-messages', modelId: 'claude-sonnet', inputMicrosPer1k: 3000, outputMicrosPer1k: 15000 }],
  expert: [{ providerId: 'default-local', protocol: 'anthropic-messages', modelId: 'claude-opus', inputMicrosPer1k: 15000, outputMicrosPer1k: 75000 }],
  'vision-cua': [{ providerId: 'default-local', protocol: 'gemini-native', modelId: 'gemini-2.5-pro', inputMicrosPer1k: 1250, outputMicrosPer1k: 5000 }],
};

export function createOpenAiHttpExecutor(timeoutMs = 60_000): UpstreamExecutor {
  return async (route, req) => {
    if (!route.baseUrl) {
      return { status: 503, errorMessage: `Provider "${route.providerId}" has no baseUrl configured` };
    }
    const url = `${route.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const body = encodeUpstreamRequest('openai-chat', { ...req, model: route.modelId, stream: false });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (route.apiKey) headers.authorization = `Bearer ${route.apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return { status: resp.status, errorMessage: text || `Upstream HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        id?: string;
        model?: string;
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        };
      };
      const choice = json.choices?.[0];
      const msg = choice?.message;
      const finish = choice?.finish_reason;
      const toolCalls = (msg?.tool_calls ?? []).map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? '',
        argumentsJson: tc.function?.arguments ?? '{}',
      }));
      const usage: CanonicalUsage = {
        inputTokens: Number(json.usage?.prompt_tokens ?? 0),
        outputTokens: Number(json.usage?.completion_tokens ?? 0),
        cacheReadTokens: Number(json.usage?.prompt_tokens_details?.cached_tokens ?? 0),
        cacheWriteTokens: Number(json.usage?.prompt_tokens_details?.cache_write_tokens ?? 0),
      };
      return {
        status: resp.status,
        response: {
          id: json.id ?? createPrefixedId(ID_PREFIXES.sessionEvent),
          model: json.model ?? route.modelId,
          text: msg?.content ?? '',
          ...(msg?.reasoning_content ? { thinking: msg.reasoning_content } : {}),
          toolCalls,
          usage,
          stopReason: finish === 'tool_calls' ? 'tool_calls' : finish === 'length' ? 'max_tokens' : 'stop',
        },
      };
    } catch (err) {
      return { status: 503, errorMessage: err instanceof Error ? err.message : 'Upstream fetch failed' };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createOpenAiHttpStreamExecutor(timeoutMs = 120_000): UpstreamStreamExecutor {
  return async (route, req, onChunk) => {
    if (!route.baseUrl) {
      return { status: 503, errorMessage: `Provider "${route.providerId}" has no baseUrl configured` };
    }
    const url = `${route.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const body = encodeUpstreamRequest('openai-chat', { ...req, model: route.modelId, stream: true });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (route.apiKey) headers.authorization = `Bearer ${route.apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) {
        const text = await resp.text().catch(() => '');
        return { status: resp.status || 503, errorMessage: text || `Upstream HTTP ${resp.status}` };
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx: number;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            for (const chunk of decodeSseChunk('openai-chat', parsed)) {
              onChunk(chunk);
            }
          } catch {
            // Skip malformed SSE keepalive frames
          }
        }
      }
      return { status: resp.status };
    } catch (err) {
      return { status: 503, errorMessage: err instanceof Error ? err.message : 'Upstream stream failed' };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createModelGatewayService(deps: ModelGatewayServiceDeps): ModelGatewayService {
  const { repository, eventBus, secretCipher } = deps;
  const baseRoutes: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
    fast: [...(deps.routes?.fast ?? DEFAULT_ROUTES.fast)],
    standard: [...(deps.routes?.standard ?? DEFAULT_ROUTES.standard)],
    expert: [...(deps.routes?.expert ?? DEFAULT_ROUTES.expert)],
    'vision-cua': [...(deps.routes?.['vision-cua'] ?? DEFAULT_ROUTES['vision-cua'])],
  };
  const routes: Record<SemanticModelGroup, ProviderRouteSpec[]> = {
    fast: [...baseRoutes.fast],
    standard: [...baseRoutes.standard],
    expert: [...baseRoutes.expert],
    'vision-cua': [...baseRoutes['vision-cua']],
  };

  const GROUPS: SemanticModelGroup[] = ['fast', 'standard', 'expert', 'vision-cua'];

  const rebuildRoutesFromDb = () => {
    for (const g of GROUPS) {
      routes[g] = [...baseRoutes[g]];
    }
    if (!secretCipher) return;
    const stored = repository.listProviderConfigs().filter((p) => p.enabled);
    // Apply lower priority first so higher priority (smaller sortOrder, or newer updatedAtMs on ties) wins!
    const sortAsc = [...stored].sort((a, b) => b.sortOrder - a.sortOrder || a.updatedAtMs - b.updatedAtMs);
    const ordered = [
      ...sortAsc.filter((p) => p.modelGroup === 'all'),
      ...sortAsc.filter((p) => p.modelGroup !== 'all'),
    ];
    for (const p of ordered) {
      try {
        const apiKey = p.encryptedApiKey ? secretCipher.decrypt(p.encryptedApiKey) : undefined;
        const normalizedModels = normalizeProviderModels(p.models, p.modelId);
        const primaryMatch = normalizedModels.find((m) => m.id === p.modelId && m.enabled);
        const firstEnabledChat = normalizedModels.find((m) => m.enabled && m.kind !== 'embedding');
        const effectiveModelId = primaryMatch?.id ?? firstEnabledChat?.id ?? p.modelId;
        const spec: ProviderRouteSpec = {
          providerId: p.providerId,
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          modelId: effectiveModelId,
          ...(apiKey ? { apiKey } : {}),
          inputMicrosPer1k: p.inputMicrosPer1k,
          outputMicrosPer1k: p.outputMicrosPer1k,
          cacheReadMicrosPer1k: p.cacheReadMicrosPer1k,
        };
        const targetGroups = p.modelGroup === 'all' ? GROUPS : [p.modelGroup];
        for (const g of targetGroups) {
          const rest = routes[g].filter((r) => r.providerId !== p.providerId && r.providerId !== 'default-local');
          routes[g] = [spec, ...rest];
        }
      } catch {
        // Ignore undecryptable legacy record; fallback to env/defaults
      }
    }
  };

  rebuildRoutesFromDb();
  const executor: UpstreamExecutor =
    deps.upstreamExecutor ??
    (async () => ({
      status: 503,
      errorMessage: 'No upstream provider executor configured',
    }));
  const streamExecutor: UpstreamStreamExecutor =
    deps.upstreamStreamExecutor ??
    (async () => ({
      status: 503,
      errorMessage: 'No upstream stream executor configured',
    }));

  const buildBudgetScopes = (ctx: RequestContext, rootRunId?: string): BudgetScopeRef[] => {
    const day = currentDayPeriodKey();
    const scopes: BudgetScopeRef[] = [
      { scopeKind: 'org', scopeId: ctx.orgId, periodKey: day },
      { scopeKind: 'workspace', scopeId: ctx.workspaceId, periodKey: day },
      { scopeKind: 'user', scopeId: ctx.actorUserId, periodKey: day },
    ];
    if (rootRunId) {
      scopes.push({ scopeKind: 'run', scopeId: rootRunId, periodKey: 'run' });
    }
    return scopes;
  };

  const validateSessionToken = (rawToken: string, requestedGroup?: string): SessionTokenRecord => {
    const rec = repository.getSessionToken(hashSessionToken(rawToken));
    if (!rec || rec.revokedAtMs !== null || Date.now() > rec.expiresAtMs) {
      throw new RakkoError('UNAUTHORIZED', 'Session token is missing, expired, or revoked');
    }
    if (requestedGroup && !rec.allowedGroups.includes(requestedGroup)) {
      throw new RakkoError('FORBIDDEN', `Session token is not authorized for model group "${requestedGroup}"`);
    }
    return rec;
  };

  return {
    repository,

    async issueSessionToken(ctx, input) {
      const rawToken = `rk_sess_${crypto.randomBytes(24).toString('hex')}`;
      const expiresAtMs = Date.now() + (input.ttlMs ?? 30 * 60 * 1000);
      repository.saveSessionToken({
        tokenHash: hashSessionToken(rawToken),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        sessionId: input.sessionId,
        ...(input.rootRunId ? { rootRunId: input.rootRunId } : {}),
        allowedGroups: input.allowedGroups,
        expiresAtMs,
        revokedAtMs: null,
      });
      return { sessionToken: rawToken, expiresAtMs };
    },

    validateSessionToken,

    renewSessionToken(rawToken, ttlMs = 30 * 60 * 1000) {
      const hash = hashSessionToken(rawToken);
      const rec = repository.getSessionToken(hash);
      if (!rec || rec.revokedAtMs !== null) {
        throw new RakkoError('UNAUTHORIZED', 'Session token is missing or revoked');
      }
      const nextExp = Date.now() + ttlMs;
      const renewed = repository.extendSessionToken(hash, nextExp);
      return { renewed, expiresAtMs: nextExp };
    },

    async revokeSessionToken(_ctx, input) {
      return { revoked: repository.revokeSessionToken(hashSessionToken(input.sessionToken)) };
    },

    async registerRunBudget(_ctx, input) {
      if (!Number.isSafeInteger(input.limitMicros) || input.limitMicros < 0) {
        throw new RakkoError('INVALID_PARAMS', 'limitMicros must be a non-negative safe integer');
      }
      return repository.upsertBudgetLimit(
        { scopeKind: 'run', scopeId: input.rootRunId, periodKey: 'run' },
        input.limitMicros,
      );
    },

    async setBudgetLimit(_ctx, input) {
      if (!Number.isSafeInteger(input.limitMicros) || input.limitMicros < 0) {
        throw new RakkoError('INVALID_PARAMS', 'limitMicros must be a non-negative safe integer');
      }
      return repository.upsertBudgetLimit(
        { scopeKind: input.scopeKind, scopeId: input.scopeId, periodKey: input.periodKey },
        input.limitMicros,
      );
    },

    async getBudgetStatus(_ctx, input) {
      return repository.getBudgetCounter(input) ?? null;
    },

    async listRoutes() {
      return (Object.keys(routes) as SemanticModelGroup[]).map((group) => ({
        group,
        // Never expose apiKey!
        targets: routes[group].map(({ providerId, protocol, modelId }) => ({ providerId, protocol, modelId })),
      }));
    },

    async saveProviderConfig(ctx, input) {
      if (!secretCipher) {
        throw new RakkoError('INTERNAL_ERROR', 'Secret cipher is not configured for provider persistence', {
          traceId: ctx.traceId,
        });
      }
      const providerId = input.providerId?.trim() || 'custom-openai';
      const existing = repository.listProviderConfigs(ctx.workspaceId).find((p) => p.providerId === providerId);
      const displayName = input.displayName?.trim() || existing?.displayName || providerId;
      const enabled = input.enabled ?? existing?.enabled ?? true;
      const sortOrder = input.sortOrder ?? existing?.sortOrder ?? 0;
      const allowRemoteCall = input.allowRemoteCall ?? existing?.allowRemoteCall ?? false;
      const modelGroup = input.modelGroup ?? existing?.modelGroup ?? 'all';
      const protocol: ModelProtocol = input.protocol ?? existing?.protocol ?? 'openai-chat';
      const baseUrl = input.baseUrl.trim();
      const rawModels = input.models ?? existing?.models;
      const explicitModelId = input.modelId?.trim();
      const firstFromModels = rawModels?.find((m) => m.enabled)?.id ?? rawModels?.[0]?.id;
      const modelId = explicitModelId || firstFromModels || existing?.modelId || '';
      if (!baseUrl || !modelId) {
        throw new RakkoError('INVALID_PARAMS', 'baseUrl and modelId are required', { traceId: ctx.traceId });
      }
      let models = normalizeProviderModels(rawModels, modelId);
      if (explicitModelId && !models.some((m) => m.id === explicitModelId)) {
        models = [inferProviderModelMeta(explicitModelId), ...models];
      }
      const customHeaders = input.customHeaders ?? existing?.customHeaders ?? {};
      const pricing = resolveModelPricing(modelId, {
        ...(input.inputMicrosPer1k !== undefined ? { inputMicrosPer1k: input.inputMicrosPer1k } : {}),
        ...(input.outputMicrosPer1k !== undefined ? { outputMicrosPer1k: input.outputMicrosPer1k } : {}),
        ...(input.cacheReadMicrosPer1k !== undefined ? { cacheReadMicrosPer1k: input.cacheReadMicrosPer1k } : {}),
      });
      const encryptedApiKey =
        input.apiKey !== undefined && input.apiKey.trim() !== ''
          ? secretCipher.encrypt(input.apiKey.trim())
          : (existing?.encryptedApiKey ?? '');
      repository.upsertProviderConfig({
        workspaceId: ctx.workspaceId,
        providerId,
        displayName,
        enabled,
        sortOrder,
        allowRemoteCall,
        modelGroup,
        protocol,
        baseUrl,
        modelId,
        models,
        customHeaders,
        encryptedApiKey,
        ...pricing,
      });
      rebuildRoutesFromDb();
      return {
        providerId,
        displayName,
        enabled,
        sortOrder,
        allowRemoteCall,
        modelGroup,
        protocol,
        baseUrl,
        modelId,
        models,
        customHeaders,
        hasApiKey: Boolean(encryptedApiKey),
      };
    },

    async listProviderConfigs(ctx) {
      return repository.listProviderConfigs(ctx.workspaceId).map((p) => ({
        providerId: p.providerId,
        displayName: p.displayName,
        enabled: p.enabled,
        sortOrder: p.sortOrder,
        allowRemoteCall: p.allowRemoteCall,
        modelGroup: p.modelGroup,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        modelId: p.modelId,
        models: normalizeProviderModels(p.models, p.modelId),
        customHeaders: p.customHeaders,
        hasApiKey: Boolean(p.encryptedApiKey),
      }));
    },

    async deleteProviderConfig(ctx, input) {
      const deleted = repository.deleteProviderConfig(ctx.workspaceId, input.providerId);
      rebuildRoutesFromDb();
      return { deleted };
    },

    async testProviderConnection(ctx, input) {
      const protocol: ModelProtocol = input.protocol ?? 'openai-chat';
      const baseUrl = input.baseUrl.trim().replace(/\/$/, '');
      const modelId = input.modelId.trim();
      if (!baseUrl || !modelId) {
        return { ok: false, status: 400, latencyMs: 0, message: 'baseUrl and modelId are required' };
      }
      let apiKey = input.apiKey?.trim() || '';
      if (!apiKey && input.providerId && secretCipher) {
        const stored = repository.listProviderConfigs(ctx.workspaceId).find((p) => p.providerId === input.providerId);
        if (stored?.encryptedApiKey) {
          try {
            apiKey = secretCipher.decrypt(stored.encryptedApiKey);
          } catch {
            // Ignore
          }
        }
      }
      if (!apiKey) {
        const active = routes.standard[0] ?? routes.fast[0];
        if (active && active.baseUrl?.replace(/\/$/, '') === baseUrl && active.apiKey) {
          apiKey = active.apiKey;
        }
      }

      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        let url: string;
        const headers: Record<string, string> = {
          ...(input.customHeaders ?? {}),
          'content-type': 'application/json',
        };
        let body: Record<string, unknown>;
        if (protocol === 'anthropic-messages') {
          url = `${baseUrl}/messages`;
          if (apiKey) headers['x-api-key'] = apiKey;
          headers['anthropic-version'] = '2023-06-01';
          body = { model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] };
        } else if (protocol === 'gemini-native') {
          url = `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
          body = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 8 } };
        } else {
          url = `${baseUrl}/chat/completions`;
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
          body = { model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] };
        }

        const resp = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const latencyMs = Date.now() - start;
        if (resp.ok) {
          return { ok: true, status: resp.status, latencyMs, message: `Connected (${latencyMs}ms)` };
        }
        const errText = await resp.text().catch(() => '');
        const safeErr = apiKey ? errText.split(apiKey).join('[REDACTED]') : errText;
        return {
          ok: false,
          status: resp.status,
          latencyMs,
          message: safeErr.slice(0, 200) || `HTTP ${resp.status}`,
        };
      } catch (err) {
        return {
          ok: false,
          status: 503,
          latencyMs: Date.now() - start,
          message: err instanceof Error ? err.message : 'Connection failed',
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async fetchProviderModels(ctx, input) {
      const protocol: ModelProtocol = input.protocol ?? 'openai-chat';
      const baseUrl = input.baseUrl.trim().replace(/\/$/, '');
      if (!baseUrl) {
        return { ok: false, status: 400, latencyMs: 0, message: '请先填写基础 URL', models: [] };
      }
      let apiKey = input.apiKey?.trim() || '';
      if (!apiKey && input.providerId && secretCipher) {
        const stored = repository.listProviderConfigs(ctx.workspaceId).find((p) => p.providerId === input.providerId);
        if (stored?.encryptedApiKey) {
          try {
            apiKey = secretCipher.decrypt(stored.encryptedApiKey);
          } catch {
            // Ignore
          }
        }
      }
      if (!apiKey) {
        const active = routes.standard[0] ?? routes.fast[0];
        if (active && active.baseUrl?.replace(/\/$/, '') === baseUrl && active.apiKey) {
          apiKey = active.apiKey;
        }
      }

      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const headers: Record<string, string> = { ...(input.customHeaders ?? {}), accept: 'application/json' };
        let url: string;
        if (protocol === 'anthropic-messages') {
          url = `${baseUrl}/models`;
          if (apiKey) headers['x-api-key'] = apiKey;
          headers['anthropic-version'] = '2023-06-01';
        } else if (protocol === 'gemini-native') {
          url = `${baseUrl}/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
        } else {
          url = `${baseUrl}/models`;
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        }
        const resp = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        const latencyMs = Date.now() - start;
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          const safeErr = apiKey ? errText.split(apiKey).join('[REDACTED]') : errText;
          return {
            ok: false,
            status: resp.status,
            latencyMs,
            message: safeErr.slice(0, 200) || `HTTP ${resp.status}`,
            models: [],
          };
        }
        const payload = (await resp.json().catch(() => ({}))) as {
          data?: Array<Record<string, unknown>>;
          models?: Array<Record<string, unknown>>;
        };
        const rawItems = Array.isArray(payload.data)
          ? payload.data
          : Array.isArray(payload.models)
            ? payload.models
            : [];
        const seen = new Set<string>();
        const discovered: ProviderModelEntry[] = [];
        for (const item of rawItems) {
          const rawId =
            typeof item.id === 'string'
              ? item.id
              : typeof item.name === 'string'
                ? item.name.replace(/^models\//, '')
                : '';
          const id = rawId.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const ctxHint =
            typeof item.context_length === 'number'
              ? item.context_length
              : typeof item.context_window === 'number'
                ? item.context_window
                : typeof item.inputTokenLimit === 'number'
                  ? item.inputTokenLimit
                  : undefined;
          const displayName =
            typeof item.display_name === 'string'
              ? item.display_name
              : typeof item.displayName === 'string'
                ? item.displayName
                : undefined;
          const entry = inferProviderModelMeta(id, ctxHint);
          discovered.push({
            ...entry,
            ...(displayName && displayName !== id ? { displayName } : {}),
          });
        }
        return {
          ok: true,
          status: resp.status,
          latencyMs,
          message: `已获取 ${discovered.length} 个模型 (${latencyMs}ms)`,
          models: discovered,
        };
      } catch (err) {
        return {
          ok: false,
          status: 503,
          latencyMs: Date.now() - start,
          message: err instanceof Error ? err.message : '拉取模型列表失败',
          models: [],
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async getActiveProviderSummary() {
      const primary = routes.standard[0] ?? routes.fast[0];
      if (!primary) return null;
      return {
        providerId: primary.providerId,
        modelGroup: 'standard',
        protocol: primary.protocol,
        baseUrl: primary.baseUrl ?? '',
        modelId: primary.modelId,
        hasApiKey: Boolean(primary.apiKey),
      };
    },

    resolveRoutesForProxy(rawSessionToken, requestedGroupOrModel) {
      const groupCandidate = (
        ['fast', 'standard', 'expert', 'vision-cua'].includes(requestedGroupOrModel ?? '')
          ? requestedGroupOrModel
          : 'standard'
      ) as SemanticModelGroup;
      const token = validateSessionToken(rawSessionToken, groupCandidate);
      // Auto-renew sliding window when active session token has < 15 min remaining
      if (token.expiresAtMs - Date.now() < 15 * 60 * 1000) {
        repository.extendSessionToken(token.tokenHash, Date.now() + 60 * 60 * 1000);
      }
      const candidates = (routes[groupCandidate]?.length ? routes[groupCandidate] : routes.standard).filter(
        (r) => Boolean(r.baseUrl),
      );
      if (candidates.length === 0) {
        throw new RakkoError('NODE_OFFLINE', `No active upstream provider configured for "${groupCandidate}"`);
      }
      return { token, candidates, modelGroup: groupCandidate };
    },

    resolveRouteForProxy(rawSessionToken, requestedGroupOrModel) {
      const { token, candidates } = this.resolveRoutesForProxy(rawSessionToken, requestedGroupOrModel);
      return { token, route: candidates[0]! };
    },

    reserveProxyBudget(ctx, input) {
      const estimatedMicros = input.estimatedMicros ?? 5_000;
      const scopes = buildBudgetScopes(ctx, input.rootRunId);
      const reservedScopes = repository.reserveBudgetAtomic(scopes, estimatedMicros);
      return { reservedScopes, estimatedMicros };
    },

    async settleProxyBudget(ctx, input) {
      const entry = repository.settleBudgetAndLedger(
        input.reservedScopes,
        input.estimatedMicros,
        input.actualMicros,
        input.ledger
          ? {
              orgId: ctx.orgId,
              workspaceId: ctx.workspaceId,
              actorUserId: ctx.actorUserId,
              ...(input.ledger.sessionId ? { sessionId: input.ledger.sessionId } : {}),
              ...(input.ledger.rootRunId ? { rootRunId: input.ledger.rootRunId } : {}),
              providerId: input.ledger.providerId,
              modelId: input.ledger.modelId,
              inputTokens: input.ledger.usage.inputTokens,
              outputTokens: input.ledger.usage.outputTokens,
              cacheReadTokens: input.ledger.usage.cacheReadTokens,
              cacheWriteTokens: input.ledger.usage.cacheWriteTokens,
              costMicros: input.actualMicros,
            }
          : undefined,
      );
      if (entry && eventBus) {
        await eventBus.publish({
          eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
          topic: 'model.usage.incurred',
          aggregateId: input.ledger?.rootRunId ?? input.ledger?.sessionId ?? ctx.workspaceId,
          aggregateVersion: Date.now(),
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
          traceId: ctx.traceId,
          occurredAt: Date.now(),
          payload: {
            ...(input.ledger?.sessionId ? { sessionId: input.ledger.sessionId } : {}),
            ...(input.ledger?.rootRunId ? { rootRunId: input.ledger.rootRunId } : {}),
            costMicros: input.actualMicros,
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
          },
        });
      }
      return entry;
    },

    async complete(ctx, input) {
      let effectiveSessionId = input.sessionId;
      let effectiveRootRunId = input.rootRunId ?? ctx.callContext?.rootRunId;

      if (input.sessionToken) {
        const tokenRec = validateSessionToken(input.sessionToken, input.modelGroup);
        effectiveSessionId = tokenRec.sessionId;
        effectiveRootRunId = tokenRec.rootRunId ?? effectiveRootRunId;
      }

      const candidates = routes[input.modelGroup] ?? [];
      if (candidates.length === 0) {
        throw new RakkoError('NOT_FOUND', `No provider routes configured for group "${input.modelGroup}"`, {
          traceId: ctx.traceId,
        });
      }

      const estMicros = input.estimatedMicros ?? 10_000;
      const scopes = buildBudgetScopes(ctx, effectiveRootRunId);
      const reservedScopes = repository.reserveBudgetAtomic(scopes, estMicros);

      let lastStatus = 503;
      let lastReason = 'Upstream unavailable';
      let fallbackUsed = false;

      for (let i = 0; i < candidates.length; i++) {
        const route = candidates[i]!;
        if (i > 0) fallbackUsed = true;
        const result = await executor(route, { ...input.request, model: route.modelId });
        if (result.status >= 200 && result.status < 300 && result.response) {
          const costMicros = calculateCostMicros(route, result.response.usage);
          repository.settleBudgetAndLedger(reservedScopes, estMicros, costMicros, {
            orgId: ctx.orgId,
            workspaceId: ctx.workspaceId,
            actorUserId: ctx.actorUserId,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(effectiveRootRunId ? { rootRunId: effectiveRootRunId } : {}),
            providerId: route.providerId,
            modelId: route.modelId,
            inputTokens: result.response.usage.inputTokens,
            outputTokens: result.response.usage.outputTokens,
            cacheReadTokens: result.response.usage.cacheReadTokens,
            cacheWriteTokens: result.response.usage.cacheWriteTokens,
            costMicros,
          });
          if (eventBus) {
            await eventBus.publish({
              eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
              topic: 'model.usage.incurred',
              aggregateId: effectiveRootRunId ?? effectiveSessionId ?? ctx.workspaceId,
              aggregateVersion: Date.now(),
              orgId: ctx.orgId,
              workspaceId: ctx.workspaceId,
              traceId: ctx.traceId,
              occurredAt: Date.now(),
              payload: {
                ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
                ...(effectiveRootRunId ? { rootRunId: effectiveRootRunId } : {}),
                costMicros,
                inputTokens: result.response.usage.inputTokens,
                outputTokens: result.response.usage.outputTokens,
              },
            });
          }
          return { response: result.response, providerId: route.providerId, costMicros, fallbackUsed };
        }

        lastStatus = result.status;
        // Strip any accidental key reflection from upstream error text (RT-03)
        const rawErr = result.errorMessage ?? `Upstream status ${result.status}`;
        lastReason = route.apiKey ? rawErr.split(route.apiKey).join('[REDACTED]') : rawErr;

        // Only retry fallback chain on 429 or 5xx
        if (result.status !== 429 && result.status < 500) {
          break;
        }
      }

      // Release full reservation on upstream failure (zero leaked reservation)
      repository.settleBudgetAndLedger(reservedScopes, estMicros, 0);
      throw new RakkoError(
        lastStatus === 429 ? 'RATE_LIMITED' : 'NODE_OFFLINE',
        `All providers failed for group "${input.modelGroup}": ${lastReason}`,
        { traceId: ctx.traceId },
      );
    },

    async stream(ctx, input, onChunk) {
      let effectiveSessionId = input.sessionId;
      let effectiveRootRunId = input.rootRunId ?? ctx.callContext?.rootRunId;

      if (input.sessionToken) {
        const tokenRec = validateSessionToken(input.sessionToken, input.modelGroup);
        effectiveSessionId = tokenRec.sessionId;
        effectiveRootRunId = tokenRec.rootRunId ?? effectiveRootRunId;
      }

      const candidates = routes[input.modelGroup] ?? [];
      if (candidates.length === 0) {
        throw new RakkoError('NOT_FOUND', `No provider routes configured for group "${input.modelGroup}"`, {
          traceId: ctx.traceId,
        });
      }

      const estMicros = input.estimatedMicros ?? 10_000;
      const scopes = buildBudgetScopes(ctx, effectiveRootRunId);
      const reservedScopes = repository.reserveBudgetAtomic(scopes, estMicros);

      let lastStatus = 503;
      let lastReason = 'Upstream unavailable';
      let fallbackUsed = false;

      for (let i = 0; i < candidates.length; i++) {
        const route = candidates[i]!;
        if (i > 0) fallbackUsed = true;
        let text = '';
        let thinking = '';
        let emittedAny = false;
        let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

        const result = await streamExecutor(route, { ...input.request, model: route.modelId, stream: true }, (chunk) => {
          emittedAny = true;
          if (chunk.kind === 'text_delta') text += chunk.text;
          else if (chunk.kind === 'thinking_delta') thinking += chunk.text;
          else if (chunk.kind === 'usage') usage = chunk.usage;
          onChunk(chunk);
        });

        if (result.status >= 200 && result.status < 300) {
          const costMicros = calculateCostMicros(route, usage);
          repository.settleBudgetAndLedger(reservedScopes, estMicros, costMicros, {
            orgId: ctx.orgId,
            workspaceId: ctx.workspaceId,
            actorUserId: ctx.actorUserId,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(effectiveRootRunId ? { rootRunId: effectiveRootRunId } : {}),
            providerId: route.providerId,
            modelId: route.modelId,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            costMicros,
          });
          if (eventBus) {
            await eventBus.publish({
              eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
              topic: 'model.usage.incurred',
              aggregateId: effectiveRootRunId ?? effectiveSessionId ?? ctx.workspaceId,
              aggregateVersion: Date.now(),
              orgId: ctx.orgId,
              workspaceId: ctx.workspaceId,
              traceId: ctx.traceId,
              occurredAt: Date.now(),
              payload: {
                ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
                ...(effectiveRootRunId ? { rootRunId: effectiveRootRunId } : {}),
                costMicros,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
              },
            });
          }
          return { text, thinking, model: route.modelId, providerId: route.providerId, usage, costMicros, fallbackUsed };
        }

        lastStatus = result.status;
        const rawErr = result.errorMessage ?? `Upstream status ${result.status}`;
        lastReason = route.apiKey ? rawErr.split(route.apiKey).join('[REDACTED]') : rawErr;
        if (emittedAny || (result.status !== 429 && result.status < 500)) break;
      }

      repository.settleBudgetAndLedger(reservedScopes, estMicros, 0);
      throw new RakkoError(
        lastStatus === 429 ? 'RATE_LIMITED' : 'NODE_OFFLINE',
        `All stream providers failed for group "${input.modelGroup}": ${lastReason}`,
        { traceId: ctx.traceId },
      );
    },

    async recordPassthroughUsage(ctx, input) {
      const scopes = buildBudgetScopes(ctx, input.rootRunId);
      const entry = repository.settleBudgetAndLedger(scopes, 0, input.costMicros, {
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        actorUserId: ctx.actorUserId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.rootRunId ? { rootRunId: input.rootRunId } : {}),
        providerId: input.providerId,
        modelId: input.modelId,
        inputTokens: input.usage.inputTokens,
        outputTokens: input.usage.outputTokens,
        cacheReadTokens: input.usage.cacheReadTokens,
        cacheWriteTokens: input.usage.cacheWriteTokens,
        costMicros: input.costMicros,
      });
      return entry!;
    },

    async queryUsageLedger(ctx, input) {
      return repository.queryUsageLedger({
        workspaceId: ctx.workspaceId,
        ...(input?.rootRunId ? { rootRunId: input.rootRunId } : {}),
        ...(input?.limit !== undefined ? { limit: input.limit } : {}),
      });
    },
  };
}

export function registerModelGatewayEndpoints(registry: ServiceRegistry, service: ModelGatewayService): void {
  registry.register('model-gateway', 'issueSessionToken', (ctx, i) =>
    service.issueSessionToken(ctx, i as IssueSessionTokenInput),
  );
  registry.register('model-gateway', 'revokeSessionToken', (ctx, i) =>
    service.revokeSessionToken(ctx, i as { sessionToken: string }),
  );
  registry.register('model-gateway', 'registerRunBudget', (ctx, i) =>
    service.registerRunBudget(ctx, i as { rootRunId: string; limitMicros: number }),
  );
  registry.register('model-gateway', 'setBudgetLimit', (ctx, i) =>
    service.setBudgetLimit(
      ctx,
      i as { scopeKind: BudgetScopeKind; scopeId: string; periodKey: string; limitMicros: number },
    ),
  );
  registry.register('model-gateway', 'getBudgetStatus', (ctx, i) =>
    service.getBudgetStatus(ctx, i as { scopeKind: BudgetScopeKind; scopeId: string; periodKey: string }),
  );
  registry.register('model-gateway', 'listRoutes', () => service.listRoutes());
  registry.register('model-gateway', 'saveProviderConfig', (ctx, i) =>
    service.saveProviderConfig(
      ctx,
      i as {
        providerId?: string;
        displayName?: string;
        enabled?: boolean;
        sortOrder?: number;
        allowRemoteCall?: boolean;
        modelGroup?: SemanticModelGroup | 'all';
        protocol?: ModelProtocol;
        baseUrl: string;
        apiKey?: string;
        modelId?: string;
        models?: ProviderModelEntry[];
        customHeaders?: Record<string, string>;
        inputMicrosPer1k?: number;
        outputMicrosPer1k?: number;
        cacheReadMicrosPer1k?: number;
      },
    ),
  );
  registry.register('model-gateway', 'listProviderConfigs', (ctx) => service.listProviderConfigs(ctx));
  registry.register('model-gateway', 'deleteProviderConfig', (ctx, i) =>
    service.deleteProviderConfig(ctx, i as { providerId: string }),
  );
  registry.register('model-gateway', 'testProviderConnection', (ctx, i) =>
    service.testProviderConnection(
      ctx,
      i as {
        providerId?: string;
        protocol?: ModelProtocol;
        baseUrl: string;
        modelId: string;
        apiKey?: string;
        customHeaders?: Record<string, string>;
      },
    ),
  );
  registry.register('model-gateway', 'fetchProviderModels', (ctx, i) =>
    service.fetchProviderModels(
      ctx,
      i as {
        providerId?: string;
        protocol?: ModelProtocol;
        baseUrl: string;
        apiKey?: string;
        customHeaders?: Record<string, string>;
      },
    ),
  );
  registry.register('model-gateway', 'getActiveProviderSummary', (ctx) => service.getActiveProviderSummary(ctx));
  registry.register('model-gateway', 'complete', (ctx, i) => service.complete(ctx, i as CompleteInput));
  registry.register('model-gateway', 'recordPassthroughUsage', (ctx, i) =>
    service.recordPassthroughUsage(
      ctx,
      i as {
        sessionId?: string;
        rootRunId?: string;
        providerId: string;
        modelId: string;
        usage: CanonicalUsage;
        costMicros: number;
      },
    ),
  );
  registry.register('model-gateway', 'queryUsageLedger', (ctx, i) =>
    service.queryUsageLedger(ctx, i as { rootRunId?: string; limit?: number } | undefined),
  );
}
