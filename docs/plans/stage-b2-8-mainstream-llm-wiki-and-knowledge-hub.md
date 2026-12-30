# Stage B2.8 — 主流 3 层 LLM Wiki 对齐（`SCHEMA.md` + `raw/` + `wiki/`）、`Ingest/Query/Lint` 闭环与独立「知识库」一级菜单

> **文档版本**：`v1.0` · **日期**：`2026-12-30` · **基线**：Stage B2.7（`602b638`）  
> **核心原则**：严格对齐 Karpathy 主流 **LLM Wiki** 规范（3 层结构 + `index.md`/`log.md` + `Ingest/Query/Lint` 3 动作），**移除自定义 L0–L5 编号与黑盒 RAG 抽离缓存**，仅保留 100% 兼容普通 Markdown / Obsidian Vault 的必要工程增强（版本 Diff/快照、多 Agent 写路径护栏、跨项目只读引用）。

---

## 1. 标准 3 层 LLM Wiki 结构

| 层级 | 规范载体 | 权责边界 |
| --- | --- | --- |
| **1. `raw/` 原典层** | 项目不可变资产区（`km_project_assets` / `asset://<projectId>/<assetId>`） | 原始需求、会议纪要、上传文档/原型图、会话完整记录、SOP/Orca 原始产出；**仅追加、LLM 硬只读不可改写** |
| **2. `wiki/` 知识层** | 互链 Markdown 活知识网络（`km_wiki_pages`） | `wiki/index.md`（总目录 + 一行摘要）、`wiki/log.md`（标准 `## [YYYY-MM-DD] ingest\|query\|lint \| 标题` 只追加日志）、`wiki/sources/`（原典编译摘要页）、`wiki/concepts/`（需求/架构/规格主题页）、`wiki/entities/`（模块/接口/伙伴分工实体页）、`wiki/outputs/`（高价值问答、SOP 总结与归档报告） |
| **3. `SCHEMA.md` 公约层** | 存于项目 Wiki 根路径 `SCHEMA.md`（`wikiRead`/`wikiWrite` 统一读写，导出到 `.rakko/wiki/SCHEMA.md`） | 类似 `AGENTS.md`，定义本项目的目录约定、页面模板以及 `Ingest / Query / Lint` 标准操作流程，所有接入本项目的 Agent 自动读取遵循 |

---

## 2. 分步执行计划（B2.8-1 ~ B2.8-4）

### B2.8-1 · 回归主流 3 层 LLM Wiki 结构、契约清理与 `raw/` 自动留存
1. **契约收敛（`packages/contracts/src/knowledge-memory.ts` & `ports.ts`）**：
   - 将自造 6 层 `L0–L5` 分类替换为标准主流 **Wiki 分类（`WikiSectionId`：`schema | navigation | sources | concepts | entities | outputs`）** 与 `classifyWikiSection(path)`（保留 `classifyWikiPathLayer` 向后兼容别名避免破坏引用，前端统一展示标准分类）。
   - 新增 `WikiIngestResultSchema`（`assetUri`, `sourcePagePath`, `updatedIndex`, `compiledBy: 'llm_fast' | 'deterministic'`, `summary`）与 `CrossProjectSearchHitSchema`。
   - `KnowledgeMemoryPort` 新增 `wikiIngestRaw` 与 `wikiSearchAcrossProjects`。
2. **`services/knowledge-memory` 标准骨架初始化**：
   - `wikiEnsureIndex` 初始化标准主流 LLM Wiki：`SCHEMA.md`、`wiki/index.md`（目录表：Sources / Concepts / Entities / Outputs）、`wiki/log.md`（只追加标准时间线格式 `## [YYYY-MM-DD] ingest | ...`）、`wiki/concepts/overview.md`；
   - `wikiWrite` 强制拒绝 LLM 改写 `raw/*`（不可变原典红线），每次写 `wiki/` 页自动同步规范格式日志行至 `wiki/log.md`（可关闭或由 `wikiWrite` 维护），导出 `.rakko/wiki/` 时同步导出 `SCHEMA.md`、`wiki/index.md`、`wiki/log.md` 与 `raw/`，与 Obsidian / 普通 Markdown 文件夹 100% 兼容。
3. **原始上下文自动留存（`apps/solo-daemon`）**：
   - `session.turn.settled` 异步把项目会话每轮完整原文（用户输入 + 助手回复）以不可变原典归档至 `raw/`（`kind: 'document'`，`tags: ['raw_context', 'session']`）；
   - SOP 节点 / Run 完成时把完整原始产出留存至 `raw/`（`tags: ['raw_context', 'sop_run']`），同时在 `wiki/outputs/run-<id>.md` 写入摘要并双向链接对应 `asset://` 原典。

### B2.8-2 · 标准 `Ingest / Query / Lint` 闭环
1. **`Ingest`（`knowledge-memory.wikiIngestRaw` + Pi 工具 `wiki_ingest`）**：
   - 输入 `{ projectId, assetUriOrId, autoUpdateIndex?: true }`：读取 `raw/` 原典内容（支持文本/Markdown/JSON 或图片元信息），调用可选注入的 `fastSummarize` 回调（由 L4 `solo-daemon` 通过 `model-gateway` `fast` 路由执行，未配置模型时平滑降级为确定性结构摘要）编译生成 `wiki/sources/<slug>.md`（附 `source: asset://...` 溯源与 `[[双链]]`），自动把该页一行摘要登记进 `wiki/index.md` 并在 `wiki/log.md` 追加 `## [YYYY-MM-DD] ingest | ...` 记录！
2. **`Query`（多 Agent 按需读摘要）**：
   - 升级 `wikiGetPromptIndex`：输出紧凑的 `SCHEMA.md` 核心约定 + `wiki/index.md` 全量目录表（≤ 4KB）+ 待编译 `raw/` 提示；
   - SOP 节点、Orca Worker 与 `@伙伴` 会话默认通过 `buildPromptEcosystemAppendix` 拿到这份目录地图，按自身分工调用 `wiki_read` 精准读相关 `wiki/sources/*` 与 `wiki/concepts/*` 摘要，需要核对精确细节时顺着 `asset://` 只读调用 `project_asset_read` 下钻 `raw/` 原典！
3. **`Lint`（升级 `wikiLint`）**：
   - 检测：① 未被任何 `wiki/` 页面引用的 `raw/` 原典（`unreferenced_asset` → 标记「待 Ingest 编译」）；② 断链（`broken_link`）；③ 孤立页（`orphan_page`）；④ 缺少 `SCHEMA.md` 或 `wiki/index.md`。
   - 新增 `wikiSearchAcrossProjects`：严格在当前 `ctx.workspaceId` 内跨所有活跃与已归档项目检索 `wiki/` 页面与 `raw/` 资产。

### B2.8-3 · 独立一级菜单「知识库」（全局跨项目上下文中心）
1. **左侧主导航新增同级一级菜单「知识库」**（`apps/web/src/App.tsx`：`mainView = 'knowledge'`，与 `伙伴` / `流程` / `定时任务` / `应用托管` 并列；极简 64px 图标栏 + `⌘K` 同步；进入自动收起全局右侧栏全宽展示）。
2. **新增 `apps/web/src/components/KnowledgeHubView.tsx`**：
   - 左侧栏：
     - `全部项目（跨项目全局检索）` — 一键搜所有活跃/已归档项目的 `wiki/` 页面与 `raw/` 原始上下文，结果按项目和分类展示，点击直达对应项目的页面或原文；
     - `活跃项目` 列表 + `已归档项目` 折叠列表（只读回看归档项目的完整原文与快照）。
   - 右主区：复用升级后的 `ProjectWikiPanel.tsx`：
     - 按主流 3 层清晰分组展示：**`SCHEMA.md` 公约 · `wiki/` 知识页（`index.md` / `log.md` / `sources/` / `concepts/` / `entities/` / `outputs/`） · `raw/` 不可变原典区**；
     - `raw/` 原典区新增 **「+ 粘贴原始上下文」**（一键把长需求/会议纪要/历史对话存为不可变原典）与每份未编译原典旁的 **「Ingest 编译」** 按钮（一键编译进 `wiki/sources/` 并更新 `index.md` & `log.md`）；
     - 项目空间条点击「知识库」直接切至 `mainView = 'knowledge'` 并自动选中该项目。

### B2.8-4 · 测试与全量门禁验收
- `services/knowledge-memory/src/knowledge-memory.test.ts`：覆盖标准 3 层骨架（`SCHEMA.md` / `index.md` / `log.md`）、`raw/` 写入硬拦截、`wikiIngestRaw`（确定性降级 & `fastSummarize` 注入双路径 + 自动更新 `index.md` 与 `log.md`）、`wikiSearchAcrossProjects`（跨项目检索 + 租户隔离）。
- 全量门禁（`check:arch`、`check:licenses`、`tsc -b`、`@rakko/web` build、`vitest run`）+ 真浏览器验收独立「知识库」一级菜单、跨项目搜索、粘贴原始上下文与一键 Ingest 编译。
