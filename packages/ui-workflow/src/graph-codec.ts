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
}

export const NODE_TYPE_LABELS: Record<WorkflowNodeType, string> = {
  teammate_agent: 'AI 伙伴',
  orca_team: 'Orca 小队',
  deterministic: '确定性卡关',
  control: '流程控制',
  human_gate: '人工审阅',
  cua_action: '视觉验收',
  dify_app: 'Dify 扩展',
};

function summarizeNodeSubtitle(node: WorkflowNode): string {
  const cfg = node.config ?? {};
  if (node.type === 'teammate_agent') {
    const base = typeof cfg.teammateSlug === 'string' && cfg.teammateSlug ? `@${cfg.teammateSlug}` : 'Pi Agent';
    return cfg.contextMode === 'resume_on_rework' ? `${base} · 返工续接` : base;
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
    if (slugs.length > 0) return `👤 ${slugs.map((s) => `@${s}`).join(', ')}`;
    return String(cfg.mode ?? 'approve_reject');
  }
  return NODE_TYPE_LABELS[node.type];
}

/** Projects Workflow DSL v1 into React Flow nodes & edges without mutating logic fields (UX-04). */
export function dslToReactFlow(
  dsl: WorkflowDslV1,
  latestStepByNode?: Map<string, WorkflowStepRunRecord>,
): { nodes: Array<RfNode<WorkflowCanvasNodeData>>; edges: RfEdge[] } {
  const nodes: Array<RfNode<WorkflowCanvasNodeData>> = dsl.nodes.map((n, idx) => {
    const step = latestStepByNode?.get(n.id);
    return {
      id: n.id,
      type: 'workflowNode',
      position: {
        x: n.ui?.x ?? 60 + (idx % 4) * 240,
        y: n.ui?.y ?? 90 + Math.floor(idx / 4) * 140,
      },
      data: {
        nodeId: n.id,
        nodeType: n.type,
        label: n.label ?? n.id,
        subtitle: summarizeNodeSubtitle(n),
        ...(step ? { stepStatus: step.status, reused: Boolean(step.reusedFromStepId) } : {}),
      },
    };
  });

  const edges: RfEdge[] = dsl.edges.map((e, idx) => {
    const isLoop = Boolean(e.condition?.startsWith('loop:'));
    return {
      id: `e_${idx}_${e.from}_${e.to}`,
      source: e.from,
      target: e.to,
      ...(e.condition ? { label: e.condition } : {}),
      animated: isLoop,
      ...(isLoop ? { style: { strokeDasharray: '5 4' } } : {}),
      data: { condition: e.condition },
    };
  });

  return { nodes, edges };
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
    const cond =
      typeof e.label === 'string' && e.label.trim()
        ? e.label.trim()
        : typeof (e.data as { condition?: unknown } | undefined)?.condition === 'string'
          ? String((e.data as { condition?: string }).condition)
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
