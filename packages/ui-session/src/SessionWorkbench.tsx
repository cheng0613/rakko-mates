import { useState } from 'react';
import { microsToUsd, type PermissionMode, type RuntimeKind } from '@rakko/contracts';
import type { HostShellBridge, StreamEventMessage } from '@rakko/ui-host-sdk';

export interface SessionSummary {
  id: string;
  title: string;
  harness: RuntimeKind;
  modelGroup: string;
  workingDir: string;
  permissionMode: PermissionMode;
  status: string;
}

export interface HarnessOption {
  kind: RuntimeKind;
  installed: boolean;
  source: 'managed' | 'path' | 'unavailable';
  capabilities?: {
    supportsSteer?: boolean;
    supportsResume?: boolean;
    supportsNativeMcp?: boolean;
    supportsPolicyHook?: boolean;
  };
}

export interface PendingApprovalItem {
  id: string;
  sessionId: string;
  toolName: string;
  inputJson?: string;
  riskLevel: string;
  reason: string;
}

export interface SessionWorkbenchProps {
  bridge: HostShellBridge;
  connected: boolean;
  activeSession: SessionSummary | null;
  availableHarnesses: HarnessOption[];
  modelGroups: string[];
  events: StreamEventMessage[];
  streamingText: string;
  streamingThinking?: string;
  isStreaming: boolean;
  pendingApprovals: PendingApprovalItem[];
  onSendPrompt: (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    workingDir: string;
    permissionMode: PermissionMode;
    orcaEnabled: boolean;
  }) => Promise<void>;
  onSteerTurn?: (message: string) => Promise<void>;
  onInterruptTurn?: () => Promise<void>;
  onSwitchHarness: (toHarness: RuntimeKind) => Promise<void>;
  onResolveApproval: (approvalId: string, decision: 'approved' | 'denied') => Promise<void>;
}

function formatCompactJson(value: unknown, maxLen = 220): string {
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!raw) return '';
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw;
  } catch {
    return String(value);
  }
}

function formatHarnessLabel(opt: HarnessOption): string {
  if (opt.source === 'managed') return `${opt.kind} (受管就绪)`;
  if (opt.source === 'path' || opt.installed) return `${opt.kind} (本机已装)`;
  return `${opt.kind} (未安装)`;
}

/**
 * Autonomous single-session workbench UI (M1-06 · UX-08 ready).
 * Uses exclusively @rakko/design-system CSS tokens and @rakko/ui-host-sdk HostShellBridge.
 */
export function SessionWorkbench(props: SessionWorkbenchProps) {
  const {
    connected,
    activeSession,
    availableHarnesses,
    modelGroups,
    events,
    streamingText,
    streamingThinking = '',
    isStreaming,
    pendingApprovals,
    onSendPrompt,
    onSteerTurn,
    onInterruptTurn,
    onSwitchHarness,
    onResolveApproval,
  } = props;

  const [draft, setDraft] = useState('');
  const [harness, setHarness] = useState<RuntimeKind>(activeSession?.harness ?? 'pi');
  const [modelGroup, setModelGroup] = useState<string>(activeSession?.modelGroup ?? 'standard');
  const [workingDir, setWorkingDir] = useState<string>(activeSession?.workingDir ?? '.');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    activeSession?.permissionMode ?? 'workspace-write',
  );
  const [orcaEnabled, setOrcaEnabled] = useState(false);

  const effectiveHarness = activeSession?.harness ?? harness;
  const effectiveWorkingDir = activeSession?.workingDir ?? workingDir;
  const harnessOptions: HarnessOption[] =
    availableHarnesses.length > 0
      ? availableHarnesses
      : [
          { kind: 'pi', installed: true, source: 'managed' },
          { kind: 'claude-code', installed: false, source: 'unavailable' },
          { kind: 'codex', installed: false, source: 'unavailable' },
          { kind: 'acp', installed: false, source: 'unavailable' },
        ];
  const activeHarnessMeta = harnessOptions.find((h) => h.kind === effectiveHarness);
  const groupOptions = modelGroups.length > 0 ? modelGroups : ['fast', 'standard', 'expert', 'vision-cua'];

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    if (isStreaming && onSteerTurn) {
      await onSteerTurn(text);
      return;
    }
    await onSendPrompt({
      prompt: text,
      harness: effectiveHarness,
      modelGroup,
      workingDir: effectiveWorkingDir.trim() || '.',
      permissionMode,
      orcaEnabled,
    });
  };

  const handleHarnessChange = async (nextHarness: RuntimeKind) => {
    setHarness(nextHarness);
    if (activeSession && connected && nextHarness !== activeSession.harness) {
      await onSwitchHarness(nextHarness);
    }
  };

  return (
    <>
      <section className="rk-canvas">
        <div className="rk-canvas-inner">
          <div className="rk-session-head">
            <h1 className="rk-title">
              {activeSession ? activeSession.title : '任务导向工作台（Pi + 多 Harness 通用基座）'}
            </h1>
            {activeSession && (
              <span className="rk-status-pill font-mono">
                {activeSession.harness} · {activeSession.workingDir}
              </span>
            )}
          </div>
          <p className="rk-desc">
            引擎（受管 Pi / 本机 Claude Code / Codex / ACP）、工作目录、模型组与权限档位统一收口至底部输入胶囊；支持跨引擎双层 Handover 与实时阻断审批。
          </p>

          {pendingApprovals.length > 0 && (
            <div className="rk-stream-panel rk-approval-panel">
              <div className="rk-stream-header">
                <strong>待处理工具权限审批（Agent 执行已暂停等待裁决）</strong>
                <span className="tabular-nums">{pendingApprovals.length} 项</span>
              </div>
              <div className="rk-drawer-body">
                {pendingApprovals.map((apr) => (
                  <div key={apr.id} className="rk-approval-row">
                    <div className="rk-approval-meta">
                      <span className="font-mono">{apr.toolName}</span>
                      <span className="rk-badge-warn">[{apr.riskLevel}]</span>
                      <span>{apr.reason}</span>
                    </div>
                    {apr.inputJson && (
                      <code className="rk-code-inline font-mono">{formatCompactJson(apr.inputJson, 200)}</code>
                    )}
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-capsule"
                        data-accent="true"
                        onClick={() => void onResolveApproval(apr.id, 'approved')}
                      >
                        批准放行
                      </button>
                      <button
                        type="button"
                        className="rk-capsule rk-capsule-danger"
                        onClick={() => void onResolveApproval(apr.id, 'denied')}
                      >
                        拒绝拦截
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(events.length > 0 || isStreaming) && (
            <div className="rk-stream-panel">
              <div className="rk-stream-header">
                <span>规范事件流（单调 seq · 断线 afterSeq 无感补发）</span>
                <span className="tabular-nums">事件数：{events.length}</span>
              </div>
              <ul className="rk-stream-list">
                {events.map((ev, idx) => {
                  const d = (ev.data ?? {}) as {
                    role?: string;
                    harness?: string;
                    text?: string;
                    thinking?: string;
                    error?: string;
                    costMicros?: number;
                    fromHarness?: string;
                    toHarness?: string;
                    toolName?: string;
                    input?: unknown;
                    output?: unknown;
                    ok?: boolean;
                    reason?: string;
                    status?: string;
                  };

                  if (ev.topic === 'tool.call.started') {
                    return (
                      <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row rk-tool-row">
                        <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                        <span className="font-mono rk-tool-tag">tool·call</span>
                        <div className="rk-stream-body">
                          <span className="font-mono">{d.toolName ?? 'tool'}</span>
                          {d.input !== undefined && (
                            <code className="rk-code-inline font-mono">{formatCompactJson(d.input, 180)}</code>
                          )}
                        </div>
                      </li>
                    );
                  }

                  if (ev.topic === 'tool.call.completed') {
                    return (
                      <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row rk-tool-row">
                        <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                        <span className={d.ok === false ? 'font-mono rk-badge-danger' : 'font-mono rk-badge-ok'}>
                          {d.ok === false ? 'tool·err' : 'tool·ok'}
                        </span>
                        <div className="rk-stream-body">
                          <span className="font-mono">{d.toolName ?? 'tool'}</span>
                          {d.output !== undefined && (
                            <details className="rk-details">
                              <summary>查看工具输出</summary>
                              <pre className="rk-pre font-mono">{formatCompactJson(d.output, 1200)}</pre>
                            </details>
                          )}
                        </div>
                      </li>
                    );
                  }

                  if (ev.topic === 'approval.requested' || ev.topic === 'approval.resolved') {
                    return (
                      <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row">
                        <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                        <span className="font-mono rk-badge-warn">policy</span>
                        <span className="rk-stream-body">
                          {ev.topic === 'approval.requested'
                            ? `请求人工审批：${d.toolName ?? ''} (${d.reason ?? ''})`
                            : `审批已裁决：${d.toolName ?? ''} → ${d.status ?? ''}`}
                        </span>
                      </li>
                    );
                  }

                  const label = d.role ?? (ev.topic === 'session.handover.completed' ? 'handover' : ev.topic);
                  const bodyText =
                    ev.topic === 'session.handover.completed'
                      ? `引擎交接：${d.fromHarness} → ${d.toHarness}`
                      : ev.topic === 'turn.interrupted'
                        ? `轮次已中断 (${d.reason ?? 'user_interrupt'})`
                        : d.error
                          ? `错误：${d.error}`
                          : (d.text ?? JSON.stringify(ev.data));
                  return (
                    <li key={`${ev.subscriptionId}-${ev.seq ?? idx}`} className="rk-stream-row">
                      <span className="tabular-nums font-mono">#{ev.seq ?? '-'}</span>
                      <span className="font-mono">
                        {label}
                        {d.harness ? `·${d.harness}` : ''}
                      </span>
                      <div className="rk-stream-body">
                        {d.thinking && (
                          <details className="rk-details">
                            <summary>思考过程</summary>
                            <div className="rk-thinking-text">{d.thinking}</div>
                          </details>
                        )}
                        <div>
                          {bodyText}
                          {d.costMicros !== undefined ? (
                            <span className="tabular-nums"> (${microsToUsd(d.costMicros).toFixed(6)})</span>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  );
                })}
                {isStreaming && (
                  <li className="rk-stream-row">
                    <span className="tabular-nums font-mono">···</span>
                    <span className="font-mono">{effectiveHarness}</span>
                    <div className="rk-stream-body">
                      {streamingThinking && (
                        <details className="rk-details" open>
                          <summary>思考中...</summary>
                          <div className="rk-thinking-text">{streamingThinking}</div>
                        </details>
                      )}
                      <div>{streamingText || 'Agent 正在自主规划与调用工具...'}</div>
                    </div>
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
      </section>

      <div className="rk-composer-wrap">
        <div className="rk-composer">
          <textarea
            className="rk-composer-input"
            rows={2}
            placeholder={
              isStreaming
                ? 'Agent 运行中：输入补充指令按回车插话 (Steer)，或点击右侧「停止」中断...'
                : '输入任务目标（回车发送，Agent 将自主读写工作区、执行命令并受策略门禁保护）...'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
          <div className="rk-composer-bar">
            <div className="rk-capsules">
              <select
                className="rk-capsule"
                aria-label="Harness 引擎选择"
                value={effectiveHarness}
                onChange={(e) => void handleHarnessChange(e.target.value as RuntimeKind)}
              >
                {harnessOptions.map((h) => (
                  <option key={h.kind} value={h.kind}>
                    Harness: {formatHarnessLabel(h)}
                  </option>
                ))}
              </select>

              <select
                className="rk-capsule"
                aria-label="模型组选择"
                value={modelGroup}
                onChange={(e) => setModelGroup(e.target.value)}
              >
                {groupOptions.map((g) => (
                  <option key={g} value={g}>
                    Model: {g}
                  </option>
                ))}
              </select>

              <select
                className="rk-capsule"
                aria-label="权限档位选择"
                value={permissionMode}
                onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
              >
                <option value="read-only">read-only</option>
                <option value="workspace-write">workspace-write</option>
                <option value="full-access">full-access</option>
              </select>

              {!activeSession && (
                <input
                  className="rk-capsule rk-dir-input font-mono"
                  aria-label="工作目录"
                  title="Agent 工作目录路径"
                  placeholder="工作目录 (默认 .)"
                  value={workingDir}
                  onChange={(e) => setWorkingDir(e.target.value)}
                />
              )}

              <button
                type="button"
                className="rk-capsule"
                data-accent={orcaEnabled}
                onClick={() => setOrcaEnabled(!orcaEnabled)}
              >
                Orca 协同
              </button>
            </div>

            <div className="rk-capsules">
              {isStreaming && onInterruptTurn && (
                <button
                  type="button"
                  className="rk-capsule rk-capsule-danger"
                  onClick={() => void onInterruptTurn()}
                >
                  停止
                </button>
              )}
              <button
                type="button"
                className="rk-send-btn"
                disabled={
                  isStreaming &&
                  (!onSteerTurn || activeHarnessMeta?.capabilities?.supportsSteer === false || !draft.trim())
                }
                onClick={() => void handleSubmit()}
              >
                {isStreaming ? '插话' : '发送'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
