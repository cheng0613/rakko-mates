# 方案 12：MVP 切线、交付计划、测试策略与风险清单（L2 Delivery Spec）

> **文档版本**：`v2.2` · **更新日期**：`2026-12-31` · **状态**：`Active`  
> **上游总览**：[docs/architecture.md](../architecture.md)（`v4.3`）· **架构决策**：[ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) · [ADR-0003](../adr/0003-stage-b-project-hub-orca-pi-first-and-loopforge.md) · [ADR-0004](../adr/0004-electron-thin-desktop-shell-and-bridge.md) · **依赖核实**：[dependency-audit-2026-12-20.md](../verification/dependency-audit-2026-12-20.md)

---

## 1. 四阶段发布切线（v2.0 · 对齐本地 Desktop × 云端双模共存）

整套架构覆盖 9 个服务与 6 个装配壳，采用 **「先打透企业级单机 Pi + 双模工作区，再立 LoopForge/Orca 双编排，再封原生桌面壳，最后零重写切分布式团队云」** 的四道发布切线：

| 发布阶段 | 对应任务集 | 核心用户价值 | 明确**不做**（延后到后续阶段） |
| --- | --- | --- | --- |
| **Stage A · 企业级 Pi 内核 + 双模工作区 + 轻量生态版** *(已完成)* | **已完成 M0/M1/Module 1&2 + A1 ~ A4** | 补齐全部 P0 断点（真多模态、`ask_user_question_async`、Pi 路径/`AGENTS.md`、审批持久化、聊天嵌卡预览/`ai.stream`/BYOK）；落地「本地目录 / 云端 Git 仓库」与「本地 Worktree / Docker 沙箱」双模工作区 + 沙箱内外分层审批；Pi 具备 Auto-Compaction 台账、Turn Queue/Steer、Checkpoint 回滚、FTS5 搜索与备份诊断 CLI；前置 External MCP 渐进发现 + Skills + User/Project 长期记忆 | 不做多用户登录与 PostgreSQL、不做重型 PDF/`pgvector` 知识库、不做 Dify 桥接与重型桌面 noVNC |
| **Stage B · 项目资产中枢 + Pi Orca + LoopForge SOP 全能单机版** *(B0–B2.10 & Wave 1–2 已完成 · 当前推进 B3)* | **B0 ~ B2.10 + Wave 2 *(已完成)* + B3** | 已交付 B0 轻量项目资产中枢、B1 Cindy 对齐版 Pi Orca、B2–B2.10 LoopForge SOP 编排（含子流程/Overlay/Flow Copilot）与 3 层 LLM Wiki/原生图谱/多空间总书房（`packages/ui-knowledge`）、Wave 1 安全加固及 Wave 2 架构瘦身（`packages/ui-settings-team` 抽包 + `knowledge-memory`/`solo-daemon` 拆解 + Biome）；当前推进 **B3 轻量 `browser_cdp` + `apps/standalone-shell` 首次单品真拆打包验收（`UX-08`）** | 仍运行于单机 SQLite WAL；不做重型 PDF/`pgvector` |
| **Stage C · 原生 Desktop Agent 客户端版** *(已完成)* | **C1 ~ C2** | 已落地 `apps/desktop`（Electron 薄壳 + `DesktopBridge`，内置受管 Node+Pi）：托盘、原生选目录、OS 通知、DPAPI/Keychain 免 Token 自动鉴权、全局快捷键、存储空间管理、项目内 `.rakko-worktrees/` 与「本机 Solo ↔ 云端团队」双模切换 | 不改变业务域契约与微服务代码 |
| **Stage D · 云端团队分布式与重型扩展版** | **D1 ~ D6** *(原 M5+)* | 开启 Better Auth 多人登录 + 5 级 RBAC + PostgreSQL（Schema-per-Service）+ NATS JetStream + `api-gateway` + 可选单实例 Bifrost + `apps/node-agent`（云端容器池 / 同网段 `lan_direct` / 成员共享 `member_shared` 访客沙箱 / 可选 SSH）+ 首个企业 IM 渠道；按需启用重型文档知识库（`pgvector`）、可选 `DifyWorkflowAdapter`（`dify_app` + Shadow Run）与重型桌面 CUA（`host_desktop` + Docker XFCE/noVNC） | 暂不做 Bifrost 多节点 HA、移动端原生 App、公共社区插件市场 |

---

## 2. 分阶段估算与前置依赖（基准：1 名资深全栈 + AI 辅助）

> 以下为**工程现实估算**（含契约测试、Windows/Linux 兼容与调试缓冲），具体排期随投入精力与团队规模线性调整。

| 阶段 | 建议周期 | 前置准入条件 | 关键交付与退出标准 |
| --- | --- | --- | --- |
| **已完成基线（M0 + M1 + M3-03 + M4-03）** | 已完成 | S1、S2、S3、S7 通过 | Monorepo、`contracts/service-kit/state-machines/design-system/ui-host-sdk`、`solo-daemon`、`identity-team(Solo)`、`model-gateway`、`workspace-node`、`session-runtime`、`ui-session`、`app-hosting`（含 Space/Git 同步）与 Cindy 双主题 UI 重构全绿 |
| **Stage A · 企业级 Pi 内核 + 双模工作区 + 轻量生态** | 2 ~ 3 周 | 基线测试全绿 | **A1 双模工作区**（`local_dir/git_repo` × `local_worktree/docker_sandbox` + 沙箱内外分层审批 + 双模选取 UI）；**A2 P0 断点收口**（真多模态、`ask_user_question_async`、Pi 路径/`AGENTS.md`、审批持久化/对账、聊天嵌卡/`ai.stream`/BYOK）；**A3 Pi 深度控制力**（Auto-Compaction 台账、Queue/Steer、Checkpoint、FTS5、运维 CLI）；**A4 轻量 `knowledge-memory`**（Memory + Skills + External MCP）；`RT-01..09 / WN-03..07 / APP-01..11 / KM-01,02,04,05 / SEC-03,05` 全绿 |
| **Stage B · 项目资产 + Pi Orca + LoopForge SOP + 轻量 CDP** | 4 ~ 5 周 | Stage A 验收全绿 | B0 轻量项目资产中枢与 FTS5 知识库（**KM-03 / SEC-08**）；B1 Cindy 对齐版 Pi Orca + `ui-orca` + `Attention Inbox`；B2 `workflow-orchestrator` 自有图引擎 + Teammates/Blueprints + Scheduler + React Flow ↔ YAML 画布；B3 轻量 `browser_cdp` + `apps/standalone-shell` 真拆单品打包（**UX-08 / SVC-08**）；`KM-03,06,07 / SEC-08 / CT-01..10 / WT-01..05 / CUA-01 / UX-02,04,08` 全绿 |
| **Stage C · 原生 Desktop 客户端（`apps/desktop`）** | 1.5 ~ 2.5 周 | Stage B 稳定自用 | Tauri/Electron 薄壳、内嵌受管 Node+Pi、系统托盘/原生选目录/OS 通知/免 Token 安全鉴权、Windows/macOS 签名安装包与 Local ↔ Cloud 双模切换 |
| **Stage D · 云端团队分布式与重型扩展** | 4 ~ 6 周 | S4（若启 Bifrost）、S5/S6（若启重型 CUA）、S8（若启 Dify） | PostgreSQL 双引擎、Better Auth 5 级 RBAC、NATS JetStream + HTTP-RPC 独立部署、`api-gateway`、`node-agent`（WSS / `lan_direct` / `member_shared` / SSH）、首个企业 IM 渠道；按需补齐重型文档知识库（`pgvector`）、可选 `DifyWorkflowAdapter` 与重型桌面 CUA（noVNC）；90 项契约全绿 |

---

## 3. 五层自动化测试策略（共 90+ 项契约/安全/UX 编号）

多 Agent 系统最忌讳“全靠人工点界面 + 每次测试调真模型烧钱还不稳定”。系统建立五层确定性测试体系：

```text
          ▲
         /L5\    Playwright E2E (Web/Desktop 断线重连 / 多Worker渲染 / 插件沙箱隔离 · Nightly/发版)
        /----\
       /  L4  \  真实基础设施集成 (真 Git Worktree / 真 Docker 沙箱 / 真 SQLite&PG / 真 Pi 冒烟 · Nightly)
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
- 按步骤延迟流式吐字与多模态输入校验；
- 刻意忘记调用 `send_to_lead`（验证兜底汇报）；
- 在新 `dispatch_epoch` 启动后延迟发射旧 epoch 的 `failed`（验证 Epoch Fencing）；
- 声明不支持 `steer`（验证 `steer_fallback_reason` 降级）；
- 触发高危 `tool_call` 与 `ask_user_question_async`（验证审批流与不阻塞队列）；
- 模拟子进程 SIGKILL 崩溃（验证启动对账与 Saga 补偿）。

### 3.2 Model Gateway 黄金样本回放（Golden Fixtures）
为 Anthropic Messages、OpenAI Chat/Responses、Gemini Native 的流式 SSE（含 Thinking、Multimodal Images、ToolCall、Cache Usage、429 错误）沉淀脱敏黄金录制样本，每次改转译逻辑零成本毫秒级回归。

### 3.3 提示词契约测试（静态 + 定期行为评测）
- **PR 静态门禁（毫秒级）**：解析 Lead/Worker 系统提示词模板，自动核对其中出现的每个工具名、回执字段、错误码均与 `packages/contracts` 的真实 Zod Schema 100% 一致（防止改代码忘改提示词）。
- **发版前行为评测（真模型小样本）**：跑 10–15 条核心场景（如收到 `(Queue note)` 是否先调 `steer_queued_message`、Worker 被拒写记忆是否回传 Lead），服从率不低于 95%。

---

## 4. CI 流水线分层门禁

| 流水线 | 触发时机 | 耗时目标 | 必过检查 |
| --- | --- | --- | --- |
| **PR Fast Gate** | 每次 PR / Push | ≤ 5 分钟 | `pnpm typecheck`；**`SVC-01` 模块边界与无环静态检查**；**`SEC-07` 依赖许可证审计（阻断 AGPL/GPL）**；L1 + L2 全部 Vitest 契约测试；`apps/web` 生产构建 |
| **Cross-OS Nightly** | 每日凌晨 & 发版 Tag | ≤ 25 分钟 | **Windows 11 + Ubuntu + macOS** 三平台矩阵：真实 Git Worktree 测试（含 Windows 句柄与长路径）、锁定版本 `pi --mode rpc` 冒烟、PostgreSQL + NATS 独立服务启动测试（SVC-02/SVC-05/SVC-08）、Playwright E2E（UX-01..08）、Docker 沙箱测试（Linux Runner）、生成 CycloneDX SBOM |

---

## 5. Top 8 工程风险与提前化解对策

| # | 风险点 | 严重度 | 提前化解方案 |
| --- | --- | :---: | --- |
| **R1** | **Pi 上游高频迭代导致 RPC 协议漂移** | 高 | 精确锁版本号（`tools/runtimes/pi/manifest.json`）；启动 `get_state` 能力探测；升级 Pi 必须走独立 PR 跑通 `gate.mjs` 与全部 RT 测试 |
| **R2** | **Windows 文件锁、长路径与 ConPTY 异常** | 高 | 统一 Job Object 杀进程树；删除 Worktree 前先关 PTY 句柄并退避重试；强制 `core.longpaths=true`；Pi 路径按模块根解析不依赖 `cwd` |
| **R3** | **Local Desktop 与 Cloud Team 运行模型割裂（LoopForge Local 教训）** | 高 | Stage A 即落盘双模工作区抽象（`local_dir/git_repo` × `local_worktree/docker_sandbox`），所有上层会话、Orca 与 SOP 引擎只面向统一 `WorkspaceDriver` 契约编程 |
| **R4** | **误引入 AGPL 组件（如 `cua-perception`）或越界复用第三方订阅** | 高 | CI 许可证硬门禁拦截 AGPL/GPL；UI 明示第三方 CLI 订阅条款边界，团队池强制使用商业 API Key / 合规端点 |
| **R5** | **SQLite 与 PostgreSQL 行为漂移（JSON / 事务锁 / 并发）** | 中 | 金额统一整数微美元 `cost_micros BIGINT`；严禁 SQLite 方言（如 `rowid`）；Nightly 在 PG 上重跑核心仓储测试 |
| **R6** | **过早按微服务拆着写导致单机迭代变慢** | 高 | **Stage A–C 全部运行在 `apps/solo-daemon` 同进程下（零运维）**，仅靠 `check:arch` 边界规则 + `@rakko/contracts` 保持可拆性，真正拆分布式推迟到 Stage D |
| **R7** | **多 Agent + SOP 循环 + 视觉截屏失控烧光账单** | 高 | `CallContext` 硬限嵌套深度（默认 3）与单次预算；`model-gateway` 本地事务原子预留；dHash 卡死 7 步自动中断；分享链接独立配额 |
| **R8** | **Solo 本机回环被恶意网页跨站劫持** | 高 | 强制 `127.0.0.1` 绑定 + `local_access_token` + `Host`/`Origin` 白名单，桌面壳走 DPAPI/Keychain 托管凭据，从 M1 起由 `SEC-01` 守护 |

---

### 文档修订记录（12-mvp-cutline-and-testing.md）

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| `v2.1` | `2026-12-29` | 对齐 ADR-0003：Stage B 细化为 B0（项目资产中枢与轻量 FTS5 KB）→ B1（Cindy 对齐版 Pi Orca）→ B2（LoopForge SOP）→ B3（轻量 CDP + 单品真拆） |
| `v2.0` | `2026-12-29` | 对齐 ADR-0002：升级为 Stage A–D 四阶段切线，纳入 `apps/desktop` 与双模工作区，Dify/重型 CUA/重型 KB 移入 Stage D，更新风险 R3 |
| `v1.0` | `2026-12-20` | 初始 v0.1/v0.2/v0.3（M0–M5）交付切线、五层测试策略与风险清单 |
