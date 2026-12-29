# ADR-0002：本地 Desktop × 云端团队双模工作区架构、LoopForge 自有编排前置与文档版本化治理

> **文档版本**：`v1.0` · **状态**：`Accepted` · **日期**：`2026-12-29`  
> **关联方案**：[AGENTS.md](../../AGENTS.md)（`v1.2`）、[architecture.md](../architecture.md)（`v4.0`）、[TODO.md](../TODO.md)（`v2.0`）、[方案 02](../specs/02-workflow-and-teams.md)（`v1.1`）、[方案 08](../specs/08-workspace-node-and-cross-platform.md)（`v1.1`）、[方案 12](../specs/12-mvp-cutline-and-testing.md)（`v2.0`）

---

## 背景

在完成 M0 底座、Module 1（Pi 会话运行时 + Model Gateway + 本机工作区 + `ui-session`）、Module 2（`app-hosting` + `app-sdk` + App Spaces & GitHub/GitLab 同步 + `ui-app-hosting`）及 Cindy 风格 UI 重构后，对照「**以 Pi 为主内核的企业级 Desktop Agent + 类 Tencent/LoopForge 编排 + 本地/云端双模共存**」的产品目标，原 v3 路线图存在 5 处结构性错位：

1. **缺少原生桌面壳规划**：`apps/` 仅有 `solo-daemon / api-gateway / node-agent / web / standalone-shell`，尚未把面向桌面形态的薄壳 `apps/desktop`（Tauri/Electron）纳入正式装配层。
2. **Dify 挡在自有编排主线之前**：原 `M2-02` 将 `DifyWorkflowAdapter` 列为 v0.1 硬前置，而 Spike S8 尚未触发；反而是 Module 2 应用托管已提前闭环，产品重心明确聚焦于 **LoopForge 风格自有确定性 SOP 编排 + Orca 多 Agent 协同**。
3. **桌面 Agent 基础生态（External MCP / Skills / 长期记忆）后置过晚**：原计划打包压在 `M4-01`，导致单会话 Pi 缺乏开箱即用的工具扩展、项目规则与跨会话记忆。
4. **CUA 捆绑过重**：`browser_cdp`（对前端/微应用预览验收极高价值）与重型 `host_desktop / Docker XFCE + noVNC` 绑在同一里程碑。
5. **`workspace-node` 尚未解耦「项目来源」与「执行驱动」**：当前 `wn_projects` 仍将项目隐式绑定为本机绝对路径，未区分 `local_dir` vs `git_repo` 与 `local_worktree` vs `docker_sandbox / cloud_runner`，继续叠加 Checkpoint、MCP 与 SOP 编排将造成大面积返工。

---

## 决策

### 1. 确立「本地 Worktree × 云端 Git 容器沙箱」同构双模工作区模型
- 在 `packages/contracts`、`services/workspace-node`（`wn_projects` / `wn_worktrees`）与 `services/session-runtime`（`sr_sessions`）中，正式解耦：
  - **项目来源（`ProjectSourceKind`）**：`local_dir`（本机目录）| `git_repo`（云端 GitHub/GitLab 仓库 + 默认分支 + 关联 Git Provider）；
  - **执行驱动（`WorkspaceDriverKind`）**：`local_worktree`（本地 Desktop 默认，零运维、毫秒级 Worktree 隔离）| `docker_sandbox`（本地/云端隔离容器沙箱，与 LoopForge SOP 天然同构）| 预留 `cloud_runner` / `ssh`。
- 所有文件浏览、Diff、Revert、Worktree、PTY 与 Pi 运行统一经 `WorkspaceDriver / NodeExecutor` 路由；同步落实「**沙箱内外分层审批**」（隔离 Worktree/容器内写文件与跑测试流畅放行，越出沙箱的 `git push` / 外部写触发审批门禁）。
- **SSH 定位调整**：不作为 LoopForge 多分支并发编排的主工作区模型（环境易漂移、难自动回收），降级为后期可选运维/个人远端开发机执行节点。

### 2. 正式纳入 `apps/desktop` 双模桌面客户端壳
- 在 `L4 装配壳` 新增 `apps/desktop/`（Tauri / Electron 薄壳，内置受管 Node + Pi 运行时）：提供系统托盘、原生目录选择、OS 原生通知、DPAPI/Keychain 免 `?token=` 鉴权、全局快捷键与安装包。
- **双模共存机制**：同一桌面客户端支持一键切换或同时挂载「本机 Solo 控制面」与「企业云端团队控制面」，并在连接云端时可将本机注册为 `personal / member_shared` 执行节点，避免 Local 版与 Cloud 版割裂。

### 3. 重排四阶段研发路线图（Stage A → Stage D）
- **Stage A（当下优先 · 企业级 Pi 内核 + 双模工作区 + Module 2 收口 + 轻量生态核）**：
  - 优先补齐现有 P0 断点（真多模态读图、`ask_user_question_async` 接进 Pi、Pi 路径与 `AGENTS.md` 自动注入、审批持久化与 6 步重启对账、聊天内嵌 `app_pack_draft` 预览卡、`rakko.ai.stream` + 访客 BYOK 弹窗）；
  - 落地双模工作区契约、后端抽象与本地/云端选取 UI；
  - 增强 Pi 会话深度控制力（Auto-Compaction + 工作台账、Turn Queue + Steer 分流、对话+Git Checkpoint 回滚、FTS5 搜索、Markdown 增强与 `backup/restore/doctor` CLI）；
  - 前置落地 `services/knowledge-memory` **轻量生态核**（External MCP 渐进发现 + Skills/`AGENTS.md` + User/Project 长期记忆）。
- **Stage B（LoopForge 式自有 SOP 编排 + Orca 多 Agent 协同）**：
  - `services/workflow-orchestrator` 以 **LoopForge 风格自有引擎（`RakkoNativeEngine`）**为主线，融合 `orca_team`、确定性 Script/Test 卡关、`human_gate`（含 `reject_to_node` 打回返工）、Preview 产物直通 Module 2 沙箱预览、`workspaceRunId` 对话借用工作区与 `Scheduler` 定时巡检；
  - 落地 `services/orca-coordinator` + `packages/ui-orca` + `apps/standalone-shell` 首次真拆单品验收（`UX-08 / SVC-08`）；
  - 拆分落地轻量 `browser_cdp` 视觉自检（Playwright DOM/截图验收）。
- **Stage C（正式原生桌面客户端 `apps/desktop`）**：封装安装包与本地/云端双模切换体验。
- **Stage D（云端团队控制面与重型生态扩展）**：开启 PG Schema-per-Service、NATS JetStream、Better Auth 5 级 RBAC、`api-gateway`、`node-agent`（`lan_direct` / `member_shared` / Outbound WSS / SSH）、企业 IM 渠道；按需补齐重型文档知识库（`pgvector`）、**可选 `DifyWorkflowAdapter`（`dify_app` 扩展）**与重型桌面 CUA（`host_desktop` / Docker XFCE + noVNC）。

### 4. 全面推行文档版本化治理
- 所有核心架构文档、宪法（`AGENTS.md`）、主待办（`docs/TODO.md`）、设计规范与 L2 方案（`docs/specs/01..12`）均在文件顶部标明 **`文档版本`（SemVer `vMajor.Minor`）与更新日期**，并在 `docs/architecture.md` 总索引表中集中登记版本基线。
- 约定：**架构方向或阶段切线大调升 Major（如 `architecture.md v3 → v4.0`、`TODO.md v1 → v2.0`）；契约增补、优先级微调或能力修订升 Minor（如 `v1.0 → v1.1`）**，并在对应文档记录修订摘要。

---

## 影响与约束

- **零推翻现有代码**：已完成的 M0、M1、M3-03、M4-03（Module 1 & 2）全部保留并直接作为 Stage A 的演进基线；6 条顶层架构不变量与 9 服务 / 7 UI 包机械边界守卫保持不变。
- **提交规范**：在 `scripts/check-commit-msg.mjs` 与 `docs/contributing/git-commit-conventions.md` 中新增 `desktop` 合法 `<scope>`。
