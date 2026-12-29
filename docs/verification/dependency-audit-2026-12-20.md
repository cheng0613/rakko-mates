# 开源依赖核实报告（2026-12-20）

> **文档版本**：`v1.0` · **更新日期**：`2026-12-20` · **状态**：`Snapshot`  
> **目的**：方案 07 的开源复用清单最初只依据网页搜索摘要。本报告改为直接读取各仓库源码与文档，核实许可证、真实能力和对我们方案的影响。
> **方法**：对每个仓库做 `git clone --depth 1 --filter=blob:none`，读取 `LICENSE`、`package.json`、`README` 与 `docs/`。快照日期 2026-12-20，各仓库当天均有提交，说明都在活跃维护。
> **局限**：只读文档与目录结构，没有运行代码。"已核实"指**文档与源码目录**层面的核实，不等于已做过集成测试。M0 之前仍需写 spike 验证（见第 7 节）。

## 1. 结论总览

| 依赖 | 许可证（已核实） | 方案原假设 | 核实结果 | 需要修订方案 |
| --- | --- | --- | --- | --- |
| **Pi**（`badlogic/pi-mono`） | MIT（版权方 Earendil Inc.） | 包名 `@mariozechner/*`，有 `--mode rpc`、`steer` | RPC 与 `steer` 属实；**包名已改为 `@earendil-works/*`**；**Pi 自身没有逐次工具审批**；原生支持 MCP | 是：03 |
| **Bifrost**（`maximhq/bifrost`） | Apache-2.0 | 团队版可无缝切换并带预算 | 虚拟 Key 与分层预算在开源版；**开源版不支持多节点 + Postgres**；RBAC、SSO、审计、集群为企业版 | 是：03、07 |
| **Better Auth** | MIT | 内置 Org / RBAC | 组织、邀请、成员、静态与动态角色、团队均属实 | 小幅：02、07 |
| **cua**（`trycua/cua`） | 根目录 MIT；**子组件许可证混杂，含 AGPL-3.0** | `cua-driver` MCP 与 xfce 镜像可直用 | `cua-driver` 默认 MIT、MCP stdio、**支持 Windows/macOS/Linux**；**可选扩展 `cua-perception` 含 AGPL 模型，禁用**；镜像内守护进程是 `cua-spacesd`（gRPC） | 是：04 |
| **MCP Apps**（`modelcontextprotocol/ext-apps`） | MIT 与 Apache-2.0 混合（项目正在迁移） | MIT | 包 `@modelcontextprotocol/ext-apps@2.2.0`；规范有 `2026-01-26` 版与 `draft` | 小幅：05 |
| **LoopForge**（`Tencent/LoopForge`） | **MIT**（含内置 Superpowers 均为 MIT） | 新增评估 | Go 1.26 + MySQL/SQLite 单体，支持 10 种 CLI（含 Pi）、LOOP 交付图、Runner 池与外部用量回流；缺 Orca 双向队列/多 Worktree、CUA、应用托管市场与微服务边界 | 吸收 5 项设计精华：02、03、07、08 |

未在本轮核实（沿用公认许可证，**不得视为已验证**）：NATS Server、`@xyflow/react`、Mastra、PocketBase、Portkey、UI-TARS-desktop、Playwright。M0 里会加依赖许可证自动审计脚本补上（方案 10）。

## 2. Pi（`@earendil-works/pi-coding-agent` 1.10.0）

### 2.1 已核实属实
- **RPC**：`pi --mode rpc`，严格 JSONL（以 LF 分帧）。命令含 `prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`new_session`、`get_state`、`get_messages`、`set_model`、`compact`、`set_auto_retry`、`bash`、`abort_bash` 等；还有 `set_steering_mode` / `set_follow_up_mode`。
- **事件**：`agent_end` 之后可能还有重试、压缩、排队消息，**以 `agent_settled` 为"真正空闲"信号**。
- **扩展钩子**：`tool_call`（可 `block` 或改写入参）、`before_provider_request`、`before_provider_headers`、`session_before_compact`、`agent_before_settle` 等。
- **自定义 Provider**：`pi.registerProvider()` 可只改 `baseUrl` / `headers`，保留内置模型目录，因此可以指向我们的 Model Gateway。
- **MCP**：Pi 原生支持 stdio 与 streamable HTTP 的 MCP 服务器（`pi mcp add`、`.pi/mcp.json`）。
- **Windows**：原生 Windows 默认用 **Git Bash** 执行 bash 工具，也可选 PowerShell 工具，或运行在 WSL 里。
- 要求 Node ≥ 22.19.0。

### 2.2 与原方案的差异（必须修订）
| # | 差异 | 影响 | 处理 |
| --- | --- | --- | --- |
| P1 | npm 作用域是 `@earendil-works/*`，不是 `@mariozechner/*` | 方案 03、07 里的包名全部过期 | 全部改名 |
| P2 | **Pi 不在每次工具调用前请求批准**（官方安全文档明确说明），且文档称"监控、project trust、审查改动都不构成安全边界" | 方案 03 的"权限门禁"必须**由我们在 `rakko-pi-bridge` 的 `tool_call` 钩子里自己实现**；同时**不能把 Pi 当作安全边界**，真正的隔离只能靠容器 / VM / 专用 OS 用户 | 03 增加"Pi 无内置审批"一节；10 增加执行隔离分级 |
| P3 | `steer` 在**当前轮工具调用执行完之后、下一次 LLM 调用之前**送达，不是中断正在跑的工具；扩展命令不能走 `steer` | 方案 01/03 里的"同轮插话"语义要精确定义；要立刻打断必须 `abort` 后重发 | 03、01 补充语义；`delivery=steer` 回执增加 `effective_at: 'after_tool_calls'` |
| P4 | Pi 自带 `follow_up` 队列与 `clear_queue` | 我们的持久化队列（SQLite）与 Pi 内存队列是**两层**，重启后 Pi 队列会丢 | 03 规定：**只有我们的队列是真源**，Pi 队列只作为"已交付"的短暂缓冲，重启后按我们的记录重放 |
| P5 | Pi 的 JSONL 分帧文档特别警告不要用 Node `readline`（会按 U+2028 / U+2029 误切） | 我们的 `PiTransport` 必须自写按 LF 切分的解析器 | 03 写入 RT-01 |
| P6 | `16 MiB 帧上限` 是 Cindy 客户端自己的保护，不是 Pi 协议规定 | 作为我们的自保护保留，但不能写成 Pi 的特性 | 03 改措辞 |
| P7 | 项目信任（project trust）：`.pi/settings.json` 与 `.pi/mcp.json` 需要信任决定才加载 | 无头托管时若不处理，项目级 MCP 配置可能静默不生效 | 03：由宿主显式注入 MCP 配置并预先标记信任，不依赖交互 |
| P8 | Pi 迭代很快（核实当天仍有提交），`pi --help` 对已安装版本才是权威 | 协议漂移风险 | 03：锁定精确版本；`agent-runtime` 启动时做 `get_state` 能力探测；契约测试跑在被锁定版本上 |

## 3. Bifrost

### 3.1 已核实属实
- Apache-2.0；Go；自带管理 UI；23+ 供应商，OpenAI 兼容入口。
- **治理在开源版内**：虚拟 Key（请求头 `x-bf-vk`）、Customer → Team → Virtual Key → Provider Config 的**分层预算**与**速率限制**、按模型 / 供应商过滤、使用追踪。仓库里有 `plugins/governance` 与对应测试。
- 内置 MCP 集成（`core/mcp`）。

### 3.2 与原方案的差异（必须修订）
| # | 差异 | 影响 | 处理 |
| --- | --- | --- | --- |
| B1 | **开源版明确不支持"多个节点 + Postgres 后端"**：状态（供应商配置、Key、预算、用量）全部在内存，启动后不会从数据库回读；企业版才用 RAFT 同步 | 团队版"拆成独立服务并水平扩展"这条路对 Bifrost 不成立，只能**单实例**（官方称单实例约 3000–5000 RPS，足够中小团队） | 07、03：Bifrost 只作为**单实例**的协议与路由层；高可用不在 v1 范围 |
| B2 | RBAC、SSO/OIDC 用户供应、审计日志、集群、护栏、虚拟 MCP 等属于**企业版** | 不能指望 Bifrost 提供团队级权限与审计 | 权限、审计、预算的**真源仍是 `identity-team` 与我们自己的 `usage_ledger`** |
| B3 | 预算只到 Customer / Team / Virtual Key / Provider 层级，**没有"按 Workflow Run / Orca Team 单次运行"的预算维度** | 我们的"四级联预算（含单次 Run 上限）"无法直接由 Bifrost 表达 | 03：**每个 session 或 run 签发一把短期虚拟 Key，附带该 run 剩余额度作为兜底硬上限**；精确记账与熔断仍由我们的账本完成 |
| B4 | 单实例状态在内存，进程重启要靠配置重新下发 | 我们必须能在启动时重放 Key 与预算 | 03：`model-gateway` 适配器启动时从自己的库重放虚拟 Key 与额度 |
| B5 | 依赖里有 MPL-2.0 组件（`THIRD_PARTY_NOTICES.md` 已列出，未修改且按 Larger Work 使用） | 若我们只把 Bifrost 当独立进程使用、不嵌入，则无传染问题 | 07：只做独立进程集成，不静态链接 |

**决策**：保持"单机内置轻量 TS 代理，团队版可选独立 Bifrost（单实例）"的双实现，但 `ModelGatewayPort` 的语义以**我们自己的账本**为准，Bifrost 只是可替换的执行后端。

## 4. Better Auth（MIT）

### 4.1 已核实属实
- `organization` 插件：创建 / 更新 / 删除组织，邀请（发送、接受、取消、拒绝），成员管理，**静态角色与权限**，**动态访问控制**（运行时创建 / 修改 / 删除角色），**Teams**。
- 另有 `admin`、`api-key`、`oauth-provider`、`mcp`、`sso`、`scim`、`passkey`、`stripe` 等包；适配器含 Drizzle、Kysely、Prisma、Mongo、内存。

### 4.2 待确认与注意事项
- 顶层 `LICENSE.md` 为 MIT，但 `sso`、`scim`、`stripe` 等子包**是否各有独立许可证未逐包核实**。采用任何非 `better-auth` 核心包之前，先读该包的 `package.json` 与 LICENSE。
- 概念映射需要在方案 02 里明确：我们的 `Organization` = Better Auth `organization`；`Workspace` 映射为 Better Auth 的 `team`（组织内分组）。5 级角色映射为 Better Auth 角色，资源权限用其 access-control `statement` 表达。
- Solo 模式要在不启用登录的前提下仍保持同一数据模型（本地固定组织与成员），这部分由 `identity-team` 自己封装，不依赖 Better Auth 运行。

## 5. cua（`trycua/cua`）

### 5.1 已核实属实
- 根 `LICENSE.md` 为 MIT。
- **`cua-driver`**：后台运行的 computer-use 驱动，**通过 stdio 提供 MCP**（`cua-driver mcp`），也可 `serve`；**支持 macOS 14+、Windows、Linux**（Linux 覆盖 X11 与多种 Wayland 合成器）；默认版本 MIT，**不需要模型文件**。
- **`libs/xfce`**：Docker 镜像（`trycua/cua-xfce`），原生 XFCE 桌面 + VNC/noVNC（端口 6901）+ 沙箱内守护进程 **`cua-spacesd`**（gRPC / gRPC-Web，端口 3211，客户端需令牌）。

### 5.2 与原方案的差异（必须修订）
| # | 差异 | 影响 | 处理 |
| --- | --- | --- | --- |
| C1 | **`cua-driver` 的可选扩展 `cua-perception` 内含 OmniParser 图标检测模型，许可证为 AGPL-3.0-only**；README 明确说明在网络上提供或再分发可能触发提供对应源码的义务 | 若不小心安装并随产品分发，会把 AGPL 义务带进来 | 04、10：**明令禁止安装与分发 `cua-perception`**；依赖审计脚本对 AGPL 一律失败；视觉定位走我们自己的 `vision-cua` 模型组 |
| C2 | 仓库内**许可证很分散**（`apps/*`、`libs/*` 多个子目录有各自 `LICENSE`） | 不能"整仓视为 MIT" | 只使用**发布的二进制与镜像**，不 vendor 源码；使用前逐个确认 |
| C3 | 沙箱里的是 `cua-spacesd`（gRPC）而不是现成的 MCP 服务器；MCP 入口是 `cua-driver mcp`（stdio） | 原方案假设"镜像内直接有 MCP" | 04：沙箱适配器有两条路径——(a) 容器内运行 `cua-driver`，经 `docker exec` 或端口转发接 stdio MCP；(b) 对接 `cua-spacesd` gRPC。M4 前用 spike 选定 |
| C4 | `cua-driver` **支持 Windows**，且"不抢焦点"，需要交互式控制台或 RDP 会话 | 对 Windows 用户，`host_desktop` 目标可行；但无头服务账号下不可用 | 04、08：Windows 的 `host_desktop` 需要已登录的交互会话 |
| C5 | 镜像 `trycua/cua-xfce` 本身的第三方组件许可证未核实 | 分发镜像有合规风险 | 10：只引用不再分发；若要自建镜像，构建时生成 SBOM |

## 6. MCP Apps（`@modelcontextprotocol/ext-apps` 2.2.0）
- 许可证状态：`package.json` 写 MIT，但仓库 `LICENSE` 说明项目**正在从 MIT 迁移到 Apache-2.0**，新代码为 Apache-2.0，部分旧贡献仍为 MIT；文档为 CC-BY-4.0。两者都是宽松许可，**不构成障碍**，但分发时要同时保留两份声明。
- 规范有已发布版本 `2026-01-26/apps.mdx` 与 `draft/apps.mdx`。方案 05 应固定对齐 **2026-01-26 版**，对 draft 只做兼容预留。

## 6.5 LoopForge（`Tencent/LoopForge`，v0.4.6 · MIT）

### 已核实属实
- **许可证**：纯净 MIT（Copyright 2026 Tencent，内置 Superpowers 亦为 MIT，无商业限制）。
- **形态与栈**：Go 1.26（Gin + GORM + MySQL/SQLite）+ `web/` 前端；4 个二进制：`agentflow`、`agentflow-runner`、`agentflow-mcp`、`agentflow-gate-mcp`；官方已计划下线 `LoopForge Local`，聚焦自托管平台版。
- **值得吸收的 5 项设计**：
  1. **LOOP 引擎语义**：就绪分支并发执行、人工关口打回指定节点返工、取消后单分支重跑自动恢复兄弟分支、对话工作区按 `workspaceRunId` 借用/接管 LOOP 工作区；
  2. **沙箱内外分层审批 +「帮我批准」**：沙箱内原生写/跑命令流畅执行，仅对越出沙箱的外部写入（`git push` / 创建 PR / 外部 MCP 写）做门禁，并提供独立审查自动批准档位；
  3. **`GIT_ASKPASS` 无令牌防钓鱼脚本**：脚本不含令牌且严格校验精确主机名防 `github.com.example` / `http://` 泄露；
  4. **Workspace 与 Preview 分离原则**：生产过程归 Workspace，交付收尾提取轻量 Preview Artifact 后即销毁重型沙箱；
  5. **外部工作流用量回流**：只写 Token + `insight_sources / insight_executions` 汇入外部系统执行成本与成功率。
- **不整库 Fork 的原因**：Go + MySQL 单体与我们的 TS 可拆解微服务 Monorepo 冲突；无 Orca 多独立 Worktree 队列/合批协同、无 CUA 沙箱、无四层数据+知识库的 HTML 应用插件市场、无原生 Dify 节点编排。

## 7. 对后续里程碑的硬性要求（spike 清单，M0 前完成）
| 编号 | Spike | 通过标准 |
| --- | --- | --- |
| S1 | 用 `RpcClient` 或自写 JSONL 客户端拉起 `pi --mode rpc`，跑 `prompt` → `steer` → `abort` → `agent_settled` | 事件顺序与文档一致；Windows（Git Bash）与 WSL 各跑通一次 |
| S2 | 写一个最小 `tool_call` 扩展：拦截 `bash` 与 `write`，向宿主请求审批并 `block` | 被拒绝的调用不执行，且产生可观测事件 |
| S3 | 用 `registerProvider` 把 Anthropic 的 `baseUrl` 指向本地代理，确认请求头与用量可被代理读取 | 代理侧能拿到完整请求与流式用量 |
| S4 | 起 Bifrost 单实例，建虚拟 Key 与小额预算，验证超额返回结果；验证重启后状态是否保留 | 记录"重启丢失什么"，决定 B4 的重放方案 |
| S5 | 在 Windows 上安装 `cua-driver`，用 `cua-driver mcp` 完成一次截图与点击 | 明确 Windows 能力边界 |
| S6 | 在 Docker 里运行 `trycua/cua-xfce`，分别验证 noVNC 与 `cua-spacesd`/`cua-driver` 路径 | 选定 C3 的 (a) 或 (b) |
| S7 | Better Auth organization 插件接入 SQLite（Drizzle），创建 org / team / 动态角色 | 角色映射可行；确认 SQLite 下全部功能可用 |
| S8 | 对接现成 Dify 实例（Workflow `/v1/workflows/run` 与 Chatflow/Agent `/v1/chat-messages`），验证 SSE 流式解析、文件上传映射与 Token/Usage 回流 | 拿到标准节点进度流与最终输出；确认失败超时中断与用量采集口径 |

## 8. 方案修订清单（已同步或待同步）
- 03：Pi 包名与版本锁定、无内置审批、`steer` 精确语义、双层队列真源、JSONL 自写分帧、MCP 注入改用 Pi 原生 MCP、Model Gateway 的 Bifrost 单实例限制与 per-run 虚拟 Key。
- 04：禁用 `cua-perception`、`cua-spacesd` 与 `cua-driver mcp` 两条路径、Windows 约束。
- 05：MCP Apps 固定 `2026-01-26` 规范。
- 07：开源清单重写（见 07 的"核实后修订"一节）。
- 02：Org / Workspace 到 Better Auth 的映射。
