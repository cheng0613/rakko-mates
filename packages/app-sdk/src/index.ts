import {
  APP_BRIDGE_PROTOCOL_VERSION,
  type AiModelTier,
  type AppCapabilities,
  type AppSurface,
} from '@rakko/contracts';

export { RAKKO_BRIDGE_JS } from './bridge-script.js';

export interface RakkoRuntimeInfo {
  surface: AppSurface;
  theme: 'light' | 'dark';
  appVersion?: string;
  approvedCapabilities?: AppCapabilities;
  aiAvailable?: boolean;
  byokAllowed?: boolean;
  remainingQuotaMicros?: number;
}

export interface RakkoAiCompleteRequest {
  tier?: AiModelTier;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  maxTokens?: number;
  /** Optional visitor temporary API key in standalone share mode; forwarded in-memory only, never persisted. */
  visitorByokKey?: string;
}

export interface RakkoAiCompleteResponse {
  text: string;
  model?: string;
  costMicros?: number;
  usedVisitorByok?: boolean;
}

export interface RakkoAiStreamChunk {
  kind: 'text_delta' | 'thinking_delta' | 'done';
  text?: string;
  model?: string;
  costMicros?: number;
  usedVisitorByok?: boolean;
}

export interface RakkoAppSdk {
  readonly protocolVersion: string;
  readonly context: {
    getRuntimeInfo(): Promise<RakkoRuntimeInfo>;
    onThemeChange(listener: (theme: 'light' | 'dark', tokens: Record<string, string>) => void): () => void;
    reportHeight(height: number): void;
  };
  readonly kv: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<{ deleted: boolean }>;
    list(prefix?: string): Promise<Array<{ key: string; value: unknown; sizeBytes: number }>>;
  };
  readonly records: {
    create(collection: string, data: Record<string, unknown>): Promise<{ id: string; data: Record<string, unknown> }>;
    query(
      collection: string,
      opts?: { where?: Record<string, unknown>; orderDir?: 'asc' | 'desc'; limit?: number; offset?: number },
    ): Promise<Array<{ id: string; data: Record<string, unknown>; createdAtMs: number }>>;
    delete(collection: string, recordId: string): Promise<{ deleted: boolean }>;
  };
  readonly files: {
    upload(
      filename: string,
      mimeType: string,
      contentBase64: string,
      opts?: { ttlDays?: number },
    ): Promise<{ id: string; filename: string; sizeBytes: number }>;
    get(fileId: string): Promise<{ id: string; filename: string; mimeType: string; contentBase64: string }>;
    list(): Promise<Array<{ id: string; filename: string; mimeType: string; sizeBytes: number }>>;
    delete(fileId: string): Promise<{ deleted: boolean }>;
  };
  readonly ai: {
    complete(req: RakkoAiCompleteRequest): Promise<RakkoAiCompleteResponse>;
    stream(
      req: RakkoAiCompleteRequest,
      onChunk: (chunk: RakkoAiStreamChunk) => void,
    ): Promise<RakkoAiCompleteResponse>;
    openByokDialog?(): Promise<string | null>;
  };
  readonly kb: {
    search(query: string, opts?: { kb?: 'dedicated' | string; topK?: number }): Promise<unknown>;
  };
  readonly workflow: {
    run(slug: string, inputs?: Record<string, unknown>): Promise<unknown>;
  };
  readonly mcp: {
    call(toolName: string, args?: Record<string, unknown>): Promise<unknown>;
  };
}

/**
 * Returns the host-injected `window.rakko` bridge if present (served at `/_rakko/bridge.js`),
 * or creates a typed client targeting an explicit standalone bridge origin + capability token.
 */
export function createRakkoAppSdk(opts?: {
  bridgeOrigin?: string;
  capabilityToken?: string;
  fetchImpl?: typeof fetch;
}): RakkoAppSdk {
  const g = globalThis as unknown as { rakko?: RakkoAppSdk };
  if (!opts?.capabilityToken && g.rakko) {
    return g.rakko;
  }
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  const bridgeOrigin = (opts?.bridgeOrigin ?? '').replace(/\/+$/, '');
  const token = opts?.capabilityToken ?? '';

  const invoke = async <T>(method: string, payload: unknown, extraHeaders?: Record<string, string>): Promise<T> => {
    const res = await fetchFn(`${bridgeOrigin}/api/app-bridge/v1/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(extraHeaders ?? {}),
      },
      body: JSON.stringify(payload ?? {}),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; error?: { code?: string; message?: string } };
    if (!res.ok || !json.ok) {
      const err = new Error(json.error?.message ?? `Bridge HTTP ${res.status}`) as Error & { code?: string };
      err.code = json.error?.code ?? 'INTERNAL_ERROR';
      throw err;
    }
    return json.result as T;
  };

  return {
    protocolVersion: APP_BRIDGE_PROTOCOL_VERSION,
    context: {
      async getRuntimeInfo() {
        return { surface: 'standalone-url', theme: 'light' };
      },
      onThemeChange() {
        return () => {};
      },
      reportHeight() {
        // Standalone mode controls its own viewport height
      },
    },
    kv: {
      get: (key) => invoke('kv', { op: 'get', key }),
      set: (key, value) => invoke('kv', { op: 'set', key, value }),
      delete: (key) => invoke('kv', { op: 'delete', key }),
      list: (prefix = '') => invoke('kv', { op: 'list', prefix }),
    },
    records: {
      create: (collection, data) => invoke('records', { op: 'create', collection, data }),
      query: (collection, q) => invoke('records', { op: 'query', collection, ...(q ?? {}) }),
      delete: (collection, recordId) => invoke('records', { op: 'delete', collection, recordId }),
    },
    files: {
      upload: (filename, mimeType, contentBase64, o) =>
        invoke('files', { op: 'upload', filename, mimeType, contentBase64, ...(o ?? {}) }),
      get: (fileId) => invoke('files', { op: 'get', fileId }),
      list: () => invoke('files', { op: 'list' }),
      delete: (fileId) => invoke('files', { op: 'delete', fileId }),
    },
    ai: {
      complete: (req) =>
        invoke(
          'ai/complete',
          { tier: req.tier ?? 'fast', messages: req.messages, ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}) },
          req.visitorByokKey ? { 'x-rakko-visitor-byok': req.visitorByokKey } : undefined,
        ),
      stream: async (req, onChunk) => {
        const res = await fetchFn(`${bridgeOrigin}/api/app-bridge/v1/ai/stream`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            ...(req.visitorByokKey ? { 'x-rakko-visitor-byok': req.visitorByokKey } : {}),
          },
          body: JSON.stringify({
            tier: req.tier ?? 'fast',
            messages: req.messages,
            ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
          }),
        });
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '');
          let code = 'INTERNAL_ERROR';
          let message = `Bridge stream HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
            if (parsed.error?.code) code = parsed.error.code;
            if (parsed.error?.message) message = parsed.error.message;
          } catch {
            if (text) message = text;
          }
          const err = new Error(message) as Error & { code?: string };
          err.code = code;
          throw err;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        let fullText = '';
        let finalResp: RakkoAiCompleteResponse = { text: '' };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            const parsed = JSON.parse(dataStr) as RakkoAiStreamChunk & { text?: string };
            if (parsed.kind === 'text_delta' && parsed.text) fullText += parsed.text;
            if (parsed.kind === 'done') {
              finalResp = {
                text: parsed.text ?? fullText,
                ...(parsed.model ? { model: parsed.model } : {}),
                ...(parsed.costMicros !== undefined ? { costMicros: parsed.costMicros } : {}),
                ...(parsed.usedVisitorByok !== undefined ? { usedVisitorByok: parsed.usedVisitorByok } : {}),
              };
            }
            onChunk(parsed);
          }
        }
        return finalResp.text ? finalResp : { ...finalResp, text: fullText };
      },
    },
    kb: {
      search: (query, o) => invoke('kb/search', { query, ...(o ?? {}) }),
    },
    workflow: {
      run: (slug, inputs = {}) => invoke('workflow/run', { slug, inputs }),
    },
    mcp: {
      call: (toolName, args = {}) => invoke('mcp/call', { toolName, args }),
    },
  };
}
