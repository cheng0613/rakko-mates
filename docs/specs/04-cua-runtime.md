# 方案 4：CUA 统一能力层详细设计（L2 Technical Spec）

> **文档版本**：`v1.2` · **更新日期**：`2026-12-31` · **状态**：`Active` · **v1.2 修订**：Stage B3 已落地轻量 `browser_cdp` 完整实现——`services/cua-sandbox`（双入口 `index.ts/server.ts`、Playwright 动态懒加载 + 零浏览器 `FakeBrowserDriver`）、`@rakko/state-machines` CUA 护栏与 6 类断言 `evaluateCuaChecks`、Host Authority `/api/cua/:tool` + 11 项 Pi `cua_*` 工具与 Workflow `cua_action` 验收节点；`attachNoVnc` 在 Stage B3 明确返回 `{ supported: false }`，留待 Stage D6 补齐 `host_desktop` 与 Docker XFCE/noVNC 重型桌面沙箱  
> **所属服务**：`services/cua-sandbox` + `services/session-runtime`（`cua-external` 适配器）  
> **上游总览**：[docs/architecture.md](../architecture.md) · **关联方案**：[01-orca-collaboration.md](./01-orca-collaboration.md)、[02-workflow-and-teams.md](./02-workflow-and-teams.md)、[03-pi-harness-and-proxy.md](./03-pi-harness-and-proxy.md)

---

## 1. 设计目标与生态避坑

针对 GUI / 桌面 / 浏览器自动化（Computer Use Agent，简称 CUA），开源社区早期的 `cua-agent` / `cua-computer` 旧包已停止维护，现代架构已全面转向 **「标准驱动协议（`cua-driver` MCP / Browser CDP）+ 隔离桌面沙箱 + 任意多模态模型驱动」**。

本方案将 CUA 能力清晰解耦为两层，解决多 Agent 场景下的 **并行抢焦点、登录/验证码人工介入、带宽开销与安全审计** 四大难题：

```text
  任意多模态 Harness (Pi / Claude / Codex)     或     专用外部 CUA Harness (cua-external: UI-TARS/自研)
                   │                                                │
                   ▼ (MCP 工具模式：rakko_cua)                       ▼ (Adapter 驱动模式)
        ┌─────────────────────────────────────────────────────────────────────────┐
        │                  CuaCoordinator (services/cua-sandbox)                  │
        │  · 坐标归一化与 snapshot_id 防过时校验   · 感知哈希卡死检测               │
        │  · 敏感动作与 CAPTCHA 人工接管门禁      · 全步截图轨迹审计 (Timeline)    │
        │  · Control Lease 接管互斥              · 按需 WS->noVNC 代理            │
        └─────────┬─────────────────┬──────────────────────┬──────────────────────┘
                  ▼                 ▼                      ▼                      ▼
            browser_cdp        host_desktop          sandbox_docker        cua_sandbox_sdk
        (Playwright/Chrome)  (本机 cua-driver)  (Docker+Xvfb+cua-driver)   (预留跨OS VM沙箱)
        DOM优先 + 视觉兜底   全局互斥锁 + 虚拟屏    真并行 + 阅后即焚 + noVNC
```

---

## 2. 四种 `DesktopTarget` 隔离目标与并发策略

| 目标类型 | 适用场景 | 并发能力 | 隔离与安全机制 |
| --- | --- | --- | --- |
| **`browser_cdp`** | 网页操作、前端 E2E 视觉验收、表单与数据采集 | 多 BrowserContext 真并行 | **DOM/无障碍树优先 + 视觉坐标兜底**；优先点结构化元素，速度提升 5–10× 且大幅省 Vision Token |
| **`host_desktop`** | 操作用户本机已安装的桌面软件（如微信、Excel、原生 IDE） | **全局互斥（同节点同时仅 1 个）** | 对接默认 MIT 版 `cua-driver mcp`（已核实支持 macOS 14+ / **Windows** / Linux）；强制持有节点级 `HostFocusMutex`；macOS/Linux 优先独立虚拟屏，**Windows 须在已登录的交互式控制台或 RDP 会话运行**（不可跑在无头 Windows 服务账号下）；物理急停热键（`Esc×3` 或鼠标大幅移动）瞬间暂停交还人类 |
| **`sandbox_docker`** *(并行主力)* | **多 CUA Worker 并行测试、运营自动化、不信任页面浏览** | **N 个容器真并行（受节点配额限制）** | **按需拉起 + 阅后即焚（Ephemeral）**；非 root 用户、CPU/内存/PIDs/出站网段硬限额；按需挂载持久化浏览器 Profile 卷 |
| **`cua_sandbox_sdk`** *(预留槽)* | 需要真实 macOS / Windows 桌面软件的跨 OS 沙箱测试 | 多 VM 并行 | 预留标准 `DesktopTargetAdapter` 接口，后续直接对接 `trycua/cua` 官方跨 OS Sandbox SDK |

### 2.1 Docker 并行桌面沙箱规格、许可证红线与持久化 Profile 卷管理

> **许可证红线（已核实）**：`cua-driver` 的可选扩展 `cua-perception` 内含 **AGPL-3.0-only** 的 OmniParser 图标检测模型。本项目**明令禁止安装、打包或分发 `cua-perception`**（CI 依赖审计脚本对 AGPL 一律阻断），视觉定位统一走我们自己的 `vision-cua` 多模态模型组；同时对 `trycua/cua` 仅使用发布二进制与公开镜像，**不 vendor 源码**。

- **标准容器镜像与两条对接路径**（M0 Spike S6 二选一定型）：
  - 参考 `trycua/cua-xfce`（XFCE + VNC/noVNC 端口 `6901` + 沙箱守护进程 `cua-spacesd` gRPC 端口 `3211`，客户端需令牌）或自建精简镜像（Debian/Ubuntu Slim + `Xvfb` `1280×800×24` + `Openbox` + `Chromium` + `cua-driver` + `x11vnc/websockify`）。
  - 注意 `trycua/cua-xfce` 容器内默认运行的是 **`cua-spacesd`（gRPC）而非现成 MCP 端口**，因此 `CuaCoordinator` 预留两条适配路径：① 在容器内启动 `cua-driver mcp` 经 `docker exec` / 端口桥接 stdio MCP；② 直接对接 `cua-spacesd` gRPC 协议。两种方式均只监听容器回环，由 Execution Node 按需代理，绝不直接暴露公网端口。
  - 统一打标：`rakko.managed=true`、`rakko.workspace_id=<id>`、`rakko.cua_session_id=<id>`，方便异常退出后自动垃圾回收；若自建镜像须在 CI 生成 SBOM。
- **持久化浏览器 Profile 卷（登录态复用机制）**：
  - 常规任务使用纯临时空 Profile，任务结束随容器销毁（零污染）。
  - 需要复用已登录测试账号/后台会话的 QA 或运营流程，可在 Workspace 注册加密的命名 **Browser Profile（`profile_id`）**：
    - **读写挂载模式（`rw`）**：对 `profile_id` 加独占锁，同一时间仅 1 个沙箱可挂载并保存新 Cookie/LocalStorage；
    - **并发只读快照模式（`cow_clone`）**：多个并行 CUA Worker 同时需要同一测试账号登录态时，宿主在拉起容器前复制一份只读克隆目录供各容器独立使用，任务结束丢弃临时副本，既支持真并行又绝不损坏原始 Profile！

---

## 3. 标准 `rakko_cua` MCP 工具集与防偏移协议

宿主为启用 CUA 能力的会话动态挂载 `rakko_cua` MCP Server，屏蔽底层 4 种 `DesktopTarget` 差异：

| 工具名 | 核心入参 | 返回与安全约定 |
| --- | --- | --- |
| `cua_observe` | `include_dom_tree?: boolean`, `zoom_region?: { x, y, w, h }` | 返回最新 `snapshot_id`（短哈希）、归一化分辨率截图（WebP/PNG 压缩）、活跃窗口信息及可选交互元素索引表 `[#12 Button "提交"]` |
| `cua_click` | `snapshot_id`, `element_ref?`, `x?`, `y?`, `button?`, `count?` | **强制校验 `snapshot_id`**（若期间画面已发生大幅变动或人工接管过，提示重新观察防误点）；支持优先按 `element_ref` 点击 |
| `cua_type` | `snapshot_id`, `text`, `element_ref?`, `clear_first?`, `press_enter?` | 支持中文/Unicode 剪贴板安全输入；涉及密码字段时允许传入 `secret_ref` 由宿主注入，模型上下文不出现明文密码 |
| `cua_hotkey` | `keys: string[]` | 发送组合键（自动阻断容器逃逸或宿主机危险系统快捷键如 `Ctrl+Alt+Del`） |
| `cua_scroll` | `x?`, `y?`, `delta_x`, `delta_y` | 在指定区域或当前焦点的滚动操作 |
| `cua_drag` | `snapshot_id`, `from: {x,y}`, `to: {x,y}` | 拖拽滑块、调整窗口或画布元素 |
| `cua_open_url` | `url`, `wait_until?: 'load' \| 'networkidle'` | 在浏览器或沙箱打开目标地址（受域名白名单/黑名单策略检查） |
| `cua_wait` | `ms`（上限 10000ms）, `wait_for_change?: boolean` | 等待页面渲染或异步加载 |
| `cua_request_human_takeover` | `reason`, `category: 'captcha' \| 'login_2fa' \| 'sensitive_confirm' \| 'blocked'` | **核心合规工具**：主动挂起 CUA 循环、向 Web UI 推送高优接管提醒，等待真人完成验证后交还控制权 |
| `cua_assert` *(Stage B3)* | `checks: CuaCheck[]`（6 类断言） | 对当前观察状态执行确定性 DOM/文本/URL/控制台零报错断言，驱动应用自检与 SOP `cua_action` 卡关 |
| `cua_release` *(Stage B3)* | *(无，宿主按绑定释放)* | 主动释放当前会话持有的 `browser_cdp` 目标并回收浏览器上下文 |

### 坐标归一化铁律
- 无论底层显示器是 4K Retina（2× DPI）还是 `1920×1080`，`cua_observe` 输出给模型的图像统一缩放到确定的逻辑画布尺寸（如 `1280×800`）并在元信息中注明 `logicalSize`；
- `cua_click(x, y)` 收到逻辑坐标后，由驱动层按精确比例换算回物理像素，彻底消除不同分辨率/缩放比下的“点偏”顽疾。

---

## 4. 外部 / 自研 CUA Agent 接入（`HarnessKind: 'cua-external'`）

除让多模态 `pi` / Claude / Codex 通过 MCP 调 `rakko_cua` 外，如果团队希望引入专门微调的视觉 GUI Agent（如 **UI-TARS**、特定视觉模型 CUA Runner 或自研 Python CUA 服务），可通过 `AgentAdapter` 的 `cua-external` 适配器无缝编排：

1. **宿主分配目标**：Control Plane 先按策略分配好 `DesktopTarget`（如拉起一个 Docker 沙箱），并生成只对该次 CUA 会话有效的本地 `cua_target_endpoint`（暴露统一的截屏 + 动作执行 HTTP/MCP 接口）。
2. **标准外部服务协议**：外部 CUA 服务实现极简 3 个接口：
   - `POST /v1/tasks`（接收 `taskId`, `goal`, `cuaTargetEndpoint`, `maxSteps`, `callbackUrl`）
   - `POST /v1/tasks/:id/pause` / `resume` / `cancel`
   - SSE / Webhook 回推标准事件（`step.completed`、`human_takeover.requested`、`task.completed`、`task.failed`）
3. **统一纳入治理**：外部 CUA Agent 同样受 Orca 派单、Workflow `cua_action`、Timeline 截图审计、Control Lease 接管与预算护栏管控。

---

## 5. 按需实时看屏、人工接管与 Control Lease 时序

```mermaid
sequenceDiagram
    participant Agent as CUA Worker (Pi / External CUA)
    participant Cua as CuaCoordinator
    participant Box as Docker CUA Sandbox (Xvfb + cua-driver + noVNC)
    participant UI as Web UI (人类用户)

    Note over Cua,UI: 默认省带宽模式：仅推送每步动作前后截图至 Timeline
    Agent->>Cua: cua_click(snapshot_id, element_ref="#login")
    Cua->>Box: 执行点击 + 抓取动作后截图
    Box-->>Cua: screenshot_after + screen_hash
    Cua->>UI: stream.event(cua.timeline.step) [轻量缩略图]

    Note over Agent,UI: 遇到验证码 / 2FA / 登录门禁
    Agent->>Cua: cua_request_human_takeover(category="captcha", reason="需要完成人机验证")
    Cua->>Cua: 挂起 Agent 等待状态 -> 向 UI 推送待接管通知
    UI->>Cua: 点击「实时看屏并接管」-> 申请 Control Lease (cua:<id>)
    Cua->>Box: 按需激活 noVNC/websockify WS 代理通道
    UI<-->Box: 双向实时画面与键鼠流 (真人亲自完成验证/登录)
    UI->>Cua: 点击「完成并交还给 Agent」
    Cua->>Box: 关闭 noVNC 实时流 (省资源) + 抓取交还后的最新截图
    Cua->>Cua: 释放 Control Lease -> 更新有效 snapshot_id
    Cua-->>Agent: 返回 { resumed: true, latest_snapshot }，Agent 丝滑续跑
```

---

## 6. CUA 四重安全与稳定性护栏

1. **视觉轨迹全量审计（`cua_timeline_steps`）**：
   - 每一步动作在对象存储/本地目录保留压缩前/后截图（可配置保留天数自动过期清理），记录 `action`、坐标/元素、耗时、画面哈希，前端在时间轴上自动叠加红色点击准星与轨迹回放。
2. **感知哈希卡死检测（Stuck Loop Detector）**：
   - 每次动作后对屏幕计算轻量 64-bit 感知哈希（dHash）；若连续 4 次非等待类动作后的画面汉明距离均低于阈值（页面完全没动静），宿主向 Agent 注入明确卡死提示（提醒更换策略、滚动或检查弹窗）；若连续 7 次仍无进展，自动暂停并上报阻塞，绝不无限空转烧 Vision Token。
3. **敏感动作前置门禁**：
   - 结合 URL 域规则、DOM 按钮语义（如支付、结算、永久删除、发送邮件、修改权限）或高危配置，在 `cua_click` / `cua_type` 执行前自动拦截并弹 `human_gate` 确认卡。
4. **反爬 / CAPTCHA 合规红线**：
   - 提示词与系统策略硬性规定：遇到 CAPTCHA、人机校验、2FA、短信验证或账号登录拦截，**严禁尝试破解或绕过**，必须调用 `cua_request_human_takeover` 交由真人在 noVNC 界面完成。

---

## 7. 沙箱资源配额与孤儿容器回收（GC）

- **节点配额**：每个 Execution Node 声明 `max_concurrent_cua_sandboxes`（本机默认 2–4，团队服务器按核数配置）；超限时新 CUA 任务在调度层排队等待槽位，不把宿主机内存撑崩。
- **单容器硬限制**：默认 `--cpus=2 --memory=2g --pids-limit=256 --shm-size=512m`（防 Chromium `/dev/shm` 不足崩溃）。
- **孤儿容器清理**：Execution Node 启动时与每 5 分钟扫描带 `rakko.managed=true` 标签的容器，凡是不在活跃 `cua_sessions` 列表或已超最大存活时间的容器自动强制回收，零资源泄漏。

---

## 8. 自动化契约测试矩阵（CUA-01 ~ CUA-08）

| 编号 | 契约测试套件 | 验证核心不变量 |
| --- | --- | --- |
| **CUA-01** | `cuaCoordinateScaling.test.ts` | 不同 DPI（1×/2×）与非等比视口下，逻辑坐标 ↔ 物理像素换算误差 ≤ 1px |
| **CUA-02** | `cuaSnapshotStaleness.test.ts` | 画面变动或人工接管后，携带旧 `snapshot_id` 的点击被拒绝并提示重新 `cua_observe` |
| **CUA-03** | `cuaHostFocusMutex.test.ts` | 同一节点并发两个 `host_desktop` 任务严格串行互斥，无焦点争抢 |
| **CUA-04** | `cuaDockerParallelPool.test.ts` | 2 个 `sandbox_docker` CUA Worker 真并行执行互不干扰，结束后容器零残留 |
| **CUA-05** | `cuaProfileVolumeLock.test.ts` | 同一 `profile_id` 读写模式并发加锁互斥；`cow_clone` 并发克隆互不破坏源 Profile |
| **CUA-06** | `cuaHumanTakeoverLease.test.ts` | 触发 `cua_request_human_takeover` 挂起循环 → 申请 Control Lease 开 noVNC → 交还后关流释放 Lease 并续跑 |
| **CUA-07** | `cuaStuckHashDetector.test.ts` | 连续 4 次无画面变化注入告警，连续 7 次自动中断上报阻塞不空烧 Token |
| **CUA-08** | `cuaSecretRedaction.test.ts` | 通过 `secret_ref` 注入密码时，Timeline 审计日志与 Agent 事件流中绝不出现明文密码 |
