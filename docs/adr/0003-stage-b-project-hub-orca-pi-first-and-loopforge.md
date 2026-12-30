# ADR-0003：Stage B 重排——轻量项目资产中枢先行、Cindy 对齐版 Pi Orca 协同，再落地 LoopForge SOP 编排

> **文档版本**：`v1.0` · **状态**：`Accepted` · **日期**：`2026-12-29`  
> **关联方案**：[ADR-0002](./0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)（`v1.0`）、[architecture.md](../architecture.md)（`v4.1`）、[TODO.md](../TODO.md)（`v2.1`）、[方案 01](../specs/01-orca-collaboration.md)（`v1.1`）、[方案 09](../specs/09-knowledge-memory-and-scheduler.md)（`v1.2`）、[方案 11](../specs/11-protocol-and-schema-catalog.md)（`v1.4`）、[方案 12](../specs/12-mvp-cutline-and-testing.md)（`v2.1`）

---

## 背景

Stage A（`A1 ~ A4`）已全部收官，准备进入 Stage B。结合真实项目使用与架构复盘，原 Stage B 顺序（直接上 `workflow-orchestrator` 全量 SOP，再补 `orca-coordinator`，而知识库全量押后到 Stage D）暴露出两处关键缺口：

1. **项目级上下文、静态资源与上下游产物缺乏统一保管地**：
   - `wn_projects` 仅存目录/仓库元数据；`sr_sessions` 虽已挂接 `projectId`，但各会话的工作台账/Handover 摘要、上传的静态参考资料、以及多步任务/编排节点之间传递的产物没有统一的项目级容器与引用协议（`asset://`）；
   - 平台知识库（`km_kb_*`）原本与重型 PDF/Word 解析和 `pgvector` 捆绑放在 Stage D6，导致 Stage B 的项目文档检索与上下游防注入边界（`KM-03` / `SEC-08`）悬空。
2. **任务编排宜先用 Pi + Cindy 对齐版 Orca 跑通，再沉淀 LoopForge 确定性 SOP**：
   - 方案 01 早期设计包含了较重的 Task Board DAG、多人 Control Lease 与 CUA Worker，同时缺少 Cindy 实测好用的细粒度队列控制（`interrupt_worker`、`hold_queued_message` / `release_queue_hold`、`switch_focus`、`set_worker_runtime`、`save_team` 常用团队）；
   - 先用 Pi Lead + Pi Workers 跑通动态多 Agent 编排，能先验证真实项目拆解与合流痛点，再将稳定套路固化进 LoopForge 确定性 SOP 引擎，避免闭门造车。

---

## 决策

### 1. Stage B 内部重排为 `B0 → B1 → B2 → B3`
- **B0 · 轻量项目资产中枢（`services/knowledge-memory` 扩展，现行第一步）**：
  - 在 `services/knowledge-memory` 新增项目级资产库（`km_project_assets`，SHA-256 去重内容寻址存储 + `asset://<projectId>/<assetId>` 统一引用协议）、项目上下文时间线档案（`km_project_context_entries`，通过 `EventBus` 异步归档会话 `WorkLedger` 与 Handover 摘要，零跨服务大事务）与**轻量文档知识库**（`km_knowledge_bases / km_kb_documents / km_kb_chunks`，支持 `owner_kind: 'project' | 'workspace' | 'hosted_app' | 'teammate'`、Markdown/文本/代码结构感知切片、事务级热更新零空窗、SQLite FTS5 + 中文检索与 `<retrieved_document trusted="false">` 防注入边界，提前闭环 **`KM-03` / `SEC-08`**）；
  - 向 Pi 暴露 `kb_search`、`project_asset_list/read/put`、`project_context_list` 工具，并在 `EcosystemPanel` 新增「项目资产」子视图（暂不改动已重构的主侧边栏一级结构）；
  - 重型 PDF/Word/Excel 解析、`pgvector` 混合检索、托管应用热上传 KB 与团队 PG 仍留存 Stage D6。
- **B1 · Cindy 对齐版 Orca（Pi 优先动态多 Agent 协同）**：
  - 优先交付 `services/orca-coordinator` + `packages/ui-orca` 的 Cindy 对齐核心子集（Lead 侧：`start_team / create_workers / list_workers / send_to_worker / interrupt_worker / 队列原子操作含 hold & release / switch_focus / set_worker_runtime / idle_worker / archive_worker / end_team / wait_for_batch / read_report / save_team CRUD`；Worker 侧：`send_to_lead` + 宿主兜底汇报 + 记忆只读硬防线）；
  - 复用 `session-runtime`、`workspace-node` Worktree 与 B0 项目资产库，先以 Pi 作为默认 Lead / Worker 验证多 Agent 协同；
  - Task Board DAG、多人 Control Lease、`run_workflow` 嵌套与 CUA Worker 按需延后至 B2 或 Stage D，不在 B1 阻塞主线。
- **B2 · LoopForge 式自有 SOP 编排引擎（`services/workflow-orchestrator` + `packages/ui-workflow` + Scheduler）**：
  - 仍在 Stage B 内交付，不推迟到 Stage C/D；
  - 直接复用 B0 的 `asset://` 项目资产库实现节点上下游产物归档与引用，直接复用 B1 的 Pi / Orca 会话能力，落地 Script/Test 退出码卡关、`human_gate` 打回上游返工（`reject_to_node`）、Preview 直通 Module 2、`workspaceRunId` 借用、Replay-from-Node、画布 ↔ YAML 编辑与 Scheduler 定时巡检。
- **B3 · 轻量 `browser_cdp` 视觉验收与 `apps/standalone-shell` 首次真拆单品验真（`UX-08`）**。

---

## 影响与约束

- **不违背六条架构不变量**：项目注册表仍由 `services/workspace-node` 独占，项目资产/轻量 KB/上下文档案由 `services/knowledge-memory` 独占，会话由 `services/session-runtime` 独占；三者仅通过逻辑字符串 `projectId` 与 `EventBus` 异步协作，严禁跨服务 `import` 或 SQL `JOIN`（`SVC-01 / SVC-03 / SVC-04`）。
- **文档同步**：同步升级 `TODO.md`（`v2.1`）、`architecture.md`（`v4.1`）、`方案 01`（`v1.1`）、`方案 09`（`v1.2`）、`方案 11`（`v1.4`）与 `方案 12`（`v2.1`）。
