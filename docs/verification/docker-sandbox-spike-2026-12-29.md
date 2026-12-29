# Docker 沙箱运行 Pi 真机实测验证报告（2026-12-29）

> **文档版本**：`v1.0` · **更新日期**：`2026-12-29` · **状态**：`Verified`  
> **测试环境**：Windows 11（`CHENG`）· Docker Desktop `29.5.2 (linux/x86_64, WSL2)` · 受管 Pi `@earendil-works/pi-coding-agent@1.10.0` · Node.js `v22.23.5`（容器内）  
> **关联决策**：[ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) · [方案 08](../specs/08-workspace-node-and-cross-platform.md)（`v1.1`）· [方案 10](../specs/10-security-and-operations.md)（`v1.0`）

---

## 1. 实测结论总览

| 验证维度 | 实测结果 | 发现与最终工程定型 |
| --- | :---: | --- |
| **1. 默认基础镜像** | ✅ 已定型 | `node:22-bookworm-slim` **不含 `git`**；`node:22-bookworm` 自带 Node `v22.23.5` + `/usr/bin/bash` + `git 2.39.5`，正式设为默认镜像（支持 `RAKKO_SANDBOX_IMAGE` 覆写）。 |
| **2. 跨 OS Git 工作区隔离** | ✅ 已踩坑并解决 | 实测确认 Windows 链接式 Worktree 挂载进 Linux 容器会因 `.git` 写死 Windows 绝对路径（`C:/.../.git/worktrees/...`）直接报错 `fatal: not a git repository`。正式定型为 **自包含沙箱克隆（`git clone --no-hardlinks -c core.autocrlf=false` + 移除 `origin` 远端）**：容器内外 `git status/diff/commit` 全通，合流时通过 `git fetch <sandboxPath>` 拉回主仓；且与 Stage D 云端 K8s/MicroVM Runner 100% 同构。 |
| **3. 受管 Pi 跨 OS 容器内运行** | ✅ 实测通过 | `.runtime-cache/pi/1.10.0` 已内含 `linux-x64 / linux-arm64 / darwin / win32` 全平台 prebuilds；只读挂载 `/opt/rakko-pi:ro` + 每沙箱独立私有 `/rakko-agent` 目录，经 `docker exec -i` 零重装直接跑通 `pi --mode rpc`、`get_state`、`rakko-pi-bridge.ts`、`AGENTS.md` 自动注入与工具执行。 |
| **4. 容器回连宿主机网关（`SEC-01`）** | ✅ 实测通过 | Docker Desktop 下容器通过 `host.docker.internal:<port>` 直达宿主机 `127.0.0.1`（无需绑定 `0.0.0.0`；Linux 原生引擎自动补 `--add-host=host.docker.internal:host-gateway`）。`solo-daemon` 对 `host.docker.internal` 施加严格门禁：**仅放行无 `Origin`、携带 `x-rakko-session-token` 且目标在 5 个运行时 `POST` 回调白名单内的请求**，浏览器与 `/ws` / `/api/*` 一律 `403` 拒绝。 |
| **5. 多租户安全与资源硬限额** | ✅ 已内置 | 默认启用 `--cpus 2`、`--memory 2g`、`--pids-limit 256`、`--security-opt no-new-privileges:true` 与租户标签（`rakko.managed=true`、`rakko.org`、`rakko.workspace`）；容器进程零继承宿主机环境变量（零真实 API Key 泄露）；`/policy/check` 精确映射 `/workspace` 边界并拦截 `/etc/passwd`、越界目录与外部写操作。 |

---

## 2. 自动化 L4 真机回归套件

全部能力已固化为确定性自动化测试 [apps/solo-daemon/src/docker-sandbox-e2e.test.ts](../../apps/solo-daemon/src/docker-sandbox-e2e.test.ts)：
- **始终执行（含无 Docker CI 环境）**：验证 `SEC-01` 对 `host.docker.internal` 的 `Host / Origin / SessionToken` 防线，以及容器 `/workspace` 路径策略边界。
- **有 Docker 环境自动执行（L4 真机 E2E）**：拉起真实 `node:22-bookworm` 沙箱容器 → 容器内真实 Pi 通过 `host.docker.internal` 调用本地模拟模型代理与 `/policy/check` → 容器内执行 `bash` 写入 `uname -s`（验证输出为 `Linux` 且无上游 Key 环境变量）并 `git commit` → 宿主机 `mergeWorktree` 合流回 Windows 主仓 → `removeWorktree` 销毁容器验证零孤儿残留。

---

## 3. 演进至 Stage D 多租户高并发的衔接说明

- 本次验证定型的容器挂载契约（`/workspace`、`/rakko-agent`、`/opt/rakko-pi:ro`）、无密钥回连协议、自包含 Git 克隆合流与 `--cpus / --memory / --pids-limit` 资源限额，未来切入 Stage D 云端 `cloud_runner`（Kubernetes Pod / Kata / Firecracker MicroVM 沙箱池）时可直接复用，上层 `session-runtime`、Orca 与 LoopForge SOP 引擎零业务改写。
