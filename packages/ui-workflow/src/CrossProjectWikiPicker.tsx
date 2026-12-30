import { useEffect, useState } from 'react';
import type { ContextSnapshotRecord, ExternalWikiRef, WikiPageRecord } from '@rakko/contracts';

interface ProjectListItem {
  id: string;
  name: string;
  archivedAtMs?: number;
}

export interface CrossProjectWikiPickerProps {
  currentProjectId?: string | undefined;
  value: ExternalWikiRef[];
  onChange: (next: ExternalWikiRef[]) => void;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
}

/**
 * Compact cross-project readonly Wiki mount picker (B2.7-1 / B2.7-4).
 * Reused in both Workflow Node Context Inspector and AI Teammate Drawer.
 */
export function CrossProjectWikiPicker({
  currentProjectId,
  value,
  onChange,
  invokeRpc,
}: CrossProjectWikiPickerProps) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [selectedProjId, setSelectedProjId] = useState('');
  const [pages, setPages] = useState<WikiPageRecord[]>([]);
  const [snapshots, setSnapshots] = useState<ContextSnapshotRecord[]>([]);
  const [pickedPaths, setPickedPaths] = useState<string[]>([]);
  const [pickedSnapshotId, setPickedSnapshotId] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void invokeRpc<ProjectListItem[]>('workspace-node.listProjects')
      .then((list) => {
        if (cancelled) return;
        const others = list.filter((p) => p.id !== currentProjectId);
        setProjects(others);
        if (others.length > 0 && !selectedProjId) {
          setSelectedProjId(others[0]!.id);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, currentProjectId, invokeRpc, selectedProjId]);

  useEffect(() => {
    if (!open || !selectedProjId) {
      setPages([]);
      setSnapshots([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      invokeRpc<WikiPageRecord[]>('knowledge-memory.wikiList', { projectId: selectedProjId }).catch(() => []),
      invokeRpc<ContextSnapshotRecord[]>('knowledge-memory.contextSnapshotList', {
        projectId: selectedProjId,
        limit: 15,
      }).catch(() => []),
    ])
      .then(([pgs, snaps]) => {
        if (cancelled) return;
        setPages(pgs);
        setSnapshots(snaps);
        setPickedPaths([]);
        setPickedSnapshotId('');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedProjId, invokeRpc]);

  const handleAdd = () => {
    const proj = projects.find((p) => p.id === selectedProjId);
    if (!proj) return;
    const nextRef: ExternalWikiRef = {
      projectId: proj.id,
      projectName: proj.name,
      paths: pickedPaths,
      ...(pickedSnapshotId ? { snapshotId: pickedSnapshotId } : {}),
    };
    const filtered = value.filter(
      (r) => !(r.projectId === nextRef.projectId && (r.snapshotId ?? '') === (nextRef.snapshotId ?? '')),
    );
    onChange([...filtered, nextRef]);
    setPickedPaths([]);
    setPickedSnapshotId('');
    setOpen(false);
  };

  return (
    <div className="rk-wf-field-label" style={{ gap: 6 }}>
      <div className="rk-approval-head">
        <span>跨项目知识库引用 · 只读 ({value.length})</span>
        <button type="button" className="rk-btn-ghost-sm" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : '+ 引入他项 Wiki'}
        </button>
      </div>

      {value.length > 0 && (
        <div className="rk-rp-stack" style={{ gap: 4 }}>
          {value.map((ref, idx) => (
            <div key={`${ref.projectId}-${ref.snapshotId ?? 'live'}-${idx}`} className="rk-approval-head rk-flat-card" style={{ padding: '5px 8px' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11.5, fontWeight: 500 }} className="rk-truncate">
                  {ref.projectName || ref.projectId}
                  {ref.snapshotId ? ` · 快照 ${ref.snapshotId.slice(-6)}` : ' · 最新只读'}
                </div>
                <div className="font-mono rk-truncate" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                  {ref.paths.length > 0 ? ref.paths.join(', ') : 'wiki/index.md, wiki/overview.md (L0 默认)'}
                </div>
              </div>
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => onChange(value.filter((_, j) => j !== idx))}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}

      {open && (
        <div className="rk-flat-card rk-rp-stack" style={{ padding: 8, gap: 6 }}>
          {projects.length === 0 ? (
            <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              暂无其他项目可供跨库引用（先创建第二个项目后即可互相挂载只读知识库）。
            </div>
          ) : (
            <>
              <select
                className="rk-field"
                value={selectedProjId}
                onChange={(e) => setSelectedProjId(e.target.value)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.archivedAtMs ? ' (已归档)' : ''}
                  </option>
                ))}
              </select>
              {snapshots.length > 0 && (
                <select
                  className="rk-field"
                  value={pickedSnapshotId}
                  onChange={(e) => setPickedSnapshotId(e.target.value)}
                >
                  <option value="">实时最新版本 (Live Latest · 只读)</option>
                  {snapshots.map((s) => (
                    <option key={s.id} value={s.id}>
                      锁定快照：{s.label} ({s.id.slice(-6)})
                    </option>
                  ))}
                </select>
              )}
              {loading ? (
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>加载目标项目知识库页面…</div>
              ) : pages.length > 0 ? (
                <div className="rk-chip-picker">
                  {pages.slice(0, 14).map((wp) => {
                    const on = pickedPaths.includes(wp.path);
                    return (
                      <button
                        key={wp.id}
                        type="button"
                        className={`rk-chip-toggle font-mono${on ? ' selected' : ''}`}
                        onClick={() =>
                          setPickedPaths((prev) =>
                            on ? prev.filter((p) => p !== wp.path) : [...prev, wp.path],
                          )
                        }
                      >
                        {wp.path.replace(/^wiki\//, '')}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>目标项目暂未初始化 Wiki，默认挂载 L0 索引。</div>
              )}
              <div className="rk-approval-head">
                <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                  {pickedPaths.length > 0 ? `已选 ${pickedPaths.length} 页` : '不选则默认注入 L0 索引与概览'}
                </span>
                <button type="button" className="rk-btn-solid" onClick={handleAdd}>
                  确认挂载只读
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
