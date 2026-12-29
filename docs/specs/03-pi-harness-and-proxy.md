# 方案 3：Pi 默认基座、多 Harness 与 Model Proxy 详细设计（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **v1.1 修订**：纳入 Stage A Pi 深度控制力（真多模态传图、`ask_user_question_async` 工具直通、Auto-Compaction 自动压缩与工作台账、Turn Queue + Steer 分流、项目 `AGENTS.md` 自动注入与审批持久化，对齐 [ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)）  
> **所属服务**：`services/session-runtime` + `services/model-gateway`  
> **上游总览**：[docs/architecture.md](../architecture.md) · **关联方案**：[01-orca-collaboration.md](./01-orca-collaboration.md)、[02-workflow-and-teams.md](./02-workflow-and-teams.md)

---

## 1. 运行时分层与统一 `AgentAdapter` 抽象

为了实现「默认用 `pi` 跑通一切，同时自由混搭 Claude Code / Codex / ACP / External CUA，并支持会话中途无痛换引擎（Handover）」，`services/session-runtime` 将所有执行引擎彻底收敛到同一契约之下：

```text
  Orca Engine / Workflow Engine / Web UI
                     │
                     ▼
        SessionManager (统一真源管理)
        · 规范事件流 CanonicalEventLog (单调 seq)
        · 权限门禁 / 死循环守卫 / 异步提问 / Handover
                     │
       ┌─────────────┼──────────────┬──────────────┬──────────────┐
       ▼             ▼              ▼              ▼              ▼
  PiAdapter    ClaudeAdapter  CodexAdapter    AcpAdapter   CuaExtAdapter
  (默认基座)    (外部CLI/SDK)  (外部CLI/RPC)  (标准ACP协议) (外部视觉CUA)
       │             │              │              │              │
       └─────────────┴──────────────┴──────────────┴──────────────┘
                     │  (临时 sessionToken，零真实密钥暴露)
                     ▼
          Local / Control-Plane Model Proxy
          (Anthropic <-> OpenAI Chat/Responses <-> Gemini + Ollama + 账本)
```

### 1.1 规范事件流（`CanonicalAgentEvent`）

无论底层引擎吐出什么私有事件格式，各 Adapter 的 Translator 都将其翻译为同一套强类型事件落库并广播：

- `turn.started` / `turn.completed` / `turn.failed` / `turn.interrupted`（均带 `turnId` 与可选 `dispatchEpoch`）
- `assistant.text.delta` / `assistant.thinking.delta`
- `tool.call.started` / `tool.call.output.delta` / `tool.call.completed`
- `approval.requested` / `approval.resolved`（同步阻塞审批）
- `question.async.created` / `question.async.answered`（非阻塞异步提问）
- `plan.updated`（进度步骤更新）
- `usage.reported`（精确 `inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / costUsd`）
- `session.handover.completed` / `session.compacted`

---

## 2. Pi 默认基座深度集成（`pi --mode rpc` + `rakko-pi-bridge`）

### 2.1 为什么选 `pi` 并如何做进程级托管（已核实 `@earendil-works/pi-coding-agent@1.10.0`）

> 核实依据：[依赖核实报告](../verification/dependency-audit-2026-12-20.md)。

选择开源 `pi`（**`@earendil-works/pi-coding-agent`**，MIT，要求 Node ≥ 22.19.0）的 `--mode rpc` 模式作为默认 Harness 基座，获得现成的高质量工具循环、上下文压缩、树状 JSONL 会话文件、原生 MCP 与扩展机制，同时在宿主侧加上生产级进程治理与版本防漂移护栏：

1. **双传输抽象（`PiTransport`）与严格 LF 分帧**：
   - **本机节点**：`child_process.spawn('pi', ['--mode', 'rpc', ...])` 直连 JSONL stdio；
   - **SSH 远端节点（M5）**：在远端起轻量单实例 `rakko-pi-manager` 守护进程（经 Unix Socket 托管多会话 `pi --mode rpc`，支持网络闪断后 detach/reattach 不丢正在执行的 Turn）。
   - **严禁使用 Node `readline` 拆帧**：Pi 官方文档明确警告 `readline` 会按 `U+2028 / U+2029` 错误切分 JSON 字符串。`PiTransport` 必须自写按字节/UTF-8 **仅以 `\n`（兼容 `\r\n`）分帧**的流解析器，并持续消费 stdout 防止背压阻塞。
2. **客户端自保护帧上限、版本锁定与凭证脱敏**：
   - 宿主侧自加单帧 **16 MiB** 防爆保护（属宿主保护而非 Pi 协议规定），超大单行直接丢弃并返回结构化 `PI_RPC_OVERSIZED_FRAME` 防止 OOM；
   - `stderr` 与诊断错误在落日志前经过正则脱敏器，自动掩码 `sk-*`、`ghp_*`、`AIza*`、`Bearer *` 及敏感环境变量键值；
   - **精确版本锁定与启动探测**：在 `package.json` 锁定精确 Pi 版本，冷启动握手时调用 `get_state` 校验能力与版本，升级前必须重跑 RT 契约测试（防上游高频迭代造成协议漂移）。
3. **跨平台进程树清理与启动取消（`startupSignal`）**：
   - Windows 使用 **Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）**，macOS/Linux 使用独立进程组（`detached: true` + `kill(-pid)`），保证停止或回收会话时连同 `pi` 派生出的所有子 Shell/测试进程一并清理干净，零孤儿进程。Windows 原生默认通过 Git Bash 执行 bash 工具，可选 PowerShell 或 WSL（详见方案 08）。
   - 会话冷启动阶段支持 `AbortSignal`：在未完成握手前用户取消，立即终止进程并抛出 `AgentStartupStoppedError`，不污染数据库状态。
4. **回合终态真源（`agent_settled` ≠ `agent_end`）与双层队列归属**：
   - Pi 的 `agent_end` 之后可能仍有自动重试、压缩或内部排队，**必须以 `agent_settled` 作为会话真正空闲并触发 Orca `turn_end` 结算的信号**（若 `prompt` 回执 `disposition: "handled"` 则不等待 `agent_settled`）。
   - Pi 自带内存 `follow_up` 队列会在进程重启时丢失，因此**只有 `orca_message_queue`（数据库）是唯一队列真源**，Pi 内存队列仅作短暂已交付缓冲。

### 2.2 原生桥接扩展：`rakko-pi-bridge.ts`（含自建权限门禁与安全边界说明）

> **安全红线（核实结论）**：Pi 官方文档明确说明，**Pi 不在每次工具调用前请求批准**，且监控、project trust、事后审查改动**均不构成操作系统级安全边界**。因此：① 逐次工具审批必须由我们在 `rakko-pi-bridge` 的 `tool_call` 钩子里自建；② 真正的文件/网络隔离必须依赖容器、VM 或低权限 OS 账号（见方案 10）。

宿主在启动 `pi --mode rpc` 时自动加载内置扩展 `rakko-pi-bridge.ts`，承担 5 项关键桥接工作：

1. **MCP 注入与预信任**：复用 Pi 原生 MCP 能力（stdio / streamable HTTP）挂载 `rakko_orca_lead` / `rakko_orca_worker` / `rakko_cua` / `rakko_memory` / 已授权 External MCPs；无头模式下由宿主显式注入配置并处理 `project_trust`，避免 `.pi/mcp.json` 因未确认信任静默失效。
2. **模型路由注入**：通过 `pi.registerProvider()` 仅覆盖 `baseUrl` 与 `headers`（保留 Pi 内置模型目录）指向 `services/model-gateway` 的临时 `sessionToken`，子进程零真实密钥暴露。
3. **自建工具前置权限门禁**：监听 `pi.on("tool_call", ...)`，在 `read / edit / write / bash` 等原生工具执行前回调宿主权限裁决器（校对 `permissionMode`、Worktree 目录边界与敏感凭证路径黑名单），未获批直接返回 `{ block: true, reason }`。
4. **异步提问与计划卡片**：通过 `pi.registerTool()` 暴露 `ask_user_question_async` 与 `update_plan` 并桥接回宿主事件流。
5. **工具冲突诊断**：若用户自装的第三方 Pi 扩展与宿主内置工具重名，返回清晰的冲突修复提示而非晦涩崩溃。

### 2.3 同轮插话（`steer`）实现约定

- `pi --mode rpc` 原生支持 `{"type": "steer", "message": "..."}`，**精确语义为：在当前轮正在执行的工具调用全部结束后、下一次 LLM 调用之前送达**（不会中途杀掉正在运行的工具，且扩展斜杠命令不能走 `steer`）；需要立刻中断正在跑的工具时必须发 `abort`（对应 Orca 的 `idle_worker`）。
- 宿主在交给底层 `steer` 的文本末尾附加轻量固定提示（提醒模型结合新指示调整方向，冲突时以新指示为准），**绝不修改静态 system prompt（保护 Prompt Cache）**，也不篡改落库展示给用户的原文。

### 2.4 受管 Pi 运行时版本控制（对标 Cindy `tools/runtimes/pi` + 多版本隔离槽）

为避免将 `@earendil-works/pi-coding-agent`（及其 ~140 个传递依赖）直接耦合进主仓依赖树，同时获得类似 Cindy 的版本锁定、SHA-512 校验、自动门禁与运行期一键回滚能力，采用**「仓库侧版本真源 + 运行期隔离多版本槽」**双层托管（详见 [ADR-0001](../adr/0001-managed-pi-runtime-versioning.md)）：

1. **仓库侧版本真源（`tools/runtimes/pi/`，入 Git）**：
   - `manifest.json`：锁定精确 `version`、`previousVersion`、`tarball`、`integrity (sha512)`、`cliEntry`、`minNodeVersion`、`license` 与 `bridgeProtocolVersion`；
   - `ensure.mjs`：按 `manifest.json` 幂等下载并校验 `tarball` SHA-512（Fail-Closed），隔离安装到 `.runtime-cache/pi/<version>/`（被 `.gitignore` 排除，绝不进 Git）；
   - `update.mjs`：查询 npm registry 升级 Pin，同步对传递依赖执行许可证审计（零 AGPL/GPL/SSPL）；
   - `gate.mjs`：无外网回环实测门禁（`get_state`、`prompt`、`tool_call` 拦截、`steer`、`abort`、`U+2028` LF 分帧、`agent_settled`、`stdin EOF` 退出码 `0`），未通过禁止合入升级 PR。
2. **运行期多版本隔离槽（`services/session-runtime/src/runtimes/` + `<rakkoDataDir>/runtimes/pi/`）**：
   - 四级解析优先级：`会话显式固定版本` > `用户/节点配置覆盖（current.json: managed | custom）` > `随包内置锁定版（bundled）` > `握手失败自动回滚 previousVersion / bundled`；
   - 切换版本**只影响新启动/重启会话**，绝不强杀活跃会话或 Orca Worker；每个会话在 `sr_sessions.harness_version` 记录真实运行版本，并使用独立 `--agent-dir`（`<dataDir>/runtimes/pi/agent-homes/<sessionId>`）避免污染用户本机 `~/.pi`。
   - UI 版本查看/切换/回滚收口于「统一设置 → 执行引擎（Runtimes）」，绝不放进左侧栏。

---

## 3. 多 Harness 扩展矩阵（平等接入）

所有后续引擎均实现同一 `AgentAdapter` 接口，按能力矩阵声明支持度，不齐备的能力由宿主优雅降级：

| Harness | 进程/协议形态 | MCP 注入方式 | 原生会话续跑 | 原生 `steer` 支持 | 凭据模式 |
| --- | --- | --- | --- | --- | --- |
| **`pi`（默认）** | `pi --mode rpc` (NDJSON stdio) | `rakko-pi-bridge` 扩展 | 原生 JSONL 会话路径 | ✅ 原生支持 | Model Proxy 优先 |
| **`claude-code`** | Claude Agent SDK / CLI | 本地 HTTP/Stdio MCP 配置 | `nativeSessionId` (`--resume`) | ✅/受控中断续接 | Model Proxy 或原生订阅透传 |
| **`codex`** | Codex App-Server / RPC | 本地 HTTP Bridge MCP | Thread ID 恢复 | ✅ 原生/排队降级 | Model Proxy 或原生订阅透传 |
| **`acp`** | 标准 Agent Client Protocol | ACP 扩展工具桥 | ACP Session ID | 按能力声明协商 | Model Proxy（经安装授权） |
| **`cua-external`** | 外部视觉 CUA HTTP/MCP 服务 | 宿主下发任务 + `DesktopTarget` | 服务端 Task/Session ID | 降级为 `queue`（带 `steer_fallback_reason`） | 独立服务凭据 / Model Proxy |

> **关键降级规则**：当 Orca Lead 对一个不支持同轮 `steer` 的 Harness 发出 `delivery: 'steer'` 时，宿主自动转为入队，并在回执中显式返回 `steer_fallback_reason: 'harness_steer_unsupported'`，提醒 Lead 必要时调用 `move_queued_message(position=0)` 提权。

---

## 4. Model Gateway：三大协议全桥接、密钥隔离与账本（含 Bifrost 边界）

> **权责与 Bifrost 边界（已核实）**：`services/model-gateway` 始终掌控**预算计数器（`budget_counters`）与用量账本（`usage_ledger`）的唯一真源**。单机模式使用内置轻量 TS 代理（复用 `@earendil-works/pi-ai`）；团队模式可选把协议转译与上游路由委托给独立进程运行的 **Bifrost（Apache-2.0，单实例）**——注意 Bifrost 开源版**不支持多节点 + Postgres 集群**（状态全在内存，重启需由 `model-gateway` 重放虚拟 Key 与额度），且无单次 Run 维度预算，因此我们为每个 session/run 签发带兜底额度的短期虚拟 Key，精确预留/扣减与熔断仍在 `model-gateway` 本地事务完成。

### 4.1 架构与安全隔离流程

```mermaid
sequenceDiagram
    participant SM as SessionManager
    participant MP as Model Proxy (Solo本机回环 / Team中心网关)
    participant Eng as Harness (Pi / Claude / Codex / HostedApp)
    participant Up as 上游供应商 (Anthropic / OpenAI / Gemini / Ollama)

    SM->>MP: 签发短期 sessionToken (绑定 org/ws/user/session/rootRunId/允许模型组)
    SM->>Eng: 启动会话 (只传 PROXY_URL + sessionToken，子进程零真实 Key)
    Eng->>MP: 发起推理请求 (任选 Anthropic / OpenAI / Gemini 入口路径)
    MP->>MP: 1) 验签Token + 校验四级预算配额 (Org/WS/User/Run)
    MP->>MP: 2) 解析语义模型组 (model_group -> primary / fallback[])
    MP->>MP: 3) 协议归一化与目标协议转译
    MP->>Up: 注入真实 API Key 转发流式请求
    alt 上游限流(429)或5xx不可用
        MP->>Up: 按降级链自动切换 fallback 供应商重试
    end
    Up-->>MP: 流式 SSE + Usage (含 cache_read / cache_write)
    MP-->>Eng: 转译为调用方期待的流式 SSE 格式
    MP->>SM: 原子写入 usage_ledger 并回流累加 rootRunId 已消耗 USD
```

### 4.2 三大协议全桥接矩阵

Proxy 暴露三个标准入口前缀：
- `/v1/messages`（Anthropic Messages 协议）
- `/v1/chat/completions` 与 `/v1/responses`（OpenAI Chat / Responses 协议，兼容 Ollama / vLLM / DeepSeek / OpenRouter 等自定义供应商）
- `/v1beta/models/:model:streamGenerateContent`（Gemini 原生协议）

内部通过统一中间表示 **`CanonicalLlmRequest` / `CanonicalLlmStreamChunk`** 完成任意两两互转：

| 归一化维度 | 转译要点与防坑设计 |
| --- | --- |
| **System 指令** | Anthropic `system[]` ↔ OpenAI `developer/system` message ↔ Gemini `systemInstruction`，保持段序稳定不破坏上游 Prompt Cache |
| **多模态内容** | 图片统一规范为 `{ mediaType, base64 }`，超大图按模型上限等比压缩防 413 拒收 |
| **Tool Calls / Results** | 统一工具调用 ID 映射（Gemini 无原生 tool_call_id 时由 Proxy 生成确定性合成 ID 并在回传时还原配对） |
| **Thinking / Reasoning** | 完整透传 Anthropic `thinking` 块（含 `signature` 用于多轮回传）、OpenAI `reasoning` 摘要、Gemini `thought` 块，前端独立折叠渲染 |
| **Usage 精确回填** | 兼容不同供应商流式末尾 usage 位置（含 OpenAI `stream_options.include_usage` 自动开启），精准拆出 `cache_read_tokens` 与 `cache_write_tokens` 计算真实折扣后费用 |
| **原生订阅透传** | 用户若在 Claude Code / Codex 中开启「使用本机已登录订阅（`native-passthrough`）」，则跳过代理凭据注入，仅从 CLI 事件流采集用量记账 |

### 4.3 语义模型组（Model Groups）与 Prompt Cache 稳定性规范

- **语义路由解耦**：系统内置 4 个默认语义组（可由用户/团队管理员自定义映射与降级链）：
  - `fast`（高并发摘要、简单路由、轻量脚本）
  - `standard`（日常编码 Worker、普通任务）
  - `expert`（Orca Lead、复杂架构拆解、疑难排障）
  - `vision-cua`（CUA 视觉定位与 GUI 操作）
- **Prompt Cache 稳定性铁律（前静后动）**：
  - **静态前缀（字节级稳定，严禁塞时间戳或随机数）**：基础系统指令 → Teammate 人设 → 固定工具定义 → Orca 行为契约。
  - **动态尾段（置于用户消息前段而非 System 段）**：当日记忆索引快照（日期只精确到天 `YYYY-MM-DD`，同日修改不抖动）、当前 Worktree 状态、`(Queue note)` 提示。

---

## 5. 分级权限门禁、敏感路径保护、死循环守卫与异步提问

### 5.1 三档权限策略矩阵

| 工具操作类别 | `read-only`（如 Reviewer） | `workspace-write`（如 Dev 默认） | `full-access`（信任模式） |
| --- | :---: | :---: | :---: |
| 读项目内文件、Grep/Search、只读 Git/MCP | 自动放行 | 自动放行 | 自动放行 |
| 读写目标 Worktree / 工作目录内文件 | ❌ 拒绝 | 自动放行 | 自动放行 |
| 工作目录内运行测试 / 构建命令 | ❌ 拒绝（或审批） | 自动放行（白名单/启发式） | 自动放行 |
| 越界读写目录外文件 / `git push` / `gh pr create` / 外部 MCP 写入 / 删库 | ❌ 拒绝 | ⏸ 弹同步审批卡（或「帮我批准」独立审查裁决） | 自动放行（写审计日志） |
| **敏感凭证路径**（`~/.ssh`、`~/.aws`、`~/.kube`、`.env*`、宿主数据库与密钥文件） | ❌ 硬拒绝 | ⏸ **强制二次审批** | ⏸ **强制二次审批（除非用户显式单次授权）** |

> **借鉴 LoopForge 的沙箱边界审批增强**：当会话运行在隔离沙箱（Worktree / Docker）内时，沙箱内部原生文件修改与测试默认流畅执行，把人工审批集中在**越出沙箱边界的外部写入**（`git push`、创建 PR、外部 MCP 写入）；并支持可选 **「帮我批准（`auto-review`）」** 档位，由独立只读审查模型依据策略裁决，拒绝原因直接反馈给主 Agent 而不弹窗打断人类（敏感凭证路径除外，仍强制人工确认）。

### 5.2 工具调用死循环守卫（Tool Loop Guard）

防止单 Agent 在错误参数或失败命令上无限重试烧光预算：
- **确定性硬熔断**：同一工具以相同规范化参数连续 4 次返回相同结构化错误（如 `INVALID_ARGS` / `PERMISSION_DENIED`），立即中断当前轮次并上报明确错误摘要（避免把正常长轮询或截屏误杀）。
- **高频调用复核**：单 Turn 工具调用超过软阈值（如 25 次）时，可选在后台异步用 `fast` 轻量模型复核“是在有效推进还是原地打转”（不暂停主 Agent）；判定卡死时中断并交回人类/Lead 介入。

### 5.3 同步审批 vs 非阻塞异步提问（`ask_user_question_async`）

- 同步审批仅用于**执行前必须拿到安全许可的危险操作**（或工作开始前的关键澄清）。
- 普通确认（如“是否顺手提 PR”“两种样式选哪一种”）优先走 `ask_user_question_async`：问题卡进入工作台待办栏，**不阻塞当前会话的其他队列消息、不阻塞 Orca 合批调度**；待用户回复后再作为新事件唤醒对应会话。

---

## 6. 跨 Harness 中途交接：双层结构化 Handover 协议

用户或 Lead（通过 `update_worker`）可以在会话干到一半时把引擎从 `pi` 切换到 `claude-code` / `codex`（或反向切换），确保工作不中断、上下文不丢失：

### 6.1 交接执行流程

1. **取会话发送锁**：确认目标 Session 当前无活跃 Turn（若正在运行则等待自然结束或由用户显式 `interrupt`）。
2. **构建双层交接快照（`HandoverSnapshot`）**：
   - **Layer 1 · 确定性事实层（100% 零幻觉代码拼装）**：
     - 原始用户目标与约束；
     - 当前工作目录 / Git Worktree 分支、`git status --short`、`git diff --stat` 与最近修改的关键文件路径；
     - 关联 Orca Team / Task Board 卡片状态（若属于 Orca 会话）；
     - 最近 `N` 轮（默认 6 轮，按 Token 预算截断）精简规范对话原文与关键工具结果。
   - **Layer 2 · 轻量模型压缩摘要层（可选增强，失败自动降级回 L1）**：
     - 若历史对话超过 `N` 轮，调用 `fast` 模型组对早期历史生成结构化摘要：`{ completedMilestones[], keyDecisions[], knownPitfalls[], pendingWork[] }`；
     - 若辅助模型超时或不可用，**静默降级为纯 Layer 1**，绝不因摘要失败阻断引擎切换！
3. **落库与热切**：
   - 快照写入 `session_handovers` 表（关联 `from_harness`, `to_harness`, `at_seq`, `snapshot_json`）；
   - 关闭旧引擎句柄，启动目标 Harness 新原生会话，将 `HandoverSnapshot` 作为交接首轮上下文注入，随后更新 `sessions.harness` 并写入 `session.handover.completed` 事件。

---

## 7. 自动化契约测试矩阵（RT-01 ~ RT-09）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **RT-01** | `piRpcTransportAndLimits.test.ts` | NDJSON 正常往返、超过 16 MiB 帧安全丢弃不 OOM、启动中途 `AbortSignal` 取消零孤儿进程、stderr 凭证全脱敏 |
| **RT-02** | `piBridgeHotMount.test.ts` | `rakko-pi-bridge` 动态挂载 Orca/CUA/Memory MCP，指纹变化增量热刷新不重启会话 |
| **RT-03** | `modelProxySecretIsolation.test.ts` | 子进程仅持短期 `sessionToken`；过期/伪造/越权模型组 Token 返回 401/403；真实 API Key 绝不回显给子进程或日志 |
| **RT-04** | `modelProxyProtocolBridge.test.ts` | Anthropic ↔ OpenAI Chat/Responses ↔ Gemini 三向请求/流式 SSE/ToolCall/Thinking/Usage 互转黄金用例全通过 |
| **RT-05** | `modelProxyFallbackAndLedger.test.ts` | 上游 429/503 自动切换降级链；流式完成后 `usage_ledger` 与 `rootRunId` 费用精确一致 |
| **RT-06** | `permissionAndCredentialGuard.test.ts` | `read-only` 拦截写操作；`workspace-write` 拦截 Worktree 越界；`~/.ssh` / `.env` 在各档位触发强保护 |
| **RT-07** | `toolLoopGuard.test.ts` | 连续 4 次相同 `INVALID_ARGS` 精确熔断；正常差异化轮询不误杀 |
| **RT-08** | `crossHarnessHandover.test.ts` | 从 `pi` 切到模拟 `claude-code` 生成 L1+L2 双层快照并落库；模拟 L2 摘要模型故障时无缝降级为纯 L1 完成交接 |
| **RT-09** | `promptCacheStability.test.ts` | 同日多轮对话中系统前缀字节哈希 100% 稳定，不因时间秒数或队列尾注抖动失效缓存 |
