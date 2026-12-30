# Stage B3 技术方案与任务清单：轻量 `browser_cdp` 验收驱动 + `apps/standalone-shell` 单品真拆

> 版本：`v1.1` · 日期：`2026-12-30` · 对应 TODO：`B3-01`、`B3-02` · 验收编号：`CUA-01 ~ CUA-08`、`UX-08`、`SVC-05`、`SVC-08`、`UX-02`
> 上游权威：`docs/architecture.md`、`docs/specs/04-cua-runtime.md`、`docs/specs/06-web-workbench-ux.md`、`docs/specs/07-open-source-landscape-and-modular-services.md`、`docs/specs/11-protocol-and-schema-catalog.md`
> 状态：**方案评审稿（本文件只做方案与任务分解，未改业务代码）**
> 版本说明：`v1.0` 为早期草稿（分支 `module/cua/feature/stage-b3-draft`）；`v1.1` 依据工作区现存编译产物重新对齐，修正了错误码/表名/快照模型等命名漂移，并补上「源码缺失回收」这一前置任务。

---

## 0. 需求理解与范围

Stage B 只剩 B3 两项未勾选（`docs/TODO.md:100-101`）：

1. **B3-01 · 轻量 `browser_cdp` 验收驱动（`services/cua-sandbox` 首期）**
   Playwright/Chromium 驱动 + DOM 优先 / 截图视觉兜底的 `rakko_cua` 工具集与验收端口，服务对象是 Module 2 托管应用自检与 LoopForge `cua_action` 节点（当前 `services/workflow-orchestrator/src/domain/service.ts:1062-1072` 仍是 `skipped_cua_pending_b3` 占位）。硬护栏：坐标归一化（`CUA-01`）、快照防过时（`CUA-02`）、dHash 卡死 4 告警 / 7 中断（`CUA-03`）、时间线唯一递增（`CUA-04`）、会话生命周期与孤儿回收（`CUA-05`）、人工接管 Lease（`CUA-06`）、URL 策略（`CUA-07`）、密钥脱敏（`CUA-08`）。
2. **B3-02 · `apps/standalone-shell` 首次真拆单品打包验收**
   单个 `services/<x>` + 单个 `packages/ui-<x>` 脱离总壳 `apps/web`（当前 `App.tsx` 5021 行单体）独立构建并跑通端到端（`UX-08` / `SVC-05` / `SVC-08`）。

**明确不做（留待 Stage D / 后续）**：`host_desktop`（cua-driver MCP、HostFocusMutex）、`sandbox_docker`（XFCE + noVNC）、`cua_sandbox_sdk`、`api-gateway` / `node-agent`、视觉大模型定位、`packages/ui-cua` 时间线页面、`attachNoVnc` 真代理（B3 返回 `{ supported: false }`）。

---

## 1. 现状盘点（关键事实，决定方案走向）

### 1.1 需求代码资产现状：**`src/` 已丢失，`dist/` 与编译后单测仍在盘**

`git status` 干净、HEAD=`aeadd2f`（`cindy/lively-lovelace`），但：

| 位置 | `src/` | `dist/`（2026-12-30 09:18–09:25 产物） | 结论 |
| --- | --- | --- | --- |
| `packages/contracts` | 无 `cua.ts`，`index.ts` 未导出 `./cua.js` | `dist/cua.js`(325 行) + `dist/cua.d.ts`(2037 行) | 完整 Zod 契约可反编译回收 |
| `packages/state-machines` | 无 `cua.ts`，`index.ts` 未导出 | `dist/cua.js`(314) + `cua.d.ts`(105) + **`cua.test.js`(204 行，11 个 `it`)** | 纯逻辑 + 其单测均可回收 |
| `services/cua-sandbox` | 整目录缺失（无 `package.json` / `tsconfig.json`） | `browser-driver`、`playwright-driver.js`(220)、`db/repository.js`(254)、`domain/service.js`(912)、`server.js`(46)、`testing/fake-browser-driver.js`、**`cua-sandbox.test.js`(498 行，17 个 `it`)** | 服务实现 + 单测几乎全在 |
| `packages/contracts/dist/{ids,errors,index}.js` | — | 09:25 被"回退后重编译"覆盖，缺 CUA 增量 | 需按 §3.1 补回 3 处小增量 |
| `apps/solo-daemon` | `grep cua` 仅命中模型组名/工作区模式，**零 CUA 接线** | — | 装配层（`/api/cua/*`、Pi 工具、WS 频道、`runCuaAction`）必须新写 |

**同名草稿的更早迭代**（供参考，不作为基线）：

- 分支 `module/cua/feature/stage-b3-draft`（`f489a18`）：`docs/plans/stage-b3-browser-cdp-and-standalone-shell.md` v1.0 + 早期 `contracts/src/cua.ts`(358) + `state-machines/src/cua-browser.ts`(432)。
- `stash@{0}`（`wip-from-user-test-sop-cua-sandbox`）：`errors.ts` +12、`ids.ts` +2（`cuaTimelineStep:'cus_'`、`cuaTakeover:'ctk_'`）、`pnpm-lock.yaml` 增加 `services/cua-sandbox` importer（deps: contracts / service-kit / state-machines / zod）、`tsconfig.json` 引用 `./services/cua-sandbox`、`docs/TODO.md` 方案链接行。
- **命名差异证明草稿早于 `dist/`**：草稿 `CuaTargetKindSchema / CuaActionSchema / computeSnapshotId({sessionId,stepIndex,pageSignal}) / isSnapshotStale` → 最终 `CuaDesktopTargetKindSchema / CuaActionInputSchema / CuaSnapshotTracker / createCuaCoordinateMapper / computeDHash / CuaSecretVault / evaluateCuaUrlPolicy`。**实现以 `dist/` 为准，草稿只保留 v1.0 里的组织思路。**

### 1.2 `dist/` 已实现的最终 API 面（回收目标规格）

- **`@rakko/contracts`（`cua.ts`）**：`CuaDesktopTargetKindSchema`(4 值)、`CUA_TOOL_NAMES`(11 个 `cua_*`)、`CuaToolNameSchema`、`CuaLogicalSizeSchema`/`CuaViewportSchema`/`CuaPointSchema`/`CuaBoundsSchema`、`CUA_LOGICAL_CANVAS={1280,800}`、`CUA_MAX_OBSERVE_ELEMENTS=120`、`CUA_SNAPSHOT_TTL_MS=60_000`、`CuaSnapshotIdSchema`、`CuaElementRefKeySchema`(形如 `#12`)、`CuaElementRefSchema`、`CuaScreenshotSchema`、`CuaScreenHashSchema`、`CuaDhashSchema`(`/^[0-9a-f]{16}$/`)、`CuaObserveResultSchema`、`CuaActionKindSchema`(7 值)、`CuaActionInputSchema`( discriminated union + refine)、`CuaStuckStateSchema`(`{consecutiveNoChange, level: ok|warn|abort, hammingDistance}`)、`CuaActionResultSchema`(`snapshotId / snapshotInvalidated / mustObserve / stuck / warning? / takeoverId?`)、`CuaCheckSchema`(6 类：`element_exists/element_visible/text_contains/url_matches/title_contains/element_value`)、`CuaCheckResultSchema`、`CuaAcceptanceReportSchema`、`CuaActionStepSchema`(passthrough)、`CuaActionNodeConfigSchema`(`prompt/url/steps/checks/captureScreenshot/onError`)、`CuaTakeoverCategorySchema`(`captcha|login|sensitive_action|stalled`)、`CuaTakeoverRecordSchema`、`CuaSessionStatusSchema`、`CuaSessionRecordSchema`、`CuaTimelineStepRecordSchema`、`CuaUrlPolicySchema`(`allowHosts/denyHosts/allowedOrigins/allowLoopbackOrigins/denyPrivateNetwork`)、`CuaNoVncAttachResultSchema`、`CuaGcResultSchema`。
- **`@rakko/state-machines`（`cua.ts`）**：`createCuaCoordinateMapper`（`logicalToViewport/viewportToLogical/logicalToPhysical/physicalToLogical/roundPhysical/boundsViewportToLogical/clampLogical`）、`computeDHash(9×8 均值采样 → 16 hex)`、`hammingDistanceHex64`、`createStuckLoopDetector`（默认 `warnAfter=4 / abortAfter=7`，`wait` 不计入）、`computeSnapshotId({screenHash,takeoverEpoch,observeSeq})`、`CuaSnapshotTracker`（`issue/invalidate/bumpTakeoverEpoch/isFresh`）、`CuaSecretVault`（`register/resolve/redact/redactString/clear`）、`evaluateCuaUrlPolicy`。
- **`@rakko/service-cua-sandbox`**：`CuaBrowserDriver` 接口（`isAvailable/launch; session: snapshot/click/type/hotkey/scroll/drag/openUrl/wait/close`，`targetKind:'browser_cdp'`）、`PlaywrightBrowserDriver`（**懒加载 `playwright-core`**，缺失即抛提示；`RAKKO_CHROMIUM_EXECUTABLE` 可注入浏览器）、`createFakeBrowserDriver`（确定性假驱动：`calls/launchInputs/openSessions/onAction/failOn`）、`CuaSandboxRepository`（`node:sqlite` `DatabaseSync`，**独占三表** `cua_sessions / cua_timeline_steps / cua_takeovers`，`nextStepIndex` 0 基递增）、`createCuaSandboxService` + `registerCuaSandboxEndpoints`（端口 9 方法 + B3 扩展 `getSession/listSessions/listTakeovers/registerSecretRef/runAcceptanceCheck`）、`startCuaSandboxServer`（`HttpRpcServer` + `ServiceRegistry`，默认端口 3757）。
- **服务行为要点**（`domain/service.js` 实读）：
  - `allocateTarget`：只允许 `browser_cdp`（其他 → `FORBIDDEN`）；driver 启动失败 → `NODE_OFFLINE`；初始 `url` 先过 URL 策略；建运行时（mapper/tracker/stuck/vault/elements/urlPolicy）。
  - `observe`：driver 快照 → `boundsViewportToLogical` 生成 `#1..#150` 逻辑坐标元素表 → `tracker.issue(screenHash)` → 写会话 `snapshotId/screenHash/url/title` → 返回 `elements + domText + screenshot(width=viewport×dpr)`。
  - `executeAction`：会话锁串行 → `awaiting_human` 直接 `HUMAN_TAKEOVER_REQUIRED`；`stepCount >= maxStepsPerSession(默认 200)` → `CONFLICT`；`click/type` 必须带新鲜 `snapshotId`（否则 `INVALID_PARAMS`/`STALE_SNAPSHOT`）；`type` 支持 `secretRef`（vault 解析明文，落库 args 固定 `[REDACTED]`）；动作前后各取一次无截图快照算 dHash，`hammingDistance > 4` 即 `tracker.invalidate()` 并清元素表；`stuck.level==='abort'` 时自动 `createTakeover('stalled')`；最终落 `cua_timeline_steps` + 发 `cua.timeline.step` 事件并更新会话 `screenHash/url/title/stepCount`。
  - `requestHumanTakeover / resumeFromTakeover`：`active → awaiting_human`（`invalidate` + 清元素 + 事件 `cua.takeover.requested`）；`resume` 校验 takeoverId、`bumpTakeoverEpoch`、`stuck.reset()`、清 `snapshotId/screenHash` 并立刻重新 `observeInternal` 返回 `latestSnapshot`。
  - `attachNoVnc` → `{ supported:false, reason }`；`gcOrphanContainers({maxIdleMs=orphanTtlMs(30min)})` 回收超时/已释放/无运行时的会话并置 `released`；`releaseTarget` 幂等；`runAcceptanceCheck({url,runId,nodeId,prompt,includeScreenshot})` 自分配→observe→转 data URL 截图→`finally` 释放。

### 1.3 既有可复用契约与装配位点（无需新造）

| 事实 | 位置 |
| --- | --- |
| `SERVICE_NAMES` 含 `'cua-sandbox'`；`CuaSandboxPort` 9 方法已在 `ServicePorts` 注册 | `packages/contracts/src/ports.ts:13,161,320` |
| `cuaSession:'cua_'` 前缀已存在 | `packages/contracts/src/ids.ts:29` |
| 事件主题 `cua.timeline.step` / `cua.takeover.requested`、WS 频道 `cua_session` + `cua.novnc.*` 帧已定义 | `packages/contracts/src/events.ts`、`ws.ts` |
| `cua_action` 节点类型 + `WorkflowRuntimeDeps.runCuaAction` 钩子已留 | `services/workflow-orchestrator/src/domain/service.ts:94,1062` |
| Pi 工具走「宿主 HTTP 端点 + `pi.registerTool`」既有模式（`/api/forge/*`、`/api/km/*`） | `services/session-runtime/src/adapters/pi/pi-adapter.ts`、`apps/solo-daemon/src/daemon.ts` |
| `packages/ui-*` 已标准导出 `ModuleUiManifest`；`HostShellBridge` 8 个方法已在 `ui-host-sdk` | `packages/ui-host-sdk/src/index.ts:39-60`、`packages/ui-orca/src/manifest.ts` |
| 门禁：`check:arch`（跨服务/跨 UI 零直引、Token、BOM、Pi readline）、`check:licenses`（禁 AGPL/GPL/SSPL、禁 `cua-perception`）、`tsc -b`、`vitest run` | `scripts/check-arch.mjs`、`scripts/check-licenses.mjs`、`package.json` |

---

## 2. 总体方案与关键决策

### 2.1 数据流（B3-01 完成后）

```text
Pi 会话 ──(rakko_cua 工具 / x-rakko-session-token)──▶ /api/cua/*（solo-daemon）
LoopForge cua_action 节点 ──runCuaAction(装配壳注入)──▶ CuaSandboxService (services/cua-sandbox)
UI / WS(cua_session) / RPC ──cua-sandbox.*──────────▶      │
                                                            ├─ 纯逻辑 @rakko/state-machines（cua.ts，零 IO）
                                                            ├─ CuaSandboxRepository（cua_sessions / cua_timeline_steps / cua_takeovers）
                                                            └─ CuaBrowserDriver
                                                                 ├─ PlaywrightBrowserDriver（懒加载 playwright-core，DOM 快照 + 截图 + dHash）
                                                                 └─ createFakeBrowserDriver（CI 零浏览器确定性回归）
```

### 2.2 决策清单

| # | 决策 | 理由 / 备选 |
| --- | --- | --- |
| D1 | **源码回收 = 以 `dist/*.js` + `dist/*.d.ts` 为规格反编译重建 `src/*.ts`**；不采用 `stage-b3-draft` 分支重写 | `dist` 是最晚迭代且自带 28 个 `it` 的编译后单测，回收成本最低、行为最贴近既定实现；草稿命名体系不同（见 §1.1），重写等于第二轮漂移 |
| D2 | **`playwright-core` 不写入任何 `package.json` 依赖**，由 `PlaywrightBrowserDriver` 运行时动态 `import('playwright-core')`；缺依赖 → `allocateTarget` 抛 `NODE_OFFLINE` 并给出安装提示 | 依赖树零新增、CI 零联网零浏览器；许可证（Apache-2.0）与 `check:licenses` 天然无风险。需要真浏览器验收时由运维/开发按 `RAKKO_CHROMIUM_EXECUTABLE` 或临时 `pnpm add -D playwright-core` 提供（`shortcut: 真实浏览器验收需运行环境自带 playwright-core + Chromium, Stage D 做受管分发`） |
| D3 | **错误码只补 2 个**：`STALE_SNAPSHOT`(409)、`HUMAN_TAKEOVER_REQUIRED`(409)；**不引入**草稿的 `CUA_*` 四码 | `dist/service.js` 实测只用这 2 个新码，其余复用 `FORBIDDEN / NODE_OFFLINE / CONFLICT / INVALID_PARAMS / NOT_FOUND`；避免死码与错误码表膨胀（`contracts.test.ts` 计数 21→23） |
| D4 | **会话状态枚举统一为 `idle \| active \| awaiting_human \| released`** | `dist/cua.d.ts` 的 `['idle','active','takeover_waiting','closed']` 与 `dist/domain/service.js` 实际写入的 `awaiting_human/released` 冲突（见 §3.1），必须以服务实现为准 |
| D5 | **持久化只建 3 张 `cua_*` 表**（`cua_sessions` / `cua_timeline_steps` / `cua_takeovers`），同步修订 spec 11 表目录；不改写 spec 11 的列清单去迁就未用的 `cua_browser_profiles / cua_profile_locks / cua_outbox_events` | 事件发布走 `eventBus.publish`（失败仅 warn，不落 outbox 表）；`shortcut: profile 卷锁与 outbox 表在 Stage D 多租户容器池时补齐` |
| D6 | 工作流 `cua_action` 判定必须"失败即失败"：`runAcceptanceCheck` 扩展支持 `steps[] + checks[]`，`passed=false` → `workflow-orchestrator` 抛 `CONFLICT` 进入既有重试/`onError`/`human_gate` | 当前 `runAcceptanceCheck` 只 observe 不判定，`CuaCheckSchema` 在契约里无消费者（见 §4.4） |
| D7 | `apps/standalone-shell` 走「**配置驱动 + 虚拟模块**」：每模块一个入口文件只引 1 个 `@rakko/service-*` + 1 个 `@rakko/ui-*`，Vite alias 只打包选定模块；`check-arch` 增 `[UX-08]` 守卫 | 保证"真拆"可机械验证，不复制 `apps/web` 的 5000 行业务 |

---

## 3. 契约层变更（Task T0/T2，先于实现）

### 3.1 必须与 `dist` 对齐的三处增量（当前 `src` 缺失）

| 文件 | 变更 |
| --- | --- |
| `packages/contracts/src/cua.ts`（新，从 `dist/cua.js` + `dist/cua.d.ts` 回收） | 见 §1.2；`CuaSessionStatusSchema = z.enum(['idle','active','awaiting_human','released'])` |
| `packages/contracts/src/index.ts` | `+ export * from './cua.js';` |
| `packages/contracts/src/ids.ts` | `+ cuaTimelineStep: 'cus_'`、`+ cuaTakeover: 'ctk_'`（`stash@{0}` 同值） |
| `packages/contracts/src/errors.ts` | `+ STALE_SNAPSHOT:{409,false}`、`+ HUMAN_TAKEOVER_REQUIRED:{409,false}` 并登记 `RAKKO_ERROR_CODES` 与 `RAKKO_ERROR_META` |
| `packages/contracts/src/contracts.test.ts` | 错误码条数 21→23；新增 CUA schema 往返/非法 `snapshotId`/`dhash` 正则/`CuaActionInputSchema` 互斥校验/`CuaCheckSchema` 6 分支用例（可参考草稿分支 `contracts.test.ts` 的 +110 行） |
| `packages/contracts/src/ports.ts` | 仅当需要：如有参/返回类型漂移可逐方法收窄，方法名与数量保持 9 个不变（`verifyAcceptance` 不加入端口，B3 的验收能力走服务扩展方法 `runAcceptanceCheck`；`ports.ts` 现状由 `ServiceRegistry` 动态注册兼容） |
| `packages/state-machines/src/cua.ts`（新，从 `dist/cua.js` + `dist/cua.d.ts` 回收） | §1.2 纯逻辑全量；`index.ts` `+ export * from './cua.js';` |
| `packages/state-machines/src/cua.test.ts`（新，从 `dist/cua.test.js` 回收 11 个 `it`） | `CUA-01`（1x/2x DPR、非等比轴独立、往返 ≤1px 属性测试、bounds 换算）、`CUA-03`（16-hex dHash + Hamming、4 warn/7 abort/reset）、`CUA-02`（snapshotId 与 hash/epoch/seq 绑定、失效与 epoch 递增）、`CUA-08`（secret 解析与脱敏）、`CUA-07`（loopback 放行 + 危险 scheme 拒绝 + allow/deny 通配后缀） |

### 3.2 需把 `import` 路径落回 `src` 的编译产物清单（回收对照）

| 目标 `src` 文件 | 来源（`dist`） | 行数 | 手工补充点 |
| --- | --- | --- | --- |
| `packages/state-machines/src/cua.ts` | `dist/cua.js/.d.ts` | 314/105 | 类型标注照 `.d.ts` 回填（`interface`/`readonly`） |
| `packages/state-machines/src/cua.test.ts` | `dist/cua.test.js` | 204 | `import { ... } from './cua.js'` |
| `packages/contracts/src/cua.ts` | `dist/cua.js/.d.ts` | 325/2037 | 补齐 `z.infer` 类型导出 |
| `services/cua-sandbox/src/domain/browser-driver.ts` | `dist/browser-driver.d.ts` | 74 | 仅类型，手写回 TS 接口 |
| `services/cua-sandbox/src/playwright-driver.ts` | `dist/playwright-driver.js/.d.ts` | 220/10 | 补 `PlaywrightBrowserDriverOptions` 类型 |
| `services/cua-sandbox/src/db/repository.ts` | `dist/db/repository.js/.d.ts` | 254/55 | 类型回填（`CuaSessionRowInput / CuaSessionPatch`） |
| `services/cua-sandbox/src/domain/service.ts` | `dist/domain/service.js/.d.ts` | 912 | `private` 成员、`CuaSandboxServiceOptions`、私有方法签名 |
| `services/cua-sandbox/src/server.ts` | `dist/server.js/.d.ts` | 46 | 原样 |
| `services/cua-sandbox/src/testing/fake-browser-driver.ts` | `dist/testing/fake-browser-driver.js/.d.ts` | ~170 | 原样 |
| `services/cua-sandbox/src/index.ts` | `dist/index.d.ts` | 5 行导出 | 原样 |
| `services/cua-sandbox/src/cua-sandbox.test.ts` | `dist/cua-sandbox.test.js` | 498 | `vitest` 导入改回 `../src` 相对路径 |
| `services/cua-sandbox/{package.json,tsconfig.json}`（新） | `stash@{0}` 的 lock + `services/workflow-orchestrator` 模板 | — | deps: `@rakko/contracts / service-kit / state-machines / zod`；根 `tsconfig.json` 加 reference |

---

## 4. B3-01 详细设计：剩余实现（`dist` 未覆盖的部分）

### 4.1 服务层补齐：DOM 断言求值（新增纯函数）

`CuaCheckSchema` 目前无消费者。在 `packages/state-machines/src/cua.ts` 新增零 IO 纯函数：

```ts
evaluateCuaChecks(input: {
  checks: CuaCheck[];
  url: string;
  title?: string;
  elements: CuaElementRef[];   // 含 tag/role/name/text/bounds
  domText?: string;
}): { passed: boolean; checks: CuaCheckResult[]; failedChecks: string[] }
```

- `element_exists / element_visible`：按 `selector` 命中元素（`selector` 支持 `#ref`、`role=button[name~=xx]`、纯文本/`name` 子串三种最小语法，不引入 CSS 引擎）；
- `text_contains`：`text|expected|value` 任一字段值 vs `domText`（可选 `selector` 限定元素 `text/name`）；
- `url_matches`：`pattern|expected|value` 作为子串或 `new URL(pattern)` 正则；`title_contains` 同理；`element_value` 比对命中元素 `text/name`。
- 单测：6 类各 1 正 1 负 + `failedChecks` 文案稳定。

### 4.2 `runAcceptanceCheck` 扩展（`services/cua-sandbox/src/domain/service.ts`）

签名扩展为 `{ url, runId?, nodeId?, prompt?, includeScreenshot?, steps?: CuaActionStep[], checks?: CuaCheck[] }`：

1. `allocateTarget({ url })`；
2. 若 `steps` 非空：逐条执行（每条前自动 `observe()` 拿最新 `snapshotId`，`elementRef` 不存在则先按 `name/text` 模糊匹配），单步被拒或抛错即记录并停；
3. `observe({ includeDomTree: true, includeScreenshot })` → `evaluateCuaChecks` 得 `CuaAcceptanceReport { cuaSessionId, passed, checks, failedChecks, screenshots }`；
4. 返回体保持现有字段（`status/url/title/snapshotId/screenHash/screenshots/elements/extractedData/timelineSteps`）**并追加** `passed/checks/failedChecks`（`status`: `'completed' | 'failed'`），向后兼容现有单测断言；
5. `finally` 释放目标（幂等）。

单测补：`checks` 全过 → `passed:true`；有失败 → `passed:false` 且 `failedChecks` 非空；`steps` 顺序执行并落 timeline。

### 4.3 宿主接线（`apps/solo-daemon` + `services/session-runtime`）

| 位置 | 变更 |
| --- | --- |
| `apps/solo-daemon/src/daemon.ts` | ① `createCuaSandboxService({ repository: new CuaSandboxRepository(db), driver: runtimeDriver, eventBus, urlPolicy: { allowedOrigins: [activeBaseUrl, sandboxOrigin] } })`，`registerCuaSandboxEndpoints(registry, service)`；solo 模式默认用 `PlaywrightBrowserDriver`（缺依赖自动降级为"不可用"而非崩溃）<br>② 鉴权路径表追加 `/api/cua/*`（`sessionToken` 授权）<br>③ `POST /api/cua/:tool`：`x-rakko-session-token` → 宿主解析 `sessionId` → 按工具路由到 `allocateTarget(ownerSessionId=sessionId)` / `observe` / `executeAction` / `runAcceptanceCheck` / `releaseTarget`，异常按 `RakkoError.toPayload()` 返回（**模型参数不接受 `cuaSessionId`**）<br>④ 装配 `SessionRuntime` 时传 `cuaEndpointUrl: <activeBaseUrl>/api/cua`<br>⑤ WS `stream.subscribe` 增 `cua_session` 分支：按 `cuaSessionId` 订阅并转发 `cua.timeline.step` / `cua.takeover.requested`<br>⑥ 注入 `WorkflowRuntimeDeps.runCuaAction`：分配 → `steps` → `runAcceptanceCheck(checks)` → 截图 `putProjectAsset` 成 `asset://` 供 `previewAssetUris` → `finally` release；返回 `{ status, screenshots, extractedData: { report } }` |
| `services/session-runtime/src/adapters/pi/pi-adapter.ts` | 配置增 `cuaEndpointUrl?`（同 `forgeUrl/kmUrl`）；仅当有值时注册 11 个工具 `cua_observe/cua_click/cua_type/cua_hotkey/cua_scroll/cua_drag/cua_open_url/cua_wait/cua_assert/cua_request_human_takeover/cua_close`；`promptSnippet`：`DOM 优先，先 cua_observe 拿 element_ref 再动作` |
| `services/workflow-orchestrator/src/domain/service.ts` | `cua_action` 分支：`CuaActionNodeConfigSchema.safeParse(resolvedConfig)` → 传 `{ runId, nodeId, prompt, url?, steps?, checks?, captureScreenshot? }` 给 `runCuaAction`；返回 `status === 'failed'` → 抛 `RakkoError('CONFLICT', ...)`（走既有重试/`onError`/失败路由）；`screenshots` 并入 `previewAssetUris` |
| `services/workflow-orchestrator/src/domain/service.ts:94` 类型 | `runCuaAction` 入参增 `steps?/checks?/captureScreenshot?`，出参增 `status: 'passed'|'failed'|string; checks?; report?` |

### 4.4 安全红线落实对照

| 红线 | 落实点 |
| --- | --- |
| 宿主权威 | 工具参数不含 `cuaSessionId`；token→sessionId 由 daemon 解析；RPC 调 `mustGetSession` 校验 `workspaceId` 归属 |
| SSRF / scheme 逃逸 | `allocateTarget(url)` 与 `open_url` 双点 `evaluateCuaUrlPolicy`；`PlaywrightDriver.openUrl` 仅 `http/https`（策略层已拦） |
| 密钥 | `CuaSecretVault` 解析明文仅进键盘输入；timeline `argsRedacted` 固定 `[REDACTED]`；错误消息经 `redactString` 再抛出/落库 |
| 卡死护栏 | dHash + `hammingDistanceHex64`；`>4` 位失效快照；4 warn / 7 abort→自动接管 `stalled`；`wait` 不计数 |
| 步骤上限 | `maxStepsPerSession` 默认 200，被拒步骤也落 timeline（`outcome:'rejected'`） |
| 许可证 | 不引入 `playwright-core` 依赖、禁 `cua-perception`；`pnpm check:licenses` 保持绿 |
| Windows | `process.platform === 'darwin' ? Meta+A : Control+A`；`RAKKO_CHROMIUM_EXECUTABLE` 支持系统 Edge/Chrome；无 POSIX-only 逻辑 |

---

## 5. B3-02 详细设计：`apps/standalone-shell`

```text
apps/standalone-shell/
├── package.json          # @rakko/standalone-shell（private）；deps: contracts, service-kit, design-system, ui-host-sdk, react, react-dom,
│                         #   + 仅装配层列出的候选模块包（@rakko/ui-orca / @rakko/service-orca-coordinator / @rakko/ui-app-hosting / @rakko/service-app-hosting）
├── tsconfig.json         # 照 apps/web（noEmit, jsx:react-jsx）
├── vite.config.ts        # 读 RAKKO_STANDALONE_MODULE（默认 orca）→ alias 'virtual:rakko-module' → src/modules/<m>.tsx；optimizeDeps.exclude 同 apps/web
├── index.html
├── src/
│   ├── standalone.config.ts   # MODULE_CATALOG: orca → {ui:'@rakko/ui-orca', service:'@rakko/service-orca-coordinator'}, app-hosting → {...}
│   ├── bridge.ts              # createStandaloneBridge(): HostShellBridge（rpcCall → HTTP /rpc，subscribeSession → WS，getAttentionInbox 内存队列，navigate → pushState）
│   ├── shell.tsx              # 极薄壳：按 ModuleUiManifest.navEntries/routes 渲染单模块入口 + 主题切换 + standalone 状态栏
│   ├── modules/orca.tsx       # 仅 import UI_ORCA_MANIFEST + OrcaSplitView
│   ├── modules/app-hosting.tsx
│   └── standalone.test.ts     # 模块目录/选择解析/桥接契约 单测（vitest, node 环境）
```

要点：

1. **零总壳引用**：`standalone-shell` 不 import `apps/web` 任何文件；每模块入口仅 1 个 `@rakko/ui-*`（`check-arch` 新增 `[UX-08]` 规则：`apps/standalone-shell/src/modules/*` 禁止 `apps/web`、禁止 >1 个 `@rakko/ui-*` 与 >1 个 `@rakko/service-*`）。
2. **服务侧真拆验证（SVC-05 / SVC-08）**：`pnpm --filter @rakko/service-cua-sandbox exec node dist/server.js`（以及 `orca-coordinator`）独立监听 + `/healthz`；壳通过 `HttpRpcTransport`（`createHttpRpcClient` 复用 `@rakko/service-kit`）直连，而非总壳 `InProcessTransport`。单测用 `startXxxServer({port:0})` + `ServiceRegistry` + `HttpRpcTransport` 验证跨进程往返。
3. **构建验收脚本**：`pnpm --filter @rakko/standalone-shell build`（`RAKKO_STANDALONE_MODULE=orca|app-hosting` 各一次），断言产物 `dist/` 不包含其他 `packages/ui-*` chunk（脚本化断言，纳入 `scripts/check-arch.mjs` 或 `scripts/standalone-build.mjs`）。
4. **E2E（UX-02 可选门禁）**：`apps/standalone-shell/e2e/orca.spec.ts`（Playwright 走 dev server + solo-daemon，4 Worker 面板 ≥55 FPS 采样）**默认不在 `pnpm test` 中执行**（CI 零浏览器约束），以 `pnpm e2e:standalone` 单独脚本门禁；若环境无 Playwright 则脚本产出明确 skip 日志而非失败。

---

## 6. 测试策略与验收矩阵（单测口径）

| 验收编号 | 目标测试文件 | 用例（来自 `dist` 回收 + 新增） | 状态 |
| --- | --- | --- | --- |
| `CUA-01` | `packages/state-machines/src/cua.test.ts`、`services/cua-sandbox/src/cua-sandbox.test.ts` | 坐标 1x/2x、非等比轴、往返 ≤1px 属性测试、bounds→logical；元素表逻辑坐标 + 点击物理像素 + 截图缓冲；非法 targetKind/危险 URL/驱动不可用；`InProcessTransport` 边界序列化 | 已有（回收） |
| `CUA-02` | 同上 | `snapshotId` 与 hash/epoch/seq 绑定；视觉变化后失效、陈旧动作被拒且不动页面；阈值内微小变化保持有效 | 已有（回收） |
| `CUA-03` | 同上 | 4 warn / 7 abort 转人工接管；`wait` 不计数；dHash 16-hex + Hamming | 已有（回收） |
| `CUA-04` | `services/cua-sandbox/src/cua-sandbox.test.ts` | 每步恰好落库一次、`(cua_session_id, step_index)` 0 基单调、发 `cua.timeline.step`；步骤上限触发仍记录 rejected | 已有（回收） |
| `CUA-05` | 同上 | `releaseTarget` 幂等并关闭 driver 会话；`gcOrphanContainers` 回收空闲运行时；`attachNoVnc` 返回不支持；验收检查自释放 | 已有（回收） |
| `CUA-06` | 同上 | 接管中动作被拒 → `resume` 后 epoch+1 且必须重新 `observe`；无接管时 `resume` 报错 | 已有（回收） |
| `CUA-07` | 同上 | `open_url` 拦危险 scheme / denyHosts / 允许合规导航；per-target `allowHosts` 覆盖 | 已有（回收） |
| `CUA-08` | 同上 | `secretRef` 明文只进键盘输入，timeline/事件/SQLite 均无明文 | 已有（回收） |
| `CUA-03/07`（新增） | `packages/state-machines/src/cua.test.ts` | `evaluateCuaChecks` 6 类断言各正负 1 例 + `failedChecks` 稳定 | **待写** |
| B3-01 新增 | `services/cua-sandbox/src/cua-sandbox.test.ts` | `runAcceptanceCheck` 带 `steps+checks`：全过/失败/释放；`startCuaSandboxServer` + `HttpRpcTransport` 跨进程 roundtrip + `/healthz`（SVC-05） | **待写** |
| B3-01 装配 | `apps/solo-daemon/src/*.test.ts`（或 `daemon.cua.test.ts`） | `/api/cua/observe` 无 token → 401；带 token → 绑定 `ownerSessionId`；`runCuaAction` 注入后 `workflow-orchestrator` 不再输出 `skipped_cua_pending_b3` | **待写** |
| B3-01 工作流 | `services/workflow-orchestrator/src/workflow-orchestrator.test.ts` | `cua_action` 节点：模拟 `runCuaAction` 返回 `failed` → 节点失败并进重试；`passed` → 截图并入 `previewAssetUris` | **待写** |
| `SVC-05 / SVC-08 / UX-08` | `apps/standalone-shell/src/standalone.test.ts` | 模块目录解析、单模块装配（仅 1 UI + 1 service 依赖）、`HostShellBridge` 契约实现、构建产物不含其他 UI 包 | **待写** |
| `UX-02` | `apps/standalone-shell/e2e/orca.spec.ts` | 4 Worker 面板渲染 ≥55 FPS（独立 `pnpm e2e:standalone`，非必跑） | **待写（可选门禁）** |

---

## 7. 任务清单（文件级 WBS，按依赖顺序）

> 约定：每个任务完成即跑对应定向单测；`T9` 统一跑全量门禁。预计总量 ≈ 码量最大在 T2/T3 的回收（机械转写）。

### T0 · 文档与计划落档
- [ ] 新增本文件 `docs/plans/stage-b3-browser-cdp-and-standalone-shell.md`；`docs/TODO.md` B3 段前加 `> 详见 ...` 链接行
- [ ] `docs/specs/04-cua-runtime.md` 升 `v1.2`：记录 B3 实现子集（仅 `browser_cdp`；`attachNoVnc` 不支持；会话状态 `idle|active|awaiting_human|released`）
- [ ] `docs/specs/11-protocol-and-schema-catalog.md` 表目录：`cua_*` 更新为 `cua_sessions / cua_timeline_steps / cua_takeovers`；错误码表 + 2 行；ID 前缀表 + `cus_ / ctk_`
- **验收**：`git diff` 仅文档；无代码门禁影响

### T1 · 契约层回收与增量（`packages/contracts`）
- [ ] `src/cua.ts` 从 `dist/cua.js` + `dist/cua.d.ts` 重建（`CuaSessionStatusSchema` 按 D4）
- [ ] `src/index.ts` 导出；`src/ids.ts` + `cus_/ctk_`；`src/errors.ts` + `STALE_SNAPSHOT/HUMAN_TAKEOVER_REQUIRED`
- [ ] `src/contracts.test.ts`：错误码 21→23 + CUA schema 用例
- **验收**：`pnpm vitest run packages/contracts` 全绿；`tsc -b packages/contracts` 通过

### T2 · 状态机回收（`packages/state-machines`）
- [ ] `src/cua.ts` 回收（`createCuaCoordinateMapper / computeDHash / hammingDistanceHex64 / createStuckLoopDetector / computeSnapshotId / CuaSnapshotTracker / CuaSecretVault / evaluateCuaUrlPolicy`）
- [ ] `src/cua.test.ts` 回收 11 个 `it`；`src/index.ts` 导出 `./cua.js`
- **验收**：`pnpm vitest run packages/state-machines` 全绿（含 fast-check 属性测试）

### T3 · `services/cua-sandbox` 服务回收
- [ ] 新建 `package.json`（`@rakko/service-cua-sandbox`，deps 4 个，无 playwright）、`tsconfig.json`；根 `tsconfig.json` 加 reference；`pnpm install --lockfile-only` 落 lock（对齐 `stash@{0}` importer）
- [ ] 回收 `src/domain/browser-driver.ts`、`src/playwright-driver.ts`、`src/db/repository.ts`、`src/domain/service.ts`、`src/server.ts`、`src/testing/fake-browser-driver.ts`、`src/index.ts`
- [ ] 回收 `src/cua-sandbox.test.ts`（17 个 `it`）
- **验收**：`pnpm vitest run services/cua-sandbox` 全绿；`pnpm --filter @rakko/service-cua-sandbox exec tsc --noEmit` 通过

### T4 · 验收断言补齐（`CuaCheck` 消费者）
- [ ] `packages/state-machines/src/cua.ts` 新增 `evaluateCuaChecks` + 单测（6 类正负）
- [ ] `services/cua-sandbox/src/domain/service.ts`：`runAcceptanceCheck` 支持 `steps[]/checks[]`，返回 `passed/checks/failedChecks`（保持既有字段）；新增单测 3 例
- **验收**：`pnpm vitest run packages/state-machines services/cua-sandbox` 全绿

### T5 · Pi 工具与宿主端点
- [ ] `services/session-runtime/src/adapters/pi/pi-adapter.ts`：`cuaEndpointUrl` + 11 个 `cua_*` 工具注册
- [ ] `apps/solo-daemon/src/daemon.ts`：装配 `createCuaSandboxService` + `registerCuaSandboxEndpoints`；`/api/cua/*` 鉴权与路由；WS `cua_session` 订阅；`cuaEndpointUrl` 注入
- **验收**：`apps/solo-daemon` 单测（token 缺失 401、ownerSessionId 绑定、事件转发）；`pnpm vitest run services/session-runtime apps/solo-daemon`

### T6 · Workflow `cua_action` 接线
- [ ] `services/workflow-orchestrator/src/domain/service.ts`：`runCuaAction` 入参出参扩展 + `cua_action` 分支解析 `CuaActionNodeConfigSchema` + 失败抛 `CONFLICT` + `previewAssetUris` 归并
- [ ] `apps/solo-daemon`: 注入 `runCuaAction`（分配 → steps → `runAcceptanceCheck` → 截图入 `putProjectAsset` → `finally` 释放）
- **验收**：`pnpm vitest run services/workflow-orchestrator` 新增 2 例通过（不再出现 `skipped_cua_pending_b3`）

### T7 · `apps/standalone-shell` 单品真拆
- [ ] 新建 `apps/standalone-shell/{package.json,tsconfig.json,vite.config.ts,index.html}`；根 `tsconfig.json` reference；`pnpm-workspace.yaml` 若需扩 `apps/*`
- [ ] `src/{standalone.config.ts,bridge.ts,shell.tsx,modules/orca.tsx,modules/app-hosting.tsx}`
- [ ] `src/standalone.test.ts`（模块目录 / 单模块依赖断言 / bridge 契约 / HttpRpc 跨进程 roundtrip）
- [ ] `scripts/check-arch.mjs` 新增 `[UX-08]` 规则；`scripts/standalone-build.mjs` 构建产物断言；`package.json` 增 `standalone:build` / `e2e:standalone` 脚本
- [ ] `e2e/orca.spec.ts`（4 Worker ≥ 55 FPS，独立门禁）
- **验收**：`pnpm vitest run apps/standalone-shell`；`pnpm standalone:build`（两个模块各一次）；`pnpm check:arch`

### T8 · 收尾门禁与 TODO 勾选
- [ ] `docs/TODO.md` 勾选 `B3-01`、`B3-02`（写明验收编号）
- [ ] 跑 `pnpm check:arch && pnpm check:licenses && pnpm typecheck && pnpm test`
- **验收**：四道门禁全绿；提交遵循 `<type>(<scope>): <subject>` + `Task/Tests/ADR` trailers（分支建议 `module/cua/feature/stage-b3-browser-cdp` → 合回 `module/cua/main`）

---

## 8. 风险与需确认事项

1. **`dist` 产物与类型不完全自洽**：`CuaSessionStatusSchema` 与 `service.js` 的状态字面量冲突（D4 已定）、`contracts/dist/{ids,errors}.js` 已被回退覆盖。若回收后发现更多漂移点，一律以 **`service.js` + 编译后单测断言** 为准。
2. **真实浏览器验收缺依赖**：按 D2 不新增 `playwright-core`，则真机 E2E（含 B3-02 的 55 FPS 用例）需要环境自带 Chromium；若要开箱即用需用户确认允许在 `services/cua-sandbox` 加 `playwright-core`（Apache-2.0，不进 CI 必跑）。
3. **`runCuaAction` 语义扩展**会改动 `services/workflow-orchestrator` 的公共依赖接口签名（`WorkflowRuntimeDeps`），需同步 `apps/solo-daemon` 注入点，避免只改一侧导致 `tsc -b` 失败。
4. **T5/T6 涉及 `apps/solo-daemon/src/daemon.ts`（>2000 行）**，改动应保持局部化（新增独立模块 `cua-runtime.ts` 承载装配与路由处理，daemon 仅接线），避免冲突与审查噪音。
5. **B3-02 的 `apps/standalone-shell` 是新 workspace 包**：需同步 `pnpm-workspace.yaml`（若为 `apps/*` 已覆盖则免）、根 `tsconfig.json`、`vitest.config.ts` 的 `include`（已含 `apps/*/src/**/*.test.ts`，无需改）。
