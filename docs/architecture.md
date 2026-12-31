# `rakko-mates` 架构设计方案（RFC v4.4）

> **文档版本**：`v4.4` · **更新日期**：`2026-12-31` · **状态**：`Active` · **最新决策**：[ADR-0004](./adr/0004-electron-thin-desktop-shell-and-bridge.md)  
> **定位**：开源、**本地 Agent Desktop 与云端团队双模共存**的企业级多 Agent 编排与应用托管平台。以「**Pi 主内核基座 + 本地 Worktree / 云端容器沙箱双模工作区 + LoopForge 风格确定性 SOP 编排 + Orca 动态并行协同 + 应用插件托管市场 + 统一 CUA 能力**」构成「研发 → 打包版本化 → 托管上架 → 分享复用」的完整闭环，吸收 [makecindy/cindy](https://github.com/makecindy/cindy) 与 [Tencent/LoopForge](https://github.com/Tencent/LoopForge) 的生产级工程经验，从零构建零历史包袱、强契约、可验证的纯净架构。

---

## 1. 核心架构决策全景

| 维度 | 最终架构决策 | 工程价值 |
| --- | --- | --- |
| **部署形态与双模共存** | **Local Desktop + Cloud Team 双模同构**：单机同进程零配置（`apps/solo-daemon` + SQLite WAL + 原生桌面壳 `apps/desktop`），团队版拆分为独立控制面（PostgreSQL + Auth/RBAC）+ 多执行节点；同一桌面客户端支持一键切换/挂载本地 Solo 与公司云端控制面，节点支持 `local` / `docker_sandbox` / **同网段直连（`lan_direct`，mDNS + Ed25519 mTLS）** / `remote_node`（WSS 外连）/ 可选 `ssh`，并提供**成员间模型共享与受控 Harness 委派（`member_shared`）** | 单机开箱即用，团队化无需重写业务，避免 Local 与 Cloud 割裂；局域网内零中转低延迟协同，私有机可按需安全共享给同事且强制隔离宿主隐私 |
| **双模工作区模型** | **项目来源与执行驱动解耦**：项目来源区分 `local_dir`（本机目录）与 `git_repo`（GitHub/GitLab 仓库）；执行驱动统一经 `WorkspaceDriver` 路由至 `local_worktree`（本地默认）或 `docker_sandbox / cloud_runner`（云端容器隔离沙箱），配 `GIT_ASKPASS` 防钓鱼与沙箱内外分层审批 | 本地调试好的单会话、Orca 与 LoopForge SOP 放上云端零代码改写，彻底消除环境漂移与返工 |
| **前端风格与垂直模块独立性** | **Cindy 风格总工作台 + 全栈垂直独立模块**：任务/项目导向左侧栏（绝不堆砌 Harness 列表；引擎/模型/执行工作区/节点收口到输入框胶囊栏）、双主题语义 Token 与扁平边框；每个业务域拥有独立自治 UI 包（`packages/ui-*`）+ 薄宿主契约（`@rakko/ui-host-sdk`）+ 单模块壳（`apps/standalone-shell`） | 既能聚合成统一指挥中心，任意 `services/<x>` + `packages/ui-<x>` 未来也能零改写打包成独立单品应用 |
| **技术栈** | `pnpm` Monorepo · TypeScript + Node.js · React + Vite + Tailwind + React Flow + xterm.js + Tauri/Electron（`apps/desktop`） | 全栈共享 Zod 协议与纯状态机；直接复用官方 MCP / Pi / AI SDK 生态 |
| **实时协议与服务通信** | 对外 WebSocket（JSON-RPC + 单调 `seq` 有序事件流 + PTY + 按需 noVNC）+ REST；内部双模 **Typed RPC（InProcess / HTTP-RPC）+ Transactional Outbox EventBus（单机内存 / 团队 NATS JetStream）** | 单机零配置进程内直调，团队按需拆分为 9 个独立微服务且不丢事件 |
| **默认 Harness 基座** | **以 `pi`（`--mode rpc` NDJSON + 原生 Extension Bridge）为默认主内核基座**，通过统一 `AgentAdapter` 扩展 Claude Code / Codex / ACP / External CUA，并支持跨引擎 **Handover**、Auto-Compaction 台账与排队/Steer 分流 | 避免重复造底层编码 Loop，开箱具备 `steer`、会话树、多模型与扩展能力，同时零锁定 |
| **模型与安全** | 统一 `ModelGatewayPort`：**单机内置轻量 TS Proxy**（零额外进程）↔ **团队版无缝切独立 Go 网关 Bifrost（Apache-2.0）** + 分级权限 + 沙箱内外分层审批 + 异步提问 + 四级联预算熔断 | 密钥隔离、三协议转译、微秒级高并发扩展与精准成本计量 |
| **双层团队化** | **真人组织层**（Org/Workspace/RBAC/共享配额/控制租约）+ **AI 数字团队层**（Teammate 资产 + TeamBlueprint 班底） | 兼顾多人协同安全边界与可复用数字同事资产沉淀 |
| **统一双引擎编排** | **LoopForge 风格自有 SOP 引擎（主线，Stage B）× Orca（Lead-Worker 星型协同 + Task Board DAG）**：自有引擎支持确定性 Script 卡关、人工打回返工（`reject_to_node`）、单分支恢复、Preview 产物直通 Module 2 沙箱、对话按 `workspaceRunId` 借用工作区；`DifyWorkflowAdapter` 作为后续可选 `dify_app` 扩展与 Shadow Run 桥接保留 | 直接聚焦高价值研发/业务 SOP 与动态多 Agent 双向嵌套，不被外部系统前置阻塞 |
| **CUA 统一能力层** | 下层 `DesktopTarget`：**Stage B 先拆轻量 `browser_cdp`**（Playwright DOM/视觉验收，直连 Module 2 与 SOP Preview）；**Stage D 按需补齐**本机互斥锁+虚拟屏 / **Docker+Xvfb+cua-driver+noVNC 沙箱并行桌面** + `cua` SDK 槽；上层双模式（`rakko_cua` MCP 主力 + 外部 CUA Harness） | 高频网页视觉验收低成本先行，重型桌面沙箱不拖慢核心发布 |
| **记忆、知识库与生态** | **分层先行**：① **Stage A 轻量生态核**：跨引擎文件记忆（`Memory`：User/Project，主仓归并，**Orca Worker 只读**）+ `SKILL.md` 技能 + External MCP 渐进式发现网关；② **Stage B 补齐**：Scheduler 定时调度；③ **Stage D 补齐**：平台级重型文档知识库（PDF/MD/表格切片 + FTS5/`pgvector`）与企业 IM `ChannelAdapter` | 单会话 Pi 立即拥有记忆、技能与外部工具生态，重型 RAG 延后不拖慢进度 |
| **产品托管与插件市场** | **静态微应用 + 宿主能力桥（`@rakko/app-sdk`）+ App Spaces & Git 实时同步**：四层隔离数据存储（`kv / records / files / run-refs`）+ 应用专属/挂载知识库；不可变 SemVer + 通道（`draft/beta/stable`）+ 一键回滚 + 8 维权限增量复审；支持**工作台侧栏/对话嵌卡 / 独立托管分享 URL（含配额限流与访客 BYOK 透传）/ 离线 `.rakko` 包** | 在系统内研发的 HTML/React 应用无需自建后端即可落地真实业务数据与 AI 能力，安全管控版本并分享使用 |

### 六条顶层架构不变量

1. **宿主权威（Host Authority）**：身份、归属、权限档位、派单代次、节点归属和终态全部由 Control Plane / 宿主代码裁决，绝不信任模型参数自填的 ID。
2. **协议与状态机纯化**：Orca 状态、Task Board DAG 环检测与解锁、双向队列原子操作、Workflow 图校验与嵌套护栏全部沉淀在零 IO 的 `packages/state-machines`，前后端共用同一真源。
3. **统一规范事件流（Canonical Event Log）**：所有 Harness（Pi / Claude Code / Codex / CUA）输出统一规范化为带单调 `seq` 的事件流，支撑断线续传、多人围观与跨引擎 Handover。
4. **控制面与执行面边界清晰**：控制面只管编排、状态、鉴权与路由，绝不假设文件或子进程一定在同机；所有磁盘/Git/PTY/CUA 物理操作经 `NodeExecutor` 接口路由到指定 `node_id`。
5. **私有节点默认不越权、共享必强隔离**：个人电脑注册的 Execution Node 默认 `personal`（强绑定 `owner_user_id` 不可被他人调度）；仅当机主显式签发 `member_shared` 授权（`wn_share_grants`）或注册为 `workspace_shared` 才允许协同，且 `member_shared` 委派必须启用访客工作目录/沙箱硬隔离（严禁读取机主私密文件、`~/.ssh` 与机主个人长期记忆）并支持随时一键吊销。
6. **嵌套与成本硬护栏**：Workflow ↔ Orca 双向嵌套受 `max_call_depth`（默认 3）、`max_steps` 与 `budget_cap_usd` 硬约束，越界自动熔断并保留 Checkpoint 供人类审批放行。

---

## 2. 系统总体架构

![rakko-mates 系统架构全景图](./assets/rakko-mates-architecture.svg)

> 高清图：[rakko-mates-architecture.png](./assets/rakko-mates-architecture.png) · 矢量源文件：[rakko-mates-architecture.svg](./assets/rakko-mates-architecture.svg)

> **命名映射**：下方 Mermaid 为逻辑视图。落地到仓库时，`WorkflowEng / OrcaEng / SessMgr / ModelProxy / CapSvc / HostSvc / OrgSvc` 分别对应 `services/workflow-orchestrator / orca-coordinator / session-runtime / model-gateway / knowledge-memory / app-hosting / identity-team`，执行面对应 `services/workspace-node`、`services/cua-sandbox` 与 `apps/node-agent`。服务划分与通信规则以 [方案 07](./specs/07-open-source-landscape-and-modular-services.md) 为准。

```mermaid
flowchart TD
    subgraph Clients["客户端与工作台层 (React + Vite)"]
        OrcaUI["Orca 协同主视图 (Lead + 并行 Worker + 队列控制)"]
        FlowUI["Workflow 编排画布 (React Flow <-> YAML/JSON)"]
        BoardUI["Task Board & DAG 视图"]
        CodeCuaUI["编程工作区 (Worktree Diff / xterm) + CUA 实时接管屏"]
        AdminUI["团队与控制台 (Org/RBAC / Teammates / Model Proxy / Memory / Cron)"]
    end

    subgraph ControlPlane["Control Plane 控制面 (单机同进程 / 团队独立部署)"]
        WS["Gateway (WS JSON-RPC + Sequenced Stream + REST + Control Lease)"]
        OrgSvc["Org / Workspace / Auth / RBAC & Teammate Registry"]
        WorkflowEng["Workflow Engine (DAG / Checkpoint / HumanGate / 预算熔断)"]
        OrcaEng["Orca Coordinator (Team / TaskBoard DAG / 双向队列 / 合批 / 兜底)"]
        SessMgr["SessionManager (Canonical Log / Handover / 权限策略 / 异步提问)"]
        ModelProxy["Model Proxy (密钥隔离 / 协议转译 / 配额与用量账本)"]
        CapSvc["Capabilities (Memory / Skills / MCP Gateway / Scheduler / ChannelSlot)"]
        HostSvc["App Hosting & Marketplace (版本/通道/权限复审/分享URL/KV桥)"]
        DB["Drizzle Storage (单机 SQLite WAL / 团队 PostgreSQL)"]
    end

    subgraph Nodes["Execution Nodes 执行面 (单机 In-Process / 远端 Outbound WSS / SSH)"]
        LocalNode["Local Execution Node (Pi / Claude / Codex / Git Worktree / PTY / Host CUA)"]
        SshNode["SSH Remote Node (远端代码仓与 Worktree / 远端 Pi)"]
        CuaPool["CUA Sandbox Pool (Docker + Xvfb + cua-driver + Chromium + noVNC)"]
    end

    Clients --> WS
    WS --> OrgSvc
    WS --> WorkflowEng
    WS --> OrcaEng
    WS --> SessMgr
    WS --> HostSvc

    WorkflowEng <--> OrcaEng
    WorkflowEng --> SessMgr
    OrcaEng --> SessMgr
    SessMgr --> ModelProxy
    SessMgr --> CapSvc
    HostSvc --> ModelProxy
    HostSvc --> WorkflowEng

    OrgSvc --> DB
    WorkflowEng --> DB
    OrcaEng --> DB
    SessMgr --> DB
    ModelProxy --> DB
    CapSvc --> DB
    HostSvc --> DB

    SessMgr --> LocalNode
    SessMgr --> SshNode
    SessMgr --> CuaPool
```

---

## 3. Monorepo 仓库结构与包边界

目标全景共 **6 个纯共享与 UI 基座包 + 7 个独立自治模块 UI 包 + 9 个可独立部署的业务服务模块 + 6 个装配应用入口**（详见 [方案 6](./specs/06-web-workbench-ux.md) 与 [方案 7：开源复用与可独立服务化架构](./specs/07-open-source-landscape-and-modular-services.md)），采用「**全栈垂直可拆解模块化单体（Full-Stack Extractable Modular Monolith）**」布局——单机同进程零配置启动，团队版后端可按需拆为独立微服务，任意单个 `services/<x>` + `packages/ui-<x>` + `apps/standalone-shell` 未来亦可独立打包发布为单品应用：

> **当前实施进度对齐（Stage A / B / C + Wave 1–2 全部完成）**：仓库已落地 **6 个纯共享基座包 + 6 个自治 UI 包**（`ui-session`、`ui-orca`、`ui-workflow`、`ui-app-hosting`、`ui-knowledge`、`ui-settings-team`）+ **全部 9 个自治业务服务**（含 Stage B3 新落地的 `services/cua-sandbox` 轻量 `browser_cdp`）+ **4 个应用入口**（`solo-daemon`、`web`、`desktop`、`standalone-shell` 三单品隔离真拆壳），并已完成 Wave 1 安全加固与 Wave 2 架构瘦身。下一步进入 **Stage D** 收口 `packages/ui-cua`、`apps/{api-gateway,node-agent}`、PostgreSQL/NATS 分布式与重型桌面 CUA/KB。

```text
rakko-mates/
├── pnpm-workspace.yaml
├── docs/
│   ├── architecture.md          # 本文档（仓库正式架构 RFC）
│   ├── TODO.md                  # 分阶段工程执行待办清单（含 Spike、UI 三步介入节点与 M0–M5）
│   ├── assets/                  # 系统架构全景图（SVG + 高清 PNG）
│   ├── verification/            # 开源依赖源码与许可证核实报告 + Spike 清单
│   └── specs/01..12-*.md        # 12 份 L2 详细设计方案与工程目录
├── packages/                    # 共享基座库与全栈独立 UI 模块包（零业务后端进程）
│   ├── contracts/               # 唯一允许跨服务引用的契约正本（Port 接口、Zod DTO、Domain Events、错误码）
│   ├── service-kit/             # 双模 Transport(InProcess/HTTP-RPC)、EventBus(内存/NATS/Redis)、Outbox、OTel Trace
│   ├── state-machines/          # 零 IO 纯函数状态机（Orca / DAG / 队列 / Workflow 护栏 / 8维权限 Diff）
│   ├── app-sdk/                 # 供托管 HTML 微应用引入的 @rakko/app-sdk
│   ├── design-system/           # Cindy 风格双主题语义 Token + 原子 UI 原语
│   ├── ui-host-sdk/             # 薄宿主契约（HostShellBridge + ModuleUiManifest），让每个模块 UI 可独立成应用
│   └── ui-{session,orca,workflow,cua,app-hosting,knowledge,settings-team}/ # 7 个自治 UI 模块包（禁止跨 UI 直接导入）
├── services/                    # 9 个自治服务模块（均独占数据 Schema，均含 index.ts 进程内入口 + server.ts 独立进程入口）
│   ├── identity-team/           # 认证(Better Auth)/Org/Workspace/5级RBAC/Teammates/Blueprints/预算/Control Lease
│   ├── model-gateway/           # Model Proxy/三协议桥接/账本/成员模型共享(mg_provider_shares)（团队可切单实例 Bifrost）
│   ├── knowledge-memory/        # Memory(Markdown+Worker只读) + 平台 Knowledge Base(FTS5/pgvector) + Skills + MCP Gateway + Scheduler
│   ├── workspace-node/          # 节点调度(Local/LAN直连/SSH/WSS)/成员 Harness 共享(wn_share_grants)/Git Worktree/Diff/PTY
│   ├── cua-sandbox/             # DesktopTarget(CDP/HostMutex/Docker+noVNC)/rakko_cua MCP/轨迹审计/GC
│   ├── session-runtime/         # 规范事件流(seq)/AgentAdapter(Pi基座+Claude/Codex/ACP/CUA-Ext)/Handover/权限
│   ├── orca-coordinator/        # Orca 团队/Worker/Dispatch Epoch/Task Board DAG/双向队列/合批与兜底/双侧 MCP
│   ├── workflow-orchestrator/   # 双驱动(Dify优先+自有引擎)/Checkpoint/Replay-from-Node/HumanGate/嵌套护栏
│   └── app-hosting/             # 打包校验/不可变 SemVer 与通道/隔离 Origin+CSP/四层数据API/分享URL/.rakko包
└── apps/                        # 部署装配壳（只做连线，不含业务逻辑）
    ├── solo-daemon/             # 单机合体启动器（InProcessTransport + InMemoryEventBus + SQLite WAL）
    ├── api-gateway/             # 团队微服务网关（鉴权 + WS 推送 + 路由分发）
    ├── node-agent/              # 轻量本机/同网段/远端执行节点（支持 LAN 直连 mDNS+mTLS 与 Outbound WSS）
    ├── web/                     # Cindy 风格全功能总工作台壳（动态挂载全部 packages/ui-*）
    ├── desktop/                 # 原生桌面客户端薄壳（Tauri/Electron，内置受管 Node+Pi，支持 Local Solo ↔ Cloud Team 双模切换）
    └── standalone-shell/        # 极薄单模块独立应用壳（任意 1 个 services/* + 1 个 packages/ui-* 独立打包发布）
```

---

## 4. 核心深潜一：Pi 默认基座与多 Harness 运行时

### 4.1 为什么选择 `pi` 作为默认 Harness 基座

- **标准进程间契约**：`pi --mode rpc` 提供轻量、干净的 NDJSON stdio RPC 协议，天然适合由 `Execution Node` 按会话托管、支持多会话隔离与空闲回收。
- **开箱即用的高级原语**：原生支持 `steer`（同轮插话）、会话树 JSONL（便于分支回溯）、上下文压缩、多模型供应商接入（直接对接 `rakko` Model Proxy）以及 TypeScript 原生 Extension 机制。
- **零锁定架构**：`services/session-runtime` 仍以标准 `AgentAdapter` 封装 `pi`，通过 `rakko-pi-bridge` 扩展注入 Orca / CUA / Memory / Permission MCP 工具；后续接入 `claude-code`、`codex`、`acp`、`cua-external` 完全平等并存。

### 4.2 统一 `AgentAdapter` 契约与跨引擎 Handover

```typescript
export type HarnessKind = 'pi' | 'claude-code' | 'codex' | 'acp' | 'cua-external';
export type PermissionMode = 'read-only' | 'workspace-write' | 'full-access';

export interface StartSessionInput {
  orgId: string;
  workspaceId: string;
  sessionId: string;
  actorUserId: string;
  harness: HarnessKind;
  teammateId?: string;
  nodeId: string;
  workingDir: string;
  modelRef: { providerId: string; modelId: string; reasoningEffort?: string };
  permissionMode: PermissionMode;
  systemAppendix?: string;
  mcpEndpoints: McpEndpointSpec[]; // orca_lead / orca_worker / cua / memory / external
  proxyAuth?: { baseUrl: string; sessionToken: string };
  resumeNativeSessionId?: string;
  startupSignal?: AbortSignal;
}
```

- **同引擎续跑**：优先复用 `resumeNativeSessionId`（如 Pi 的 session JSONL 路径或 Claude/Codex 会话 ID），最大化命中 Prompt Cache。
- **中途切换引擎（Handover）**：在会话发送锁保护下，由控制面基于 `session_events` + Worktree Diff 摘要 + Task Board 上下文生成结构化 `HandoverSnapshot`，注入新引擎首轮上下文无缝接棒。

---

## 5. 核心深潜二：Orca 动态协同 × Workflow 确定性编排

### 5.1 双引擎协作定位与双向嵌套

```mermaid
flowchart LR
    Trigger["触发器 (手动 / Cron / Webhook / IM)"] --> WF["Workflow Run (确定性图 + Checkpoint)"]
    WF --> N1["Teammate Agent 节点 (需求澄清 / 结构化拆解)"]
    N1 --> N2["OrcaTeamNode (拉起研发小队动态并行写码 + Worktree隔离 + 自测)"]
    N2 --> N3["CuaNode (Docker沙箱打开应用做端到端视觉验收)"]
    N3 --> Gate{"HumanGate (审批组审阅 Diff 与截图轨迹)"}
    Gate -->|通过| N4["Deterministic 节点 (合并分支 / 创建 PR / 发送通知)"]
    Gate -->|打回| N2
```

- **Workflow 调 Orca**：`OrcaTeamNode` 以指定 `TeamBlueprint` 启动一支 Orca 团队，将上游变量作为初始目标，支持设定退出条件（Lead 主动收口 / Task Board 全部 `done` / 超时与预算上限），完成后把结构化交付报告与 Worktree 分支信息写入节点输出。
- **Orca 调 Workflow**：Orca Lead 的 `rakko_orca_lead` MCP 可列出并调用当前 Workspace 内已发布的 Workflow（例如 `run_workflow(slug="release-qa-pipeline", inputs={...})`），把高频稳定步骤交给确定性图引擎执行。
- **防递归熔断**：每一次调用携带 `CallContext { rootRunId, callStackDepth, remainingBudgetUsd }`；当 `callStackDepth > maxDepth (默认 3)` 或 `remainingBudgetUsd <= 0` 时，控制面硬拒绝并抛出结构化错误，不进入无限互调。

### 5.2 Orca 双侧 MCP 工具与 7 条契约不变量

| MCP Server | 绑定对象 | 工具清单 |
| --- | --- | --- |
| **`rakko_orca_lead`** | Lead Session | **队伍与模板**：`start_team`、`end_team`、`team_blueprints_list`、`team_blueprints_apply`<br>**成员管理**：`create_workers`、`list_workers`、`update_worker`、`idle_worker`、`archive_worker`<br>**任务板 DAG**：`board_create_tasks`、`board_update_task`、`board_list_tasks`、`board_assign_task`<br>**派单与收敛**：`send_to_worker`、`wait_for_batch`、`read_report`、`read_worker_history`、`run_workflow`<br>**队列原子控制**：`get_worker_queue`、`steer_queued_message`、`update_queued_message`、`merge_queued_messages`、`cancel_queued_message`、`move_queued_message` |
| **`rakko_orca_worker`** | Worker Session | **回报与进度**：`send_to_lead`（支持 `silent`、`delivery`、`task_id`）、`board_report_progress`<br>**只读回溯**：`read_lead_history`（按游标回读，不唤醒 Lead）<br>**自队列整理**：`get_lead_queue`、`update_queued_report`、`merge_queued_reports`、`cancel_queued_report` |

#### Orca 派单、合批与人类介入核心时序

```mermaid
sequenceDiagram
    participant User as 用户 (Web UI)
    participant Lead as Lead Session
    participant Coord as OrcaCoordinator
    participant W1 as Worker 1 (Pi · Worktree A)
    participant W2 as Worker 2 (Pi · CUA 沙箱)

    User->>Lead: 并行开发并验证登录改版
    Lead->>Coord: board_create_tasks(T1:开发, T2:视觉验收[depends:T1])
    Lead->>Coord: create_workers([dev:worktree, qa:cua-sandbox])
    Lead->>Coord: send_to_worker(dev, T1)
    Coord->>Coord: 校验 Lead 身份 -> 生成 dispatch_id #1 -> 事务落库
    Coord->>W1: 派发 #1 (idle -> running)

    Note over User,W1: 人类随时直接介入并加短暂控制租约
    User->>W1: 在 Worker 面板补充边界条件
    Coord->>Coord: 记录 HumanIntervention (同步标记给 Lead)

    W1->>Coord: send_to_lead("T1完成，附单测与Diff")
    Coord->>Coord: 结清 #1 回报义务 (不直接写 idle，等待 turn_end)
    W1-->>Coord: turn_end(ok) -> W1 切回 idle，T1 -> in_review
    Coord->>Lead: 合批窗口/单轮唤醒 Lead (携带 Diff 摘要 + 人类介入提示)
    Lead->>Coord: board_update_task(T1, done) -> T2 自动由 pending 解锁为 ready
    Lead->>Coord: send_to_worker(qa, T2)
    Coord->>W2: 在独立 Docker 沙箱执行 CUA 验收并回传截图轨迹
```

#### 七条自动化契约测试钉死的 Orca 不变量

1. **身份由宿主强绑定**：MCP Bearer Token 决定调用者身份与队伍归属，绝不信任模型参数越权派单或冒充回报。
2. **提示词与工具回执自动对账**：提示词提及的所有字段名与枚举值必须由契约测试对照真实 Zod Output Schema 校验。
3. **派单代次隔离（Epoch Fencing）**：每次真实派发递增 `dispatch_id`，迟到旧轮次错误/回执绝不覆盖新轮次状态。
4. **回报送达 ≠ 轮次完成 + 遗忘兜底**：`send_to_lead` 只结清回报义务；真实终态由 `turn_end` 提交；Worker 忘调 `send_to_lead` 且非手动停止时，宿主自动截取最终输出兜底转交。
5. **队列原子操作**：`update / merge / cancel / move` 在数据库事务内完成，已出队项返回 `ALREADY_DISPATCHED`。
6. **Worker 长期记忆强制只读**：MCP 网关识别 `orcaRole === 'worker'` 硬拒绝 `memory_write / delete / consolidate`。
7. **归档与隔离安全守卫**：归档带未合并 Diff 的 Worktree Worker 或远端/沙箱 Worker 前，须核实进程已停机并明确 Diff 处置策略。

### 5.3 Workflow DSL 规范与 Checkpoint 状态机

Workflow 定义采用纯声明式 JSON/YAML，画布布局坐标放在独立 `ui` 块中，支持无损双向编辑与 Git 版本化：

```yaml
apiVersion: rakko.dev/v1
kind: Workflow
metadata:
  slug: feature-dev-and-qa
  version: 1
  visibility: workspace
limits:
  maxDurationSec: 3600
  maxBudgetUsd: 15.0
  maxCallDepth: 3
inputs:
  requirement: { type: string, required: true }
  repoId: { type: string, required: true }
nodes:
  - id: plan
    type: teammate_agent
    teammateSlug: tech-lead
    outputSchema: { tasks: array }
    ui: { x: 100, y: 120 }
  - id: build_team
    type: orca_team
    teamBlueprintSlug: fullstack-squad
    inputMap:
      goal: "{{ inputs.requirement }}"
      initialTasks: "{{ nodes.plan.output.tasks }}"
    ui: { x: 380, y: 120 }
  - id: visual_qa
    type: cua_action
    desktopTarget: { kind: sandbox_docker, image: "rakko/cua-chrome:latest" }
    prompt: "验证 {{ nodes.build_team.output.previewUrl }} 的核心交互并截图"
    ui: { x: 660, y: 120 }
  - id: review_gate
    type: human_gate
    approverRole: admin
    payload:
      diffRef: "{{ nodes.build_team.output.branch }}"
      cuaTimelineId: "{{ nodes.visual_qa.output.timelineId }}"
    ui: { x: 940, y: 120 }
edges:
  - { from: plan, to: build_team }
  - { from: build_team, to: visual_qa }
  - { from: visual_qa, to: review_gate }
```

- **Checkpoint 断点续跑**：每个节点执行产生一条 `workflow_step_runs` 记录（状态：`queued → running → waiting_human / succeeded / failed / skipped`）。服务重启或人类在 `human_gate` 审批通过后，引擎直接从最后一个未终结节点精确续跑。

---

## 6. 核心深潜三：统一 CUA-Agent 能力层（`services/cua-sandbox`）

### 6.1 两层解耦设计

1. **下层：`DesktopTarget` 隔离目标与并发模型**
   - `browser_cdp`：托管 Playwright/Chromium，支持 DOM 树 + 截屏双模态操作与多上下文并发（优先结构化 DOM 定位，回退像素坐标）。
   - `host_desktop`：本机真实桌面，通过现代 **`cua-driver`（MCP/CLI）** 操控；由本机 Execution Node 持**全局排他互斥锁（同时仅 1 个任务）+ 优先独立虚拟屏 + 紧急接管热键**防止抢占人类键鼠。
   - `sandbox_docker`（并行主力）：基于轻量 Docker 镜像（Ubuntu/Alpine + Xvfb + Openbox + Chromium + `cua-driver` + noVNC/WebRTC）按需拉起隔离桌面容器，**支持 N 个 CUA Worker 同时并行操作**；并预留 `cua_sandbox_sdk` 适配器，后续可无缝对接 `trycua/cua` 的跨 OS VM 沙箱。
2. **上层：双模式 CUA 调度**
   - **MCP 工具模式（默认）**：将分配好的 `DesktopTarget` 暴露为 `rakko_cua` MCP Server，直接挂载到任意多模态 `pi` / Claude / Codex 会话。
   - **专用外部 CUA Harness 模式**：扩展 `AgentAdapter` 支持 `HarnessKind: 'cua-external'`，将独立的视觉 GUI Agent（如 UI-TARS / 自研 CUA 服务）作为标准 Worker 或 Workflow 节点接入。
3. **人工接管与视觉审计护栏**
   - Web UI 通过 WS 代理嵌入沙箱实时画面（noVNC/WebRTC），遇到登录/验证码/高风险确认时自动暂停并通知用户点击「接管键鼠」，操作完毕交还 Agent 继续执行。
   - 每步操作落盘为 `cua_timelines`（截屏前/后快照、点击坐标标注、动作意图、耗时），支持事后逐帧回放审阅。
   - 内置卡死检测（连续 N 步画面哈希无变化）与敏感动作拦截（支付/删库/对外发送强制进 `human_gate`）。

---

## 7. 核心深潜四：产品托管与插件市场（`services/app-hosting`）

把系统内研发出的 HTML / React / Vite 微应用直接转化为**可管控版本、可安全运行、可多渠道分发的产品插件**：

### 7.1 标准应用清单（`rakko.app.json`）与内容寻址打包

```json
{
  "manifestVersion": 1,
  "slug": "invoice-reviewer",
  "name": "发票智能核验助手",
  "version": "1.2.0",
  "entry": "index.html",
  "surfaces": ["sidebar", "chat-card", "standalone-url"],
  "capabilities": {
    "kvStorage": { "scope": "per-user", "maxMb": 10 },
    "aiCompletion": { "allowedTiers": ["fast", "standard"] },
    "workflows": ["invoice-audit-flow"],
    "mcpTools": [],
    "networkDomains": []
  }
}
```

- **不可变版本快照（Immutable Release）**：每次打包计算归档的 `package_sha256` 并存入内容寻址对象层（单机本地目录 / 团队 S3·MinIO），同一 `(app_id, version)` 永久不可篡改。
- **通道指针与一键回滚**：每个应用维护 `draft` / `beta` / `stable` 通道指向具体不可变版本；回滚只需原子切换通道指针并记录审计事件，毫秒生效。
- **权限增量复审（核心安全不变量）**：通过 `packages/state-machines` 的纯函数比对新旧版本 `capabilities` 集合——若无新增权限，已安装用户平滑升级；一旦新版本扩大权限（如新增外网域名、新增 Workflow/MCP/AI 调用），强制冻结自动升级，需用户或团队管理员二次确认批准后生效。

### 7.2 强沙箱隔离与宿主能力桥（`@rakko/app-sdk`）

- **严格同源隔离**：托管 HTML 绝不运行在主工作台 Origin 下，防止 XSS 窃取登录态或 API 凭据：
  - 单机模式：由 Daemon 启动独立静态隔离 Origin（不同本地端口 + 严格 `Content-Security-Policy` + `<iframe sandbox="allow-scripts allow-forms">`）；
  - 团队模式：按版本分配独立隔离域（`https://<slug>-<shortHash>.apps.<domain>`）。
- **受控能力桥（`@rakko/app-sdk`）**：应用通过 `postMessage`（内嵌态）或短期受限 Capability Token（独立分享 URL 态）调用宿主能力，全部在控制面按 `approved_capabilities` 白名单逐项校验并计入 `usage_ledger`：
  - `rakko.kv` / `rakko.records` / `rakko.files`（四层隔离数据存储：轻量键值、可查询结构化业务表含外部分享 `append-only` 模式、受控对象文件，大文件仅以 `file_id` 流转）；
  - `rakko.kb.search`（复用平台级统一知识库：支持应用专属热更新知识库或只读挂载工作区知识库）；
  - `rakko.ai.complete / stream`（经 Model Proxy 转发，插件拿不到真实 API Key；独立分享态可选访客临时 BYOK 内存透传不落库）；
  - `rakko.workflow.run`（仅能触发清单声明且已获批的 Workflow）；
  - `rakko.mcp.call`（仅限获批工具白名单）。

### 7.3 三类分发与分享形态

1. **系统内插件市场（In-App Marketplace）**：研发发布到 Workspace / Org 插件库，团队成员一键安装到工作台侧栏或聊天内嵌交互视图（Plugin View）；团队版支持管理员审批上架、置顶推荐、下架或锁定推荐版本。
2. **独立托管 URL 外部分享（Hosted Share Links）**：为指定版本或通道（如 `stable`）签发分享链接，支持访问策略：`public（公开只读）` / `workspace_members（仅团队登录成员）` / `passcode（口令访问）` + 过期时间 + AI 调用配额上限（防外部访客刷爆模型账单）。
3. **离线 `.rakko` 标准插件包**：一键导出含 `rakko.app.json` + 静态产物 + `SHA256` 校验的 `.rakko` 归档包，支持跨实例离线导入及未来对接公共插件市场。

---

## 8. 核心数据模型（Drizzle 双引擎：SQLite WAL / PostgreSQL）

> 所有业务表统一包含 `org_id`、`workspace_id` 与有序字符串主键（ULID），单机模式下自动填充默认本地组织与工作区，团队版零表结构重构直接切换 PostgreSQL。

```mermaid
erDiagram
    organizations ||--o{ workspaces : owns
    organizations ||--o{ users : includes
    workspaces ||--o{ workspace_members : assigns
    workspaces ||--o{ nodes : registers
    workspaces ||--o{ projects : contains
    workspaces ||--o{ teammates : defines
    workspaces ||--o{ team_blueprints : templates
    workspaces ||--o{ workflows : authors
    workflows ||--o{ workflow_runs : executes
    workflow_runs ||--o{ workflow_step_runs : checkpoints
    projects ||--o{ sessions : runs
    projects ||--o{ worktrees : isolates
    sessions ||--o{ session_events : emits
    sessions ||--o| orca_teams : leads
    orca_teams ||--o{ orca_workers : coordinates
    orca_teams ||--o{ orca_task_nodes : tracks
    orca_task_nodes ||--o{ orca_task_edges : depends_on
    orca_workers ||--o{ orca_dispatches : executes
    sessions ||--o{ orca_message_queue : queues
    sessions ||--o{ cua_sessions : operates
    sessions ||--o{ approvals : requests
    workspaces ||--o{ usage_ledger : meters
    workspaces ||--o{ hosted_apps : publishes
    hosted_apps ||--o{ hosted_app_releases : versions
    hosted_apps ||--o{ hosted_app_installs : installs
    hosted_apps ||--o{ hosted_app_share_links : shares
```

### 关键表职责清单

- **组织与团队资产**：`organizations`、`users`、`workspaces`、`workspace_members`（RBAC 角色）、`teammates`（数字同事定义与工具/Skill/记忆策略）、`team_blueprints`（可复用 Orca 班底模板）、`control_leases`（防多人同时接管同一 Worker 或 CUA 桌面）。
- **执行节点、同网段共享与代码隔离**：`nodes`（`kind: 'local' | 'lan_direct' | 'ssh' | 'remote_node'`, `ownership: 'personal' | 'member_shared' | 'workspace_shared'`, `owner_user_id`, `capabilities_json`）、`wn_share_grants`（成员间受控 Harness 共享授权、访客工作区根目录与限额）、`projects`、`worktrees`。
- **会话与事件真源**：`sessions`（含 `harness`, `native_session_id`, `teammate_id`, `node_id`, `permission_mode`, `last_seq`）、`session_events`（单调 `seq` 增量订阅与 Handover 真源）、`session_handovers`。
- **Orca 协同内核**：`orca_teams`、`orca_workers`、`orca_dispatches`（代次隔离与遗忘汇报状态）、`orca_task_nodes`、`orca_task_edges`（DAG 边）、`orca_message_queue`（双向持久化队列）。
- **Workflow 引擎**：`workflows`（版本化 DSL + UI 布局）、`workflow_runs`（含 `root_run_id`, `call_stack_depth`, `budget_cap_usd`, `spent_usd`）、`workflow_step_runs`（每节点 Checkpoint 输入/输出/错误/重试次数）。
- **CUA 与治理**：`cua_sessions`（绑定 `DesktopTarget` 与沙箱容器 ID）、`cua_timeline_steps`（截图与动作审计）、`approvals`、`async_questions`、`model_providers`、`mg_provider_shares`（成员间模型/配额安全共享，零密钥暴露）、`usage_ledger`、`schedules`、`channel_bindings`（预留 IM 槽）。
- **产品托管与插件市场**：`hosted_apps`（`slug`, `visibility`, `channel_pointers_json`, `status`）、`hosted_app_releases`（不可变 `version`, `package_sha256`, `manifest_json`, `capabilities_json`, `approval_status`, `artifact_uri`）、`hosted_app_installs`（用户/工作区已安装版本与已批准权限快照 `approved_capabilities_json`）、`hosted_app_share_links`（独立分享 URL、`access_policy`, `passcode_hash`, `expires_at`, `quota_usd`, `allow_visitor_byok`）、`hosted_app_kv`、`hosted_app_records`、`hosted_app_files`。
- **平台统一知识库（Knowledge Base）**：`knowledge_bases`（`owner_kind: 'workspace' | 'hosted_app' | 'teammate'`）、`knowledge_documents`、`knowledge_chunks`（单机 FTS5 / 团队 PG `tsvector + pgvector`）。

---

## 9. 分阶段研发路线图（v4.4 · Stage A → Stage D）

坚持 **内核引擎先行、双模同构、每阶段可运行可测试** 的推进节奏（详见 [ADR-0002](./adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) ~ [ADR-0004](./adr/0004-electron-thin-desktop-shell-and-bridge.md) 与 [TODO.md](./TODO.md) `v3.4`）：

| 阶段 | 核心目标与交付包 | 验收标准（Done Definition） |
| --- | --- | --- |
| **已完成基线（M0 / M1 / M3-03 / M4-03）** | Monorepo 骨架、`contracts / service-kit / state-machines / design-system / ui-host-sdk`、`solo-daemon`、`identity-team(Solo)`、`model-gateway`、`workspace-node`、`session-runtime`（Pi + 多 Harness/Handover）、`ui-session`、`app-hosting` + `app-sdk` + `ui-app-hosting`（含 Space/Git 实时同步与 `rakko_app_forge`）及 Cindy 双主题 UI 重构 | `check:arch / check:licenses / tsc -b / vitest` 全绿 |
| **Stage A · 企业级 Pi 内核 + 双模工作区 + 轻量生态核** *(已完成)* | ① 修补所有 P0 断点（真多模态读图、`ask_user_question_async` 接通 Pi、Pi 路径修复与 `AGENTS.md` 自动注入、审批持久化与 6 步崩溃恢复、聊天流内嵌 `app_pack_draft` 预览卡、`rakko.ai.stream` + 访客 BYOK 弹窗）；<br>② 双模工作区定型：项目区分 `local_dir / git_repo`，执行统一 `WorkspaceDriver`（`local_worktree / docker_sandbox` + 沙箱内外分层审批）及本地/云端工作区选取 UI；<br>③ Pi 深度控制力（Auto-Compaction + 工作台账、Turn Queue + Steer 分流、对话+Git Checkpoint 回滚、FTS5 搜索、Markdown 增强、`backup/restore/doctor` CLI）；<br>④ `services/knowledge-memory` 轻量核：External MCP 渐进发现 + Skills + User/Project 长期记忆 | 企业级日常可用的 Pi Agent + 应用托管工作台；`RT-01 ~ RT-09`、`WN-03 ~ WN-07`、`APP-01 ~ APP-11`、`KM-01/02/04/05`、`SEC-03/05` 全绿 |
| **Stage B · 项目资产中枢 + Pi Orca + LoopForge SOP + 多空间知识库 + 轻量 CDP & 单品真拆** *(已完成)* | ① **B0–B2.10 + Wave 1–2**：`asset://` 项目资产与 3 层 LLM Wiki / 原生轻量知识图谱 / 多空间 `KnowledgeVault` 总书房（`packages/ui-knowledge`）+ `packages/ui-settings-team` + Cindy 对齐版 Pi Orca（`orca-coordinator` + `ui-orca`）+ LoopForge SOP 引擎（`workflow-orchestrator` + `ui-workflow` + `sub_workflow` + `capabilityOverlay` + Flow Copilot + `Scheduler`）+ Wave 1 安全加固 + Wave 2 架构瘦身与 Biome 静态检查；<br>② **B3**：第 9 自治服务 `services/cua-sandbox`（轻量 `browser_cdp` + 11 项 Pi `cua_*` 工具 + Workflow `cua_action` 验收）+ `apps/standalone-shell` 三单品零串包独立打包与 `[UX-08]` 守卫 | 项目资产 + 多空间知识库 + 单会话 + Pi 动态小队 + 确定性研发 SOP + 托管应用 + 轻量视觉验收 + 单品真拆全闭环；`KM-03/06/07`、`SEC-08`、`CT-01 ~ CT-10`、`WT-01 ~ WT-05`、`CUA-01 ~ CUA-08`、`UX-02/04/08`、`SVC-05 ~ 08` 全绿 |
| **Stage C · 正式原生桌面客户端（`apps/desktop`）** *(已完成)* | Electron 薄壳 + `DesktopBridge`，内置受管 Node + Pi 运行时：系统托盘、原生目录选择器、OS 通知、DPAPI/Keychain 免 `?token=` 鉴权、全局快捷键、存储空间管理、项目内 `.rakko-worktrees/` 与「本地 Solo ↔ 云端团队」双模切换 | 对标 Cindy / Cursor 的原生 Desktop Agent 客户端正式可运行与打包 |
| **Stage D · 云端团队分布式控制面与重型扩展（原 M5+）** | 零业务重写切换分布式：PostgreSQL（Schema-per-Service）+ NATS JetStream + Better Auth 5 级 RBAC + `api-gateway` + `node-agent`（`lan_direct` mDNS+mTLS / Outbound WSS / `member_shared` 访客沙箱 / 可选 SSH）+ 企业 IM 渠道（飞书/企微/微信）；按需补齐重型文档知识库（`pgvector`）、可选 `DifyWorkflowAdapter`（`dify_app` + Shadow Run）与重型桌面 CUA（`host_desktop` / Docker XFCE + noVNC） | 本地 Desktop 与云端团队双模共存的企业级完整形态；90 项验收全绿 |

---

## 10. L2 详细设计方案、ADR 与文档版本总索引（Master Spec Index）

全套架构已拆解为 **12 份 L2 技术方案 + 4 份 ADR + 2 份实证核实报告**，统一实行 **SemVer 文档版本号治理（`vMajor.Minor`）**，共沉淀 **90+ 项自动化契约、安全、UX 与架构守卫验收标准**：

- **工程协作宪法**：[AGENTS.md](../AGENTS.md)（`v1.5`）
- **工程执行主待办清单**：[TODO.md](./TODO.md)（`v3.4` · Stage A–C & Wave 2 已完成 · 下一步 Stage D）
- **架构决策记录（ADR）**：[ADR-0001 受管 Pi 运行时](./adr/0001-managed-pi-runtime-versioning.md)（`v1.0`）· [ADR-0002 双模工作区、桌面壳与 LoopForge 路线重排](./adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)（`v1.0`）· [ADR-0003 Stage B 项目资产中枢、Pi Orca 与 LoopForge 重排](./adr/0003-stage-b-project-hub-orca-pi-first-and-loopforge.md)（`v1.0`）· [ADR-0004 Electron 薄桌面壳与 DesktopBridge 隔离](./adr/0004-electron-thin-desktop-shell-and-bridge.md)（`v1.0`）
- **UI 设计与提交规范**：[DESIGN.md](./design-rules/DESIGN.md)（`v1.1`）· [git-commit-conventions.md](./contributing/git-commit-conventions.md)（`v1.1`）
- **依赖源码核实报告**：[verification/dependency-audit-2026-12-20.md](./verification/dependency-audit-2026-12-20.md)（`v1.0`）· [verification/docker-sandbox-spike-2026-12-29.md](./verification/docker-sandbox-spike-2026-12-29.md)（`v1.0` · Docker 沙箱跑 Pi 真机验证）

| 方案文档 | 版本 | 覆盖模块 | 核心内容与验收测试 |
| --- | :---: | --- | --- |
| [01-orca-collaboration.md](./specs/01-orca-collaboration.md) | `v1.1` | `services/orca-coordinator`, `workspace-node` | Stage B1 **Cindy 对齐版 Pi Orca**（含 `interrupt_worker`、`hold/release`、`switch_focus`、`set_worker_runtime`、`save_team`、Epoch、合批与 `wait_for_batch`、遗忘兜底、Worktree 合流、人类介入同步；Task Board DAG / Control Lease 按需追加，**CT-01 ~ CT-10**） |
| [02-workflow-and-teams.md](./specs/02-workflow-and-teams.md) | `v1.1` | `services/workflow-orchestrator`, `identity-team` | **LoopForge 风格自有 SOP 引擎为主线（Stage B）+ 可选 `DifyWorkflowAdapter`（Stage D `dify_app` 扩展与 Shadow Run）**、打回返工/单分支恢复、7 类节点、Checkpoint 与 Replay-from-Node、与 Orca 双向嵌套护栏、Teammate/Blueprint、5 级 RBAC 与 Control Lease（**WT-01 ~ WT-11**） |
| [03-pi-harness-and-proxy.md](./specs/03-pi-harness-and-proxy.md) | `v1.1` | `services/session-runtime`, `model-gateway` | `@earendil-works/pi-coding-agent` 主内核基座、真多模态/`ask_user_question_async`、Auto-Compaction 台账与 Turn Queue/Steer、自建 `rakko-pi-bridge` 审批与沙箱内外分层门禁、多 Harness 矩阵、Model Gateway 与微美元账本（**RT-01 ~ RT-09**） |
| [04-cua-runtime.md](./specs/04-cua-runtime.md) | `v1.2` | `services/cua-sandbox`, `session-runtime` | **分层落地**：Stage B3 已交付轻量 `browser_cdp`（`services/cua-sandbox`、Playwright 懒加载、`evaluateCuaChecks`、11 项 Pi `cua_*` 工具与 Workflow `cua_action`）；Stage D 按需补齐 `host_desktop` 与 Docker+Xvfb+noVNC 并行沙箱、禁装 AGPL `cua-perception`（**CUA-01 ~ CUA-08**） |
| [05-app-hosting-marketplace.md](./specs/05-app-hosting-marketplace.md) | `v1.1` | `services/app-hosting`, `knowledge-memory` | 对齐 MCP Apps `2026-01-26`、`rakko.app.json` 与 `.rakko` 安全校验、不可变 SemVer 与通道回滚、8 维权限复审、隔离 Origin+CSP、`@rakko/app-sdk`（含 `ai.stream`/访客 BYOK）、App Spaces 与 GitHub/GitLab 实时同步、`rakko_app_forge` 聊天嵌卡预览（**APP-01 ~ APP-11**） |
| [06-web-workbench-ux.md](./specs/06-web-workbench-ux.md) | `v1.1` | `apps/web`, `apps/desktop`, `apps/standalone-shell`, `packages/design-system`, `packages/ui-*` | 向 Cindy 看齐的双主题语义 Token、双模本地/云端工作区选取交互、7 个自治 UI 模块包 + `HostShellBridge` + `apps/standalone-shell` 单品打包壳 + `apps/desktop` 薄桌面壳（**UX-01 ~ UX-08**） |
| [07-open-source-landscape-and-modular-services.md](./specs/07-open-source-landscape-and-modular-services.md) | `v1.0` | 全仓库（`packages/*`, `services/*`, `apps/*`） | 开源复用策略、全栈垂直可拆解模块化单体（9 自治服务 + 7 自治 UI 包 + `standalone-shell`）、Database-per-Service、双模 Transport + Outbox EventBus、跨服务 Saga 补偿与 `model-gateway` 本地事务预算预留（**SVC-01 ~ SVC-08**） |
| [08-workspace-node-and-cross-platform.md](./specs/08-workspace-node-and-cross-platform.md) | `v1.1` | `services/workspace-node`, `apps/node-agent` | **双模工作区（`local_dir`/`git_repo` × `local_worktree`/`docker_sandbox`/`cloud_runner`/`ssh`）**、统一 `WorkspaceDriver` 与沙箱内外分层审批、同网段 `lan_direct` 与成员共享 `member_shared`、Git Worktree / `GIT_ASKPASS`、PTY 与跨平台工程矩阵（**WN-01 ~ WN-09**） |
| [09-knowledge-memory-and-scheduler.md](./specs/09-knowledge-memory-and-scheduler.md) | `v1.3` | `services/knowledge-memory`, `packages/ui-knowledge` | **分阶段落地**：Stage A 轻量核（User/Project Memory + Skills + External MCP）；Stage B0/B2.8–B2.10 轻量项目资产中枢、**3 层 LLM Wiki（`SCHEMA.md + raw/ + wiki/`）、原生轻量图谱、分级预算摘要注入与多空间 `KnowledgeVault`**；Stage B2 Scheduler；Stage D 重型 PDF/`pgvector` KB 与企业 IM（**KM-01 ~ KM-08**） |
| [10-security-and-operations.md](./specs/10-security-and-operations.md) | `v1.0` | 全系统横切 | STRIDE 威胁模型（Solo 回环防劫持 + 同网段/成员共享客座隔离）、三级执行隔离、静态信封加密、6 步启动/崩溃对账协议、审计与脱敏诊断包、备份恢复、Apache-2.0 与 AGPL 阻断门禁（**SEC-01 ~ SEC-09**） |
| [11-protocol-and-schema-catalog.md](./specs/11-protocol-and-schema-catalog.md) | `v1.9` | `packages/contracts`, `services/*/src/db` | 45 个 ULID 前缀、`RequestContext`（含 `orcaRole`）、23 个标准错误码（含 `STALE_SNAPSHOT` / `HUMAN_TAKEOVER_REQUIRED`）、客户端 WS 帧协议、9+1 服务 `ServicePort` 清单、18 个领域事件主题与分服务表归属正本（含 `cua_takeovers`） |
| [12-mvp-cutline-and-testing.md](./specs/12-mvp-cutline-and-testing.md) | `v2.2` | 交付与质量体系 | Stage A–D 四阶段交付切线（同步 Stage A/B0–B2.10/C 已完成与 Wave 2/B3 当前聚焦）、五层自动化测试金字塔（`FakeHarnessAdapter`、黄金 SSE 回放、Prompt 评测）、PR/Nightly CI 门禁与 Top 8 工程风险对策 |

---

### 文档修订记录（architecture.md）

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| `v4.4` | `2026-12-31` | 完成 Stage B3（第 9 自治服务 `services/cua-sandbox` 轻量 `browser_cdp` + `apps/standalone-shell` 三单品真拆隔离壳），Stage A / B / C 全部收口 |
| `v4.3` | `2026-12-31` | 对齐 Stage A/B0–B2.10/C 及 Wave 1 完成现状，补齐多空间知识库/图谱与 Wave 2 架构瘦身规划，修正全索引版本与 ADR 计数 |
| `v4.2` | `2026-12-30` | 落实 ADR-0004：完成 Stage C 原生 Electron 桌面客户端壳（`apps/desktop`）、`DesktopBridge`、DPAPI/Keychain 加密库与 Local Solo ↔ Cloud Team 双模切换器 |
| `v4.1` | `2026-12-29` | 落实 ADR-0003：Stage B 重排为 B0 项目资产中枢（前置轻量 FTS5 知识库与 `asset://`）→ B1 Cindy 对齐版 Pi Orca → B2 LoopForge SOP 编排 → B3 轻量 CDP + 单品真拆 |
| `v4.0` | `2026-12-29` | 落实 ADR-0002：确立本地 Desktop × 云端团队双模共存、双模工作区（`local_dir/git_repo` × `local_worktree/docker_sandbox`）、LoopForge 自有编排前置与 Dify 降级、新增 `apps/desktop`、升级 Stage A–D 路线与全套文档版本号索引 |
| `v3.0` | `2026-12-20` | 全栈垂直可拆解模块化单体（9 服务 + 7 自治 UI 包 + `standalone-shell`）、同网段 `lan_direct` / `member_shared` 共享与 12 份 L2 Spec 基线 |
