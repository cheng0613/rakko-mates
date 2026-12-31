import { useMemo } from 'react';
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

export type KnowledgeGraphFilter = 'all' | '1hop' | 'impact' | 'lint';

interface KnowledgeFlowNodeData extends Record<string, unknown> {
  node: PositionedGraphNode;
  selected: boolean;
  neighbor: boolean;
  dimmed: boolean;
}

const KIND_LABELS: Record<WikiGraphNodeKind, string> = {
  raw_asset: 'RAW 原典',
  wiki_page: 'WIKI 摘要',
  workflow_node: 'SOP 节点',
  teammate: '伙伴',
};

function KnowledgeNodeCard({ data }: NodeProps<RfNode<KnowledgeFlowNodeData>>) {
  const { node, selected, neighbor, dimmed } = data;
  const badge =
    node.kind === 'wiki_page' && node.section
      ? `WIKI · ${node.section}`
      : node.kind === 'workflow_node' && node.teammateSlug
        ? `SOP · @${node.teammateSlug}`
        : KIND_LABELS[node.kind];
  const sub =
    node.kind === 'wiki_page'
      ? `${node.path ?? ''} · v${node.version ?? 1}`
      : node.kind === 'raw_asset'
        ? node.lintIssue === 'unreferenced_asset'
          ? '待 Ingest 编译'
          : '已编译溯源'
        : node.summary;

  return (
    <div
      className={`rk-kg-node type-${node.kind}${selected ? ' selected' : ''}${neighbor ? ' neighbor' : ''}${dimmed ? ' dimmed' : ''}`}
    >
      <Handle type="target" position={Position.Left} className="rk-kg-handle" />
      <div className="rk-kg-node-type">
        <span>{badge}</span>
        {node.lintIssue && <span className="rk-kg-dot-warn" title={`Lint: ${node.lintIssue}`} />}
      </div>
      <div className="rk-kg-node-title" title={node.label}>
        {node.label}
      </div>
      <div className="rk-kg-node-sub font-mono" title={sub}>
        {sub}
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
  onFilterChange: (next: KnowledgeGraphFilter) => void;
  onSelectNode: (node: PositionedGraphNode) => void;
}

export function KnowledgeGraphCanvas({
  graph,
  selectedId,
  neighborhood,
  filter,
  onFilterChange,
  onSelectNode,
}: KnowledgeGraphCanvasProps) {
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

  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);

  return (
    <div className="rk-kg-stage">
      <div className="rk-kg-toolbar">
        <div className="rk-kg-toolbar-group">
          <button
            type="button"
            className={`rk-kg-pill${filter === 'all' ? ' active' : ''}`}
            onClick={() => onFilterChange('all')}
          >
            全部关系 ({graph.nodes.length})
          </button>
          <button
            type="button"
            className={`rk-kg-pill${filter === '1hop' ? ' active' : ''}`}
            onClick={() => onFilterChange('1hop')}
          >
            仅 1-hop 子图
          </button>
          <button
            type="button"
            className={`rk-kg-pill${filter === 'impact' ? ' active' : ''}`}
            onClick={() => onFilterChange('impact')}
          >
            反向影响范围
          </button>
          <button
            type="button"
            className={`rk-kg-pill${filter === 'lint' ? ' active' : ''}`}
            onClick={() => onFilterChange('lint')}
          >
            仅 Lint 异常 ({graph.lintCount})
          </button>
        </div>

        <div className="rk-kg-toolbar-group rk-kg-legend">
          <span>
            <i className="rk-kg-legend-dot raw" />
            原典编译
          </span>
          <span>
            <i className="rk-kg-legend-dot pin" />
            必读 Pinned
          </span>
          <span>
            <i className="rk-kg-legend-dot read" />
            摘要 Read
          </span>
          <span>
            <i className="rk-kg-legend-dot write" />
            节点写入
          </span>
        </div>
      </div>

      {graph.nodes.length === 0 ? (
        <div className="rk-kg-empty">
          当前项目暂无可展示的图谱节点；投入原典并执行 Ingest 或创建 Wiki 页面后将自动成图。
        </div>
      ) : (
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.22 }}
          minZoom={0.35}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          onNodeClick={(_ev, rfNode) => {
            const found = nodeById.get(rfNode.id);
            if (found) onSelectNode(found);
          }}
        >
          <Background gap={20} size={1.2} color="var(--border-default)" />
          <Controls showInteractive={false} />
        </ReactFlow>
      )}
    </div>
  );
}
