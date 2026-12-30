# Stage B2.7 — 项目全链路闭环、6 层 Project LLM Wiki 与跨项目上下文编排计划

> **文档版本**：`v1.0` · **日期**：`2026-12-30` · **前置基线**：Stage B2.6（`aeadd2f` / `fcca4ae`）与一级菜单拆分（`伙伴` / `流程` / `定时任务` / `设置`）  
> **目标**：把「新建项目 → 对话 `@流程/@伙伴` → 6 层项目 LLM Wiki 沉淀 → 独立 ID SOP 绑定与多模态编排助手 → 伙伴复用/缺失引导创建 → 节点 Skills/MCP/跨项目知识库微调 → 本机/云端多租户 & 后期热配 GitLab → 信息台节点完成度与审批提醒 → 结项快照与一键归档」串成完整、零断点的端到端产品闭环。

---

## 1. 6 层 Project LLM Wiki 架构规范（L0–L5）

新建项目自动初始化以下 6 层目录骨架（仍落在现有 `km_wiki_pages` / `km_wiki_revisions` / `km_project_assets` / `km_context_snapshots` / `km_wiki_logs` 表，零额外表膨胀）：

| 层级 | 规范路径前缀 | 核心定位 | 读写与注入规则 |
| --- | --- | --- | --- |
| **L0 · 索引地图层** | `wiki/index.md`、`wiki/overview.md` | 项目宪法、目标范围、分层目录导航与 `[[双链]]` 入口 | 自动注入项目全部会话与 SOP 节点（≤ 4KB 预算），Agent 按地图按需下钻 |
| **L1 · 原始资产层** | `raw/`（`asset://<projectId>/<assetId>`） | 原型图、需求截图、PRD、设计稿、日志样本、测试产物 | 内容寻址（SHA-256）只追加不可篡改；Wiki 通过 `asset://` 引用，不覆写原件 |
| **L2 · 领域规格层** | `wiki/specs/*`、`wiki/architecture/*`、`wiki/decisions/*` | 需求拆解、架构方案、API/数据契约、ADR 决策 | 版本化修订、逐行 Diff、回滚、断链 Lint；按节点 `readWikiPaths` / `writeWikiPath` 精准路由 |
| **L3 · 编排与经验层** | `wiki/workflows/*`、`wiki/teammates/*`、`wiki/lessons/*` | 绑定 SOP 说明（映射独立 `wf_*` ID）、伙伴边界约定、**审批打回返工教训** | 人工打回（`reject_to_node`）自动沉淀到 `wiki/lessons/`，下次执行自动注入防重犯 |
| **L4 · 对话与轨迹层** | `wiki/sessions/*`、`wiki/runs/*`、`wiki/log.md` | 会话 Work Ledger 结论、SOP Run 里程碑摘要、伙伴/用户操作账本 | 逐 token 聊天留在 `sr_events` 不污染正文；节点/Run 完成、会话压缩与审批裁决自动蒸馏写入本层 |
| **L5 · 快照归档层** | `snapshots/`（`km_context_snapshots`）+ `wiki/archive/*` | 不可变里程碑快照（锁定各页版本号 + `gitHeadSha` + 资产清单）与结项归档报告 | SOP 交付或任务/项目归档时固化；支持任意历史点回溯、跨快照 Diff 与跨项目只读引用 |

### 跨项目知识库只读引用（`externalWikiRefs`）
- 契约新增 `ExternalWikiRefSchema`：`{ projectId, paths: string[], snapshotId?: string, label?: string }`。
- 挂载位置：`WorkflowNodeContextConfig.externalWikiRefs`（节点级）与 `TeammateRecord.externalWikiRefs`（伙伴级）。
- 安全红线（`SEC-08`）：跨项目加载严格只读（禁止写入外部项目 Wiki），注入 Prompt 时强制包裹 `<external_project_wiki project="..." path="..." version="..." readonly="true">...</external_project_wiki>`；多租户阶段直接沿用 `workspaceId / orgId` 鉴权。

---

## 2. 分阶段执行拆解（B2.7-1 ~ B2.7-5）

### B2.7-0 · 一级菜单拆分与模型供应商设置收口（前置清理）
- 修复 `SettingsView.tsx` 类型检查问题，全量验证 `伙伴` / `流程` / `定时任务` / `应用托管` 独立一级菜单、`WorkflowWorkbench` 列表→Canvas 两级切换与模型供应商设置，合入 `module/workflow/main` 与 `cindy/lively-lovelace`。

### B2.7-1 · 6 层 Project LLM Wiki 骨架、自动蒸馏沉淀与跨项目只读引用
1. **契约（`packages/contracts`）**：
   - `knowledge-memory.ts`：新增 `WikiLayerId`（`L0_index | L1_raw | L2_domain | L3_orchestration | L4_activity | L5_archive`）、`classifyWikiPathLayer()` 辅助规则、`ExternalWikiRefSchema`。
   - `workflow.ts` & `teams.ts`：在 `WorkflowNodeContextConfigSchema` 与 `TeammateRecordSchema` 新增 `externalWikiRefs`。
2. **知识库服务（`services/knowledge-memory`）**：
   - `wikiEnsureIndex` 自动补建 L0–L5 初始骨架（`wiki/index.md`、`wiki/overview.md`、`wiki/specs/requirements.md`、`wiki/workflows/bindings.md`、`wiki/lessons/rework-log.md`），幂等不覆写已有内容。
   - 新增 `wikiReadCrossProject`（严格校验同租户/工作区，支持指定 `snapshotId` 锁版读取与字节预算截断，返回包裹 `<external_project_wiki ... readonly="true">` 块）。
   - 新增 `wikiArchiveProject`：自动生成 `wiki/archive/archive-<date>.md` 汇总报告（关联近期 SOP 运行、变更页与静态资产）+ 创建不可变 L5 `ContextSnapshot`。
3. **自动蒸馏回写（`apps/solo-daemon` & `services/workflow-orchestrator`）**：
   - SOP Run 终态（完成/失败）自动蒸馏摘要至 `wiki/runs/<runId>.md`；
   - 人工审批打回（`reject_to_node`）自动追加返工教训至 `wiki/lessons/rework-log.md`；
   - 节点执行时自动解析并只读注入节点/伙伴配置的 `externalWikiRefs`。
4. **前端 Wiki 分层视图（`apps/web/src/components/ProjectWikiPanel.tsx`）**：
   - 左侧页面树按 **L0 索引 / L2 领域规格 / L3 编排经验 / L4 对话轨迹 / L5 归档** 折叠分组展示，清晰区分 L1 原始资产区与快照区。

### B2.7-2 · 项目 ↔ SOP 独立 ID 多对多绑定 & 项目后期热配 GitLab/运行位置
1. **契约与表结构**：
   - `services/workflow-orchestrator` 新增表 `wf_project_bindings (id, workspace_id, project_id, workflow_id, workflow_slug, pinned_version, is_default, created_at_ms)`，支持一个项目关联多条外部/已有 SOP（保留独立 `wf_*` ID），也支持一键派生项目副本或解绑。
   - 新增 RPC：`workflow-orchestrator.bindWorkflowToProject` / `unbindWorkflowFromProject` / `listProjectWorkflowBindings`（`listWorkflows({ projectId })` 同时合并项目归属与绑定列表，并标记 `bindingKind: 'owned' | 'bound' | 'global'`）。
   - `services/workspace-node` 扩展 `updateProject` 支持后期热补配/更新 `repoUrl`、`defaultBranch`、`deploymentTarget`（`local | cloud_ready`）、`defaultDriver`（`local_worktree | docker_sandbox | cloud_runner | ssh`）、`sourceKind`；同步将绑定关系更新摘要写入 `wiki/workflows/bindings.md`。

### B2.7-3 · 对话优先「新建项目」、底部「本机/远端」切换与统一 `@` 提及
1. **直进对话式「新建项目」**：
   - 点击左侧 `+ 新建项目` 直接进入「新建项目对话态」（轻内联项目名/目录栏 + 底部右侧**「本机 / 远端」**运行位置切换器），无需两步弹窗拦截即可直接发消息创建项目、初始化 6 层 Wiki 与项目主控会话；同时保留顶部「项目设置（GitLab / 运行位置 / 绑定流程）」随时后期配置。
2. **统一 `@` 分组提及面板（`packages/ui-session` + `apps/web`）**：
   - 在输入框键入 `@` 时，按分组补全：**`流程 (@slug)`**、**`伙伴 (@slug)`**、**`项目 Wiki (@wiki:path)`**、**`工作区文件 (@path)`**。
   - 发送 `@流程 <描述>` → 在项目主控会话中直接触发绑定/可用 SOP；
   - 发送 `@伙伴 <需求>` → 直接唤起对应伙伴（自动携带其 `systemPrompt / boundSkills / allowedMcpTools / externalWikiRefs`）分析需求或执行任务；
   - 选中 `@wiki:path` → 将该页内容以只读上下文附加至本轮 Prompt。

### B2.7-4 · Flow Copilot 多模态上传图片生成 DAG、缺失伙伴引导创建 & 跨项目知识库选择器
1. **Flow Copilot 真多模态（`packages/ui-workflow` + `apps/solo-daemon`）**：
   - 编排助手输入框支持粘贴/选取原型图、架构图、流程图截图，自动归档至当前项目 `raw/`（L1 原始资产层），并通过 `session-runtime.sendTurn(images)` 透传给多模态模型生成/修改 DAG。
2. **伙伴复用优先 + 缺失伙伴引导确认卡片**：
   - 扩展 `WorkflowDraftProposalSchema` 增加 `missingTeammates: Array<{ slug, displayName, roleCategory, description, systemPrompt, defaultSkills, permissionMode }>`；
   - 当 Copilot 生成 DAG 引用了外部伙伴库尚不存在的角色时，Copilot 卡片高亮展示「复用已有伙伴」与「待新建伙伴草案」，支持用户**改选已有伙伴**或**一键确认创建并绑定节点**。
3. **节点 & 伙伴微调 UI**：
   - 在画布节点属性抽屉与「伙伴」编辑抽屉新增**「跨项目知识库引用（只读）」**选择器：选择其他项目 → 多选其 Wiki 页面（或特定快照）→ 立即生效于该节点/伙伴上下文。

### B2.7-5 · 信息台进度回执、审批提醒与结项一键归档闭环
1. **信息台升级（`apps/web/src/App.tsx`）**：
   - 信息台（Attention Inbox）拆为两栏清晰呈现：**「待我处理（人工审批关卡 + 工具权限 + 异步提问）」**与**「进度与完成回执（运行中/已完成 SOP 节点完成度、耗时/费用、一键跳转主控或审阅）」**。
2. **任务/项目完成一键归档闭环**：
   - 项目/任务归档时触发「归档确认弹窗（可选自动生成 L5 结项 Wiki 总结与不可变快照）」，确认后执行 `knowledge-memory.wikiArchiveProject` + `workspace-node.updateProject({ archivedAtMs })`，归档项目可在「已归档」区只读回看、恢复或被其他项目跨库引用。

---

## 3. 验收标准与机械门禁

- **架构与许可证门禁**：`pnpm check:arch`、`pnpm check:licenses`、`pnpm exec tsc -b`、`pnpm --filter @rakko/web exec tsc --noEmit`、`pnpm --filter @rakko/web build`、`pnpm vitest run` 全绿。
- **核心自动化测试**：
  - `knowledge-memory.test.ts`：覆盖 6 层 Wiki 骨架幂等初始化、跨项目只读引用（含快照锁版 & 跨租户隔离拦截）与 `wikiArchiveProject` 结项快照生成。
  - `workflow-orchestrator.test.ts`：覆盖 `wf_project_bindings` 多对多独立 ID 绑定、跨项目只读 Wiki 上下文注入与打回返工自动写 `wiki/lessons/`。
  - `workspace-node.test.ts`：覆盖项目后期热配置 `repoUrl / defaultBranch / deploymentTarget / defaultDriver`。
  - 真浏览器端到端冒烟验证：验证新项目直进对话 + 底部本机/远端切换 + `@流程/@伙伴` 补全 + Flow Copilot 传图 + 跨项目 Wiki 选页 + 信息台进度回执 + 归档快照。
