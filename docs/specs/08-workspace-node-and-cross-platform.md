# 方案 8：执行节点、双模工作区（Git/容器沙箱/PTY）与跨平台详细设计（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **关联决策**：[ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)  
> **所属服务**：`services/workspace-node` + `apps/node-agent`  
> **上游总览**：[docs/architecture.md](../architecture.md) · **关联方案**：[01-orca-collaboration.md](./01-orca-collaboration.md)、[04-cua-runtime.md](./04-cua-runtime.md)、[07-open-source-landscape-and-modular-services.md](./07-open-source-landscape-and-modular-services.md)、[10-security-and-operations.md](./10-security-and-operations.md)

---

## 1. 服务职责、双模工作区模型与四类执行节点

Control Plane 绝不假设代码仓、子进程、PTY 终端或桌面环境一定在控制面本机。`services/workspace-node` 统一封装所有物理执行面操作，**从 Stage A 起正式解耦「项目代码来源（`ProjectSourceKind`）」与「执行工作区驱动（`WorkspaceDriverKind`）」**，支撑本地 Agent Desktop 与云端 LoopForge 式 SOP 编排同构共存：

| 维度 | 取值枚举 | 语义与适用场景 |
| --- | --- | --- |
| **项目来源（`sourceKind`）** | `local_dir` | 本机文件夹或本地 Git 仓库（Desktop 默认） |
| | `git_repo` | 云端 GitHub / GitLab 仓库（记录 `repoUrl`、`defaultBranch`、`gitProviderId`，复用于隔离拉仓、推送与提 PR） |
| **执行驱动（`workspaceDriver`）** | `local_worktree` | 本机目录 / Git Worktree 隔离（毫秒级创建、直接联动本机工具链） |
| | `docker_sandbox` | 本地或云端 Docker 隔离容器沙箱（自动挂载/克隆仓库、独立运行依赖与测试、完结可回收；与 LoopForge 多分支 SOP 编排天然同构） |
| | `cloud_runner` *(Stage D)* | 团队云端 Runner 容器池（经 `apps/node-agent` 调度） |
| | `ssh` *(Stage D 可选)* | 个人/运维远端 Linux 开发机（不作为 SOP 主模型，仅作可选执行节点） |

> **沙箱内外分层审批（借鉴 LoopForge）**：当会话运行在 `local_worktree` 隔离目录或 `docker_sandbox` 隔离容器内时，沙箱内的本地文件读写与测试命令可按档位流畅放行；所有越出沙箱边界的外部写入动作（`git push`、创建 PR、外部 MCP 写操作、访问宿主敏感路径）强制触发审批门禁。

通过 `NodeExecutor` / `WorkspaceDriver` 抽象，底层连通形态覆盖四类节点：

| 节点类型（`kind`） | 适用场景 | 连通方式 | 典型能力 |
| --- | --- | --- | --- |
| **`local`** | Solo 单机模式与同机部署 | 进程内直调（In-Process） | 本机 Pi / CLI、Git Worktree、本机 PTY、`browser_cdp` / `host_desktop` / 本地 Docker 沙箱 |
| **`lan_direct`** *(同网段直连)* | 同一办公室/局域网内，借用同事电脑的本地 GPU 模型（Ollama/vLLM）或专用 Harness（Pi/Codex/Xcode） | **mDNS 局域网发现（`_rakko-node._tcp.local`）或 LAN IP 配对 → 双向 TLS + Ed25519 直连**（零公网中转、毫秒延迟） | 同网段低延迟模型转发 + 隔离客座工作区/容器执行对方共享的 Harness |
| **`ssh`** | 开发者已有 Linux/macOS 远端开发机、无须预装完整节点服务 | 宿主发起 SSH（复用 ControlMaster/通道）+ 远端轻量 `rakko-pi-manager` | 远端代码仓与 Worktree、远端 Pi（Unix Socket detach/reattach）、远端 PTY |
| **`remote_node`** | 团队模式下的成员笔记本、公司构建机、Linux CUA 沙箱集群 | **`apps/node-agent` 主动发起单向 Outbound WSS 外连控制面**（天然穿透内网 NAT） | 全量执行能力：多 Harness、Worktree、PTY、并行 Docker CUA 沙箱池、成员间定向共享 |

---

## 2. 节点注册、三档所有权与成员/同网段双层共享（模型 + Harness）

### 2.1 配对与三档所有权模型
1. **发起配对**：用户在 Web UI（或 CLI）添加执行节点时选择所有权：
   - **`personal`（私有默认）**：强绑定 `owner_user_id`，仅本人可调度；
   - **`member_shared`（成员主动定向共享）**：节点所有者主动签发带细粒度配额与隔离边界的 **Share Grant**，向指定同事或指定工作区开放本机上的**模型推理能力**与/或**Harness 执行器**（类似 Cindy `provider-share` + 远端代理限额）；
   - **`workspace_shared`（团队公共池）**：仅 `admin` / `owner` 可注册，供同工作区成员按标签调度。
2. **一次性配对码与 Ed25519 鉴权**：无论 `remote_node` 还是 `lan_direct`（同网段发现），均须先通过 10 分钟有效的 `pairing_token` 完成 **Ed25519 公钥交换与显式人工确认**——**同网段绝不免鉴权**！控制面/本机签发短期接入 JWT（24h 心跳续期），支持随时一键吊销。

### 2.2 成员共享双层能力规范（模型共享 + Harness 执行器共享）
| 共享层级 | 共享内容 | 强隔离与配额边界 |
| --- | --- | --- |
| **层 1 · 模型推理共享（Model Sharing）** | 共享本机 Ollama / vLLM、API 供应商或模型组给同网段/同服务成员 | ① 通过 `mg_provider_shares` 签发受邀者专属路由，**借用方永远拿不到真实 API Key**；② 按受邀成员设置日/周 Token 与 USD 硬上限；③ 实时展示用量与一键吊销 |
| **层 2 · Harness 执行器共享（Delegated Harness）** | 共享对方机器上已装好的 Pi / Codex / Claude / 专用工具链（如 macOS Xcode、GPU 环境） | ① **强制客座隔离（Guest Isolation）**：受邀者任务只能落盘在宿主预设的专用隔离目录 `<guestRoot>/<callerUserId>/<sessionId>` 或 Docker 容器内，**物理阻断读取宿主私人文件、宿主 `~/.ssh` 与宿主个人记忆**；② 仅放行授权白名单内的 Harness 与并发槽位上限（如最多借用 2 个并发 Worker）；③ 所有借用执行记录完整归入审计日志，宿主随时一键中止并回收 |

### 2.2 能力上报与调度路由标签
`node-agent` 连接握手与每 30 秒心跳上报实时能力快照 `NodeCapabilities`：
```json
{
  "os": "windows",
  "arch": "x64",
  "harnesses": ["pi", "claude-code"],
  "shells": ["git-bash", "powershell", "wsl"],
  "gitVersion": "2.55.0",
  "dockerAvailable": true,
  "dockerBackend": "wsl2",
  "hostDesktopInteractive": true,
  "maxConcurrentCua": 2,
  "activeCuaCount": 0,
  "activeSessionCount": 3,
  "tags": ["gpu", "cn-office"]
}
```
调度规则：
- 创建 Worker / 执行 Workflow 节点 / 申请 CUA 沙箱时，先由 `identity-team.checkNodeAccess` 核验所有权（`personal` 仅限本人），再按 `capabilities` 与标签匹配最优在线节点。

---

## 3. `apps/node-agent` Outbound WSS 多路复用协议

为避免企业防火墙开一堆端口，`node-agent` 仅维持**一条 TLS 加密的 Outbound WSS 长连接**连向 `api-gateway`，内部按逻辑通道多路复用 4 类帧：

| 逻辑通道 | 方向 | 负载说明 | 断线恢复策略 |
| --- | --- | --- | --- |
| `ctrl.rpc` | 双向 | 下发创建 Worktree / 启停 Harness / 归档确认 / 健康探针；携带 `Idempotency-Key` | 超时报错并按幂等键安全重试 |
| `agent.stream` | Node → CP | 转发本地 Harness 规范事件（带 `sessionId + localSeq`） | 节点本地环形缓存最近 5 分钟事件，重连后补发 |
| `pty.stream` | 双向 | 二进制终端输入/输出与 `resize` 帧 | 远端 PTY 保活不退出，重连后回放终端环形缓冲 |
| `cua.novnc` | 双向 | 按需激活的容器 `websockify` 二进制流（平时零流量） | 断线自动关闭流并释放 Control Lease |

> **关键不变量（断网不杀活）**：控制面与 `node-agent` 之间短暂网络闪断（如 Wi-Fi 切换或控制面重启）时，**节点上正在运行的 Pi/CLI 进程、PTY 与 Worktree 绝不被强杀**；WSS 指数退避重连成功后进入「节点状态对账」（见方案 10），上报所有仍在运行的 `sessionId / dispatchEpoch / containerId`。

---

## 4. SSH 远端执行节点设计

面向尚未安装 `node-agent` 的远端 Linux/macOS 服务器：
1. **凭据安全**：SSH 连接优先复用本机 `ssh-agent` / OS 密钥链或指定密钥文件路径；**绝不将明文私钥或密码存入数据库**（若用户显式托管密码/密钥，须经方案 10 定义的加密密钥库存储）。
2. **连接复用与超时**：启用 SSH 连接复用与心跳保活（`ServerAliveInterval=15`），单条管理命令默认超时 30s。
3. **远端 Pi 托管（`rakko-pi-manager`）**：在远端通过单实例轻量守护进程以 Unix Domain Socket 托管多个 `pi --mode rpc` 子进程；SSH 断开时子进程保持运行，重连后按 `sessionId` reattach，并受闲置超时自动回收。
4. **远端归档安全守卫**：归档 SSH Worker 时，必须经只读查询确认远端进程已停止并返回停机回执；远端不可达时保留 Worker 槽位并提示用户，不静默标为已归档。

---

## 5. Git Worktree 生命周期与 Diff 引擎

### 5.1 标准化路径与分支命名
- **Worktree 根目录**：默认 `<dataDir>/worktrees/<projectHash>/<teamShortId>/<workerLabel>-<shortId>`（独立于主仓库外，避免主仓库 `.gitignore` 误扫或 IDE 索引卡死）。
- **分支命名**：`rakko/<teamShortId>/<workerLabel>-<shortId>`，创建时记录基线提交哈希 `base_commit_sha` 与目标合流分支 `target_branch`。
- **路径规范化与主仓识别**：通过 `git rev-parse --git-common-dir` 解析任意子目录或 linked worktree 对应的**主仓库根路径**，供 `knowledge-memory` 做项目级记忆归并。
- **Git HTTPS 凭据防钓鱼注入（借鉴 LoopForge）**：需要 `git fetch / push` 时，通过临时 `GIT_ASKPASS` 指向极简宿主脚本，**脚本本身绝不含明文 Token**，仅向宿主回环校验当前请求 URL 的精确主机名与协议（例如精确匹配 `https://github.com`，拒绝 `https://github.com.evil.com`、`http://` 或任意未知域名）后才按当轮发言人身份动态应答凭据。

### 5.2 幂等操作契约（支持 Saga 补偿）
| 操作 | 幂等语义 | 防坑细节 |
| --- | --- | --- |
| `createWorktree(reqId, repoRoot, baseRef, branch)` | 同 `reqId` 重试直接返回已建记录 | 创建前先做 `git worktree prune` 清理失效元数据；Windows 下校验路径总长度 |
| `getWorktreeDiff(worktreeId, limits)` | 只读 | 单文件 Diff 超过 512 KB 或二进制文件仅返回元信息与 stat，防止超大锁文件/打包产物撑爆 WS 与内存；同时统计 `untracked` 文件 |
| `mergeWorktree(worktreeId, strategy: 'merge' \| 'squash' \| 'cherry_pick')` | 冲突时零破坏回滚 | 合并冲突绝不强行覆盖目标分支，返回冲突文件路径列表交由 Lead 或人类在 Diff 视图处理 |
| `removeWorktree(worktreeId, deleteBranch)` | 幂等（目录已不存在视为成功） | **先关闭绑定该目录的所有 PTY 与子进程句柄**，Windows 下遇 `EBUSY/EPERM` 执行退避重试（200ms / 500ms / 1500ms）后再执行 `git worktree remove --force` |

---

## 6. PTY 终端管理

- **驱动封装**：使用 `node-pty`（Windows 底层走 **ConPTY**，macOS/Linux 走原生 `openpty`），按 `(nodeId, sessionId | worktreeId)` 隔离会话。
- **环形历史缓冲**：每个活跃 PTY 在节点内存保留最近 **256 KB** 输出缓冲，前端切换标签页或断网重连后立即恢复屏幕上下文。
- **背压与限流**：高速刷屏命令（如 `cat` 百万行日志）按 16ms 合并帧推送，避免把 WebSocket 阻塞卡死控制命令。
- **安全与回收**：PTY 继承对应节点的最小权限环境变量（绝不注入控制面数据库密钥或 Provider API Key）；超过 4 小时无任何连接且无活跃子进程自动回收。

---

## 7. 跨平台工程矩阵（Windows 11 / macOS / Linux）

考虑到核心开发与大量用户运行在 **Windows 11**，所有节点能力从第一天起按三平台显式设计与验收，严禁默认 POSIX 假设：

| 工程维度 | Windows 11（一等公民） | macOS | Linux |
| --- | --- | --- | --- |
| **进程树清理** | **Win32 Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），彻底消灭子 Shell / Node 孤儿进程 | `detached: true` + `kill(-pgid)` | `detached: true` + `kill(-pgid)`（可选 cgroup） |
| **Pi 默认 Shell** | Git Bash（随 Git for Windows，Pi 自动探测）优先；支持切换 PowerShell 或直接运行于 WSL2 | `/bin/zsh` 或 `/bin/bash` | `/bin/bash` 或 `/bin/sh` |
| **路径与大小写** | 规范化统一使用 `/` 存储逻辑路径；比较路径大小写不敏感；开启 `git config core.longpaths true` 防 260 字符超限；文件删改前显式释放句柄 | APFS 默认大小写不敏感；`fs.realpath` 消除 `/var → /private/var` 歧义 | 大小写敏感，注意软链规范化 |
| **行尾换行** | 仓库强制 `.gitattributes` 规范 LF，Diff 统计屏蔽纯 CRLF 噪声 | LF | LF |
| **PTY 终端** | ConPTY（默认 PowerShell / Git Bash 可选），UTF-8 代码页强制 `chcp 65001` | 原生 PTY | 原生 PTY |
| **Docker CUA 沙箱** | 依赖 **Docker Desktop（WSL2 后端）**；未安装时可自动路由到团队 Linux 沙箱节点或降级 `browser_cdp` | Docker Desktop / OrbStack / Colima | 原生 Docker Engine / Rootless Docker |
| **本机 `host_desktop` CUA** | 支持 MIT 版 `cua-driver mcp`，**必须运行在已登录的交互式桌面或 RDP 会话中**（不支持无头 Windows Service） | 支持 `cua-driver`，需授权 Accessibility 与 Screen Recording，支持独立虚拟屏 | 支持 X11 / Wayland（Sway / Hyprland / GNOME / KDE），支持独立虚拟屏 |

---

## 8. 专属数据表与契约测试矩阵（WN-01 ~ WN-09）

专属数据表（`services/workspace-node` 独占）：
- `wn_nodes`（节点注册、三档所有权、公钥、LAN/WSS 端点、能力快照、心跳时间、状态）
- `wn_node_pairings`（一次性配对码哈希与过期时间）
- `wn_share_grants`（`member_shared` 成员间 Harness 共享授权：受邀人/工作区、允许 Harness 白名单、客座隔离模式、并发上限、有效期、吊销时间）
- `wn_projects`（工作区项目：支持 `source_kind: 'local_dir' | 'git_repo'`、`node_id`、`root_path`、`repo_url`、`git_provider_id`、`default_driver`、`is_git`、`default_branch`）
- `wn_worktrees`（`id`, `project_id`, `node_id`, `owner_worker_id`, `branch`, `base_commit_sha`, `path`, `status`, `diff_stat_json`）
- `wn_pty_sessions`（活跃终端元数据与所属节点）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **WN-01** | `nodePairingAndOwnership.test.ts` | Ed25519 配对签发与吊销生效；`personal` 节点拒绝他人的调度请求 |
| **WN-02** | `nodeAgentWssReconnect.test.ts` | 模拟 WSS 断连 10 秒，本地运行中子进程不中断，重连后补发遗漏事件并完成对账 |
| **WN-03** | `worktreeSagaIdempotency.test.ts` | 相同 `reqId` 重复建/删 Worktree 幂等；合并冲突不破坏目标分支 |
| **WN-04** | `worktreeWindowsLockAndLongPath.test.ts` | Windows 下深层路径与占用句柄退避清理通过；`git-common-dir` 正确归并主仓路径 |
| **WN-05** | `diffSizeGuard.test.ts` | 10MB 二进制与大文件变更仅返 stat，不撑爆内存与 WS 帧 |
| **WN-06** | `processTreeKillWindowsPosix.test.ts` | 终止嵌套派生孙进程的命令后零孤儿进程残留（Windows Job Object / POSIX PGID） |
| **WN-07** | `ptyBackpressureAndReplay.test.ts` | 高速刷屏不阻塞控制 RPC 通道；重连回放 256KB 环形缓冲 |
| **WN-08** | `sshRemoteArchiveGuard.test.ts` | SSH 主机不可达时拒绝静默归档远端 Worker，保留槽位并回报明确原因 |
| **WN-09** | `lanDirectAndMemberShareIsolation.test.ts` | 同网段 `lan_direct` 未配对拒绝访问；`member_shared` 借用方强限客座隔离目录/配额且一键吊销即生效 |
