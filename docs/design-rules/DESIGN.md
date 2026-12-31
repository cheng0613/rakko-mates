# `rakko-mates` UI 设计宪法（DESIGN.md）

> **文档版本**：`v1.3` · **更新日期**：`2026-12-31` · **状态**：`Active`（Cindy Paper Light / Atom One Dark 双主题语义 Token、Size Token 与 `@rakko/design-system/icons` 图标规范正本）  
> **定位**：向 `makecindy/cindy` 看齐的极简、专业、任务导向界面规范。所有修改 `packages/design-system`、`packages/ui-*`、`apps/web`、`apps/desktop` 与 `apps/standalone-shell` 的开发者及 AI 会话，动手前必须先读本文件。  
> **关联架构**：[docs/specs/06-web-workbench-ux.md](../specs/06-web-workbench-ux.md)

---

## 1. 四条核心视觉铁律

1. **任务导向，绝非 Harness 列表**：左侧栏以「项目/任务会话 + 可自定义业务导航 + 已钉选托管应用」组织；引擎（Pi/Claude/Codex/Dify）、模型组、执行节点（本机 / 同网段 LAN / 同事共享 Harness / 团队池）全部收口在输入区底部胶囊栏。
2. **双主题语义 Token（零硬编码）**：所有界面必须同时在 Light 与 Dark 模式下成立，严禁出现 `#hex`、`rgb()`、`hsl()` 或 Tailwind 原始色阶（如 `bg-slate-800`）。
3. **三层扁平克制**：主工作区保持整块扁平 `--surface` + `1px solid var(--border-default)` 分隔，**禁止套娃卡片与廉价渐变/重阴影**；仅输入胶囊、下拉菜单与弹窗使用 `--surface-elevated` 与克制阴影 `--shadow-menu`。
4. **单一动效焦点与静默刷新**：同屏只保留一个主要动态状态指示；后台事件流与任务状态变化就地静默更新，严禁整页闪烁、白屏重载或打断用户当前滚动位置。

---

## 2. 双主题语义 Token 正本（`packages/design-system`）

| 语义角色 | CSS 变量 | Light（Atom One Light） | Dark（Atom One Dark） | 使用场景 |
| --- | --- | --- | --- | --- |
| **主画布底色** | `--surface` | `#FFFFFF` | `#282C34` | 中央对话流、Orca 分屏主区、设置与详情画布 |
| **次级表面（左栏）** | `--surface-subtle` | `#F7F7F7` | `#21252B` | 左侧任务导航栏、分段开关底、表头 |
| **右侧栏底色** | `--surface-panel` | `#FAFAFA` | `#242830` | 右侧多标签检查栏与托管应用容器底 |
| **抬升浮层** | `--surface-elevated` | `#FFFFFF` | `#2F343E` | 底部输入框、用户气泡、步骤卡、Popovers、审批浮卡 |
| **悬浮态** | `--surface-hover` | `#EFEFEF` | `#353B45` | 侧栏列表项 Hover、胶囊按钮 Hover |
| **选中态底色** | `--surface-selected` | `#EBEBEC` | `#323842` | 当前激活任务行（无硬框）、当前 Tab |
| **代码/芯片/运行底色** | `--surface-code` / `--surface-chip` / `--surface-running-soft` | `#F3F3F4` / `#F2F2F3` / `#FCF4F1` | `#21252B` / `#333842` / `#322826` | 行内代码、路径胶囊、运行中任务柔和暖底 |
| **默认/强边框** | `--border-default` / `--border-strong` | `#E6E6E7` / `#D4D4D6` | `#3A3F4B` / `#4B5263` | 分区 `1px` 极细分隔线、输入框描边、悬停态边框 |
| **弱分割线** | `--border-subtle` | `#F0F0F1` | `#313640` | 列表内部弱分割、消息元信息分隔 |
| **强焦点描边** | `--border-focus` | `#4078F2` | `#61AFEF` | 键盘焦点环、输入框聚焦态 |
| **主文本** | `--text-primary` | `#1F2329` | `#DCDFE4` | 标题、正文、用户输入、关键结论 |
| **说明文本** | `--text-description` | `#454A54` | `#ABB2BF` | 段落补充说明、审批详情 |
| **次要文本** | `--text-secondary` | `#666B76` | `#8B92A0` | 侧栏导航项、胶囊文字、次级标签 |
| **弱提示文本** | `--text-tertiary` | `#8E939E` | `#676E7D` | 时间戳、Token 统计、分组小标题 |
| **占位符** | `--text-placeholder` | `#A8ADB7` | `#5C6370` | 输入框 Placeholder |
| **主墨色实底** | `--ink-solid` / `--ink-on-solid` | `#1F2329` / `#FFFFFF` | `#DCDFE4` / `#21252B` | 圆形发送按钮、主提交按钮、引擎轨激活态 |
| **品牌主色** | `--accent` / `--accent-soft` | `#4078F2` / `#E8F0FE` | `#61AFEF` / `#25374D` | 推理强度滑块、开关与克制高亮 |
| **成功语义** | `--status-success` / `-soft` | `#50A14F` / `#ECF7EC` | `#98C379` / `#243528` | `done`、测试通过、沙箱运行中 |
| **警告语义** | `--status-warning` / `-soft` | `#C18401` / `#FDF6E3` | `#E5C07B` / `#383224` | 等待审批、提醒浮条、draft 通道 |
| **危险语义** | `--status-danger` / `-soft` | `#E45649` / `#FDECEC` | `#E06C75` / `#3C262B` | 高危操作审批、熔断错误、一键吊销 |
| **运行态与旋转光晕** | `--running-amber` / `--halo-c1..c4` | `#C87A19` / Atom One 青蓝紫红 | `#D19A66` / Atom One 暗色流光 | 对话框上方「运行中...」、顺时针旋转光晕停止按钮 |
| **品牌点与 7 色标签** | `--brand-dot` / `--tag-{red,orange,yellow,green,blue,purple,terracotta}` | Atom One Light 7 色 | Atom One Dark 7 色 | 新建页品牌字标句点、会话/项目彩色圆点标签 |
| **浮层阴影** | `--shadow-card` / `--shadow-composer` / `--shadow-menu` | 克制极浅冷灰影 | 深炭柔影 | 浮卡、输入容器、Dropdown / Popover |

> **禁令**：严禁用 `opacity: 0.6` 凑次级文字颜色，必须直接选用上述五档中性字色 Token。

---

## 3. 排版、尺寸与组件 Size Token 正本（`packages/design-system`）

- **正文与界面字体**：`-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- **等宽字体**：`"JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- **字号与行高 Token（与 Cindy 原型逐像素对齐）**：
  - `--font-size-display`: `22px`（新建任务空态主标题）
  - `--font-size-title`: `20px`（页面主标题、右侧栏“添加面板”标题）
  - `--font-size-base`: `14px`（正文段落、用户/助手消息、输入框、极简浮窗行名、卡片标题）
  - `--font-size-ui-lg`: `13.5px`（顶栏标题、`+` 菜单项、双栏模型名、Scrubber 预览提示、面板启动器项名）
  - `--font-size-ui`: `13px`（侧栏主导航、用户名、模型/推理胶囊、表单控件 `input/select`、步骤卡标题与步骤项）
  - `--font-size-ui-sm`: `12.5px`（会话/项目行标题、标准按钮 `.btn`、分段 Tab、文件树项、工作摘要）
  - `--font-size-sm`: `12px`（底部微状态条、提醒胶囊、消息铃铛药丸、行内代码、命令预览、描述副文）
  - `--font-size-caption`: `11.5px`（分组小标题、分支标签、任务路径副文、沙箱地址条、代码块）
  - `--font-size-xs`: `11px`（时间戳、导航数字徽章、版本号、快捷键标注）
  - `--font-size-2xs`: `10.5px`（极简图标栏快捷标签）
  - 行高：`--line-height-tight: 1.25` / `--line-height-base: 1.55` / `--line-height-prose: 1.72`
- **布局与组件尺寸 Token**：
  - 壳层尺寸：`--size-topbar-h: 44px`、`--size-sidebar-w: 308px`（`230px ~ 420px`，极简 `--size-sidebar-mini: 64px`）、`--size-rp-w: 360px`（`300px ~ 780px`）、`--size-chat-col-max: 768px`、`--size-page-col-max: 920px`、`--size-scrubber-w: 44px`、`--size-flyout-w: 288px`、`--size-win-ctrl-w: 132px`
  - 控件高度：`--size-ctrl-xs: 24px`（上下文芯片）、`--size-ctrl-sm: 28px`（图标按钮/右侧 Tab/消息药丸/模型子钮）、`--size-ctrl-md: 30px`（标准按钮/项目行/用户头像）、`--size-ctrl-lg: 32px`（侧栏主导航/输入圆钮 `+` `🔒` `🎤` `➤`）、`--size-ctrl-input: 34px`（表单 `input/select`/钉选应用方块）、`--size-ctrl-row: 36px`（搜索框/`+` 菜单行/模型引擎轨钮）、`--size-ctrl-mini-btn: 38px`（极简栏圆钮/浮窗行/沙箱地址工具条）
  - 圆角阶梯：`--radius-xs: 6px` / `--radius-sm: 8px` / `--radius-md: 10px` / `--radius-lg: 13px` / `--radius-xl: 14px` / `--radius-popover: 16px` / `--radius-composer: 18px` / `--radius-tooltip: 12px` / `--radius-pill: 999px`
- **悬浮提示 Tooltip Token（Cindy 深色圆角胶囊样式，无尖角箭头）**：
  - 色彩与阴影：`--tooltip-bg`（Light `#383A42` / Dark `#1B1E24`）、`--tooltip-fg`（Light `#FAFAFA` / Dark `#ECEFF4`）、`--tooltip-border`、`--shadow-tooltip`
  - 尺寸与动效：`--radius-tooltip: 12px`、`--tooltip-font-size: 12.5px`、`--tooltip-pad-y: 6px`、`--tooltip-pad-x: 12px`、`--tooltip-max-w: 280px`、`--motion-transition-tooltip`
- **切换动效 Token（自动遵循 `prefers-reduced-motion: reduce`）**：
  - `--motion-duration-fast: 160ms` / `--motion-duration-switch: 220ms` / `--motion-ease-smooth: cubic-bezier(0.22, 1, 0.36, 1)`
  - `--motion-transition-switch: transform 220ms cubic-bezier(0.22, 1, 0.36, 1)`（分段胶囊滑块、Toggle 圆钮位移）
  - `--motion-transition-color: color 180ms ease, background 160ms cubic-bezier(0.22, 1, 0.36, 1)`（开关底轨与激活文字过渡）
  - `--motion-transition-tooltip: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms cubic-bezier(0.22, 1, 0.36, 1)`（功能/图标 Tooltip 淡入位移）
  - `--motion-transition-scrubber: width 180ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, opacity 180ms ease`（左侧轮次快捷条缩放与显隐过渡，配 `--scrubber-idle` / `--scrubber-muted`）
- **数字与等宽红线**：
  - 时间、计数、百分比、金额（`$0.14`）、版本号、Diff 行数变化（`+42 -8`）一律使用**界面正文字体 + `font-variant-numeric: tabular-nums`**；
  - `font-mono` **严格限定**用于代码块、Git Diff 正文、命令输出、文件路径、URL、ULID、分支名与快捷键提示。

---

## 4. 空间结构与页面骨架（3 区自适应）

1. **左侧栏（可拖拽 `210px ~ 380px`，拖窄 `< 150px` 吸附为 `64px` 极简图标栏，背景 `--surface-subtle`）**：
   - 顶行：折叠/极简切换 + 快捷菜单 + 前进/后退 + 设置；
   - 主导航：`新建任务`、`应用托管`、`Space 与 Git`、`搜索 ⌘K`、`模型与编排` + 横排已钉选应用头像条；
   - 独立三段列表：**`置顶`**（混排已置顶的会话与项目）→ **`会话`** → **`项目`**；极简 `64px` 态下悬停 `📁 项目` 与 `💬 会话` 弹出浮窗直接点选；
   - 底部吸底区：**提醒胶囊（`⚠ N 项待处理 >`）**固定在**用户信息大胶囊**正上方，消息/通知未读药丸与主题切换圆钮收口至用户信息胶囊右侧。
2. **中央主工作区（`flex: 1`，背景 `--surface`）**：
   - 顶部极简 `44px` 细条（任务标题 + 等宽分支标签 + 右侧 Orca 分屏与右侧栏开关）；
   - 对话区左侧内置 **鱼眼波浪快捷跳转刻度尺（Turn Scrubber）** + 悬停轮次预览卡片；
   - 底部悬浮输入容器（`--surface-elevated` + `1px --border-default` + 圆角 `18px`）：左下仅保留 **`+` 通用菜单** 与 **`🔒/🔓` 权限锁**；右下为 **双栏引擎/模型选择器 + 推理强度 4 档滑块**、语音按钮与纸飞机发送键；Worktree 归属「新建任务」工作区模式选择及输入框下方的微状态条（`工作区/分支` + `预算余量` + `上下文占比圆环`）。
3. **右侧多标签检查与应用栏（可拖拽 `300px ~ 780px`，拖窄 `< 160px` 关闭，背景 `--surface-panel`）**：
   - 托管微应用统一在右侧栏以可关闭标签页弹出运行（带隔离 Origin 地址条），与「添加面板」启动页及文件、Diff、终端、审批、模型账本并行共存。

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
