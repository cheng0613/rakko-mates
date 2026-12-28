import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ChangeEvent } from 'react';
import { microsToUsd, type PermissionMode, type RuntimeKind } from '@rakko/contracts';
import type { HostShellBridge, StreamEventMessage } from '@rakko/ui-host-sdk';
import { MarkdownView } from './MarkdownView.js';

export interface SessionSummary {
  id: string;
  title: string;
  harness: RuntimeKind;
  modelGroup: string;
  workingDir: string;
  worktreeId?: string;
  permissionMode: PermissionMode;
  status: string;
}

export interface HarnessOption {
  kind: RuntimeKind;
  installed: boolean;
  source: 'managed' | 'path' | 'unavailable';
  version?: string;
  binaryPath?: string;
  capabilities?: {
    supportsSteer?: boolean;
    supportsResume?: boolean;
    supportsNativeMcp?: boolean;
    supportsPolicyHook?: boolean;
    supportsCompact?: boolean;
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

export interface AsyncQuestionItem {
  id: string;
  sessionId: string;
  prompt: string;
  options: string[];
  status: 'pending' | 'answered';
  answer?: string;
}

export interface SessionStatsSummary {
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  contextWindow: number;
  messageCount: number;
}

export interface PromptAttachment {
  name: string;
  mimeType: string;
  dataUrl?: string;
  textExcerpt?: string;
}

export interface SessionWorkbenchProps {
  bridge: HostShellBridge;
  connected: boolean;
  activeSession: SessionSummary | null;
  defaultWorkingDir?: string;
  defaultIsGit?: boolean;
  availableHarnesses: HarnessOption[];
  modelGroups: string[];
  events: StreamEventMessage[];
  streamingText: string;
  streamingThinking?: string;
  activeTools?: Array<{ toolCallId: string; toolName: string }>;
  isStreaming: boolean;
  pendingApprovals: PendingApprovalItem[];
  pendingQuestions?: AsyncQuestionItem[];
  sessionStats?: SessionStatsSummary | null;
  pendingExternalAttachments?: PromptAttachment[];
  onConsumeExternalAttachments?: () => void;
  onSendPrompt: (opts: {
    prompt: string;
    harness: RuntimeKind;
    modelGroup: string;
    workingDir: string;
    useWorktree: boolean;
    permissionMode: PermissionMode;
    attachments: PromptAttachment[];
  }) => Promise<void>;
  onUpdateSession?: (patch: { title?: string; modelGroup?: string; permissionMode?: PermissionMode }) => Promise<void>;
  onCompactSession?: () => Promise<void>;
  onSteerTurn?: (message: string) => Promise<void>;
  onInterruptTurn?: () => Promise<void>;
  onSwitchHarness: (toHarness: RuntimeKind) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: 'approved' | 'denied',
    opts?: { scope?: 'once' | 'session'; reason?: string },
  ) => Promise<void>;
  onAnswerQuestion?: (questionId: string, answer: string) => Promise<void>;
  onSearchFiles?: (workingDir: string, query: string) => Promise<string[]>;
  onReadFileExcerpt?: (workingDir: string, relPath: string) => Promise<string | null>;
  onNewTask?: () => void;
}

interface ToolStepItem {
  toolCallId: string;
  toolName: string;
  input?: unknown;
  output?: unknown;
  status: 'running' | 'ok' | 'error';
}

interface RenderedTurn {
  id: string;
  kind: 'user' | 'assistant' | 'system';
  harness?: string;
  text: string;
  thinking?: string;
  error?: string;
  costMicros?: number;
  attachments?: Array<{ name: string; mimeType: string }>;
  tools: ToolStepItem[];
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
  const ver = opt.version ? ` ${opt.version}` : '';
  if (opt.source === 'managed') return `${opt.kind}${ver} · 受管`;
  if (opt.source === 'path' || opt.installed) return `${opt.kind}${ver} · 本机`;
  return `${opt.kind} · 未安装`;
}

function groupEventsIntoTurns(events: StreamEventMessage[]): RenderedTurn[] {
  const turns: RenderedTurn[] = [];
  let pendingTools: ToolStepItem[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const d = (ev.data ?? {}) as Record<string, unknown>;

    if (ev.topic === 'tool.call.started') {
      pendingTools.push({
        toolCallId: String(d.toolCallId ?? `tc_${i}`),
        toolName: String(d.toolName ?? 'tool'),
        input: d.input,
        status: 'running',
      });
      continue;
    }

    if (ev.topic === 'tool.call.completed') {
      const id = String(d.toolCallId ?? '');
      const existing = pendingTools.find((t) => t.toolCallId === id && id !== '');
      if (existing) {
        existing.status = d.ok === false ? 'error' : 'ok';
        existing.output = d.output;
      } else {
        pendingTools.push({
          toolCallId: id || `tc_${i}`,
          toolName: String(d.toolName ?? 'tool'),
          output: d.output,
          status: d.ok === false ? 'error' : 'ok',
        });
      }
      continue;
    }

    if (ev.topic === 'session.handover.completed') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: `已切换执行引擎：${String(d.fromHarness ?? '')} → ${String(d.toHarness ?? '')}`,
        tools: [],
      });
      continue;
    }

    if (ev.topic === 'turn.interrupted') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text: '当前执行已由用户停止。',
        tools: pendingTools,
      });
      pendingTools = [];
      continue;
    }

    if (ev.topic === 'approval.requested' || ev.topic === 'approval.resolved') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text:
          ev.topic === 'approval.requested'
            ? `安全门禁拦截：${String(d.toolName ?? '')} — ${String(d.reason ?? '')}`
            : `权限审批结果：${String(d.toolName ?? '')} → ${d.status === 'approved' ? '已批准' : '已拒绝'}${d.scope === 'session' ? '（本会话放行）' : ''}`,
        tools: [],
      });
      continue;
    }

    if (ev.topic === 'question.async.created' || ev.topic === 'question.async.answered') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'system',
        text:
          ev.topic === 'question.async.created'
            ? `Agent 提问：${String(d.prompt ?? '')}`
            : `已回复提问：${String(d.answer ?? '')}`,
        tools: [],
      });
      continue;
    }

    const role = String(d.role ?? 'system');
    if (role === 'user') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'user',
        text: String(d.text ?? ''),
        ...(Array.isArray(d.attachments)
          ? { attachments: d.attachments as Array<{ name: string; mimeType: string }> }
          : {}),
        tools: [],
      });
      continue;
    }

    if (role === 'assistant') {
      turns.push({
        id: `ev_${ev.seq ?? i}`,
        kind: 'assistant',
        ...(typeof d.harness === 'string' ? { harness: d.harness } : {}),
        text: String(d.text ?? ''),
        ...(typeof d.thinking === 'string' && d.thinking ? { thinking: d.thinking } : {}),
        ...(typeof d.error === 'string' && d.error ? { error: d.error } : {}),
        ...(typeof d.costMicros === 'number' ? { costMicros: d.costMicros } : {}),
        tools: pendingTools,
      });
      pendingTools = [];
      continue;
    }

    turns.push({
      id: `ev_${ev.seq ?? i}`,
      kind: 'system',
      text: typeof d.error === 'string' ? '' : String(d.text ?? ''),
      ...(typeof d.error === 'string' ? { error: d.error } : {}),
      tools: pendingTools,
    });
    pendingTools = [];
  }

  if (pendingTools.length > 0) {
    turns.push({
      id: 'pending_tools',
      kind: 'assistant',
      text: '',
      tools: pendingTools,
    });
  }
  return turns;
}

/**
 * Enterprise-grade autonomous single-session workbench UI (Phase 1C · UX-08 ready).
 * Strictly uses @rakko/design-system CSS tokens and @rakko/ui-host-sdk HostShellBridge.
 */
export function SessionWorkbench(props: SessionWorkbenchProps) {
  const {
    bridge,
    connected,
    activeSession,
    defaultWorkingDir = '.',
    defaultIsGit = false,
    availableHarnesses,
    modelGroups,
    events,
    streamingText,
    streamingThinking = '',
    activeTools = [],
    isStreaming,
    pendingApprovals,
    pendingQuestions = [],
    sessionStats,
    pendingExternalAttachments = [],
    onConsumeExternalAttachments,
    onSendPrompt,
    onUpdateSession,
    onCompactSession,
    onSteerTurn,
    onInterruptTurn,
    onSwitchHarness,
    onResolveApproval,
    onAnswerQuestion,
    onSearchFiles,
    onReadFileExcerpt,
    onNewTask,
  } = props;

  const [draft, setDraft] = useState('');
  const [harness, setHarness] = useState<RuntimeKind>(activeSession?.harness ?? 'pi');
  const [modelGroup, setModelGroup] = useState<string>(activeSession?.modelGroup ?? 'standard');
  const [workingDir, setWorkingDir] = useState<string>(activeSession?.workingDir ?? defaultWorkingDir);
  const [useWorktree, setUseWorktree] = useState(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    activeSession?.permissionMode ?? 'workspace-write',
  );
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [denyReasons, setDenyReasons] = useState<Record<string, string>>({});
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [atSuggestions, setAtSuggestions] = useState<string[]>([]);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);

  const canvasRef = useRef<HTMLElement | null>(null);
  const stickToBottomRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!activeSession) {
      setWorkingDir(defaultWorkingDir);
    }
  }, [defaultWorkingDir, activeSession]);

  useEffect(() => {
    if (pendingExternalAttachments.length > 0) {
      setAttachments((prev) => [...prev, ...pendingExternalAttachments]);
      onConsumeExternalAttachments?.();
    }
  }, [pendingExternalAttachments, onConsumeExternalAttachments]);

  const effectiveHarness = activeSession?.harness ?? harness;
  const effectiveModelGroup = activeSession?.modelGroup ?? modelGroup;
  const effectivePermission = activeSession?.permissionMode ?? permissionMode;
  const effectiveWorkingDir = activeSession?.workingDir ?? workingDir;

  const harnessOptions: HarnessOption[] =
    availableHarnesses.length > 0
      ? availableHarnesses
      : [
          { kind: 'pi', installed: true, source: 'managed' },
          { kind: 'opencode', installed: false, source: 'unavailable' },
          { kind: 'claude-code', installed: false, source: 'unavailable' },
          { kind: 'codex', installed: false, source: 'unavailable' },
          { kind: 'acp', installed: false, source: 'unavailable' },
        ];
  const activeHarnessMeta = harnessOptions.find((h) => h.kind === effectiveHarness);
  const groupOptions = modelGroups.length > 0 ? modelGroups : ['fast', 'standard', 'expert', 'vision-cua'];

  const turns = useMemo(() => groupEventsIntoTurns(events), [events]);
  const lastUserPrompt = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]?.kind === 'user' && turns[i]!.text.trim()) return turns[i]!.text;
    }
    return '';
  }, [turns]);

  // Smart auto-scroll to bottom on new events or streaming chunks unless user scrolled up
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, streamingText, streamingThinking, activeTools.length, isStreaming]);

  const handleCanvasScroll = () => {
    const el = canvasRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
  };

  // Detect `@query` token at cursor end for instant workspace file autocomplete
  const handleDraftChange = (val: string) => {
    setDraft(val);
    const m = val.match(/(?:^|\s)@([^\s@]{1,64})$/);
    if (m && onSearchFiles && connected) {
      void onSearchFiles(effectiveWorkingDir || '.', m[1]!).then(setAtSuggestions).catch(() => setAtSuggestions([]));
    } else if (atSuggestions.length > 0) {
      setAtSuggestions([]);
    }
  };

  const applyAtSuggestion = async (relPath: string) => {
    setDraft((prev) => prev.replace(/@[^\s@]{1,64}$/, `@${relPath} `));
    setAtSuggestions([]);
    if (onReadFileExcerpt) {
      const excerpt = await onReadFileExcerpt(effectiveWorkingDir || '.', relPath);
      if (excerpt !== null) {
        setAttachments((prev) =>
          prev.some((a) => a.name === relPath)
            ? prev
            : [...prev, { name: relPath, mimeType: 'text/plain', textExcerpt: excerpt.slice(0, 8000) }],
        );
      }
    }
  };

  const readFileAsAttachment = (file: File) => {
    const reader = new FileReader();
    if (file.type.startsWith('image/')) {
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          { name: file.name || 'pasted-image.png', mimeType: file.type, dataUrl: String(reader.result ?? '') },
        ]);
      };
      reader.readAsDataURL(file);
    } else {
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          {
            name: file.name,
            mimeType: file.type || 'text/plain',
            textExcerpt: String(reader.result ?? '').slice(0, 12_000),
          },
        ]);
      };
      reader.readAsText(file);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          readFileAsAttachment(file);
        }
      }
    }
  };

  const handleFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    for (const f of files) readFileAsAttachment(f);
    e.target.value = '';
  };

  const handleSubmit = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? draft).trim();
    if (!text) return;

    // Built-in slash commands for power users
    if (!overridePrompt && text.startsWith('/')) {
      const cmd = text.toLowerCase();
      setDraft('');
      setAtSuggestions([]);
      if (cmd === '/compact' && onCompactSession) {
        await onCompactSession();
        return;
      }
      if (cmd === '/clear' && onNewTask) {
        onNewTask();
        return;
      }
      if (cmd === '/diff') {
        bridge.openRightSidebar('diff');
        return;
      }
      if (cmd === '/terminal') {
        bridge.openRightSidebar('terminal');
        return;
      }
      if (cmd === '/files') {
        bridge.openRightSidebar('files');
        return;
      }
    }

    if (!overridePrompt) setDraft('');
    setAtSuggestions([]);
    stickToBottomRef.current = true;

    if (isStreaming && onSteerTurn) {
      await onSteerTurn(text);
      return;
    }
    const toSend = [...attachments];
    setAttachments([]);
    await onSendPrompt({
      prompt: text,
      harness: effectiveHarness,
      modelGroup: effectiveModelGroup,
      workingDir: effectiveWorkingDir.trim() || '.',
      useWorktree: !activeSession && useWorktree,
      permissionMode: effectivePermission,
      attachments: toSend,
    });
  };

  const handleHarnessChange = async (nextHarness: RuntimeKind) => {
    setHarness(nextHarness);
    if (activeSession && connected && nextHarness !== activeSession.harness) {
      await onSwitchHarness(nextHarness);
    }
  };

  const handleModelGroupChange = async (nextGroup: string) => {
    setModelGroup(nextGroup);
    if (activeSession && connected && onUpdateSession && nextGroup !== activeSession.modelGroup) {
      await onUpdateSession({ modelGroup: nextGroup });
    }
  };

  const handlePermissionChange = async (nextPerm: PermissionMode) => {
    setPermissionMode(nextPerm);
    if (activeSession && connected && onUpdateSession && nextPerm !== activeSession.permissionMode) {
      await onUpdateSession({ permissionMode: nextPerm });
    }
  };

  const contextPct =
    sessionStats && sessionStats.contextWindow > 0
      ? Math.min(100, Math.round((sessionStats.contextTokens / sessionStats.contextWindow) * 100))
      : 0;

  return (
    <>
      <section ref={canvasRef} className="rk-canvas" onScroll={handleCanvasScroll}>
        <div className="rk-canvas-inner">
          {activeSession ? (
            <div className="rk-session-bar">
              <div className="rk-session-bar-left">
                <span className="font-mono rk-truncate">{activeSession.workingDir}</span>
                {activeSession.worktreeId && <span className="rk-badge-ok">Worktree 隔离</span>}
              </div>
              <div className="rk-session-bar-right">
                {sessionStats && (
                  <span className="rk-status-pill tabular-nums" title="当前会话上下文 Token 占用">
                    上下文 {Math.round(sessionStats.contextTokens / 1000)}k / {Math.round(sessionStats.contextWindow / 1000)}k ({contextPct}%)
                  </span>
                )}
                {onCompactSession && !isStreaming && (
                  <button
                    type="button"
                    className="rk-btn-icon"
                    title="压缩会话历史以释放上下文窗口 (/compact)"
                    onClick={() => void onCompactSession()}
                  >
                    压缩上下文
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="rk-welcome">
              <h1 className="rk-title">开始一个新任务</h1>
              <p className="rk-desc">
                选择目标项目与执行引擎（受管 Pi、本机 OpenCode / Claude Code / Codex / ACP），输入目标后 Agent 将自主读写代码、执行命令并受安全门禁保护。
              </p>
              <div className="rk-quick-hints">
                <span className="rk-status-pill font-mono">@文件名 引用代码</span>
                <span className="rk-status-pill font-mono">/compact 压缩上下文</span>
                <span className="rk-status-pill font-mono">/diff 查看变更</span>
                <span className="rk-status-pill font-mono">Ctrl+K 命令面板</span>
              </div>
            </div>
          )}

          {pendingApprovals.length > 0 && (
            <div className="rk-stream-panel rk-approval-panel">
              <div className="rk-stream-header">
                <strong>需要你确认高危操作（执行已暂停等待审批）</strong>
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
                      <code className="rk-code-inline font-mono">{formatCompactJson(apr.inputJson, 260)}</code>
                    )}
                    <input
                      className="rk-field"
                      placeholder="可选：填写拒绝理由或给 Agent 的替代建议..."
                      value={denyReasons[apr.id] ?? ''}
                      onChange={(e) => setDenyReasons((prev) => ({ ...prev, [apr.id]: e.target.value }))}
                    />
                    <div className="rk-capsules">
                      <button
                        type="button"
                        className="rk-capsule"
                        data-accent="true"
                        onClick={() => void onResolveApproval(apr.id, 'approved', { scope: 'once' })}
                      >
                        批准一次
                      </button>
                      <button
                        type="button"
                        className="rk-capsule"
                        onClick={() => void onResolveApproval(apr.id, 'approved', { scope: 'session' })}
                      >
                        本会话放行此工具
                      </button>
                      <button
                        type="button"
                        className="rk-capsule rk-capsule-danger"
                        onClick={() =>
                          void onResolveApproval(apr.id, 'denied', {
                            reason: denyReasons[apr.id]?.trim() || 'Denied by user',
                          })
                        }
                      >
                        拒绝拦截
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {pendingQuestions.length > 0 && onAnswerQuestion && (
            <div className="rk-stream-panel">
              <div className="rk-stream-header">
                <strong>Agent 需要你的决策输入</strong>
                <span className="tabular-nums">{pendingQuestions.length} 项</span>
              </div>
              <div className="rk-drawer-body">
                {pendingQuestions.map((q) => (
                  <div key={q.id} className="rk-approval-row">
                    <div>{q.prompt}</div>
                    {q.options.length > 0 && (
                      <div className="rk-capsules">
                        {q.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            className="rk-capsule"
                            data-accent="true"
                            onClick={() => void onAnswerQuestion(q.id, opt)}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="rk-capsules">
                      <input
                        className="rk-field"
                        placeholder="或输入自定义回复..."
                        value={questionDrafts[q.id] ?? ''}
                        onChange={(e) => setQuestionDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="rk-send-btn"
                        onClick={() => {
                          const ans = (questionDrafts[q.id] ?? '').trim();
                          if (ans) void onAnswerQuestion(q.id, ans);
                        }}
                      >
                        回复
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="rk-thread">
            {turns.map((turn) => {
              if (turn.kind === 'user') {
                return (
                  <article key={turn.id} className="rk-msg rk-msg-user">
                    <div className="rk-msg-body">{turn.text}</div>
                    {turn.attachments && turn.attachments.length > 0 && (
                      <div className="rk-capsules">
                        {turn.attachments.map((att, idx) => (
                          <span key={idx} className="rk-status-pill font-mono">
                            {att.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                );
              }

              if (turn.kind === 'system') {
                return (
                  <div key={turn.id} className={turn.error ? 'rk-notice rk-notice-error' : 'rk-notice'}>
                    <span>{turn.error ? `执行失败：${turn.error}` : turn.text}</span>
                    {turn.error && lastUserPrompt && !isStreaming && (
                      <button
                        type="button"
                        className="rk-capsule"
                        onClick={() => void handleSubmit(lastUserPrompt)}
                      >
                        重试上一轮
                      </button>
                    )}
                  </div>
                );
              }

              return (
                <article key={turn.id} className="rk-msg rk-msg-assistant">
                  {turn.thinking && (
                    <details className="rk-details">
                      <summary>思考过程</summary>
                      <div className="rk-thinking-text">{turn.thinking}</div>
                    </details>
                  )}

                  {turn.tools.length > 0 && (
                    <details className="rk-tools-box">
                      <summary className="rk-tools-summary tabular-nums">
                        <span>执行步骤（{turn.tools.length} 项工具调用）</span>
                        <span className="font-mono">
                          {turn.tools.map((t) => t.toolName).slice(0, 4).join(' → ')}
                          {turn.tools.length > 4 ? ' …' : ''}
                        </span>
                      </summary>
                      <div className="rk-tools-list">
                        {turn.tools.map((tool, ti) => (
                          <div key={`${tool.toolCallId}-${ti}`} className="rk-tool-step">
                            <div className="rk-approval-meta">
                              <span className={tool.status === 'error' ? 'rk-badge-danger font-mono' : 'rk-badge-ok font-mono'}>
                                {tool.status === 'error' ? '✕' : tool.status === 'running' ? '…' : '✓'}
                              </span>
                              <span className="font-mono">{tool.toolName}</span>
                              {tool.input !== undefined && (
                                <span className="font-mono rk-truncate">{formatCompactJson(tool.input, 120)}</span>
                              )}
                            </div>
                            {tool.output !== undefined && (
                              <details className="rk-details">
                                <summary>输出详情</summary>
                                <pre className="rk-pre font-mono">{formatCompactJson(tool.output, 1500)}</pre>
                              </details>
                            )}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {turn.error && (
                    <div className="rk-notice rk-notice-error">
                      <span>{turn.error}</span>
                      {lastUserPrompt && !isStreaming && (
                        <button type="button" className="rk-capsule" onClick={() => void handleSubmit(lastUserPrompt)}>
                          重试
                        </button>
                      )}
                    </div>
                  )}

                  {turn.text && <MarkdownView content={turn.text} />}

                  {turn.text && (
                    <div className="rk-msg-footer">
                      <span className="font-mono">{turn.harness ?? effectiveHarness}</span>
                      {turn.costMicros !== undefined && (
                        <span className="tabular-nums">${microsToUsd(turn.costMicros).toFixed(6)}</span>
                      )}
                      <button
                        type="button"
                        className="rk-btn-icon"
                        onClick={() => {
                          void navigator.clipboard?.writeText(turn.text).then(() => {
                            setCopiedTurnId(turn.id);
                            setTimeout(() => setCopiedTurnId(null), 1500);
                          });
                        }}
                      >
                        {copiedTurnId === turn.id ? '已复制' : '复制回答'}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}

            {isStreaming && (
              <article className="rk-msg rk-msg-assistant rk-msg-live">
                <div className="rk-live-status">
                  <span className="rk-dot" data-state="reconnecting" />
                  <span className="font-mono">{effectiveHarness}</span>
                  <span>
                    {activeTools.length > 0
                      ? `正在执行工具：${activeTools.map((t) => t.toolName).join(', ')}`
                      : '正在思考与生成...'}
                  </span>
                </div>
                {streamingThinking && (
                  <details className="rk-details" open>
                    <summary>思考过程</summary>
                    <div className="rk-thinking-text">{streamingThinking}</div>
                  </details>
                )}
                {streamingText && <MarkdownView content={streamingText} />}
              </article>
            )}
          </div>
        </div>
      </section>

      <div className="rk-composer-wrap">
        <div className="rk-composer">
          {atSuggestions.length > 0 && (
            <div className="rk-at-menu" role="listbox" aria-label="引用文件建议">
              {atSuggestions.slice(0, 8).map((file) => (
                <button
                  key={file}
                  type="button"
                  className="rk-nav-item font-mono"
                  onClick={() => void applyAtSuggestion(file)}
                >
                  @{file}
                </button>
              ))}
            </div>
          )}

          {attachments.length > 0 && (
            <div className="rk-capsules">
              {attachments.map((att, idx) => (
                <span key={`${att.name}-${idx}`} className="rk-status-pill font-mono">
                  {att.name}
                  <button
                    type="button"
                    className="rk-chip-x"
                    aria-label={`移除 ${att.name}`}
                    onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== idx))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            className="rk-composer-input"
            rows={2}
            placeholder={
              isStreaming
                ? '运行中：输入补充指令按回车插话 (Steer)，或点击右侧「停止」中断...'
                : '描述你的任务目标（支持粘贴截图/文件、@文件名 引用代码、/compact 压缩上下文）...'
            }
            value={draft}
            onChange={(e) => handleDraftChange(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          <input ref={fileInputRef} type="file" multiple hidden onChange={handleFilePick} />

          <div className="rk-composer-bar">
            <div className="rk-capsules">
              <button
                type="button"
                className="rk-capsule"
                title="附加代码文件或报错截图"
                onClick={() => fileInputRef.current?.click()}
              >
                + 附件
              </button>

              <select
                className="rk-capsule"
                aria-label="Harness 引擎选择"
                value={effectiveHarness}
                onChange={(e) => void handleHarnessChange(e.target.value as RuntimeKind)}
              >
                {harnessOptions.map((h) => (
                  <option key={h.kind} value={h.kind}>
                    {formatHarnessLabel(h)}
                  </option>
                ))}
              </select>

              <select
                className="rk-capsule"
                aria-label="模型组选择"
                value={effectiveModelGroup}
                onChange={(e) => void handleModelGroupChange(e.target.value)}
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
                value={effectivePermission}
                onChange={(e) => void handlePermissionChange(e.target.value as PermissionMode)}
              >
                <option value="read-only">只读模式</option>
                <option value="workspace-write">工作区写入</option>
                <option value="full-access">完全访问</option>
              </select>

              {!activeSession && (
                <>
                  <input
                    className="rk-capsule rk-dir-input font-mono"
                    aria-label="工作目录"
                    title="Agent 工作目录路径"
                    placeholder="工作目录"
                    value={workingDir}
                    onChange={(e) => setWorkingDir(e.target.value)}
                  />
                  {defaultIsGit && (
                    <button
                      type="button"
                      className="rk-capsule"
                      data-accent={useWorktree}
                      title="为该任务自动创建隔离的 Git Worktree 分支，不污染当前工作区"
                      onClick={() => setUseWorktree((v) => !v)}
                    >
                      {useWorktree ? '隔离 Worktree: 开' : '隔离 Worktree: 关'}
                    </button>
                  )}
                </>
              )}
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
