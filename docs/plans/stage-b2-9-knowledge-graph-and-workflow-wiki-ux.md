# Stage B2.9 — 知识库三视角重构、轻量工程知识图谱与节点分级摘要引擎（Merged Plan）

> **文档版本**：`v1.0` · **日期**：`2026-12-31` · **合并基线**：Stage B2.8（主流 3 层 LLM Wiki）+ Stage C2（桌面与存储收口）+ Stage B3（`ui-knowledge` 拆包与单品真拆前置）+ Stage D6（重型文档库平滑兼容）  
> **编排通道**：按 [AGENTS.md](../../AGENTS.md) §4.3 采用 **通道 B（三明治编排：`pstack architect` 定契约边界 → OpenDesign 交互稿确认 → `ponytail(full)` 最小实现 → 实证验收 + `ponytail review`）**。

---

## 1. 与旧计划的冲突核对与合并定位

对照 [docs/TODO.md](../TODO.md)、[docs/architecture.md](../architecture.md)、[Stage B2.8](./stage-b2-8-mainstream-llm-wiki-and-knowledge-hub.md) 与 [Stage B3](./stage-b3-browser-cdp-and-standalone-shell.md) 核对后，得出三点合并结论：

1. **底座已就绪，无需推倒重来**：
   - `B2.8` 已落地主流 3 层 LLM Wiki（`SCHEMA.md` + 不可变 `raw/` + 互链 `wiki/`）与 `Ingest / Query / Lint` 闭环；
   - `B2.6-C` 已落地 `km_wiki_revisions`、`km_context_snapshots`、`resolveNodeContextBlock` 与 `project_context_locate`（含 1-hop `[[wikilink]]` 出链扩展）；
   - SQLite 里已经真实存有 4 类节点与 4 类边关系（`links_json`、`source_asset_uris_json`、`updated_by_teammate`、`wf` 节点的 `readWikiPaths / pinnedWikiPaths / writeWikiPath`），前端也已安装 `@xyflow/react`。
2. **一并清偿原 Stage B3/D 的架构债（抽出 `packages/ui-knowledge`）**：
   - [docs/architecture.md](../architecture.md) §3 明确规划 7 个自治 UI 包，但目前 `KnowledgeHubView.tsx`（280 行）与 `ProjectWikiPanel.tsx`（1093 行）仍长在 `apps/web` 内；
   - 本阶段重构知识库 UI 时**直接新建并迁入 `packages/ui-knowledge`**（仅依赖 `@rakko/contracts`、`@rakko/design-system`、`@rakko/ui-host-sdk`、`@xyflow/react`），禁止继续膨胀 `apps/web`。
3. **与后续 Stage B3 / Stage D 的无冲突衔接**：
   - **Stage B2.9（当前聚焦）**：收口项目引导会话 + 后端轻量图谱/分级摘要查询 + 前端三视角工作台 & `packages/ui-knowledge` 拆包；
   - **Stage B3（紧随其后）**：专注 `B3-01`（轻量 `browser_cdp`）与 `B3-02`（`apps/standalone-shell` 首次单品真拆打包验真，届时可直接验证 `ui-orca` 或 `ui-knowledge` 脱离总壳独立运行）；
   - **Stage D（云端与重型扩展）**：`D6` 的 PDF/Word 解析与 `pgvector` 混合检索作为 `raw/` 原典解析与语义召回后端无缝接入，不改变 B2.9 的三视角交互与轻量图谱契约。

---

## 2. 核心设计目标

### 2.1 后端与运行时：轻量原生知识图谱 + 节点分级摘要引擎（零 GraphDB 依赖）
不引入 Neo4j / 独立图数据库或重型 NLP 实体抽取，直接基于现有 SQLite 真源构建 **100% 确定性的工程工作流知识图谱**：

- **4 类真实节点**：
  1. `raw_asset`：`raw/` 不可变原典（`asset://`）
  2. `wiki_page`：`wiki/` 知识与摘要页（带 `summary`、`version`、`section`、`lintIssues`）
  3. `workflow_node`：绑定到当前项目的 SOP 节点（`wfId + nodeId`）
  4. `teammate`：参与读写或维护页面的 AI / 真人伙伴
- **4 类真实边（支持正向 + 反向 Backlinks 查询）**：
  1. `compiled_from`：`raw_asset → wiki_page`（来自 `sourceAssetUris`）
  2. `wikilink`：`wiki_page → wiki_page`（来自 `[[wikilink]]`，并自动计算反向引用 `backlinks`）
  3. `reads` / `pins`：`workflow_node → wiki_page`（来自 `readWikiPaths` / `pinnedWikiPaths`）
  4. `writes`：`workflow_node / teammate → wiki_page`（来自 `writeWikiPath` / `updatedByTeammate`）
- **节点上下文分级注入（升级 `resolveNodeContextBlock`）**：
  - **Tier 0（必读全文）**：`pinnedWikiPaths` 按版本/快照完整注入；
  - **Tier 1（按需摘要）**：`readWikiPaths` 在预算充足时给全文，逼近 `maxContextTokens` 时自动优雅降级为「标题 + `summary` + 关键章节提纲 + `wiki_read` 坐标」，不再粗暴硬截断；
  - **Tier 2（1-hop 双向图谱摘要）**：可选 `expandLinksHops: 0 | 1`（默认 `1`），自动将 `pinned/read` 页面的 **1 跳出链 + 反链邻居**压缩为单行摘要清单（含关系方向），Agent 确有需要再调用 `wiki_read` 下钻全文。
- **Agent 运行时工具与权限修复**：
  - Pi 工具链新增 `wiki_neighbors(path, depth?, includeBacklinks?)`，供 Agent 在任意节点按图谱探索上下文与影响范围；
  - 升级 `project_context_locate` 补齐**反向引用（Backlinks）**邻居扩展与节点关联标注；
  - 修复 `services/session-runtime/src/policy/guards.ts` 只读工具白名单，补入 `project_context_locate / wiki_history / wiki_diff / wiki_lint / wiki_neighbors`，避免只读查知识库误触发按需 Worktree 物化或审批弹窗。

### 2.2 前端与交互：`packages/ui-knowledge` 三视角工作台
沿用 Cindy Atom One Light / Dark 双主题语义 Token 与扁平边框风格，彻底收敛旧版零散列表为 **3 个高内聚视角**：

1. **按流程 / 节点（默认视图）**：
   - 顶部横向展示项目绑定的 SOP 节点流水线（支持切换项目下多个 SOP）；
   - 点选任意 SOP 节点，主区清晰呈现该节点的上下文契约：**「📌 必读全文（Pinned）」「🔎 关联摘要（Read + 1-hop 图谱邻居）」「✍️ 写入产物（Write）」** 以及可视化的 **Token 预算条**（对比分级摘要省下的上下文占比），支持一键把某页升格为 Pinned 或调整读取列表。
2. **按摘要层级（渐进披露视图）**：
   - 按 `L0 公约与总索引（SCHEMA / index / log）` → `L1 编译摘要页（sources / concepts / entities / outputs）` → `L2 不可变原典（raw/）` 三段展示；
   - 默认以紧凑摘要卡片呈现（标题 + 一句话摘要 + 读写节点数 + 反链数 + 版本号），点击卡片才在右侧检视抽屉展开完整 Markdown / Diff / 历史版本；未编译原典直接带一键「Ingest 编译」动作。
3. **关系图谱（基于 `@xyflow/react`）**：
   - 画布渲染 4 类节点与 4 类有向边，支持按「全部 / 仅当前 SOP 节点 1-hop / 反链影响 / 仅异常（断链·孤立·未编译）」快速筛选；
   - 点击任意 SOP 节点 → 高亮其 1 跳读写与原典溯源子图；
   - 点击任意 Wiki 页 → 高亮**反向影响链**（哪些页面和下游 SOP 节点依赖它），右侧检视器直接展示摘要、关系列表与「预览 Agent 实际收到的摘要块」。

---

## 3. 分步执行清单（B2.9-1 ~ B2.9-4）

- [x] **B2.9-1 · 项目默认引导会话与右侧钉选速览（已完成，待随本阶段合入）**
  - 新建项目自动创建默认主控会话并进入，展示零 Token 项目引导卡（关联知识库状态、推荐下一步：入库首份资料 / 生成流程 / 拉起 Orca）；
  - 顶栏去噪（移除多按钮条），右侧栏前两个位置永久钉选 `📌 知识库` 与 `📌 流程` 速览标签页（带 `全屏展开 ↗` 直达知识库/流程主视图）。
- [x] **B2.9-2 · 轻量图谱查询、节点分级摘要注入与权限白名单修复**
  - 契约先行（`packages/contracts/src/knowledge-memory.ts` & `ports.ts` + `docs/specs/11-protocol-and-schema-catalog.md`）：新增 `WikiGraphNodeSchema`、`WikiGraphEdgeSchema`、`WikiGraphSnapshotSchema`、`WikiNeighborsResultSchema` 与 `expandLinksHops` / `summaryFallback` 配置项；
  - `services/knowledge-memory`：实现 `wikiGetGraphSnapshot`（合并 Wiki/Raw 边，由 `solo-daemon` 装配壳聚合 SOP 节点与伙伴读写边，严格遵守跨服务零直引红线）、`wikiGetNeighbors`（出链 + 反链 1~2 跳）与 `resolveNodeContextBlock` 三级预算注入；
  - `services/session-runtime` & `apps/solo-daemon`：挂载 Pi 工具 `wiki_neighbors`，补全 `guards.ts` 只读白名单，并在 `project_context_locate` 增加反链扩展。
- [x] **B2.9-3 · 独立自治包 `packages/ui-knowledge` 与三视角知识库工作台**
  - 新建 `packages/ui-knowledge`（导出 `ModuleUiManifest`，零跨 `packages/ui-*` 导入，100% 使用 `@rakko/design-system` 语义 Token）；
  - 按 OpenDesign 确认稿落地「按流程/节点」「按摘要层级」「关系图谱（`@xyflow/react`）」三视角与右侧摘要/影响检视抽屉；
  - 迁移并移除 `apps/web/src/components/{KnowledgeHubView,ProjectWikiPanel}.tsx` 旧代码，`apps/web` 通过 `HostShellBridge` 挂载。
- [x] **B2.9-4 · 自动化测试、视觉核对与全量门禁验收**
  - 单测覆盖：图谱正/反向边与断链/未编译标注、分级注入预算降级（验证不粗暴截断且保留 1 跳邻居摘要）、`guards.ts` 只读白名单、`ui-knowledge` 边界守卫（`SVC-01 / SVC-08`）；
  - 全量门禁：`pnpm check:arch`、`pnpm check:licenses`、`pnpm typecheck`、`pnpm --filter @rakko/web build`、`pnpm vitest run` 与真实桌面/浏览器验收。
