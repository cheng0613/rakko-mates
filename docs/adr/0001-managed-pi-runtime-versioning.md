# ADR-0001：内置 Pi 主 Agent 的受管版本控制方案（对标 Cindy）

- **文档版本**：`v1.0` · **状态**：Accepted（2026-12-20）
- **关联方案**：[方案 03](../specs/03-pi-harness-and-proxy.md)、[方案 08](../specs/08-workspace-node-and-cross-platform.md)、[方案 11](../specs/11-protocol-and-schema-catalog.md)

## 背景

`rakko-mates` 以 `@earendil-works/pi-coding-agent`（`pi --mode rpc`）作为默认主 Agent 基座。若将其作为主仓普通 npm 依赖直接安装，会带来三个工程风险：
1. Pi 携带约 140 个传递依赖，混入主仓依赖树会增加耦合与升级爆炸半径；
2. 无法在不升级主平台的前提下，在单机或远端节点实现多版本并存、灰度验证与一键回滚；
3. 上游 Pi 高频演进时，缺少像 `makecindy/cindy` `tools/pi/` + `vendors:gate` 那样的 Fail-Closed 校验与协议冒烟门禁。

## 决策

采用**「仓库侧版本真源 + 运行期隔离多版本槽」**四层划分：

1. **`tools/runtimes/pi/`（入 Git）**：作为仓库唯一 Pi 版本真源与升级门禁，包含 `manifest.json`、`ensure.mjs`、`update.mjs`、`gate.mjs`（未来 `claude-code / codex / ripgrep` 横向复用 `tools/runtimes/<name>/`）。
2. **`.runtime-cache/pi/<version>/`（`.gitignore` 排除）**：开发与打包期由 `ensure.mjs` 下载 tarball、校验 `sha512 integrity` 后独立隔离安装，绝不污染主仓 `node_modules` 或 Git 历史。
3. **`services/session-runtime/src/runtimes/`**：提供运行期 `RuntimeVersionManager`（四级解析优先级：`session pin > current.json override > bundled > rollback`），`solo-daemon` 与 `node-agent` 共享。
4. **`<rakkoDataDir>/runtimes/pi/`**：用户/节点运行期多版本槽（`versions/<ver>/` + `current.json` + 隔离 `agent-homes/`）。切换版本仅影响新启动/重启会话，绝不强杀活跃任务。

## 影响与约束

- `pnpm runtimes:ensure` 与 `pnpm runtimes:gate:pi` 纳入 M0/PR 门禁；升级 Pi 版本必须通过 `gate.mjs` 实测（含 `get_state`、`prompt`、`tool_call` 权限阻断、`steer`、`abort`、`U+2028` 严格 LF 分帧、`agent_settled` 与 `stdin EOF` 退出码 `0`）以及传递依赖许可证审计（零 AGPL/GPL/SSPL）。
- `sr_sessions` 记录 `harness_version`；`NodeCapabilities.harnesses` 上报节点精确版本与健康态。
