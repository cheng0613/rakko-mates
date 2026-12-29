# Stage B2.6 · 企业级 SOP 深度编排、节点能力叠加与版本化上下文工程

> **文档版本**：`v1.0` · **日期**：`2026-12-29` · **对齐基线**：[AGENTS.md](../../AGENTS.md)（`v1.2`）· [DESIGN.md](../design-rules/DESIGN.md)（`v1.1`）· [TODO.md](../TODO.md)（`v2.3`）  
> **对标参考**：Tencent LoopForge（Sub-LOOP / 确定性卡关 / 同屏审阅）、Dify / n8n / Coze（单步调试 / Pin Mock / `{{` 变量选择器 / 画布内联追踪）、LangGraph Studio（子图下钻 / 时间回溯）、OpenViking & ByteRover（L0/L1/L2 分层上下文与不可变版本快照）。

---

## 1. 目标与企业级质量标准

在 Stage B2.5 跑通「项目三要素 + LLM Wiki + Flow Copilot」闭环的基础上，补齐对标成熟研发编排平台所缺失的核心能力并消除画布/运行割裂痛点，使 SOP 编排体验达到**企业内部可日常推广、开源可示范**的生产级水准：

1. **零割裂工作台**：画布即运行/调试/审批主舞台——非阻塞启动、节点实时高亮状态/耗时/费用、点节点直接看流式输出或就地完成审批/打回，彻底告别画布 ↔ 运行列表反复切 Tab。
2. **积木化流程复用（`sub_workflow`）**：支持把已发布/已验真 SOP 封装为单个节点编排进更大 SOP，内置静态+动态环检测、`max_call_depth ≤ 3`、微美元预算归集、审批穿透暂停/恢复与双击面包屑下钻。
3. **定型伙伴 + 节点增量能力层（Capability Overlay）**：基础 `Teammate` 保持稳定人设与默认配置，任意节点可可视化勾选叠加/裁剪 `Skills`、`External MCP Tools`、`Hosted Apps / Plugins` 与运行参数（`retry / timeout / modelGroup / worktreeMode / outputSchema`），同步接通托管微应用桥接的 `kb/search / workflow/run / mcp/call` 三个槽位。
4. **版本化项目上下文工程（Versioned Context Engineering）**：
   - `km_wiki_revisions` 页级不可变快照（任意两版 Diff + 一键安全回滚生成新版本）；
   - `km_context_snapshots` 项目/Run 级轻量零拷贝里程碑（支持 `pin_on_run_start` 运行期一致性锁版）；
   - L0（升级版路由 `wiki/index.md`）→ L1（统一跨源定位 `project_context_locate`）→ L2（精准历史 `wiki_history / wiki_diff / wiki_read(version)`）三级漏斗检索；
   - SOP 级 `contextPolicy` 与节点级 `contextConfig`（Select / Isolate / Write / Compress）显式配置。

---

## 2. 契约与架构变更清单（严格守住五层 DAG 与零跨服务直引）

### 2.1 `@rakko/contracts` + `@rakko/state-machines`
- **ID 前缀**：新增 `wikiRevision: 'wrv_'`、`contextSnapshot: 'csn_'`。
- **`workflow.ts`**：
  - `WORKFLOW_NODE_TYPES` 新增 `'sub_workflow'`。
  - 新增 `WorkflowCapabilityOverlaySchema`（`extraSkills / disabledSkills / extraMcpTools / extraPlugins / permissionMode / worktreeMode / modelGroup / promptAppendix`）。
  - 新增 `WorkflowContextPolicySchema`（`pinnedWikiPaths / snapshotMode: 'live_latest' | 'pin_on_run_start' / maxContextTokens / autoSnapshotOnComplete`）与 `WorkflowNodeContextConfigSchema`（`readWikiPaths / upstreamMode: 'full' | 'summary_and_assets' | 'selected_nodes' / upstreamNodeIds / injectReworkLessons / writeWikiPath / maxContextTokens`）。
  - `WorkflowDslV1Schema` 增加可选 `contextPolicy`。
  - `WorkflowRunRecordSchema` 增加可选 `childRunIds`、`contextSnapshotId`、`pinnedData`（仅开发/试跑生效）；`WorkflowStepRunRecordSchema` 增加可选 `childRunId`、`streamPreview`。
- **`teams.ts`**：`TeammateRecordSchema` 增加 `boundPlugins: string[]`（默认 `[]`）。
- **`knowledge-memory.ts`**：
  - 新增 `WikiRevisionRecordSchema`、`WikiDiffLineSchema`、`WikiDiffResultSchema`、`ContextSnapshotRecordSchema`、`ContextSnapshotDiffSchema`、`ProjectContextLocateHitSchema`、`ProjectContextLocateResultSchema`。
- **`state-machines/workflow-guards.ts`**：
  - 纯函数 `detectSubWorkflowCycle`（检查 `sub_workflow` 引用环与最大嵌套深度 ≤ 3）；
  - 纯函数 `computeAutoLayoutPositions`（按拓扑分层为画布节点自动排版）；
  - 纯函数 `computeLineDiff`（轻量确定性行级 Diff，供 Wiki 版本与审批 Diff 共用）；
  - 纯函数 `mergeCapabilityOverlay`（确定性合并 `Teammate` 底座与节点增量层）。

### 2.2 `services/workflow-orchestrator`（B2.6-A / B2.6-B）
- **非阻塞流式启动**：`startRun` / `startTestRun` 支持 `async: true` 立即返回 `running` 状态 `WorkflowRunDetail`，后台执行并经 `onRunStreamEvent` 推送 `workflow.run.updated`、`workflow.step.updated`（含实时节点流式输出片段与工具状态）与 `workflow.human_gate.waiting`；`cancelRun` 支持随时安全中止。
- **单步调试与 Pin Mock**：新增 `runSingleNode` RPC（接受节点 ID、可选 `pinnedOutputs` Mock 上游数据与草稿 DSL，仅执行该节点并返回真实输出与费用，不触发上下游）。
- **`sub_workflow` 子流程执行**：
  - 校验深度与循环引用，支持固定版本或 `latest_published`；
  - 共享/隔离工作区策略、共享父 `rootRunId` 与剩余微美元预算、汇总子 Run `spentMicros`；
  - 子流程卡在 `human_gate` 时父 Step 置 `waiting_human`（记 `childRunId`），当子 Run 经 `resolveHumanGate` 完成后自动回调恢复父 Run 继续执行。
- **审批证据聚合**：新增 `getGateReviewContext`（或在 `getRun` / `solo-daemon` 组合接口提供）：为 `human_gate` 节点汇总当前工作区 Git Diff、本轮预览沙箱 URL、关联 `asset://` 产物与本轮改动的 Wiki Revision Diff。
- **SOP 级与节点级上下文装配**：执行 `teammate_agent` 节点时，按 `contextPolicy`（`pin_on_run_start` 快照）+ 节点 `contextConfig`（必读 Wiki 页、上游 `summary_and_assets` 精简注入、上次打回教训注入）组装干净上下文，结束后自动写回指定 Wiki 路径并在完成时落盘 `ContextSnapshot`。

### 2.3 `services/knowledge-memory`（B2.6-C）
- 新增表 `km_wiki_revisions` 与 `km_context_snapshots`（同事务原子写入，零跨服务事务）。
- 新增 RPC：`wikiHistory`、`wikiReadVersion`、`wikiDiff`、`wikiRevert`、`contextSnapshotCreate`、`contextSnapshotList`、`contextSnapshotGet`、`contextSnapshotDiff`、`projectContextLocate`。
- 升级 `wikiGetPromptIndex` 为带分类/版本/标签/最近关联 Run 的 L0 路由图（严格 ≤ 3KB）。
- `buildPromptEcosystemAppendix` 支持接受节点 `capabilityOverlay`（合并后的 `effectiveSkills / effectiveMcpTools / effectivePlugins`）与 `pinnedWikiSnapshotId`。

### 2.4 `apps/solo-daemon`（B2.6-A / B2.6-B / B2.6-C 装配）
- 在 `session-runtime` / `solo-daemon` 透传节点级 `capabilityOverlay` 与 `contextConfig` 到 Pi Bridge，让 `extraSkills / extraMcpTools / extraPlugins` 在首次与返工续接回合均严格生效。
- 接实 [app-sandbox-server.ts](../../apps/solo-daemon/src/app-sandbox-server.ts) 中 `kb/search`、`workflow/run`、`mcp/call` 三个托管应用能力槽，消除早期 `shortcut:` 占位。
- Flow Copilot 新增工具：`copilot_list_workflows`（子流程 Reuse-First）、`copilot_list_capabilities`（查真实可用 Skills / MCP / Hosted Apps 供精准挂载）。
- Pi Bridge 新增工具：`project_context_locate`、`wiki_history`、`wiki_diff`、`wiki_read`（支持可选 `version` 参数）。

### 2.5 `packages/ui-workflow` + `packages/design-system`（企业级 UX 精修）
- **画布顶栏瘦身**：主顶栏只保留「SOP 选择/名称 + 版本徽章、运行入参/Pin 弹层、自动排版、YAML 切换、编排助手、试跑/停止、存草稿、发布」清晰分组，彻底消除 11 控件拥挤。
- **画布内联执行追踪 + 实时节点抽屉**：
  - 点击「试跑测试」立即进入运行态，画布节点实时显示运行中/通过/审批中/失败状态、耗时（`tabular-nums`）、花费与能力叠加徽章（如 `+2 Skills · +1 MCP`）；
  - 节点底部/属性面板内置「仅测此步」与「Pin 冻结输出」；
  - 选中节点/停在审批时，右侧抽屉直接显示实时输出、**同屏审批证据（Git Diff + Preview 沙箱 + Wiki Diff）**与一键通过/打回；
  - 选中连线直接编辑条件（如 `status == 'succeeded'`、`output.exitCode == 0`、`loop:rework`）。
- **子流程体验**：左侧栏新增「已发布 SOP（可作子流程复用）」与搜索框（取消 `.slice(0, 12)` 硬截断）；双击 `sub_workflow` 节点进入面包屑预览（`主流程 > 子流程`）。
- **可视化能力多选器 + `{{` / `@` 变量选择器**：
  - 节点属性与伙伴页均采用真实 Skills / MCP / Hosted Apps 芯片多选器，支持「回写伙伴 / 另存为新伙伴」；
  - Prompt 输入框内置 `{{` / `@` 快捷变量插入器（`inputs.*` / 上游节点输出 / `wiki/*` / `asset://*`）；
  - Copilot 面板支持「针对当前选中节点对话」并在画布高亮本次变更节点。
- **Wiki 版本历史 / Diff / 快照与统一检索视图**：在「项目知识库 (LLM Wiki)」中集成统一快速定位搜索栏（Wiki + Raw + Run + 历史）、页面版本历史与双栏/统一 Diff 对比、一键回滚、项目上下文里程碑快照列表与对比。
- **主聊天框 `@sop-slug` 轻入口**：在会话工作台输入框支持 `@sop-slug` 快速触发当前项目 SOP。

---

## 3. 验收标准（DoD）

1. `packages/state-machines`、`services/workflow-orchestrator`、`services/knowledge-memory`、`apps/solo-daemon`、`packages/ui-workflow` 均补充确定性自动化单测（含子流程嵌套深度 ≤ 3 / 环检测 / 审批穿透 / 单步 Pin Mock / 能力 Overlay 合并 / Wiki 版本 Diff 回滚 / Run 快照锁版 / `project_context_locate` / 微应用三槽连通）。
2. 全量门禁全绿：`pnpm check:arch`、`pnpm check:licenses`、`pnpm typecheck`、`pnpm test`、`apps/web` 生产构建。
3. 真浏览器实测覆盖：Light/Dark 双主题检查、画布无拥挤溢出、流式试跑内联追踪、同屏审批证据、`sub_workflow` 下钻、节点能力可视化多选与 `{{` 变量插入、Wiki 版本 Diff 与回滚、0 Console Error、内存平稳。
