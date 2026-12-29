# 方案 2：Workflow 编排 × 双层团队化详细设计（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **关联决策**：[ADR-0002](../adr/0002-dual-mode-workspace-desktop-and-loopforge-roadmap.md)  
> **所属服务**：`services/workflow-orchestrator` + `services/identity-team`（Org/RBAC/Teammates/预算策略）+ `packages/state-machines`  
> **上游总览**：[docs/architecture.md](../architecture.md) · **协同前置**：[01-orca-collaboration.md](./01-orca-collaboration.md)

---

## 1. 核心架构定位：确定性编排 × 动态协同 × 双层团队化

本方案将 `rakko-mates` 的两大核心抽象统一到同一控制面内：

1. **双驱动 Workflow + Orca 动态协同融合编排（v1.1 · ADR-0002 主次重排）**：
   - **Workflow 双驱动门面（`services/workflow-orchestrator`）**：
     - **Driver A（主线 · Stage B 优先落地）· `RakkoNativeEngine`**：吸收 `Tencent/LoopForge`（MIT）的 LOOP 引擎精华（确定性 Script/Test 退出码卡关、就绪分支并发、人工关口打回指定环节返工 `reject_to_node`、取消后单分支重跑自动恢复兄弟分支、Preview 产物提取直通 Module 2 沙箱、对话按 `workspaceRunId` 借用/接管运行中工作区），同时原生融合 `OrcaTeamNode`、`CuaNode`（轻量 `browser_cdp`）与可选 `dify_app` 节点槽。
     - **Driver B（可选扩展 · Stage D 按需启用）· `DifyWorkflowAdapter`**：在需要复用既有 Dify Workflow / Chatflow / Agent 资产时接入，统一加密托管 Dify App Key、把 Dify SSE 节点流转换为平台规范事件流、映射 `file_id` 文件上传并将 Token/耗时汇总回流至平台账本，支持同 `workflow_slug` 影子比对（Shadow Run）与一键灰度切流回自有引擎。
   - **Orca Engine（动态星型多 Agent 团队）** 负责开放式目标拆解、多 Worker 并行写码/审阅与实时队列协作。
   - 两者**双向嵌套、共享同一套 `SessionManager`、`ModelGateway` 预算账本与 `Teammate` 资产**。
2. **双层团队化模型**：
   - **AI 数字团队层（Digital Teammates & TeamBlueprints）**：将专家人设、模型策略、Skills、MCP 工具白名单与记忆作用域沉淀为可版本化的团队资产，同时供 Orca 与 Workflow 复用。
   - **真人组织层（Organizations / Workspaces / 5 级 RBAC / 预算池 / Control Lease）**：在单机模式零感知（自动注入本地 `owner` 上下文），切到团队控制面后零重构开启多人协同、细粒度鉴权与成本治理。

---

## 2. Workflow DSL v1 完整规范（画布 ↔ YAML/JSON 双向无损同步）

### 2.1 分离原则与结构规范

- **逻辑与布局分离**：执行引擎只读 `metadata / triggers / inputs / limits / nodes[].config / edges`；React Flow 坐标、分组折叠等 UI 信息独立存放在 `ui` 字段中，确保 Git Diff 清晰，且 Agent 可直接通过结构化工具生成或修改 Workflow。
- **表达式安全求值**：节点间数据映射统一使用 `{{ ... }}` 模板（仅支持安全只读路径访问与白名单纯函数，如 `{{ inputs.repoUrl }}`、`{{ nodes.plan.output.tasks }}`、`{{ env.WORKSPACE_SLUG }}`、`{{ secrets.GITHUB_TOKEN }}`），**严禁执行任意 `eval` 或 Node JS 表达式**，且 `secrets.*` 仅在执行底层 HTTP/MCP/Shell 注入时解引用，绝不写入日志或前端 Checkpoint 预览。

```yaml
apiVersion: rakko.dev/v1
kind: Workflow
metadata:
  slug: fullstack-feature-pipeline
  name: 全栈功能研发与验收流水线
  version: 3
  visibility: workspace # personal | workspace | org
triggers:
  - type: manual
  - type: webhook
    secretRef: LINEAR_WEBHOOK_SECRET
  - type: cron
    expr: "0 9 * * 1-5"
limits:
  maxDurationSec: 3600
  maxBudgetUsd: 20.0
  maxCallDepth: 3
  maxSteps: 120
inputs:
  requirement: { type: string, required: true }
  targetBranch: { type: string, default: "main" }
nodes:
  - id: clarify_and_plan
    type: teammate_agent
    label: 技术方案拆解
    config:
      teammateSlug: tech-lead
      prompt: "基于需求拆解任务 DAG：{{ inputs.requirement }}"
      outputSchema:
        type: object
        required: [summary, tasks]
        properties:
          summary: { type: string }
          tasks: { type: array }
      retry: { maxAttempts: 2, backoffMs: 2000 }
      timeoutSec: 300
    ui: { x: 80, y: 160 }

  - id: parallel_build
    type: orca_team
    label: Orca 并行研发小队
    config:
      teamBlueprintSlug: core-dev-squad
      goal: "{{ nodes.clarify_and_plan.output.summary }}"
      initialTasksExpr: "{{ nodes.clarify_and_plan.output.tasks }}"
      completionMode: all_tasks_done # lead_completed | all_tasks_done
      budgetCapUsd: 12.0
      timeoutSec: 1800
    ui: { x: 360, y: 160 }

  - id: visual_qa
    type: cua_action
    label: CUA 沙箱端到端验收
    desktopTarget:
      kind: sandbox_docker
      image: rakko/cua-chrome:latest
      enableNoVnc: true
    config:
      teammateSlug: qa-cua
      prompt: "打开预览地址 {{ nodes.parallel_build.output.previewUrl }} 验证核心路径并留存截图"
      maxSteps: 40
      onError: route_error_edge
    ui: { x: 660, y: 160 }

  - id: human_release_gate
    type: human_gate
    label: 发布前人工审阅
    config:
      mode: diff_review # approve_reject | form_input | diff_review
      approverRoles: [owner, admin]
      timeoutSec: 86400
      onTimeout: fail # fail | auto_approve | escalate
      reviewBundle:
        branches: "{{ nodes.parallel_build.output.worktreeBranches }}"
        cuaTimelineId: "{{ nodes.visual_qa.output.timelineId }}"
    ui: { x: 960, y: 160 }

  - id: merge_and_notify
    type: deterministic
    label: 合并分支并通知
    config:
      kind: mcp # shell | http | mcp | git
      tool: github.create_pull_request
      args:
        base: "{{ inputs.targetBranch }}"
        head: "{{ nodes.parallel_build.output.mergedBranch }}"
    ui: { x: 1260, y: 160 }

edges:
  - { from: clarify_and_plan, to: parallel_build }
  - { from: parallel_build, to: visual_qa }
  - { from: visual_qa, to: human_release_gate, condition: "status == 'succeeded'" }
  - { from: visual_qa, to: parallel_build, condition: "loop:qa_fix_retry" }
  - { from: human_release_gate, to: merge_and_notify, condition: "decision == 'approved'" }
```

### 2.2 七类核心节点详细规格

| 节点类型 | 核心能力 | 输入/输出契约 | 容错与治理要点 |
| --- | --- | --- | --- |
| **`teammate_agent`** | 启动单个绑定 Teammate 的 Agent 会话完成推理/写代码/结构化提取 | 支持 `outputSchema`（JSON Schema），模型输出不合规时自动附校验报错重试最多 N 次 | 遵循 Teammate 权限档位与模型降级链 |
| **`orca_team`** | **拉起一支完整 Orca 动态并行团队**（含 Lead、多 Workers、Task Board DAG、Worktree 隔离） | 输入目标与初始任务列表；输出 `{ teamId, summary, worktreeBranches[], diffStats, taskResults[] }` | 自动消费父级 `CallContext`，受 `callStackDepth` 与子预算上限硬约束 |
| **`dify_app`** *(混合迁移桥)* | **在自有 Workflow 画布中直接调用已登记的现成 Dify Workflow / Chatflow / Agent** | 按注册的入参映射传参（大文件经 `file_id` 自动转传 Dify `/v1/files/upload`）；输出解析后的 JSON 与 `dify_usage` | Dify App Key AES-256-GCM 静态加密；支持超时中止（`/stop`）与用量自动汇入 `usage_ledger` |
| **`cua_action`** | 分配 `DesktopTarget`（Browser CDP / 本机锁 / Docker 沙箱）执行 GUI 操作 | 输出 `{ cuaSessionId, timelineId, finalStatus, screenshots[], extractedData }` | 遇登录/验证码可自动转为临时人工接管；全步截图归档 |
| **`deterministic`** | 执行零 LLM 成本的 `shell` / `http` / `mcp` / `git` 确定性动作 | 严格结构化退出码 / JSON 响应 | `shell` 与 `git` 路由至指定 `execution_node_id`，受节点私有/共享鉴权控制 |
| **`control`** | 流程控制：`router`（条件表达式或轻量 LLM 分类）、`parallel`（Fan-out/Fan-in：`wait_all \| wait_any \| fail_fast`）、`map_foreach`（按数组并发批处理，配 `maxConcurrency`）、`loop_until`（有界循环，强制配 `maxIterations`） | 输出路由分支标识、汇聚数组或循环迭代次数 | 无界循环在图校验阶段即被 `DAG_CYCLE_DETECTED` 拦截 |
| **`human_gate`** | 挂起当前执行分支并向目标审批人/审批组推送审阅卡片或表单；**支持三种裁决：`approve` / `reject_fail` / `reject_to_node`（借鉴 LoopForge，打回到指定上游节点返工并保留当前工作区文件）** | 人类裁决通过或打回后，将表单输入或返工意见注入 `output` 唤醒目标节点 | 挂起期间不占用内存协程；支持对话/Orca 按 `workspaceRunId` 借用工作区手工修完后直接 `Resume` |

### 2.3 Dify 优先接入与平滑迁移协议（`DifyWorkflowAdapter` + Shadow Run）

为确保在 M2 就能直接复用你们现成的 Dify Agent/Workflow 并为 M3+ 平滑迁移铺路，每个 `workflow_slug` 对外暴露**完全一致的调用契约**，内部支持多版本绑定不同引擎驱动：

1. **Dify 应用注册（`wf_dify_apps`）**：
   - 登记字段：`slug`, `display_name`, `dify_base_url`, `dify_mode ('workflow' | 'chatflow' | 'agent')`, `encrypted_api_key`, `input_schema_json`, `output_mapping_json`, `timeout_sec`。
   - **SSE 事件规范化**：消费 Dify 流式事件（`workflow_started` / `node_started` / `node_finished` / `text_chunk` / `workflow_finished`），实时映射为平台统一 `workflow.run.updated` 与 `workflow_step_runs` 记录，Web UI 无需区分底层是 Dify 还是自有引擎。
   - **用量与成本回流**（借鉴 LoopForge 外部工作流用量思路）：Dify 完成事件自带的 `total_tokens / total_price` 自动写入平台 `wf_external_usage_executions` 并同步计入工作区/运行成本看板（若 Dify 未返回价格则按模型价格表估算并标记 `cost_status: 'estimated'`）。
2. **同 `slug` 零痛迁移三步法**：
   - **Step 1（M2 立刻上线）**：`slug: "invoice-audit"` 仅发布 `v1 (driver: 'dify_external')`，Orca Lead、托管应用（`@rakko/app-sdk`）与 Scheduler 全部按 `slug` 调用；
   - **Step 2（M3 影子比对）**：在自有画布用原生节点 + 可选 `dify_app` 混合节点重构出 `v2 (driver: 'rakko_native')`，开启 **Shadow Run**——线上请求仍由 `v1 (dify)` 返回真实结果，控制面异步克隆同一输入跑 `v2` 并落库对比输出差异、延迟与成本；
   - **Step 3（一键切流与回滚）**：确认达标后把 `default_version` 从 `v1` 切到 `v2`，所有调用方**零代码改动**；遇异常可毫秒切回 `v1`。

---

## 3. 完整 Checkpoint 引擎、失败路由与 Replay-from-Node

### 3.1 不可变运行快照（Immutable Run Snapshot）

每次触发 Workflow Run 时，控制面将当前版本的完整 DSL 冻结写入 `workflow_runs.definition_snapshot_json`。后续作者在画布修改草稿不会影响正在运行的任何历史实例。

### 3.2 节点执行状态机与容错策略

```mermaid
stateDiagram-v2
    [*] --> queued: 前置边全部满足条件
    queued --> running: 调度器获取执行槽位并写Checkpoint
    running --> waiting_human: 触发 human_gate / CUA人工接管 / 预算追加审批
    waiting_human --> running: 审批通过或人工接管交还
    waiting_human --> failed: 审批拒绝或超时(onTimeout=fail)
    running --> retrying: 失败且 attempt < maxAttempts
    retrying --> running: 退避等待结束
    running --> succeeded: 输出通过 Schema 校验并持久化 Checkpoint
    running --> failed: 重试耗尽或超时
    failed --> skipped: 命中 onError=continue_with_fallback / error_edge 已接管
    queued --> cancelled: Run 被手动中止或熔断
    running --> cancelled: Run 被手动中止或熔断
    waiting_human --> cancelled: Run 被手动中止或熔断
```

每个节点支持独立配置 3 项故障策略：
1. **`retry`**：`{ maxAttempts, backoffMs, backoffMultiplier, retryOn: ['timeout' | 'rate_limit' | 'schema_invalid' | 'tool_error'] }`。
2. **`timeoutSec`**：单节点硬超时，超时自动向底层 Session/Orca/CUA 发送 `interrupt` 清理资源。
3. **`onError`**：
   - `fail_run`（默认）：标记 Run 失败并中止非终结分支；
   - `continue_with_fallback`：写入 `fallbackOutput` 并继续下游；
   - `route_error_edge`：走 `condition: "status == 'failed'"` 的异常处理边（如通知告警或派修复 Agent）。

### 3.3 Replay-from-Node（任意历史节点分支重跑）

在多 Agent 流水线调试中，重跑整条链路极其烧钱费时。基于不可变 Checkpoint，引擎原生支持 **Replay-from-Node**：

1. 用户在历史 Run（例如 `wfr_01A`）的拓扑图上点击任意节点（如第 3 步 `visual_qa` 或 `parallel_build`），选择「从此处重跑」，并可选临时覆写该节点的 `prompt / model / inputs`（`override_config`）。
2. 控制面创建一条新 Run `wfr_01B`，记录 `parent_run_id = 'wfr_01A'`、`replay_from_node_id = 'visual_qa'`。
3. 引擎计算拓扑图中目标节点的**全部严格上游祖先集合**，将其在 `wfr_01A` 中已成功的 `workflow_step_runs` Checkpoint 以 `reused_from_step_id` 零成本浅拷贝到 `wfr_01B`（状态标为 `succeeded [reused]`，消耗 `$0`）。
4. 引擎直接把 `visual_qa` 置为 `queued` 启动执行，其所有下游分支按正常逻辑推进，并可在 UI 上左右对比 `wfr_01A` 与 `wfr_01B` 的输出差异与成本差异！
5. **借鉴 LoopForge 的两项实操增强**：
   - **单分支重跑自动恢复兄弟分支**：并发分支因某条失败被连带取消后，用户修复并重跑失败分支时，自动恢复被取消的兄弟分支上下文而无需整条重跑；
   - **对话/Orca 借用运行工作区（`workspaceRunId`）**：当 Workflow 在 `human_gate` 或失败点挂起时，用户可在普通对话或 Orca 会话里按 `workspaceRunId` 直接挂载该运行的工作区手动/协同修完代码（保留改动），随后回 Workflow 点击 `Retry / Resume` 接着交付。

---

## 4. Workflow ↔ Orca 双向嵌套协议与防失控熔断

```mermaid
sequenceDiagram
    participant WF as Workflow Run (depth=0, cap=$20)
    participant Guard as CallGuardrail
    participant Orca as OrcaTeamNode (depth=1, cap=$12)
    participant SubWF as Nested Workflow (depth=2, cap=$4)

    WF->>Guard: enterNestedCall(depth 0->1, childCap=$12)
    Guard-->>WF: 放行 (remainingDepth=2, effectiveCap=$12)
    WF->>Orca: 启动 Orca Team (透传 CallContext)
    Orca->>Guard: Lead 调 run_workflow (depth 1->2, childCap=$4)
    Guard-->>Orca: 放行 (remainingDepth=1, effectiveCap=$4)
    Orca->>SubWF: 执行发布前检查子流
    SubWF-->>Orca: 返回结果 + spentUsd=$1.2 (实时回流累计至 rootRun)
    Note over Guard,Orca: 若某次嵌套深度超 maxCallDepth 或总花费 >= $20
    Guard-->>Orca: 硬拒绝 (CALL_DEPTH_EXCEEDED / BUDGET_CAP_EXCEEDED)
    WF->>WF: 冻结 Checkpoint -> 切入 waiting_human 等待 Admin 追加预算或中止
```

- **四重硬护栏**：
  1. `maxCallDepth`（默认 `3`）：防止 Workflow → Orca → Workflow → Orca 无限递归。
  2. `maxBudgetUsd`：所有子 Session、Orca Workers、Nested Workflows 在 Model Proxy 记账时均携带 `root_run_id`，实时累加并原子校验剩余预算；触顶时**暂停而非静默丢进度**，可由 Admin 审批追加预算继续跑。
  3. `maxSteps`：限制单次 Run 总节点执行次数（防 `loop_until` 逻辑漏洞）。
  4. `maxDurationSec`：总墙钟超时，防止僵尸流程长期悬挂。

---

## 5. AI 数字团队资产层（Teammates & TeamBlueprints）

### 5.1 `Teammate`（数字同事）规范

`Teammate` 是可跨会话、跨 Orca、跨 Workflow 复用的角色资产，采用版本化快照存储：

```typescript
export interface TeammateDefinition {
  id: string;
  orgId: string;
  workspaceId: string;
  slug: string;                     // 如 "senior-backend", "security-reviewer", "qa-cua"
  displayName: string;
  avatar?: string;
  roleCategory: 'lead' | 'developer' | 'reviewer' | 'tester' | 'cua' | 'analyst' | 'custom';
  visibility: 'personal' | 'workspace' | 'org';
  version: number;
  personaPrompt: string;            // 稳定角色职责与输出风格
  defaultHarness: HarnessKind;      // 默认 'pi'
  modelPolicy: {
    primaryRoute: string;           // 语义模型组（如 "expert"）或具体 provider/model
    fallbackRoutes: string[];       // 主模型限流/不可用时自动降级链
    reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  };
  permissionMode: PermissionMode;
  worktreeMode: 'shared_root' | 'isolated_worktree' | 'cua_sandbox';
  boundSkills: string[];            // 关联的 SKILL slug 列表
  allowedMcpTools: string[] | '*';  // 工具最小权限白名单
  cuaPolicy: {
    enabled: boolean;
    allowedTargets: ('browser_cdp' | 'host_desktop' | 'sandbox_docker' | 'cua_sandbox_sdk')[];
  };
  memoryPolicy: {
    readProjectMemory: boolean;
    writeProjectMemory: boolean;    // 作为 Orca Worker 运行时，由宿主硬覆盖为 false
    dedicatedMemoryScope?: string;  // 角色专属长期知识库作用域
  };
}
```

### 5.2 `TeamBlueprint`（可复用 Orca 班底模板）

将高频协作阵容固化成模板（如「全栈研发小队」= 1 Tech Lead + 2 Developer(Worktree) + 1 Reviewer(只读) + 1 QA-CUA(Docker沙箱)）：
- 声明 `leadTeammateSlug`、`members[{ teammateSlug, label, count, overridePermission?, overrideNodeTags? }]`、`defaultBudgetCapUsd`、`defaultBatchWindowMs`、`collaborationRules`。
- 支持一键在 Orca 主视图拉起，或在 Workflow `orca_team` 节点通过 `teamBlueprintSlug` 直接引用。

---

## 6. 真人组织层：5 级 RBAC、三层可见性与多级预算

### 6.1 双形态零摩擦映射

| 模式 | 身份与认证 | 存储引擎 | 组织上下文 |
| --- | --- | --- | --- |
| **Solo 模式（单机零配置）** | 跳过登录，本机回环强制绑定单机访问 Token + Origin 校验（见方案 10） | SQLite (WAL) | 由 `identity-team` 自动注入本地固定上下文 `org_local` / `ws_default` / `usr_local (role: owner)`，不依赖 Better Auth 运行 |
| **Team 模式（团队控制面）** | Better Auth（核心 MIT 包）会话 + 邀请 + 角色（采用 `sso/scim` 等子包前须逐包核实许可证） | PostgreSQL | **模型映射**：`Organization` → Better Auth `organization`，`Workspace` → Better Auth `team`（组织内分组），5 级角色映射至静态/动态 access-control `statement` |

### 6.2 五级 RBAC 权限矩阵

| 能力 / 操作域 | `owner` | `admin` | `builder` | `operator` | `viewer` |
| --- | :---: | :---: | :---: | :---: | :---: |
| 组织账单、删除工作区、移交 Owner | ✅ | ❌ | ❌ | ❌ | ❌ |
| 成员管理与角色分配、审批组配置 | ✅ | ✅ | ❌ | ❌ | ❌ |
| Model Proxy 凭据配置、多级预算上限设置 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 注册/授权 `workspace-shared` 共享执行节点 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 注册本人 `personal` 私有执行节点 | ✅ | ✅ | ✅ | ✅ | ❌ |
| 编排与发布 Workspace 级 Teammate / TeamBlueprint / Workflow | ✅ | ✅ | ✅ | ❌ | ❌ |
| 晋升资产到 Org 公共库 / 审批上架团队插件市场 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 启动/停止会话、Orca 团队与已发布 Workflow | ✅ | ✅ | ✅ | ✅ | ❌ |
| 审批高危操作与 `human_gate`（受节点 `approverRoles` 进一步收敛） | ✅ | ✅ | 可被指定 | 可被指定 | ❌ |
| 接管运行中 Worker 对话 / 接管 CUA 沙箱键鼠（需持 Control Lease） | ✅ | ✅ | ✅ | ✅ | ❌ |
| 强制抢占他人的 Control Lease | ✅ | ✅ | ❌ | ❌ | ❌ |
| 只读围观会话流、Task Board、Workflow 拓扑、CUA 画面与审计日志 | ✅ | ✅ | ✅ | ✅ | ✅ |

### 6.3 资产三层可见性与晋升流

- **`personal`**：个人草稿与私有实验，仅本人可见可用。
- **`workspace`**：项目组内共享（Builder 以上可编辑，Operator 以上可运行）。
- **`org`**：跨项目组标准资产（如公司统一安全审查 Reviewer、标准发布流水线），仅 Admin/Owner 审批后晋升上架，其他工作区只读引用或 Fork。

### 6.4 多级 USD 预算熔断体系

按 [方案 07 第 5.2 节](./07-open-source-landscape-and-modular-services.md) 的跨服务权责划分：**预算策略归 `identity-team` 管理，实时预算计数器（`budget_counters`）与用量账本（`usage_ledger`）归 `model-gateway` 独占**，每次推理前在 `model-gateway` 单库事务内完成 4 层原子预留（任一层超限即拒绝新请求并发出 `budget.threshold.reached` 暂停 Run）：
1. **Organization 月度总预算**（硬上限 + 80% 预警）；
2. **Workspace 月度配额**；
3. **Member 个人日/月配额**；
4. **Run / Orca Team 单次预算上限（`budget_cap_usd`）**（防单个失控任务拖垮全队配额）。

---

## 7. 多人协同并发控制：Control Lease（操作租约）

多人团队围观同一个正在运行的 Orca Worker 或 CUA 沙箱桌面时，如果两位成员同时发消息或动鼠标必然混乱。引入轻量级 **Control Lease**：

- **资源标识**：`resource_key = "worker:<workerId>" | "cua:<cuaSessionId>" | "gate:<stepRunId>"`。
- **申请与续期**：用户点击「接管/发送」时自动向控制面申请租约（默认 TTL 120 秒，前端活跃输入时每 30 秒自动续期）。
- **互斥与提示**：已有持有人时，其他成员界面显示「正在由 @alice 接管控制（只读围观中）」，输入框锁定。
- **释放与抢占**：操作完成后点击「交还控制权」或关闭面板立即释放；超时自动释放；`admin` / `owner` 在紧急情况下可执行「强制接管」（写入审计日志并即时向原持有人推送失权提示）。

---

## 8. 补充数据表设计要点（Drizzle 双引擎兼容）

在总览架构表基础上，本方案明确以下关键持久化字段：
- **`teammates` / `team_blueprints`**：`id`, `org_id`, `workspace_id`, `slug`, `version`, `visibility`, `spec_json`, `created_by`, `published_at`。
- **`wf_dify_apps` / `wf_external_usage_executions`**：Dify 外部应用注册（`slug`, `dify_base_url`, `dify_mode`, `encrypted_api_key`, `input_schema_json`, `output_mapping_json`）与外部工作流执行汇总回流记录（`source_id`, `external_execution_id`, `status`, `tokens`, `cost_micros`）。
- **`workflows`**：`id`, `org_id`, `workspace_id`, `slug`, `version`, `driver ('dify_external' | 'rakko_native')`, `is_default`, `shadow_version`, `status ('draft' | 'published' | 'archived')`, `visibility`, `definition_json`, `created_by`。
- **`workflow_runs`**：`id`, `workflow_id`, `workflow_version`, `parent_run_id`, `replay_from_node_id`, `root_run_id`, `call_stack_depth`, `actor_user_id`, `status`, `inputs_json`, `definition_snapshot_json`, `budget_cap_usd`, `spent_usd`, `started_at`, `finished_at`。
- **`workflow_step_runs`**：`id`, `run_id`, `node_id`, `attempt`, `status`, `reused_from_step_id`, `input_json`, `output_json`, `error_json`, `cost_usd`, `started_at`, `finished_at`。
- **`control_leases`**：`resource_key (PK)`, `workspace_id`, `holder_user_id`, `acquired_at`, `expires_at`。
- **`budget_policies`**：`id`, `scope_kind ('org' | 'workspace' | 'user')`, `scope_id`, `period ('daily' | 'monthly')`, `limit_usd`, `alert_threshold_pct`。

---

## 9. 自动化契约测试矩阵（WT-01 ~ WT-11）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **WT-01** | `workflowDslRoundTrip.test.ts` | YAML ↔ JSON ↔ React Flow Graph 双向转换无损，逻辑字段与 `ui` 坐标互不污染；模板表达式阻断任意代码注入 |
| **WT-02** | `workflowGraphValidation.test.ts` | 无界环路被 `DAG_CYCLE_DETECTED` 拦截；带 `maxIterations` 的显式 `loop:` 边允许受控迭代 |
| **WT-03** | `workflowCheckpointResume.test.ts` | 模拟 Daemon 在第 2 步后崩溃重启或 `human_gate` 跨天审批通过，精准从断点续跑且绝不重跑第 1 步 |
| **WT-04** | `workflowReplayFromNode.test.ts` | 从第 3 步发起 Replay-from-Node，验证上游 1–2 步复用 Checkpoint（`$0` 成本）且下游完整重跑并记录 `parent_run_id` |
| **WT-05** | `workflowOrcaNestingGuard.test.ts` | Workflow → Orca → Workflow 超过 `maxCallDepth` 触发 `CALL_DEPTH_EXCEEDED`；子调用花费实时回流并在触顶时熔断冻结 |
| **WT-06** | `rbacMatrixEnforcement.test.ts` | 5 级角色覆盖全量 RPC 接口矩阵验证，确保 `viewer` 零写权限、`builder` 不可越权审批上架或改预算 |
| **WT-07** | `nodeOwnershipIsolation.test.ts` | 个人 `personal` 节点仅 `owner_user_id` 可调度；`workspace-shared` 节点允许同工作区成员调度 |
| **WT-08** | `controlLeaseMutex.test.ts` | 并发双人申请同一 Worker/CUA 租约仅一人成功；过期自动释放；Admin 强抢写入审计日志并驱逐原持有人 |
| **WT-09** | `budgetCircuitBreaker.test.ts` | 多级预算（Org/Workspace/User/Run）并发扣减无竞态超卖，触顶进入等待审批而非静默丢状态 |
| **WT-10** | `difyWorkflowAdapterContract.test.ts` | Dify Workflow/Chatflow SSE 流正确映射为规范事件、`file_id` 转传成功、App Key 零泄露、用量与耗时回流统一账本 |
| **WT-11** | `workflowShadowMigrationAndRejectBack.test.ts` | 同 `slug` 影子运行（`v1 dify` + `v2 native`）互不干扰；`human_gate` 打回上游节点返工保留工作区文件且单分支重跑恢复取消兄弟分支 |
