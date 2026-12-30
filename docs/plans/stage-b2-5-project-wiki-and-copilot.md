# Stage B2.5 实施方案：项目三要素空间 × Project LLM Wiki × AI/真人统一伙伴 × 画布 Flow Copilot

> 版本：`v1.0` · 日期：`2026-12-29` · 对应 TODO：`B2.5-01 ~ B2.5-04` · 分支：`module/workflow/feature/project-wiki-and-teammate-copilot`  
> 排期位置：紧接 **B2（LoopForge SOP 引擎）** 之后、**B3（轻量 `browser_cdp` + `apps/standalone-shell` 单品真拆）** 之前。

---

## 1. 排期重排说明

| 阶段 | 范围 | 状态 |
| --- | --- | --- |
| **B0 ~ B2** | 项目资产中枢 + Pi Orca 协同 + LoopForge SOP 引擎 + Teammates + Scheduler | ✅ 已完成 |
| **B2.5（当前）** | **项目两步向导 → 项目三要素空间（流程 · 伙伴 · LLM Wiki）→ 画布右侧 Flow Copilot（Reuse-First 复用/新建伙伴 + 草稿试跑验真发布）→ AI/真人双态伙伴与审批节点** | 🔄 执行中 |
| **B3（紧接）** | 轻量 `browser_cdp` 验收驱动（已预备草稿分支 `module/cua/feature/stage-b3-draft`）+ `apps/standalone-shell` 首次单品真拆验收 | ⏳ 下一波 |
| **Stage C / D** | 原生桌面壳 `apps/desktop`（Local ↔ Cloud 切换）→ 云端团队控制面（PG + Better Auth 5 级 RBAC + 真人成员实时审批 + 远端执行节点） | ⏳ 后续 |

**排期理由**：在将 `packages/ui-workflow` 与其它模块装入 `apps/standalone-shell` 做单品真拆（B3-02）前，先完成项目三要素、Project LLM Wiki、伙伴运行期生效与画布右侧 Copilot 闭环，避免单品外壳刚拆完又返工主协议与画布骨架。

---

## 2. 推荐方案定型（三项关键决策）

1. **Project LLM Wiki 托管架构（方案 A）**：以 `services/knowledge-memory`（SQLite + FTS5 + `asset://`）为单一真源，维护 `raw/`（不可变静态资产）+ `wiki/`（`wiki/index.md` 总导航 + 互链 `[[page]]` Markdown 活文档）+ `log.md`（只追加演进日志），同时支持一键导出/镜像到项目 `.rakko/wiki/`（便于 Git 版本化与上云迁移，平时不污染代码工作区 `git status`）。
2. **伙伴作用域与复用策略（Workspace 池 + 项目引用绑定）**：
   - 外边对话或任何项目新建的伙伴统一沉淀至 Workspace 级 `id_teammates` 池（优先复用，不重复造轮子）；
   - 通过 `id_project_teammates` 记录每个项目引入的伙伴清单与项目级覆盖（如本项目 `wikiWritePaths`），项目空间直接聚合展示「本项目伙伴」与「从伙伴池引入」。
   - `Teammate.kind` 统一区分 `'ai'`（绑定模型/Skills/MCP/Worktree/Wiki 写路径，拖入画布为 `teammate_agent` 节点）与 `'human'`（绑定成员角色/邮箱/未来 `userId`，拖入画布为 `human_gate` 审批节点；Solo 下路由至本机 `Attention Inbox` 支持测试代审，Stage D 上云后由宿主按 `actorUserId` 强鉴权路由至真人）。
3. **画布右侧系统应用 Agent（Flow Copilot）与模块解耦**：
   - 复用 `session-runtime` 受管 Pi 运行时（`sessionKind: 'flow_copilot'`），通过宿主鉴权端点 `/api/copilot/*` 按需挂载 5 个编排工具（`copilot_list_teammates`、`copilot_create_teammate`、`copilot_get_workflow_draft`、`copilot_apply_workflow_draft`、`copilot_trigger_test_run`）+ `wiki_*` 工具，强制先查复用已有伙伴，缺失时新建伙伴并绑定当前项目；
   - 前端 `packages/ui-workflow` 不跨包引用 `packages/ui-session`（严守 `SVC-01 / SVC-08`），通过 `WorkflowWorkbenchProps` 注入 `invokeRpc` / `subscribeSession` 渲染轻量自包含 Copilot 对话区。

---

## 3. 分波次交付清单与验收

1. **B2.5-01 · 统一契约（`packages/contracts` + `docs/specs/11`）**：项目模式/云端标记、AI/真人双态伙伴与项目绑定、`Workflow.projectId` / `lastVerifiedRunId` / `contextMode` / `human_gate` 指派、Project LLM Wiki 全部 Schema 与 Port 方法。
2. **B2.5-02 · Project LLM Wiki 与伙伴运行期闭环**：
   - `services/knowledge-memory`：`km_wiki_pages` + `km_wiki_pages_fts` + `km_wiki_logs` + `wiki_*` 全套服务、`[[双链]]` Lint、按伙伴 `wikiWritePaths` 鉴权、导出 `.rakko/wiki/`；
   - `services/identity-team`：AI/真人双态伙伴 CRUD、`searchTeammates`、`bindProjectTeammate / listProjectTeammates / unbindProjectTeammate`；
   - `services/workspace-node`：`wn_projects` 扩展 `preferred_mode / default_workflow_slug / deployment_target`；
   - `services/workflow-orchestrator` + `services/session-runtime` + `apps/solo-daemon`：节点按伙伴完整契约执行（`boundSkills`、`allowedMcpTools`、`worktreeMode`、`dedicatedMemoryScope`、`resume_on_rework`）、Pi `wiki_*` 工具 + `wiki/index.md` 自动注入（≤3KB）、草稿试跑与验真发布、`human_gate` 真人伙伴路由。
3. **B2.5-03 · Flow Copilot 工具链**：`/api/copilot/*` 宿主鉴权端点、Pi `copilot_*` 专用工具、DSL 校验与 WS 实时推送画布更新事件（`workflow.draft.proposed`）。
4. **B2.5-04 · 前端闭环 UI**：
   - 新建项目两步向导（Step 1 命名/Git/本地或云端 → Step 2 选 SOP 编排或 Orca 协同）；
   - 统一「项目空间（Project Space）」四标签聚合（流程 · 伙伴 · 知识库 LLM Wiki · 对话/Orca）；
   - `WorkflowWorkbench` 升级（左侧项目流程与 AI/真人伙伴快速池 + 顶部试跑/验真/保存发布栏 + 右侧 Flow Copilot 对话框 ↔ 节点属性检查器）；
   - Project LLM Wiki 浏览器（`wiki/` 目录树 + `raw/` 静态资源 + `[[双链]]` 跳转 + `log.md` + 一键 Lint + 一键导出 `.rakko/wiki/`）；
   - 外部普通对话一键「沉淀为 AI 伙伴」快捷弹窗。
5. **机械门禁与实测**：`check:arch`、`check:licenses`、`tsc -b`、Vite 生产构建、全量 Vitest（含新增 Wiki/Copilot/双态伙伴/草稿试跑集成测试）与真实浏览器全流程走查。
