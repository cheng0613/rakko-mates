import { useState } from 'react';
import { microsToUsd, type PermissionMode, type RuntimeKind } from '@rakko/contracts';
import type { HostShellBridge, StreamEventMessage } from '@rakko/ui-host-sdk';

export interface SessionSummary {
  id: string;
  title: string;
  harness: RuntimeKind;
  modelGroup: string;
  permissionMode: PermissionMode;
  status: string;
}

export interface PendingApprovalItem {
  id: string;
  sessionId: string;
  toolName: string;
  riskLevel: string;
  reason: string;
}

export interface SessionWorkbenchProps {
  bridge: HostShellBridge;
  connected: boolean;
  activeSession: SessionSummary | null;
  availableHarnesses: RuntimeKind[];
  modelGroups: string[];
  events: StreamEventMessage[];
  streamingText: string;
  isStreaming: boolean;
  pendingApprovals: PendingApprovalItem[];
  onSendPrompt: (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    permissionMode: PermissionMode;
    orcaEnabled: boolean;
  }) => Promise<void>;
  onSwitchHarness: (toHarness: RuntimeKind) => Promise<void>;
  onResolveApproval: (approvalId: string, decision: 'approved' | 'denied') => Promise<void>;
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
    isStreaming,
    pendingApprovals,
    onSendPrompt,
    onSwitchHarness,
    onResolveApproval,
  } = props;

  const [draft, setDraft] = useState('');
  const [harness, setHarness] = useState<RuntimeKind>(activeSession?.harness ?? 'pi');
  const [modelGroup, setModelGroup] = useState<string>(activeSession?.modelGroup ?? 'standard');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    activeSession?.permissionMode ?? 'workspace-write',
  );
  const [orcaEnabled, setOrcaEnabled] = useState(false);

  const effectiveHarness = activeSession?.harness ?? harness;
  const harnessOptions: RuntimeKind[] =
    availableHarnesses.length > 0 ? availableHarnesses : ['pi', 'claude-code', 'codex', 'acp'];
  const groupOptions = modelGroups.length > 0 ? modelGroups : ['fast', 'standard', 'expert', 'vision-cua'];

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    await onSendPrompt({
      prompt: text,
      harness: effectiveHarness,
      modelGroup,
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
          <h1 className="rk-title">
            {activeSession ? activeSession.title : '任务导向工作台（Pi + 多 Harness 基座）'}
          </h1>
          <p className="rk-desc">
            引擎（Pi / Claude Code / Codex / ACP）、模型组与权限档位统一收口至底部输入胶囊；支持跨引擎双层 Handover 切换。
          </p>

          {pendingApprovals.length > 0 && (
            <div className="rk-stream-panel">
              <div className="rk-stream-header">
                <strong>待处理工具权限审批</strong>
                <span className="tabular-nums">{pendingApprovals.length} 项</span>
              </div>
              <div className="rk-drawer-body">
                {pendingApprovals.map((apr) => (
                  <div key={apr.id} className="rk-stream-row">
                    <span className="font-mono">{apr.toolName}</span>
                    <span className="rk-stream-body">
                      [{apr.riskLevel}] {apr.reason}
                    </span>
                    <button
                      type="button"
                      className="rk-capsule"
                      data-accent="true"
                      onClick={() => void onResolveApproval(apr.id, 'approved')}
                    >
                      批准
                    </button>
                    <button
                      type="button"
                      className="rk-capsule"
                      onClick={() => void onResolveApproval(apr.id, 'denied')}
                    >
                      拒绝
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(events.length > 0 || isStreaming) && (
            <div className="rk-stream-panel">
              <div className="rk-stream-header">
                <span>规范事件流（单调 seq · 断线 afterSeq 补发）</span>
                <span className="tabular-nums">事件数：{events.length}</span>
              </div>
              <ul className="rk-stream-list">
                {events.map((ev, idx) => {
                  const d = (ev.data ?? {}) as {
                    role?: string;
                    harness?: string;
                    text?: string;
                    error?: string;
                    costMicros?: number;
                    fromHarness?: string;
                    toHarness?: string;
                  };
                  const label = d.role ?? (ev.topic === 'session.handover.completed' ? 'handover' : ev.topic);
                  const bodyText =
                    ev.topic === 'session.handover.completed'
                      ? `引擎交接：${d.fromHarness} → ${d.toHarness}`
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
                      <span className="rk-stream-body">
                        {bodyText}
                        {d.costMicros !== undefined
                          ? `  ($${microsToUsd(d.costMicros).toFixed(6)})`
                          : ''}
                      </span>
                    </li>
                  );
                })}
                {isStreaming && (
                  <li className="rk-stream-row">
                    <span className="tabular-nums font-mono">···</span>
                    <span className="font-mono">assistant</span>
                    <span className="rk-stream-body">{streamingText || '正在思考...'}</span>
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
            placeholder="输入任务目标（回车发送，已接入多 Harness 与流式网关）..."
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
                  <option key={h} value={h}>
                    Harness: {h}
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

              <button
                type="button"
                className="rk-capsule"
                data-accent={orcaEnabled}
                onClick={() => setOrcaEnabled(!orcaEnabled)}
              >
                ⚡ Orca 协同
              </button>
            </div>
            <button type="button" className="rk-send-btn" onClick={() => void handleSubmit()}>
              发送
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
