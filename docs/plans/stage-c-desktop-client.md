# Stage C 实施计划：正式原生桌面客户端（`apps/desktop` · `C1-01 ~ C1-03`）

> **文档版本**：`v1.0` · **日期**：`2026-12-30` · **架构决策**：[ADR-0004](../adr/0004-electron-thin-desktop-shell-and-bridge.md) · **主待办**：[TODO.md](../TODO.md)

## 目标与验收红线

将 `apps/solo-daemon + apps/web` 封装为对标 Cindy / Cursor 的原生跨平台桌面客户端 `apps/desktop`，满足：
1. **零明文密钥泄露**：桌面端不向 URL 拼接 `?token=`、不向 stdout 打明文 Token、本机与云端凭据全部经 Windows DPAPI / macOS Keychain（`safeStorage`）加密保存；
2. **本机 Solo ↔ 云端团队一键无感切换**：同一客户端内支持切换「本机单机工作区」与多个「公司云端团队工作区」，并在连入云端时可一键配置将本机注册为 `personal` / `member_shared`（客座强隔离）执行节点；
3. **浏览器模式零回退**：`apps/web` 与 `packages/ui-*` 零 `electron` 依赖，通过 `@rakko/ui-host-sdk` 的 `DesktopBridge` 按能力渐进增强。

## 任务拆解

### C1-01 · `apps/desktop` 薄桌面壳与受管运行时
- `packages/contracts/src/desktop.ts` + `packages/ui-host-sdk/src/desktop-bridge.ts`：定义双模控制面 Profile、桌面偏好、运行时槽位状态、原生通知/深链与更新状态契约。
- `apps/solo-daemon/src/cli.ts`：支持 `RAKKO_LOCAL_ACCESS_TOKEN`、`RAKKO_WEB_DIST_DIR`、`RAKKO_SANDBOX_PORT`、`RAKKO_SILENT_TOKEN_LOG` 与端口 `0` 动态回环绑定，桌面模式零明文 `local_access_token` 落盘。
- `apps/desktop/src/runtime-supervisor.ts`：受管 Node（优先隔离槽或 `ELECTRON_RUN_AS_NODE=1`）+ 受管 Pi 隔离槽解析、空闲回环端口探测、`/healthz` 就绪等待、异常崩溃有限退避重启、退出时按精确 PID 清理子进程树（严禁 `taskkill /IM pi.exe`）。
- `apps/desktop/src/main.ts` & `preload.ts`：单实例守护（`requestSingleInstanceLock`）、系统托盘（含动态待办计数与快捷菜单）、最小化到托盘/开机自启（`setLoginItemSettings`）、原生系统目录/文件选择器（`dialog.showOpenDialog`）。

### C1-02 · 原生系统集成、安全凭据与打包更新
- `apps/desktop/src/secure-vault.ts`：OS 原生加密凭据库（Windows DPAPI / macOS Keychain / Linux Secret Service，带显式受控测试回退），严格禁止明文凭据写盘。
- OS 原生通知（`Notification`）+ 点击唤起主窗并下发 `desktop:deep-link` IPC（直达高危权限审批、SOP `human_gate`、会话或运行详情）。
- 全局快捷键（默认 `Alt+Shift+R` 呼出/隐藏主窗，支持设置页自定义与开关）。
- `apps/desktop/electron-builder.yml` + `apps/desktop/scripts/stage-bundle.mjs` + `apps/desktop/src/update-checker.ts`：Windows 11（NSIS / Portable）与 macOS（DMG / ZIP + 签名公证环境变量）打包方案及 SemVer Release Manifest 更新检查器。

### C1-03 · Local Solo ↔ Cloud Team 双模切换器与桌面设置 UI
- `apps/web/src/App.tsx`：
  - 免 `?token=` 启动引导（优先调用 `desktop.getBootstrap()` 直接内存拿到 `wsUrl` 与令牌）；
  - 侧边栏底部用户胶囊升级为双模身份入口，弹出菜单支持一键在「本机 Solo」与「云端团队工作区」间热切换、新增云端工作区连接；
  - 接入 OS 原生通知桥接与点击深链路由；
  - 在「添加项目」弹窗与对话式新建项目条接入原生目录选择按钮。
- `apps/web/src/SettingsView.tsx`：开放「通用（桌面运行槽 / 双模连接与本机节点注册 `personal | member_shared` / 托盘与开机自启 / 通知）」、「键盘快捷键（全局快捷键配置）」与「关于（版本与更新检查）」三个设置分区。

## 验证清单

1. 单元测试：`apps/desktop/src/desktop.test.ts`（加密凭据库密文落盘与防明文泄露、双模 Profile 切换与节点共享配置、受管 Daemon 生命周期与安全停机、SemVer 更新比对）。
2. 全量门禁：`pnpm check:arch`、`pnpm check:licenses`、`pnpm exec tsc -b`、`pnpm --filter @rakko/web exec tsc --noEmit`、`pnpm --filter @rakko/web build`、`pnpm vitest run`。
3. 实机桌面端验证：在本机 Windows 11 真实拉起 Electron 桌面客户端，通过自检模式/CDP 确认受管 Daemon 正常启动、`window.rakkoDesktop` 注入就绪、页面 URL 零 `?token=`、WS 自动连接 `connected`、DPAPI 密文库正常加解密、退出后无残留子进程。
