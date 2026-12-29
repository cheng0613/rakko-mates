# Phase 0 前置 Spike 实测验证报告（2026-12-20）

> **文档版本**：`v1.0` · **更新日期**：`2026-12-20` · **状态**：`Snapshot`  
> **测试环境**：Windows 11 · Node.js `v26.13.0`（内置 `node:sqlite` + FTS5）· pnpm `12.16.1` · Git `2.55.0.windows.4`  
> **隔离原则**：所有临时安装与验证脚本均在独立 scratch 目录运行，未污染仓库主目录。

---

## 1. 实测结果总览

| Spike | 验证内容 | 状态 | 关键实测结论 |
| --- | --- | --- | --- |
| **S1** | Pi RPC 跨平台冒烟（`@earendil-works/pi-coding-agent@1.10.0`） | **✅ Windows 通过** *(WSL2 待装后补测)* | `pi --mode rpc` 实测通过：`get_state`、`prompt`（`disposition: "started"`）、`steer`（下一轮真实注入上下文）、`abort`、`agent_settled` 终态与 `stdin EOF` 优雅退出（`code 0`）全绿；自写严格 LF 分帧 JSONL 成功保留含 `U+2028` 的文本无崩溃 |
| **S2** | Pi 自建权限门禁（`rakko-pi-bridge`） | **✅ 通过** | 最小扩展通过 `pi.on("tool_call")` 异步回调本机策略端点并返回 `{ block: true, reason }`：成功阻断 `bash` 工具执行（哨兵文件未创建），且阻断原因准确回传给下一轮模型 |
| **S3** | Pi 指向本地回环代理（Zero Key Leak） | **✅ 通过** | 扩展通过 `pi.registerProvider("rakko-proxy", { baseUrl, apiKey, headers, api: "openai-completions" })` 路由至 `http://127.0.0.1:<port>/v1`；子进程剔除全部真实 `*_API_KEY` 环境变量，代理成功截获 `x-rakko-session-token`、完整请求体与流式 `usage` |
| **S7** | Better Auth + SQLite + 许可证审计 | **✅ 通过** | `better-auth@1.7.31`（MIT）可直接挂载 Node 26 内置 **`node:sqlite`（`DatabaseSync`）**（无需编译 `better-sqlite3` C++ 插件！）；`organization({ teams: { enabled: true }, dynamicAccessControl: { enabled: true } })` 自动建齐 10 张表并跑通 `signUpEmail → createOrganization → createTeam`；FTS5 虚拟表可用；450 个传递依赖 **0 个 AGPL/GPL/SSPL** |
| **补充** | Windows Git Worktree & 工具链坑点 | **✅ 通过** | `git worktree add / diff / commit / remove --force` 在 Windows 11 正常运行；捕获两个真实 Windows 工程坑点并已写入 `AGENTS.md`（见下文第 3 节） |
| **S8** | 现成 Dify Workflow/Agent 接口实测 | **⏸ 待配置凭据** | 需提供目标 Dify 实例的 `DIFY_BASE_URL` 与测试 `DIFY_APP_API_KEY` 后即可一键运行实测（v0.1 M2 前置） |
| **S4** | Bifrost 单实例治理实测 | **⏸ 延后（M5 前置）** | 本机暂未安装 Bifrost 二进制/Docker；M0–M4 默认使用单机内置 TS Model Gateway，不阻塞 v0.1 |
| **S5** | Windows 本机 `cua-driver` 实测 | **⏸ 待环境（M4 前置）** | 本机未安装 Python；M4 启动 CUA 前安装 Python 后补测（严禁安装 AGPL `cua-perception`） |
| **S6** | Docker `trycua/cua-xfce` 沙箱实测 | **⏸ 待环境（M4 前置）** | 本机未安装 Docker Desktop；M4 启动 CUA 并行沙箱前补测 |

---

## 2. 详细实测证据

### 2.1 S1 + S2 + S3：Pi `1.10.0` RPC 真实事件流与权限拦截

- **安装版本与入口**：`@earendil-works/pi-coding-agent@1.10.0`（MIT），CLI 入口 `dist/bundle/cli.js`。
- **实测启动参数**：
  ```text
  node dist/bundle/cli.js --mode rpc --no-session --no-extensions -e rakko-pi-bridge-spike.ts --agent-dir <tmp> --provider rakko-proxy --model rakko-spike-1
  ```
- **实测观测到的真实事件序列**：
  `response` → `agent_start` → `turn_start` → `message_start` → `message_update` → `message_end` → `tool_execution_start` → `tool_execution_end` → `turn_end` → `agent_end` → **`agent_settled`**。
- **关键确认点**：
  1. `prompt` 返回 `{ disposition: "started" }` 后需持续消费事件直到 `agent_settled`；
  2. `pi.on("tool_call")` 异步回调本机策略服务返回 `{ block: true, reason }` 后，`bash` 物理命令完全未执行，阻断原因作为工具错误回传给模型；
  3. `steer` 指令在流式执行期间发送返回 `{ success: true, command: "steer" }`，并确认注入到了下一轮请求上下文；
  4. `abort` 指令返回 `{ success: true }` 并立即触发 `agent_settled`；关闭 `stdin` 后子进程以退出码 `0` 优雅退出；
  5. 模型流式输出含 `U+2028`（Unicode 行分隔符）时，严格按 `0x0A`（LF）切分的缓冲解析器完整保留并无损 `JSON.parse`。

### 2.2 S7：Better Auth `1.7.31` + Node 26 `node:sqlite` + 许可证审计

- **重大工程收益**：Node `v26.13.0` 内置 `node:sqlite`（`DatabaseSync`）**原生包含 FTS5**，且 `better-auth@1.7.31` 内置 Kysely 方言可直接托管 `DatabaseSync` 实例，意味着 **Solo 单机版零 C++ 原生编译依赖（省去 Windows `node-gyp` / Visual Studio Build Tools 踩坑）**。
- **实测建表清单（10 张）**：`account, invitation, member, organization, organizationRole, session, team, teamMember, user, verification`。
- **实测业务流**：`signUpEmail (200 + session cookie)` → `createOrganization (rakko-org)` → `createTeam (Core Workspace)` 一次通过。
- **传递依赖许可证汇总（共 450 实例）**：`MIT: 203`、`Apache-2.0: 173`、`0BSD: 27`、`BSD-3-Clause: 27`、`ISC: 12`、`BlueOak-1.0.0: 8`，**`AGPL / GPL / SSPL: 0`**。

---

## 3. 本次实测顺手捕获的 Windows 11 真实工程坑点

1. **PowerShell 5.1 `UTF-8 BOM` 破坏 Volta / JSON 解析**：PowerShell `Set-Content -Encoding UTF8` 默认写入 BOM，导致 Volta 解析 `package.json` 直接报错（`exit 126`）。所有脚本与生成工具必须写 **UTF-8 无 BOM + LF**（已写入 [AGENTS.md](../../AGENTS.md)）。
2. **pnpm 12 默认阻止依赖构建脚本**：安装含 `protobufjs` 的依赖树时 pnpm 12 返回 `ERR_PNPM_IGNORED_BUILDS`；M0 初始化 Monorepo 时需在根 `package.json` 的 `pnpm.onlyBuiltDependencies` 显式声明白名单。
3. **Git `core.autocrlf` 提醒**：Windows 上未设 `.gitattributes` 时 Git 会把 LF 转 CRLF，M0-01 必须第一时间落地 `.gitattributes` 强制 `* text=auto eol=lf`。
