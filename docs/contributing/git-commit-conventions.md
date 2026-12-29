# `rakko-mates` Git 提交与分支规范

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active`  
> **生效范围**：本仓库内所有人工提交与 AI 编码会话提交。  
> **机械守卫**：本地通过 `.githooks/commit-msg`（`scripts/check-commit-msg.mjs`）自动校验，CI 对 PR 全部提交执行范围检查。

---

## 1. 提交信息格式（Conventional Commits 定制版）

```text
<type>(<scope>): <subject>

[可选正文：说明“为什么改”以及关键取舍，每行建议 ≤ 100 字符]

[可选 Footer / Trailers]
Task: M0-03
Tests: SVC-01, RT-01
ADR: 0001
```

### 1.1 `<type>` 白名单（必填，全小写）

| Type | 用途说明 | 示例 |
| --- | --- | --- |
| `feat` | 新增产品或架构能力 | `feat(session-runtime): implement PiAdapter strict LF RPC framing` |
| `fix` | 修复缺陷或边界 Bug | `fix(runtime-pi): use hoisted linker to avoid broken Windows junctions` |
| `docs` | 文档、Spec、DESIGN、README、ADR 变更 | `docs(adr): add ADR-0001 managed Pi runtime versioning` |
| `refactor` | 代码重构（不改变对外行为、非修 Bug） | `refactor(contracts): split runtime schemas from session ports` |
| `test` | 新增或完善单元 / 属性 / 契约 / E2E 测试 | `test(orca-coordinator): add epoch fencing contract suite CT-03` |
| `chore` | 工程配置、脚本、依赖与受管运行时版本更新 | `chore(runtime-pi): bump bundled pi runtime to 1.11.0` |
| `perf` | 性能优化（渲染帧率、缓存命中、查询性能） | `perf(ui-orca): virtualize multi-worker stream log list` |
| `ci` | CI/CD 流水线与自动化门禁配置 | `ci(repo): add PR fast gate for arch, licenses and Pi smoke` |
| `revert` | 回滚既有提交 | `revert(workflow-orchestrator): revert Dify SSE adapter draft` |

> **破坏性变更**：在 `type` 或 `(scope)` 后加 `!`（如 `feat(contracts)!: rename SessionRuntimePort.sendTurn`），并在 Footer 注明 `BREAKING CHANGE: <迁移说明>`。

---

### 1.2 `<scope>` 白名单（强烈建议填写，全小写短横线）

`<scope>` 直接映射 Monorepo 物理边界，便于按模块筛选日志与自动触发独立构建：

- **共享包**：`contracts`、`service-kit`、`state-machines`、`design-system`、`ui-host-sdk`、`app-sdk`
- **9 大自治服务**：`identity-team`、`model-gateway`、`knowledge-memory`、`workspace-node`、`cua-sandbox`、`session-runtime`、`orca-coordinator`、`workflow-orchestrator`、`app-hosting`
- **7 大自治 UI 包**：`ui-session`、`ui-orca`、`ui-workflow`、`ui-cua`、`ui-app-hosting`、`ui-knowledge`、`ui-settings-team`
- **装配应用壳**：`solo-daemon`、`api-gateway`、`node-agent`、`web`、`desktop`、`standalone-shell`
- **工程与受管运行时**：`runtime-pi`、`runtimes`、`arch`、`deps`、`docs`、`adr`、`repo`

> 跨少量相关模块时允许用逗号分隔（最多 2 个，例如 `feat(contracts,session-runtime): ...`）；全仓性改动使用 `repo`。

---

### 1.3 `<subject>` 编写规则

1. **长度限制**：整行 header（含 `type(scope): `）建议 ≤ 72 字符，`<subject>` 本身必须 **≤ 72 字符**且不少于 3 个字符。
2. **简洁祈使句**：中英文均可（同一次 PR 内保持一致），直接陈述动作结果，**结尾不加句号 `.` 或 `。`**。
3. **禁止泛泛而谈**：拒绝 `update`、`fix bug`、`wip`、`misc`、`修改代码` 等无信息量标题。

---

### 1.4 追踪 Trailers（对齐 [AGENTS.md](../../AGENTS.md) 第 7 节）

涉及 [docs/TODO.md](../TODO.md) 任务或架构验收项的提交，推荐在 Footer 附上结构化 Trailer（合并 PR 时必须完整）：

- `Task: <TODO-ID>` — 如 `Task: M0-03` 或 `Task: M1-05, M2-01`
- `Tests: <验收编号>` — 如 `Tests: RT-01, SVC-01`
- `ADR: <编号>` — 如 `ADR: 0001`（重大架构调整必附）
- `BREAKING CHANGE: <说明>` — 契约或协议不兼容变更必附

---

## 2. 分支命名与提交卫生

### 2.1 分支命名约定

| 分支类型 | 命名格式 | 示例 |
| --- | --- | --- |
| 大模块主分支 | `module/<模块>/main` | `module/orca/main`、`module/session-runtime/main` |
| 模块子特性分支 | `module/<模块>/feature/<特性>` | `module/orca/feature/task-board-dag` |
| 缺陷修复 | `fix/<slug>` | `fix/pi-lf-framing-u2028` |
| 文档与 ADR | `docs/<slug>` | `docs/git-commit-conventions` |
| 工程/运行时升级 | `chore/<slug>` | `chore/bump-pi-1.11.0` |
| 前置验证 Spike | `spike/<id>-<slug>` | `spike/s8-dify-sse` |
| Orca Worktree 临时分支 | `rakko/<teamShortId>/<workerLabel>-<shortId>` | `rakko/tm01/dev-a1b2`（合流后清理） |

> **说明**：每个大的功能模块先从主干切出 `module/<模块>/main`，子特性从该模块主分支切出 `module/<模块>/feature/<特性>` 并在完成后合回 `module/<模块>/main`。统一带 `/main` 是为了兼容 Git `files` 引用存储，避免与子特性分支路径冲突。

### 2.2 提交前硬红线（Pre-Commit & Security）

1. **零敏感信息入库**：严禁提交 `.env*`、真实 API Key（`sk-*`、`ghp_*`、`AIza*`）、私钥或本地数据库文件。
2. **零受管产物入库**：严禁提交 `.runtime-cache/`、`node_modules/`、`dist/`。
3. **契约先行 & 门禁必过**：改跨服务接口前先改 `packages/contracts` 与 [方案 11](../specs/11-protocol-and-schema-catalog.md)；推送前本地跑通 `pnpm verify:m0`（后续接入对应里程碑验证集）。
4. **Windows / POSIX 统一 LF + UTF-8 无 BOM**：受 `.gitattributes` 与 `scripts/check-arch.mjs` 强制保障。

---

## 3. 本地一键启用 Git Hooks 与提交模板

初始化或克隆 Git 仓库后，执行一次即可启用本地自动校验与提交模板：

```bash
pnpm hooks:install
```

该命令会自动配置：
- `core.hooksPath = .githooks`（启用 `commit-msg` 提交规范校验与 `pre-commit` 架构边界检查）
- `commit.template = .gitmessage`（`git commit` 时自动带出规范提示）
- `core.autocrlf = false`（配合 `.gitattributes` 彻底避免 Windows CRLF 污染）

也可以随时手动测试一条提交信息：

```bash
pnpm check:commit -- --msg "feat(contracts): define ServicePort and error codes"
```
