# `rakko-mates` UI 设计宪法（DESIGN.md）

> **定位**：向 `makecindy/cindy` 看齐的极简、专业、任务导向界面规范。所有修改 `packages/design-system`、`packages/ui-*`、`apps/web` 与 `apps/standalone-shell` 的开发者及 AI 会话，动手前必须先读本文件。  
> **关联架构**：[docs/specs/06-web-workbench-ux.md](../specs/06-web-workbench-ux.md)

---

## 1. 四条核心视觉铁律

1. **任务导向，绝非 Harness 列表**：左侧栏以「项目/任务会话 + 可自定义业务导航 + 已钉选托管应用」组织；引擎（Pi/Claude/Codex/Dify）、模型组、执行节点（本机 / 同网段 LAN / 同事共享 Harness / 团队池）全部收口在输入区底部胶囊栏。
2. **双主题语义 Token（零硬编码）**：所有界面必须同时在 Light 与 Dark 模式下成立，严禁出现 `#hex`、`rgb()`、`hsl()` 或 Tailwind 原始色阶（如 `bg-slate-800`）。
3. **三层扁平克制**：主工作区保持整块扁平 `--surface` + `1px solid var(--border-default)` 分隔，**禁止套娃卡片与廉价渐变/重阴影**；仅输入胶囊、下拉菜单与弹窗使用 `--surface-elevated` 与克制阴影 `--shadow-menu`。
4. **单一动效焦点与静默刷新**：同屏只保留一个主要动态状态指示；后台事件流与任务状态变化就地静默更新，严禁整页闪烁、白屏重载或打断用户当前滚动位置。

---

## 2. 双主题语义 Token 正本（`packages/design-system`）

| 语义角色 | CSS 变量 | Light（暖纸扁平） | Dark（深墨护眼） | 使用场景 |
| --- | --- | --- | --- | --- |
| **主画布底色** | `--surface` | `#FFFFFF` | `#0F1115` | 中央对话流、Orca 分屏主区、详情画布 |
| **次级表面（侧栏）** | `--surface-subtle` | `#F7F7F5` | `#14171D` | 左侧任务导航栏、右侧滑出栏背景、表头 |
| **抬升浮层** | `--surface-elevated` | `#FFFFFF` | `#1A1E26` | 底部输入框容器、Popovers、Dialog、审批浮卡 |
| **悬浮/激活态** | `--surface-hover` | `#EFEFEC` | `#202530` | 侧栏列表项 Hover、胶囊按钮 Hover |
| **选中态底色** | `--surface-selected` | `#EAEAE6` | `#252B38` | 当前激活任务行、当前 Tab |
| **默认边框** | `--border-default` | `#E6E6E2` | `#262B36` | 分区 `1px` 分隔线、输入框描边、轻量边框 |
| **弱分割线** | `--border-subtle` | `#F0F0EC` | `#1E232C` | 列表内部弱分割、消息元信息分隔 |
| **强焦点描边** | `--border-focus` | `#1D4ED8` | `#60A5FA` | 键盘焦点环、输入框聚焦态 |
| **主文本** | `--text-primary` | `#18181B` | `#F2F4F8` | 标题、正文、用户输入、关键结论 |
| **说明文本** | `--text-description` | `#3F3F46` | `#C7CDD8` | 段落补充说明、审批详情 |
| **次要文本** | `--text-secondary` | `#63636B` | `#949DAA` | 侧栏导航项、胶囊文字、次级标签 |
| **弱提示文本** | `--text-tertiary` | `#8E8E96` | `#6B7482` | 时间戳、Token 统计、分组小标题 |
| **占位符** | `--text-placeholder` | `#A8A8B0` | `#525B68` | 输入框 Placeholder |
| **品牌主色** | `--accent` | `#2563EB` | `#3B82F6` | 主提交按钮、Orca 激活徽标、选中指示 |
| **品牌浅底** | `--accent-soft` | `#EFF6FF` | `#172554` | 胶囊高亮、共享来源标记底色 |
| **成功语义** | `--status-success` | `#15803D` | `#4ADE80` | `done`、测试通过、LAN 直连在线 |
| **警告语义** | `--status-warning` | `#B45309` | `#FBBF24` | 等待审批、配额接近上限、退化提示 |
| **危险语义** | `--status-danger` | `#B91C1C` | `#F87171` | 高危操作审批、熔断错误、一键吊销 |
| **浮层阴影** | `--shadow-menu` | `0 8px 24px rgba(15,23,42,0.08)` | `0 10px 28px rgba(0,0,0,0.45)` | 仅用于 Dropdown / Dialog / 输入框浮层 |

> **禁令**：严禁用 `opacity: 0.6` 凑次级文字颜色，必须直接选用上述五档中性字色 Token。

---

## 3. 排版、数字与代码字体纪律

- **正文与界面字体**：`-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
- **等宽字体**：`"JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- **五档字阶**：
  - 页面主标题：`18px / 600`（line-height `1.35`）
  - 区域/卡片标题：`14px / 600`（line-height `1.4`）
  - 对话正文与主交互：`14px / 400`（line-height `1.62`）
  - 侧栏与胶囊控件：`13px / 500`（line-height `1.4`）
  - 元信息与时间戳：`12px / 400`（line-height `1.35`）
- **数字与等宽红线**：
  - 时间、计数、百分比、金额（`$0.14`）、版本号、Diff 行数变化（`+42 -8`）一律使用**界面正文字体 + `font-variant-numeric: tabular-nums`**；
  - `font-mono` **严格限定**用于代码块、Git Diff 正文、命令输出、文件路径、URL、ULID、分支名与快捷键提示。

---

## 4. 空间结构与页面骨架（3 区自适应）

1. **左侧栏（固定 `248px`，可折叠，背景 `--surface-subtle`）**：
   - 顶行：工作区切换 + 折叠按钮；
   - 主动作：`+ 新建任务`（主入口）+ `⌘K` 搜索；
   - 可自定义排序业务导航：伙伴、编排（Workflow）、定时调度、技能与知识库、应用市场（其下展开已钉选托管应用如 `📌 发票核验助手`）、设备与共享；
   - 任务列表：按项目折叠分组展示会话，每行右侧仅用极小静默标记呈现运行状态（单点脉冲 / 审批黄点 / Orca 徽标），**绝不展示 Harness 列表**；
   - 底行：运行模式（`Solo · SQLite` / `Team`）、账号与统一设置入口。
2. **中央主工作区（`flex: 1`，背景 `--surface`）**：
   - 顶部轻量 `44px` 细条（面包屑标题、Orca 分屏 / Task Board 切换开关、Attention Inbox 铃铛、右侧栏开关、明暗主题切换）；
   - 主画布居中排布（单任务流阅读宽度 `max-width: 780px`；Orca 分屏时平顺扩展为左右双栏 `Lead | Worker` 或 `Lead | Task Board`）；
   - 底部悬浮输入容器（`--surface-elevated` + `1px --border-default` + 圆角 `14px`）：下方集成紧凑**胶囊选择器**（`[Pi · standard ▾]`、`[本机 / LAN @Bob ▾]`、`[工作区 / 分支 ▾]`、`[⚡ 开启 Orca 协同]`）。
3. **右侧按需滑出栏（默认收起，展开 `360px ~ 460px`）**：
   - 仅在用户点击「Diff / 文件」「终端」「队列」「任务详情」时滑出，不常驻挤占视野。

---

## 5. 独立 UI 模块规范（Do / Don't）

### ✅ 必须遵守（Do）
- 所有业务页面落在 `packages/ui-{session,orca,workflow,cua,app-hosting,knowledge,settings-team}`，通过 `ModuleUiManifest` 声明导航、路由、右侧抽屉和内嵌卡片。
- 跨模块跳转、打开待办、获取当前主题与租户上下文一律通过 `@rakko/ui-host-sdk` 的 `HostShellBridge`。
- 高频实时流区域（多 Worker 输出、Diff、终端）必须启用虚拟滚动与合并渲染，确保 4 Worker 并发 ≥ 55 FPS。

### ❌ 严格禁止（Don't）
- 禁止在左侧栏罗列本机/远端 Harness 或 CLI 工具清单。
- 禁止在任何组件中硬编码色值或跨 `packages/ui-*` 直接 `import`。
- 禁止用整页骨架屏或全页重绘响应增量事件；禁止把多个旋转 Spinner 同时铺满屏幕。
- 禁止把高危权限审批静默折叠掉——P0 审批与 CUA 接管必须进入顶部 Attention Inbox 并给出明确动作按钮。

---

## 6. 核心原型清单（Design Inventory）

当前视觉定调阶段维护 2 个基准核心页面（均支持 Light / Dark 实时切换与交互预览）：
1. **视图 A · 新建 / 单任务工作台**：验证 Cindy 式极简任务侧栏、无 Harness 列表、输入框胶囊（含同网段 `LAN` 与同事 `@Bob` 共享 Harness 来源徽标）、同步审批卡与按需右侧 Diff/终端抽屉。
2. **视图 B · Orca 并行协同分屏 + Task Board**：验证左 Lead + 右并行 Worker 分屏、Worker 队列实时插话（Steer）/暂停/来源节点标识（本机 Worktree vs 同网段共享节点）、以及顶栏一键切换 `Task Board（Kanban ↔ DAG）` 与 `Attention Inbox` 浮层。
