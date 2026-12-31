import type { AttentionInboxItem, RequestContext, ServiceName } from '@rakko/contracts';
import type { HostShellBridge, HostThemeMode, StreamEventMessage } from '@rakko/ui-host-sdk';

export interface StandaloneBridgeOptions {
  /** Direct standalone service base URL (e.g. http://127.0.0.1:3755) for HTTP-RPC mode (SVC-05). */
  serviceBaseUrl?: string;
  /** Default service name when rpcCall receives an unprefixed method name. */
  defaultService: ServiceName;
  /** Optional shared secret for standalone HTTP-RPC servers. */
  internalSecret?: string;
  /** RequestContext sent on direct HTTP-RPC calls. */
  requestContext?: RequestContext;
  /** Optional custom RPC transport override (e.g. WS client or test stub). */
  rpcExecutor?: <TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKey?: string,
  ) => Promise<TResult>;
  initialTheme?: HostThemeMode;
  onThemeChange?: (theme: HostThemeMode) => void;
  onNavigate?: (path: string) => void;
  onSidebarChange?: (tabId: string | null) => void;
}

function encodeBase64UrlUtf8(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const DEFAULT_SOLO_CONTEXT: RequestContext = {
  traceId: 'tr_standalone',
  orgId: 'org_solo',
  workspaceId: 'ws_solo',
  actorUserId: 'usr_solo',
  actorRole: 'owner',
};

/**
 * Thin standalone HostShellBridge (UX-08 / SVC-08).
 * Enables any single `packages/ui-*` module to run without `apps/web`, talking either directly
 * to an extracted `services/<x>/dist/server.js` over HTTP-RPC or via an injected WS executor.
 */
export function createStandaloneBridge(opts: StandaloneBridgeOptions): HostShellBridge {
  let theme: HostThemeMode = opts.initialTheme ?? 'light';
  const inbox: AttentionInboxItem[] = [];

  return {
    navigate(nextPath: string) {
      if (typeof window !== 'undefined' && window.history?.pushState) {
        window.history.pushState({}, '', nextPath);
      }
      opts.onNavigate?.(nextPath);
    },

    getTheme(): HostThemeMode {
      return theme;
    },

    setTheme(next: HostThemeMode) {
      theme = next;
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = next;
      }
      opts.onThemeChange?.(next);
    },

    openRightSidebar(tabId: string) {
      opts.onSidebarChange?.(tabId);
    },

    closeRightSidebar() {
      opts.onSidebarChange?.(null);
    },

    async rpcCall<TResult = unknown>(
      method: string,
      params?: unknown,
      idempotencyKey?: string,
    ): Promise<TResult> {
      if (opts.rpcExecutor) {
        return opts.rpcExecutor<TResult>(method, params, idempotencyKey);
      }
      if (!opts.serviceBaseUrl) {
        throw new Error(`Standalone bridge has no serviceBaseUrl configured for RPC "${method}"`);
      }
      const dotIdx = method.indexOf('.');
      const service = dotIdx > 0 ? method.slice(0, dotIdx) : opts.defaultService;
      const rpcMethod = dotIdx > 0 ? method.slice(dotIdx + 1) : method;
      const ctx: RequestContext = {
        ...(opts.requestContext ?? DEFAULT_SOLO_CONTEXT),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-rakko-trace-id': ctx.traceId,
        'x-rakko-context': encodeBase64UrlUtf8(JSON.stringify(ctx)),
      };
      if (ctx.idempotencyKey) headers['idempotency-key'] = ctx.idempotencyKey;
      if (opts.internalSecret) headers.authorization = `Bearer ${opts.internalSecret}`;

      const resp = await fetch(
        `${opts.serviceBaseUrl.replace(/\/+$/, '')}/internal/rpc/${encodeURIComponent(service)}/${encodeURIComponent(rpcMethod)}`,
        {
          method: 'POST',
          headers,
          body: params === undefined ? '' : JSON.stringify(params),
        },
      );
      const json = (await resp.json()) as {
        ok: boolean;
        result?: TResult;
        error?: { code?: string; message?: string };
      };
      if (!resp.ok || !json.ok) {
        throw new Error(json.error?.message || `HTTP-RPC ${service}.${rpcMethod} failed (${resp.status})`);
      }
      return json.result as TResult;
    },

    subscribeSession(
      _sessionId: string,
      _afterSeq: number,
      _onEvent: (ev: StreamEventMessage) => void,
    ): () => void {
      return () => {};
    },

    getAttentionInbox(): AttentionInboxItem[] {
      return [...inbox];
    },
  };
}
