import type { RakkoAppManifest } from '@rakko/contracts';

export interface DemoAppBundleSpec {
  manifest: RakkoAppManifest;
  files: Record<string, string>;
}

const DEMO_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>轻量任务便签 · Rakko Mini App</title>
  <link rel="stylesheet" href="./app.css" />
</head>
<body>
  <div class="wrap">
    <header class="head">
      <div>
        <h1 class="title">轻量任务便签</h1>
        <p id="meta" class="sub">正在连接宿主能力桥...</p>
      </div>
      <span id="surface-pill" class="pill">loading</span>
    </header>

    <section class="card">
      <div class="row">
        <input id="note-input" class="input" placeholder="记一条待办或工作灵感（写入隔离 Records）..." />
        <button id="add-btn" class="btn primary">保存记录</button>
      </div>
      <div class="row" style="margin-top:8px;">
        <button id="ai-btn" class="btn">AI 智能总结便签</button>
        <button id="pref-btn" class="btn">切换紧凑视图 (KV)</button>
      </div>
      <div id="byok-row" class="row" style="margin-top:8px; display:none;">
        <input id="byok-input" type="password" class="input" placeholder="分享额度用尽？可选填入临时访客 API Key（仅内存透传不落库）" />
      </div>
      <div id="status" class="status"></div>
    </section>

    <section class="card">
      <div class="section-title">已存记录 (<span id="count">0</span>)</div>
      <ul id="list" class="list"></ul>
    </section>

    <section id="ai-box" class="card" style="display:none;">
      <div class="section-title">AI 总结结果</div>
      <pre id="ai-out" class="pre"></pre>
    </section>
  </div>
  <script src="./app.js"></script>
</body>
</html>`;

const DEMO_CSS = `:root {
  --bg: #faf9f7;
  --surface: #ffffff;
  --surface-subtle: #f3f1ed;
  --border-default: #e6e3dd;
  --text-primary: #1a1918;
  --text-secondary: #5c5a56;
  --accent: #2563eb;
  --accent-fg: #ffffff;
}
[data-theme="dark"] {
  --bg: #171716;
  --surface: #20201e;
  --surface-subtle: #282825;
  --border-default: #33332f;
  --text-primary: #f2f1ed;
  --text-secondary: #a8a6a0;
  --accent: #60a5fa;
  --accent-fg: #111110;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 16px;
  background: var(--bg);
  color: var(--text-primary);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1.5;
}
.wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }
.sub { margin: 2px 0 0; font-size: 12px; color: var(--text-secondary); }
.pill {
  padding: 2px 8px; border-radius: 999px; font-size: 11px;
  border: 1px solid var(--border-default); background: var(--surface-subtle); color: var(--text-secondary);
}
.card {
  padding: 12px; border-radius: 10px;
  border: 1px solid var(--border-default); background: var(--surface);
}
.row { display: flex; gap: 8px; flex-wrap: wrap; }
.input {
  flex: 1; min-width: 180px; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--border-default); background: var(--bg); color: var(--text-primary);
}
.btn {
  padding: 7px 12px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-default); background: var(--surface-subtle); color: var(--text-primary);
}
.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.section-title { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 8px; }
.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.item {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  padding: 8px 10px; border-radius: 8px; background: var(--surface-subtle);
}
.compact .item { padding: 4px 8px; font-size: 12px; }
.status { margin-top: 6px; font-size: 12px; color: var(--text-secondary); min-height: 16px; }
.pre { margin: 0; white-space: pre-wrap; font-family: inherit; }
`;

const DEMO_JS = `(async function () {
  var metaEl = document.getElementById('meta');
  var pillEl = document.getElementById('surface-pill');
  var statusEl = document.getElementById('status');
  var listEl = document.getElementById('list');
  var countEl = document.getElementById('count');
  var inputEl = document.getElementById('note-input');
  var aiBox = document.getElementById('ai-box');
  var aiOut = document.getElementById('ai-out');
  var byokRow = document.getElementById('byok-row');
  var byokInput = document.getElementById('byok-input');

  function setStatus(msg) { statusEl.textContent = msg || ''; }

  if (!window.rakko) {
    metaEl.textContent = '未检测到宿主桥 /_rakko/bridge.js';
    return;
  }

  var info = await window.rakko.context.getRuntimeInfo();
  pillEl.textContent = info.surface + ' · v' + (info.appVersion || '1.0.0');
  metaEl.textContent = '隔离 Origin: ' + window.location.origin + ' · 主题: ' + info.theme;
  if (info.byokAllowed) byokRow.style.display = 'flex';

  window.rakko.context.onThemeChange(function (theme) {
    metaEl.textContent = '隔离 Origin: ' + window.location.origin + ' · 主题: ' + theme;
  });

  var compact = false;
  async function loadPref() {
    try {
      var saved = await window.rakko.kv.get('ui:compact');
      compact = Boolean(saved);
      document.body.classList.toggle('compact', compact);
    } catch (_e) {}
  }

  async function refreshNotes() {
    try {
      var rows = await window.rakko.records.query('notes', { orderDir: 'desc', limit: 30 });
      countEl.textContent = String(rows.length);
      listEl.innerHTML = '';
      rows.forEach(function (r) {
        var li = document.createElement('li');
        li.className = 'item';
        var span = document.createElement('span');
        span.textContent = String((r.data && r.data.text) || '');
        li.appendChild(span);
        if (info.surface !== 'standalone-url') {
          var del = document.createElement('button');
          del.className = 'btn';
          del.textContent = '删除';
          del.onclick = async function () {
            await window.rakko.records.delete('notes', r.id);
            await refreshNotes();
          };
          li.appendChild(del);
        }
        listEl.appendChild(li);
      });
    } catch (err) {
      countEl.textContent = '仅写模式';
      listEl.innerHTML = '<li class="item">' + String(err.message || err) + '</li>';
    }
  }

  document.getElementById('add-btn').onclick = async function () {
    var text = inputEl.value.trim();
    if (!text) return;
    try {
      await window.rakko.records.create('notes', { text: text, createdAt: Date.now() });
      inputEl.value = '';
      setStatus('已保存到应用隔离 Records 存储');
      await refreshNotes();
    } catch (err) {
      setStatus('保存失败：' + (err.message || err));
    }
  };

  document.getElementById('pref-btn').onclick = async function () {
    compact = !compact;
    document.body.classList.toggle('compact', compact);
    try {
      await window.rakko.kv.set('ui:compact', compact);
      setStatus('已将视图偏好写入 KV: compact=' + compact);
    } catch (err) {
      setStatus('写入 KV 失败：' + (err.message || err));
    }
  };

  document.getElementById('ai-btn').onclick = async function () {
    setStatus('正在经由宿主安全代理调用 AI...');
    try {
      var promptText = '请用简洁中文一句话总结以下待办要点：' + Array.from(listEl.querySelectorAll('.item span')).map(function (s) { return s.textContent; }).join('；');
      var res = await window.rakko.ai.complete({
        tier: 'fast',
        messages: [{ role: 'user', content: promptText || '你好，请打个招呼。' }],
        visitorByokKey: byokInput.value.trim() || undefined
      });
      aiBox.style.display = 'block';
      aiOut.textContent = res.text || '(空响应)';
      setStatus('AI 推理完成');
    } catch (err) {
      setStatus('AI 调用受限：' + (err.message || err));
    }
  };

  await loadPref();
  await refreshNotes();
})();
`;

export function createDemoNotesAppBundle(version = '1.0.0', escalatePermissions = false): DemoAppBundleSpec {
  return {
    manifest: {
      manifestVersion: 1,
      slug: 'task-notes-mini',
      name: '轻量任务便签',
      version,
      description: '内置零构建示范微应用：验证隔离 Origin、/_rakko/bridge.js 双主题联动、KV、Records 与受控 AI 能力。',
      entry: 'index.html',
      surfaces: ['sidebar', 'chat-card', 'standalone-url'],
      capabilities: {
        kvStorage: { scope: 'per-user', maxMb: 2 },
        records: {
          collections: ['notes'],
          scope: 'per-workspace',
          externalShareWriteMode: 'append-only',
          maxMb: 10,
        },
        aiCompletion: {
          allowedTiers: escalatePermissions ? ['fast', 'expert'] : ['fast'],
        },
        workflows: [],
        mcpTools: [],
        networkDomains: escalatePermissions ? ['api.github.com'] : [],
      },
    },
    files: {
      'index.html': DEMO_HTML,
      'app.css': DEMO_CSS,
      'app.js': DEMO_JS,
    },
  };
}
