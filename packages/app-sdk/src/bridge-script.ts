/**
 * Self-contained browser bridge script served at `/_rakko/bridge.js` by the isolated sandbox origin.
 * Zero-bundler support: mounts `window.rakko` automatically for any HTML micro-app (APP-05 / UX-06).
 * Dual transport:
 *  - Embedded (`sidebar` / `chat-card`): MCP Apps 2026-01-26 postMessage JSON-RPC with strict origin checks,
 *    explicit `rakko:hello` handshake, live theme/token sync, and `chat-card` ResizeObserver auto-height.
 *  - Standalone URL (`standalone-url`): reads `<meta name="rakko-share-ctx">` and invokes `/api/app-bridge/v1/*`
 *    with Bearer capability token + optional in-memory visitor BYOK key.
 */
export const RAKKO_BRIDGE_JS = `(function () {
  if (window.rakko && window.rakko.__rakkoBridgeReady) return;

  var PROTOCOL = '2026-01-26';
  var params = new URLSearchParams(window.location.search);
  var surface = params.get('surface') || 'sidebar';
  var expectedHostOrigin = params.get('hostOrigin') || '';
  var instanceId = params.get('instanceId') || '';

  function readShareCtx() {
    var meta = document.querySelector('meta[name="rakko-share-ctx"]');
    if (!meta) return null;
    try {
      return JSON.parse(meta.getAttribute('content') || 'null');
    } catch (_e) {
      return null;
    }
  }

  var shareCtx = readShareCtx();
  var isStandalone = Boolean(shareCtx && shareCtx.capabilityToken);
  if (isStandalone) surface = 'standalone-url';

  var pending = new Map();
  var reqSeq = 0;
  var themeListeners = new Set();
  var runtimeInfo = null;
  var helloResolve = null;
  var helloPromise = new Promise(function (resolve) {
    helloResolve = resolve;
  });

  function applyTheme(theme, tokens) {
    if (theme) document.documentElement.setAttribute('data-theme', theme);
    if (tokens && typeof tokens === 'object') {
      Object.keys(tokens).forEach(function (k) {
        if (k.indexOf('--') === 0) {
          document.documentElement.style.setProperty(k, String(tokens[k]));
        }
      });
    }
    themeListeners.forEach(function (fn) {
      try { fn(theme || 'light', tokens || {}); } catch (_e) {}
    });
  }

  function postToHost(msg) {
    if (!window.parent || window.parent === window) return;
    var targetOrigin = expectedHostOrigin || '*';
    window.parent.postMessage(Object.assign({ protocol: PROTOCOL, instanceId: instanceId }, msg), targetOrigin);
  }

  if (!isStandalone && window.parent && window.parent !== window) {
    window.addEventListener('message', function (ev) {
      if (expectedHostOrigin && ev.origin !== expectedHostOrigin) return;
      var msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (instanceId && msg.instanceId && msg.instanceId !== instanceId) return;

      if (msg.type === 'rakko:hello_ack') {
        if (!expectedHostOrigin && ev.origin) expectedHostOrigin = ev.origin;
        runtimeInfo = msg.info || { surface: surface, theme: msg.theme || 'light' };
        applyTheme(runtimeInfo.theme, msg.designTokens);
        if (helloResolve) {
          helloResolve(runtimeInfo);
          helloResolve = null;
        }
        return;
      }

      if (msg.type === 'rakko:theme_changed') {
        if (runtimeInfo) runtimeInfo.theme = msg.theme;
        applyTheme(msg.theme, msg.designTokens);
        return;
      }

      if (msg.type === 'rakko:rpc_res' && msg.id && pending.has(msg.id)) {
        var entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else {
          var err = new Error((msg.error && msg.error.message) || 'Host bridge error');
          err.code = (msg.error && msg.error.code) || 'INTERNAL_ERROR';
          entry.reject(err);
        }
      }
    });

    postToHost({ type: 'rakko:hello', surface: surface });

    if (surface === 'chat-card' && typeof ResizeObserver !== 'undefined') {
      var lastH = 0;
      var timer = null;
      var emitHeight = function () {
        var h = Math.max(80, Math.ceil(document.documentElement.scrollHeight || document.body.scrollHeight || 0));
        if (Math.abs(h - lastH) >= 4) {
          lastH = h;
          postToHost({ type: 'rakko:resize', height: h });
        }
      };
      var ro = new ResizeObserver(function () {
        if (timer) clearTimeout(timer);
        timer = setTimeout(emitHeight, 60);
      });
      if (document.documentElement) ro.observe(document.documentElement);
      window.addEventListener('load', emitHeight);
    }
  } else if (isStandalone) {
    runtimeInfo = {
      surface: 'standalone-url',
      theme: document.documentElement.getAttribute('data-theme') || 'light',
      appVersion: shareCtx.appVersion || '',
      approvedCapabilities: shareCtx.approvedCapabilities || {},
      aiAvailable: Boolean(
        shareCtx.approvedCapabilities &&
        shareCtx.approvedCapabilities.aiCompletion &&
        shareCtx.approvedCapabilities.aiCompletion.allowedTiers &&
        shareCtx.approvedCapabilities.aiCompletion.allowedTiers.length > 0
      ),
      byokAllowed: Boolean(shareCtx.allowVisitorByok),
      remainingQuotaMicros: shareCtx.remainingQuotaMicros,
    };
    if (helloResolve) {
      helloResolve(runtimeInfo);
      helloResolve = null;
    }
  }

  function invokeBridge(method, payload, extraHeaders) {
    if (isStandalone) {
      var url = String(shareCtx.bridgeOrigin || '') + '/api/app-bridge/v1/' + method;
      var headers = Object.assign(
        {
          'content-type': 'application/json',
          authorization: 'Bearer ' + shareCtx.capabilityToken,
        },
        extraHeaders || {}
      );
      return fetch(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload || {}),
      }).then(function (res) {
        return res.json().then(function (json) {
          if (!res.ok || !json.ok) {
            var e = new Error((json.error && json.error.message) || ('HTTP ' + res.status));
            e.code = (json.error && json.error.code) || 'INTERNAL_ERROR';
            throw e;
          }
          return json.result;
        });
      });
    }

    return new Promise(function (resolve, reject) {
      var id = 'rk_rpc_' + (++reqSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Host bridge RPC timeout: ' + method));
        }
      }, 30000);
      pending.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      postToHost({ type: 'rakko:rpc_req', id: id, method: method, payload: payload || {} });
    });
  }

  var api = {
    __rakkoBridgeReady: true,
    protocolVersion: PROTOCOL,
    context: {
      getRuntimeInfo: function () {
        return runtimeInfo ? Promise.resolve(runtimeInfo) : helloPromise;
      },
      onThemeChange: function (fn) {
        themeListeners.add(fn);
        return function () { themeListeners.delete(fn); };
      },
      reportHeight: function (height) {
        postToHost({ type: 'rakko:resize', height: Math.max(80, Number(height) || 200) });
      },
    },
    kv: {
      get: function (key) { return invokeBridge('kv', { op: 'get', key: key }); },
      set: function (key, value) { return invokeBridge('kv', { op: 'set', key: key, value: value }); },
      delete: function (key) { return invokeBridge('kv', { op: 'delete', key: key }); },
      list: function (prefix) { return invokeBridge('kv', { op: 'list', prefix: prefix || '' }); },
    },
    records: {
      create: function (collection, data) { return invokeBridge('records', { op: 'create', collection: collection, data: data }); },
      query: function (collection, opts) { return invokeBridge('records', Object.assign({ op: 'query', collection: collection }, opts || {})); },
      delete: function (collection, recordId) { return invokeBridge('records', { op: 'delete', collection: collection, recordId: recordId }); },
    },
    files: {
      upload: function (filename, mimeType, contentBase64, opts) {
        return invokeBridge('files', Object.assign({ op: 'upload', filename: filename, mimeType: mimeType, contentBase64: contentBase64 }, opts || {}));
      },
      get: function (fileId) { return invokeBridge('files', { op: 'get', fileId: fileId }); },
      list: function () { return invokeBridge('files', { op: 'list' }); },
      delete: function (fileId) { return invokeBridge('files', { op: 'delete', fileId: fileId }); },
    },
    ai: {
      complete: function (opts) {
        var o = opts || {};
        var headers = o.visitorByokKey ? { 'x-rakko-visitor-byok': String(o.visitorByokKey) } : undefined;
        var body = { tier: o.tier || 'fast', messages: o.messages || [], maxTokens: o.maxTokens };
        return invokeBridge('ai/complete', body, headers);
      },
    },
    kb: {
      search: function (query, opts) {
        return invokeBridge('kb/search', Object.assign({ query: query }, opts || {}));
      },
    },
    workflow: {
      run: function (slug, inputs) {
        return invokeBridge('workflow/run', { slug: slug, inputs: inputs || {} });
      },
    },
    mcp: {
      call: function (toolName, args) {
        return invokeBridge('mcp/call', { toolName: toolName, args: args || {} });
      },
    },
  };

  window.rakko = api;
})();
`;
