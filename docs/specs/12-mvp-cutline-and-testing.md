# 方案 12：MVP 切线、交付计划、测试策略与风险清单（L2 Delivery Spec）

> **上游总览**：[docs/architecture.md](../architecture.md) · **依赖核实**：[dependency-audit-2026-12-20.md](../verification/dependency-audit-2026-12-20.md)

---

## 1. MVP 切线（先交付高价值闭环，严防范围蔓延）

整套架构覆盖 9 个服务，全部一次性开工必然失控。我们划出清晰的三道发布切线：

| 发布线 | 对应里程碑 | 核心用户价值 | 明确**不做**（延后到后续发布线） |
| --- | --- | --- | --- |
| **v0.1 · 开发者单机并行 + Dify 接入版（MVP 切线）** | **M0 + M1 + M2** | 一条命令启动本机 `solo-daemon` + Web 指挥台；以 Pi 为默认引擎跑通多轮编程与权限审批；Lead 可动态拉起多个 Pi Worker 在独立 Git Worktree 并行开发，配 Task Board DAG、双向队列/合批、Diff 审阅合流与内置终端；**同步接入现成 Dify Workflow/Agent（`DifyWorkflowAdapter` + 统一 SSE 追踪与成本回流）** | 不做自有 Workflow 画布、不做 CUA 沙箱、不做应用托管市场、不做多用户登录与 PostgreSQL、不做远端 SSH/WSS 节点 |
| **v0.2 · 自有编排迁移、CUA 与托管全能单机版** | **M3 + M4** | 补齐自有 React Flow Workflow 编排（含 LoopForge 式打回返工/单分支恢复、`dify_app` 混合节点与 Shadow Run 平滑迁移）、Teammate 资产、Claude Code/Codex 与 Handover、并行 Docker CUA 沙箱与 noVNC 接管、HTML 应用托管与独立分享、跨引擎 Memory/KB/Skills/Scheduler | 仍运行于 Solo 单机模式（SQLite WAL），暂不部署中心 PostgreSQL + NATS 微服务集群 |
| **v0.3 · 团队分布式与同网段/远端节点版** | **M5** | 开启 Better Auth 多人登录 + 5 级 RBAC + PostgreSQL（Schema-per-Service）+ NATS JetStream + 可选单实例 Bifrost + `apps/node-agent`（同网段 `lan_direct` mDNS+mTLS 直连 + Outbound WSS 外连）+ 成员间模型与受控 Harness 共享（`member_shared` 访客沙箱隔离）+ SSH 节点 + 首个 IM 渠道验证 | 暂不做 Bifrost 多节点 HA、移动端原生 App、公共社区插件市场 |

---

## 2. 分阶段估算与前置依赖（基准：1 名资深全栈 + AI 辅助）

> 以下为**工程现实估算**（含契约测试、Windows/Linux 兼容与调试缓冲），具体排期随投入精力与团队规模线性调整。

| 里程碑 | 建议周期 | 前置准入条件 | 关键交付与退出标准 |
| --- | --- | --- | --- |
| **M0 · 骨架、契约与 Spike** | 1.5 ~ 2 周 | 全套 12 份方案审阅通过 | Monorepo 跑通、`contracts / service-kit / state-machines / design-system / ui-host-sdk`、`solo-daemon`、CI 门禁（边界含 UI 零跨模块导入 + 许可证）；**UI 介入节点 1**：向 Cindy 看齐的 1–2 页核心交互原型 + `apps/web` 总壳（接通 WS 与 `afterSeq`）；**完成 Spike S1–S8（含 Dify 实测）** 并回写发现 |
| **M1 · 单会话闭环（Pi + 网关）** | 2 ~ 3 周 | S1、S2、S3 通过 | `session-runtime`（Pi RPC + `rakko-pi-bridge` 自建审批）、`model-gateway`（TS 轻量三协议 + 微美元账本）、`workspace-node`（本机 Worktree + PTY）、Solo 安全回环门禁；**UI 介入节点 2（切片 1）**：独立 `packages/ui-session`（单会话流 + 输入框胶囊选择器 + 审批卡 + `xterm.js` 终端） |
| **M2 · Orca 并行 + Dify 接入（v0.1 MVP）** | 3.5 ~ 4.5 周 | M1 与 S8 验收全绿 | `orca-coordinator`（30 个 MCP 工具、Epoch、队列/合批/兜底、DAG、Saga）、**`DifyWorkflowAdapter`（现成 Dify Workflow/Agent 接入 + SSE 规范化 + 成本回流，`WT-10`）**、Worktree Diff 审阅与合流；**UI 介入节点 2（切片 2）**：独立 `packages/ui-orca`（Orca 分屏/队列/DAG/Diff/Dify 面板）与 `apps/standalone-shell` 单模块打包验收（**UX-08**）；**M2 末进入 UI 介入节点 3（v0.1 发版前视觉精修 + Design System 沉淀）**；**CT-01 ~ CT-10、WT-10、UX-08 全绿** |
| **M3 · 自有 Workflow 迁移与多 Harness** | 3 ~ 4 周 | v0.1 稳定自用 | `workflow-orchestrator` 自有图引擎（Checkpoint + Replay + 打回返工 + `OrcaTeamNode` + `dify_app` 混合节点 + Shadow Run 切流）、Teammates/Blueprints、复用 Design System 实现 React Flow ↔ YAML 画布、Claude Code/Codex + Handover、**WT-01 ~ WT-11 全绿** |
| **M4 · CUA、应用托管与知识库** | 4 ~ 5 周 | S5、S6 通过 | `cua-sandbox`（CDP + `cua-driver` + Docker/noVNC）、`app-hosting`（`.rakko` + `@rakko/app-sdk` 四层存储 + 分享 URL）、`knowledge-memory`（Memory + KB + Skills + MCP Gateway + Scheduler）；复用 Design System 完成 CUA 接管屏、插件市场与管理控制台 |
| **M5 · 团队分布式与远端节点** | 4 ~ 6 周 | S4、S7 通过 | PostgreSQL 双引擎迁移验证、Better Auth 5 级 RBAC、NATS JetStream + HTTP-RPC 独立部署、Bifrost 接入、`node-agent` 同网段 `lan_direct` + WSS + SSH、成员间模型与受控 Harness 共享（`mg_provider_shares` + `wn_share_grants` 访客隔离）、首个 IM 渠道、`packages/ui-settings-team`、**SVC-01 ~ SVC-08、WN-09、SEC-09 全绿** |

---

## 3. 五层自动化测试策略（共 90 项契约/安全/UX 编号）

多 Agent 系统最忌讳“全靠人工点界面 + 每次测试调真模型烧钱还不稳定”。系统建立五层确定性测试体系：

```text
          ▲
         /L5\    Playwright E2E (Web 断线重连 / 多Worker渲染 / 插件沙箱隔离 · Nightly/发版)
        /----\
       /  L4  \  真实基础设施集成 (真 Git Worktree / 真 SQLite&PG / 真 Pi 冒烟 / Docker CUA · Nightly)
      /--------\
     /    L3    \ 提示词行为评测 (静态 Prompt-Schema 对账 + 定期真模型服从率回归)
    /------------\
   /      L2      \ 确定性 FakeHarness + 黄金 SSE 回放 (覆盖 CT/WT/RT/CUA/APP/KM/SVC/SEC · PR 必跑)
  /----------------\
 /        L1        \ 纯函数状态机单测 + fast-check 属性测试 (packages/state-machines · PR 秒级必跑)
/--------------------\
```

### 3.1 确定性假 Harness（`FakeHarnessAdapter`）设计
在 `services/session-runtime` 的测试工具包内提供脚本化 `FakeHarnessAdapter`，无需联网、无需 API Key，按预设剧本精准复现所有生产级棘手边界：
- 按步骤延迟流式吐字；
- 刻意忘记调用 `send_to_lead`（验证兜底汇报）；
- 在新 `dispatch_epoch` 启动后延迟发射旧 epoch 的 `failed`（验证 Epoch Fencing）；
- 声明不支持 `steer`（验证 `steer_fallback_reason` 降级）；
- 触发高危 `tool_call` 与 `ask_user_question_async`（验证审批流与不阻塞队列）；
- 模拟子进程 SIGKILL 崩溃（验证启动对账与 Saga 补偿）。

### 3.2 Model Gateway 黄金样本回放（Golden Fixtures）
为 Anthropic Messages、OpenAI Chat/Responses、Gemini Native 的流式 SSE（含 Thinking、ToolCall、Cache Usage、429 错误）沉淀脱敏黄金录制样本，每次改转译逻辑零成本毫秒级回归。

### 3.3 提示词契约测试（静态 + 定期行为评测）
- **PR 静态门禁（毫秒级）**：解析 Lead/Worker 系统提示词模板，自动核对其中出现的每个工具名、回执字段、错误码均与 `packages/contracts` 的真实 Zod Schema 100% 一致（防止改代码忘改提示词）。
- **发版前行为评测（真模型小样本）**：跑 10–15 条核心场景（如收到 `(Queue note)` 是否先调 `steer_queued_message`、Worker 被拒写记忆是否回传 Lead），服从率不低于 95%。

---

## 4. CI 流水线分层门禁

| 流水线 | 触发时机 | 耗时目标 | 必过检查 |
| --- | --- | --- | --- |
| **PR Fast Gate** | 每次 PR / Push | ≤ 5 分钟 | `pnpm typecheck`；**`SVC-01` 模块边界与无环静态检查**；**`SEC-07` 依赖许可证审计（阻断 AGPL/GPL）**；L1 + L2 全部 Vitest 契约测试；`apps/web` 生产构建 |
| **Cross-OS Nightly** | 每日凌晨 & 发版 Tag | ≤ 25 分钟 | **Windows 11 + Ubuntu + macOS** 三平台矩阵：真实 Git Worktree 测试（含 Windows 句柄与长路径）、锁定版本 `pi --mode rpc` 冒烟、PostgreSQL + NATS 独立服务启动测试（SVC-02/SVC-05/SVC-08）、Playwright E2E（UX-01..08）、Docker CUA 沙箱测试（Linux Runner）、生成 CycloneDX SBOM |

---

## 5. Top 8 工程风险与提前化解对策

| # | 风险点 | 严重度 | 提前化解方案 |
| --- | --- | :---: | --- |
| **R1** | **Pi 上游高频迭代导致 RPC 协议漂移** | 高 | 精确锁版本号；启动 `get_state` 能力探测；升级 Pi 必须走独立 PR 跑通全部 RT 测试与 Windows/Linux 冒烟 |
| **R2** | **Windows 文件锁、长路径与 ConPTY 异常** | 高 | M0 Spike S1 即在 Windows 原生实测；统一 Job Object 杀进程树；删除 Worktree 前先关 PTY 句柄并退避重试；强制 `core.longpaths=true` |
| **R3** | **Bifrost 开源版仅支持单实例且重启内存清零** | 中 | 预算计数与账本真源始终在 `services/model-gateway`；Bifrost 仅作可替换单实例后端，启动自动重放虚拟 Key 与额度 |
| **R4** | **误引入 AGPL 组件（如 `cua-perception`）或越界复用第三方订阅** | 高 | CI 许可证硬门禁拦截 AGPL/GPL；UI 明示第三方 CLI 订阅条款边界，团队池强制使用商业 API Key / 合规端点 |
| **R5** | **SQLite 与 PostgreSQL 行为漂移（JSON / 事务锁 / 并发）** | 中 | 金额统一整数微美元 `cost_micros BIGINT`；严禁 SQLite 方言（如 `rowid`）；Nightly 在 PG 上重跑核心仓储测试 |
| **R6** | **过早按微服务拆着写导致 M0–M2 开发变慢** | 高 | **M0–M4 全部运行在 `apps/solo-daemon` 同进程下（零运维）**，仅靠 ESLint 边界规则 + `@rakko/contracts` 保持可拆性，真正拆部署推迟到 M5 |
| **R7** | **多 Agent + Workflow 循环 + CUA 视觉截屏失控烧光账单** | 高 | `CallContext` 硬限嵌套深度（默认 3）与单次预算；`model-gateway` 本地事务原子预留；dHash 卡死 7 步自动中断；分享链接独立配额 |
| **R8** | **Solo 本机回环被恶意网页跨站劫持** | 高 | 强制 `127.0.0.1` 绑定 + `local_access_token` + `Host`/`Origin` 白名单，从 M1 第一天起以 `SEC-01` 守护 |
