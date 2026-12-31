# AGENTS.md — `rakko-mates` 工程协作宪法

> **文档版本**：`v1.5` · **更新日期**：`2026-12-31` · **架构基线**：[docs/architecture.md](docs/architecture.md)（`v4.4`）· [ADR-0002](docs/adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) · [ADR-0004](docs/adr/0004-electron-thin-desktop-shell-and-bridge.md)  
> 本文件是所有开发者与 AI 编码会话在 `rakko-mates` 仓库内工作的**强制前置约束**。动手改代码或写方案前，先对照本文件守住架构红线与执行规矩，再按第 6 节路由表按需读取对应 `docs/specs/xx.md`。

---

## 1. 项目定位与当前阶段

- **产品定位**：开源、本地 Agent Desktop 与云端团队双模共存的企业级多 Agent 编排与应用托管平台（`Pi` 主内核基座 + **本地 Worktree / 云端容器沙箱双模工作区** + **LoopForge 风格确定性 SOP 编排** + `Orca` 星型并行协同 + 应用插件托管市场 + `CUA` 能力）。
- **架构形态**：**全栈垂直可拆解模块化单体（Full-Stack Extractable Modular Monolith）**——合起来是单机零配置全功能平台（`apps/solo-daemon` + `apps/web` + `apps/desktop` Electron 薄壳），拆开来每个核心域既是可独立部署的微服务（9 个 `services/*`），也能配极薄壳（`apps/standalone-shell`）独立打包成单品应用（7 个 `packages/ui-*`）。
- **四阶段发布路线（对齐 ADR-0002 ~ ADR-0004）**：
  - **Stage A（已完成 · 企业级 Pi 内核 + 双模工作区 + Module 2 收口 + 轻量生态核）**：P0 断点（真多模态、`ask_user_question_async`、Pi 路径与 `AGENTS.md` 自动注入、审批持久化与重启对账、聊天内嵌应用预览卡、`rakko.ai.stream`/BYOK）+ 双模工作区骨架（`local_dir`/`git_repo` × `local_worktree`/`docker_sandbox` + 沙箱内外分层审批）+ Pi 深度控制力（Auto-Compaction/台账、Turn Queue/Steer、Checkpoint、运维 CLI）+ 轻量 `knowledge-memory`（External MCP + Skills + User/Project 记忆）。
  - **Stage B（已完成 · 含 Wave 1–2 与 B3）**：项目资产中枢与 3 层 LLM Wiki / 原生图谱 / 多空间总书房（`packages/ui-knowledge`）+ `orca-coordinator` + `ui-orca` + `workflow-orchestrator`（含子流程/Overlay/Flow Copilot）+ Wave 1 安全加固 + Wave 2 架构瘦身（`packages/ui-settings-team`、拆解 `knowledge-memory`/`solo-daemon`、Biome 门禁）+ **B3（第 9 自治服务 `services/cua-sandbox` 轻量 `browser_cdp` + `apps/standalone-shell` 三单品真拆隔离壳 `UX-08`）**全部落地。
  - **Stage C（已完成 · 正式原生桌面客户端）**：`apps/desktop`（Electron 薄壳 + `DesktopBridge`，内置受管 Node+Pi、托盘/原生选目录/通知/DPAPI·Keychain 免 Token 鉴权、存储空间与项目内 `.rakko-worktrees/`、本机 Solo ↔ 云端团队一键切换）。
  - **Stage D（下一阶段 · 云端团队分布式与重型扩展）**：Better Auth 5 级 RBAC + PostgreSQL（Schema-per-Service）+ NATS JetStream + `api-gateway` + `node-agent`（`lan_direct` / `member_shared` / Outbound WSS / SSH）+ 企业 IM 渠道 + 按需补齐重型文档知识库（`pgvector`）、可选 `DifyWorkflowAdapter`（`dify_app`）与重型桌面 CUA（noVNC）。
  - 详见 [docs/TODO.md](docs/TODO.md)（`v3.4`）与 [docs/specs/12-mvp-cutline-and-testing.md](docs/specs/12-mvp-cutline-and-testing.md)（`v2.2`）。

---

## 2. 六条顶层架构不变量（绝对不可违背）

1. **宿主权威（Host Authority）**：用户身份、租户归属、权限档位、Orca 派单代次（`dispatch_epoch`）、节点归属与轮次终态全部由 Control Plane / 宿主裁决；绝不信任模型参数自填的 `sessionId / workerId / orgId`。
2. **契约与纯状态机真源**：跨服务通信唯一合法依赖是 `packages/contracts`；Orca 状态、Task Board Kahn 环检测与解锁、双向队列原子操作、Workflow 嵌套/预算护栏、8 维插件权限 Diff 必须留在零 IO 的 `packages/state-machines`。
3. **规范事件流（Canonical Event Log）**：所有 Harness（Pi / Claude / Codex / ACP / CUA）与外部 Dify 流输出统一映射为带单调 `seq` 的事件流，客户端断线重连一律按 `afterSeq` 无感增量补发。
4. **控制面与执行面边界清晰**：Control Plane 绝不假设代码目录、Git、PTY 或 CUA 在本机；所有物理执行经 `NodeExecutor` 按 `node_id` 路由（`local / lan_direct / ssh / remote_node`）。
5. **私有节点默认不越权、共享必强隔离**：个人节点默认 `personal` 仅机主可用；点对点共享（`member_shared`）必须有显式 `wn_share_grants`，且**强制启用访客目录与沙箱隔离**——严禁读取机主私密文件、`~/.ssh` 与机主个人记忆，并支持随时一键吊销。
6. **嵌套、预算与许可证硬护栏**：Workflow ↔ Orca 双向嵌套受 `max_call_depth ≤ 3` 与微美元预算硬熔断；依赖树严禁引入 `AGPL / GPL / SSPL`（特别禁装 `cua-perception`）。

---

## 3. 模块边界、命名与可拆分通信硬规则（CI 机械守卫）

- **包命名与五层单向依赖（DAG）**：
  - 后端服务包名统一为 `@rakko/service-<name>`，前端模块包名统一为 `@rakko/ui-<name>`（与 [scripts/check-arch.mjs](scripts/check-arch.mjs) 机械守卫保持一致）。
  - 模块依赖严格单向向下，禁止反向或同层互引：`L4 装配壳 (apps/*)` → `L3 业务产品域 (orca / workflow / app-hosting)` → `L2 会话与执行域 (session-runtime / cua-sandbox / workspace-node)` → `L1 基础支撑域 (identity-team / model-gateway / knowledge-memory)` → `L0 纯共享基座 (packages/contracts, service-kit, state-machines, design-system, ui-host-sdk)`。
- **后端 9 个自治服务（`services/*`）**：
  - **一包两入口**：每个 `services/<name>/` 必须同时维护 `src/index.ts`（供 `apps/solo-daemon` 进程内装配）与 `src/server.ts`（独立起 HTTP/RPC 进程 + `/healthz` + Outbox Relay），随时可独立启动运行（**SVC-05**）。
  - **零跨服务直引与独占数据层**：严禁 `services/A` 直接 `import` `services/B` 的源码或 `src/db/*`；严禁跨服务数据库 `JOIN` 或读写他服务专属表（每个服务独占表前缀/Schema + 自己的 `outbox_events`）。
  - **双模通信与开发态序列化防线**：同步调用一律走 `@rakko/contracts` 的 `ServicePort`（经 `@rakko/service-kit` 的 `InProcessTransport` / `HttpRpcTransport`）；`InProcessTransport` 在开发与测试态**必须强制执行 Zod / 结构化克隆边界校验**，严禁跨服务传函数引用、数据库连接或共享可变内存对象（确保切分布式零报错，**SVC-02**）。
  - **跨服务一致性禁大事务**：即便 Solo 模式共用同一 SQLite 文件，也严禁单数据库事务同时写两个服务的表；跨服务写编排一律走 `Saga + Idempotency-Key + 逆序幂等补偿`（**SVC-04 / SVC-06**），异步联动一律走同事务 `Transactional Outbox` + `EventBus`（**SVC-03**）。
  - **破除双向循环依赖**：`orca-coordinator` ↔ `workflow-orchestrator` 严禁直接互引，一律经 `OrchestrationBridgePort` 由装配壳注入绑定。
- **前端 7 个自治 UI 包（`packages/ui-*`）与独立单品壳**：
  - 每个 `packages/ui-<x>` **只能依赖** `@rakko/contracts`、`@rakko/design-system`、`@rakko/ui-host-sdk` 及第三方基础库，**严禁跨 `packages/ui-*` 直接导入**（**SVC-01 / SVC-08**）。
  - 每个 UI 包仅导出标准 `ModuleUiManifest`，跨模块跳转/插槽/嵌卡/收件箱接入全部走 `HostShellBridge`。
  - **独立单品装配原则**：任意 `services/<x>` + `packages/ui-<x>` 装入 `apps/standalone-shell` 独立打包时，其依赖的 L1/L2 基础服务必须仅通过 `ServicePort` 配置切换——支持「内嵌轻单机基座（`InProcessTransport`）」或「直连远端共享服务（`HttpRpcTransport`）」，零总壳代码依赖（**UX-08 / SVC-08**）。
- **唯一账本真源**：所有金额与配额统一使用微美元整数 `cost_micros BIGINT`（1 USD = `1_000_000`），严禁浮点存储；四级联预算预留由 `services/model-gateway` 本地事务原子执行（**SVC-07**）。

---

## 4. 分波次实施计划与执行纪律（先合体、锁边界、验真拆、后分布）

> **总策略**：开发运行期**先合体（单机零运维，不在 M0–M4 提前被多容器/NATS/PG 拖慢）**，但架构边界从第一天按**独立模块**机械锁死；通过 **Wave 1 → Wave 4** 逐波交付并真实验证拆分能力。

### 4.1 四阶段实施路线与强制准出门禁（对齐 ADR-0002）

| 阶段 | 对应里程碑与范围 | 核心目标与严格推进顺序 | 强制准出验收（不过不进下一阶段） |
| --- | --- | --- | --- |
| **已完成基线** | **M0 + M1 + M3-03 + M4-03** | Monorepo 底座、`identity-team(Solo)`、`model-gateway`、`workspace-node`、`session-runtime`（Pi + 多 Harness/Handover）、`ui-session`、`app-hosting` + `app-sdk` + `ui-app-hosting`（含 Space/Git 同步）与 Cindy 双主题 UI 刷新 | `pnpm check:arch` / `check:licenses` / `tsc -b` / `vitest` 全绿 |
| **Stage A · 企业级 Pi 内核与双模工作区** *(已完成)* | **A1 ~ A4** | ① **A1（双模工作区底座）**：`local_dir`/`git_repo` × `local_worktree`/`docker_sandbox` + 沙箱内外分层审批；<br>② **A2（P0 断点收口）**：真多模态、`ask_user_question_async`、Pi 路径/`AGENTS.md`、审批持久化、Module 2 预览卡/`ai.stream`/BYOK；<br>③ **A3（Pi 深度控制力）**：Auto-Compaction + 工作台账、Turn Queue + Steer、Checkpoint 回滚、FTS5 搜索与 `backup/restore/doctor` CLI；<br>④ **A4（轻量生态核）**：`knowledge-memory`（External MCP + Skills + User/Project 长期记忆） | `RT-01 ~ RT-09`、`WN-03 ~ WN-07`、`APP-01 ~ APP-11`、`KM-01 / KM-02 / KM-04 / KM-05`、`SEC-03 / SEC-05` 全绿 |
| **Stage B · 项目资产/Wiki + Orca + LoopForge SOP + Wave 2 + B3** *(已完成)* | **B0 ~ B3 + Wave 1–2** | ① **B0–B2.10 + Wave 1–2**：项目资产与 3 层 LLM Wiki / 原生图谱 / 多空间总书房（`ui-knowledge`）+ `ui-settings-team` + Cindy 对齐版 Pi Orca（`ui-orca`）+ LoopForge SOP 引擎（`ui-workflow`、子流程、Overlay、Flow Copilot、Scheduler）+ Wave 1 安全加固 + Wave 2 架构瘦身与 Biome 静态门禁；<br>② **B3**：第 9 自治服务 `services/cua-sandbox` 轻量 `browser_cdp`（11 项 Pi `cua_*` 工具 + Workflow `cua_action`）+ `apps/standalone-shell` 三单品隔离打包验真 | `WT-01 ~ WT-05`、`CT-01 ~ CT-10`、`CUA-01 ~ CUA-08`、`KM-03/06/07`、`SVC-05 ~ SVC-08`、**`UX-08`（单品独立打包）**、`UX-02` 全绿 |
| **Stage C · 正式原生桌面客户端** *(已完成)* | **C1 ~ C2** | 已落地 `apps/desktop`（Electron 薄壳 + `DesktopBridge`，内置受管 Node+Pi）：托盘、原生选目录、OS 通知、DPAPI/Keychain 免 Token 鉴权、全局快捷键、存储空间管理、项目内 `.rakko-worktrees/` 与**本机 Solo ↔ 云端团队双模切换** | Windows 11 / macOS 安装包配置就绪、零明文密钥泄露、本地/云端切换无感 |
| **Stage D · 云端团队分布式与重型扩展** | **D1 ~ D6** *(原 M5+)* | 仅替换基础设施与装配壳：`SQLite → PG Schema-per-Service`、`InProcess → HttpRpc`、`InMemory → NATS JetStream`、`api-gateway + node-agent`、Better Auth 5 级 RBAC、`lan_direct / member_shared / SSH`、企业 IM 渠道；按需补齐重型文档知识库（`pgvector`）、可选 `DifyWorkflowAdapter` 与重型桌面 CUA（noVNC） | 零业务域代码重写完成独立微服务部署；`WN-01 ~ WN-09`、`WT-06 ~ WT-11`、`CUA-01 ~ CUA-08`、`SEC-01 ~ SEC-09` 与双库集成测试全绿 |

### 4.2 每个任务与模块开发的 5 条执行铁律（Definition of Done）

1. **契约先行，禁止倒推**：任何跨服务接口、领域事件、错误码或表结构变更，必须先更新 `packages/contracts` 与 [方案 11](docs/specs/11-protocol-and-schema-catalog.md)，再改业务服务与前端。
2. **默认“明天就要拆开”**：写 `services/*` 时必须同时保持 `index.ts` 与 `server.ts` 可用且不依赖他服务内部状态；写 `packages/ui-*` 时默认它下一秒就会被放进 `apps/standalone-shell` 单独构建。
3. **以 Design Token 为 UI 基线，做功能必同步考虑 UI 与交互**：每个模块的 UI 必须以 `@rakko/design-system` 双主题语义 Token 与 [DESIGN.md](docs/design-rules/DESIGN.md) 为统一设计基线；做任何功能（含契约与后端接口）时必须同步设计对应的界面呈现与交互闭环（状态流转、流式与错误反馈、审批/待办进 `Attention Inbox`、进 `apps/standalone-shell` 时的独立可用性）。视觉精细度仍按三步节奏推进：`M0` 素颜连线壳 → `M1/M2` 实用切片 → `M2` 末 v0.1 集中视觉精修，`M3–M5` 复用组件库不返工。
4. **确定性测试优先，不靠真模型碰运气**：状态逻辑放 `packages/state-machines` 配 `fast-check` 属性测试；运行时/Orca/Workflow 集成测试优先使用 `FakeHarnessAdapter` 与黄金 SSE 回放（L1/L2），CI 零联网零 API Key 秒级回归。
5. **收尾必跑机械门禁**：任何实现任务或提交完成前，必须运行 `pnpm check:arch`、`pnpm check:licenses`、`pnpm typecheck`、`pnpm test`（M0 阶段统一执行 `pnpm verify:m0`）并确保全部通过；严禁跳过或屏蔽门禁规则。

### 4.3 编码极简与工程编排纪律（Ponytail + pstack 协同）

- **优先级与防冲突**：`本文第 2–3 节架构红线 > pstack（阶段剧本与实证验收标准） > ponytail（单步实现代码极简约束）`；严禁在同一任务上同时开启 `pstack` 全自动多代理派单与 `ponytail task_to_pr` 两套端到端闭环。若运行环境无对应插件，直接按下方规则执行。
- **按复杂度分级编排（A / B / C 三通道）**：
  - **通道 A · 小改动 / 常规修 Bug（1~3 文件）**：默认仅启用 **`ponytail`**（`full` 档位：`ghost_call({ ghost_id: "ponytail", tool: "activate", args: { level: "full" } })`）直接完成最小修复与单测。**2 次失败熔断**：同一问题连续修 2 轮仍复现时，停止猜源码，切换 **`pstack`** `playbooks/runtime-forensics` + `principles/principle-attack-the-premise` 抓活体证据定位根因。
  - **通道 B · 中型功能 / 跨前后端需求（默认推荐「三明治编排」）**：① **`pstack`** `skills/architect` 先定契约、数据形态与模块边界；② **`ponytail(full)`** 在边界内做最小完整实现；③ **`pstack`** `principles/principle-prove-it-works`（必要时配 `playbooks/visual-parity` 截图核对）实证验收 + **`ponytail review`** 削减冗余 diff，最后跑全量门禁。
  - **通道 C · 大重构 / 阶段级里程碑**：① **`pstack`** `skills/interrogate` / `skills/arena` / `playbooks/prototype` 决策分叉；② `playbooks/multi-phase-plan` + `principle-subtract-before-you-add` + `principle-sequence-verifiable-units` 切分为每步可过门禁的小提交；③ 逐箱用 **`ponytail(full)`** 控体积；④ 阶段末用 **`ponytail audit`** + **`debt`** 清结构膨胀与捷径台账，并做实机/端到端验收。
- **最小完整改动（Ponytail 核心红线）**：
  1. 先查清改动触及的全部调用方、测试、配置与导出，再以最短、一眼可读的 diff 完整解决（不为“以后可能用到”加抽象、包装层、配置开关或冗余样板）。
  2. 复用优先级：`已有仓库代码/组件 > 标准库或平台能力 > 已安装依赖 > 最少自写代码`；绝不为几行逻辑新增第三方依赖。
  3. 已知局限的临时捷径必须留规范注释：`shortcut: <局限>, <何时升级>`，便于后续用 `ponytail` `debt` 统一收敛。
  4. 非平凡逻辑（分支、循环、解析、金额、安全、新脚本/应用）必须配最小测试或断言自检；编码类回复末尾用 1–2 行注明跳过/未检查项及需要用户知晓的风险。
- **绝不可砍（Never Cut）**：信任边界校验、防丢数据错误处理、安全与隔离红线、微美元账本精度、本文第 2–3 节的契约与模块边界不变量，以及用户明确要求的功能。

---

## 5. UI、安全与跨平台禁止清单（Do Not）

- **UI 红线（改 UI 前必读 [docs/design-rules/DESIGN.md](docs/design-rules/DESIGN.md)）**：
  - 禁止把左侧栏做成 Harness / CLI 机器列表；左侧栏必须是任务/项目导向 + 可定制业务导航 + 已钉选托管应用，Harness/模型/节点/共享来源收口到输入框底部胶囊栏。
  - 禁止在组件里硬编码 `#hex`、`rgb()` 或 Tailwind 原始色阶（如 `bg-slate-900`），必须使用 `@rakko/design-system` 双主题语义 Token。
  - 禁止用 `opacity` 模拟灰阶文字、禁止满屏嵌套阴影卡片、禁止同屏多个竞争性加载动画；UI 数字必须 `tabular-nums`，`font-mono` 仅限代码/Diff/路径/ID/分支名。
- **安全与运行红线**：
  - 禁止向任何子进程或托管插件透传真实上游 API Key（统一走短期 `sessionToken` + `model-gateway`）。
  - 禁止使用 Node `readline` 解析 Pi `--mode rpc` 输出（必须使用严格 `\n` LF 分帧，防止 U+2028/U+2029 破坏 JSONL）；Pi 轮次终态必须以 `agent_settled` 为准；npm 包名必须是 `@earendil-works/pi-coding-agent`（不是旧名 `@mariozechner/*`），且须通过 `tools/runtimes/pi` 受管安装，禁止写进业务包依赖。
  - 禁止 Orca Worker 写入/修改/删除长期记忆（MCP 网关对 `orcaRole === 'worker'` 硬拒绝）。
  - Solo 本机模式必须绑定 `127.0.0.1` + `local_access_token`（`0600`）+ `Host` / WS `Origin` 白名单。
  - Windows 11 是一等公民：严禁依赖 POSIX-only shell 语法，终止子进程树必须使用 Win32 Job Object / POSIX PGID 防孤儿，文件写入统一 UTF-8 无 BOM 与 LF。

---

## 6. 按需阅读路由表（改哪块读哪份文档）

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

## 7. 提交、变更与防漂移协作流程

1. **Git 分支与提交规范**：
   - **模块分支策略**：每个大的功能模块必须新建独立模块主分支 `module/<模块>/main`（如 `module/contracts/main`、`module/orca/main`）；其下各子功能从对应模块主分支拉出，命名为 `module/<模块>/feature/<特性>`（如 `module/orca/feature/task-board-dag`），完成后先合回 `module/<模块>/main`，验收通过再合回主干（Git `files` 引用后端不允许 `module/<模块>` 与 `module/<模块>/feature/*` 共存，故模块主分支统一带 `/main`）。
   - **提交信息规范**：所有提交必须遵守 [docs/contributing/git-commit-conventions.md](docs/contributing/git-commit-conventions.md)（`<type>(<scope>): <subject>` + `Task/Tests/ADR` Trailers），本地通过 `pnpm hooks:install` 启用 `.githooks/commit-msg` 与 `pre-commit` 守卫。
2. **TODO 与编号驱动**：每个功能 PR 必须关联 [docs/TODO.md](docs/TODO.md) 中的任务 ID，并注明新增或验证的验收测试编号（如 `CT-03`、`UX-08`），完成后同步勾选 `docs/TODO.md`。
3. **先改契约再改实现**：涉及服务接口、事件或表结构调整，先更新 `packages/contracts` 与 [方案 11](docs/specs/11-protocol-and-schema-catalog.md)，再改业务服务与前端。
4. **重大架构偏离写 ADR 与文档版本化**：若实测或 Spike 推翻了既有方案结论，必须在 `docs/adr/000x-<slug>.md` 记录背景与决策，并同步回写对应 Spec 与提升文档版本号（`vMajor.Minor`），同时更新 [docs/architecture.md](docs/architecture.md) 索引表，严禁静默绕过规范。
5. **验证门禁必过**：合并前必须通过 `typecheck`、架构边界检查（`SVC-01 / SVC-08`）、许可证门禁（`SEC-07`）及受影响模块的 L1/L2 自动化测试。

---

### 文档修订记录（AGENTS.md）

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| `v1.5` | `2026-12-31` | 同步 Stage B3 已完成（全部 9/9 自治服务含 `cua-sandbox` + `apps/standalone-shell` 三单品真拆验真），对齐 `architecture.md v4.4` 与 `TODO.md v3.4` |
| `v1.4` | `2026-12-31` | 同步 Stage A / B0–B2.10 / C 与 Wave 1–2 已完成状态，更新当前聚焦为 Stage B3，对齐 `architecture.md v4.3` 与 `TODO.md v3.3` |
| `v1.3` | `2026-12-31` | 升级第 4.3 节为 Ponytail + pstack 分级编排纪律（A/B/C 三通道、优先级与 2 次失败熔断） |
| `v1.2` | `2026-12-29` | 对齐 ADR-0002：升级为 Stage A–D 四阶段路线、纳入 `apps/desktop` 双模壳与双模工作区、增加文档版本化纪律 |
| `v1.1` | `2026-12-28` | 聚焦 v0.1 模块推进顺序，新增第 4.3 节 Ponytail 编码极简纪律与分支 `/main` 规范 |
| `v1.0` | `2026-12-20` | 初始工程协作宪法、6 条顶层不变量与机械边界守卫规则 |
