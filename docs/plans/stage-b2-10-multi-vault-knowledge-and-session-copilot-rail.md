# Stage B2.10 — 多空间知识总书房（个人/项目/团队 × 本机/云端）与项目会话右侧参考架

> **文档版本**：`v1.1` · **日期**：`2026-12-31` · **基线**：Stage B2.9（`packages/ui-knowledge` 自治包 + 轻量图谱与分级摘要引擎）  
> **视觉与编辑器定型（v1.1）**：全面对齐 Cindy 设置页同源无界双栏 + 纸感分组白卡列表；关系图谱与文档编辑器均为**全宽全高充满主内容区（Full-Bleed）**；文档编辑器采用 **CodeMirror 6（MIT）** + Atom One 语义 Token 主题 + `[[wikilink]]` 实时补全 + 分栏预览；`raw/` 原典支持 PDF/CSV/图片差异化预览。
> **架构定位**：统一「左侧一级菜单·知识库（全局资产总书房）」与「项目会话右侧栏 `📌 知识库`（360px 战斗态副驾驶参考架）」的分工，在不破坏主流 3 层 LLM Wiki（`SCHEMA.md + raw/ + wiki/`）前提下，原生支持个人私有库、多项目库与云端团队公共库共存。

---

## 1. 核心架构设计

### 1.1 统一多空间抽象：`KnowledgeVault`（复用全部现有 Wiki 引擎）
- 在 `services/knowledge-memory` 新增极轻元数据表 `km_wiki_vaults`（`id`, `workspace_id`, `scope: 'personal' | 'project' | 'team'`, `title`, `storage_origin: 'local' | 'cloud' | 'synced'`, `project_id?`, `pinned`, `readonly`, `created_at_ms`, `updated_at_ms`）。
- 所有空间底层 100% 复用既有 `km_wiki_pages`、`km_project_assets`、`km_wiki_revisions`、`wikiGetGraphSnapshot`、`wikiGetNeighbors` 与 `Ingest / Query / Lint` 引擎（通过 `vaultId` 映射现有 `project_id` 键，历史项目直接以 `projectId` 为 `vaultId` 零迁移成本）。
- 安全与隔离红线（对齐 AGENTS.md §2）：
  - `personal` 空间强绑定 `ownerUserId`，对 Orca Worker 与其他成员硬拒绝写/越权读；
  - `team` 空间支持被项目或 SOP 节点以 `externalWikiRefs` 只读挂载（`SEC-08` 标签隔离）。

### 1.2 左侧一级菜单「知识库」（总书房 · 宽屏管理态）
按「**归属域分组 + 来源轻标筛选**」组织，绝不按本机/云端割裂成两棵树：
1. **顶部全局搜索 + 来源筛选胶囊**：`全部` · `本机` · `云端`（Solo 模式自动展示本机并提示连云端入口）。
2. **固定总览入口（2 项）**：
   - `跨库检索与总览`：全空间 FTS5 检索与近期动态；
   - `待编译收集箱 (Inbox · N)`：聚合所有空间未 Ingest 的 `raw/` 原典与 Lint 异常，支持选定目标空间一键批量 Ingest。
3. **个人空间（Personal · 仅自己可见）**：
   - `个人长期记忆（User Memory）`：直接收口查看/检索/整理现有 `user` 级 `MEMORY.md` 分片；
   - `个人知识库`：默认 1 个个人主库 + 支持 `+ 新建个人专题库`（如技术雷达、读书笔记），带 `本机` / `云端` 轻标。
4. **项目知识库（Projects）**：
   - 支持置顶（`Pinned`）+ 最近活跃排序 + 超过 5 个默认折叠（`展开其余 N 个项目`），杜绝侧栏无限拉长；
   - 每行只展示：项目名 + `本机/云端` 轻标 + 琥珀状态点（有待编译原典或断链）；
   - 底部折叠区：`已归档项目（只读快照）`。
5. **团队与共享空间（Team · 可折叠）**：
   - 工作区/公司公共知识库（如研发规范、安全基线），标 `只读` / `协作` 与 `云端` 标签，支持一键挂载到当前项目。
6. **主工作区按空间类型自动适配视角**：
   - `project` 空间：`按流程节点` · `按摘要层级` · `关系图谱`；
   - `personal` / `team` 空间：自动隐藏无意义的「按流程节点」，保留 `按摘要层级` · `关系图谱`（团队库右上角附「被哪些项目挂载引用」查看器）。

### 1.3 项目会话右侧栏 `📌 知识库`（参考架 · 360px 战斗态）
紧扣当前项目会话与正在运行的 SOP 节点，彻底取代旧版“上列表/下长文”劈半布局：
1. **顶部「本轮生效上下文（Live Context）」紧凑状态条**：
   - 显示当前 SOP 节点或会话已注入的 `Pinned 必读` / `摘要 + 1 跳` 数量与估算 Token，以及已挂载的外部参考库（如 `研发规范库 [云端·只读]`），支持 `+ 挂载参考库`。
2. **条件出现的 1 行待编译提示条**：仅存在未 Ingest 的 `raw/` 原典时出现，点一下直接原地编译。
3. **3 个窄栏轻量切页**：
   - **`摘要列表`（默认）**：L1 摘要卡（标题 + 一句话摘要 + 反链/节点数 + 常驻 **`@引用`** 一键塞进左侧聊天输入框）+ `raw/` 原典列表；点击卡片**整栏钻取至详情态**（`← 返回列表`），不再上下劈半。
   - **`本轮命中`**：实时收集本会话中 Agent 调用 `wiki_read / wiki_neighbors / project_context_locate / wiki_write` 的页面记录并标明动作（`已读 / 查邻接 / 已更新`），消除上下文黑盒感。
   - **`1 跳关系`**：以当前选中页为中心竖排展示 **↑ 来源（原典/上游引用）→ ● 当前页 → ↓ 影响（反链文档 + 消费它的 SOP 节点）**，点击任意邻居秒切换中心，底部带「在全屏图谱中打开 ↗」。

---

## 2. 分步执行清单（B2.10-1 ~ B2.10-4）

- [x] **B2.10-1 · `KnowledgeVault` 多空间契约与后端表（`personal / project / team`）**：扩展 `@rakko/contracts`、`services/knowledge-memory` 新增 `km_wiki_vaults` 与 `vaultList / vaultCreate / vaultUpdate / vaultDelete / vaultInboxSummary`（聚合全库未编译 `raw/` 与 Lint 计数），`personal` 空间强制 Worker 隔离与跨用户拒绝。
- [x] **B2.10-2 · `packages/ui-knowledge` Cindy 风格总书房、全屏图谱与 CodeMirror 6 详情编辑器**：落地无界双栏总书房（跨库实时搜索结果态、`全部/本机/云端` 筛选、`待编译收集箱`、个人长期记忆 CRUD、项目置顶/折叠、团队空间与 Solo 空态）、`+ 新建` / `···` 收口菜单、全屏 `@xyflow/react` 知识图谱（悬浮筛选/图例/右侧检视卡）以及全屏 CodeMirror 6 Markdown 编辑器（`[[` 双链补全 + 分栏预览 + `raw/` PDF/CSV/图片差异化预览）。
- [x] **B2.10-3 · 项目会话右侧栏 `📌 知识库` 副驾驶参考架升级**：将 `ProjectKnowledgeRail` 迁入 `@rakko/ui-knowledge` 导出，落地顶部 `+` 快速入库、Live Context 顶条（含外部库只读挂载）、`摘要列表 ↔ 详情钻取`、一键 `@引用` 插入聊天输入框、就地 `设必读/已必读`、`本轮命中` 追踪与竖排 `1 跳因果链`。
- [x] **B2.10-4 · 单测、ponytail review 与全量门禁实证验收**：覆盖多空间隔离、收集箱聚合、CodeMirror 6 许可证审计、右侧钻取与 `@引用` 联动单测，全量门禁通过。
