# Stage C2 实施计划：工作区目录管理、存储空间设置与项目内 Worktree 体验优化

> **文档版本**：`v1.1` · **日期**：`2026-12-30` · **主待办**：[TODO.md](../TODO.md) · **关联**：[Stage C 桌面客户端计划](./stage-c-desktop-client.md)

## 目标与问题背景

针对 Stage C 桌面壳落地后的日常使用痛点，从「应用启动 → 新建任务/项目 → 存储与 Worktree 管理」全链路做一次彻底收口：
1. **彻底淘汰危险的 `.` 目录回退**：防止新建任务/项目在未填路径时意外落入 `rakko-mates` 源码目录或桌面程序安装资源目录；
2. **对齐 Cindy 隔离工作区理念**：未选目录的临时任务自动分配受管独立空目录；未填路径的新建项目自动在默认项目根目录下建独立文件夹并默认自动 `git init`（带初始提交），开箱即支持 Worktree、Git Diff 与 Checkpoint 回滚。**默认目录与 Cindy 完全一致（C2-06）**：「对话工作区」默认 `<appDataDir>/owners/<workspaceId>/dialogues`、「伙伴工作区」默认 `<appDataDir>/owners/<workspaceId>/bots`（应用托管、首次读取即自动创建，可一键「打开目录」），「新项目存放位置」默认用户桌面 `~/Desktop`（无桌面目录时回退 `~/RakkoProjects`，标记「推荐」）；三者均可更改并随时「恢复默认」；
3. **硬防线**：严禁将应用数据目录（`appDataDir`）及其上级目录选作项目工作目录；
4. **做实「设置 → 存储空间」**：统一管理默认项目根目录、应用数据目录（体积统计 + 打开文件夹 + 桌面端迁移/切换并安全重启本机引擎 + `VACUUM INTO` 一键备份）与 Worktree 存放策略；
5. **Worktree 迁入项目就近可见**：默认在 Git 仓库内 `.rakko-worktrees/<可读名>` 创建 Worktree 并自动写入 `.git/info/exclude`（绝不污染 `.gitignore` 与 `git status`），会话顶栏提供一键 Diff / 打开目录 / 合回清理。

## 任务拆解

- **C2-01 · 默认项目根目录、临时任务隔离空目录与防误选红线**
  - `packages/contracts/src/desktop.ts` + `packages/ui-host-sdk/src/desktop-bridge.ts`：定义 `WorktreeLocationMode`、`WorkspaceStorageOverview`、`DesktopBridge.openPathInExplorer / relocateDataDir`。
  - `services/workspace-node`：新增 `wn_settings` 持久化表；新增 `getStorageOverview` / `updateStorageSettings` / `allocateTaskWorkspace`；升级 `registerProject`（空路径或 `.` 时自动在 `<defaultProjectsDir>/<slug>` 建干净目录 + 可选 `git init`）；拦截 `appDataDir` 及其祖先目录。
- **C2-02 · 桌面端数据目录迁移/切换、资源管理器打开与一键备份**
  - `apps/desktop/src/main.ts` + `preload.cts`：引入 `<userData>/bootstrap-paths.json` 记录自定义 `dataDir`，实现 `desktop:openPathInExplorer` 与 `desktop:relocateDataDir`（支持 `migrate` 安全复制迁移并保留旧目录防丢，或 `switch` 直接挂载已有数据目录，自动重启受管 Daemon 与 Vault）。
  - `apps/solo-daemon/src/daemon.ts`：透传 `dataDir` 给 `workspace-node` 并注册 `solo-daemon.runBackup`（复用 `runSoloBackup` `VACUUM INTO`）。
- **C2-03 · 项目内 `.rakko-worktrees/<可读名>` 与 `.git/info/exclude`**
  - `services/workspace-node/src/git-worktree.ts` & `domain/service.ts`：实现 `ensureGitInfoExclude`、`initLocalGitRepo` 与人类可读 Worktree 命名；默认 `worktreeLocationMode = 'project_local'` 时在 `<repoRoot>/.rakko-worktrees/<slug>` 创建 Worktree，支持随时在设置页切回 `app_data` 集中存放。
- **C2-04 · 「设置 → 存储空间」、新建项目/任务体验与会话顶栏 Worktree 合流**
  - `apps/web/src/components/StorageSettingsPanel.tsx` + `SettingsView.tsx`：正式开放「存储空间」分区。
  - `apps/web/src/App.tsx` + `packages/ui-session/src/SessionWorkbench.tsx`：清除 `.` 默认回退；新建项目默认自动建子目录并可切换绑定已有目录；会话顶栏 Worktree 胶囊提供一键「Diff / 打开目录 / 合回主分支 / 清理」。
- **C2-05 · 存储空间与 Cindy 1:1 对齐升级**
  - **本地存储空间总览卡片**：4 色分段容量占比条 + 10G 数据库提醒阈值提示 + 刷新按钮 + 4 列明细（数据库 / 媒体文件 / 图片缓存目录 / 消息附件缓存目录）。
  - **媒体文件独立缓存管理**：`workspace-node.clearStorageCache` 支持对图片缓存、消息附件缓存、远程图片缓存分别打开目录与二次确认清理（严禁误伤 `project-assets/` 与数据库）。
  - **4 类独立存储位置**：拆分「对话工作区（`tasksScratchDir`）」「伙伴工作区（`teammatesWorkspaceDir` + `allocateTeammateWorkspace`）」「新项目存放位置（`defaultProjectsDir`）」「任务导出位置（`taskExportDir` + 无弹窗防覆盖 `exportTaskMarkdown`）」，均支持默认/自定义切换与恢复默认。
  - **自动归档**：`autoArchiveAfterDays` 策略配置 + `session-runtime.archiveInactiveSessions`（跳过置顶与项目主控会话）+ `solo-daemon` 定时巡检与设置页「立即归档」。

## 验收标准

1. `workspace-node.test.ts` 新增单测覆盖：默认目录自动建项 + `git init`、独立任务空目录分配、`appDataDir` 及其祖先硬拒绝、`.rakko-worktrees/` 创建且 `.git/info/exclude` 生效（主仓 `git status --porcelain` 为空）、切换 `app_data` 策略与存储统计。
2. `apps/desktop/src/desktop.test.ts` 新增单测覆盖：`bootstrap-paths.json` 数据目录读写与校验。
3. 全量机械门禁（`check:arch` / `check:licenses` / `tsc -b` / `@rakko/web build` / 全仓 `vitest`）+ 真实 Windows 11 Electron 自检全绿。
