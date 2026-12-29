# 方案 5：应用插件托管与分发市场详细设计（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **v1.1 修订**：同步 Module 2.5 已落地的 App Spaces、GitHub/GitLab 自动建仓与实时草稿推送、`rakko_app_forge`（`app_validate_manifest` / `app_pack_draft`），并增补 Stage A 收口项（聊天气泡内嵌预览卡、`rakko.ai.stream` SSE 流式桥接与独立分享态访客 BYOK 弹窗）  
> **所属服务**：`services/app-hosting` + `services/knowledge-memory`（应用知识库）+ `packages/contracts`（App Manifest Schema）+ `packages/state-machines`（权限增量比对）  
> **上游总览**：[docs/architecture.md](../architecture.md) · **关联方案**：[02-workflow-and-teams.md](./02-workflow-and-teams.md)、[03-pi-harness-and-proxy.md](./03-pi-harness-and-proxy.md)

---

## 1. 产品闭环定位：Build → Package → Host → Share

本模块打通 `rakko-mates` 的“最后一公里”：当你在系统内用 Pi / Orca / Workflow 研发出一个 HTML / React / Vite 前端微应用后，**无需单独购买服务器或自建后端**，即可直接将其转化为**可管控版本、安全沙箱运行、可按清单调用宿主 AI/Workflow/KV 能力、可上架团队市场或生成独立 URL 外部分享**的插件产品。

```mermaid
flowchart LR
    Dev["系统内研发 (Pi / Orca 产出 HTML/React 构建产物)"] --> Pack["打包校验 (rakko.app.json + SHA256 内容寻址)"]
    Pack --> Release["不可变版本快照 (v1.0.0 / v1.1.0)"]
    Release --> Chan["通道指针管理 (draft / beta / stable · 一键回滚)"]
    Chan --> Market["分发 1：工作台插件市场 (侧栏 App / 对话内嵌 Plugin View)"]
    Chan --> Share["分发 2：独立托管 URL (公开 / 团队登录 / 口令 + 配额限流)"]
    Chan --> Bundle["分发 3：离线 .rakko 标准压缩包 (导入导出 / 未来公共市场)"]
```

---

## 2. 标准清单（`rakko.app.json`）与 `.rakko` 包格式

### 2.1 清单规范（`rakko.app.json`）

```json
{
  "manifestVersion": 1,
  "slug": "invoice-reviewer",
  "name": "发票智能核验助手",
  "version": "1.2.0",
  "description": "上传发票 PDF/图片，调用团队审验工作流并生成对账表",
  "entry": "index.html",
  "icon": "assets/icon.svg",
  "surfaces": ["sidebar", "chat-card", "standalone-url"],
  "minHostVersion": "0.1.0",
  "capabilities": {
    "kvStorage": { "scope": "per-user", "maxMb": 10 },
    "records": {
      "collections": ["invoices", "audit_logs"],
      "scope": "per-workspace",
      "externalShareWriteMode": "append-only",
      "maxMb": 100
    },
    "files": { "scope": "per-workspace", "maxFileMb": 20, "maxTotalMb": 500 },
    "knowledgeBase": {
      "mode": "dedicated",
      "maxMb": 100,
      "allowRuntimeUpload": true,
      "mountedReadonlyKbSlugs": ["finance-policy"]
    },
    "aiCompletion": { "allowedTiers": ["fast", "standard"] },
    "workflows": ["invoice-audit-flow"],
    "mcpTools": [],
    "networkDomains": []
  }
}
```

### 2.2 `.rakko` 标准归档包结构与安全校验

`.rakko` 本质是带强校验约束的 ZIP 归档包：
```text
invoice-reviewer-1.2.0.rakko
├── rakko.app.json         # Zod 强校验清单
├── CHECKSUMS.sha256       # 包内全部文件逐项 SHA-256 列表
└── dist/                  # 静态资源根（entry 相对于此目录解析）
    ├── index.html
    └── assets/...
```

**打包与解包硬性安全校验 + Pre-flight 自检报告**：
1. 严禁路径穿越（`..`、绝对路径、Windows 盘符路径）与符号链接（Symlink）；
2. 单包解压后总体积上限（默认 50MB，管理员可调）与最大文件数上限（防 ZIP Bomb）；
3. 静态文件白名单 MIME 映射（`.html`, `.js`, `.mjs`, `.css`, `.svg`, `.png`, `.webp`, `.jpg`, `.woff2`, `.json`, `.wasm`），拒绝伪装可执行脚本；
4. 计算整包归档字节的 `package_sha256` 作为不可变内容寻址主键（单机存 `.rakko/artifacts/sha256/<2位前缀>/<hash>`，团队版存 S3 / MinIO `s3://<bucket>/apps/<hash>/`）；
5. **前置 Pre-flight 自检报告（`validateManifest` / `app_validate_manifest`）**：打包、本地目录预览与离线导入 `.rakko` 前统一输出结构化自检摘要（入口文件存在性、MIME 白名单合规、总体积与文件数、声明权限清单、与线上已装版本的 8 维权限 Diff 明细），便于开发者与审阅者一目了然。

---

## 3. 双入口打包发布、不可变版本与权限增量复审

### 3.1 双入口发布机制

| 入口 | 定位与操作方式 | 权限与安全红线 |
| --- | --- | --- |
| **Agent 侧 MCP（`rakko_app_forge`）** | 开发者直接对 Agent 说“帮我构建并打包发布 v1.2.0 到测试预览”。开放工具：`app_validate_manifest`（输出 Pre-flight 自检报告）、`app_pack_draft`（支持直接指向项目构建目录一键打包/重刷至 `draft` / `beta` 预览通道，返回隔离预览 URL 与权限变更摘要卡） | **Agent 绝不可绕过人类静默推上 `stable`、上架团队市场或自动批准新增权限！** 正式上架与权限扩容必须弹出人类确认卡或进入管理员审核流 |
| **Web UI 发布向导与管控台** | 支持**本地项目目录一键打草稿预览/重刷（Dev Draft 闭环）**或上传 `.rakko` 包 → 输出 Pre-flight 自检与与线上版本对比的 **8 维权限 Diff** → 填写 Changelog → 推送通道 / 一键回滚 / 审核上架 | 遵循 5 级 RBAC：`builder` 可发 `draft/beta` 与提审，`admin/owner` 可批准上架 `workspace/org` 市场、置顶、锁定最低版本与紧急下架；推上 `stable` 始终强制不可变 SemVer 与人类确认 |

### 3.2 不可变版本 + 通道指针 + 权限增量复审流

```mermaid
flowchart TD
    NewRel["提交新版本 v1.2.0 (计算 package_sha256，永久不可变)"] --> CheckDup{"同 (app_id, version) 是否已存在?"}
    CheckDup -->|是| RejectDup["拒绝覆盖 (ALREADY_EXISTS，强制递增 SemVer)"]
    CheckDup -->|否| SaveArt["写入内容寻址存储 (Local / S3) 并落库 hosted_app_releases"]
    SaveArt --> MoveChan["切换通道指针 (draft / beta / stable) 或 一键回滚历史版本"]
    MoveChan --> DiffCap["升级已有安装实例：执行 diffAppCapabilities(approved, next)"]
    DiffCap -->|无权限扩大| Smooth["平滑/一键升级，保留原审批回执并记录审计日志"]
    DiffCap -->|存在权限扩容| Reapprove["冻结自动升级！展示新增权限清单，要求用户/Admin 二次确认"]
    Reapprove -->|批准| Apply["更新 installed_version 与 approved_capabilities_json"]
    Reapprove -->|拒绝| KeepOld["保持旧版本照常运行，不中断业务"]
```

- **权限扩容判定覆盖 8 项**（由 `packages/state-machines` 的 `diffAppCapabilities` 纯函数钉死）：
  1. `kvStorage` 从无到有、`per-user → per-workspace` 作用域扩大、或 `maxMb` 提升；
  2. `records` 新增集合、作用域扩大、外部分享写权限放大（如 `none → append-only → read-write`）、或 `maxMb` 提升；
  3. `files` 从无到有、作用域扩大、或单文件/总空间配额提升；
  4. `knowledgeBase` 新增专属知识库、扩大容量、开启运行期上传、或新增挂载的只读工作区知识库 `mountedReadonlyKbSlugs`；
  5. `aiCompletion` 新增更高模型档位（如新增 `reasoning`）；
  6. `workflows` 新增未批准的 Workflow slug；
  7. `mcpTools` 新增未批准的 MCP 工具；
  8. `networkDomains` 新增未批准的外网出站域名。

### 3.3 用户托管空间（App Space）与 GitHub / GitLab 自动建仓及实时推送

为打通「平台统一控版本与沙箱运行」与「企业源码沉淀」，系统为当前用户 / 工作区分配专属托管空间（**App Space**），并支持绑定 **GitHub（github.com / Enterprise）**、**GitLab.com** 及**自建私有 GitLab**：

- **独立 Space 分配（`app_spaces`）**：每个用户 / 工作区拥有独立 `spaceSlug`、默认仓库可见性（默认 `private`）与绑定的 Git Provider 连接（PAT Token 经 `DPAPI + AES-256-GCM` 静态加密存储，严禁明文落盘或出现在 `.git/config` URL 中）。
- **每应用独立建仓（`<namespace>/<app-slug>`）**：用户在 Space 内创建页面应用或 AI 应用时，平台自动调用 GitHub / GitLab REST API 创建独立仓库，初始化 `rakko.app.json` 与模板源码并绑定至 `app_git_bindings`。
- **双轨实时同步（Draft 自动防抖推送 + Release 不可变 Tag）**：
  1. **开发态实时推送**：开启 `autoSync` 后，平台监听应用工作目录文件变更（防抖 3 秒，跳过 `.git`/`node_modules`），自动 `commit + push` 至远端 **`draft`** 分支，并同步刷新平台 `draft` 预览快照；
  2. **发版态 Tag 绑定**：发布或晋升至 **`stable`** 时，自动合并推送至默认分支（`main`）并打不可变 Git Tag **`v<version>`**，同时将 `git_commit_sha` 写入 `app_releases` 实现源码 Commit ↔ 不可变 `.rakko` 包的精确双向追溯（仍强制遵守 8 维权限 Diff 复审红线，绝不静默提权）。

---

## 4. 零信任沙箱运行架构（彻底防 XSS 窃取主站凭据）

托管任意研发产出的 HTML/JS 应用时，**最核心的安全底线是：绝对不能与 `rakko-mates` 主工作台共享浏览器同源（Same-Origin）！**

### 4.1 严格 Origin 隔离策略

- **单机模式（Solo）**：
  - 主工作台跑在 `http://127.0.0.1:5173`（或 `3741`），托管插件静态服务单独监听**独立隔离端口** `http://127.0.0.1:3742`（甚至按应用分配子路径 + `<iframe sandbox="allow-scripts allow-forms allow-downloads">` 且在非必要时不开放主站任何 Cookie）。
- **团队模式（Team Control Plane）**：
  - 使用独立通配子域名承载应用产物：`https://<app-slug>-<sha8>.apps.<domain>/`。
  - 每个应用及其不同版本都天然拥有独立浏览器 Origin，彻底隔离 `localStorage`、`IndexedDB`、Service Worker 与 Cookie，且主站认证 Cookie 绝不设置到 `.apps.<domain>`。

### 4.2 声明式动态 CSP（Content-Security-Policy）

托管网关在响应插件的 `index.html` 时，基于**运行形态（内嵌 vs 独立分享）**与该安装实例的 **`approved_capabilities`** 动态注入严格响应头（吸收 `yetone/magpie` 最小网络面实践）：
- `default-src 'self'`
- `script-src 'self'`（网关自动注入的 `/_rakko/bridge.js` 同源受信任；支持按配置开启 `'unsafe-inline'` 兼容单文件 HTML 产物，但始终禁止外部未知 CDN 脚本）
- `connect-src` 按运行形态最小化收敛：
  - **工作台内嵌态（`sidebar` / `chat-card`）**：当 `approved_capabilities.networkDomains` 为空时，默认强制 **`connect-src 'none'`**，禁止微应用发起任何直连 `fetch` / `WebSocket` / `EventSource`，所有宿主能力强制经 `postMessage` 桥代理；声明并获批外网域名时仅追加 `https://<approved-domain>`。
  - **独立分享 URL 态（`standalone-url`）**：放行 `<appBridgeOrigin>`（调用 `/api/app-bridge/v1/*`）与已批准的 `<approved networkDomains...>`，未声明域名一律阻断。
- `frame-ancestors <mainWorkbenchOrigin>`（工作台内嵌模式）或 `'none'`（独立分享 URL 防点击劫持）

---

## 5. 宿主能力桥 SDK（`@rakko/app-sdk` 与自动注入 `/_rakko/bridge.js`）

开发者在 HTML/React 微应用里既可引入极轻量的 `@rakko/app-sdk`（ESM import），也可以**零构建直接使用沙箱网关自动注入的 `/_rakko/bridge.js`（挂载 `window.rakko`）**——即便 Agent 随手生成一个单文件 `index.html`，无需 Vite/Webpack 打包即可直接获得持久存储、AI 推理与工作流触发能力：

### 5.1 双运行态统一传输与生命周期握手（对齐 MCP Apps `2026-01-26` 规范）

> 协议基准：固定对齐 **`@modelcontextprotocol/ext-apps@2.2.0`** 的 **`2026-01-26`** 正式规范（`draft` 仅预留扩展字段，分发时同时保留 MIT 与 Apache-2.0 声明，详见 [依赖核实报告](../verification/dependency-audit-2026-12-20.md)）。

- **自动注入虚拟脚本（`/_rakko/bridge.js`）**：沙箱静态服务暴露同源 `/_rakko/bridge.js`，在返回插件 `index.html` 时自动在 `<head>` 首位注入 `<script src="/_rakko/bridge.js"></script>`（若页面已引入 `@rakko/app-sdk` 则无冲突复用），同时对外挂载全局 `window.rakko`。
- **工作台内嵌态（`sidebar` / `chat-card`）**：SDK / `bridge.js` 复用 MCP Apps 的 `postMessage` JSON-RPC 通道（强校验 `event.origin` 与实例 `nonce`），经主工作台宿主桥携带当前用户会话转发给 Control Plane 鉴权执行，并内置 3 项标准生命周期事件：
  1. **`rakko:hello` 握手**：微应用加载完成即与宿主完成握手，获取 `{ surface, theme, designTokens, appVersion, approvedCapabilities, aiAvailable, byokAllowed }`；
  2. **`rakko:theme_changed` 双主题实时联动**：总壳切换浅色/深色主题时实时推送主题模式与核心语义 Token，微应用自动对齐视觉基线；
  3. **`rakko:resize` 高度自适应**：内嵌在对话流中的 `chat-card` 通过 `ResizeObserver` 节流上报内容高度给宿主容器，避免固定高度截断或双滚动条。
- **独立托管 URL 态（`standalone-url`）**：托管网关在访客通过访问校验（公开 / 团队登录 / 口令）后，下发短期受限 `app_capability_token`（绑定 `appId + releaseId + shareLinkId + approvedCapabilities + remainingQuotaMicros`），SDK / `bridge.js` 自动以该 Token 调用受控 `/api/app-bridge/v1/*` 接口。

### 5.2 SDK 核心 API 清单

```typescript
import { rakko } from '@rakko/app-sdk';

// 1. 运行时协商与优雅降级（类似 Cindy 能力协商）
const info = await rakko.context.getRuntimeInfo();
// -> { surface, theme, appVersion, approvedCapabilities, aiAvailable, byokAllowed }

// 2. 应用隔离 KV 存储（轻量配置/草稿，按 org/ws/app/scopeKey 硬隔离 + maxMb 限额）
await rakko.kv.set('ui:prefs', { currency: 'CNY' });
const prefs = await rakko.kv.get('ui:prefs');

// 3. 结构化业务记录存储（表单提交/工单/台账，支持条件筛选、排序、分页与导出）
const rec = await rakko.records.create('invoices', { vendor: 'Acme', amount: 1280, status: 'pending' });
const list = await rakko.records.query('invoices', {
  where: { status: 'pending' },
  orderBy: { createdAt: 'desc' },
  limit: 20,
});

// 4. 二进制文件与媒体存储（上传 PDF/图片/Excel，返回受控 fileId 引用）
const uploaded = await rakko.files.upload(fileBlob, { ttlDays: 90 });
const downloadUrl = await rakko.files.getSignedUrl(uploaded.fileId);

// 5. 知识库检索与文档管理（复用平台统一检索引擎，支持专属 KB 或只读挂载工作区 KB）
const hits = await rakko.kb.search('差旅餐饮报销上限是多少', {
  kb: 'dedicated', // 或已获批的 mountedReadonlyKbSlug，如 'finance-policy'
  topK: 5,
});

// 6. 受控 AI 推理（走宿主 Model Proxy，应用拿不到真实 API Key）
const stream = rakko.ai.stream({
  tier: 'standard', // 必须在 approvedCapabilities.aiCompletion.allowedTiers 内
  messages: [{ role: 'user', content: '结合命中制度核验发票...' }],
  visitorByokKey: optionalVisitorTempKey, // 仅独立分享态访客主动填写时内存透传
});

// 7. 触发已获批的 Workflow（大文件仅传 fileId 引用，受 CallContext 与预算护栏保护）
const run = await rakko.workflow.run('invoice-audit-flow', { fileId: uploaded.fileId, recordId: rec.id });
const status = await rakko.workflow.getRun(run.runId);

// 8. 调用白名单内的 MCP 工具
const res = await rakko.mcp.call('docs.parse_pdf', { fileId: uploaded.fileId });
```

---

## 5.5 应用数据存储四层模型与平台知识库集成

针对「托管应用所传递的数据如何存储」以及「是否需要为应用创建知识库」两个核心问题，系统采用 **四层隔离存储 + 统一平台知识库复用** 的方案，既让应用零后端就能落地真实业务，又避免为每个应用重复造检索轮子：

### 四层数据持久化架构

| 数据层 | API 入口 | 适用场景 | 底层存储（Solo / Team） | 隔离与访问边界 |
| --- | --- | --- | --- | --- |
| **L1 · 轻量状态** | `rakko.kv` | 偏好设置、界面草稿、小 JSON 状态 | SQLite `hosted_app_kv` / PG `JSONB` | 按 `(org, ws, appId, scopeKey)` 隔离 |
| **L2 · 结构化记录** | `rakko.records` | 业务台账、问卷/线索收集、审核列表（支持筛选/排序/分页） | SQLite `hosted_app_records` / PG `JSONB + GIN` | 支持 `per-user` / `per-workspace`；外部分享支持 **`append-only`（只写不读他人提交，适合收集表/工单）** |
| **L3 · 二进制文件** | `rakko.files` | 用户上传的 PDF / 图片 / Excel、应用导出报告 | `.rakko/app-data/` / S3·MinIO（内容寻址） | 仅以 `file_id` 在应用、Workflow、Agent 间流转，绝不把大文件 base64 塞进数据库或事件流 |
| **L4 · 协同流转记录** | `workflow.run` / `chat-card` | 应用触发 Workflow 的输入输出、聊天内嵌卡片上下文 | `workflow_runs` / `session_events`（带 `source_app_id`） | 刷新页面或换端后卡片与执行状态 100% 可还原 |

### 应用知识库（Knowledge Base）设计：平台复用而非各自孤岛

**核心决策**：将 **知识库（Knowledge Base，简称 KB）** 建设为 `rakko-mates` 的平台级一等公民能力（与面向对话偏好/规则的 **Memory** 明确区分），同时服务于 **Teammate、Workflow、Orca 与托管应用**：

1. **两种挂载模式（可组合使用）**：
   - **模式 A · 应用专属知识库（`mode: 'dedicated'`）**：系统自动为该应用创建独立作用域的文档库（如“发票合规制度库”）。
     - **随包内置**：作者可在代码仓放 `kb-seed/*.md`，随版本打包自动索引；
     - **运行期热更新（无需发代码新版本！）**：应用管理员可在工作台知识库面板直接上传/替换 PDF、Markdown、Word、表格文档，后台异步切片（Chunking）并重建检索索引。
   - **模式 B · 只读挂载工作区知识库（`mountedReadonlyKbSlugs`）**：直接复用团队已在工作区建好的公共知识库，安装时经授权后只读检索，避免同一份企业资料重复维护多份副本。
2. **统一检索引擎（单机 ↔ 团队无缝演进）**：
   - **Solo 单机模式**：文档切片存 SQLite + **FTS5 全文检索**（可选配本机/API Embedding 混合检索）；
   - **Team 团队模式**：PostgreSQL **`tsvector` + `pgvector`** 混合检索（关键词 + 语义重排）。
3. **版本升级与卸载的数据治理**：
   - 应用升级或回滚代码版本：**四层业务数据与知识库 100% 独立保留**，绝不因重新发版丢失用户数据；
   - 卸载/删除应用：提供「软卸载保留数据 30 天」与「导出 JSON/CSV 备份后彻底清除数据与 KB 索引」两种明确操作。

---

## 6. 三类分发形态与外部分享防刷账单机制

### 6.1 系统内插件市场（In-App Marketplace）
- **作用域**：`personal`（自研自用）→ `workspace`（团队内市场）→ `org`（组织统一应用库）。
- **使用入口**：
  - `sidebar`：固定在工作台左侧工具栏作为常驻独立应用打开；
  - `chat-card`：在 Agent 对话回复中直接渲染内嵌交互视图卡片（Plugin View），支持把当前会话的产物参数直接传给微应用展示或编辑。
- **管理员治理**：审批新上架与权限扩容版本、设置推荐置顶、锁定最低安全版本、以及**紧急下架**（一旦下架，控制面立刻吊销该应用全部活跃 `app_capability_token` 并阻断新加载）。

### 6.2 独立托管分享 URL（`hosted_app_share_links`）
- **版本绑定**：可绑定固定不可变版本（如 `v1.2.0`，用于交付定稿演示），或绑定通道（如 `stable`，随发布自动更新）。
- **访问控制三选一**：
  1. `public`：持有高熵随机 URL 即可访问；
  2. `workspace_members`：要求登录并校验属于目标 Workspace；
  3. `passcode`：输入访问口令（服务端 Argon2id/Scrypt 哈希校验 + 防爆破限流）；
  - 以上均可叠加 `expires_at` 自动失效时间与随时手动吊销开关。
- **防刷账单双保险（分享链接专属预算 + 访客 BYOK 透传）**：
  - 每条分享链接独立设置 `quota_usd`（硬上限，如 `$2.00`）与 `rate_limit_rpm`（按访客 IP/指纹限频，如 10 req/min），费用默认计入发布者/所属 Workspace 预算池。
  - 当 `spent_usd >= quota_usd` 时，`/api/app-bridge/v1/ai/*` 返回 `SHARE_QUOTA_EXCEEDED`（**静态界面与非 AI 功能照常打开不白屏**）。
  - 若发布者在创建分享链接时勾选了「允许访客自带 API Key（`allow_visitor_byok: true`）」，`@rakko/app-sdk` 自动提供内置弹框让访客临时填入自己的 API Key；控制面仅在**当次请求内存中透传给上游模型服务，绝不写入数据库、绝不写入任何日志或缓存**！

### 6.3 离线 `.rakko` 标准插件包
- 支持将任意已发布版本一键导出为 `.rakko` 文件用于归档、内网离线迁移或未来上传公共市场；
- 导入 `.rakko` 包时强制执行完整性校验（`CHECKSUMS.sha256` + `package_sha256`）并展示完整权限审查确认卡，绝不静默跳过授权。

---

## 7. 关键持久化表结构（Drizzle 双引擎兼容）

- **`hosted_apps`**（服务表前缀 `app_apps`）：`id`, `org_id`, `workspace_id`, `slug`, `name`, `description`, `visibility`, `channel_pointers_json ({ draft, beta, stable })`, `status ('active' | 'unlisted' | 'suspended')`, `owner_user_id`, `created_at`, `updated_at`。
- **`hosted_app_releases`**（服务表前缀 `app_releases`）：`id`, `app_id`, `version`（联合唯一 `(app_id, version)`）, `package_sha256`, `git_commit_sha?`, `manifest_json`, `capabilities_json`, `changelog`, `approval_status ('draft' | 'pending_review' | 'approved' | 'rejected')`, `approved_by`, `artifact_uri`, `size_bytes`, `created_by`, `created_at`。
- **`app_spaces` / `app_git_providers` / `app_git_bindings`**（托管空间与 GitHub/GitLab 实时同步表）：空间归属与默认可见性、加密 Git Provider 连接（GitHub / GitLab / 自建 GitLab）、应用与远端仓库 `<namespace>/<app-slug>` 绑定及实时推送状态（`draft_branch`, `default_branch`, `auto_sync`, `sync_status`, `last_commit_sha`, `last_sync_at_ms`）。
- **`hosted_app_installs`**：`id`, `workspace_id`, `user_id`, `app_id`, `installed_version`, `channel_follow`, `approved_capabilities_json`, `pinned_to_sidebar`, `installed_at`, `updated_at`。
- **`hosted_app_share_links`**（服务表前缀 `app_share_links`）：`id`, `app_id`, `token_hash`, `target_kind ('version' | 'channel')`, `target_value`, `access_policy ('public' | 'workspace_members' | 'passcode')`, `passcode_hash`, `expires_at`, `quota_micros`（微美元 BIGINT）, `spent_micros`（微美元 BIGINT）, `rate_limit_rpm`, `allow_visitor_byok`, `revoked_at`, `created_by`, `created_at`。
- **`hosted_app_kv`**：`app_id`, `scope_key (org/ws/user)`, `k`, `v_json`, `size_bytes`, `updated_at`（联合主键 `(app_id, scope_key, k)`）。
- **`hosted_app_records`**：`id`, `app_id`, `collection`, `scope_key`, `author_ref (userId | shareVisitorHash)`, `data_json`, `size_bytes`, `created_at`, `updated_at`。
- **`hosted_app_files`**：`id`, `app_id`, `scope_key`, `filename`, `mime_type`, `sha256`, `size_bytes`, `storage_uri`, `expires_at`, `created_at`。
- **`knowledge_bases` / `knowledge_documents` / `knowledge_chunks`**（平台统一知识库表）：`kb_id`, `org_id`, `workspace_id`, `owner_kind ('workspace' | 'hosted_app' | 'teammate')`, `owner_id`, `slug`, `title`, `source_file_id`, `chunk_index`, `content_text`, `embedding_vector?`, `updated_at`。

---

## 8. 自动化契约测试矩阵（APP-01 ~ APP-10）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **APP-01** | `appPackageValidation.test.ts` | 阻断 `../` 路径穿越、Symlink、超大包与非法文件后缀；校验 `CHECKSUMS.sha256` 篡改即拒；输出完整 Pre-flight 自检摘要 |
| **APP-02** | `appImmutableReleaseAndRollback.test.ts` | 同 `(app_id, version)` 重复发布返回 `ALREADY_EXISTS`；通道切换、本地目录草稿重刷与一键回滚原子生效 |
| **APP-03** | `appCapabilityDiffReapproval.test.ts` | 权限不变/收缩可平滑升级；任一维度扩容强制返回 `PERMISSION_REAPPROVAL_REQUIRED` 并保留旧版运行 |
| **APP-04** | `appAgentForgeBoundary.test.ts` | Agent 调用 `rakko_app_forge` 仅可写 `draft/beta`，尝试直推 `stable` 或自批权限返回 `FORBIDDEN` |
| **APP-05** | `appSandboxCspHeaders.test.ts` | 托管响应运行在隔离 Origin、自动注入 `/_rakko/bridge.js`、内嵌无外网权限时严格下发 `connect-src 'none'`，独立分享态仅放行桥域名与已批 `networkDomains` |
| **APP-06** | `appDataIsolationAndQuota.test.ts` | 应用 A 无法读取应用 B 或其他用户 KV/Records/Files；外部分享 `append-only` 仅允许写入且禁止读取他人记录；写入超 `maxMb` 配额被事务硬拒绝 |
| **APP-07** | `appKnowledgeBaseIsolation.test.ts` | 应用专属 KB 热上传文档后可即时检索且随代码升级不丢失；未获批的 `mountedReadonlyKbSlugs` 检索返回 `FORBIDDEN` |
| **APP-08** | `appBridgeCapabilityGate.test.ts` | 未批准的 Workflow/MCP/AI 档位调用返回 `FORBIDDEN`；应用下架后活跃 `app_capability_token` 立即失效 |
| **APP-09** | `appShareLinkQuotaAndByok.test.ts` | 分享链接触及 `quota_usd` 自动暂停 AI 但静态页面仍可访问；访客 BYOK Key 透传后在 DB 与日志零残留 |
| **APP-10** | `appShareLinkAccessPolicy.test.ts` | `passcode` 校验与防爆破限流生效；`workspace_members` 未登录拒绝；`expires_at` 到期即失效 |
| **APP-11** | `appSpaceGitSync.test.ts` | Space 分配与 GitHub/GitLab 凭据静态加密（库中零明文 Token）；每应用独立建仓；文件变更防抖自动推送至远端 `draft` 分支，晋升 `stable` 自动推送 `main` 并打 `v<version>` Tag 与 `git_commit_sha` 绑定 |
