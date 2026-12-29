# 方案 1：Orca 多 Agent 协同引擎详细设计（L2 Technical Spec）

> **文档版本**：`v1.1` · **更新日期**：`2026-12-29` · **状态**：`Active` · **v1.1 修订（[ADR-0003](../adr/0003-stage-b-project-hub-orca-pi-first-and-loopforge.md)）**：Stage B1 先以 **Cindy 对齐版 Pi Orca** 落地（含 `interrupt_worker`、`hold_queued_message / release_queue_hold`、`switch_focus`、`set_worker_runtime`、`save_team` CRUD、`wait_for_batch`、`read_report`、`send_to_lead` + 兜底汇报 + 记忆只读），Task Board DAG / 多人 Control Lease / `run_workflow` 嵌套 / CUA Worker 延后至 B2/Stage D 按需追加  
> **所属服务**：`services/orca-coordinator` + `services/workspace-node`（Worktree）+ `packages/state-machines`  
> **上游总览**：[docs/architecture.md](../architecture.md)  
> **设计参考与演进**：吸收 `makecindy/cindy` 中 `cindy-orca` 经生产验证的星型协同与并发不变量，并在此基础上原生融合 **Task Board DAG 依赖解锁**、**人类介入操作租约（Control Lease）**、**Workflow 双向嵌套** 与 **CUA 沙箱 Worker**。

---

## 1. 核心定位与概念边界

在 `rakko-mates` 中，存在三种不同粒度的多步骤/多代理机制，必须从协议层与提示词层严格区分，严禁混用或互相冒充：

| 机制 | 本质 | 生命周期与可见性 | 适用场景 |
| --- | --- | --- | --- |
| **Native Subagent（引擎原生子代理）** | 单一 Harness 内部拉起的临时子任务（如 Pi/Claude 内部一次性工具调研） | 临时、无独立主会话、不建独立 Worktree、结果仅回传调用者 | 单 Worker 内部做快速并行读代码/搜索 |
| **Orca Worker（会话级协作伙伴）** | 独立的持久化 Session，拥有独立 Harness/模型/权限/Worktree 或 CUA 沙箱 | **UI 一等公民可见、用户可随时点入对话/插话/改队列、支持空闲回收与冷恢复** | 并行开发、独立代码审阅、端到端 CUA 验收、多引擎混搭攻坚 |
| **Workflow（确定性图编排）** | 版本化、带 Checkpoint 与审批门的声明式有向图 | 强契约、可复现、可断点续跑、可触发或被 Orca 调用 | 固定研发 SOP、发布流水线、多步合规审批 |

### 拓扑选择：受控两层星型（Lead ↔ Workers）+ 共享任务板（Task Board DAG）

- **通信星型化**：Lead 掌控拆解、建队、派单、合流与收口；Worker 只向所属 Lead 汇报（`send_to_lead`），**禁止 Worker 自主再建 Orca 子队**（防止无限递归、上下文发散与死锁）。
- **状态显式化**：通过团队级 **Task Board（DAG）** 把任务拆分、依赖关系、负责人与当前阶段结构化落库——人类与所有 Agent 都能直观看到全局进度，而不用翻几百行聊天记录猜“谁做完哪一步了”。

---

## 2. 宿主身份鉴权与安全边界（Host Authority）

多 Agent 系统最致命的漏洞是「信任模型自己传入的 ID」。Orca 内核强制执行 **4 条宿主权威铁律**：

1. **连接级身份绑定**：Control Plane 为每个加入 Team 的 Session 签发独立、不可伪造的短期 MCP Bearer Token（`mcp_binding_token`），并在服务端映射表中记录：
   ```typescript
   interface OrcaMcpCallerBinding {
     orgId: string;
     workspaceId: string;
     actorUserId: string;
     teamId: string;
     sessionId: string;
     orcaRole: 'lead' | 'worker';
     workerId?: string;        // 仅 orcaRole === 'worker' 时存在
     executionNodeId: string;
   }
   ```
2. **禁止跨队/冒充调用**：
   - Lead 调用任何 `rakko_orca_lead` 工具时，宿主从 Token 取出 `teamId` 与 `leadSessionId`，再通过 `resolveWorkerRef(teamId, ref)`（支持 `workerId`、`label` 或 `workerSessionId`）解析目标，绝不接受其他队伍或非活跃成员。
   - Worker 调用 `rakko_orca_worker` 工具时，即使模型在参数里瞎填 `worker_id`，宿主也以 Token 绑定的 `workerId` 与 `leadSessionId` 为唯一真源（若参数携带不匹配的 `worker_id`，直接返回 `FORBIDDEN` 拒绝）。
3. **Worker 长期记忆强制只读**：MCP 网关在路由 `memory_write` / `memory_delete` / `memory_consolidate` 时检查 `callerBinding.orcaRole === 'worker'`，直接返回 `MEMORY_WRITE_FORBIDDEN_FOR_WORKER`，引导 Worker 将长期结论回传 Lead 裁决。
4. **私有执行节点隔离**：创建 Worker 指定 `execution_node_id` 时，必须校验目标节点的 `ownership`：若为 `personal`，则仅 `node.ownerUserId === callerBinding.actorUserId` 允许调度，防止团队成员越权占用他人本机。

---

## 3. 双侧 MCP 工具完整规范与回执契约

Orca 不把协作能力写死在任何单一模型或 CLI 里，而是通过标准 **Local / Control-Plane MCP Bridge** 动态挂载给所有 Harness（`pi` / `claude-code` / `codex` / `acp` / `cua-external`）。

### 3.1 Lead 侧 MCP Server：`rakko_orca_lead`

#### A. 队伍与模板管理
| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `start_team` | `title`, `blueprint_slug?`, `default_permission_mode?` | `team_id`, `lead_session_id`, `status`, `workers[]` | 将当前会话升级为 Orca Lead 并建队；若指定模板则批量预建成员 |
| `end_team` | `archive_workers?: boolean`, `diff_disposition?: 'merge' \| 'keep_branch' \| 'discard'` | `team_id`, `status: 'ended'`, `archived_worker_ids[]`, `blocked_workers[]` | 结束队伍；若存在未合并 Diff 或运行中 Worker 且未确认处置，返回 `blocked_workers` 拒绝静默关闭 |
| `team_blueprints_list` | `scope?: 'personal' \| 'workspace' \| 'org'` | `blueprints[{ slug, name, roles[], budget_cap_usd }]` | 查询可复用的 AI 团队班底模板 |
| `list_available_routes` | `include_nodes?: boolean` | `model_groups[]`, `harnesses[]`, `available_nodes[]` | 查询当前可用的语义模型组（如 `expert` / `fast-coder`）、引擎与执行节点 |

#### B. 成员生命周期管理
| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `create_workers` | `workers: [{ role, label?, teammate_slug?, harness?, model_group?, model?, permission_mode?, worktree_mode?, execution_node_id?, initial_task?, task_node_id? }]` | `created[{ worker_id, session_id, label, role, status, worktree_branch?, dispatch_epoch? }]`, `failed[]` | 批量创建 Worker；若提供 `initial_task` 则创建就绪后自动发出首轮派单（只建成员不传 `initial_task` 不算派出） |
| `list_workers` | `include_archived?: boolean` | `workers[{ worker_id, session_id, label, role, status, active_dispatch_epoch, pending_queue_count, worktree_branch?, diff_stat?, human_intervened_at? }]` | 获取队伍实时花名册与待办队列概况（用于确认映射，不用于高频轮询） |
| `update_worker` | `worker_ref`, `label?`, `role?`, `model_group?`, `harness?`, `permission_mode?` | `worker_id`, `updated_fields[]`, `handover_triggered: boolean` | 调整 Worker 配置；若切换 Harness 自动触发 Handover |
| `idle_worker` | `worker_ref`, `reason?` | `worker_id`, `stopped_epoch`, `runtime_released: boolean` | 停止 Worker 当前轮次并置为 `idle`（远端节点标明未释放槽位，释放须走 `archive_worker`） |
| `archive_worker` | `worker_ref`, `diff_disposition?: 'merge' \| 'keep_branch' \| 'discard'` | `worker_id`, `status: 'archived'`, `worktree_action`, `remote_stop_confirmed` | 校验停机与 Diff 处置后安全归档 Worker |

#### C. 共享任务板（Task Board DAG）
| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `board_create_tasks` | `tasks: [{ temp_key?, title, description?, depends_on?: string[], priority? }]` | `created[{ task_id, temp_key?, status: 'ready' \| 'pending', depends_on[] }]` | 批量建任务卡并支持批内 `temp_key` 互相引用；内置 Kahn 环检测，成环整批回滚拒绝 |
| `board_list_tasks` | `status_filter?: TaskNodeStatus[]` | `tasks[{ task_id, title, status, assigned_worker_id, depends_on[], priority }]` | 查看全队任务板与依赖拓扑 |
| `board_update_task` | `task_id`, `status?`, `assigned_worker_id?`, `title?`, `description?` | `task`, `unlocked_task_ids[]` | 更新状态；当变为 `done` 时在事务内自动将满足条件的下游 `pending` 任务解锁为 `ready` |

#### D. 派单、合批等待、历史读取与嵌套 Workflow
| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `send_to_worker` | `worker_ref`, `message`, `delivery?: 'queue' \| 'steer'`, `task_id?`, `batch_id?`, `images?` | `worker_id`, `target_session_id`, `dispatched`, `queued`, `dispatch_epoch`, `queued_message_id`, `wake_kind: 'immediate' \| 'queued' \| 'steered'`, `effective_at?: 'immediate' \| 'after_tool_calls'`, `steer_fallback_reason?` | 核心派单入口：空闲立即派发；忙时默认持久化入队；显式 `steer` 插话在 Pi 中于当前轮工具调用结束后、下次 LLM 调用前生效（`effective_at: 'after_tool_calls'`，不强行打断正在跑的工具；如需立刻中止应先 `idle_worker`）；若引擎不支持则降级排队并带 `steer_fallback_reason` |
| `wait_for_batch` | `batch_id`, `timeout_sec?: number` | `batch_id`, `registered: true`, `expected_worker_ids[]` | **非阻塞屏障注册**（不是同步 sleep！）：告知宿主“待 `batch_id` 下所有活跃派单汇报到齐或超时后，再一次性合批唤醒我”，Lead 即可立刻结束本轮释放上下文 |
| `read_report` | `report_id`, `offset?` | `report_id`, `worker_id`, `dispatch_epoch`, `content`, `has_more`, `next_offset` | 分段读取超长 Worker 回报或测试日志产物 |
| `read_worker_history` | `worker_ref`, `from_seq?`, `limit?` | `events[]`, `next_seq`, `has_more` | 仅用于排障或接管核查，严禁用于常规轮询 |
| `run_workflow` | `workflow_slug`, `inputs`, `budget_cap_usd?` | `workflow_run_id`, `status`, `call_stack_depth` | 从 Orca 内部触发已发布 Workflow（受 `max_call_depth` 与预算护栏约束） |

#### E. 队列原子操作（Lead 管理 Worker 队列 + 自队列）
| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `get_worker_queue_status` | `worker_ref` | `worker_id`, `is_working`, `queue_paused`, `messages[{ queued_message_id, position, delivery, status, preview, created_at }]` | 查看某 Worker 的实时排队列表 |
| `update_queued_message` | `worker_ref`, `queued_message_id`, `message` | `queued_message_id`, `updated: true` | 原地改写未出队指令；已出队返回 `ALREADY_DISPATCHED` |
| `merge_queued_messages` | `worker_ref`, `queued_message_ids[]`, `message` | `merged_message_id`, `replaced_ids[]` | 原子合并多条排队指令并保留最早位置；并发变动返回 `QUEUE_CHANGED` |
| `cancel_queued_message` | `worker_ref`, `queued_message_id` | `queued_message_id`, `cancelled: true` | 撤回未出队指令 |
| `move_queued_message` | `worker_ref`, `queued_message_id`, `position` | `queued_message_id`, `new_position` | 调整排队顺序（如将 `steer` 降级项提到 `position: 0`） |
| `steer_queued_message` | `worker_ref?`, `queued_message_id` | `queued_message_id`, `steered: true`, `content?` | 传 `worker_ref` 时将 Worker 队列项插话进其当前轮次；**省略 `worker_ref` 时把 Lead 自身队列里 `(Queue note)` 提示的后续汇报直接拉入当前轮次读取** |

---

### 3.2 Worker 侧 MCP Server：`rakko_orca_worker`

| 工具名 | 核心入参 | 核心回执字段 | 说明 |
| --- | --- | --- | --- |
| `send_to_lead` | `message`, `task_id?`, `status_hint?: 'in_review' \| 'blocked' \| 'info'`, `delivery?: 'queue' \| 'steer'`, `silent?: boolean`, `artifacts?` | `lead_session_id`, `dispatch_epoch`, `report_fulfilled: true`, `queued`, `queued_message_id`, `other_queued_reports[]` | 向所属 Lead 汇报结果/阻塞；若 Lead 忙则入队并返回 `other_queued_reports` 供自整理 |
| `board_report_progress` | `task_id`, `summary`, `percent?` | `task_id`, `recorded: true` | 更新任务板实时进展（不唤醒 Lead、不替代最终 `send_to_lead`） |
| `read_lead_history` | `from_seq?`, `before_ms?`, `limit?` | `events[]`, `has_more` | 只读回溯 Lead 对话历史（严格限定所属 Lead，**绝不唤醒 Lead**） |
| `get_lead_queue_status` | *(无，宿主从 Token 识别)* | `my_queued_reports[{ queued_message_id, preview, created_at }]` | 查看自己仍在 Lead 队列中未被读取的汇报 |
| `update_queued_report` | `queued_message_id`, `message` | `queued_message_id`, `updated: true` | 原地修改自己尚未被 Lead 读取的排队汇报 |
| `merge_queued_reports` | `queued_message_ids[]`, `message` | `merged_message_id`, `replaced_ids[]` | 将多条未读排队汇报合并成一条整洁结论 |
| `cancel_queued_report` | `queued_message_id` | `queued_message_id`, `cancelled: true` | 撤回过时的未读排队汇报 |

---

## 4. 系统提示词契约与消息前缀协议

借鉴 Cindy `orca-bridge-prompt.ts` 的经验：**提示词与宿主回执是同一份契约**，必须由自动化测试互相钉死。

### 4.1 标准消息封套格式（宿主注入，模型不可伪造）

1. **Lead → Worker**：
   ```text
   [From Orca Lead | dispatch_epoch=3 | task_id=tsk_01J...]
   <指令正文>

   (Queue note: 1 more Lead message queued behind this turn: que_01J... Call steer_queued_message if it may supersede this order.)
   ```
2. **Worker → Lead（单条或合批）**：
   ```text
   [From Orca Worker developer (label: dev-auth) | worker_id=wrk_01J... | dispatch_epoch=3 | task_id=tsk_01J...]
   <汇报正文>
   [Worktree Diff: branch=rakko/auth/dev-auth (+142/-28 across 4 files)]
   ```
3. **宿主遗忘兜底汇报**：
   ```text
   [Host Fallback Report from Orca Worker developer (dev-auth) | dispatch_epoch=3]
   Worker finished its turn without calling send_to_lead. Captured tail output:
   <CapturedTextBuffer 末尾摘要>
   ```
4. **人类介入同步提示（发给 Lead）**：
   ```text
   [Human Intervention Notice | worker=dev-auth (wrk_01J...)]
   User (alice) directly sent an instruction to dev-auth at 20:15:32:
   "先不要改旧版 JWT 签名字段，保持向后兼容。"
   ```

### 4.2 Lead & Worker 核心行为提示词铁律

- **Lead 铁律**：
  1. 绝不轮询 `list_workers` / `read_worker_history` 等待结果；派完单（可选注册 `wait_for_batch`）立刻结束当前轮次，由宿主自动唤醒。
  2. 只建 Worker 不算派活；明确派单必须拿到 `dispatched: true` 或 `queued: true`。
  3. 遇到 `steer_fallback_reason` 时，按需用 `move_queued_message(position=0)` 提权，避免高优纠正被堵在队尾。
  4. 收到带 `(Queue note)` 的汇报先评估是否需要拉取同批后续汇报，再决定下一步动作。
  5. 优先通过 `board_create_tasks` 维护 DAG 依赖，收到 Worker 汇报审阅 Diff 无误后调用 `board_update_task(done)` 触发下游自动解锁。
- **Worker 铁律**：
  1. 每次派单完成或阻塞**必须**调用 `send_to_lead`（只发进度不发废话，常规一次性汇报）。
  2. 若 `send_to_lead` 返回 `other_queued_reports` 非空或发现旧汇报过时，用 `update/merge/cancel_queued_report` 整理队列，绝不发“请忽略上一条”的垃圾消息。
  3. 默认**不自动 `git commit` / `git merge` / `git push`**，保留干净工作区 Diff 供 Lead 与人类审阅（除非指令明确要求）。
  4. 严禁尝试创建 Orca Worker 或把原生 Subagent 指向 Lead；若使用原生 Subagent，须由自己汇总后统一汇报。

---

## 5. 核心状态机与并发调度算法

### 5.1 Dispatch Epoch Fencing（派单代次隔离）与终态分离

```mermaid
stateDiagram-v2
    [*] --> created
    created --> idle: 初始化Worktree/沙箱与Session就绪
    idle --> running: acceptDispatch (epoch += 1, reportFulfilled = false)
    error --> running: acceptDispatch (epoch += 1, 重派清除旧错误)
    hibernated --> running: 冷恢复 + acceptDispatch (epoch += 1)
    running --> running: steer 插话 (保持同 epoch) / send_to_lead (仅置 reportFulfilled = true)
    running --> idle: turn_end(completed / stopped_by_user) [校验 epoch 匹配]
    running --> error: turn_end(failed) [校验 epoch 匹配]
    idle --> hibernated: IdleReleaseWatcher 超时释放句柄 (无排队/无待答提问)
    error --> hibernated: IdleReleaseWatcher 超时释放句柄 (UI 保留 error 标记)
    idle --> archived: archive_worker (核验远端停机 + Diff处置)
    hibernated --> archived: archive_worker
    error --> archived: archive_worker
```

- **代次防污染规则**：任何 `send_to_lead`、`turn_end`、异步错误回调都携带触发时的 `dispatch_epoch`。只要 `event.epoch !== worker.active_dispatch_epoch`，立即丢弃并记审计日志，绝不允许迟到旧回执覆盖新轮次。
- **遗忘汇报兜底（`CapturedTextBuffer`）**：
  - 宿主在 Worker 运行期间维护环形/尾部文本缓冲（上限 64KB，超限保留最新尾部并注意 UTF-16 代理对安全切片）。
  - `turn_end` 到达时若 `!reportFulfilled && outcome !== 'stopped_by_user'`，自动触发兜底投递给 Lead，并结清 `reportFulfilled = true`。
  - 用户点击「手动停止」产生 `outcome = 'stopped_by_user'`，绝不自动向 Lead 兜底乱汇报。

### 5.2 多 Worker 并发回报收敛算法（双模式：窗口合批 + Barrier 屏障）

想象 4 个 Worker 在 2 秒内先后完成汇报给 Lead：

```text
Worker 1 汇报 (t=0.0s) ──┐
Worker 2 汇报 (t=0.4s) ──┼──► 持久化入 orca_message_queue (direction='worker_to_lead')
Worker 3 汇报 (t=1.1s) ──┘
                                      │
          ┌───────────────────────────┴───────────────────────────┐
          ▼                                                       ▼
  [模式 A：默认合批窗口]                                 [模式 B：已注册 wait_for_batch]
  - Lead 正在忙：全部静默持久化入队，等 Lead turn_end     - 检查该 batch_id 下所有活跃派单：
    后再把队内 pending 汇报打包成单轮唤醒                   · 全部已结清 (done/error/reported) → 立即合批唤醒
  - Lead 空闲：开启短防抖窗口 (默认 1500ms，上限 4000ms)，  · 仍有在途 Worker → 继续暂存队列，不提前打扰 Lead
    把同一波次先后抵达的汇报合并为 1 个结构化合批轮次       · 达到 timeout_sec 或某成员发高优 blocker (delivery='steer')
    唤醒 Lead（大幅节省 Lead Token 并减少重复决策！）         → 提前唤醒并标注“部分到达/仍在进行中的成员清单”
```

- **静默汇报（`silent: true`）**：依然按规则投递给 Lead 处理，但不触发 Web UI 桌面通知或未读强提醒红点。
- **Queue Note 注入**：无论单条还是合批投递给 Lead 或 Worker，若出队后该目标的 `orca_message_queue` 中仍有剩余 `pending` 项（例如被 `paused` 或后到项），在消息末尾自动追加 `(Queue note: ...)` 列出 `queued_message_id` 与 60 字摘要。

### 5.3 空闲回收（Idle Release）与冷恢复策略

为防止长驻 10 个 Worker 把本机内存/子进程句柄打爆，`IdleReleaseWatcher` 周期扫描符合条件的 Worker：
- **默认闲置阈值**：30 分钟（用户配置 `0` 表示关闭回收）。
- **禁止释放条件（任一满足即跳过）**：
  1. `status === 'running'`（回合未结）；
  2. 该 Worker 仍有未出队的 `orca_message_queue` 项；
  3. 存在未回复的阻塞审批卡或待答提问（有待答提问时宽限期自动延长至 2 小时）；
  4. 持有活跃的人类 `Control Lease`（真人正在操作该 Worker 或 CUA 桌面）；
  5. 底层 Harness 不支持可恢复会话标识（不可恢复实例不静默释放）。
- **释放动作**：优雅关闭子进程（`dispose('idle-release')`），保留 SQLite 全量事件、Git Worktree 磁盘目录与分支状态；若原态为 `error`，UI 仍清晰标注上次执行失败。下次派单到达时，`OrcaDispatcher` 自动拉起 Harness 并带 `resumeNativeSessionId` 冷恢复。

---

## 6. 共享任务板（Task Board DAG）调度细节

1. **数据结构**：`orca_task_nodes` + `orca_task_edges(team_id, task_id, depends_on_task_id)`。
2. **创建校验**：
   - 支持 Lead 一次调用 `board_create_tasks` 建整棵 DAG（如 `T1`, `T2`, `T3(depends: [T1, T2])`）；
   - 宿主在单个事务内执行 Kahn 拓扑排序检测，发现自环或任意长度环路直接回滚并返回 `DAG_CYCLE_DETECTED`；
   - 无前置依赖或所有前置依赖已 `done` 的任务初始为 `ready`，其余为 `pending`。
3. **自动解锁与通知**：
   - 当某任务变为 `done` 时，事务内扫描所有依赖它的 `pending` 下游节点；若其全部前置均已 `done`，原子更新为 `ready` 并返回 `unlocked_task_ids[]`；
   - 同时通过 WebSocket `stream.event(topic='orca.board.updated')` 实时推送给 Web UI 看板与 DAG 拓扑图；
   - 若任务卡状态由人类在 Web UI 上直接修改（如人工验收通过点击 Done），宿主自动向 Lead 注入一条系统事件通知新解锁的 `ready` 任务，驱动 Lead 安排下一波并行 Worker！

---

## 7. 角色化 Git Worktree 隔离、Diff 审阅与合流生命周期

### 7.1 三种工作区隔离模式（按角色默认推荐）

| 模式 | 适用角色 | 物理隔离方式 | 并发安全 |
| --- | --- | --- | --- |
| `isolated_worktree` | `developer` / `refactorer` / `test-writer` | 基于主仓库当前 `HEAD`（或指定基线分支）自动创建独立 Git Worktree + 独立分支 `rakko/<teamShort>/<label>-<id4>` | **多 Worker 并发改代码完全零冲突** |
| `shared_root` | `reviewer` / `researcher` / `architect` | 直接挂载主仓库目录，默认配合 `permission_mode: 'read-only'` | 多只读 Worker 共享读盘、零磁盘拷贝开销 |
| `cua_sandbox` | `qa-cua` / `operator` | 拉起独立 Docker 桌面沙箱或 Browser CDP 上下文（详见方案 4） | **多 CUA Worker 真并行不抢鼠标** |

### 7.2 Worktree 生命周期与合并流

1. **创建**：`git worktree add -b <branch> <worktreeRoot>/<teamId>/<workerLabel> <baseRef>`；同时将项目级记忆归并指向主仓库根（确保 Worktree 内 Worker 读到与 Lead 一致的项目记忆）。
2. **实时 Diff 观测**：Worker 每次 `turn_end` 或前端轮询/订阅时，执行节点通过 `git status --porcelain` + `git diff --numstat` 采集变更统计推送至 Worker 卡片与编程工作区视图。
3. **审阅与合流（4 种显式收口策略）**：
   - **`merge`（合并回目标分支）**：自动暂存/按规范提交（或 squash）到目标分支；若遇合并冲突，**不强行破坏工作区**，而是返回冲突文件清单，交由 Lead 派专门的整合 Worker 或人类在 Diff 视图解决。
   - **`create_pr`（推送分支并提 PR）**：保持主分支干净，适合团队协作评审。
   - **`keep_branch`（保留分支、移除 Worktree 目录）**：释放磁盘与目录但保留 Git 分支备查。
   - **`discard`（显式放弃改动并清理 Worktree + 分支）**：仅在用户或授权策略明确确认后执行。
4. **归档安全守卫**：若 Worker 关联的 Worktree 存在未提交改动或未合并提交，`archive_worker` 在未显式传入 `diff_disposition` 时必须硬拒绝，防止静默丢代码。

---

## 8. 人类透明介入与操作租约（Human-in-the-Loop & Control Lease）

1. **直接与任意 Worker 对话/改队列**：
   - 用户可在 Web UI 点击任意 Worker 面板直接发消息、点击 `Steer` 插话、点击「暂停队列」暂停后续 Lead 派单出队、或直接编辑/删除排队指令。
2. **避免人类与 Lead 指令打架**：
   - 只要人类直接向 Worker 发送消息、手动停止或修改其队列，宿主立刻在 `orca_workers.human_intervened_at` 记时间戳，并将精简摘要写入该 Worker 的干预记录；
   - 在下一次 Lead 被唤醒（或 Lead 下一次试图给该 Worker 派单时），宿主附带 `[Human Intervention Notice]` 同步给 Lead，确保 Lead 尊重人类最新指示而不是强行覆盖。
3. **多人团队下的 Control Lease**：
   - 团队模式多人围观同一 Orca 队伍时，用户向某 Worker 发起主动接管/输入会自动申请一个短租约（如 2 分钟活跃自动续期，支持主动释放或管理员抢占），避免两位同事同时指挥同一个 Worker。

---

## 9. 自动化契约测试矩阵（必须随实现同步落地）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **CT-01** | `orcaCallerAuthority.test.ts` | Lead 越权操作他队 Worker 被拒；Worker 冒充他人 `worker_id` 被拒；私有节点被他人调度被拒 |
| **CT-02** | `orcaPromptReceiptContract.test.ts` | Lead/Worker 提示词中提及的每个工具名、回执字段、错误码与真实 MCP Schema 100% 一致 |
| **CT-03** | `orcaDispatchEpochFencing.test.ts` | 迟到的旧轮次 `turn_end(failed)` 或延迟汇报绝不覆盖新 `dispatch_epoch` 的 `running` 状态 |
| **CT-04** | `orcaFallbackReport.test.ts` | Worker 忘调 `send_to_lead` 时宿主自动捕获尾部输出兜底转交；手动停止时绝不触发兜底 |
| **CT-05** | `orcaQueueAtomicity.test.ts` | `update/merge/cancel/move` 事务原子性；已出队返回 `ALREADY_DISPATCHED`；并发变动返回 `QUEUE_CHANGED` |
| **CT-06** | `orcaReportBatchingAndBarrier.test.ts` | 4 个 Worker 并发汇报在窗口内合批为 1 轮唤醒；`wait_for_batch` 齐后唤醒与超时降级；`Queue note` 准确生成 |
| **CT-07** | `orcaTaskBoardDag.test.ts` | 环路拒绝；多前置任务全部 `done` 时事务内精确解锁下游 `pending → ready`；UI 人工改状态触发 Lead 通知 |
| **CT-08** | `orcaWorktreeLifecycle.git.test.ts` | 真实 Git 仓并发创建 2 个 Worktree 修改同文件互不干扰；未合并 Diff 归档被守卫拦截；合并与清理无残留 |
| **CT-09** | `orcaHumanInterventionSync.test.ts` | 人类直接干预 Worker 后，Lead 收到 `[Human Intervention Notice]` 且多人并发接管受 Control Lease 互斥 |
| **CT-10** | `orcaWorkerMemoryReadOnly.test.ts` | Worker 可读主仓库归并记忆，但任何 `memory_write/delete/consolidate` 均返回 `MEMORY_WRITE_FORBIDDEN_FOR_WORKER` |
