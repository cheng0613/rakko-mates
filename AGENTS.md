# AGENTS.md — `rakko-mates` 工程协作宪法

> 本文件是所有开发者与 AI 编码会话在 `rakko-mates` 仓库内工作的**强制前置约束**。动手改代码或写方案前，先对照本文件守住架构红线，再按第 5 节路由表按需读取对应 `docs/specs/xx.md`。

---

## 1. 项目定位与当前阶段

- **产品定位**：开源、本地优先、可平滑演进至团队协同的多 Agent 编排与应用托管平台（`Pi` 默认基座 + `Orca` 星型并行协同 + `Workflow` 双驱动先接 Dify 再迁自有引擎 + `CUA` 并行沙箱 + 应用插件托管市场）。
- **架构形态**：**全栈垂直可拆解模块化单体（Full-Stack Extractable Modular Monolith）**——单机 `apps/solo-daemon`（SQLite WAL + 进程内直调）零配置启动，团队版按需拆为 9 个独立微服务（PostgreSQL Schema-per-Service + NATS JetStream）；前端同样按业务域拆为 7 个独立 `packages/ui-*`，任意 1 个 `services/<x>` + `packages/ui-<x>` + `apps/standalone-shell` 可独立打包成单品应用。
- **发布切线（防范围蔓延）**：
  - **v0.1（MVP）= M0 + M1 + M2**（Pi 单会话 + Orca 并行协同 + 现成 Dify Workflow/Agent 优先接入 + Cindy 风格总壳与单模块壳验证）。
  - **v0.2 = M3 + M4**（自有 Workflow 迁移与 Shadow Run + 多 Harness/Handover + CUA 沙箱 + 应用插件托管 + 知识库/记忆/调度）。
  - **v0.3 = M5**（团队多用户 Better Auth + PostgreSQL + NATS + `lan_direct` / `member_shared` 同网段与成员互享 + SSH/WSS 节点 + IM 槽）。
  - 详见 [docs/TODO.md](docs/TODO.md) 与 [docs/specs/12-mvp-cutline-and-testing.md](docs/specs/12-mvp-cutline-and-testing.md)。

---

## 2. 六条顶层架构不变量（绝对不可违背）

1. **宿主权威（Host Authority）**：用户身份、租户归属、权限档位、Orca 派单代次（`dispatch_epoch`）、节点归属与轮次终态全部由 Control Plane / 宿主裁决；绝不信任模型参数自填的 `sessionId / workerId / orgId`。
2. **契约与纯状态机真源**：跨服务通信唯一合法依赖是 `packages/contracts`；Orca 状态、Task Board Kahn 环检测与解锁、双向队列原子操作、Workflow 嵌套/预算护栏、8 维插件权限 Diff 必须留在零 IO 的 `packages/state-machines`。
3. **规范事件流（Canonical Event Log）**：所有 Harness（Pi / Claude / Codex / ACP / CUA）与外部 Dify 流输出统一映射为带单调 `seq` 的事件流，客户端断线重连一律按 `afterSeq` 无感增量补发。
4. **控制面与执行面边界清晰**：Control Plane 绝不假设代码目录、Git、PTY 或 CUA 在本机；所有物理执行经 `NodeExecutor` 按 `node_id` 路由（`local / lan_direct / ssh / remote_node`）。
5. **私有节点默认不越权、共享必强隔离**：个人节点默认 `personal` 仅机主可用；点对点共享（`member_shared`）必须有显式 `wn_share_grants`，且**强制启用访客目录与沙箱隔离**——严禁读取机主私密文件、`~/.ssh` 与机主个人记忆，并支持随时一键吊销。
6. **嵌套、预算与许可证硬护栏**：Workflow ↔ Orca 双向嵌套受 `max_call_depth ≤ 3` 与微美元预算硬熔断；依赖树严禁引入 `AGPL / GPL / SSPL`（特别禁装 `cua-perception`）。

---

## 3. 模块边界与通信硬规则（CI 机械守卫）

- **后端 9 个自治服务（`services/*`）**：
  - 严禁 `services/A` 直接 `import` `services/B` 的源码或 `src/db/*`。
  - 严禁跨服务数据库 `JOIN` 或读写他服务专属表（每个服务独占 Schema + 自己的 `outbox_events`）。
  - 同步调他服务只走 `packages/contracts` 定义的 `ServicePort`（经 `packages/service-kit` 的 `InProcessTransport` / `HttpRpcTransport`）；异步解耦走 `Transactional Outbox` + `EventBus`。
  - `orca-coordinator` ↔ `workflow-orchestrator` 严禁直接互引，一律经 `OrchestrationBridgePort` 解耦保持依赖 DAG 无环。
- **前端 7 个自治 UI 包（`packages/ui-*`）**：
  - 每个 `packages/ui-<x>` **只能依赖** `@rakko/contracts`、`@rakko/design-system`、`@rakko/ui-host-sdk` 及第三方基础库，**严禁跨 `packages/ui-*` 直接导入**。
  - 每个 UI 包导出标准 `ModuleUiManifest`，跨模块跳转/插槽/嵌卡全部走 `HostShellBridge`，确保能直接挂进 `apps/standalone-shell` 独立打包（**UX-08 / SVC-08**）。
- **唯一账本真源**：所有金额与配额统一使用微美元整数 `cost_micros BIGINT`（1 USD = `1_000_000`），严禁浮点存储；四级联预算预留由 `services/model-gateway` 本地事务原子执行。

---

## 4. UI、安全与跨平台禁止清单（Do Not）

- **UI 红线（改 UI 前必读 [docs/design-rules/DESIGN.md](docs/design-rules/DESIGN.md)）**：
  - 禁止把左侧栏做成 Harness / CLI 机器列表；左侧栏必须是任务/项目导向 + 可定制业务导航 + 已钉选托管应用，Harness/模型/节点/共享来源收口到输入框底部胶囊栏。
  - 禁止在组件里硬编码 `#hex`、`rgb()` 或 Tailwind 原始色阶（如 `bg-slate-900`），必须使用 `@rakko/design-system` 双主题语义 Token。
  - 禁止用 `opacity` 模拟灰阶文字、禁止满屏嵌套阴影卡片、禁止同屏多个竞争性加载动画；UI 数字必须 `tabular-nums`，`font-mono` 仅限代码/Diff/路径/ID/分支名。
- **安全与运行红线**：
  - 禁止向任何子进程或托管插件透传真实上游 API Key（统一走短期 `sessionToken` + `model-gateway`）。
  - 禁止使用 Node `readline` 解析 Pi `--mode rpc` 输出（必须使用严格 `\n` LF 分帧，防止 U+2028/U+2029 破坏 JSONL）；Pi 轮次终态必须以 `agent_settled` 为准；npm 包名必须是 `@earendil-works/pi-coding-agent`（不是旧名 `@mariozechner/*`）。
  - 禁止 Orca Worker 写入/修改/删除长期记忆（MCP 网关对 `orcaRole === 'worker'` 硬拒绝）。
  - Solo 本机模式必须绑定 `127.0.0.1` + `local_access_token`（`0600`）+ `Host` / WS `Origin` 白名单。
  - Windows 11 是一等公民：严禁依赖 POSIX-only shell 语法，终止子进程树必须使用 Win32 Job Object / POSIX PGID 防孤儿，文件写入统一 UTF-8 无 BOM 与 LF。

---

## 5. 按需阅读路由表（改哪块读哪份文档）

| 你要修改或设计的领域 | 必读权威文档 | 对应验收编号 |
| --- | --- | --- |
| 全局架构 / 目录 / 术语总览 | [docs/architecture.md](docs/architecture.md) | 全部 90 项 |
| UI 视觉风格 / Token / 组件规范 | [docs/design-rules/DESIGN.md](docs/design-rules/DESIGN.md) & [docs/specs/06-web-workbench-ux.md](docs/specs/06-web-workbench-ux.md) | `UX-01 ~ UX-08` |
| Orca 协同 / 双侧 MCP / 队列 / Task Board | [docs/specs/01-orca-collaboration.md](docs/specs/01-orca-collaboration.md) | `CT-01 ~ CT-10` |
| Dify 接入 / Workflow 引擎 / Teammates / RBAC | [docs/specs/02-workflow-and-teams.md](docs/specs/02-workflow-and-teams.md) | `WT-01 ~ WT-11` |
| Pi Harness / 权限门禁 / Model Gateway / Handover | [docs/specs/03-pi-harness-and-proxy.md](docs/specs/03-pi-harness-and-proxy.md) | `RT-01 ~ RT-09` |
| CUA 桌面与浏览器沙箱 / noVNC 接管 | [docs/specs/04-cua-runtime.md](docs/specs/04-cua-runtime.md) | `CUA-01 ~ CUA-08` |
| 托管微应用 / MCP Apps / 权限 Diff / 分享 URL | [docs/specs/05-app-hosting-marketplace.md](docs/specs/05-app-hosting-marketplace.md) | `APP-01 ~ APP-10` |
| 开源复用 / 服务拆分 / Transport / Outbox / Saga | [docs/specs/07-open-source-landscape-and-modular-services.md](docs/specs/07-open-source-landscape-and-modular-services.md) | `SVC-01 ~ SVC-08` |
| 节点连通 / LAN 直连 / 成员共享 / Worktree / 跨平台 | [docs/specs/08-workspace-node-and-cross-platform.md](docs/specs/08-workspace-node-and-cross-platform.md) | `WN-01 ~ WN-09` |
| Memory / 平台知识库 / Skills / 外部 MCP / Scheduler | [docs/specs/09-knowledge-memory-and-scheduler.md](docs/specs/09-knowledge-memory-and-scheduler.md) | `KM-01 ~ KM-08` |
| 威胁模型 / 加密 / 6 步重启对账 / 运维 / 许可证 | [docs/specs/10-security-and-operations.md](docs/specs/10-security-and-operations.md) | `SEC-01 ~ SEC-09` |
| ULID 前缀 / 错误码 / WS 帧 / Port / 表归属正本 | [docs/specs/11-protocol-and-schema-catalog.md](docs/specs/11-protocol-and-schema-catalog.md) | 契约正本 |
| 依赖核实实证与 Spike S1–S8 | [docs/verification/dependency-audit-2026-12-20.md](docs/verification/dependency-audit-2026-12-20.md) | `S1 ~ S8` |

---

## 6. 提交、变更与防漂移协作流程

1. **Git 提交规范**：所有提交必须遵守 [docs/contributing/git-commit-conventions.md](docs/contributing/git-commit-conventions.md)（`<type>(<scope>): <subject>` + `Task/Tests/ADR` Trailers），本地通过 `pnpm hooks:install` 启用 `.githooks/commit-msg` 与 `pre-commit` 守卫。
2. **TODO 与编号驱动**：每个功能 PR 必须关联 [docs/TODO.md](docs/TODO.md) 中的任务 ID，并注明新增或验证的验收测试编号（如 `CT-03`、`UX-08`）。
3. **先改契约再改实现**：涉及服务接口、事件或表结构调整，先更新 `packages/contracts` 与 [方案 11](docs/specs/11-protocol-and-schema-catalog.md)，再改业务服务与前端。
4. **重大架构偏离写 ADR**：若实测或 Spike 推翻了既有方案结论，必须在 `docs/adr/000x-<slug>.md` 记录背景与决策，并同步回写对应 Spec，严禁静默绕过规范。
5. **验证门禁必过**：合并前必须通过 `typecheck`、架构边界检查（`SVC-01 / SVC-08`）、许可证门禁（`SEC-07`）及受影响模块的 L1/L2 自动化测试。
