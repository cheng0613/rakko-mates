import { describe, expect, it } from 'vitest';
import {
  UI_WORKFLOW_MANIFEST,
  applyReactFlowToDsl,
  autoLayoutWorkflowDsl,
  createStarterLoopForgeDsl,
  dslToReactFlow,
  dslToYamlText,
  stableStringify,
  yamlTextToDsl,
} from './index.js';

describe('@rakko/ui-workflow (B2-04 · UX-04 / SVC-08)', () => {
  it('exports an autonomous ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_WORKFLOW_MANIFEST.moduleId).toBe('ui-workflow');
    expect(UI_WORKFLOW_MANIFEST.navEntries?.map((e) => e.id)).toEqual(['mates', 'workflows', 'schedules']);
    expect(UI_WORKFLOW_MANIFEST.routes.map((r) => r.path)).toEqual([
      '/mates',
      '/workflows',
      '/workflows/:slug',
      '/workflows/runs/:runId',
      '/schedules',
    ]);
    expect(UI_WORKFLOW_MANIFEST.inboxProviders?.[0]?.sourceId).toBe('workflow-human-gate');
  });

  it('UX-04 / WT-01: round-trips DSL <-> React Flow Graph <-> YAML without polluting logic fields', () => {
    const starter = createStarterLoopForgeDsl('demo-sop', 'Demo SOP');
    const yaml1 = dslToYamlText(starter);
    const parsed = yamlTextToDsl(yaml1);
    expect(parsed).toEqual(starter);

    // Move one node on the React Flow canvas and apply back to DSL -> only ui coordinates change!
    const { nodes, edges } = dslToReactFlow(parsed);
    expect(nodes).toHaveLength(4);
    expect(edges).toHaveLength(4);
    const movedNodes = nodes.map((n) => (n.id === 'orca_build' ? { ...n, position: { x: 333, y: 222 } } : n));
    const updated = applyReactFlowToDsl(parsed, movedNodes, edges);
    expect(updated.nodes.find((n) => n.id === 'orca_build')?.ui).toEqual({ x: 333, y: 222 });
    expect(updated.nodes.find((n) => n.id === 'orca_build')?.config).toEqual(
      starter.nodes.find((n) => n.id === 'orca_build')?.config,
    );
    expect(yamlTextToDsl(dslToYamlText(updated))).toEqual(updated);
  });

  it('B2.6: projects sub_workflow nodes, capability overlay badges, pinned mocks, and topological auto-layout', () => {
    const base = createStarterLoopForgeDsl('parent-sop', 'Parent SOP');
    const enhanced = {
      ...base,
      nodes: [
        {
          ...base.nodes[0]!,
          config: {
            ...base.nodes[0]!.config,
            capabilityOverlay: { extraSkills: ['vue', 'unslop'], extraMcpTools: ['github.pr'], extraPlugins: ['notes'] },
            contextConfig: { readWikiPaths: ['wiki/arch.md'], writeWikiPath: 'wiki/spec.md' },
          },
          ui: { x: 900, y: 900 },
        },
        {
          id: 'qa_sub',
          type: 'sub_workflow' as const,
          label: '子流 QA',
          config: { workflowSlug: 'qa-smoke', versionPin: 2 },
          ui: { x: 10, y: 10 },
        },
      ],
      edges: [{ from: base.nodes[0]!.id, to: 'qa_sub' }],
    };

    const laid = autoLayoutWorkflowDsl(enhanced);
    expect(laid.nodes[1]!.ui!.x).toBeGreaterThan(laid.nodes[0]!.ui!.x);

    const { nodes } = dslToReactFlow(laid, {
      pinnedNodeIds: new Set([base.nodes[0]!.id]),
      highlightedNodeIds: new Set(['qa_sub']),
    });
    expect(nodes[0]!.data.pinned).toBe(true);
    expect(nodes[0]!.data.overlayBadges).toEqual(['+2 Skill', '+1 MCP', '+1 Plugin', 'Wiki ×1', '写回 Wiki']);
    expect(nodes[1]!.data.subtitle).toBe('↳ qa-smoke v2');
    expect(nodes[1]!.data.highlighted).toBe(true);

    // Review #7: stableStringify ignores object key ordering and undefined fields
    expect(stableStringify({ b: 2, a: { y: 1, x: 0 }, u: undefined })).toBe(
      stableStringify({ a: { x: 0, y: 1 }, b: 2 }),
    );
  });
});
