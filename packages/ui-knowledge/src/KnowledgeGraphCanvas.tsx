import { useMemo, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge as RfEdge,
  type Node as RfNode,
  type NodeProps,
} from '@xyflow/react';
import type { WikiGraphEdgeKind, WikiGraphNodeKind } from '@rakko/contracts';
import type { GraphNeighborhoodSummary, MergedKnowledgeGraph, PositionedGraphNode } from './graph-model.js';
import { KnowledgeIcons } from './icons.js';

export type KnowledgeGraphFilter = 'all' | '1hop' | 'impact' | 'lint';

interface KnowledgeFlowNodeData extends Record<string, unknown> {
  node: PositionedGraphNode;
  selected: boolean;
  neighbor: boolean;
  dimmed: boolean;
}

const KIND_LABELS: Record<WikiGraphNodeKind, string> = {
  raw_asset: '原典',
  wiki_page: 'Wiki',
  workflow_node: 'SOP 节点',
  teammate: '伙伴',
};

function KnowledgeNodeCard({ data }: NodeProps<RfNode<KnowledgeFlowNodeData>>) {
  const { node, selected, neighbor, dimmed } = data;
  const badge =
    node.kind === 'wiki_page' && node.section
      ? `${KIND_LABELS.wiki_page} · ${node.section}`
      : node.kind === 'workflow_node' && node.teammateSlug
        ? `SOP · @${node.teammateSlug}`
        : KIND_LABELS[node.kind];
  const dotCls = node.lintIssue
    ? 'warn'
    : node.kind === 'raw_asset'
      ? 'muted'
      : node.kind === 'workflow_node'
        ? 'purple'
        : 'accent';

  return (
    <div
      className={`rk-kg-node type-${node.kind}${selected ? ' selected' : ''}${neighbor ? ' neighbor' : ''}${dimmed ? ' dimmed' : ''}`}
    >
      <Handle type="target" position={Position.Left} className="rk-kg-handle" />
      <div className="rk-kg-node-type">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span className={`rk-uk-dot ${dotCls}`} />
          <span>{badge}</span>
        </span>
        {node.lintIssue ? <span className="rk-badge-warn">待处理</span> : node.version ? <span className="tabular-nums">v{node.version}</span> : null}
      </div>
      <div className="rk-kg-node-title rk-truncate" title={node.label}>
        {node.label}
      </div>
      <div className="rk-kg-node-sub" title={node.summary || node.path || ''}>
        {node.summary || node.path || ''}
      </div>
      <Handle type="source" position={Position.Right} className="rk-kg-handle" />
    </div>
  );
}

const NODE_TYPES = {
  knowledgeNode: KnowledgeNodeCard,
};

function edgeStrokeVar(kind: WikiGraphEdgeKind): string {
  if (kind === 'compiled_from') return 'var(--tag-orange)';
  if (kind === 'pins') return 'var(--accent)';
  if (kind === 'reads') return 'var(--tag-terracotta)';
  if (kind === 'writes') return 'var(--status-success)';
  return 'var(--border-strong)';
}

export interface KnowledgeGraphCanvasProps {
  graph: MergedKnowledgeGraph;
  selectedId: string;
  neighborhood: GraphNeighborhoodSummary | null;
  filter: KnowledgeGraphFilter;
  readonly?: boolean;
  onFilterChange: (next: KnowledgeGraphFilter) => void;
  onSelectNode: (node: PositionedGraphNode) => void;
  onOpenDetail: (node: PositionedGraphNode, openEdit?: boolean) => void;
  onOpenWorkflowNode?: (workflowId: string, nodeId: string) => void;
}

/** Full-bleed @xyflow/react Knowledge Graph Canvas occupying 100% of main content with floating Cindy HUD & inspector. */
export function KnowledgeGraphCanvas({
  graph,
  selectedId,
  neighborhood,
  filter,
  readonly = false,
  onFilterChange,
  onSelectNode,
  onOpenDetail,
  onOpenWorkflowNode,
}: KnowledgeGraphCanvasProps) {
  const [inspectorOpen, setInspectorOpen] = useState(true);

  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;

  const { rfNodes, rfEdges } = useMemo(() => {
    const direct = neighborhood?.directNeighborIds ?? new Set<string>();
    const impact = neighborhood?.impactNodeIds ?? new Set<string>();

    const nodes: Array<RfNode<KnowledgeFlowNodeData>> = graph.nodes.map((n) => {
      const isSel = n.id === selectedId;
      const isNbr = !isSel && direct.has(n.id);
      const isDim =
        (filter === '1hop' && Boolean(selectedId) && !direct.has(n.id)) ||
        (filter === 'impact' && Boolean(selectedId) && !impact.has(n.id)) ||
        (filter === 'lint' && !n.lintIssue) ||
        (filter === 'all' && Boolean(selectedId) && direct.size > 1 && !direct.has(n.id));

      return {
        id: n.id,
        type: 'knowledgeNode',
        position: { x: n.x, y: n.y },
        data: { node: n, selected: isSel, neighbor: isNbr, dimmed: isDim },
      };
    });

    const edges: RfEdge[] = graph.edges.map((e) => {
      const isRel = e.source === selectedId || e.target === selectedId;
      const isImpact = filter === 'impact' && impact.has(e.source) && impact.has(e.target);
      const dimmed =
        (filter === '1hop' && !isRel) ||
        (filter === 'impact' && !isImpact) ||
        filter === 'lint' ||
        (filter === 'all' && Boolean(selectedId) && direct.size > 1 && !isRel);

      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'default',
        animated: isRel && (e.kind === 'pins' || e.kind === 'writes'),
        style: {
          stroke: edgeStrokeVar(e.kind),
          strokeWidth: isRel ? 2.2 : 1.3,
          strokeDasharray: e.kind === 'reads' ? '4 4' : undefined,
          opacity: dimmed ? 0.16 : 0.88,
        },
      };
    });

    return { rfNodes: nodes, rfEdges: edges };
  }, [graph, selectedId, neighborhood, filter]);

  const upstreamNodes = useMemo(
    () => [...(neighborhood?.rawSourceNodes ?? []), ...(neighborhood?.outboundNodes ?? [])],
    [neighborhood],
  );
  const downstreamNodes = useMemo(
    () => [
      ...(neighborhood?.compiledTargetNodes ?? []),
      ...(neighborhood?.backlinkNodes ?? []),
      ...(neighborhood?.readingSopNodes ?? []),
      ...(neighborhood?.writingSopNodes ?? []),
    ],
    [neighborhood],
  );

  return (
    <div className="rk-kg-full">
      {/* Floating Top-Left Filter Pill & Stats */}
      <div className="rk-kg-hud-tl">
        <div className="rk-uk-pill-seg elevated" role="tablist" aria-label="图谱筛选">
          <button
            type="button"
            className={`rk-uk-pill-seg-btn${filter === 'all' ? ' active' : ''}`}
            onClick={() => onFilterChange('all')}
          >
            全部
          </button>
          <button
            type="button"
            className={`rk-uk-pill-seg-btn${filter === '1hop' ? ' active' : ''}`}
            onClick={() => onFilterChange('1hop')}
          >
            1-hop 邻接
          </button>
          <button
            type="button"
            className={`rk-uk-pill-seg-btn${filter === 'impact' ? ' active' : ''}`}
            onClick={() => onFilterChange('impact')}
          >
            下游影响
          </button>
          <button
            type="button"
            className={`rk-uk-pill-seg-btn${filter === 'lint' ? ' active' : ''}`}
            onClick={() => onFilterChange('lint')}
          >
            Lint 异常 ({graph.lintCount})
          </button>
        </div>

        <div className="rk-kg-float-pill tabular-nums">
          <span>
            {graph.nodes.length} 节点 · {graph.edges.length} 连线
          </span>
          <span className="rk-uk-meta-sep">·</span>
          <span>拖拽平移 · 双击进详情</span>
        </div>
      </div>

      {/* Full-Viewport React Flow Canvas */}
      <div className="rk-kg-canvas">
        {graph.nodes.length === 0 ? (
          <div className="rk-kg-empty">
            <strong style={{ fontSize: 14 }}>当前空间尚无图谱节点</strong>
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              点击右上角「+ 新建」投入原始资料或新建 Wiki 页面后，这里会自动生成双向引用与 SOP 消费图谱。
            </span>
          </div>
        ) : (
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={NODE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            minZoom={0.35}
            maxZoom={1.75}
            proOptions={{ hideAttribution: true }}
            onNodeClick={(_, rfNode) => {
              const found = nodeById.get(rfNode.id);
              if (found) {
                onSelectNode(found);
                setInspectorOpen(true);
              }
            }}
            onNodeDoubleClick={(_, rfNode) => {
              const found = nodeById.get(rfNode.id);
              if (!found) return;
              if (found.kind === 'workflow_node' && found.workflowId && found.nodeId) {
                onOpenWorkflowNode?.(found.workflowId, found.nodeId);
              } else {
                onOpenDetail(found, false);
              }
            }}
          >
            <Background gap={20} size={1} color="var(--border-default)" />
            <Controls showInteractive={false} position="bottom-left" />
          </ReactFlow>
        )}
      </div>

      {/* Floating Bottom-Center/Left Legend */}
      <div className="rk-kg-hud-legend">
        <div className="rk-kg-float-pill">
          <span className="rk-kg-legend-item">
            <span className="rk-uk-dot muted" />
            原典
          </span>
          <span className="rk-kg-legend-item">
            <span className="rk-uk-dot accent" />
            Wiki 页
          </span>
          <span className="rk-kg-legend-item">
            <span className="rk-uk-dot purple" />
            SOP 节点
          </span>
          <span className="rk-kg-legend-item">
            <span className="rk-uk-dot warn" />
            待处理
          </span>
        </div>
      </div>

      {/* Floating Right Quick-Inspector Card (Collapsible) */}
      {selectedNode && inspectorOpen && (
        <aside className="rk-kg-inspector-card" aria-label="图谱节点检视">
          <div className="rk-kg-insp-head">
            <div style={{ minWidth: 0 }}>
              <div className="rk-uk-meta-line" style={{ marginBottom: 3 }}>
                <span>{KIND_LABELS[selectedNode.kind]}</span>
                {selectedNode.path && (
                  <>
                    <span className="rk-uk-meta-sep">·</span>
                    <span className="font-mono rk-truncate">{selectedNode.path}</span>
                  </>
                )}
              </div>
              <div style={{ fontSize: 14.5, fontWeight: 600, lineHeight: 1.35 }}>{selectedNode.label}</div>
            </div>
            <button
              type="button"
              className="rk-icon-btn"
              title="收起节点检视"
              onClick={() => setInspectorOpen(false)}
            >
              {KnowledgeIcons.x!()}
            </button>
          </div>

          <div className="rk-kg-insp-body">
            <div>
              <div className="rk-uk-rail-title" style={{ marginBottom: 5 }}>
                <span>核心摘要</span>
                {selectedNode.version ? <span className="tabular-nums">v{selectedNode.version}</span> : null}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-description)', lineHeight: 1.6 }}>
                {selectedNode.summary || '暂无一句话摘要，打开详情页可补充或重新编译。'}
              </div>
            </div>

            <div className="rk-uk-rail-sec">
              <div className="rk-uk-rail-title">
                <span>↑ 上游来源 / 引用</span>
                <span className="tabular-nums">{upstreamNodes.length}</span>
              </div>
              {upstreamNodes.length === 0 ? (
                <span className="rk-uk-meta-line">无上游节点</span>
              ) : (
                upstreamNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className="rk-uk-rail-row"
                    onClick={() => onSelectNode(n)}
                  >
                    <span className="rk-truncate" style={{ fontSize: 12 }}>
                      {n.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      {KIND_LABELS[n.kind]}
                    </span>
                  </button>
                ))
              )}
            </div>

            <div className="rk-uk-rail-sec">
              <div className="rk-uk-rail-title">
                <span>↓ 下游影响 / 消费</span>
                <span className="tabular-nums">{downstreamNodes.length}</span>
              </div>
              {downstreamNodes.length === 0 ? (
                <span className="rk-uk-meta-line">无下游依赖</span>
              ) : (
                downstreamNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className="rk-uk-rail-row"
                    onClick={() => onSelectNode(n)}
                  >
                    <span className="rk-truncate" style={{ fontSize: 12 }}>
                      {n.label}
                    </span>
                    <span className="rk-uk-meta-line" style={{ fontSize: 11 }}>
                      {KIND_LABELS[n.kind]}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="rk-kg-insp-foot">
            {selectedNode.kind === 'workflow_node' && selectedNode.workflowId && selectedNode.nodeId ? (
              <button
                type="button"
                className="rk-btn-solid"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={() => onOpenWorkflowNode?.(selectedNode.workflowId!, selectedNode.nodeId!)}
              >
                查看该 SOP 节点上下文预算 →
              </button>
            ) : (
              <>
                {selectedNode.kind === 'wiki_page' && !readonly && (
                  <button
                    type="button"
                    className="rk-btn"
                    onClick={() => onOpenDetail(selectedNode, true)}
                  >
                    全屏编辑
                  </button>
                )}
                <button
                  type="button"
                  className="rk-btn-solid"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => onOpenDetail(selectedNode, false)}
                >
                  打开详情 →
                </button>
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
