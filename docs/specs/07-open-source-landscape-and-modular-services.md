# 方案 7：开源生态复用评估与 Monorepo 可独立服务化架构设计（L2 Technical Spec）

> **文档版本**：`v1.0` · **更新日期**：`2026-12-20` · **状态**：`Active`  
> **上游总览**：[docs/architecture.md](../architecture.md) · **统领全部模块**：`services/*` + `packages/contracts` + `packages/service-kit` + `apps/*`

---

## 第一部分：开源生态调研 —— 能不能直接二次开发？

### 1.1 诚实结论：没有“现成一整套”，但有“黄金积木组合拳”

调研 2025–2026 年主流开源生态后，结论非常明确：
- **目前不存在任何一个单一开源完整应用**同时覆盖你的 6 大需求（Pi/多 Harness 编码 + Orca 并行 Worktree 协同 + 可视化 Workflow 编排 + 并行 Docker CUA 沙箱 + 双层团队化 RBAC + HTML 应用插件托管与独立分享市场）。
- 开源项目明显分化为 **“本地编码协同阵营”** 与 **“云端低代码工作流阵营”**，且多个热门项目存在**商业许可证限制**或**强耦合历史包袱**。
- **最优性价比策略（省 60%+ 开发量、零许可风险）**：
  > **核心编排与统一网关自研（极轻量干净的 TypeScript Monorepo）+ 底层重资产能力直接集成 100% MIT / Apache-2.0 顶级开源项目**，避免 Fork 巨型耦合仓库反被历史包袱拖死。

### 1.2 候选完整应用评估（为何不建议整库直接 Fork）

| 开源项目 | 许可证 | 技术栈 | 与 `rakko-mates` 重合部分 | 关键缺口与直接二开风险 | 建议定位 |
| --- | --- | --- | --- | --- | --- |
| **`Tencent/LoopForge`** | **MIT（已核实）** | Go 1.26 (Gin/GORM/MySQL) + Web | 10 种 CLI（含 Pi）+ LOOP 交付图 + 人工打回返工 + Runner 池 + 外部用量回流 + IM | Go + MySQL 单体与可拆解 TS 微服务 Monorepo 冲突；无 Orca 双向队列/多 Worktree 协同、无 CUA 沙箱、无应用插件托管市场、无原生 Dify 节点 | **深度吸收 5 项设计精华**（打回返工/单分支恢复、沙箱外分层审批、`GIT_ASKPASS`、Preview 分离、外部用量回流），不整库 Fork |
| **`makecindy/cindy`** | Apache-2.0 | TS / pnpm / Electron + Host + Mobile | Pi/Claude/Codex/ACP + Handover + Orca + Memory + `cua-driver` + 插件视图（~65%） | 缺可视化 Workflow、缺多用户团队控制面/RBAC、缺 Docker 并行 CUA 池、缺外部分享应用托管；35+ 包深度耦合 Electron 主进程，改造成独立微服务成本高于重写 | **核心架构与契约第一参考源**（可按 Apache-2.0 借鉴思路，不整库 Fork） |
| **`simstudioai/sim`**（Sim Studio） | Core Apache-2.0 / **`ee/` 商业受限协议** | TS / Turborepo / Next.js + ReactFlow + Drizzle + PG + Better Auth | 可视化 Workflow 画布 + Drizzle/PG + Better Auth + MCP | 企业 RBAC/团队特性在 `ee/` 商业许可内；无 Pi/CLI 编码引擎、无 Orca/Worktree、无 CUA、无应用托管 | **参考其 ReactFlow 画布 + Better Auth + Drizzle 工程实践**，严防碰 `ee/` |
| **`langgenius/dify`** | **Modified Apache-2.0（限多租户商业化）** | Python + Next.js | Workflow 画布 + RAG 知识库 + WebApp 分享 | **多租户商业限制**；Python 后端偏向云端对话流，极难改造为本机/混合 Pi+Orca+Worktree+CUA 架构 | **仅借鉴产品交互（知识库/WebApp 发布）**，不 Fork |
| **`coze-dev/coze-studio`** | Apache-2.0 | Go + React | 可视化编排 + 知识库 + 插件框架 | 偏云端 Bot 平台，缺本地编码 Worktree 与多 CLI Harness 协同；Go+TS 双栈增加小团队维护成本 | **参考其画布与插件资产模型**，不 Fork |
| **`generalaction/emdash`** / **`vibe-kanban`** | Apache-2.0 | Electron / Rust + TS | 多 CLI 编码 Agent + Git Worktree + Kanban + SSH | 无 Orca 双向队列/合批、无 Workflow、无 CUA、无团队化与应用托管 | **参考 Worktree + Diff + Kanban 交互** |
| **`anomalyco/opencode`** | MIT | TS / Client-Server | 极干净的无头 Server + 多端客户端解耦编码引擎 + LSP | 偏单 Agent 编码，无多 Agent 协同、Workflow、CUA、托管市场 | **参考无头 Agent Server 与客户端协议设计** |

### 1.3 核实后的「核心自研 + 开源直用」模块级复用清单

> **本节已用源码与官方文档核实**，详见 [依赖核实报告](../verification/dependency-audit-2026-12-20.md)。标注「未核实」的组件只是公认许可证，M0 内由依赖审计脚本（方案 10）自动检查。

| 服务模块 | 决策 | 复用的开源组件（许可证 · 核实状态） | 核实后的关键限制 | 我们自研什么 |
| --- | --- | --- | --- | --- |
| **`session-runtime`** | 直接引入 | **`@earendil-works/pi-coding-agent` 1.10.0**（MIT · 已核实）+ `@anthropic-ai/claude-agent-sdk` | Pi **没有逐次工具审批**，门禁必须自建；`steer` 在当前轮工具调用之后送达；包作用域是 `@earendil-works/*`；版本更新快，需锁版本 | `AgentAdapter`、`rakko-pi-bridge`（自建权限门禁）、规范事件流、Handover |
| **`model-gateway`** | **自研网关恒在，Bifrost 为可选后端** | 自研 TS 网关（复用 `@earendil-works/pi-ai`，MIT · 已核实）；可选 **`maximhq/bifrost`**（Apache-2.0 · 已核实） | Bifrost 开源版**只能单实例**（多节点 + Postgres 不支持）；RBAC / SSO / 审计 / 集群为企业版；无"按运行"预算维度 | `ModelGatewayPort`、**账本与预算计数器（唯一真源）**、三协议薄转换；Bifrost 只做协议与路由执行 |
| **`orca-coordinator`** | 核心自研 | 参考 **`makecindy/cindy`**（Apache-2.0 · 已核实）契约不变量、`vibe-kanban` 交互 | — | 双侧 MCP、Epoch、双向队列、合批、DAG、Control Lease |
| **`workflow-orchestrator`** | **双驱动：Dify 优先接入 + 自有渐进迁移** | M2 优先经 API 对接现有 **Dify Workflow/Agent**；M3 自研画布用 `@xyflow/react`（MIT · **未核实**），图执行与打回返工/外部用量回流借鉴 **`Tencent/LoopForge`**（MIT · 已核实）与 Mastra | 避免整库 Fork Dify/LoopForge；通过统一 `slug` 契约与影子切流平滑迁移 | `DifyWorkflowAdapter`、混合 `dify_app` 节点、与 Orca / CUA 融合的自有图引擎、Shadow Run 切流 |
| **`cua-sandbox`** | 驱动与镜像直接使用，**不 vendor 源码** | **`cua-driver`**（默认 MIT，MCP stdio，macOS / **Windows** / Linux · 已核实）；`trycua/cua-xfce` 镜像（XFCE + noVNC 6901 + `cua-spacesd` gRPC 3211 · 已核实）；Playwright（**未核实**） | **禁止安装 `cua-perception` 扩展（含 AGPL-3.0 模型）**；仓库子目录许可证分散；镜像第三方组件许可证未核实 | `CuaCoordinator`、坐标归一化、dHash 卡死检测、Profile 卷锁、接管租约 |
| **`app-hosting`** | 兼容官方标准 | **`@modelcontextprotocol/ext-apps` 2.2.0**（MIT 与 Apache-2.0 混合，迁移中 · 已核实）；对齐规范 `2026-01-26`；PocketBase 仅借鉴思路（**未核实**） | 规范另有 `draft`，只做兼容预留 | 打包校验、不可变版本、权限复审、四层存储、分享配额 |
| **`identity-team`** | 直接引入核心包 | **`better-auth`**（MIT · 已核实）：organization 含邀请、成员、静态 / 动态角色、Teams | `sso` / `scim` / `stripe` 等子包许可证**未逐包核实**；Solo 模式不依赖其运行 | 5 级角色映射、预算**策略**（非计数）、Control Lease、Solo 固定租户 |
| **事件总线（团队版）** | 默认 NATS JetStream | NATS Server（Apache-2.0 · **未核实**） | — | `EventBus` 接口与 Outbox |

> **关键加分项**：对齐 `@modelcontextprotocol/ext-apps`，托管插件视图未来可天然兼容外部 MCP 宿主。

---
## 第二部分：Monorepo + 每个模块可独立成服务的架构设计

为了同时满足 **“单机个人一键零配置启动（零运维、无 Docker/Redis 门槛）”** 和 **“团队/企业按需把每个模块拆成独立微服务弹性扩缩容”** 两大看似矛盾的目标，我们采用 **「可拆解模块化单体（Extractable Modular Monolith）」** 架构。

### 2.1 三层 Monorepo 目录拓扑（`packages/` · `services/` · `apps/`）

```text
rakko-mates/
├── pnpm-workspace.yaml
├── packages/                              # 纯共享库与全栈独立 UI 模块包
│   ├── contracts/                         # ★ 唯一跨服务契约正本：Port 接口、Zod DTO、Domain Events、错误码
│   ├── service-kit/                       # ★ 统一通信底座：InProcess / HTTP-RPC Transport、EventBus(内存/NATS/Redis)、Outbox、OTel Trace、TenantContext
│   ├── state-machines/                    # 纯函数领域状态机（Orca / DAG / 队列 / Workflow 护栏 / 权限 Diff）
│   ├── app-sdk/                           # @rakko/app-sdk（供托管 HTML 微应用引入）
│   ├── design-system/                     # Cindy 风格双主题语义 Token + 原子 UI 原语
│   ├── ui-host-sdk/                       # ★ 薄宿主契约（HostShellBridge + ModuleUiManifest），让每个模块 UI 可独立成应用
│   └── ui-{session,orca,workflow,cua,app-hosting,knowledge,settings-team}/ # ★ 与后端对应的独立自治 UI 模块包（零跨 UI 直接导入）
│
├── services/                              # ★ 9 个自治业务模块：既可被 solo-daemon 进程内加载，也可各自独立起服务进程！
│   ├── identity-team/                     # 认证(Better Auth)/Org/Workspace/5级RBAC/Teammates/TeamBlueprints/预算策略/Control Lease
│   ├── model-gateway/                     # 模型代理/三协议转译/语义路由/用量账本/成员模型共享（团队可切单实例 Bifrost）
│   ├── knowledge-memory/                  # Memory(Markdown+Worker只读) + 平台 Knowledge Base(FTS5/pgvector) + Skills + MCP Gateway + Scheduler
│   ├── workspace-node/                    # 节点注册与调度(Local/LAN直连/SSH/WSS)/成员 Harness 共享/Git Worktree/Diff/PTY 管理
│   ├── cua-sandbox/                       # DesktopTarget(CDP/HostMutex/Docker+noVNC)/rakko_cua MCP/轨迹审计/容器 GC
│   ├── session-runtime/                   # 会话规范事件流(seq)/AgentAdapter(Pi/Claude/Codex/ACP/CUA-Ext)/Handover/权限与异步提问
│   ├── orca-coordinator/                  # Orca 团队/Worker/Dispatch Epoch/Task Board DAG/双向队列/合批与兜底/双侧 MCP
│   ├── workflow-orchestrator/             # 双驱动(Dify优先+自有引擎)/Checkpoint/Replay-from-Node/HumanGate/嵌套熔断
│   └── app-hosting/                       # 应用打包/内容寻址/不可变版本与通道/隔离 Origin+CSP/四层数据API/分享URL/.rakko包
│
└── apps/                                  # 部署装配壳（只做连线，不写业务逻辑！）
    ├── solo-daemon/                       # 单机合体模式：InProcessTransport + InMemoryEventBus + SQLite WAL，1 个命令全启动
    ├── api-gateway/                       # 团队微服务入口：统一鉴权、WS 实时推送网关、路由分发到独立 services/*
    ├── node-agent/                        # 轻量本机/同网段/远端执行节点（装载 workspace-node + cua-sandbox + runner），支持 LAN 直连与 WSS 外连
    ├── web/                               # Cindy 风格全功能总工作台壳（动态挂载全部 packages/ui-*）
    └── standalone-shell/                  # ★ 极薄单模块独立应用壳：任意 1 个 services/* + 1 个 packages/ui-* 即可独立打包发布成单品！
```

### 2.2 每个 `services/<name>` 的标准内部结构（独立服务模板）

每个服务模块都遵循完全一致的内部约定，保证随时可单独打包镜像独立部署：

```text
services/orca-coordinator/
├── package.json              # name: "@rakko/svc-orca-coordinator"
├── Dockerfile                # 独立容器化镜像入口（仅用于微服务部署模式）
└── src/
    ├── index.ts              # 进程内装配入口：export function createOrcaService(deps): OrcaServicePort
    ├── server.ts             # 独立进程入口：启动 HTTP/RPC Server + /healthz + /metrics + EventBus Subscriber
    ├── domain/               # 业务逻辑（只调 @rakko/state-machines 与注入的外部 Port）
    ├── db/                   # ★ 独占数据层（只含 orca_* 表与自己的 outbox_events，禁止外部导入！）
    └── handlers/             # RPC Handler 与 Domain Event 订阅处理器
```

### 2.3 服务依赖分层与破除循环依赖设计

```mermaid
flowchart TD
    subgraph L4["Layer 4：接入与装配层 (apps/*)"]
        Web["apps/web"]
        GW["apps/api-gateway / apps/solo-daemon"]
        NodeAg["apps/node-agent (本机/SSH/沙箱机)"]
    end

    subgraph L3["Layer 3：编排与产品域"]
        Orca["services/orca-coordinator"]
        WF["services/workflow-orchestrator"]
        Host["services/app-hosting"]
    end

    subgraph L2["Layer 2：会话与执行域"]
        Sess["services/session-runtime"]
        Cua["services/cua-sandbox"]
        WsNode["services/workspace-node"]
    end

    subgraph L1["Layer 1：基础支撑域"]
        IdTeam["services/identity-team"]
        Model["services/model-gateway"]
        KB["services/knowledge-memory"]
    end

    subgraph L0["Layer 0：纯契约与服务底座 (packages/*)"]
        Contracts["@rakko/contracts + @rakko/service-kit + @rakko/state-machines"]
    end

    Web --> GW
    GW --> Orca
    GW --> WF
    GW --> Host
    GW --> Sess
    GW --> IdTeam
    GW --> KB

    Orca --> Sess
    Orca --> WsNode
    Orca --> IdTeam
    WF --> Sess
    WF --> Cua
    WF --> IdTeam
    Host --> Model
    Host --> KB
    Host --> IdTeam

    Sess --> Model
    Sess --> KB
    Sess --> WsNode
    Sess --> Cua
    WsNode <--> NodeAg
    Cua <--> NodeAg

    Orca -.->|"经 OrchestrationBridgePort + EventBus 解耦，无直接代码环"| WF
    WF -.->|"经 OrchestrationBridgePort + EventBus 解耦，无直接代码环"| Orca
    Host -.->|"经 OrchestrationBridgePort 触发获批 Workflow"| WF
```

> **如何优雅破除 `orca-coordinator` ↔ `workflow-orchestrator` 的双向嵌套循环依赖？**  
> 双方**互不导入对方包**！在 `packages/contracts` 中定义抽象 `OrchestrationBridgePort`（仅 2 个方法：`invokeWorkflow`、`invokeOrcaTeam`），在 `solo-daemon` 或 `api-gateway` 装配层/注册中心做运行时绑定，结果异步通过 Event Bus 回传，依赖图保持严格无环（DAG）！

---

## 第三部分：模块间通信机制深度设计（`packages/service-kit`）

要做到「**同一份代码，单机内存零开销直调，团队拆分后毫秒级跨网稳跑**」，模块间通信严格划分为 **三大正交通道**：

### 3.1 通道 1：同步强一致命令 —— 可插拔 Typed RPC（`ServiceTransport`）

适用场景：需要立即获得明确回执的查询与强校验指令（权限校验、创建会话、派单入队、申请 Control Lease、KV 读写）。

```typescript
// packages/contracts/src/ports/orca.ts —— 唯一真源契约
export interface OrcaServicePort {
  sendToWorker(ctx: RequestContext, input: SendToWorkerInput): Promise<SendToWorkerReceipt>;
  updateTaskStatus(ctx: RequestContext, input: UpdateTaskStatusInput): Promise<UpdateTaskStatusResult>;
}
```

- **统一 `RequestContext` 必传头**（无论进程内还是跨网络自动透传）：
  `{ traceId, orgId, workspaceId, actorUserId, actorRole, idempotencyKey?, callContext? }`
- **双实现无缝切换**：
  1. **`InProcessTransport`（Solo 模式）**：在同进程内直接调用目标服务的 Handler，但在测试/开发态强制经过 Zod 序列化边界检查（**防止开发者不小心传函数引用或共享可变对象，确保将来拆服务零报错！**）。
  2. **`HttpRpcTransport`（微服务模式，可选升级 ConnectRPC / gRPC）**：走内网 HTTP/2 `POST /internal/rpc/<service>/<method>`，内置：
     - **Service-to-Service 鉴权**：短期内部 JWT 或 mTLS，防内网横向越权；
     - **幂等键（`Idempotency-Key`）**：对 `create_workers`、`send_to_worker`、`workflow.start` 等写操作防网络重试造成重复派单；
     - **超时 + 退避重试 + 断路器** + **OpenTelemetry `traceparent` 分布式链路追踪**。

### 3.2 通道 2：异步状态联动 —— Event Bus + Transactional Outbox

适用场景：解耦型跨服务事件驱动（例如：Worker 回合结束通知 Orca 结算状态、任务解锁通知前端与 Workflow、Model Proxy 记账通知预算服务熔断、插件下架广播吊销 Token）。

| 部署模式 | 底层 Event Bus 驱动 | 语义保障 |
| --- | --- | --- |
| **Solo 单机模式** | `InMemoryEventBus`（配本地 SQLite `outbox_events` 轮询补偿） | 零外部中间件，重启后未投递的 Outbox 事件自动重放不丢 |
| **Team 微服务模式** | **NATS JetStream（已定稿默认）**（单二进制极轻、支持持久化流/消费组/重放/主题通配；接口层面仍可插拔扩展 Redis Streams） | At-least-once 至少一次投递 + 消费者按 `event_id` 幂等去重 |

**Transactional Outbox 铁律**：
> 任何服务绝不直接“先写库再 `bus.publish()`”。必须在写业务表的**同一个数据库事务**里插入本服务的 `outbox_events(id, topic, payload_json, published_at)`，由后台 Outbox Relay 异步推送至 Event Bus 并标记已发。彻底根治分布式双写不一致！

### 3.3 通道 3：大载荷与实时双向流 —— Data Plane Bypass（绕过事件总线）

以下 4 类高频/大体积流量**严禁塞进 JSON RPC 或 Event Bus**：
1. **模型流式 Token（SSE）**：Harness / Hosted App 直连 `model-gateway` 流式通道，结束后仅发一条轻量的 `usage.incurred` 事件。
2. **终端 PTY 字符流与按需 noVNC 桌面流**：通过 `api-gateway` 的 WebSocket 二进制多路复用通道直通目标 `node-agent`。
3. **二进制文件 / 截图 / `.rakko` 包**：客户端通过控制面签发的短期预签名 URL 直接上传/下载对象存储（单机本地静态流 / 团队 S3·MinIO），服务间只传递 `file_id` 或 `artifact_uri`。
4. **前端实时订阅流**：`api-gateway` 订阅 Event Bus 并结合 `session_events(seq)` 游标，统一以单条 WebSocket 推送给 Web UI。

---

## 第四部分：数据隔离与跨服务演进治理红线

为了确保 Monorepo 里的 9 个服务真的能“说拆就拆”，从 M0 第一天起就要用机械门禁（ESLint `no-restricted-imports` / Dependency Cruiser）钉死 **4 条红线**：

1. **禁止跨服务导入内部代码**：`services/A` 绝不能 `import` `services/B` 的任何文件（只能通过 `@rakko/contracts` 的 Port 与 Event 通信）。
2. **Database-per-Service / Schema-per-Service**：
   - Solo 模式为免运维可共用一个 SQLite 文件（或按需分库），但每个服务的 Repository **只允许访问本服务专属前缀的表**（严禁跨模块 SQL `JOIN`）；
   - Team 模式在 PostgreSQL 中为每个服务分配独立 Schema（`schema_identity`, `schema_orca`, `schema_workflow`, `schema_app` 等）与独立连接账号，需要拆分物理数据库实例时只需改环境变量 `DATABASE_URL`！
3. **契约版本向后兼容**：`@rakko/contracts` 中所有 RPC DTO 与 Domain Event 遵循纯追加兼容（Additive-only），独立升级单个微服务不引发全网雪崩。
4. **可观测性统一**：所有服务统一接入 `@rakko/service-kit` 的结构化日志（自动携带 `traceId / orgId / sessionId / teamId / runId`）与 OpenTelemetry Span，无论合体还是拆分都能一条链路查穿“Web 点击 → Workflow 节点 → Orca 派单 → Pi 执行 → Model Proxy 推理”。

---

## 第五部分：跨服务一致性（事务、预算与幂等）

「每个服务独占数据」意味着**任何跨服务操作都不能依赖数据库事务**。即使 Solo 模式共用同一个 SQLite 文件，也**禁止跨服务事务与 JOIN**，否则拆分时会出错。

### 5.1 Saga：以 `create_workers` 为标准范例

编排者是 `orca-coordinator`，它在自己的库里持久化 Saga 状态，每一步带幂等键 `saga:<sagaId>:<step>`：

| 步骤 | 调用方 → 被调方 | 成功后状态 | 失败补偿 |
| --- | --- | --- | --- |
| 0 | 写 `orca_workers(status=provisioning, saga_id)` | `provisioning` | 删除该行 |
| 1 | `identity-team.checkNodeAccess` | — | 无需补偿 |
| 2 | `workspace-node.createWorktree` | `worktree_ready` | `workspace-node.removeWorktree` |
| 3 | `session-runtime.createSession` | `session_ready` | `session-runtime.closeSession` |
| 4 | 标记 `idle` 并发布 `orca.worker.created` | `idle` | — |

规则：
1. 补偿按逆序执行，补偿本身幂等，失败则重试直至成功，仍失败则置 `provisioning_failed` 并告警，**不得静默丢弃**。
2. 启动对账（方案 10）会扫描超过 5 分钟仍处于 `provisioning` 的行，继续或补偿。
3. `archive_worker`、`end_team`、`workflow.start`、`publish_release` 同样按 Saga 编写，每个都要有补偿表。

### 5.2 预算的归属：计数在执行点，策略在身份域

| 内容 | 归属服务 | 原因 |
| --- | --- | --- |
| 预算**策略**（限额、周期、预警阈值、适用范围） | `identity-team` | 与角色、组织一起管理 |
| 预算**计数器与用量账本**（`budget_counters`、`usage_ledger`） | **`model-gateway`** | 扣减发生在请求路径上，计数器与执行点同库，原子性由本地事务保证，**无需分布式事务** |
| 单次运行预算（`run:<rootRunId>`） | `model-gateway` | 运行开始时由 Orca / Workflow 调用幂等的 `registerRunBudget(rootRunId, capUsd)` 登记 |

流程：
1. `identity-team` 变更策略后发布 `budget.policy.changed`，`model-gateway` 更新本地策略快照。
2. 每次推理请求前，`model-gateway` 在**单个本地事务**内对 org / workspace / user / run 四级计数器做"预留"：`UPDATE ... SET reserved = reserved + :est WHERE spent + reserved + :est <= limit`，四级全部成功才放行。
3. 请求结束按真实用量把预留转为 `spent`，多余部分释放。
4. 任一级触顶，发布 `budget.threshold.reached`（带 scope 与 rootRunId），Orca / Workflow 订阅后暂停对应运行。
5. 使用 Bifrost 作为后端时，**预留与记账仍在我们的网关里完成**，Bifrost 只收到已放行的请求；另为每个 run 签发一把带兜底额度的虚拟 Key，作为第二道保险。

### 5.3 幂等与顺序
- 所有写 RPC 必须带 `Idempotency-Key`，服务端保存 24 小时内的结果，重复请求返回同一回执。
- 事件按 `(aggregate_id, version)` 单调；消费者发现缺口时拉取补齐，不得跳过。
- 时间一律用服务端 UTC 毫秒，不依赖客户端时钟。

---
## 自动化架构守卫测试（SVC-01 ~ SVC-08）

| 编号 | 守卫测试 | 验证核心不变量 |
| --- | --- | --- |
| **SVC-01** | `moduleBoundaryLint.test.ts` | 静态扫描全仓库 import 图：零跨 `services/*` 直接导入、零跨 `packages/ui-*` 直接导入、零循环依赖、`packages/contracts` 零运行副作用 |
| **SVC-02** | `dualTransportParity.test.ts` | 同一组集成用例分别跑在 `InProcessTransport` 与 `HttpRpcTransport` 上，返回结果、错误码与 `traceId` 透传 100% 一致 |
| **SVC-03** | `outboxDeliveryGuarantee.test.ts` | 模拟 Event Bus 短暂宕机后恢复，事务内写入的 `outbox_events` 自动补发且消费者按 `event_id` 幂等不重复执行 |
| **SVC-04** | `rpcIdempotency.test.ts` | 携带相同 `Idempotency-Key` 并发重试 `sendToWorker` / `createWorkers`，仅执行一次并返回一致回执 |
| **SVC-05** | `standaloneServiceBoot.test.ts` | 每个 `services/*/src/server.ts` 均可独立进程启动通过 `/healthz` 探针并响应跨进程 RPC 调用 |
| **SVC-06** | `sagaCompensation.test.ts` | 在 Saga 每一步注入失败，最终状态必为完全成功或完全回滚，无孤儿 Worktree 或 Session；补偿重试幂等 |
| **SVC-07** | `budgetReservationAtomicity.test.ts` | 并发 200 个请求争抢同一 run 的剩余额度，总花费不超过上限；任一级触顶即整体拒绝且预留不泄漏 |
| **SVC-08** | `standaloneModuleAppBoot.test.ts` | 任选单个 `services/*` + 对应 `packages/ui-*` 装入 `apps/standalone-shell`，无总平台依赖即可独立构建并跑通核心端到端用例 |
