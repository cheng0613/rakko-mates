import { useEffect, useMemo, useRef, useState } from 'react';
import {
  APP_BRIDGE_EVENTS,
  APP_BRIDGE_PROTOCOL_VERSION,
  type AppCapabilities,
  type AppSurface,
} from '@rakko/contracts';

export interface HostedAppFrameProps {
  sandboxOrigin: string;
  appId: string;
  releaseId: string;
  appVersion: string;
  surface: Extract<AppSurface, 'sidebar' | 'chat-card'>;
  theme: 'light' | 'dark';
  approvedCapabilities: AppCapabilities;
  onBridgeInvoke: (method: string, payload: Record<string, unknown>) => Promise<unknown>;
  title?: string;
}

const SYNCED_TOKEN_NAMES = [
  '--bg',
  '--surface',
  '--surface-subtle',
  '--border-default',
  '--text-primary',
  '--text-secondary',
  '--accent',
  '--accent-fg',
];

function collectThemeTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const name of SYNCED_TOKEN_NAMES) {
    const val = cs.getPropertyValue(name).trim();
    if (val) out[name] = val;
  }
  return out;
}

/**
 * Isolated zero-trust sandboxed iframe host for micro-apps (APP-05 / UX-06).
 * Enforces strict event.origin & contentWindow verification, handles rakko:hello /
 * rakko:theme_changed / rakko:resize, and proxies MCP Apps JSON-RPC to the host daemon.
 */
export function HostedAppFrame({
  sandboxOrigin,
  appId,
  releaseId,
  appVersion,
  surface,
  theme,
  approvedCapabilities,
  onBridgeInvoke,
  title,
}: HostedAppFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const replyOriginRef = useRef<string>('*');
  const onBridgeInvokeRef = useRef(onBridgeInvoke);
  onBridgeInvokeRef.current = onBridgeInvoke;
  const instanceId = useMemo(() => `inst_${appId}_${releaseId}_${Math.random().toString(36).slice(2, 8)}`, [appId, releaseId]);
  const [cardHeight, setCardHeight] = useState(260);
  const [handshakeReady, setHandshakeReady] = useState(false);

  const iframeSrc = useMemo(() => {
    const base = sandboxOrigin.replace(/\/+$/, '');
    const qs = new URLSearchParams({
      surface,
      hostOrigin: window.location.origin,
      instanceId,
    });
    return `${base}/app/${encodeURIComponent(releaseId)}/?${qs.toString()}`;
  }, [sandboxOrigin, releaseId, surface, instanceId]);

  useEffect(() => {
    setHandshakeReady(false);
    const expectedOrigin = new URL(sandboxOrigin).origin;

    const handleMessage = (ev: MessageEvent) => {
      // Opaque-origin sandboxed iframes (without allow-same-origin) emit ev.origin === 'null';
      // authenticate strictly via ev.source === iframe.contentWindow + instanceId.
      if (ev.origin !== expectedOrigin && ev.origin !== 'null') return;
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const msg = ev.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.instanceId && msg.instanceId !== instanceId) return;

      const replyOrigin = ev.origin === 'null' ? '*' : expectedOrigin;
      replyOriginRef.current = replyOrigin;

      if (msg.type === APP_BRIDGE_EVENTS.hello) {
        setHandshakeReady(true);
        win.postMessage(
          {
            protocol: APP_BRIDGE_PROTOCOL_VERSION,
            instanceId,
            type: APP_BRIDGE_EVENTS.helloAck,
            theme,
            designTokens: collectThemeTokens(),
            info: {
              surface,
              theme,
              appVersion,
              approvedCapabilities,
              aiAvailable: Boolean(approvedCapabilities.aiCompletion?.allowedTiers?.length),
              byokAllowed: false,
            },
          },
          replyOrigin,
        );
        return;
      }

      if (msg.type === APP_BRIDGE_EVENTS.resize && surface === 'chat-card') {
        const h = Number(msg.height);
        if (Number.isFinite(h) && h >= 80 && h <= 1600) {
          setCardHeight(Math.ceil(h));
        }
        return;
      }

      if (msg.type === APP_BRIDGE_EVENTS.rpcRequest && typeof msg.id === 'string' && typeof msg.method === 'string') {
        const reqId = msg.id;
        const method = msg.method;
        const payload = (msg.payload && typeof msg.payload === 'object' ? msg.payload : {}) as Record<string, unknown>;
        void onBridgeInvokeRef.current(method, payload)
          .then((result) => {
            win.postMessage(
              {
                protocol: APP_BRIDGE_PROTOCOL_VERSION,
                instanceId,
                type: APP_BRIDGE_EVENTS.rpcResponse,
                id: reqId,
                ok: true,
                result,
              },
              replyOrigin,
            );
          })
          .catch((err) => {
            const e = err as Error & { code?: string };
            win.postMessage(
              {
                protocol: APP_BRIDGE_PROTOCOL_VERSION,
                instanceId,
                type: APP_BRIDGE_EVENTS.rpcResponse,
                id: reqId,
                ok: false,
                error: { code: e.code ?? 'INTERNAL_ERROR', message: e.message || String(err) },
              },
              replyOrigin,
            );
          });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [sandboxOrigin, instanceId, surface, theme, appVersion, approvedCapabilities]);

  // Push live theme + token updates AFTER parent shell has committed data-theme to <html>
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !handshakeReady) return;
    const raf = requestAnimationFrame(() => {
      try {
        win.postMessage(
          {
            protocol: APP_BRIDGE_PROTOCOL_VERSION,
            instanceId,
            type: APP_BRIDGE_EVENTS.themeChanged,
            theme,
            designTokens: collectThemeTokens(),
          },
          replyOriginRef.current,
        );
      } catch {
        // Ignore transient origin errors
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [theme, handshakeReady, sandboxOrigin, instanceId]);

  return (
    <div className={surface === 'chat-card' ? 'rk-app-card-wrap' : 'rk-app-stage-wrap'}>
      <iframe
        ref={iframeRef}
        src={iframeSrc}
        title={title ?? `Hosted App ${appId}`}
        sandbox="allow-scripts allow-forms allow-downloads"
        className="rk-app-iframe"
        style={surface === 'chat-card' ? { height: `${cardHeight}px` } : undefined}
      />
    </div>
  );
}
