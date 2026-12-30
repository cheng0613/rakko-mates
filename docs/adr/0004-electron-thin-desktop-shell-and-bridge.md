# ADR-0004：`apps/desktop` 选用 Electron 薄壳 + 类型化 `DesktopBridge` 隔离设计

> **文档版本**：`v1.0` · **状态**：`Accepted` · **日期**：`2026-12-30`  
> **关联方案**：[ADR-0002](./0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)、[Stage C 实施计划](../plans/stage-c-desktop-client.md)、[TODO.md](../TODO.md)

---

## 背景

Stage C 要求交付面向 Windows 11 / macOS 的原生桌面客户端 `apps/desktop`（`C1-01 ~ C1-03`），提供内置受管 Node + Pi 运行时隔离槽、单实例守护、系统托盘、开机自启、原生系统目录/文件选择器、DPAPI/Keychain 托管凭据（免 `?token=`）、OS 原生通知点击直达、全局快捷键、安装包打包及 Local Solo ↔ Cloud Team 双模切换。

[ADR-0002](./0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) 预留了 Tauri / Electron 两种薄壳路线，本 ADR 结合实机工具链、许可证门禁（`SEC-07`）与零外部依赖交付目标作出最终选型。

## 决策

1. **采用 Electron（MIT）作为 `apps/desktop` 主桌面壳**：
   - **零本机 C++/Rust 链接器门槛**：Windows 11 开发/打包环境无需强依赖数 GB 的 MSVC Visual Studio Build Tools 或 MinGW，Electron 预编译二进制开箱即用；
   - **内置 Node 24（支持 `node:sqlite`）**：可通过 `ELECTRON_RUN_AS_NODE=1` 直接作为受管 Node 运行槽启动 `apps/solo-daemon`，彻底消除终端用户宿主机 Node 版本不一致问题（同时支持通过环境变量指向独立打包的受管 Node 槽）；
   - **全套 OS 原生能力零第三方原生插件编译**：`safeStorage` 原生直通 Windows DPAPI / macOS Keychain / Linux Secret Service；`requestSingleInstanceLock`、`Tray`、`Notification`、`globalShortcut`、`dialog`、`setLoginItemSettings` 全部内置且许可证为纯 MIT（通过 `pnpm check:licenses` 零高危协议门禁）。
2. **严格隔离渲染层与桌面壳（`DesktopBridge` 契约前置）**：
   - 在 `@rakko/contracts` 定义 `ControlPlaneProfile`、`DesktopPreferences`、`DesktopRuntimeInfo`、`DesktopNotificationPayload`、`DesktopDeepLinkTarget`、`DesktopUpdateStatus` 契约；
   - 在 `@rakko/ui-host-sdk` 定义零 Electron 依赖的 `DesktopBridge` 接口与 `getDesktopBridge()` 读取函数；
   - `apps/desktop` 通过 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 的 `preload` 注入受限 `window.rakkoDesktop`；
   - `apps/web` 与 `packages/ui-*` 严禁直接导入 `electron`，在普通浏览器中保持 100% 优雅降级。
3. **无明文 Token 落盘与无 `?token=` URL 传递**：
   - 桌面模式下，主进程使用 `safeStorage`（DPAPI / Keychain）生成并加密存储本机控制面与各云端团队控制面凭据（`vault.json`，仅保存密文 `enc:v1:...`）；
   - 受管 `solo-daemon` 子进程通过内存环境变量 `RAKKO_LOCAL_ACCESS_TOKEN` 接收令牌，启用 `RAKKO_SILENT_TOKEN_LOG=1` 禁止向 stdout/stderr 打印明文令牌，渲染窗口加载干净的 `http://127.0.0.1:<port>/` 并仅经 IPC 在内存中取得连接引导凭据。

## 影响与约束

- `pnpm-workspace.yaml` 仅放行 `electron` 的 `postinstall` 二进制下载，严禁引入 GPL/AGPL/SSPL 打包依赖。
- 未来若在 CI/发布环境需要更小体积的 Tauri 替代壳，仅需实现同一 `window.rakkoDesktop` (`DesktopBridge`) 契约即可零改动复用全部 `apps/web` 与 `packages/ui-*` 代码。
