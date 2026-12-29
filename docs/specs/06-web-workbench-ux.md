# 方案 6：Web 工作台信息架构、Cindy 风格设计系统与独立 UI 模块规范（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **v1.1 修订**：按 [ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md) 纳入 `apps/desktop` 薄桌面壳与双模工作区（本地目录 / 云端 Git 仓库 + 执行驱动胶囊切换）交互规范  
> **所属模块**：`apps/web`（总壳）+ `apps/desktop`（原生桌面薄壳）+ `apps/standalone-shell`（单模块独立应用壳）+ `packages/design-system` + 各模块独立 UI 包 `packages/ui-*`  
> **上游总览**：[docs/architecture.md](../architecture.md) · **关联方案**：`01` ~ `05`、`07`、`08`

---

## 1. 整体视觉定位：向 Cindy 看齐（任务导向 · 扁平克制 · 绝非 Harness 列表）

结合对 `makecindy/cindy` 源码（`DESIGN.md`、`design-inventory.md`、`SidebarTopNav.tsx`、`OrcaSplitView.tsx`）的深度拆解，工作台遵循 **「以任务与业务场景为中心，绝不在左侧堆 Harness/CLI 列表」** 的极简专业风格：

### 1.1 Cindy 风格视觉铁律（`packages/design-system`）
1. **双主题语义 Token（Light / Dark）**：严禁组件内硬编码色值（CI 门禁校验）；所有界面同时成立浅色与深色模式。
2. **三层扁平克制**：
   - 全窗主工作区用扁平 `--surface` + `1px --border-default` 分隔，**不做满屏套娃卡片**；
   - 仅输入框、弹窗、浮层菜单使用 `--surface-elevated`；默认无阴影，仅浮层用 `--shadow-menu`。
3. **五档中性字色与字体纪律**：
   - 文本严格分层：`primary > description > secondary > tertiary > placeholder`（禁用 `opacity` 凑灰阶）；
   - 时间、计数、百分比、金额、版本号、改动行数一律用界面正文字体 + `tabular-nums`；**等宽字体（`font-mono`）严格只给代码、Diff、命令行输出、路径、URL、ID、分支名与快捷键**。
4. **单一动效焦点与静默刷新**：同屏尽量只保留一个主动态焦点（避免多个 spinner/光环互抢注意力）；后台数据刷新静默就地更新，绝不闪白或重置滚动位置。

---

## 2. 全局三区布局与极简左侧栏（参考 Cindy 真实布局）

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [Rakko]  Workspace ▾  │   ● Solo·SQLite / Team   │   ⌘K 搜索   │ 🔔 待办(3) │ ☀/☾ │
├────────────────────────┼───────────────────────────────────────────┬───────────────────┤
│  + 新建任务       [🔍] │           中央单面主工作区 (--surface)     │ 右侧按需滑出栏     │
│ ────────────────────── │                                           │ (默认收起，不挤占) │
│  可自定义排序业务导航： │  · 新建任务草稿页（居中大输入框）          │                   │
│  · 伙伴（AI 数字同事）  │  · 单任务对话流                           │ · 文件树 / Diff   │
│  · 编排（Workflow）     │  · Orca 分屏协同（左 Lead + 右 Worker）    │ · 终端 xterm.js   │
│  · 定时调度            │  · 伙伴私聊 / 群聊                        │ · 队列 / 后台命令 │
│  · 技能与知识库        │  · Workflow 画布 / CUA 接管屏             │ · 审批 / 提问卡   │
│  · 应用市场            │  · 已安装托管应用全画布（/apps/:slug）     │                   │
│    └─ 📌 发票核验助手   │                                           │                   │
│  · 设备与共享          │  ┌─────────────────────────────────────┐  │                   │
│ ────────────────────── │  │ 输入框 (--surface-elevated)          │  │                   │
│  任务列表（按项目/时间）│  │ [Pi·标准 ▾] [本机/@B共享 ▾] [团队 ▾] │  │                   │
│  ▾ rakko-mates         │  └─────────────────────────────────────┘  │                   │
│    • 重构认证模块   ●  │                                           │                   │
│    • 并行研发小队   ⚡  │                                           │                   │
│  ▾ invoice-app         │                                           │                   │
│    • 打包发布 v1.2     │                                           │                   │
│ ────────────────────── │                                           │                   │
│  👤 账号切换   ⚙ 设置  │                                           │                   │
└────────────────────────┴───────────────────────────────────────────┴───────────────────┘
```

### 关键信息架构原则
- **左侧栏放什么？** 顶部动作（新建任务 / 搜索 / 收件箱铃铛）→ 可自定义排序/隐藏的业务入口（含已钉选的托管应用）→ **按项目或最近活动组织的「任务会话列表」**（每行仅以极小徽标显示引擎图标、Worktree 标记、注意红点，**绝不按 Harness 拆成一堆机器/CLI 列表**）→ 底部账号与设置。
- **Harness、模型与来源节点放在哪？** 全部收在新建任务页与会话底部的**紧凑胶囊选择器**里，支持一键选择：
  - 执行器与模型组（`Pi / Claude / Codex / Dify` + `fast / standard / expert`）
  - **执行来源（`本机` / `同网段 Peer 直连` / `同事 @B 共享 Harness` / `团队共享池` / `SSH`）**，并明确展示来源徽标与剩余配额。

---

## 3. 全栈垂直独立 UI 模块规范（服务 + UI 外壳 = 独立应用）

为了支持「未来任意成熟模块抽出来，配一个极薄外壳即可单独成为一个独立应用」，前端绝不写成揉在一起的单体目录，而是按业务域拆分为**完全自治的 UI 模块包**：

```text
packages/
├── design-system/            # Cindy 风格双主题语义 Token + 原子 UI 原语（Button/Input/Dialog/SplitPane/Diff/Badge）
├── ui-host-sdk/              # 薄宿主契约：HostShellBridge 接口 + ModuleUiManifest 规范
├── ui-session/               # 单任务会话、输入框胶囊（含 Harness/节点/共享来源选择）、审批卡与右侧栏
├── ui-orca/                  # Orca 分屏协同（Lead + Worker 面板、双向队列编辑）、Task Board（Kanban ↔ DAG）
├── ui-workflow/              # Dify 运行面板 + React Flow 画布 ↔ YAML 编辑器 + Replay / Shadow 对比
├── ui-cua/                   # CUA 截图时间轴、按需 noVNC 实时接管屏与沙箱池状态
├── ui-app-hosting/           # 应用市场、隔离沙箱运行宿主（MCP Apps）、发布向导、数据/知识库与分享链接台
├── ui-knowledge/             # 知识库上传/检索测试、跨引擎记忆浏览器、Skills、外部 MCP 与定时调度
└── ui-settings-team/         # 统一设置中心、伙伴花名册、设备与同网段/成员共享管理（Provider/Harness Share）、RBAC 与账单

apps/
├── web/                      # 全功能总工作台壳：动态注册挂载全部 packages/ui-*
└── standalone-shell/         # ★ 50 行极薄单模块应用壳：只装 1 个 services/<x> + 1 个 packages/ui-<x>，独立打包成单品！
```

### 3.1 模块 UI 自治铁律
1. **零跨 UI 模块直接导入**：`packages/ui-orca` 绝不能 `import` `packages/ui-workflow` 的内部文件；跨模块跳转或嵌卡一律通过 `HostShellBridge` 的声明式能力（`navigate(intent)`、`renderSlot(slotName, props)`）完成。
2. **统一 `ModuleUiManifest` 导出**：每个 `packages/ui-*` 暴露标准清单：
   ```typescript
   export interface ModuleUiManifest {
     moduleId: string;
     navEntries?: NavEntrySpec[];          // 注入左侧可自定义排序导航
     routes: ModuleRouteSpec[];            // 独立主页面路由
     rightSidebarTabs?: SidebarTabSpec[];  // 注入右侧按需抽屉
     chatCardRenderers?: CardRendererSpec[]; // 注入对话流内嵌卡片（如审批/Plugin View/Orca 摘要）
     settingsTabs?: SettingsTabSpec[];     // 注入统一设置中心 Tab
     inboxProviders?: InboxSourceSpec[];   // 注入顶部待办收件箱数据源
   }
   ```
3. **独立打包验证**：任意业务模块只需传入 `standalone-shell` 配置文件（指定目标后端服务地址与 1 个 `ModuleUiManifest`），即可产出独立 Web / 桌面应用，无需裁剪总平台代码。

---

## 4. 核心页面全景与高频交互流

1. **新建任务草稿页（`/tasks/new`）**：居中扁平画布 + 底部悬浮输入胶囊（选 Harness / 模型 / 来源节点 / 项目目录 / 开启 Orca 团队或调用 Dify Workflow）。
2. **单任务工作台（`/tasks/:sessionId`）**：居中扁平对话流 + 按需滑出右侧栏（文件树 / Git Diff 批注回发 / 多标签 `xterm.js` 终端 / 后台命令），不默认占满四栏。
3. **Orca 协同工作台（`/tasks/:sessionId/orca`）**：开启团队协同后平顺切入分屏——左 Lead 对话、右并行 Worker 面板（可随时切换卡片总览或点入单个 Worker 直接对话、调队列、`Steer`、查看 Control Lease 持有人），顶栏一键切「Task Board（Kanban ↔ DAG）」。
4. **伙伴页（`/teammates`）**：管理 AI 数字同事与班底模板（TeamBlueprints），支持像 Cindy `/bots` 一样进入伙伴专属私聊或群聊协作。
5. **Workflow 编排页（`/workflows`）**：M2 先展示已接入的 **Dify Workflow/Agent 目录、运行追踪与成本看板**；M3 扩展 React Flow ↔ YAML 双向画布、打回返工、Replay-from-Node 与 Shadow Run 切流对比。
6. **CUA 监控与接管页（`/cua`）**：默认轻量截图时间轴（省资源、红点准星标注）；收到验证码/登录提醒时点击「实时接管」申请 `Control Lease` 并按需建立 WS → noVNC，交还后立刻关流。
7. **应用市场与托管应用主视图（`/apps`、`/apps/:slug`）**：已装插件可钉选到左侧栏像原生应用一样全画布运行，或在对话流里作为 MCP Apps 交互视图呈现（沙箱网关自动注入 `/_rakko/bridge.js`，支持双主题实时同步与 `chat-card` 高度自适应）；作者视角含本地目录一键打草稿预览/重刷、Pre-flight 清单自检、版本树、8 维权限 Diff、四层数据/知识库管理与独立分享链接配额台。
8. **统一设置与共享中心（`/settings`）**：覆盖通用、主题、模型供应商与语义组、**同网段与成员共享管理（我分享出去的 Harness/模型 + 别人共享给我的额度与状态）**、设备节点、用量账单、CUA 权限、IM 渠道、记忆与快捷键。

### 全局待办收件箱（Attention Inbox）
顶部铃铛聚合跨所有会话/Worker/Workflow/CUA 的待办，按 5 级排序：`P0 CUA 验证码接管 & 阻塞安全审批` → `P1 Workflow HumanGate & 插件上架/权限扩容复审` → `P2 嵌套/预算熔断 & Worker 错误` → `P3 异步提问` → `P4 待验收交付`。

---

## 5. 前端状态架构与三步 UI 介入节奏

### 5.1 双层状态与断线无感补发
- **TanStack Query** 管理快照与大文件/Diff；**Zustand** 管理实时 WS 流、`sessionId → lastAppliedSeq` 与 Attention Inbox；
- 断线指数退避重连后自动携 `afterSeq` 增量拉取缺失事件并按 `seq` 幂等去重合并，零丢字、零白屏刷新；长对话/大 Diff/截图轨全量虚拟滚动。

### 5.2 UI 分阶段介入节奏（三步法）
| 介入阶段 | 对应研发节点 | UI 具体交付内容 | 设计与工程原则 |
| --- | --- | --- | --- |
| **节点 1 · 低保真原型 + 最薄连线壳** | **编码前（可选半天）+ M0** | ① 核心 1–2 页交互原型（Cindy 风格侧栏 + Orca 分屏 + Task Board）对齐信息密度；<br>② M0 搭建 `packages/design-system` 语义 Token 底座、`packages/ui-host-sdk` 与 `apps/web` 素颜壳，接通 WS 与 `afterSeq` 补发 | **绝不抠微动效**；第一时间钉死 `HostShellBridge` 与 `@rakko/contracts` 协议 |
| **节点 2 · 垂直切片同步实用接入** | **M1 ~ M2（v0.1 开发期）** | 后端每完成一个服务，对应 `packages/ui-*` 当周挂入总壳：<br>• M1：`ui-session`（单会话 + 审批卡 + 右侧终端）；<br>• M2：`ui-orca` + `ui-workflow`（Dify 面板）+ Worktree Diff | 尽早自用（Dogfooding），提前暴露并发刷屏帧率、审批干扰与接管体验痛点 |
| **节点 3 · 视觉精修与独立壳验收** | **M2 末（v0.1 发版前）+ M3 ~ M4** | ① v0.1 状态机定型后集中按 Cindy `DESIGN.md` 精修明暗双主题、字阶、微动效与快捷键，并验证 `apps/standalone-shell` 独立打包 1 个模块；<br>② M3–M4 按同一 Design System 增量补齐 `ui-workflow` 画布、`ui-cua`、`ui-app-hosting`、`ui-knowledge` | 视觉打磨零返工，且保证每个模块 UI 天然具备独立成应用能力 |

---

## 6. 键盘效率与 UX 验收清单（UX-01 ~ UX-08）

全局快捷键：`Cmd/Ctrl+K` 全局命令面板、`Cmd/Ctrl+J` 开关终端、`Cmd/Ctrl+Shift+I` 打开收件箱、`Esc×2` 快速中止当前接管/审批。

| 编号 | UX 验收项 | 验收标准 |
| --- | --- | --- |
| **UX-01** | 断网无感重连 | 断开 Daemon 5 秒期间后台产生 20 条事件，重连后按 `afterSeq` 完整补齐且无重复/乱序 |
| **UX-02** | 4 Worker 并行流畅度 | 4 个 Worker 同时高速流式输出 + Diff 刷新时，交互帧率 ≥ 55 FPS，无输入卡顿 |
| **UX-03** | 多人 Control Lease 互斥 | 两端同时打开同一 Worker/CUA，一方接管后另一方实时锁定并显示持有人徽标 |
| **UX-04** | 画布 ↔ YAML 双向无损 | 画布拖动改连线切 YAML 改属性再切回画布，坐标与配置 100% 保留无丢失 |
| **UX-05** | CUA 零带宽待机与秒级接管 | 5 个 CUA 沙箱后台运行时仅传轻量截图帧；点击「接管」2 秒内弹出 noVNC，交还后立刻关流 |
| **UX-06** | 插件沙箱同源隔离验证 | 托管插件运行在隔离 Origin，页面内访问 `window.parent.localStorage` / `document.cookie` 与未批准外网 `fetch`（内嵌默认 `connect-src 'none'`）均被浏览器安全策略阻断，且 `/_rakko/bridge.js` 握手与主题联动正常 |
| **UX-07** | 权限扩容升级防静默 | 推送含新增权限的插件新版本后，工作台弹出权限 Diff 确认卡而非静默升级 |
| **UX-08** | 独立 UI 模块单品打包验证 | 将 `ui-orca` 或 `ui-app-hosting` 挂载至 `apps/standalone-shell`，无总壳代码依赖即可独立构建并运行 |
