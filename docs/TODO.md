# `rakko-mates` 工程执行待办清单（Master TODO）

> **对齐基线**：[architecture.md](./architecture.md) + `specs/01..12` + [依赖核实报告](./verification/dependency-audit-2026-12-20.md)  
> **UI 介入策略（三步法）**：`节点 1`（编码前低保真原型 + M0 素颜连线壳）→ `节点 2`（垂直切片同步可用 UI，先实用不抠像素）→ `节点 3`（v0.1 发版前集中视觉精修与 Design System 沉淀，后续复用组件库）。  
> **2026-12-28 聚焦执行顺序**：`M0` + `M1-01~03`（已完成）→ ① `module/session/main`（`M1-04` + `M1-05` + `M3-03` 多 Harness/Handover + `M1-06`）→ ② `module/app-hosting/main`（`M4-03` + `ui-app-hosting`，KB/Workflow/MCP 留 Port 插槽）→ ③ `module/orca/main`（`M2-01` + `M2-03` + `M2-05` 含 `standalone-shell` 真拆验收）→ 下一波补齐 Dify/Workflow、知识记忆与 CUA。

---

## Phase 0 · 前置技术核实 Spike（编码正式底座前完成）

> 目标：在正式搭建服务前把 8 个高风险第三方依赖在本地真实跑通，结果写回对应方案。阶段性实测记录见 [spike-report-2026-12-20.md](./verification/spike-report-2026-12-20.md)。

- [x] **S1 · Pi RPC 跨平台冒烟** *(Windows 11 实测通过；WSL2 待本机启用后补测)*：已实测 `@earendil-works/pi-coding-agent@1.10.0`（`pi --mode rpc`），验证自写严格 LF 分帧 JSONL（含 `U+2028` 无损解析）、`prompt → steer → abort → agent_settled` 与 `stdin EOF` 优雅退出（参考方案 03、08）
- [x] **S2 · Pi 自建权限门禁验证** *(实测通过)*：编写最小 `rakko-pi-bridge` 扩展，验证 `pi.on("tool_call")` 异步回调宿主裁决并返回 `{ block: true, reason }`，确认 `bash` 完全未执行且阻断原因准确回传给下一轮模型（参考方案 03）
- [x] **S3 · Pi 指向本地代理验证** *(实测通过)*：验证 `pi.registerProvider()` 指向本地 `127.0.0.1` 代理，子进程零真实 API Key 环境变量，代理成功截获 `x-rakko-session-token` 与完整流式请求/Usage（参考方案 03）
- [ ] **S8 · 现成 Dify 接口实测** *(v0.1 关键前置 · 待提供 Dify URL 与测试 App Key)*：实测对接你们现有 Dify 实例的 `/v1/workflows/run` 与 `/v1/chat-messages`（SSE 节点流、文件上传 `/v1/files/upload`、`/stop` 中止及 Token/Usage 返回口径）（参考方案 02）
- [ ] **S5 · Windows 本机 `cua-driver` 实测** *(M4 前置 · 本机待安装 Python)*：在交互式桌面会话安装 MIT 版 `cua-driver`（**禁装 AGPL `cua-perception`**），验证 `cua-driver mcp` 截图与点击边界（参考方案 04、08）
- [ ] **S6 · Docker `trycua/cua-xfce` 沙箱实测** *(M4 前置 · 本机待安装 Docker)*：验证 noVNC（6901）与 `cua-spacesd`（gRPC 3211）/ 容器内 `cua-driver mcp` 两条路径，定型 M4 方案（参考方案 04）
- [ ] **S4 · Bifrost 单实例治理实测** *(M5 前置)*：验证虚拟 Key、预算超额返回及进程重启后状态丢失范围，明确启动重放策略（参考方案 03、07）
- [x] **S7 · Better Auth + SQLite 实测** *(实测通过)*：已验证 `better-auth@1.7.31`（MIT）直连 Node 26 内置 `node:sqlite`（零 C++ 编译依赖、原生支持 FTS5），`organization + team + dynamicAccessControl` 自动建齐 10 张表并跑通建组织与工作区；450 个传递依赖 0 AGPL/GPL（参考方案 02、07）

---

## Phase 0.5 · 防跑偏宪法与 UI 介入节点 1（前半段 · 视觉定调原型）

- [x] **GOV-01 · 落地防跑偏入口宪法**：已创建根目录 [AGENTS.md](../AGENTS.md) 与 [docs/design-rules/DESIGN.md](./design-rules/DESIGN.md)（双主题语义 Token、五档中性字色、`tabular-nums` 纪律与模块边界禁令）
- [x] **UI-P0 · 核心 2 页 Cindy 风格交互原型** *(初稿已交付待拍板)*：已通过 OpenDesign 产出可点击原型（新建任务草稿 + 单任务审批/右侧 Diff 终端 + Orca 三 Worker 分屏含同网段 LAN 客座隔离 + Task Board Kanban/DAG + 一键模拟 `apps/standalone-shell` 独立单品壳 + 明暗双主题切换）

---

## M0 · Monorepo 骨架、契约底座与 UI 最薄连线壳（1.5 ~ 2 周）

- [x] **M0-01 · 初始化 pnpm Monorepo 与工程配置**：已落地 `package.json`、`pnpm-workspace.yaml`（含 pnpm 12 `allowBuilds`）、`tsconfig.base.json`、`tsconfig.json`、`vitest.config.ts`、`.gitattributes`（强制 LF）、`.gitignore`、Apache-2.0 `LICENSE` 与基础包骨架
- [x] **M0-01b · 受管 Pi 运行时版本控制（对标 Cindy `tools/runtimes/pi`）**：已落地 [ADR-0001](./adr/0001-managed-pi-runtime-versioning.md)、`tools/runtimes/pi/{manifest.json,ensure.mjs,update.mjs,gate.mjs}`（SHA-512 Fail-Closed + `nodeLinker: hoisted` 可迁移隔离槽 + 8 项实测门禁全绿）与 `services/session-runtime` `PiRuntimeVersionManager` 单元测试
- [x] **M0-02 · 机械架构守卫与 CI PR Fast Gate** *(本机脚本已跑绿；GitHub Actions CI 待初始化 Git 仓库后挂接)*：
  - 已落地 `scripts/check-arch.mjs`（`pnpm check:arch`）：禁止跨 `services/*` 与跨 `packages/ui-*` 直接导入、禁止 UI 硬编码色值、禁止 Pi 适配器使用 `readline`、禁止直接依赖 Pi 与 UTF-8 BOM（**SVC-01 / SVC-08**）
  - 已落地 `scripts/check-licenses.mjs`（`pnpm check:licenses`）：同时审计工作区 `node_modules` 与 `.runtime-cache`，对 **AGPL / GPL / SSPL 及 `cua-perception` 硬阻断**（**SEC-07**）
- [x] **M0-03 · 实现 `packages/contracts`**：ULID 前缀 ID、`RequestContext`、21 个标准错误码、WS 帧 Schema、9+1 `ServicePort` 接口、18 个领域事件 Schema、Workflow DSL v1 与 `rakko.app.json` Schema（参考方案 11）
- [x] **M0-04 · 实现 `packages/service-kit`**：双模 `ServiceTransport`（`InProcessTransport` 带开发态 Zod 边界检查 + `HttpRpcTransport` 带 `Idempotency-Key`）、`EventBus`（`InMemoryEventBus` + NATS 接口）、`Transactional Outbox` Relay、结构化日志与凭据脱敏器、OpenTelemetry Trace（**SVC-02 ~ SVC-04**）
- [x] **M0-05 · 实现 `packages/state-machines` + 单元/属性测试**：Orca Worker 状态机与 Epoch Fencing、Task Board Kahn 环检测与自动解锁、双向队列原子操作、Workflow 图校验与嵌套/预算护栏、8 维插件权限增量 Diff（全部配 `fast-check` 单测）
- [x] **M0-06 · 搭建 `apps/solo-daemon` 最小可运行骨架**：Node 内置 `node:sqlite`（WAL + FTS5）初始化、默认本地租户上下文、WS 网关（`rpc.req/res` + `stream.subscribe(afterSeq)` 补发）、`ping/pong` 与 `/healthz`
- [x] **M0-07 · UI 介入节点 1（后半段）—— `packages/design-system` + `packages/ui-host-sdk` + `apps/web` 最薄素颜连线壳**：落地 Cindy 风格双主题语义 Token 底座、`HostShellBridge / ModuleUiManifest` 契约与三区素颜壳，接通 WS 客户端（指数退避重连 + `afterSeq` 游标补发，**UX-01** 基础验收）

---

## M1 · Pi 单会话闭环 + Model Gateway + 本机工作区（2 ~ 3 周）

- [x] **M1-01 · `services/identity-team`（Solo 模式）**：实现固定本地租户、基础 `audit_logs`、AES-256-GCM 静态凭据加密（Windows DPAPI / macOS Keychain / Linux libsecret）（**SEC-02、SEC-04**）
- [x] **M1-02 · Solo 本机安全回环防线**：强制监听 `127.0.0.1` + `local_access_token`（`0600` 文件）+ `Host` / WS `Origin` 白名单阻断跨站与 DNS Rebinding（**SEC-01**）
- [x] **M1-03 · `services/model-gateway`（单机 TS 实现）**：
  - 短期 `sessionToken` 签发与校验（子进程零真实 Key，**RT-03**）
  - 三大协议全桥接（Anthropic ↔ OpenAI Chat/Resp ↔ Gemini + Ollama）+ 429/5xx 降级链 + 黄金 SSE 录制测试（**RT-04、RT-05**）
  - 微美元 `cost_micros BIGINT` 账本 + 四级本地事务原子预留（**SVC-07**）
- [x] **M1-04 · `services/workspace-node`（本机实现）**：
  - Git Worktree 幂等创建/Diff（含大文件保护）/合流/清理 + Windows 长路径与句柄退避重试（**WN-03 ~ WN-05**）
  - `GIT_ASKPASS` 无令牌宿主桥与精确主机名防钓鱼校验
  - `node-pty`（Windows ConPTY / POSIX PTY）+ 256KB 环形缓冲 + 16ms 背压合并（**WN-07**）
  - Win32 Job Object / POSIX PGID 全进程树防孤儿清理（**WN-06**）
- [x] **M1-05 · `services/session-runtime`（Pi 基座）**：
  - `PiAdapter`（`pi --mode rpc` + 严格 LF JSONL + 16 MiB 宿主保护 + `startupSignal` 取消 + `agent_settled` 终态，**RT-01**）
  - `rakko-pi-bridge` 扩展（MCP 挂载 + 预信任 + 自建 `tool_call` 三档权限门禁 + 沙箱外分层审批/帮我批准 + 敏感路径硬审批 + 异步提问，**RT-02、RT-06**）
  - `FakeHarnessAdapter` 确定性测试替身 + 工具死循环守卫 + Prompt Cache 稳定性验证（**RT-07、RT-09**）
  - 6 步启动/崩溃对账核心骨架（**SEC-03**）
- [x] **M1-06 · UI 介入节点 2（切片 1 · 实用素颜版）**：`packages/ui-session` 独立模块包（新建任务页与输入胶囊、扁平单任务流、同步审批卡、异步提问栏、按需滑出右侧 `xterm.js` 终端）

---

## M2 · Orca 并行协同 + Dify 优先接入 = **v0.1 MVP 切线**（3.5 ~ 4.5 周）

- [ ] **M2-01 · `services/orca-coordinator` 核心引擎**：
  - 连接级 `mcp_binding_token` 宿主强鉴权与双侧 MCP Server（30 个工具：Lead 23 + Worker 7，**CT-01、CT-02**）
  - `create_workers` / `archive_worker` 跨服务 Saga 与逆序幂等补偿（**SVC-06**）
  - `Dispatch Epoch` 代次隔离、回报送达 ≠ 轮次完成、`CapturedTextBuffer` 遗忘兜底（手动停止免兜底，**CT-03、CT-04**）
  - 双向持久化队列原子编辑/合并/撤回/调序、`steer` 降级回执（`steer_fallback_reason`）、`QUEUE_CHANGED` 乐观锁（**CT-05**）
  - 多 Worker 1500ms 合批窗口 + 非阻塞 `wait_for_batch` 屏障 + `(Queue note)` 尾注注入（**CT-06**）
  - Task Board DAG 建图、环检测、事务内自动解锁下游 `pending → ready`（**CT-07**）
  - 人类介入同步 `[Human Intervention Notice]` + `Control Lease` 互斥 + `IdleReleaseWatcher` 空闲回收（**CT-08、CT-09**）
- [ ] **M2-02 · `services/workflow-orchestrator` 首期：`DifyWorkflowAdapter`（优先落地）**：
  - 登记现成 Dify Workflow / Chatflow / Agent（App Key 静态加密，`wf_dify_apps`）
  - Dify SSE 节点流转换为规范事件流、`file_id ↔ Dify upload` 桥接、`/stop` 中止
  - 接入 Orca Lead 的 `run_workflow` 工具，执行汇总与 Token 成本自动回流统一看板（**WT-10**）
- [ ] **M2-03 · UI 介入节点 2（切片 2 · 实用素颜版）**：
  - `packages/ui-orca` 独立模块包（Cindy 式 `OrcaSplitView` 分屏 + Worker 队列编辑/暂停/Steer + Task Board Kanban↔DAG + Worktree Diff 批注合流）
  - `packages/ui-workflow` 首期面板（Dify Workflow 目录、触发与流式追踪）
  - 全局顶部铃铛 `Attention Inbox` 5 级待办聚合
- [ ] **M2-04 · 备份与诊断命令行**：实现 `rakko backup`（`VACUUM INTO`）/ `rakko restore` 与脱敏诊断包 `rakko doctor --bundle`（**SEC-05**）
- [ ] **M2-05 · UI 介入节点 3（v0.1 发版前视觉精修与独立应用壳验证）**：
  - 按 Cindy `DESIGN.md` 精修明暗双主题、五档字阶、`tabular-nums` 纪律、单一动效焦点与全局快捷键（`Cmd+K` / `Cmd+J` / `Cmd+Shift+I`）
  - 落地 `apps/standalone-shell` 极薄壳，验证任一模块（如 `services/orca-coordinator` + `packages/ui-orca`）可脱离总平台独立打包运行（**UX-08、SVC-08**）
  - 完成 **UX-01、UX-02（4 Worker ≥55 FPS）、UX-03** Playwright E2E 验收 → **发布 v0.1 MVP**

---

## M3 · 自有 Workflow 迁移 + Teammates + 多 Harness（3 ~ 4 周）

- [ ] **M3-01 · `services/workflow-orchestrator` 自有图引擎**：
  - 7 类节点执行器（含 `orca_team` 与 **`dify_app` 混合节点**）、不可变 Run Snapshot、Checkpoint 断点续跑、重试/超时/错误路由（**WT-01 ~ WT-03**）
  - **Replay-from-Node**（上游 Checkpoint `$0` 复用分支重跑，**WT-04**）
  - 吸收 LoopForge：`human_gate` 打回指定上游节点返工（`reject_to_node`）、单分支重跑恢复取消兄弟分支、对话按 `workspaceRunId` 借用工作区
  - Workflow ↔ Orca 双向嵌套深度（≤3）与预算熔断护栏（**WT-05**）
  - 同 `workflow_slug` 版本路由 + **Shadow Run 影子比对**与一键从 Dify 切流/回滚（**WT-11**）
- [ ] **M3-02 · AI 数字团队资产化**：`Teammate` 与 `TeamBlueprint` 版本化 CRUD、模型降级链、工具最小权限白名单、一键拉起班底
- [x] **M3-03 · 多 Harness 扩展与双层 Handover**：接入 `ClaudeCodeAdapter`、`CodexAdapter`（+ 预留 `AcpAdapter`）与 L1+L2 双层跨引擎 Handover（L2 失败降级纯 L1，**RT-08**）
- [ ] **M3-04 · UI 增量（复用 v0.1 Design System）**：React Flow 画布 ↔ YAML 双向无损编辑器（**UX-04**）、Replay 对比视图、Shadow Run 差异对比、Teammates / Blueprints 管理页

---

## M4 · CUA 并行沙箱 + 应用插件托管 + 知识记忆与调度 = **v0.2 完整单机版**（4 ~ 5 周）

- [ ] **M4-01 · `services/knowledge-memory` 全量实现**：
  - 跨引擎 Memory（主仓归并 + 懒创建 + 12KB 硬上限 + **Orca Worker 强制只读**，**CT-10、KM-01、KM-02**）
  - 平台统一 Knowledge Base（PDF/MD/表格切片 + FTS5/混合检索 + 热更新 + `<retrieved_document trusted="false">` 防注入，**KM-03、SEC-08**）
  - Skills（`SKILL.md` 渐进披露 + 项目信任门禁，**KM-04**）
  - External MCP Gateway（凭据隔离 + 工具 Schema SHA-256 指纹防投毒，**KM-05**）
  - Scheduler（Cron/Interval/Webhook HMAC/Event + `fire_key` 幂等 + 防重入，**KM-06、KM-07**）
- [ ] **M4-02 · `services/cua-sandbox` 全量实现**：
  - `browser_cdp`（Playwright DOM 优先 + 视觉兜底）、`host_desktop`（MIT `cua-driver mcp` + `HostFocusMutex` + Windows 交互会话检查）、`sandbox_docker`（阅后即焚真并行 + 持久化 Profile 读写锁/`cow_clone` + 孤儿容器 GC）
  - `rakko_cua` MCP 工具集 + `cua-external` 外部视觉 Harness 适配 + 坐标归一化 + `snapshot_id` 校验 + dHash 卡死检测 + 截图 14 天 GC（**CUA-01 ~ CUA-08、SEC-06**）
  - 按需 WS → noVNC 代理与 CAPTCHA/登录合规人工接管流（**UX-05**）
- [x] **M4-03 · `services/app-hosting` + `packages/app-sdk` + `packages/ui-app-hosting` 全量实现** *(已完成 · v0.1 聚焦线 Module 2：`module/app-hosting/main`)*：
  - 对齐 MCP Apps `2026-01-26`、`rakko.app.json`、Pre-flight 清单自检与 `.rakko` 包安全校验（防路径穿越/Symlink，**APP-01**）
  - 不可变 SemVer + `draft/beta/stable` 通道回滚 + 本地目录一键打草稿预览/重刷 + 8 维权限增量复审 + Agent 受控打草稿工具 `rakko_app_forge`（**APP-02 ~ APP-04、UX-07**）
  - 隔离 Origin（单机独立端口 `3742`）+ 自动注入 `/_rakko/bridge.js`（零构建 `window.rakko` + `hello` 握手/双主题同步/`chat-card` 高度自适应）+ 内嵌默认 `connect-src 'none'` 动态严格 CSP + 四层隔离存储（`kv / records 含 append-only / files / run-refs`，KB/Workflow/MCP 预留 `ServicePort` 插槽与权限门禁）（**APP-05 ~ APP-08、UX-06**）
  - 独立分享 URL（公开/团队/口令 + 微美元 `quota_micros` 限流 + 可选访客 BYOK 内存透传不落库，**APP-09、APP-10**）
- [ ] **M4-04 · UI 增量（复用 Design System）**：CUA 截图时间轴与 noVNC 接管屏、应用市场/发布向导/数据与知识库管理/分享链接台、知识库与记忆浏览器、调度器与外部 MCP 管理页 → **发布 v0.2**

---

## M5 · 团队分布式控制面 + 远端执行节点 = **v0.3 企业团队版**（4 ~ 6 周）

- [ ] **M5-01 · PostgreSQL 双引擎与 Schema-per-Service 迁移**：为 9 个服务生成独立 PostgreSQL Schema + `pgvector` 索引，CI Nightly 双跑 SQLite 与 PG 集成测试
- [ ] **M5-02 · `services/identity-team`（Team 模式）**：接入 Better Auth（`Org → organization`、`Workspace → team`、邀请、5 级 RBAC 矩阵、多级预算策略、全局 Control Lease、KMS 密钥轮换，**WT-06 ~ WT-09**）
- [ ] **M5-03 · 独立微服务拆分布署与 `apps/api-gateway`**：开启 `HttpRpcTransport`（mTLS/内部签名 + 幂等）+ **NATS JetStream** + 每服务独立 `server.ts` & `Dockerfile`（**SVC-02、SVC-03、SVC-05**）
- [ ] **M5-04 · `model-gateway` 可选对接单实例 Bifrost**：实现 Bifrost 后端适配器、启动虚拟 Key/额度重放与 per-run 兜底 Key
- [ ] **M5-05 · `apps/node-agent`、同网段直连（`lan_direct`）、成员间 Harness/模型共享（`member_shared`）与 SSH**：
  - Ed25519 配对、mDNS 局域网发现与 LAN TLS 直连、Outbound WSS 4 通道多路复用、断网不杀活与 30s 重连对账（**WN-01、WN-02**）
  - 成员间模型推理共享（`mg_provider_shares` 配额与吊销）+ 成员间 Harness 执行器共享（`wn_share_grants` 强制客座沙箱隔离、阻断读宿主私人文件与个人记忆，**WN-09、SEC-09**）
  - SSH `rakko-pi-manager` 与归档停机核验（**WN-08**）
  - `packages/ui-settings-team` 补齐「设备与同网段/成员共享中心」管理页（参考 Cindy `provider-share`）
- [ ] **M5-06 · 团队托管隔离与首个 IM 渠道验证**：团队通配子域名隔离（`<slug>-<sha8>.apps.<domain>`）+ S3/MinIO 对象存储；基于 `ChannelAdapter` 槽接入首个 IM 平台并验证访客权限隔离（**KM-08**）→ **发布 v0.3**
