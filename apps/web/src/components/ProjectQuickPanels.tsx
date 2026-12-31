import { useEffect, useState } from 'react';
import type {
  ProjectAssetRecord,
  WikiIngestResult,
  WikiPageRecord,
  WorkflowRecord,
  WorktreeCreationPolicy,
} from '@rakko/contracts';
import type { SessionOnboardingCardMeta } from '@rakko/ui-session';

export function formatWorktreePolicyLabel(policy?: WorktreeCreationPolicy | null): string {
  if (policy === 'eager') return '始终新建';
  if (policy === 'direct') return '直写主目录';
  return '按需隔离';
}

export interface ProjectOnboardingContextInput {
  projectName: string;
  rootPath: string;
  isGit: boolean;
  branch?: string;
  worktreePolicy?: WorktreeCreationPolicy | null;
  wikiPages: ReadonlyArray<{ path: string }>;
  projectFlows: ReadonlyArray<{ name: string; slug: string }>;
  teammateCount: number;
}

/** Builds canonical assistant event payload for a newly created project's default control session (0 LLM token). */
export function buildProjectOnboardingEventData(input: ProjectOnboardingContextInput): {
  role: 'assistant';
  harness: string;
  text: string;
  onboardingCard: SessionOnboardingCardMeta;
} {
  const worktreePolicyLabel = formatWorktreePolicyLabel(input.worktreePolicy);
  const wikiPagesPreview = input.wikiPages.slice(0, 3).map((p) => p.path);
  const flowNames = input.projectFlows.slice(0, 4).map((f) => f.name);
  const branchText = input.isGit ? `Git 分支 \`${input.branch || 'main'}\` · Worktree ${worktreePolicyLabel}` : '本地目录';
  const wikiSummary =
    input.wikiPages.length > 0
      ? `已初始化 ${input.wikiPages.length} 页（${wikiPagesPreview.join(' / ')}）`
      : '已关联项目专属 LLM Wiki';
  const flowSummary =
    input.projectFlows.length > 0
      ? `已绑定 ${input.projectFlows.length} 个 SOP 流程（${flowNames.join('、')}）`
      : `暂未绑定 SOP 流程 · 工作区已有 ${input.teammateCount} 位可复用伙伴`;

  const text = [
    `项目「${input.projectName}」已创建就绪，当前已进入默认项目主控会话：`,
    `- 代码工作区：\`${input.rootPath}\`（${branchText}）`,
    `- 关联知识库：${input.projectName} · LLM Wiki（${wikiSummary}）`,
    `- 流程与伙伴：${flowSummary}`,
    '',
    '建议接下来的第一步：1) 发送首批 PRD/资料归档到知识库；2) 描述交付步骤生成项目 SOP 流程；3) 或直接开启 Orca 多 Agent 并行协同。',
  ].join('\n');

  return {
    role: 'assistant',
    harness: 'rakko',
    text,
    onboardingCard: {
      variant: 'project_onboarding',
      projectName: input.projectName,
      rootPath: input.rootPath,
      isGit: input.isGit,
      ...(input.branch ? { branch: input.branch } : {}),
      worktreePolicyLabel,
      wikiPageCount: input.wikiPages.length,
      ...(wikiPagesPreview.length > 0 ? { wikiPagesPreview } : {}),
      flowCount: input.projectFlows.length,
      ...(flowNames.length > 0 ? { flowNames } : {}),
      teammateCount: input.teammateCount,
    },
  };
}

/** Builds compact 1-line inherited context event payload for a new task under an existing project (0 LLM token). */
export function buildSubtaskContextEventData(input: Omit<ProjectOnboardingContextInput, 'teammateCount'>): {
  role: 'assistant';
  harness: string;
  text: string;
  onboardingCard: SessionOnboardingCardMeta;
} {
  const worktreePolicyLabel = formatWorktreePolicyLabel(input.worktreePolicy);
  const text = `已继承项目「${input.projectName}」上下文：知识库 ${input.wikiPages.length} 页 · 绑定流程 ${input.projectFlows.length} 个 · Worktree ${worktreePolicyLabel}${input.branch ? ` (${input.branch})` : ''}`;
  return {
    role: 'assistant',
    harness: 'rakko',
    text,
    onboardingCard: {
      variant: 'subtask_context',
      projectName: input.projectName,
      rootPath: input.rootPath,
      isGit: input.isGit,
      ...(input.branch ? { branch: input.branch } : {}),
      worktreePolicyLabel,
      wikiPageCount: input.wikiPages.length,
      flowCount: input.projectFlows.length,
    },
  };
}

export interface ProjectWikiQuickPanelProps {
  connected: boolean;
  projectId: string;
  projectName: string;
  pages: WikiPageRecord[];
  initialIngestOpenNonce?: number;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onPagesChanged: (pages: WikiPageRecord[]) => void;
  onExpandFull: () => void;
  onNotify: (msg: string) => void;
}

export function ProjectWikiQuickPanel({
  connected,
  projectId,
  projectName,
  pages,
  initialIngestOpenNonce = 0,
  invokeKmRpc,
  onPagesChanged,
  onExpandFull,
  onNotify,
}: ProjectWikiQuickPanelProps) {
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [selectedContent, setSelectedContent] = useState<string>('');
  const [loadingPage, setLoadingPage] = useState(false);
  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestTitle, setIngestTitle] = useState('');
  const [ingestBody, setIngestBody] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (initialIngestOpenNonce > 0) setIngestOpen(true);
  }, [initialIngestOpenNonce]);

  useEffect(() => {
    if (pages.length === 0) {
      setSelectedPath('');
      setSelectedContent('');
      return;
    }
    if (!selectedPath || !pages.some((p) => p.path === selectedPath)) {
      setSelectedPath(pages[0]!.path);
    }
  }, [pages, selectedPath]);

  useEffect(() => {
    if (!connected || !projectId || !selectedPath) return;
    let cancelled = false;
    setLoadingPage(true);
    void invokeKmRpc<WikiPageRecord | null>('wikiRead', { projectId, path: selectedPath })
      .then((res) => {
        if (!cancelled) setSelectedContent(res?.content ?? '');
      })
      .catch(() => {
        if (!cancelled) setSelectedContent('');
      })
      .finally(() => {
        if (!cancelled) setLoadingPage(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connected, projectId, selectedPath, invokeKmRpc]);

  const handleQuickIngest = async () => {
    const content = ingestBody.trim();
    if (!connected || !projectId || !content) return;
    const rawName = ingestTitle.trim() || `note-${new Date().toISOString().slice(0, 10)}.md`;
    const fileName = /\.[a-z0-9]+$/i.test(rawName) ? rawName : `${rawName}.md`;
    setBusy(true);
    try {
      const asset = await invokeKmRpc<ProjectAssetRecord>('assetPut', {
        projectId,
        name: fileName,
        kind: 'document',
        mimeType: 'text/markdown',
        textContent: content,
        tags: ['raw_context', 'quick_ingest'],
        indexInKb: true,
      });
      const res = await invokeKmRpc<WikiIngestResult>('wikiIngestRaw', {
        projectId,
        assetUriOrId: asset.uri,
        autoUpdateIndex: true,
      });
      const updated = await invokeKmRpc<WikiPageRecord[]>('wikiList', { projectId }).catch(() => pages);
      onPagesChanged(updated);
      setSelectedPath(res.sourcePagePath);
      setIngestTitle('');
      setIngestBody('');
      setIngestOpen(false);
      onNotify(`已归档 raw/${asset.name} 并同步索引至 ${res.sourcePagePath}`);
    } catch (err) {
      onNotify(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const activeMeta = pages.find((p) => p.path === selectedPath);

  return (
    <div className="rk-rp-stack" aria-label="项目知识库速览">
      <div className="rk-rp-head-row">
        <span className="rk-rp-sec-title rk-truncate">{projectName} · LLM Wiki</span>
        <div className="rk-rp-head-acts">
          <button
            type="button"
            className="rk-btn-ghost-sm"
            disabled={!connected || busy}
            onClick={() => setIngestOpen((v) => !v)}
          >
            + 快速入库
          </button>
          <button type="button" className="rk-btn-ghost-sm" onClick={onExpandFull}>
            全屏展开 ↗
          </button>
        </div>
      </div>

      {ingestOpen && (
        <div className="rk-flat-card" style={{ gap: 8 }}>
          <input
            type="text"
            className="rk-field"
            placeholder="资料标题，例如：结算对账 PRD v1"
            value={ingestTitle}
            disabled={busy}
            onChange={(e) => setIngestTitle(e.target.value)}
          />
          <textarea
            className="rk-field"
            rows={4}
            style={{ height: 'auto', padding: '8px 10px', resize: 'vertical' }}
            placeholder="粘贴需求说明、接口约束或背景要点，自动归档 raw/ 并更新总索引…"
            value={ingestBody}
            disabled={busy}
            onChange={(e) => setIngestBody(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="rk-btn-outline"
              disabled={busy}
              onClick={() => setIngestOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="rk-btn-solid"
              disabled={busy || !ingestBody.trim()}
              onClick={() => void handleQuickIngest()}
            >
              {busy ? '入库中…' : '写入知识库'}
            </button>
          </div>
        </div>
      )}

      {pages.length === 0 ? (
        <div className="rk-flat-card">
          <div style={{ fontSize: 13, fontWeight: 600 }}>暂无知识库页面</div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            点击上方「+ 快速入库」添加首批需求文档，或直接在对话中把资料发给 Agent 自动归档。
          </div>
        </div>
      ) : (
        <>
          <div className="rk-qp-list">
            {pages.map((p) => (
              <button
                key={p.path}
                type="button"
                className={`rk-qp-wiki-row${p.path === selectedPath ? ' active' : ''}`}
                onClick={() => setSelectedPath(p.path)}
              >
                <span className="font-mono rk-truncate">{p.path}</span>
                <span className="rk-pill">
                  {p.path.startsWith('raw/') ? 'Raw' : p.path.endsWith('log.md') ? 'Log' : `v${p.version}`}
                </span>
              </button>
            ))}
          </div>

          {activeMeta && (
            <div className="rk-flat-card" style={{ gap: 8 }}>
              <div className="rk-rp-head-row">
                <strong style={{ fontSize: 13 }} className="rk-truncate">
                  {activeMeta.title}
                </strong>
                <span className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                  {activeMeta.path}
                </span>
              </div>
              <pre className="rk-qp-code-preview">
                {loadingPage ? '读取中…' : selectedContent || '(页面内容为空)'}
              </pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export interface ProjectFlowsQuickPanelProps {
  projectName: string;
  flows: WorkflowRecord[];
  onGenerateInChat: () => void;
  onStartFlowInChat: (flow: WorkflowRecord) => void;
  onOpenCanvas: () => void;
}

export function ProjectFlowsQuickPanel({
  projectName,
  flows,
  onGenerateInChat,
  onStartFlowInChat,
  onOpenCanvas,
}: ProjectFlowsQuickPanelProps) {
  return (
    <div className="rk-rp-stack" aria-label="项目流程速览">
      <div className="rk-rp-head-row">
        <span className="rk-rp-sec-title rk-truncate">
          {projectName} · 流程（<span className="tabular-nums">{flows.length}</span>）
        </span>
        <button type="button" className="rk-btn-ghost-sm" onClick={onOpenCanvas}>
          全屏展开 ↗
        </button>
      </div>

      {flows.length === 0 ? (
        <>
          <div className="rk-flat-card" style={{ gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>尚未绑定 SOP 流程</strong>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              可在左侧对话直接描述交付步骤，由 Agent 生成可执行 DAG 流程，或打开画布可视化编排。
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="rk-btn-solid" onClick={onGenerateInChat}>
                ✦ 对话生成 SOP
              </button>
              <button type="button" className="rk-btn-outline" onClick={onOpenCanvas}>
                打开画布
              </button>
            </div>
          </div>

          <div className="rk-rp-sec-title">标准研发流示例</div>
          <div className="rk-flat-card" style={{ gap: 6 }}>
            <strong style={{ fontSize: 12.5 }}>需求 → 实现 → 审批（3 节点）</strong>
            <div className="rk-qp-dag-node">
              <span className="rk-qp-dag-dot" />
              <span>1. 需求拆解与入库</span>
              <span className="rk-pill" style={{ marginLeft: 'auto' }}>
                AI 架构师
              </span>
            </div>
            <div className="rk-qp-dag-arrow">↓</div>
            <div className="rk-qp-dag-node">
              <span className="rk-qp-dag-dot ok" />
              <span>2. Worktree 编码与单测</span>
              <span className="rk-pill" style={{ marginLeft: 'auto' }}>
                研发伙伴
              </span>
            </div>
            <div className="rk-qp-dag-arrow">↓</div>
            <div className="rk-qp-dag-node">
              <span className="rk-qp-dag-dot warn" />
              <span>3. Diff 审查与人工审批</span>
              <span className="rk-pill" style={{ marginLeft: 'auto' }}>
                审批卡点
              </span>
            </div>
          </div>
        </>
      ) : (
        flows.map((wf) => (
          <div key={wf.id} className="rk-flat-card" style={{ gap: 7 }}>
            <div className="rk-rp-head-row">
              <strong style={{ fontSize: 13 }} className="rk-truncate">
                {wf.name}
              </strong>
              <span className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                @{wf.slug}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {wf.definition.nodes.slice(0, 6).map((n, idx) => (
                <div key={n.id}>
                  {idx > 0 && <div className="rk-qp-dag-arrow">↓</div>}
                  <div className="rk-qp-dag-node">
                    <span
                      className={`rk-qp-dag-dot${n.type === 'human_gate' ? ' warn' : n.type === 'deterministic' ? ' ok' : ''}`}
                    />
                    <span className="rk-truncate">{n.label || n.id}</span>
                    <span className="rk-pill" style={{ marginLeft: 'auto' }}>
                      {n.type === 'human_gate' ? '人工审批' : n.type}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button type="button" className="rk-btn-solid" onClick={() => onStartFlowInChat(wf)}>
                对话启动
              </button>
              <button type="button" className="rk-btn-outline" onClick={onOpenCanvas}>
                画布编辑
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
