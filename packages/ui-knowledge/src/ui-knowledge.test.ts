import { describe, expect, it } from 'vitest';
import type { WikiGraphSnapshot, WikiPageRecord, WorkflowRecord } from '@rakko/contracts';
import {
  DocumentDetailView,
  KnowledgeHubView,
  ProjectKnowledgeRail,
  UI_KNOWLEDGE_MANIFEST,
  WikiMarkdownEditor,
  computeNodeNeighborhood,
  computeSopNodeContextSummary,
  mergeGraphWithWorkflows,
  parseCsvPreview,
} from './index.js';

describe('@rakko/ui-knowledge graph & workflow context projection', () => {
  const now = 1_767_139_200_000;

  const pages: WikiPageRecord[] = [
    {
      id: 'wkp_1',
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      path: 'wiki/concepts/arch.md',
      title: '结算架构',
      summary: '状态机与幂等补偿架构',
      content: '# 结算架构\n' + '架构细节。'.repeat(500),
      links: ['entities/ledger'],
      sourceAssetUris: ['asset://prj_1/ast_1'],
      tags: ['arch'],
      version: 2,
      updatedBy: 'usr_1',
      updatedByTeammate: 'architect',
      createdAtMs: now,
      updatedAtMs: now,
    },
    {
      id: 'wkp_2',
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      path: 'wiki/entities/ledger.md',
      title: '账本表结构',
      summary: '微美元整数 BIGINT 约束',
      content: '# 账本表结构\namount_micros BIGINT',
      links: ['concepts/idem'],
      sourceAssetUris: [],
      tags: ['ledger'],
      version: 1,
      updatedBy: 'usr_1',
      createdAtMs: now,
      updatedAtMs: now,
    },
    {
      id: 'wkp_3',
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      path: 'wiki/concepts/idem.md',
      title: '幂等规则',
      summary: '24h 防重入键规则',
      content: '# 幂等规则',
      links: [],
      sourceAssetUris: [],
      tags: [],
      version: 1,
      updatedBy: 'usr_1',
      createdAtMs: now,
      updatedAtMs: now,
    },
  ];

  const snapshot: WikiGraphSnapshot = {
    projectId: 'prj_1',
    nodes: [
      { id: 'raw:asset://prj_1/ast_1', kind: 'raw_asset', label: 'prd.md', path: 'raw/prd.md', summary: '原始 PRD', assetUri: 'asset://prj_1/ast_1' },
      { id: 'wiki:wiki/concepts/arch.md', kind: 'wiki_page', label: '结算架构', path: 'wiki/concepts/arch.md', summary: '状态机架构', section: 'concepts', version: 2 },
      { id: 'wiki:wiki/entities/ledger.md', kind: 'wiki_page', label: '账本表结构', path: 'wiki/entities/ledger.md', summary: '微美元约束', section: 'entities', version: 1 },
      { id: 'wiki:wiki/concepts/idem.md', kind: 'wiki_page', label: '幂等规则', path: 'wiki/concepts/idem.md', summary: '防重入', section: 'concepts', version: 1 },
    ],
    edges: [
      { id: 'e1', source: 'raw:asset://prj_1/ast_1', target: 'wiki:wiki/concepts/arch.md', kind: 'compiled_from', label: '编译' },
      { id: 'e2', source: 'wiki:wiki/concepts/arch.md', target: 'wiki:wiki/entities/ledger.md', kind: 'wikilink', label: '引用' },
      { id: 'e3', source: 'wiki:wiki/entities/ledger.md', target: 'wiki:wiki/concepts/idem.md', kind: 'wikilink', label: '引用' },
    ],
    lintCount: 0,
    generatedAtMs: now,
  };

  const workflow: WorkflowRecord = {
    id: 'wf_1',
    orgId: 'org_1',
    workspaceId: 'ws_1',
    projectId: 'prj_1',
    slug: 'billing-sop',
    name: '订单结算流',
    version: 1,
    driver: 'rakko_native',
    isDefault: true,
    status: 'published',
    visibility: 'workspace',
    definition: {
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'billing-sop', name: '订单结算流', version: 1, visibility: 'workspace' },
      triggers: [{ type: 'manual' }],
      limits: { maxDurationSec: 3600, maxBudgetUsd: 15, maxCallDepth: 3, maxSteps: 120 },
      contextPolicy: {
        pinnedWikiPaths: ['wiki/entities/ledger.md'],
        snapshotMode: 'live_latest',
        maxContextTokens: 600,
        autoSnapshotOnComplete: true,
      },
      inputs: {},
      nodes: [
        {
          id: 'dev',
          type: 'teammate_agent',
          label: '核心开发',
          config: {
            teammateSlug: 'dev',
            contextConfig: {
              readWikiPaths: ['wiki/concepts/arch.md'],
              writeWikiPath: 'wiki/concepts/idem.md',
              upstreamMode: 'summary_and_assets',
              upstreamNodeIds: [],
              injectReworkLessons: true,
              expandLinksHops: 1,
              summaryFallback: true,
            },
          },
        },
      ],
      edges: [],
    },
    createdBy: 'usr_1',
    createdAtMs: now,
    updatedAtMs: now,
  };

  it('exports valid UI_KNOWLEDGE_MANIFEST and merges wiki graph with SOP workflow nodes', () => {
    expect(UI_KNOWLEDGE_MANIFEST.moduleId).toBe('ui-knowledge');
    const merged = mergeGraphWithWorkflows(snapshot, [workflow]);
    expect(merged.nodes.some((n) => n.kind === 'raw_asset' && n.column === 0)).toBe(true);
    expect(merged.nodes.some((n) => n.id === 'sop:wf_1:dev' && n.column === 3)).toBe(true);
    expect(merged.edges.some((e) => e.kind === 'pins' && e.target === 'sop:wf_1:dev')).toBe(true);
    expect(merged.edges.some((e) => e.kind === 'reads' && e.target === 'sop:wf_1:dev')).toBe(true);
    expect(merged.edges.some((e) => e.kind === 'writes' && e.source === 'sop:wf_1:dev')).toBe(true);

    // Reverse impact analysis on ledger.md includes backlink arch.md + reading SOP node dev
    const nbr = computeNodeNeighborhood(merged, 'wiki:wiki/entities/ledger.md');
    expect(nbr.backlinkNodes.map((n) => n.path)).toEqual(['wiki/concepts/arch.md']);
    expect(nbr.readingSopNodes.map((n) => n.nodeId)).toEqual(['dev']);
    expect(nbr.impactNodeIds.has('wiki:wiki/concepts/arch.md')).toBe(true);
    expect(nbr.impactNodeIds.has('sop:wf_1:dev')).toBe(true);
  });

  it('computes tiered SOP node context budget and 1-hop neighbors', () => {
    const proj = computeSopNodeContextSummary(workflow, workflow.definition.nodes[0]!, pages);
    expect(proj.pinnedPages.map((p) => p.path)).toEqual(['wiki/entities/ledger.md']);
    expect(proj.readPages.map((p) => p.path)).toEqual(['wiki/concepts/arch.md']);
    expect(proj.oneHopNeighbors.some((h) => h.page.path === 'wiki/concepts/idem.md' && h.relation === 'outbound_link')).toBe(
      true,
    );
    expect(proj.estimatedTokensTiered).toBeLessThan(proj.estimatedTokensLegacy);
    expect(proj.savedPercent).toBeGreaterThan(0);
  });

  it('B2.10: exports CodeMirror editor, detail view, copilot rail, and parses CSV raw previews safely', () => {
    expect(typeof KnowledgeHubView).toBe('function');
    expect(typeof DocumentDetailView).toBe('function');
    expect(typeof WikiMarkdownEditor).toBe('function');
    expect(typeof ProjectKnowledgeRail).toBe('function');

    const csv = [
      'order_id,channel,note',
      'ORD-1,stripe,"fee, rounded"',
      'ORD-2,adyen,"ok ""verified"""',
      'ORD-3,stripe,clean',
    ].join('\n');
    const parsed = parseCsvPreview(csv, 2);
    expect(parsed).toEqual({
      headers: ['order_id', 'channel', 'note'],
      rows: [
        ['ORD-1', 'stripe', 'fee, rounded'],
        ['ORD-2', 'adyen', 'ok "verified"'],
      ],
    });
    expect(parseCsvPreview('single-column-only')).toBeNull();
  });
});
