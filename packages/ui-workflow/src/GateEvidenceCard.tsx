import { useState } from 'react';
import { Check, ICON_STROKE, User } from '@rakko/design-system/icons';
import type {
  HumanGateDecision,
  WorkflowGateEvidence,
  WorkflowRunRecord,
} from '@rakko/contracts';

export interface GateEvidenceCardProps {
  run: WorkflowRunRecord;
  resolvedApprovers: Array<{ slug: string; displayName: string; title?: string; email?: string }>;
  evidence: WorkflowGateEvidence | null;
  loadingEvidence: boolean;
  gateComment: string;
  onGateCommentChange: (value: string) => void;
  rejectTargetId: string;
  onRejectTargetChange: (nodeId: string) => void;
  busy: boolean;
  onDecision: (decision: HumanGateDecision) => void;
  onRefreshEvidence?: () => void;
  onOpenPreviewUrl?: (url: string) => void;
  onDrillChildRun?: (childRunId: string) => void;
  compact?: boolean;
}

function renderUnifiedDiffLines(diffText: string, maxHeight: number) {
  const lines = diffText.split(/\r?\n/);
  return (
    <div className="rk-diff-lines font-mono" style={{ maxHeight }}>
      {lines.map((line, i) => {
        const cls =
          line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
            ? 'hunk'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'remove'
                : 'context';
        return (
          <div key={i} className={`rk-diff-line ${cls}`}>
            <span className="rk-diff-text">{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * B2.6-A: Same-Screen Human Gate Review Evidence + Approve / Reject-to-Node Card.
 * Embeds Code Git Diff, Wiki Revision Diffs, and Preview Sandbox links right alongside decision actions.
 */
export function GateEvidenceCard({
  run,
  resolvedApprovers,
  evidence,
  loadingEvidence,
  gateComment,
  onGateCommentChange,
  rejectTargetId,
  onRejectTargetChange,
  busy,
  onDecision,
  onRefreshEvidence,
  onOpenPreviewUrl,
  onDrillChildRun,
  compact,
}: GateEvidenceCardProps) {
  const [evTab, setEvTab] = useState<'diff' | 'wiki' | 'preview'>('diff');

  const diffFilesCount = evidence?.changedFiles.length ?? 0;
  const wikiCount = evidence?.wikiChanges.length ?? 0;
  const previewCount = (evidence?.previewUrls.length ?? run.previewUrls.length) + (evidence?.previewAssetUris.length ?? run.previewAssetUris.length);

  return (
    <div className={compact ? 'rk-wf-section-card' : 'rk-flat-card'}>
      <div className="rk-approval-head">
        <strong style={{ fontSize: 13 }}>
          人工审阅关卡 · {run.pendingGateNodeId ?? '预算追加确认'}
        </strong>
        <div className="rk-capsules">
          {evidence?.childRunId && onDrillChildRun && (
            <button
              type="button"
              className="rk-btn-ghost-sm font-mono"
              onClick={() => onDrillChildRun(evidence.childRunId!)}
            >
              子运行 {evidence.childRunId.slice(-6)} ↗
            </button>
          )}
          <span className="rk-pill-warn">等待裁决</span>
        </div>
      </div>

      {resolvedApprovers.length > 0 && (
        <div className="rk-capsules">
          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>指派审批人：</span>
          {resolvedApprovers.map((ap) => (
            <span key={ap.slug} className="rk-pill">
              <User size={12} strokeWidth={ICON_STROKE} />
              <span>
                {ap.displayName} (@{ap.slug}
                {ap.title ? ` · ${ap.title}` : ''})
              </span>
            </span>
          ))}
        </div>
      )}

      {/* Same-screen Evidence Tabs */}
      <div className="rk-approval-head">
        <div className="rk-gate-evidence-tabs">
          <button
            type="button"
            className={evTab === 'diff' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setEvTab('diff')}
          >
            代码变更 ({diffFilesCount})
          </button>
          <button
            type="button"
            className={evTab === 'wiki' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setEvTab('wiki')}
          >
            Wiki 变动 ({wikiCount})
          </button>
          <button
            type="button"
            className={evTab === 'preview' ? 'rk-btn-solid' : 'rk-btn-ghost-sm'}
            onClick={() => setEvTab('preview')}
          >
            预览与产物 ({previewCount})
          </button>
        </div>
        {onRefreshEvidence && (
          <button
            type="button"
            className="rk-btn-ghost-sm"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            disabled={loadingEvidence}
            onClick={onRefreshEvidence}
          >
            {loadingEvidence ? '采集…' : '刷新'}
          </button>
        )}
      </div>

      {evTab === 'diff' && (
        <div>
          {loadingEvidence && !evidence ? (
            <div className="rk-sb-empty-hint">正在采集工作区 Git Diff 证据…</div>
          ) : evidence && (evidence.changedFiles.length > 0 || evidence.gitDiff) ? (
            <div className="rk-rp-stack" style={{ gap: 6 }}>
              {evidence.gitBranch && (
                <div className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                  分支: {evidence.gitBranch} · {evidence.changedFiles.length} 个变更文件
                </div>
              )}
              {evidence.changedFiles.length > 0 && (
                <div className="rk-capsules">
                  {evidence.changedFiles.slice(0, 8).map((f) => (
                    <span key={f} className="rk-wf-node-badge font-mono">
                      {f}
                    </span>
                  ))}
                </div>
              )}
              {evidence.gitDiff && renderUnifiedDiffLines(evidence.gitDiff, compact ? 156 : 230)}
            </div>
          ) : (
            <div className="rk-sb-empty-hint">当前工作区暂无未提交代码变更（可在「Wiki 变动」或「预览与产物」核验）。</div>
          )}
        </div>
      )}

      {evTab === 'wiki' && (
        <div className="rk-rp-stack" style={{ gap: 6 }}>
          {evidence && evidence.wikiChanges.length > 0 ? (
            evidence.wikiChanges.map((wc) => (
              <div key={`${wc.path}-${wc.version}`} className="rk-wf-list-item">
                <div className="rk-approval-head">
                  <span className="font-mono" style={{ fontSize: 11.5, fontWeight: 500 }}>
                    {wc.path}@v{wc.version}
                  </span>
                  <span className="rk-pill">{wc.title}</span>
                </div>
                {wc.summary && <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{wc.summary}</div>}
                {wc.diffPreview && renderUnifiedDiffLines(wc.diffPreview, 130)}
              </div>
            ))
          ) : (
            <div className="rk-sb-empty-hint">本次运行尚未产生新的项目 Wiki 修订记录。</div>
          )}
        </div>
      )}

      {evTab === 'preview' && (
        <div className="rk-rp-stack" style={{ gap: 6 }}>
          {(evidence?.previewUrls ?? run.previewUrls).length > 0 && (
            <div className="rk-capsules">
              {(evidence?.previewUrls ?? run.previewUrls).map((url) => (
                <button
                  key={url}
                  type="button"
                  className="rk-btn-outline font-mono"
                  onClick={() => (onOpenPreviewUrl ? onOpenPreviewUrl(url) : window.open(url, '_blank', 'noopener'))}
                >
                  打开隔离预览沙箱 ↗
                </button>
              ))}
            </div>
          )}
          {(evidence?.previewAssetUris ?? run.previewAssetUris).length > 0 ? (
            <div className="rk-capsules">
              {(evidence?.previewAssetUris ?? run.previewAssetUris).map((uri) => (
                <span key={uri} className="rk-pill font-mono">
                  {uri}
                </span>
              ))}
            </div>
          ) : (evidence?.previewUrls ?? run.previewUrls).length === 0 ? (
            <div className="rk-sb-empty-hint">暂无 Preview 沙箱或归档产物。</div>
          ) : null}
        </div>
      )}

      <textarea
        className="rk-field"
        rows={2}
        placeholder="审批结论或打回返工的具体修改意见…"
        value={gateComment}
        onChange={(e) => onGateCommentChange(e.target.value)}
      />

      <div className="rk-capsules">
        <button
          type="button"
          className="rk-btn-solid"
          disabled={busy}
          onClick={() => onDecision('approve')}
        >
          <Check size={13} strokeWidth={ICON_STROKE} />
          <span>审批通过</span>
        </button>
        <select
          className="rk-field"
          style={{ width: compact ? 150 : 185 }}
          value={rejectTargetId}
          onChange={(e) => onRejectTargetChange(e.target.value)}
        >
          {run.definitionSnapshot.nodes
            .filter((n) => n.id !== run.pendingGateNodeId)
            .map((n) => (
              <option key={n.id} value={n.id}>
                打回至：{n.label ?? n.id}
              </option>
            ))}
        </select>
        <button
          type="button"
          className="rk-btn-outline"
          disabled={busy || !rejectTargetId}
          onClick={() => onDecision('reject_to_node')}
        >
          打回返工（续接上下文）
        </button>
        <button
          type="button"
          className="rk-btn-danger"
          disabled={busy}
          onClick={() => onDecision('reject_fail')}
        >
          拒绝终止
        </button>
      </div>
    </div>
  );
}
