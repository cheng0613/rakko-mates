# 方案 10：安全威胁模型、重启对账、合规与运维详细设计（L2 Technical Spec）

> **文档版本**：`v1.0` · **更新日期**：`2026-12-20` · **状态**：`Active`  
> **覆盖范围**：全系统横切关注点（`apps/solo-daemon`、`apps/api-gateway`、`apps/node-agent` 及全部 `services/*`）  
> **上游总览**：[docs/architecture.md](../architecture.md) · **依赖依据**：[dependency-audit-2026-12-20.md](../verification/dependency-audit-2026-12-20.md)

---

## 1. 安全威胁模型与纵深防御矩阵

本系统同时具备「执行本机 Shell/代码」「驱动桌面鼠标键盘」「托管任意 HTML 微应用」「多用户共享模型配额」四类高危能力，必须以 **默认零信任（Fail-Closed）** 为前提建立威胁模型：

| 威胁编号 | 攻击面与场景 | 核心缓解措施（硬工程控制） |
| --- | --- | --- |
| **T1 · 本机回环劫持** | Solo 模式“免登录”下，用户浏览器打开的恶意网页向 `127.0.0.1:3741` 发跨站请求 / WS 连接或实施 **DNS Rebinding**，窃取本机文件与 Shell 执行权 | ① Solo 默认仅绑定 `127.0.0.1`（严禁默认 `0.0.0.0`）；② 启动生成 256-bit `local_access_token`（存 `0600` 文件），Web 首次经 CLI 一次性链接换取 `HttpOnly; SameSite=Strict` 会话 Cookie；③ 强制校验 `Host` 头（仅放行 `127.0.0.1:<port>` / `localhost:<port>`）与 WS `Origin` 严格白名单，外部网页一律 `403` 拒绝 |
| **T2 · Agent 越权与间接 Prompt 注入** | 恶意代码仓、网页、知识库文档、PR 评论藏匿注入指令诱导 Pi 执行 `rm -rf` 或外传 `~/.ssh`（已核实 Pi 无内置审批且自身不构成 OS 边界） | 三级执行隔离（见第 2 节）：① 应用层 `rakko-pi-bridge` `tool_call` 拦截 + 敏感路径硬审批 + 陌生仓库项目信任门禁；② 不可信数据统一包裹 `<retrieved_document trusted="false">`；③ 高风险任务强制切容器/VM 强隔离 |
| **T3 · 外部 MCP 投毒与托管插件 XSS** | 外部 MCP 更新后在 tool description 塞入隐藏指令；托管 HTML 微应用试图窃取主工作台 Cookie/Token 或向未知域名回传业务数据 | ① 外部 MCP 落库 `tool_schema_sha256`，描述漂移即冻结待复审（方案 09）；② 托管应用强制**独立隔离 Origin + 动态严格 CSP + 8 维权限增量复审**（方案 05） |
| **T4 · 静态与日志凭据泄露** | 数据库被拷贝、日志被上传或 CUA 截屏录下明文 API Key / SSH 私钥 / 密码 | ① Provider Key、OAuth Token、托管 SSH 凭据与持久化浏览器 Profile 全部静态加密（见第 3 节）；② 子进程与托管应用永远只拿短期受限 Token；③ 日志、stderr、错误栈、CUA 审计统一走正则脱敏管道 |
| **T5 · 多租户越权与配额刷爆** | 同组织跨工作区偷看数据、越权调度他人私人电脑、外部分享链接被脚本刷爆模型账单 | ① 所有服务强制 `RequestContext` 校验 `(orgId, workspaceId, role)`；② `personal` 节点强绑 `owner_user_id`；③ `model-gateway` 本地事务原子预留四级预算（方案 07 第 5.2 节）；④ 外部分享 URL 独立 `quota_usd` + RPM 限频 + 访客 BYOK 内存透传不落库 |
| **T6 · 同网段与成员共享 Harness 越权** | 同局域网未授权设备扫描直连，或借用同事共享 Harness 时越界读取宿主个人文件/私钥/个人记忆，或借用方滥用他人配额 | ① `lan_direct` 同样强制显式配对 + Ed25519 双向 TLS，绝不因同网段豁免鉴权；② `member_shared` 借用任务**强制 L2/L3 客座隔离（专属客座目录或容器）**，硬阻断访问宿主主目录、`~/.ssh` 与宿主个人记忆；③ 按受邀人设置独立日/周配额与并发上限，支持随时一键吊销并记录审计；④ 共享外部商业订阅仍明示遵循供应商服务条款 |

---

## 2. 执行隔离分级（正视 Pi 安全边界）

Pi 官方安全文档明确指出：应用层审批、监控与 project trust 都不是 OS 级安全边界。因此系统向用户明确声明并支持 **3 级隔离档位**：

| 隔离级别 | 运行载体 | 防护能力 | 适用场景 |
| --- | --- | --- | --- |
| **L1 · 进程内门禁（默认日常）** | 本机 OS 用户 + `rakko-pi-bridge` `tool_call` 拦截 + Worktree 隔离 | 防止模型误操作与常见敏感路径读取，但不能抵御针对 OS 用户的恶意二进制代码 | 受信任的自有代码仓库日常开发 |
| **L2 · 受限 OS 账号 / 目录边界** | 专用低权限 OS 账号（仅授权项目目录） | 隔离用户主目录个人文件与 SSH/云凭据 | 团队共享构建机 |
| **L3 · 容器 / VM 强隔离** | Docker 容器（非 root、只挂载目标 Worktree、可断外网或配白名单出口）或 CUA 沙箱 VM | 真正操作系统级隔离，限制进程、网络与文件系统 | 陌生第三方仓库审阅、自动化执行不受信任脚本、并行 CUA 浏览公网页面 |

---

## 3. 凭据加密与密钥轮换

1. **Solo 单机模式**：
   - 优先使用 OS 原生密钥链（Windows **DPAPI** / macOS **Keychain** / Linux **libsecret**）保护一把 256-bit 本地主密钥（KEK）；
   - 数据库中所有密文字段（`encrypted_secret`）采用 **AES-256-GCM** 信封加密（携带独立 96-bit nonce 与 `key_version`）。
2. **Team 团队模式**：
   - 控制面启动注入 `RAKKO_MASTER_KEY`（或对接 AWS KMS / HashiCorp Vault），数据库绝不存明文主密钥；
   - 支持在线密钥轮换：新增 `key_version = N+1`，后台任务批量重加密旧密文后退役旧版本。
3. **传输安全**：
   - 团队版 `api-gateway`、`node-agent` WSS、服务间 HTTP-RPC 与 NATS 全部启用 TLS 1.3；内部微服务通信附加短期签名服务令牌或 mTLS。

---

## 4. 统一启动与崩溃对账协议（Startup & Crash Reconciliation）

无论 `solo-daemon`、任一独立 `services/*` 还是 `apps/node-agent` 发生异常崩溃或升级重启，启动就绪探针放行前/后按确定性 **6 步幂等对账** 恢复全局一致性：

```mermaid
flowchart TD
    Boot["服务启动 / 节点重连"] --> S1["1. Outbox 补偿：重放所有未投递的 outbox_events"]
    S1 --> S2["2. Saga 对账：扫描超时未结的 provisioning / archiving 记录并续推或逆序补偿"]
    S2 --> S3["3. 节点探活宽限 (30s)：接收 node-agent 上报的真实存活进程与容器清单"]
    S3 --> S4["4. 运行态对账：库里仍标 running 但进程已消失的 Session/Worker 按 host_restart_orphan 结算终态"]
    S4 --> S5["5. Workflow 恢复：waiting_human 保持挂起；中断的 running 节点按幂等策略重试或标失败"]
    S5 --> S6["6. 资源清理：销毁孤儿 rakko.managed 容器、回收过期 Control Lease 与 HostFocusMutex、git worktree prune"]
```

关键边界规则：
- **绝不静默丢弃运行中任务**：步骤 4 结算孤儿 `running` Worker 时，遵循 `Dispatch Epoch` 规则，若仍欠本轮回报则由宿主发 `[Host Fallback Report: host_restart_orphan]` 通知 Lead，让 Lead 决定是否重派。
- **重连不杀活**：`node-agent` 只要在 30s 宽限期内重连并上报某 `sessionId` 仍存活，控制面立即接回事件流而不触发错误结算。

---

## 5. 审计日志、可观测性与数据保留（Retention & GC）

### 5.1 统一不可变审计日志（`audit_logs`）
由 `identity-team`（或独立审计写入器）统一记录高敏动作（只追加，Team 模式提供 JSONL / SIEM Webhook 导出）：
- 身份与权限：登录、登出、角色变更、成员移除、邀请接受；
- 节点与接管：节点配对/吊销、申请/强制抢占 `Control Lease`；
- 审批与安全：高危工具审批决议、Workflow `human_gate` 决策、敏感凭证路径授权、外部 MCP Schema 漂移复审；
- 应用托管：插件发布、通道回滚、权限扩容批准、紧急下架、分享链接创建/吊销；
- 预算治理：预算策略修改、熔断触发与追加额度放行。

### 5.2 日志、指标、追踪与诊断包
- **结构化日志（JSON）**：全服务经 `@rakko/service-kit` 输出，统一字段 `ts, level, service, traceId, orgId, workspaceId, sessionId?, teamId?, runId?, msg`，内置凭据正则脱敏器。
- **Metrics（Prometheus `/metrics`）**：活跃会话数、Orca 排队深度、Workflow 节点耗时、Model Gateway 延迟与 429 率、CUA 沙箱槽位占用、Outbox 积压条数。
- **一键诊断包**：提供 `rakko doctor --bundle`（采集配置摘要、最近错误日志、节点探活、队列与对账状态，自动脱敏密钥与个人路径），便于社区排查 Issue。

### 5.3 数据保留与自动垃圾回收策略（可配置）
| 数据类别 | 默认保留周期 | 清理策略 |
| --- | --- | --- |
| `session_events` / 对话历史 | 永久（用户手动归档/删除） | 归档超过 90 天可压缩存储 |
| `cua_timeline_steps` 截图文件 | **14 天**（团队可配 7–90 天） | 到期删除截图二进制，保留文字动作轨迹 |
| `outbox_events`（已投递） | **7 天** | 后台定时批量删除 |
| `idempotency_keys` 缓存 | **24 小时** | 到期自动清理 |
| 已软卸载托管应用数据 | **30 天** | 满期前提醒，满期彻底清理 KV/Records/Files/KB |
| 休眠/未关联临时 Worktree | 按项目策略（默认 14 天提醒） | **有未合并 Diff 绝不自动删除** |

---

## 6. 升级治理、版本兼容与备份恢复

### 6.1 数据库迁移与独立微服务滚动升级
- **Expand-and-Contract（先扩后缩）**：
  1. 数据库迁移脚本必须纯向后兼容（先加新列/新表，允许旧代码继续跑）；
  2. 先执行 `db:migrate`（单机启动自动执行，团队版由发布流水线独立 Job 执行），再滚动升级各 `services/*`；
  3. `@rakko/contracts` 遵循追加兼容；`node-agent` 握手声明 `protocolVersion`，控制面明确提示不兼容的旧节点升级，不静默崩溃。
- **Pi 上游版本治理**：锁定精确版本，升级前跑完 `RT-01 ~ RT-09` 契约与 Spike 验证后才合入主干。

### 6.2 备份与恢复
- **Solo 单机模式**：
  - `rakko backup --out <dir>`：使用 SQLite 在线热备份（`VACUUM INTO`）导出一致快照，同时打包 Markdown 记忆、本地产物与清单（**不打包明文 OS 密钥链**，单独提示用户保管主密钥恢复码）；
  - `rakko restore --from <dir>`：校验完整性后离线还原并触发启动对账。
- **Team 团队模式**：PostgreSQL 定时 `pg_dump` + WAL PITR 时间点恢复 + S3/MinIO 开启 Bucket Versioning。

---

## 7. 开源合规、供应链与第三方订阅条款边界

1. **本项目许可证建议**：采用 **Apache-2.0**（含明确专利许可，与 Cindy / Bifrost / Drizzle 生态高度兼容，对企业私有部署与二次生态友好）。
2. **CI 自动化许可证与供应链门禁**：
   - 每次 PR 运行依赖许可证扫描 + 生成 CycloneDX **SBOM**：
     - **放行**：MIT、Apache-2.0、BSD-2/3-Clause、ISC、0BSD；
     - **硬阻断（CI 失败）**：**AGPL / GPL / SSPL**（特别防止误引入 `cua-perception` 的 AGPL-3.0 模型或任何 Copyleft 传染库）；
     - **人工复核并登记 `THIRD_PARTY_NOTICES.md`**：MPL-2.0、LGPL（仅允许独立进程或动态使用，不静态混编）。
3. **第三方 CLI 订阅条款（ToS）合规边界**：
   - 当用户配置 Claude Code / Codex 原生订阅透传（`native-passthrough`）时，产品界面明确提示：**用户须自行遵守上游供应商的服务条款与使用限额**；
   - **企业多用户团队场景强约束**：禁止用单个个人订阅账号向多用户共享转售；团队共享池必须使用官方商业 API Key、云厂商（Bedrock / Vertex / Azure）或合规自部署模型端点。

---

## 8. 安全与运维自动化验收矩阵（SEC-01 ~ SEC-09）

| 编号 | 测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **SEC-01** | `soloLoopbackCsrfAndRebind.test.ts` | 伪造 `Host: evil.com` 或外部 `Origin: https://evil.com` 连 `127.0.0.1` HTTP/WS 一律返回 `403`；缺 `local_access_token` 拒绝 |
| **SEC-02** | `secretEncryptionAndRedaction.test.ts` | DB 中凭据均为 AES-256-GCM 密文；刻意触发错误日志与 stderr，验证所有 Key/Token 100% 脱敏 |
| **SEC-03** | `startupCrashReconciliation.test.ts` | 杀掉模拟运行中的 Worker 进程后重启控制面，6 步对账准确结算 `host_restart_orphan`、补发 Outbox、补偿半截 Saga 并清理孤儿容器 |
| **SEC-04** | `auditLogImmutability.test.ts` | 关键管理/审批/强抢租约/插件下架操作均产出完整 `audit_logs` 记录且携带 `traceId` 与 `actorUserId` |
| **SEC-05** | `backupAndRestoreIntegrity.test.ts` | 在并发写入期间执行 `rakko backup`，还原到新目录后所有会话 `seq`、Task Board 与托管应用完整无损 |
| **SEC-06** | `retentionGcSafety.test.ts` | 过期 CUA 截图与已投递 Outbox 被自动清理；带未合并 Diff 的 Worktree 绝不被 GC 误删 |
| **SEC-07** | `licenseAuditGate.test.ts` | CI 许可证扫描遇到模拟 AGPL-3.0 依赖立即失败阻断 |
| **SEC-08** | `untrustedDataPromptBoundary.test.ts` | 知识库与外部网页召回内容均强制包裹 `trusted="false"` 标签，防止越权注入 |
| **SEC-09** | `memberSharedHarnessSandboxGuard.test.ts` | 成员共享 Harness 客座会话试图读取宿主个人目录、宿主 `~/.ssh` 或宿主 `user` 记忆均被硬拒绝，且受邀配额超限即熔断 |
