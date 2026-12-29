import { describe, expect, it } from 'vitest';
import {
  UI_WORKFLOW_MANIFEST,
  applyReactFlowToDsl,
  createStarterLoopForgeDsl,
  dslToReactFlow,
  dslToYamlText,
  yamlTextToDsl,
} from './index.js';

describe('@rakko/ui-workflow (B2-04 · UX-04 / SVC-08)', () => {
  it('exports an autonomous ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_WORKFLOW_MANIFEST.moduleId).toBe('ui-workflow');
    expect(UI_WORKFLOW_MANIFEST.navEntries?.[0]?.id).toBe('workflows');
    expect(UI_WORKFLOW_MANIFEST.routes.map((r) => r.path)).toEqual([
      '/workflows',
      '/workflows/:slug',
      '/workflows/runs/:runId',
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
});
