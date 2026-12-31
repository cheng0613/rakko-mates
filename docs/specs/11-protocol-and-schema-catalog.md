# 方案 11：统一协议、服务端口与分服务 Schema 目录（L2 Engineering Catalog）

> **文档版本**：`v1.9` · **更新日期**：`2026-12-31` · **状态**：`Active` · **v1.9 修订**：对齐 Stage B3 落地的 `services/cua-sandbox`（23 个标准错误码补齐 `STALE_SNAPSHOT` 409 / `HUMAN_TAKEOVER_REQUIRED` 428，分服务表补齐 `cua_takeovers`）  
> **对应实现包**：`packages/contracts` + `packages/service-kit` + 各 `services/*/src/db`  
> **定位**：M0 编码落地的**唯一工程契约目录**，汇集全系统 ID 规范、错误码、WS 帧、9 大服务 Port、领域事件主题表与分服务数据库归属清单。

---

## 1. 标识符、公共信封与错误码目录

### 1.1 时间有序前缀 ID（ULID 兼容，全库统一文本主键）

| 前缀 | 实体 | 前缀 | 实体 | 前缀 | 实体 |
| --- | --- | --- | --- | --- | --- |
| `org_` | Organization | `ses_` | Session | `wf_` | Workflow 定义 |
| `ws_` | Workspace | `ev_` | SessionEvent | `wfr_` | WorkflowRun |
| `usr_` | User | `hnd_` | SessionHandover | `wfs_` | WorkflowStepRun |
| `nod_` | Execution Node | `tm_` | OrcaTeam | `cus_` | CuaSession |
| `prj_` | Project | `wrk_` | OrcaWorker | `ctk_` | CuaTakeover |
| `wt_` | Git Worktree | `dsp_` | OrcaDispatch | `app_` | HostedApp |
| `tmt_` | Teammate | `tsk_` | TaskNode | `rel_` | HostedAppRelease |
| `bp_` | TeamBlueprint | `que_` | OrcaQueueItem | `ins_` | HostedAppInstall |
| `kb_` | KnowledgeBase | `doc_` | KB Document | `shr_` | HostedAppShareLink |
| `apr_` | Approval | `qst_` | AsyncQuestion | `sch_` | Schedule |
| `squ_` | SessionQueuedTurn | `chk_` | SessionCheckpoint | `sag_` | Saga Instance |
| `mem_` | MemoryEntry | `skl_` | WorkspaceSkill | `mcp_` | ExternalMcpServer |
| `ast_` | ProjectAsset | `ctx_` | ProjectContextEntry | `rpt_` | OrcaReport |
| `stm_` | OrcaSavedTeam | `wik_` | WikiPage | `wlg_` | WikiLogEntry |
| `wrv_` | WikiRevision | `csn_` | ContextSnapshot | `kvl_` | KnowledgeVault |

### 1.2 统一调用上下文（`RequestContext`）

所有服务间 RPC 必传（Solo 进程内透传，微服务走内部签名 HTTP 头）：
```typescript
export interface RequestContext {
  traceId: string;
  orgId: string;
  workspaceId: string;
  actorUserId: string;
  actorRole: 'owner' | 'admin' | 'builder' | 'operator' | 'viewer';
  idempotencyKey?: string;
  channelOrigin?: { channel: string; externalUserId: string; verified: boolean };
  callContext?: {
    rootRunId: string;
    callStackDepth: number;
    maxCallDepth: number;
    budgetCapUsd?: number;
  };
}
```

### 1.3 标准错误码目录（`RakkoErrorCode`）

| 错误码 | HTTP | 可重试 | 语义与处理约定 |
| --- | :---: | :---: | --- |
| `INVALID_PARAMS` | 400 | ❌ | Zod Schema 校验失败，附字段详情 |
| `UNAUTHORIZED` | 401 | ❌ | Token 缺失、失效或签名错误 |
| `FORBIDDEN` | 403 | ❌ | RBAC 越权、跨队操作、越权访问私有节点或 Origin 校验失败 |
| `NOT_FOUND` | 404 | ❌ | 实体不存在或不在当前 Workspace 作用域内 |
| `ALREADY_EXISTS` | 409 | ❌ | 同名/同版本不可变资源冲突 |
| `CONFLICT` | 409 | 条件 | 业务状态冲突（如 Control Lease 被他人持有、存在未合并 Diff） |
| `ALREADY_DISPATCHED` | 409 | ❌ | 队列项已出队执行，无法原地编辑/取消，应改走 `steer` 或新派单 |
| `QUEUE_CHANGED` | 409 | ✅ | 并发合并队列乐观锁失败，需重读队列后重试 |
| `STALE_DISPATCH_EPOCH` | 409 | ❌ | 迟到旧代次回执或终态事件，宿主静默丢弃 |
| `WORKER_NOT_READY` | 409 | ✅ | Worker 正在运行或尚在初始化，需改为入队或稍后重试 |
| `DAG_CYCLE_DETECTED` | 422 | ❌ | Task Board 或 Workflow 图存在非法环路 |
| `INVALID_STATE_TRANSITION` | 422 | ❌ | 违反纯状态机迁移表 |
| `CALL_DEPTH_EXCEEDED` | 429 | ❌ | Workflow ↔ Orca 嵌套超 `maxCallDepth`，触发熔断 |
| `BUDGET_CAP_EXCEEDED` | 402 | ❌ | 四级预算或单次 Run 配额触顶，冻结等待审批追加 |
| `SHARE_QUOTA_EXCEEDED` | 402 | ❌ | 独立分享 URL 达到 `quota_usd`，暂停 AI（静态页仍可用） |
| `PERMISSION_REAPPROVAL_REQUIRED` | 412 | ❌ | 插件升级扩大权限，需用户/Admin 二次确认 |
| `MEMORY_WRITE_FORBIDDEN_FOR_WORKER` | 403 | ❌ | Orca Worker 尝试修改长期记忆被硬拦截 |
| `MCP_SCHEMA_DRIFTED` | 412 | ❌ | 外部 MCP 工具描述指纹变更，冻结待复审防投毒 |
| `STALE_SNAPSHOT` | 409 | ✅ | CUA 画面已变动或人工接管后携带过时 `snapshot_id`，需重新 `cua_observe` |
| `HUMAN_TAKEOVER_REQUIRED` | 428 | ✅ | CUA 触发人工接管（CAPTCHA/2FA/敏感确认）或连续卡死 7 步挂起，待人工交还 |
| `NODE_OFFLINE` | 503 | ✅ | 目标 Execution Node 离线或 SSH 不可达 |
| `RATE_LIMITED` | 429 | ✅ | 触发 RPM/TPM 限频，附 `retryAfterMs` |
| `INTERNAL_ERROR` | 500 | 条件 | 内部未预期错误（已自动脱敏，附 `traceId`） |

---

## 2. 客户端 WebSocket 帧协议（`apps/web` ↔ `api-gateway / solo-daemon`）

单一加密连接 `/ws`（Solo 校验 `Host` + `Origin` + `local_access_token`；Team 校验会话 Cookie / JWT）：

```typescript
// Client -> Server
type ClientWsFrame =
  | { type: 'rpc.req'; id: string; method: string; params?: unknown; idempotencyKey?: string }
  | { type: 'stream.subscribe'; subscriptionId: string; channel:
      | { kind: 'session'; sessionId: string; afterSeq: number }
      | { kind: 'orca_team'; teamId: string }
      | { kind: 'workflow_run'; runId: string }
      | { kind: 'cua_session'; cuaSessionId: string }
      | { kind: 'workspace_inbox' } }
  | { type: 'stream.unsubscribe'; subscriptionId: string }
  | { type: 'pty.open'; ptyId: string; nodeId: string; cwd: string; cols: number; rows: number }
  | { type: 'pty.data'; ptyId: string; dataBase64: string }
  | { type: 'pty.resize'; ptyId: string; cols: number; rows: number }
  | { type: 'pty.close'; ptyId: string }
  | { type: 'cua.novnc.attach'; cuaSessionId: string; leaseToken: string }
  | { type: 'cua.novnc.data'; cuaSessionId: string; payloadBase64: string }
  | { type: 'cua.novnc.detach'; cuaSessionId: string }
  | { type: 'ping'; ts: number };

// Server -> Client
type ServerWsFrame =
  | { type: 'rpc.res'; id: string; ok: true; result: unknown }
  | { type: 'rpc.res'; id: string; ok: false; error: { code: RakkoErrorCode; message: string; details?: unknown } }
  | { type: 'stream.event'; subscriptionId: string; topic: string; seq?: number; data: unknown }
  | { type: 'pty.data'; ptyId: string; dataBase64: string }
  | { type: 'pty.exit'; ptyId: string; exitCode: number }
  | { type: 'cua.novnc.data'; cuaSessionId: string; payloadBase64: string }
  | { type: 'pong'; ts: number };
```

---

## 3. 九大自治服务 `ServicePort` 清单（`packages/contracts/src/ports/`）

每个服务仅通过对应 Port 暴露同步命令，零跨服务代码导入：

| Port 接口 | 所属服务 | 核心同步方法 |
| --- | --- | --- |
| **`IdentityTeamPort`** | `identity-team` | `resolveContext`, `checkPermission`, `checkNodeAccess`, `upsert/list/search/get/deleteTeammate`, `bind/list/unbindProjectTeammate`, `upsert/list/get/deleteTeamBlueprint`, `acquireControlLease`, `renewControlLease`, `releaseControlLease`, `forceTakeoverLease`, `setBudgetPolicy`, `appendAuditLog` |
| **`ModelGatewayPort`** | `model-gateway` | `issueSessionToken`, `revokeSessionToken`, `registerRunBudget`, `getBudgetStatus`, `listRoutes`, `createProviderShare`, `revokeProviderShare`, `listReceivedShares`, `complete`, `stream`, `recordPassthroughUsage`, `queryUsageLedger` |
| **`KnowledgeMemoryPort`** | `knowledge-memory` | `getPromptMemoryIndex`, `memoryList/Read/Search/Write/Delete/Consolidate`, `assetPut/Get/List/Delete`, `contextArchive/List/Search`, `kbCreate/List/UploadDoc/ListDocs/DeleteDoc/Search`, `wikiEnsureIndex/List/Read/Write/Delete/Search/Log/Lint/GetPromptIndex/ExportToDir/IngestRaw/SearchAcrossProjects/ReadCrossProject/ArchiveProject/History/ReadVersion/Diff/Revert/GetGraphSnapshot/GetNeighbors`, `vaultList/Create/Update/Delete/InboxSummary`, `contextSnapshotCreate/List/Get/Diff`, `projectContextLocate`, `listSkills`, `loadSkill`, `saveWorkspaceSkill`, `deleteWorkspaceSkill`, `setProjectTrust`, `listTrustedProjects`, `mcpRegister/ListServers/DeleteServer/SyncTools/ListTools/DescribeTool/CallTool/ApproveDrift`, `scheduleUpsert/List/Delete/Toggle/ListRuns/TriggerManual/TriggerWebhook` |
| **`WorkspaceNodePort`** | `workspace-node` | `createPairing`, `registerNode`, `discoverLanPeers`, `listNodes`, `revokeNode`, `createShareGrant`, `revokeShareGrant`, `resolveDelegatedRoute`, `upsertProject`, `listProjects`, `getDriverCapabilities`, `prepareWorkspaceRun`, `createWorktree`, `getWorktreeDiff`, `mergeWorktree`, `removeWorktree`, `createWorkspaceSnapshot`, `restoreWorkspaceSnapshot`, `openPty`, `checkRemoteProcessAlive` |
| **`CuaSandboxPort`** | `cua-sandbox` | `allocateTarget`, `releaseTarget`, `observe`, `executeAction`, `requestHumanTakeover`, `resumeFromTakeover`, `listTimelineSteps`, `attachNoVnc`, `gcOrphanContainers` |
| **`SessionRuntimePort`** | `session-runtime` | `createSession`, `getSession`, `listSessions`, `getWorkLedger`, `compactSession`, `sendTurn` *(含多模态 `images`)*, `enqueueTurn`, `listQueuedTurns`, `updateQueuedTurn`, `cancelQueuedTurn`, `promoteQueuedTurnToSteer`, `steerTurn`, `interruptTurn`, `idleReleaseSession`, `closeSession`, `switchHarnessHandover`, `listCheckpoints`, `rewindToCheckpoint`, `appendEvent`, `listEvents`, `searchEvents`, `resolveApproval`, `askAsyncQuestion`, `answerAsyncQuestion`, `listRuntimeVersions`, `setActiveRuntimeVersion`, `rollbackRuntimeVersion` |
| **`OrcaCoordinatorPort`** | `orca-coordinator` | `startTeam`, `getTeam`, `getTeamByLeadSession`, `listTeams`, `endTeam`, `createWorkers`, `listWorkers`, `switchFocus`, `updateWorker`, `setWorkerRuntime`, `idleWorker`, `archiveWorker`, `sendToWorker`, `interruptWorker`, `waitForBatch`, `readReport`, `sendToLead`, `boardCreateTasks/UpdateTask/ListTasks`, `queueGet/Update/Merge/Cancel/Move/Hold/Release/Steer`, `setWorkerQueuePaused`, `recordHumanIntervention`, `listSavedTeams/saveTeam/deleteSavedTeam` |
| **`WorkflowOrchestratorPort`** | `workflow-orchestrator` | `registerDifyApp`, `listDifyApps`, `saveWorkflow`, `listWorkflows`, `getWorkflow`, `deleteWorkflow`, `publishWorkflow`, `validateWorkflow`, `setDefaultVersion`, `listWorkflowVersions`, `rollbackWorkflowVersion`, `bindWorkflowToProject`, `unbindWorkflowFromProject`, `listProjectWorkflowBindings`, `configureShadowRun`, `startRun`, `startTestRun`, `runSingleNode`, `getRun`, `getGateReviewEvidence`, `listRuns`, `cancelRun`, `resumeRun`, `resolveHumanGate`, `rejectToNode`, `replayFromNode`, `bindWorkspaceRun`, `ingestExternalUsage` |
| **`AppHostingPort`** | `app-hosting` | `ensureDefaultSpace`, `listSpaces`, `saveSpace`, `saveGitProvider`, `listGitProviders`, `deleteGitProvider`, `testGitProvider`, `createSpaceApp`, `listGitBindings`, `syncAppNow`, `toggleAutoSync`, `validateManifest`, `packRelease`, `forgePackDraft`, `listApps`, `listReleases`, `promoteChannel`, `rollbackChannel`, `approveRelease`, `suspendApp`, `installApp`, `listInstalls`, `upgradeInstall`, `uninstallApp`, `createShareLink`, `listShareLinks`, `revokeShareLink`, `kvOp`, `recordsOp`, `filesOp`, `exportBundle`, `importBundle` |
| **`OrchestrationBridgePort`** *(解耦桥)* | 装配层绑定 | `invokeWorkflowFromOrca(ctx, slug, inputs)`, `invokeOrcaFromWorkflow(ctx, blueprintSlug, goal, initialTasks)` |

---

## 4. 领域事件总线目录（Domain Event Catalog · Outbox + NATS JetStream）

统一信封：`{ eventId, topic, aggregateId, aggregateVersion, orgId, workspaceId, traceId, occurredAt, payload }`。

| NATS / Bus 主题 | 生产者 | 主要消费者 | 关键负载 |
| --- | --- | --- | --- |
| `identity.budget_policy.changed` | `identity-team` | `model-gateway` | `scopeKind, scopeId, limitUsd, period` |
| `identity.lease.changed` | `identity-team` | `api-gateway`, `cua-sandbox`, `orca-coordinator` | `resourceKey, holderUserId, action` |
| `model.usage.incurred` | `model-gateway` | `api-gateway`, `workflow-orchestrator` | `sessionId, rootRunId, costUsd, tokens` |
| `model.budget.threshold_reached` | `model-gateway` | `workflow-orchestrator`, `orca-coordinator`, `api-gateway` | `scopeKind, scopeId, rootRunId, spentUsd, limitUsd` |
| `node.status.changed` | `workspace-node` | `api-gateway`, `orca-coordinator`, `cua-sandbox` | `nodeId, status, capabilities` |
| `session.event.appended` | `session-runtime` | `api-gateway`（推送 WS） | `sessionId, seq, eventType, origin` |
| `session.turn.settled` | `session-runtime` | `orca-coordinator`, `workflow-orchestrator` | `sessionId, turnId, dispatchEpoch?, outcome, tailText` |
| `session.approval.requested` | `session-runtime` | `api-gateway`（Attention Inbox） | `approvalId, sessionId, toolName, riskLevel` |
| `orca.team.updated` | `orca-coordinator` | `api-gateway`, `workflow-orchestrator` | `teamId, status, summary?` |
| `orca.worker.updated` | `orca-coordinator` | `api-gateway` | `teamId, workerId, status, epoch, diffStat?` |
| `orca.board.updated` | `orca-coordinator` | `api-gateway`, `workflow-orchestrator` | `teamId, changedTaskIds, unlockedTaskIds` |
| `workflow.run.updated` | `workflow-orchestrator` | `api-gateway`, `orca-coordinator` | `runId, status, currentStepIds, spentUsd` |
| `workflow.human_gate.waiting` | `workflow-orchestrator` | `api-gateway`（Attention Inbox） | `runId, stepRunId, approverRoles` |
| `cua.timeline.step` | `cua-sandbox` | `api-gateway` | `cuaSessionId, stepIndex, action, thumbUri` |
| `cua.takeover.requested` | `cua-sandbox` | `api-gateway`（P0 告警） | `cuaSessionId, category, reason` |
| `app.release.published` | `app-hosting` | `api-gateway` | `appId, version, channel` |
| `app.suspended` | `app-hosting` | `api-gateway`, `model-gateway` | `appId`（即时吊销所有活跃 Capability Token） |
| `schedule.fired` | `knowledge-memory` | `session-runtime`, `workflow-orchestrator`, `orca-coordinator` | `scheduleId, fireKey, actionSpec` |

---

## 5. 分服务数据库归属与双引擎 Schema 目录（Schema-per-Service）

**硬性约束**：Solo 模式共用 SQLite WAL 文件，Team 模式按服务分配 PostgreSQL 独立 Schema（`schema_<service>`），**严禁跨服务表外键或跨服务 SQL JOIN**（跨服务关联只存逻辑字符串 ID）。每个服务均自带标准 `*_outbox_events` 与 `*_idempotency_keys` 两张基础设施表。

| 服务名 | 专属表前缀与表清单 | 核心唯一约束 / 索引 |
| --- | --- | --- |
| **`identity-team`** | `id_organizations`, `id_users`, `id_workspaces`, `id_workspace_members`, `id_invitations`, `id_teammates`, `id_project_teammates`, `id_team_blueprints`, `id_budget_policies`, `id_control_leases`, `id_audit_logs`, `id_outbox_events`, `id_idempotency_keys` | `(org_id, slug)` 唯一；`id_project_teammates(workspace_id, project_id, teammate_id)` 唯一；`id_control_leases(resource_key PK)`；`id_audit_logs(workspace_id, created_at)` |
| **`model-gateway`** | `mg_providers`（加密凭据）, `mg_model_groups`, `mg_provider_shares`（成员间模型定向共享与限额）, `mg_session_tokens`, `mg_budget_counters`, `mg_usage_ledger`, `mg_outbox_events` | `mg_budget_counters(scope_kind, scope_id, period_key)` 唯一（原子预留锁点）；`mg_usage_ledger(workspace_id, created_at)`、`mg_usage_ledger(root_run_id)` |
| **`knowledge-memory`** | `km_memory_entries`（+ 懒创建 `km_memory_entries_fts`）, `km_project_assets`, `km_project_context_entries`, `km_knowledge_bases`, `km_kb_documents`, `km_kb_chunks`（+ 懒创建 `km_kb_chunks_fts`）, `km_wiki_vaults`, `km_wiki_pages`（+ 懒创建 `km_wiki_pages_fts`）, `km_wiki_revisions`, `km_wiki_logs`, `km_context_snapshots`, `km_skills`, `km_project_trusts`, `km_mcp_servers`, `km_mcp_tool_fingerprints`, `km_schedules`, `km_schedule_runs`, `km_channel_bindings`, `km_outbox_events`, `km_idempotency_keys` | `km_memory_entries(scope, scope_key, name)` 唯一；`km_wiki_vaults(workspace_id, scope, owner_user_id)`；`km_project_assets(workspace_id, project_id, updated_at_ms)`；`km_kb_documents(kb_id, source_name)` 唯一；`km_wiki_pages(workspace_id, project_id, path)` 唯一；`km_project_trusts(workspace_id, canonical_repo_root)` 主键；`km_mcp_tool_fingerprints(server_id, tool_name)` 主键；`km_schedule_runs(fire_key)` 唯一 |
| **`workspace-node`** | `wn_nodes`, `wn_node_pairings`, `wn_share_grants`（成员间 Harness 共享与客座隔离策略）, `wn_projects`, `wn_worktrees`, `wn_pty_sessions`, `wn_outbox_events`, `wn_idempotency_keys` | `wn_worktrees(node_id, path)` 唯一；`wn_nodes(workspace_id, status)` |
| **`cua-sandbox`** | `cua_sessions`, `cua_timeline_steps`, `cua_takeovers`, `cua_browser_profiles` *(Stage D)*, `cua_profile_locks` *(Stage D)*, `cua_outbox_events` | `cua_sessions(owner_session_id, status)`；`cua_timeline_steps(cua_session_id, step_index)` 唯一；`cua_takeovers(cua_session_id, status)` |
| **`session-runtime`** | `sr_sessions`, `sr_session_events`, `sr_session_events_fts`, `sr_session_handovers`, `sr_work_ledgers`, `sr_turn_queue`, `sr_checkpoints`, `sr_approvals`, `sr_session_allowed_tools`, `sr_async_questions`, `sr_outbox_events`, `sr_idempotency_keys` | **`sr_session_events(session_id, seq)` 唯一递增索引**（WS `afterSeq` 核心）；`sr_sessions(workspace_id, updated_at)`；`sr_turn_queue(session_id, status, position)`；`sr_checkpoints(session_id, seq)` |
| **`orca-coordinator`** | `orca_teams`, `orca_workers`, `orca_dispatches`, `orca_task_nodes`, `orca_task_edges`, `orca_message_queue`, `orca_queue_versions`, `orca_reports`, `orca_human_interventions`, `orca_saved_teams`, `orca_sagas`, `orca_outbox_events`, `orca_idempotency_keys` | `orca_dispatches(worker_id, epoch)` 唯一；`orca_task_edges(task_id, depends_on_task_id)` 主键；`orca_message_queue(target_session_id, direction, status, position)`；`orca_queue_versions(target_session_id, direction)` 主键；`orca_reports(team_id, created_at_ms)` |
| **`workflow-orchestrator`** | `wf_dify_apps`（加密 Dify App Key）, `wf_definitions`, `wf_project_bindings`, `wf_runs`, `wf_step_runs`, `wf_external_usage_executions`, `wf_outbox_events`, `wf_idempotency_keys` | `wf_definitions(workspace_id, slug, version)` 唯一；`wf_project_bindings(workspace_id, project_id, workflow_id)` 唯一；`wf_dify_apps(workspace_id, slug)` 唯一；`wf_step_runs(run_id, node_id, attempt)` 唯一 |
| **`app-hosting`** | `app_spaces`, `app_git_providers`, `app_git_bindings`, `app_apps`, `app_releases`, `app_installs`, `app_share_links`, `app_kv`, `app_records`, `app_files`, `app_outbox_events`, `app_idempotency_keys` | `app_spaces(workspace_id, slug)` 唯一；`app_git_bindings(app_id)` 唯一；`app_releases(app_id, version)` 唯一；`app_kv(app_id, scope_key, k)` 主键；`app_share_links(token_hash)` 唯一 |

### 双引擎类型映射铁律（SQLite ↔ PostgreSQL）
- 主键与外键引用：`TEXT`（ULID）
- 时间戳：`BIGINT` / `INTEGER`（UTC 毫秒，避免时区隐式转换）
- JSON 负载：SQLite `TEXT`（应用层 Zod 解析）↔ PostgreSQL `JSONB`
- 金额与预算：内部计算与计数表**统一使用整数微美元 `cost_micros BIGINT`（`1 USD = 1_000_000 micros`）**，杜绝 IEEE-754 浮点精度漂移！对外接口按需换算为小数 USD。
