import { useEffect, useMemo, useRef, useState } from 'react';
import type { CrossProjectSearchHit } from '@rakko/contracts';
import { ProjectKnowledgeWorkbench } from './ProjectKnowledgeWorkbench.js';

export interface KnowledgeHubProjectItem {
  id: string;
  name: string;
  rootPath: string;
  archivedAtMs?: number;
  updatedAtMs?: number;
}

export interface KnowledgeHubViewProps {
  connected: boolean;
  projects: KnowledgeHubProjectItem[];
  activeProjectId?: string;
  onSelectProject: (projectId: string) => void;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  invokeWorkflowRpc?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onNotice?: (msg: string) => void;
}

/**
 * Autonomous Knowledge Base Hub (B2.9 · @rakko/ui-knowledge).
 * Supports cross-project search across active & archived projects plus the 3-view
 * (Workflow Nodes · Summary Tiers · Knowledge Graph) project workbench.
 */
export function KnowledgeHubView({
  connected,
  projects,
  activeProjectId,
  onSelectProject,
  invokeKmRpc,
  invokeWorkflowRpc,
  onNotice,
}: KnowledgeHubViewProps) {
  const [selectedScope, setSelectedScope] = useState<'all' | string>(activeProjectId || projects[0]?.id || 'all');
  const [globalQuery, setGlobalQuery] = useState('');
  const [globalHits, setGlobalHits] = useState<CrossProjectSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<{ path?: string; assetUri?: string }>({});

  const prevActiveProjectRef = useRef<string | undefined>(activeProjectId);

  useEffect(() => {
    if (
      activeProjectId &&
      activeProjectId !== prevActiveProjectRef.current &&
      projects.some((p) => p.id === activeProjectId)
    ) {
      setSelectedScope(activeProjectId);
    }
    prevActiveProjectRef.current = activeProjectId;
  }, [activeProjectId, projects]);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archivedAtMs), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => Boolean(p.archivedAtMs)), [projects]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const selectedProject = selectedScope !== 'all' ? projectMap.get(selectedScope) ?? null : null;

  const runGlobalSearch = async () => {
    const q = globalQuery.trim();
    if (!connected || !q) {
      setGlobalHits([]);
      return;
    }
    setSearching(true);
    try {
      const hits = await invokeKmRpc<CrossProjectSearchHit[]>('wikiSearchAcrossProjects', {
        query: q,
        limit: 40,
      });
      setGlobalHits(hits);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="rk-kh-shell">
      <aside className="rk-kh-rail" aria-label="知识库项目切换">
        <div className="rk-kh-rail-head">
          <strong style={{ fontSize: 13 }}>知识库 · LLM Wiki</strong>
          <span className="rk-pill font-mono" style={{ fontSize: 10 }}>
            3 层 · 图谱
          </span>
        </div>

        <button
          type="button"
          className={`rk-wf-list-item${selectedScope === 'all' ? ' active' : ''}`}
          onClick={() => {
            setSelectedScope('all');
            setJumpTarget({});
          }}
        >
          <div style={{ fontWeight: 600, fontSize: 12.5 }}>全部项目 · 跨库检索</div>
          <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            汇总 {projects.length} 个项目（wiki/ + raw/）
          </div>
        </button>

        <div className="rk-section-label" style={{ marginTop: 10 }}>
          活跃项目 ({activeProjects.length})
        </div>
        <div className="rk-wf-list">
          {activeProjects.length === 0 ? (
            <div className="rk-sb-empty-hint">暂无活跃项目，可在左侧「+ 新建项目」创建。</div>
          ) : (
            activeProjects.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`rk-wf-list-item${selectedScope === p.id ? ' active' : ''}`}
                onClick={() => {
                  setSelectedScope(p.id);
                  setJumpTarget({});
                  onSelectProject(p.id);
                }}
              >
                <div className="rk-truncate" style={{ fontWeight: 500, fontSize: 12.5 }}>
                  {p.name}
                </div>
                <div className="font-mono rk-truncate" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                  {p.rootPath}
                </div>
              </button>
            ))
          )}
        </div>

        {archivedProjects.length > 0 && (
          <>
            <div className="rk-section-label" style={{ marginTop: 10 }}>
              已归档项目 · 只读 ({archivedProjects.length})
            </div>
            <div className="rk-wf-list">
              {archivedProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`rk-wf-list-item${selectedScope === p.id ? ' active' : ''}`}
                  onClick={() => {
                    setSelectedScope(p.id);
                    setJumpTarget({});
                  }}
                >
                  <div className="rk-truncate" style={{ fontWeight: 500, fontSize: 12 }}>
                    {p.name}
                  </div>
                  <div className="font-mono" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                    已归档 · 可跨库引用
                  </div>
                </button>
              ))}
            </div>
          </>
        )}
      </aside>

      <div className="rk-kh-main">
        {selectedProject ? (
          <ProjectKnowledgeWorkbench
            key={selectedProject.id}
            connected={connected}
            projectId={selectedProject.id}
            projectName={selectedProject.name}
            workingDir={selectedProject.rootPath}
            {...(jumpTarget.path ? { initialSelectedPath: jumpTarget.path } : {})}
            {...(jumpTarget.assetUri ? { initialPreviewAssetUri: jumpTarget.assetUri } : {})}
            invokeKmRpc={invokeKmRpc}
            {...(invokeWorkflowRpc ? { invokeWorkflowRpc } : {})}
            {...(onNotice ? { onNotice } : {})}
          />
        ) : (
          <div className="rk-kh-overview">
            <div className="rk-kh-hero">
              <strong style={{ fontSize: 16 }}>全局跨项目知识库（LLM Wiki · 关系图谱）</strong>
              <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                所有项目遵循标准 3 层结构：<code className="font-mono">SCHEMA.md</code> +{' '}
                <code className="font-mono">wiki/</code> 摘要层 + <code className="font-mono">raw/</code> 不可变原典；支持按 SOP 流程节点、摘要层级与双向关系图谱查看。
              </p>
              <div className="rk-capsules" style={{ marginTop: 12 }}>
                <input
                  className="rk-field"
                  style={{ flex: 1, maxWidth: 520 }}
                  placeholder="跨所有项目搜索 Wiki 摘要、原始上下文（raw/）或关键约束…"
                  value={globalQuery}
                  onChange={(e) => setGlobalQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runGlobalSearch();
                  }}
                />
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={searching || !globalQuery.trim()}
                  onClick={() => void runGlobalSearch()}
                >
                  {searching ? '检索中…' : '跨项目检索'}
                </button>
              </div>
            </div>

            {globalHits.length > 0 && (
              <div className="rk-rp-stack" style={{ marginTop: 14, gap: 8 }}>
                <div className="rk-section-label">跨项目命中 ({globalHits.length})</div>
                {globalHits.map((h, i) => {
                  const proj = projectMap.get(h.projectId);
                  return (
                    <button
                      key={`${h.projectId}-${h.path}-${i}`}
                      type="button"
                      className="rk-flat-card"
                      style={{ textAlign: 'left', cursor: 'pointer', gap: 4 }}
                      onClick={() => {
                        setSelectedScope(h.projectId);
                        if (h.source === 'raw_source' && h.assetUri) {
                          setJumpTarget({ assetUri: h.assetUri });
                        } else {
                          setJumpTarget({ path: h.path });
                        }
                      }}
                    >
                      <div className="rk-approval-head">
                        <div className="rk-capsules">
                          <strong style={{ fontSize: 13 }}>{h.title}</strong>
                          <span className={h.source === 'raw_source' ? 'rk-pill-warn' : 'rk-pill-ok'}>
                            {h.source === 'raw_source' ? 'raw/ 原典' : `wiki v${h.version ?? 1}`}
                          </span>
                        </div>
                        <span className="rk-pill">{proj?.name ?? h.projectId}</span>
                      </div>
                      <div className="font-mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                        {h.path}
                        {h.assetUri ? ` · ${h.assetUri}` : ''}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{h.snippet}</div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="rk-section-label" style={{ marginTop: 18 }}>
              按项目进入知识库 ({projects.length})
            </div>
            <div className="rk-kh-grid">
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="rk-flat-card"
                  style={{ textAlign: 'left', cursor: 'pointer', gap: 6 }}
                  onClick={() => {
                    setSelectedScope(p.id);
                    setJumpTarget({});
                    if (!p.archivedAtMs) onSelectProject(p.id);
                  }}
                >
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 13.5 }}>{p.name}</strong>
                    <span className={p.archivedAtMs ? 'rk-pill' : 'rk-pill-ok'}>
                      {p.archivedAtMs ? '已归档' : '活跃'}
                    </span>
                  </div>
                  <div className="font-mono rk-truncate" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                    {p.rootPath}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    按流程节点 · 摘要分层 · 双向关系图谱 →
                  </div>
                </button>
              ))}
              {projects.length === 0 && (
                <div className="rk-sb-empty-hint">暂无项目，在左侧点击「+ 新建项目」后将自动初始化标准 3 层 LLM Wiki。</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
