# `rakko-mates` 工程执行待办清单（Master TODO）

> **文档版本**：`v3.4` · **更新日期**：`2026-12-31` · **对齐基线**：[architecture.md](./architecture.md)（`v4.4`）+ [ADR-0002](./adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) + [ADR-0003](./adr/0003-stage-b-project-hub-orca-pi-first-and-loopforge.md) + [ADR-0004](./adr/0004-electron-thin-desktop-shell-and-bridge.md) + `specs/01..12`  
> **v3.4 修订说明**：完成 **Stage B3**（`B3-01` 轻量 `browser_cdp` 验收驱动与第 9 个自治服务 `services/cua-sandbox`、`B3-02` `apps/standalone-shell` 首次三单品真拆打包与 `[UX-08]` 守卫），至此 Stage A / B / C 与 Wave 1–2 全部收口，下一步进入 Stage D（云端团队分布式与重型扩展）。

---

## Phase 0 · 前置技术核实 Spike

> 阶段性实测记录见 [spike-report-2026-12-20.md](./verification/spike-report-2026-12-20.md) 与 [dependency-audit-2026-12-20.md](./verification/dependency-audit-2026-12-20.md)。

- [x] **S1 · Pi RPC 跨平台冒烟** *(Windows 11 实测通过；WSL2 后续补测)*：`@earendil-works/pi-coding-agent@1.10.0` 严格 LF JSONL、`prompt → steer → abort → agent_settled` 与 `stdin EOF` 退出
- [x] **S2 · Pi 自建权限门禁验证** *(实测通过)*：`rakko-pi-bridge` `tool_call` 拦截并返回 `{ block: true, reason }`
- [x] **S3 · Pi 指向本地代理验证** *(实测通过)*：`pi.registerProvider()` 零真实 Key 透传 + 代理截获用量
- [x] **S7 · Better Auth + SQLite 实测** *(实测通过)*：`better-auth@1.7.31` 直连 `node:sqlite`，0 AGPL/GPL
- [ ] **S4 · Bifrost 单实例治理实测** *(Stage D 前置)*：虚拟 Key、预算超额返回及重启重放策略
- [ ] **S5 · Windows 本机 `cua-driver` 实测** *(Stage D 前置 · 禁装 AGPL `cua-perception`)*：MIT `cua-driver mcp` 截图与点击边界
- [ ] **S6 · Docker `trycua/cua-xfce` 沙箱实测** *(Stage D 前置)*：noVNC（6901）与 `cua-spacesd` / 容器内 `cua-driver mcp` 路径
- [ ] **S8 · 现成 Dify 接口实测** *(Stage D 可选扩展前置)*：Dify `/v1/workflows/run` 与 `/v1/chat-messages` SSE、文件上传与用量回流

---

## 已完成基线（M0 + M1 + Module 1/2 + Cindy UI 刷新）

- [x] **GOV-01 · 工程协作宪法与视觉宪法**：落地 [AGENTS.md](../AGENTS.md) 与 [DESIGN.md](./design-rules/DESIGN.md)
- [x] **UI-P0 · Cindy 风格交互原型与双主题 UI 重构**：完成 OpenDesign 原型、双主题语义 Token、Size Token 对齐、`TurnScrubber` 与 `HostedAppSidePanelRunner`
- [x] **M0-01 ~ M0-07 · Monorepo 底座与机械门禁**：pnpm 工作区、受管 Pi 运行时（`ADR-0001`）、`check:arch` / `check:licenses`、`packages/{contracts,service-kit,state-machines,design-system,ui-host-sdk}`、`apps/solo-daemon`（SQLite WAL + WS `afterSeq`）与 `apps/web`
- [x] **M1-01 ~ M1-03 · 核心基础服务（`module/core-infra/main`）**：`identity-team`（Solo + AES-256-GCM + 审计）、Solo 回环防线（`SEC-01`）、`model-gateway`（`sessionToken` + 三协议桥接 + 降级链 + 微美元原子账本 `SVC-07`）
- [x] **M1-04 ~ M1-06 + M3-03 · 会话执行基座（`module/session/main`）**：`workspace-node`（本机 Worktree/Diff/Revert/ConPTY + Job Object）、`session-runtime`（Pi RPC + `rakko-pi-bridge` + `FakeHarnessAdapter` + 多 Harness/Handover）、`packages/ui-session`
- [x] **M4-03 · 应用托管与 App Spaces（`module/app-hosting/main`）**：`services/app-hosting` + `packages/app-sdk` + `packages/ui-app-hosting`（`.rakko` 包/不可变 SemVer/通道回滚/8 维权限复审/隔离 Origin `3742` + `/_rakko/bridge.js`/四层隔离存储/分享 URL/App Spaces + GitHub·GitLab 实时同步 + Pi `rakko_app_forge` 工具）

---

## Stage A · 企业级 Pi 内核 + 双模工作区 + Module 2 收口 + 轻量生态核 *(已完成)*

> 目标：在不动摇单体零运维体验的前提下，修完所有 P0 真断点、定型「本地 Worktree × 云端容器沙箱」双模工作区、拉齐 Pi 会话深度控制力，并前置 External MCP / Skills / 长期记忆，把产品做到日常可重度使用的企业级桌面 Agent 水准。

### A1 · 双模工作区底座（本地目录 × 云端 Git 容器沙箱）
- [x] **A1-01 · 双模工作区契约与数据模型**：升级 `@rakko/contracts`、`wn_projects`、`wn_worktrees` 与 `sr_sessions`，正式区分项目来源（`sourceKind: 'local_dir' | 'git_repo'`、关联 Git 仓库 URL/分支/Provider）与执行落点（`nodeId` + `workspaceDriver: 'local_worktree' | 'docker_sandbox' | 'cloud_runner' | 'ssh'`）（参考方案 08、11）
- [x] **A1-02 · 统一 `WorkspaceDriver` 抽象与双驱动实现**：将 `workspace-node` 的目录浏览、读文件、Diff、Revert、Worktree 与 PTY 统一收口到 `WorkspaceDriver`；实现 `LocalWorktreeDriver`（默认）与 `DockerSandboxDriver`（检测 Docker 可用性、拉仓/挂载隔离运行与清理），接入 `GIT_ASKPASS` 防钓鱼校验与**沙箱内外分层审批**
- [x] **A1-03 · 双模工作区选取 UI**：升级「添加项目」弹窗为双 Tab（「本地工作区」与「云端 Git 仓库工作区」），并在输入框底部胶囊栏清晰展示/切换当前执行驱动（`本机目录` / `本机 Worktree` / `容器沙箱`）

### A2 · P0 真断点全面修补（Module 1 & Module 2 收口）
- [x] **A2-01 · 真多模态读图全链路**：打通前端粘贴/拖图 → `SessionRuntimePort.sendTurn(images)` → `PiAdapter` RPC `images` → `model-gateway/protocol-bridge` 三协议多模态消息块保留 + 透传动态 `maxTokens` / `reasoningEffort`（**RT-04**）
- [x] **A2-02 · `ask_user_question_async` 接通 Pi 工具链**：在 `rakko-pi-bridge` 正式注册 `ask_user_question_async` 工具与 `solo-daemon` 宿主端点，落库并推送前端异步提问栏，回答后回写结果唤醒/继续 Pi
- [x] **A2-03 · Pi 运行时可靠性补全**：修复 `PiRuntimeVersionManager` 脱离 `process.cwd()` 写死的路径解析（按模块根目录/配置解析）；自动读取项目 `AGENTS.md` / `systemAppendix` 注入 Pi；持久化 `sr_approvals` 与补全 6 步启动/崩溃对账（**RT-01、RT-02、SEC-03**）
- [x] **A2-04 · Module 2 闭环收口**：Pi 调 `app_pack_draft` 时在聊天气泡自动渲染结构化「应用预览卡 + 一键右侧沙箱打开」；为 `@rakko/app-sdk` 与 `app-sandbox-server` 补齐 `rakko.ai.stream` SSE 流式接口与独立分享态内置访客 BYOK 弹窗（**APP-06、APP-10**）

### A3 · Pi 深度控制力与日常体验（对标 Cindy）
- [x] **A3-01 · Auto-Compaction 自动压缩与工作台账**：Token 逼近上下文阈值时自动触发压缩，并提取结构化工作台账（修改文件、执行命令、结论）持久化注入新上下文
- [x] **A3-02 · 运行中消息排队队列（Turn Queue + Steer 分流）**：会话运行中支持连续输入补充指令，自由选择「立即插话（Steer）」或「入队等当前轮结束自动发」，支持查看/改写/取消排队项
- [x] **A3-03 · 历史轮次 Edit/Rewind 与 Git Checkpoint 回滚**：支持按轮次打轻量化代码快照并一键回滚对话 + 工作区文件
- [x] **A3-04 · 检索、Markdown 增强与运维 CLI（原 `M2-04`）**：`sr_session_events` FTS5 全局搜索、Markdown 代码高亮/表格/一键复制、以及 `rakko backup`（`VACUUM INTO`）/ `rakko restore` / `rakko doctor --bundle`（**SEC-05**）

### A4 · 轻量 Agent 生态核（`services/knowledge-memory` 首期）
- [x] **A4-01 · 跨引擎长期记忆（User / Project Memory）**：Markdown 分片 + FTS5 检索 + 主仓 `git-common-dir` 归并 + 12KB 硬上限 + 预置 `orcaRole === 'worker'` 硬只读拦截（**CT-10、KM-01、KM-02**）
- [x] **A4-02 · Skills（`SKILL.md`）渐进披露与项目信任门禁**：按需目录匹配加载，陌生仓库提示确认（**KM-04**）
- [x] **A4-03 · External MCP Gateway（渐进式工具发现 + 防投毒）**：外部 MCP 服务器登记、凭据隔离、轻量 Roster → 按需查 Schema → 调用、工具描述 SHA-256 指纹防漂移投毒（**KM-05**）

---

## Stage B · 项目资产中枢 + Pi Orca 协同 + LoopForge 式自有 SOP 编排 *(已完成)*

> 目标：按 [ADR-0003](./adr/0003-stage-b-project-hub-orca-pi-first-and-loopforge.md) 先补齐项目级上下文/产物/轻量知识库底座，再用 Cindy 对齐版 Pi Orca 跑通多 Agent 协同，紧接着落地 LoopForge 式确定性 SOP 编排、轻量视觉验收与 `standalone-shell` 首次真拆单品打包验真。

### B0 · 轻量项目资产中枢（上下文档案 + 静态资源/产物 + 轻量 FTS5 知识库）
- [x] **B0-01 · 项目资产与轻量 KB 契约**：扩展 `@rakko/contracts`（`ast_` / `ctx_` 前缀、`asset://<projectId>/<assetId>` 统一引用、`owner_kind: 'project' | 'workspace' | 'hosted_app' | 'teammate'`、轻量 KB 与项目上下文档案 Schema）及 `KnowledgeMemoryPort`
- [x] **B0-02 · 项目资产库与轻量 FTS5 知识库（`services/knowledge-memory`）**：SHA-256 内容寻址去重资产表（`km_project_assets`）；Markdown/文本/代码结构感知切片 + 事务级热更新零空窗（`km_knowledge_bases / km_kb_documents / km_kb_chunks`）+ 召回强制包裹 `<retrieved_document trusted="false">`（**KM-03、SEC-08**）
- [x] **B0-03 · 项目上下文时间线与异步归档**：新增 `km_project_context_entries`，通过 `EventBus` 订阅 `session.turn.settled` 异步归档会话 `WorkLedger` 与结论摘要，支持跨会话检索与按需引用（零跨服务大事务）
- [x] **B0-04 · Pi 工具链与容器桥打通**：在 `rakko-pi-bridge` 与 `solo-daemon` 挂载 `kb_search`、`project_asset_list/read/put`、`project_context_list`（兼容本机与 Docker 沙箱），并向 `systemAppendix` 注入轻量项目资产概况
- [x] **B0-05 · 前端项目资产视图**：在 `EcosystemPanel` 增设「项目资产」子页（文件上传与静态资源列表/`asset://` 复制、轻量 KB 检索与版本热更新、项目会话上下文时间线）

### B1 · Cindy 对齐版 Orca 多 Agent 协同（Pi 优先）
- [x] **B1-01 · `services/orca-coordinator` 核心引擎（Cindy 对齐子集）**：连接级 `mcp_binding_token` 宿主鉴权与双侧 MCP（Lead：`start_team / create_workers / list_workers / send_to_worker / interrupt_worker / 队列原子操作含 hold & release / switch_focus / set_worker_runtime / idle_worker / archive_worker / end_team / wait_for_batch / read_report / save_team CRUD`；Worker：`send_to_lead` + 长期记忆只读防线，**CT-01 ~ CT-06、CT-08 ~ CT-10、SVC-06**）；先以 Pi Lead + Pi Workers 跑通，Task Board DAG / 多人 Control Lease 视实战按需追加
- [x] **B1-02 · `packages/ui-orca` 与全局 `Attention Inbox`**：Cindy 式 `OrcaSplitView` 分屏、Worker 队列编辑/hold/Steer、Worktree Diff 批注合流、全局顶部铃铛待办聚合（**UX-02、UX-03**）

### B2 · LoopForge 风格自有 SOP 编排引擎（`services/workflow-orchestrator`）
- [x] **B2-01 · `RakkoNativeEngine` 核心引擎（原 `M3-01`）**：
  - 7 类节点执行器（`teammate_agent` / `orca_team` / `deterministic(shell/script/http/mcp/git)` / `control` / `human_gate` / `cua_action` / 预留 `dify_app` 槽）、不可变 Run Snapshot、Checkpoint 断点续跑、重试/超时/错误路由（**WT-01 ~ WT-03**）
  - **LoopForge 核心机制**：基于 B0 `asset://` 传递节点上下游产物、确定性 Script/Test 节点退出码卡关、`human_gate` 打回指定上游节点返工（`reject_to_node` 保留工作区）、取消后单分支重跑恢复兄弟分支、Preview 产物提取并直通 Module 2 沙箱展示、对话按 `workspaceRunId` 借用/接管运行中工作区
  - **Replay-from-Node**（上游 Checkpoint `$0` 复用分支重跑，**WT-04**）与 Workflow ↔ Orca 双向嵌套深度（≤3）/预算熔断护栏（**WT-05**）
- [x] **B2-02 · AI 数字团队资产化（原 `M3-02`）**：`Teammate` 与 `TeamBlueprint` 版本化 CRUD、模型降级链、工具最小权限白名单、一键拉起班底
- [x] **B2-03 · 后台定时调度与触发器（`knowledge-memory` Scheduler）**：Cron / Interval / Webhook HMAC / Event + `fire_key` 幂等 + 防重入与并发吞吐上限（**KM-06、KM-07**）
- [x] **B2-04 · `packages/ui-workflow` 编排与运行工作台**：React Flow 画布 ↔ YAML 双向无损编辑器（**UX-04**）、Human Gate 审阅/打回卡片、Replay 对比视图、Teammates / Blueprints 与定时调度页

### B2.5 · 项目三要素空间 × Project LLM Wiki × 伙伴即节点 × 画布编排助手
> 详见 [docs/plans/stage-b2-5-project-wiki-and-copilot.md](./plans/stage-b2-5-project-wiki-and-copilot.md)。
- [x] **B2.5-01 · 统一项目/伙伴/SOP/Wiki 契约**：`Project` 扩展默认入口模式（`workflow / orca / chat`）与上云预留标记；`Teammate` 统一 `kind: 'ai' | 'human'` 与 `wikiWritePaths` / 项目伙伴绑定；`Workflow` 归属 `projectId` 与验真试跑标记（`lastVerifiedRunId`）；`human_gate` 支持指派真人伙伴；`KnowledgeMemoryPort` 增补 Project LLM Wiki 契约
- [x] **B2.5-02 · Project LLM Wiki 与伙伴运行期闭环**：`services/knowledge-memory` 落地 `raw/`（`asset://`）+ `wiki/`（`index.md` + `[[双链]]` + FTS5 + 伙伴写路径校验 + 一键导出 `.rakko/wiki/`）+ `log.md` + `wiki_lint`；`runAgentNode` 全量生效 `boundSkills / allowedMcpTools / worktreeMode / dedicatedMemoryScope / resume_on_rework`；Pi 工具链挂载 `wiki_read/write/search/lint` 并自动注入 ≤3KB `wiki/index.md`
- [x] **B2.5-03 · 画布右侧「编排助手（Flow Copilot）」后端工具链**：受管 Pi 会话按需挂载 `copilot_list_teammates / copilot_create_teammate / copilot_get_workflow_draft / copilot_apply_workflow_draft / copilot_trigger_test_run`（强制 Reuse-First 优先复用已有伙伴，缺失新建）；支持草稿试跑与验真发布
- [x] **B2.5-04 · 项目向导、三要素空间与画布 Copilot UI**：两步新建项目向导（命名/Git/本地或云端 → 选 Orca 或 SOP 编排）；统一「项目空间（流程 · 伙伴 · 知识库 LLM Wiki · 对话/Orca）」；画布左侧伙伴池 + 顶部试跑验真栏 + 右侧 Flow Copilot 对话框；外部对话一键沉淀为伙伴；项目可移植包导出（为 Stage C/D 平滑上云铺路）

### B2.6 · 企业级 SOP 深度编排、节点能力叠加与版本化上下文工程
> 详见 [docs/plans/stage-b2-6-sop-orchestration-and-context-engineering.md](./plans/stage-b2-6-sop-orchestration-and-context-engineering.md)。
- [x] **B2.6-A · 非阻塞流式运行、子流程复用与审批证据闭环**：新增 `sub_workflow` 子流程节点（环检测/深度 ≤ 3/预算归集/审批穿透/双击面包屑下钻）；非阻塞试跑与画布内联状态追踪；`human_gate` 同屏内嵌代码 Git Diff / Preview 沙箱 / Wiki Diff；单节点独立调试 + Pin Mock 上游数据；画布顶栏瘦身、连线点击配条件与一键自动排版
- [x] **B2.6-B · 节点能力 Overlay、`{{`/`@` 变量选择器与微应用桥接补齐**：节点级 `capabilityOverlay`（可视化多选叠加 Skills / External MCP / Hosted Apps Plugins，运行期含返工续接生效，支持回写伙伴或另存新伙伴）；接实 `app-sandbox-server` 中 `kb/search`、`workflow/run`、`mcp/call` 三个槽位；Prompt `{{` / `@` 智能变量选择器；Copilot 新增子流程/能力发现、选中节点定向改图与变更高亮
- [x] **B2.6-C · 版本化项目上下文工程（L0/L1/L2）**：`km_wiki_revisions` 页级不可变快照（Diff + 一键回滚）+ `km_context_snapshots` Run/项目里程碑（支持 `pin_on_run_start` 锁版）；L0 路由索引升级 + 统一跨源定位 `project_context_locate` + `wiki_history/diff/read(version)`；SOP/节点级上下文策略配置 UI 与主聊天框 `@sop-slug` 轻触发入口

### B2.7 · 项目全链路闭环、Project LLM Wiki 与跨项目上下文编排
> 详见 [docs/plans/stage-b2-7-project-lifecycle-and-layered-wiki.md](./plans/stage-b2-7-project-lifecycle-and-layered-wiki.md)。
- [x] **B2.7-0 · 一级菜单独立拆分与设置收口**：`伙伴` / `流程`（列表 CRUD → 全宽 Canvas，关闭全局右侧栏） / `定时任务` 独立为与应用托管同级的一级菜单；落地模型供应商设置视图与全量门禁验真
- [x] **B2.7-1 · 6 层 Project LLM Wiki（L0–L5）与跨项目只读引用**：初始化 L0 索引地图 / L1 `raw/` 原始资产 / L2 领域规格 / L3 编排经验 / L4 对话轨迹 / L5 快照归档六层骨架；SOP 完成与审批打回自动蒸馏沉淀；支持节点/伙伴通过 `externalWikiRefs` 只读挂载其他项目知识库（`SEC-08` 标签隔离）
- [x] **B2.7-2 · 项目 ↔ SOP 独立 ID 多对多绑定与后期热配 GitLab**：新增 `wf_project_bindings` 关联表（复用已有流程独立 `wf_*` ID 或新建/派生项目副本）；项目支持后期随时补配/修改 GitLab 仓库、分支与运行落点（本机 / 云端多租户）
- [x] **B2.7-3 · 对话优先「新建项目」、底部「本机/远端」切换与统一 `@` 提及**：点「新建项目」直接进入项目对话页，底部右侧切换本机/远端运行位置；输入框 `@` 分组补全 `@流程` / `@伙伴` / `@项目Wiki` / `@文件`，支持 `@伙伴` 直接介入分析需求或 `@流程` 触发执行
- [x] **B2.7-4 · Flow Copilot 多模态传图编排、缺失伙伴引导创建与跨项目知识库选择器**：编排助手支持上传/粘贴图片（同步归档 L1 `raw/`）生成 DAG；外部伙伴缺失时展示结构化草案卡引导一键新建或改选已有伙伴；画布节点与伙伴属性抽屉支持跨项目选页微调
- [x] **B2.7-5 · 信息台节点完成度回执、审批提醒与结项一键归档**：信息台聚合 SOP 节点完成度进度回执与人工审批提醒；任务/项目完成归档前自动生成 L5 归档总结与不可变 Context Snapshot

### B2.8 · 主流 3 层 LLM Wiki 对齐、`Ingest/Query/Lint` 与独立「知识库」一级菜单 *(已完成)*
> 详见 [docs/plans/stage-b2-8-mainstream-llm-wiki-and-knowledge-hub.md](./plans/stage-b2-8-mainstream-llm-wiki-and-knowledge-hub.md)。
- [x] **B2.8-1 · 回归主流 3 层 LLM Wiki 与 `raw/` 原始上下文留存**：统一为 `SCHEMA.md` + `raw/`（不可变原典、LLM 硬只读）+ `wiki/`（`index.md` / `log.md` / `sources/` / `concepts/` / `entities/` / `outputs/`）；对话与 SOP 完整原文自动归档 `raw/`
- [x] **B2.8-2 · 标准 `Ingest / Query / Lint` 闭环**：落地 `wikiIngestRaw`（编译 `raw/` 原典为 `wiki/sources/*.md` 并同步更新 `index.md` 与 `log.md`，支持 `fast` 模型与确定性降级）、`Query` 默认注入 `SCHEMA.md` + `index.md` 按需下钻原文、`Lint` 标出未编译 `raw/` 与跨项目全局搜索
- [x] **B2.8-3 · 独立一级菜单「知识库」（全局跨项目上下文中心）**：新增同级一级菜单「知识库」（全宽无右侧栏），统一浏览活跃/已归档项目与跨项目全局检索，支持一键粘贴原始上下文与一键 Ingest 编译
- [x] **B2.8-4 · 自动化测试与全量门禁验收**：补齐 `raw/` 只读防篡改、Ingest/Lint、跨项目检索与租户隔离单测及真浏览器端到端验收

### B2.9 · 项目引导收口、轻量原生知识图谱与 `packages/ui-knowledge` 三视角工作台 *(已完成)*
> 详见 [docs/plans/stage-b2-9-knowledge-graph-and-workflow-wiki-ux.md](./plans/stage-b2-9-knowledge-graph-and-workflow-wiki-ux.md)。本阶段同步还清 `apps/web` 中知识库拆包架构债，为 `B3-02` 单品真拆与 `D6` 重型知识库演进铺平道路。
- [x] **B2.9-1 · 项目默认引导会话与右侧钉选速览**：新建项目自动创建并进入默认主控会话（展示零 Token 引导卡与下一步快捷入口）；顶栏去噪，右侧栏前两个位置永久钉选 `📌 知识库` 与 `📌 流程` 速览 Tab
- [x] **B2.9-2 · 轻量原生知识图谱引擎与节点分级摘要注入**：零 GraphDB 依赖，复用现有 SQLite 真源构建 4 类节点（`raw/`、`wiki/`、SOP 节点、伙伴）× 4 类确定性双向边（溯源/出链+反链 Backlinks/读/写）；升级 `resolveNodeContextBlock` 为三级预算注入（Pinned 全文 / Read 按预算降级摘要 / 1-hop 双向邻居摘要）；挂载 Pi 工具 `wiki_neighbors` 并修复 `guards.ts` 只读白名单漏项（`project_context_locate / wiki_history / wiki_diff / wiki_lint / wiki_neighbors`）与 `SESSION_TOKEN_AUTH_PATHS` 漏项
- [x] **B2.9-3 · 抽出 `packages/ui-knowledge` 自治 UI 包与三视角重构**：以 Cindy 双主题语义 Token 与 `@xyflow/react` 落地「按流程/节点」「按摘要层级」「关系图谱（1-hop 高亮 + 反链影响分析 + Lint 异常标示）」三视角，移除 `apps/web` 中旧 `KnowledgeHubView` / `ProjectWikiPanel`
- [x] **B2.9-4 · 契约单测、门禁与构建验收**：覆盖双向图谱查询、分级预算降级、只读白名单与 `ui-knowledge` 边界守卫（`SVC-01 / SVC-08`），全量门禁与 31/31 测试套件（158 用例）过绿

### B2.10 · 多空间知识总书房（个人/项目/团队 × 本机/云端）与项目会话右侧参考架 *(已完成)*
> 详见 [docs/plans/stage-b2-10-multi-vault-knowledge-and-session-copilot-rail.md](./plans/stage-b2-10-multi-vault-knowledge-and-session-copilot-rail.md)。
- [x] **B2.10-1 · `KnowledgeVault` 多空间契约与后端表**：新增 `km_wiki_vaults`（`personal / project / team` × `local / cloud / synced`）与 `vaultList / vaultCreate / vaultUpdate / vaultDelete / vaultInboxSummary`，复用全部既有 3 层 Wiki 与图谱引擎并守住个人私有/Worker/跨用户硬隔离红线
- [x] **B2.10-2 · 左侧「知识库」Cindy 风格总书房、全屏图谱与 CodeMirror 6 详情编辑器**：在 `packages/ui-knowledge` 落地无界双栏总书房（跨库实时检索、`全部/本机/云端` 筛选、`待编译收集箱`、个人长期记忆 CRUD、项目置顶/折叠、团队挂载与 Solo 空态）、`+ 新建` / `···` 收口菜单、全屏 `@xyflow/react` 知识图谱（悬浮筛选/图例/右侧检视卡）以及全屏 CodeMirror 6 Markdown 编辑器（Atom One 双主题 Token、`[[` 双链自动补全、分栏实时预览、`Mod-s` 保存与 `raw/` PDF/CSV/图片差异化预览）
- [x] **B2.10-3 · 项目会话右侧栏 `📌 知识库` 360px 副驾驶参考架**：重构并迁入 `@rakko/ui-knowledge`（`ProjectKnowledgeRail`），落地顶部 `+` 快速入库、Live Context 顶条（含外部库只读挂载）、`摘要列表 ↔ 详情钻取`、一键 `@引用` 插入输入框、就地 `设必读/已必读`、`本轮命中` 追踪与竖排 `1 跳因果链`
- [x] **B2.10-4 · 多空间与右侧参考架单测、安全加固（Wave 1）与全量门禁验收**（31/31 测试套件 · 166/166 用例全绿，CodeMirror 6 MIT 许可证审计与 Pi 8 项协议门禁全部通过）

### Wave 2 · 架构瘦身与工程质量治理 *(已完成)*
> 目标：在不改变任何业务协议与用户行为的前提下，按 `pstack playbooks/refactoring` + `ponytail(full)` 还清单体阶段累积的结构膨胀债，为 Stage B3 单品真拆与 Stage D 云端拆分铺平道路。
- [x] **W2-01 · 总计划与规范基线对齐**：同步 `TODO.md (v3.3)`、`AGENTS.md (v1.4)`、`architecture.md (v4.3)`、`spec 09 (v1.3)`、`spec 11 (v1.8)` 与 `spec 12 (v2.2)`，消除阶段与契约目录漂移
- [x] **W2-02 · 拆解 `services/knowledge-memory` 巨型文件**：`db/repository.ts`（2725→46 行，拆出 `schema.ts` + 5 域仓储）与 `domain/service.ts`（4786→146 行，拆出 `types.ts` + 6 域处理器 + `endpoints.ts`），集中 `assertVaultAccess` 守卫（零对外 API 变更）
- [x] **W2-03 · 拆解 `apps/solo-daemon/src/daemon.ts` 路由模块**：`daemon.ts`（3139→610 行）拆分为 `routes/{http-utils,proxy-routes,control-routes,km-routes,orca-routes,copilot-routes}.ts`、`ws-handler.ts`、`runtime-hooks.ts` 与 `workflow-runtime.ts`，保持行为与鉴权边界 100% 等价
- [x] **W2-04 · 抽出第 6 个自治 UI 包 `packages/ui-settings-team`**：迁出 `SettingsView`、`StorageSettingsPanel`、`DesktopSettingsPanel` 及 1500+ 行专属 CSS，导出 `UI_SETTINGS_TEAM_MANIFEST` 接入 `apps/web` 并通过 `SVC-08` 门禁与 React SSR 冒烟
- [x] **W2-05 · `apps/web/src/App.tsx` 核心 Hooks 与弹窗瘦身**：抽离 `app-types.ts`、`hooks/useResizablePanels.ts`、`utils/export-helpers.ts`、`components/{CommandPaletteModal,SidebarContextMenu,ProjectModals}.tsx`，`App.tsx` 减少 1122 行
- [x] **W2-06 · 接入 Biome 静态检查与治理重复/静默吞错**：接入 Biome 2.6（`MIT OR Apache-2.0`，50ms 扫描 218 文件 0 错误 0 警告并并入 `verify:m0`），清理 `ui-knowledge` 重复 `formatBytes` / 跨文件导出下载样板，修复 `runtime-supervisor` / `workflow-orchestrator` / `orca-coordinator` / `ui-knowledge` 关键静默 `catch`

### B3 · 轻量 `browser_cdp` 视觉验收与单品真拆验真 *(已完成)*
> 详见 [docs/plans/stage-b3-browser-cdp-and-standalone-shell.md](./plans/stage-b3-browser-cdp-and-standalone-shell.md)。
- [x] **B3-01 · 轻量 `browser_cdp` 验收驱动（`services/cua-sandbox` 首期）**：补齐 `@rakko/state-machines` CUA 纯函数（坐标缩放、dHash 卡死检测、Snapshot 防过期、秘钥脱敏、SSRF/URL 策略与 `evaluateCuaChecks` 6 类断言）；落地第 9 个自治服务 `services/cua-sandbox`（Playwright 懒加载 + 零浏览器 `FakeBrowserDriver` + `index.ts/server.ts` 独立 HTTP-RPC）；打通 `solo-daemon` Host Authority `/api/cua/:tool`、Pi 11 项 `cua_*` 工具、WS `cua_session` 流与 `workflow-orchestrator` `cua_action` 验收节点 + `asset://` 截图归档（**CUA-01 ~ CUA-08、SVC-05**）
- [x] **B3-02 · `apps/standalone-shell` 首次真拆单品打包验收（原 `M2-05`）**：落地配置化单模块薄壳 `apps/standalone-shell`、`[UX-08]` 架构机械守卫、`scripts/standalone-build.mjs`（实证 `orca` / `app-hosting` / `knowledge` 三单品零串包独立打包）、跨进程 HTTP-RPC + `/healthz` + SSR 集成测试（**UX-08、SVC-05、SVC-08**），及可选 `pnpm e2e:standalone`（4 Worker ≥ 55 FPS，无 Chromium 环境安全跳过）

---

## Stage C · 正式原生桌面客户端（`apps/desktop`） *(已完成)*

> 目标：将 `solo-daemon + apps/web` 封装为对标 Cindy / Cursor 的原生 Desktop App，同时原生支持切换或并连企业云端控制面。详见 [docs/plans/stage-c-desktop-client.md](./plans/stage-c-desktop-client.md) 与 [ADR-0004](./adr/0004-electron-thin-desktop-shell-and-bridge.md)。

- [x] **C1-01 · `apps/desktop` 薄桌面壳（Electron + 类型化 `DesktopBridge`）**：内置受管 Node 24（`ELECTRON_RUN_AS_NODE` / 独立槽）+ Pi 运行时隔离槽、单实例守护、系统托盘与开机自启、原生系统目录/文件选择器
- [x] **C1-02 · 原生系统集成与安全体验**：OS 原生通知（高危权限审批、Human Gate 点击直达）、Windows DPAPI / macOS Keychain（`safeStorage`）托管本机与云端凭据（零 `?token=` 与零明文落盘）、全局快捷键（默认 `Alt+Shift+R`）、Windows/macOS 打包配置（`electron-builder.yml` + `stage-bundle.mjs`）与 HTTPS SemVer 更新检查器
- [x] **C1-03 · Local Solo ↔ Cloud Team 双模切换器**：支持在桌面客户端内无缝切换「本机单机工作区」与「公司云端团队工作区」，并在连入云端时一键配置将本机注册为 `personal` / `member_shared`（强锁访客沙箱隔离）执行节点

### C2 · 工作区目录管理、存储空间与项目内 Worktree 体验优化 *(已完成)*
> 详见 [docs/plans/stage-c2-workspace-storage-and-project-worktrees.md](./plans/stage-c2-workspace-storage-and-project-worktrees.md)。
- [x] **C2-01 · 默认项目根目录、临时任务隔离空目录与防误选红线**：淘汰 `.` 目录回退；默认项目根目录初始化为 `~/RakkoProjects`，新建无路径项目自动建干净文件夹 + 可选自动 `git init`，临时任务自动分配受管隔离空目录，硬拦截把 `appDataDir` 及其上级目录选作项目根
- [x] **C2-02 · 「设置 → 存储空间」、数据目录迁移与一键备份**：正式做实设置页「存储空间」分区，展示两类目录与分类磁盘占用，支持资源管理器打开、桌面端安全迁移/切换 `appDataDir` 并重启本机引擎、以及一键 `VACUUM INTO` 备份
- [x] **C2-03 · 项目内 `.rakko-worktrees/<可读名>` 与 `.git/info/exclude`**：默认在 Git 项目内就近创建可读命名 Worktree 并自动写入私有 `.git/info/exclude`（不污染 `.gitignore`），支持设置页切换集中存放策略
- [x] **C2-04 · 新建体验与会话顶栏 Worktree 一键合流收口**：升级新建项目/新建任务默认目录引导与会话顶栏 Worktree 一键 Diff / 打开目录 / 合回主分支 / 清理，补齐单测与实机验收
- [x] **C2-05 · 「设置 → 存储空间」Cindy 1:1 体验对齐升级**：落地多色分段容量条与 10G 阈值提醒、图片/附件/远程图片三类缓存独立打开与清理、4 类独立存储位置（对话工作区 / 伙伴工作区 / 新项目存放位置 / 任务导出防覆盖位置）及不活跃会话自动归档闭环
- [x] **C2-06 · 存储位置前三项默认目录与 Cindy 对齐**：对话工作区默认 `<appData>/owners/<workspaceId>/dialogues`、伙伴工作区默认 `<appData>/owners/<workspaceId>/bots`（首次读取自动创建）、新项目存放位置默认用户桌面（无桌面回退 `~/RakkoProjects`，标记「推荐」），均可更改/恢复默认

---

## Stage D · 云端团队分布式控制面与重型扩展（原 M5 + 按需扩展） *(下一阶段)*

> 目标：零业务代码重写切换团队分布式部署，补齐云端多人协同、远端执行池、企业 IM 与按需重型能力。

- [ ] **D1 · PostgreSQL 双引擎与 Schema-per-Service 迁移（原 `M5-01`）**：9 服务独立 PG Schema + `pgvector`，CI Nightly 双跑 SQLite 与 PG 集成测试
- [ ] **D2 · `services/identity-team` Team 模式（原 `M5-02`）**：Better Auth（`Org → organization`、`Workspace → team`、邀请、5 级 RBAC、多级预算策略、全局 Control Lease、KMS 密钥轮换，**WT-06 ~ WT-09**）
- [ ] **D3 · 独立微服务拆分、`apps/api-gateway` 与可选 Bifrost（原 `M5-03 / M5-04`）**：开启 `HttpRpcTransport` + **NATS JetStream** + 每服务独立 `server.ts` & `Dockerfile`（**SVC-02、SVC-03、SVC-05**）+ 可选单实例 Bifrost 后端
- [ ] **D4 · `apps/node-agent`、云端容器池、同网段直连与成员共享（原 `M5-05`）**：Ed25519 配对、Outbound WSS 4 通道多路复用、断网不杀活与 30s 重连对账（**WN-01、WN-02**）；同网段 `lan_direct` 与成员间模型/Harness 双层共享（`mg_provider_shares` + `wn_share_grants` 客座强隔离，**WN-09、SEC-09**）；可选 SSH `rakko-pi-manager`（**WN-08**）；`packages/ui-settings-team` 管理页
- [ ] **D5 · 团队托管隔离与企业 IM 渠道（原 `M5-06`）**：团队通配子域名（`<slug>-<sha8>.apps.<domain>`）+ S3/MinIO 对象存储；基于 `ChannelAdapter` 槽接入首个企业 IM（飞书 / 企微 / 微信）远程驱动桌面与云端 Agent（**KM-08**）
- [ ] **D6 · 按需重型扩展（重型文档知识库 / Dify 桥接 / 重型桌面 CUA）**：
  - 平台重型文档知识库（PDF/Word/表格切片 + `pgvector` 混合检索 + 托管应用热上传 KB，扩展 B0 轻量 FTS5 知识库）
  - 可选 `DifyWorkflowAdapter` 与 `dify_app` 混合节点 + Shadow Run 切流（**WT-10、WT-11**）
  - 重型桌面 CUA：`host_desktop`（MIT `cua-driver mcp` + `HostFocusMutex`）+ `sandbox_docker`（XFCE + noVNC 真并行 + 人工接管 + dHash 卡死检测，**CUA-02 ~ CUA-08、UX-05、SEC-06**）

---

### 文档修订记录（TODO.md）

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| `v3.4` | `2026-12-31` | 完成 **Stage B3**（`B3-01` `services/cua-sandbox` 轻量 `browser_cdp` 与 Workflow `cua_action` 闭环、`B3-02` `apps/standalone-shell` 三单品真拆隔离打包与 `[UX-08]` 守卫），Stage B 全部收口 |
| `v3.3` | `2026-12-31` | 对齐全仓进度基线（Stage A / B0–B2.10 / C / Wave 1 已完成），立项 **Wave 2（架构瘦身、`ui-settings-team` 抽包、Biome 静态检查与吞错治理）** |
| `v3.2` | `2026-12-31` | 完成 **B2.10** 全部任务（`KnowledgeVault` 多空间后端 + Cindy 总书房 + 全屏图谱 + CodeMirror 6 编辑器 + 会话右侧 360px 参考架） |
| `v3.1` | `2026-12-31` | 完成 **B2.9** 全部任务，增设 **B2.10（多空间知识总书房：个人/项目/团队 × 本机/云端 + 收集箱，与项目会话右侧 360px 副驾驶参考架）** |
| `v3.0` | `2026-12-31` | 合并立项 **B2.9（项目默认引导会话 + 轻量原生知识图谱 + 节点分级摘要注入 + `packages/ui-knowledge` 三视角工作台拆包）**，与 B3 / D6 路线对齐 |
| `v2.9` | `2026-12-30` | 完成 **C2-06（存储位置前三项默认目录对齐 Cindy：`owners/<id>/dialogues`、`owners/<id>/bots`、桌面）** |
| `v2.8` | `2026-12-30` | 完成 **C2-05（「设置 → 存储空间」Cindy 1:1 对齐：分段容量条/10G 阈值、3 类缓存清理、4 类独立存储位置与自动归档）** |
| `v2.7` | `2026-12-30` | 增设 **Stage C2（默认工作区目录、`~/RakkoProjects`、临时任务空目录、「设置 → 存储空间」数据迁移与项目内 `.rakko-worktrees/` 优化）** |
| `v2.6` | `2026-12-30` | 完成 **Stage C（`apps/desktop` Electron 薄桌面壳、`C1-01 ~ C1-03`、DPAPI/Keychain 托管、双模切换器与 ADR-0004）** |
| `v2.5` | `2026-12-30` | 增设 **B2.8（对齐主流 3 层 LLM Wiki `SCHEMA.md + raw/ + wiki/`、标准 `Ingest/Query/Lint` 闭环与独立「知识库」一级菜单）** |
| `v2.4` | `2026-12-30` | 增设 **B2.7（项目全链路闭环、6 层 Project LLM Wiki、跨项目只读上下文挂载、一级菜单拆分、多模态编排助手与信息台/归档闭环）** |
| `v2.3` | `2026-12-29` | 增设 **B2.6（`sub_workflow` 子流程、节点能力叠加、画布内联追踪与审批证据、版本化上下文工程 L0/L1/L2）** |
| `v2.2` | `2026-12-29` | 增设 **B2.5（项目三要素空间 + Project LLM Wiki + AI/真人统一伙伴 + 画布右侧 Flow Copilot）**，置于 B2 之后、B3 之前优先收口核心研发编排体验 |
| `v2.1` | `2026-12-29` | 对齐 ADR-0003：Stage B 重排为 B0（项目资产中枢 + 轻量 FTS5 KB）→ B1（Cindy 对齐版 Pi Orca）→ B2（LoopForge SOP + Scheduler）→ B3（轻量 CDP + 单品真拆） |
| `v2.0` | `2026-12-29` | 对齐 ADR-0002：将剩余任务重排为 Stage A–D（双模工作区、P0 断点与 Pi 深度控制力、轻量生态核前置、LoopForge 自有编排优先、纳入 `apps/desktop`、Dify/重型 CUA/重型 KB 移至 Stage D） |
| `v1.1` | `2026-12-28` | 同步已完成基线（M0/M1/M3-03/M4-03），聚焦 v0.1 模块切片 |
| `v1.0` | `2026-12-20` | 初始 M0–M5 工程执行待办清单 |
