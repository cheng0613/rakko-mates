import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { Edge as RfEdge, Node as RfNode } from '@xyflow/react';
import {
  WorkflowDslV1Schema,
  type WorkflowDslV1,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeType,
  type WorkflowStepRunRecord,
} from '@rakko/contracts';

export interface WorkflowCanvasNodeData extends Record<string, unknown> {
  nodeId: string;
  nodeType: WorkflowNodeType;
  label: string;
  subtitle: string;
  stepStatus?: string;
  reused?: boolean;
  durationMs?: number;
  costMicros?: number;
  pinned?: boolean;
  highlighted?: boolean;
  overlayBadges?: string[];
  childRunId?: string;
}

export const NODE_TYPE_LABELS: Record<WorkflowNodeType, string> = {
  teammate_agent: 'AI 伙伴',
  sub_workflow: '子流程',
  orca_team: 'Orca 小队',
  deterministic: '确定性卡关',
  control: '流程控制',
  human_gate: '人工审阅',
  cua_action: '视觉验收',
  dify_app: 'Dify 扩展',
};

function summarizeOverlayBadges(node: WorkflowNode): string[] {
  const badges: string[] = [];
  const overlay = node.config?.capabilityOverlay as
    | { extraSkills?: unknown[]; extraMcpTools?: unknown[]; extraPlugins?: unknown[] }
    | undefined;
  if (overlay && typeof overlay === 'object') {
    const sk = Array.isArray(overlay.extraSkills) ? overlay.extraSkills.length : 0;
    const mcp = Array.isArray(overlay.extraMcpTools) ? overlay.extraMcpTools.length : 0;
    const plg = Array.isArray(overlay.extraPlugins) ? overlay.extraPlugins.length : 0;
    if (sk > 0) badges.push(`+${sk} Skill`);
    if (mcp > 0) badges.push(`+${mcp} MCP`);
    if (plg > 0) badges.push(`+${plg} Plugin`);
  }
  const ctxCfg = node.config?.contextConfig as { readWikiPaths?: unknown[]; writeWikiPath?: string } | undefined;
  if (ctxCfg && typeof ctxCfg === 'object') {
    const r = Array.isArray(ctxCfg.readWikiPaths) ? ctxCfg.readWikiPaths.length : 0;
    if (r > 0) badges.push(`Wiki ×${r}`);
    if (ctxCfg.writeWikiPath) badges.push('写回 Wiki');
  }
  return badges;
}

function summarizeNodeSubtitle(node: WorkflowNode): string {
  const cfg = node.config ?? {};
  if (node.type === 'teammate_agent') {
    const base = typeof cfg.teammateSlug === 'string' && cfg.teammateSlug ? `@${cfg.teammateSlug}` : 'Pi Agent';
    return cfg.contextMode === 'resume_on_rework' ? `${base} · 返工续接` : base;
  }
  if (node.type === 'sub_workflow') {
    const slug = typeof cfg.workflowSlug === 'string' && cfg.workflowSlug ? cfg.workflowSlug : '未绑定子流';
    const pin = typeof cfg.versionPin === 'number' ? ` v${cfg.versionPin}` : '';
    return `↳ ${slug}${pin}`;
  }
  if (node.type === 'orca_team') {
    return typeof cfg.teamBlueprintSlug === 'string' && cfg.teamBlueprintSlug ? `班底: ${cfg.teamBlueprintSlug}` : '并行小队';
  }
  if (node.type === 'deterministic') {
    const kind = String(cfg.kind ?? 'script');
    if (typeof cfg.command === 'string' && cfg.command) return `${kind}: ${cfg.command.slice(0, 26)}`;
    return kind;
  }
  if (node.type === 'human_gate') {
    const slugs = Array.isArray(cfg.approverTeammateSlugs)
      ? cfg.approverTeammateSlugs.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : typeof cfg.approverTeammateSlug === 'string' && cfg.approverTeammateSlug
        ? [cfg.approverTeammateSlug]
        : [];
    if (slugs.length > 0) return `审批: ${slugs.map((s) => `@${s}`).join(', ')}`;
    return String(cfg.mode ?? 'approve_reject');
  }
  return NODE_TYPE_LABELS[node.type];
}

export interface DslToReactFlowOptions {
  latestStepByNode?: Map<string, WorkflowStepRunRecord>;
  pinnedNodeIds?: ReadonlySet<string>;
  highlightedNodeIds?: ReadonlySet<string>;
}

function formatEdgeConditionLabel(condition: string): string {
  const c = condition.trim();
  if (c === "status == 'succeeded'" || c === "status === 'succeeded'" || c === 'status == "succeeded"' || c === 'status === "succeeded"') {
    return '通过';
  }
  if (c === "status == 'failed'" || c === "status === 'failed'" || c === 'status == "failed"' || c === 'status === "failed"') {
    return '失败';
  }
  if (c === 'output.exitCode == 0' || c === 'output.exitCode === 0') return '退出码 0';
  if (c === 'loop:rework') return '打回返工';
  if (c.startsWith('loop:')) return `返工 · ${c.slice(5)}`;
  return c.length > 16 ? `${c.slice(0, 15)}…` : c;
}

/** Projects Workflow DSL v1 into React Flow nodes & edges without mutating logic fields (UX-04). */
export function dslToReactFlow(
  dsl: WorkflowDslV1,
  latestStepOrOpts?: Map<string, WorkflowStepRunRecord> | DslToReactFlowOptions,
): { nodes: Array<RfNode<WorkflowCanvasNodeData>>; edges: RfEdge[] } {
  const opts: DslToReactFlowOptions =
    latestStepOrOpts instanceof Map ? { latestStepByNode: latestStepOrOpts } : (latestStepOrOpts ?? {});
  const nodes: Array<RfNode<WorkflowCanvasNodeData>> = dsl.nodes.map((n, idx) => {
    const step = opts.latestStepByNode?.get(n.id);
    const durationMs =
      step?.startedAtMs && step?.finishedAtMs ? Math.max(0, step.finishedAtMs - step.startedAtMs) : undefined;
    const overlayBadges = summarizeOverlayBadges(n);
    return {
      id: n.id,
      type: 'workflowNode',
      position: {
        x: n.ui?.x ?? 60 + (idx % 4) * 310,
        y: n.ui?.y ?? 90 + Math.floor(idx / 4) * 145,
      },
      data: {
        nodeId: n.id,
        nodeType: n.type,
        label: n.label ?? n.id,
        subtitle: summarizeNodeSubtitle(n),
        ...(overlayBadges.length > 0 ? { overlayBadges } : {}),
        ...(opts.pinnedNodeIds?.has(n.id) ? { pinned: true } : {}),
        ...(opts.highlightedNodeIds?.has(n.id) ? { highlighted: true } : {}),
        ...(step
          ? {
              stepStatus: step.status,
              reused: Boolean(step.reusedFromStepId),
              costMicros: step.costMicros,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(step.childRunId ? { childRunId: step.childRunId } : {}),
            }
          : {}),
      },
    };
  });

  const edges: RfEdge[] = dsl.edges.map((e, idx) => {
    const isLoop = Boolean(e.condition?.startsWith('loop:'));
    const isErr = Boolean(e.condition?.includes('failed'));
    return {
      id: `e_${idx}_${e.from}_${e.to}`,
      source: e.from,
      target: e.to,
      ...(e.condition
        ? {
            label: formatEdgeConditionLabel(e.condition),
            labelStyle: { fill: 'var(--text-secondary)', fontSize: 10, fontWeight: 500 },
            labelBgStyle: { fill: 'var(--surface)', fillOpacity: 0.94, stroke: 'var(--border-default)', strokeWidth: 1 },
            labelBgPadding: [6, 3] as [number, number],
            labelBgBorderRadius: 4,
          }
        : {}),
      animated: isLoop,
      ...(isLoop
        ? { style: { strokeDasharray: '5 4' } }
        : isErr
          ? { style: { strokeDasharray: '3 3', stroke: 'var(--status-danger)' } }
          : {}),
      data: { condition: e.condition },
    };
  });

  return { nodes, edges };
}

/** Key-order-independent JSON serialization for semantic node diffing (drops undefined entries). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Layered left-to-right topological auto-layout preserving all non-UI DSL fields (aligned with computeAutoLayoutPositions: 56/76/310/148). */
export function autoLayoutWorkflowDsl(dsl: WorkflowDslV1): WorkflowDslV1 {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const n of dsl.nodes) {
    parents.set(n.id, []);
    children.set(n.id, []);
    indeg.set(n.id, 0);
  }
  for (const e of dsl.edges) {
    if (e.condition?.startsWith('loop:')) continue;
    if (!parents.has(e.to) || !children.has(e.from)) continue;
    parents.get(e.to)!.push(e.from);
    children.get(e.from)!.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const queue = dsl.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  const order: string[] = [];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const c of children.get(id) ?? []) {
      const next = (indeg.get(c) ?? 1) - 1;
      indeg.set(c, next);
      if (next <= 0) queue.push(c);
    }
  }
  for (const n of dsl.nodes) {
    if (!seen.has(n.id)) order.push(n.id);
  }
  const layerById = new Map<string, number>();
  for (const id of order) {
    const ps = parents.get(id) ?? [];
    const layer = ps.length === 0 ? 0 : Math.max(...ps.map((p) => (layerById.get(p) ?? 0) + 1));
    layerById.set(id, layer);
  }
  const buckets = new Map<number, string[]>();
  for (const id of order) {
    const l = layerById.get(id) ?? 0;
    const arr = buckets.get(l) ?? [];
    arr.push(id);
    buckets.set(l, arr);
  }
  const posById = new Map<string, { x: number; y: number }>();
  for (const [layer, ids] of buckets.entries()) {
    ids.forEach((id, row) => {
      posById.set(id, { x: 56 + layer * 310, y: 76 + row * 148 });
    });
  }
  return {
    ...dsl,
    nodes: dsl.nodes.map((n) => ({
      ...n,
      ui: { ...(n.ui ?? {}), ...(posById.get(n.id) ?? { x: 56, y: 76 }) },
    })),
  };
}

/** Applies React Flow layout coordinates & edge updates back into DSL v1 losslessly (UX-04). */
export function applyReactFlowToDsl(
  base: WorkflowDslV1,
  rfNodes: ReadonlyArray<RfNode>,
  rfEdges: ReadonlyArray<RfEdge>,
): WorkflowDslV1 {
  const posById = new Map(rfNodes.map((n) => [n.id, n.position]));
  const nextNodes: WorkflowNode[] = base.nodes
    .filter((n) => posById.has(n.id))
    .map((n) => {
      const pos = posById.get(n.id)!;
      return {
        ...n,
        ui: {
          ...(n.ui ?? {}),
          x: Math.round(pos.x),
          y: Math.round(pos.y),
        },
      };
    });

  const nextEdges: WorkflowEdge[] = rfEdges.map((e) => {
    const rawDataCond = (e.data as { condition?: unknown } | undefined)?.condition;
    const cond =
      typeof rawDataCond === 'string' && rawDataCond.trim()
        ? rawDataCond.trim()
        : typeof e.label === 'string' && e.label.trim()
          ? e.label.trim()
          : undefined;
    return {
      from: e.source,
      to: e.target,
      ...(cond ? { condition: cond } : {}),
    };
  });

  return {
    ...base,
    nodes: nextNodes,
    edges: nextEdges,
  };
}

export function dslToYamlText(dsl: WorkflowDslV1): string {
  return stringifyYaml(WorkflowDslV1Schema.parse(dsl), { indent: 2, lineWidth: 120 });
}

export function yamlTextToDsl(yamlText: string): WorkflowDslV1 {
  const raw = parseYaml(yamlText);
  return WorkflowDslV1Schema.parse(raw);
}

/** Starter LoopForge-style full-stack feature SOP template (Plan -> Orca Build -> Script Test -> Preview -> Human Gate + Rework). */
export function createStarterLoopForgeDsl(slug = 'feature-delivery-sop', name = '全栈研发与验收 SOP'): WorkflowDslV1 {
  return WorkflowDslV1Schema.parse({
    apiVersion: 'rakko.dev/v1',
    kind: 'Workflow',
    metadata: { slug, name, version: 1, visibility: 'workspace' },
    triggers: [{ type: 'manual' }],
    limits: { maxDurationSec: 3600, maxBudgetUsd: 10, maxCallDepth: 3, maxSteps: 60 },
    inputs: {
      requirement: { type: 'string', required: true, default: '实现用户登录与仪表盘页面' },
    },
    nodes: [
      {
        id: 'plan_spec',
        type: 'teammate_agent',
        label: '方案拆解',
        config: {
          prompt: '请围绕需求输出技术方案与任务清单：{{ inputs.requirement }}',
          saveAsAssetName: 'plan-spec.md',
          indexInKb: true,
        },
        ui: { x: 40, y: 120 },
      },
      {
        id: 'orca_build',
        type: 'orca_team',
        label: 'Orca 并行研发',
        config: {
          goal: '根据方案完成开发实现：{{ nodes.plan_spec.output.text }}',
          budgetCapUsd: 5,
        },
        ui: { x: 290, y: 120 },
      },
      {
        id: 'script_test',
        type: 'deterministic',
        label: '自动化测试卡关',
        config: {
          kind: 'script',
          command: 'echo "tests passed"',
        },
        ui: { x: 540, y: 120 },
      },
      {
        id: 'human_review',
        type: 'human_gate',
        label: '人工验收 / 打回',
        config: {
          mode: 'diff_review',
          approverRoles: ['owner', 'admin'],
        },
        ui: { x: 790, y: 120 },
      },
    ],
    edges: [
      { from: 'plan_spec', to: 'orca_build' },
      { from: 'orca_build', to: 'script_test' },
      { from: 'script_test', to: 'human_review', condition: "status == 'succeeded'" },
      { from: 'human_review', to: 'orca_build', condition: 'loop:rework' },
    ],
  });
}
