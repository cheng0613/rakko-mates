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
  var inMemoryByokKey = '';
  var helloResolve = null;

  function openByokDialog(reasonText) {
    if (!isStandalone || !shareCtx || !shareCtx.allowVisitorByok) {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var overlay = document.createElement('div');
      overlay.setAttribute('role', 'dialog');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;';
      var box = document.createElement('div');
      box.style.cssText = 'width:min(380px,92vw);padding:18px;border-radius:12px;background:#fff;color:#1f1e1c;border:1px solid #e5e3dc;box-shadow:0 12px 32px rgba(0,0,0,0.18);';
      var title = document.createElement('div');
      title.textContent = '访客临时 API Key（BYOK · 仅内存透传不落库）';
      title.style.cssText = 'font-weight:600;font-size:14px;margin-bottom:6px;';
      var desc = document.createElement('div');
      desc.textContent = reasonText || '当前分享链接支持使用你自己的临时 API Key 继续调用 AI；页面关闭后自动清除，绝不写入本地存储或服务器数据库。';
      desc.style.cssText = 'font-size:12px;color:#5c5a56;margin-bottom:12px;line-height:1.5;';
      var input = document.createElement('input');
      input.type = 'password';
      input.placeholder = '输入临时 API Key (sk-...)';
      input.value = inMemoryByokKey;
      input.style.cssText = 'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #d6d3c9;margin-bottom:12px;font-size:13px;';
      var actions = document.createElement('div');
      actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = 'padding:6px 12px;border-radius:8px;border:1px solid #d6d3c9;background:#fff;cursor:pointer;font-size:12px;';
      var okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '仅本次生效';
      okBtn.style.cssText = 'padding:6px 14px;border-radius:8px;border:none;background:#1f1e1c;color:#fff;cursor:pointer;font-size:12px;';
      function finish(val) {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        resolve(val);
      }
      cancelBtn.onclick = function () { finish(null); };
      okBtn.onclick = function () {
        inMemoryByokKey = (input.value || '').trim();
        finish(inMemoryByokKey || null);
      };
      input.onkeydown = function (e) { if (e.key === 'Enter') okBtn.click(); };
      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      box.appendChild(title);
      box.appendChild(desc);
      box.appendChild(input);
      box.appendChild(actions);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
      input.focus();
    });
  }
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
        var effectiveKey = o.visitorByokKey || inMemoryByokKey;
        var headers = effectiveKey ? { 'x-rakko-visitor-byok': String(effectiveKey) } : undefined;
        var body = { tier: o.tier || 'fast', messages: o.messages || [], maxTokens: o.maxTokens };
        return invokeBridge('ai/complete', body, headers).catch(function (err) {
          if (err && err.code === 'SHARE_QUOTA_EXCEEDED' && isStandalone && shareCtx && shareCtx.allowVisitorByok && !effectiveKey) {
            return openByokDialog('分享链接内置 AI 配额已用尽，可输入临时 API Key 继续体验：').then(function (k) {
              if (!k) throw err;
              return invokeBridge('ai/complete', body, { 'x-rakko-visitor-byok': k });
            });
          }
          throw err;
        });
      },
      stream: function (opts, onChunk) {
        var o = opts || {};
        var cb = typeof onChunk === 'function' ? onChunk : function () {};
        var effectiveKey = o.visitorByokKey || inMemoryByokKey;
        var body = { tier: o.tier || 'fast', messages: o.messages || [], maxTokens: o.maxTokens };
        if (isStandalone) {
          var runSse = function (byokKey) {
            var url = String(shareCtx.bridgeOrigin || '') + '/api/app-bridge/v1/ai/stream';
            var headers = {
              'content-type': 'application/json',
              authorization: 'Bearer ' + shareCtx.capabilityToken,
            };
            if (byokKey) headers['x-rakko-visitor-byok'] = String(byokKey);
            return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(body) }).then(function (res) {
              if (!res.ok || !res.body) {
                return res.text().then(function (txt) {
                  var e = new Error('HTTP ' + res.status);
                  e.code = 'INTERNAL_ERROR';
                  try {
                    var parsed = JSON.parse(txt);
                    if (parsed && parsed.error) {
                      e.message = parsed.error.message || e.message;
                      e.code = parsed.error.code || e.code;
                    }
                  } catch (_ignore) {}
                  throw e;
                });
              }
              var reader = res.body.getReader();
              var decoder = new TextDecoder('utf-8');
              var buf = '';
              var fullText = '';
              var finalResp = { text: '' };
              function pump() {
                return reader.read().then(function (step) {
                  if (step.done) return finalResp.text ? finalResp : Object.assign(finalResp, { text: fullText });
                  buf += decoder.decode(step.value, { stream: true });
                  var idx;
                  while ((idx = buf.indexOf('\\n')) !== -1) {
                    var line = buf.slice(0, idx).replace(/\\r$/, '');
                    buf = buf.slice(idx + 1);
                    if (line.indexOf('data:') !== 0) continue;
                    var raw = line.slice(5).trim();
                    if (!raw || raw === '[DONE]') continue;
                    try {
                      var chunk = JSON.parse(raw);
                      if (chunk.kind === 'text_delta' && chunk.text) fullText += chunk.text;
                      if (chunk.kind === 'done') finalResp = chunk;
                      cb(chunk);
                    } catch (_e) {}
                  }
                  return pump();
                });
              }
              return pump();
            });
          };
          return runSse(effectiveKey).catch(function (err) {
            if (err && err.code === 'SHARE_QUOTA_EXCEEDED' && shareCtx && shareCtx.allowVisitorByok && !effectiveKey) {
              return openByokDialog('分享链接内置 AI 配额已用尽，可输入临时 API Key 继续流式体验：').then(function (k) {
                if (!k) throw err;
                return runSse(k);
              });
            }
            throw err;
          });
        }
        return invokeBridge('ai/stream', body).then(function (result) {
          if (result && Array.isArray(result.chunks)) {
            result.chunks.forEach(function (c) { cb(c); });
          } else if (result && typeof result.text === 'string' && result.text) {
            cb({ kind: 'text_delta', text: result.text });
          }
          cb({ kind: 'done', text: (result && result.text) || '', model: result && result.model, costMicros: result && result.costMicros });
          return result;
        });
      },
      openByokDialog: openByokDialog,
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
