import {
  WorkflowNodeContextConfigSchema,
  classifyWikiSection,
  type WikiGraphEdge,
  type WikiGraphNode,
  type WikiGraphSnapshot,
  type WikiPageRecord,
  type WorkflowNode,
  type WorkflowRecord,
} from '@rakko/contracts';

export interface PositionedGraphNode extends WikiGraphNode {
  x: number;
  y: number;
  column: 0 | 1 | 2 | 3;
}

export interface MergedKnowledgeGraph {
  projectId: string;
  nodes: PositionedGraphNode[];
  edges: WikiGraphEdge[];
  lintCount: number;
}

export interface GraphNeighborhoodSummary {
  selectedId: string;
  directNeighborIds: Set<string>;
  impactNodeIds: Set<string>;
  outboundNodes: PositionedGraphNode[];
  backlinkNodes: PositionedGraphNode[];
  rawSourceNodes: PositionedGraphNode[];
  compiledTargetNodes: PositionedGraphNode[];
  readingSopNodes: PositionedGraphNode[];
  writingSopNodes: PositionedGraphNode[];
}

export interface SopNodeContextProjection {
  workflowId: string;
  workflowSlug: string;
  nodeId: string;
  nodeLabel: string;
  nodeType: WorkflowNode['type'];
  teammateSlug?: string;
  pinnedPaths: string[];
  readPaths: string[];
  writePaths: string[];
  pinnedPages: WikiPageRecord[];
  readPages: WikiPageRecord[];
  oneHopNeighbors: Array<{ page: WikiPageRecord; relation: 'outbound_link' | 'backlink'; viaPath: string }>;
  writePages: WikiPageRecord[];
  missingPaths: string[];
  estimatedTokensTiered: number;
  estimatedTokensLegacy: number;
  budgetTokens: number;
  savedPercent: number;
}

function normalizePathKey(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.toLowerCase() === 'schema.md' || cleaned.toLowerCase() === 'wiki/schema.md') return 'schema.md';
  if (cleaned.toLowerCase().startsWith('wiki/')) return cleaned.toLowerCase();
  return `wiki/${cleaned}`.toLowerCase();
}

function resolveLinkTargetKey(link: string): string {
  const trimmed = link.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed) return '';
  const withExt = /\.md$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
  return normalizePathKey(withExt);
}

function extractNodeContext(node: WorkflowNode) {
  const cfg = (node.config ?? {}) as Record<string, unknown>;
  const parsed =
    cfg.contextConfig && typeof cfg.contextConfig === 'object'
      ? WorkflowNodeContextConfigSchema.safeParse(cfg.contextConfig)
      : null;
  const teammateSlug =
    typeof cfg.teammateSlug === 'string' && cfg.teammateSlug.trim()
      ? cfg.teammateSlug.trim()
      : typeof cfg.assigneeTeammateSlug === 'string' && cfg.assigneeTeammateSlug.trim()
        ? cfg.assigneeTeammateSlug.trim()
        : undefined;
  return {
    teammateSlug,
    readWikiPaths: parsed?.success ? parsed.data.readWikiPaths : [],
    writeWikiPath: parsed?.success ? parsed.data.writeWikiPath : undefined,
    maxContextTokens: parsed?.success ? parsed.data.maxContextTokens : undefined,
    expandLinksHops: parsed?.success ? (parsed.data.expandLinksHops ?? 1) : 1,
  };
}

/**
 * Pure projection: merges KnowledgeMemory's Wiki+Raw graph snapshot with project-bound SOP workflows
 * into a 4-column layered graph (L2 raw -> L1 sources/concepts -> L1 entities/outputs -> SOP nodes).
 * Keeps zero cross-service imports (SVC-01).
 */
export function mergeGraphWithWorkflows(
  snapshot: WikiGraphSnapshot | null,
  workflows: WorkflowRecord[],
  opts?: { hideMetaPages?: boolean },
): MergedKnowledgeGraph {
  const hideMetaPages = opts?.hideMetaPages !== false;
  const baseNodes = (snapshot?.nodes ?? []).filter((n) => {
    if (!hideMetaPages || n.kind !== 'wiki_page' || !n.path) return true;
    const lower = n.path.toLowerCase();
    return lower !== 'wiki/index.md' && lower !== 'wiki/log.md' && lower !== 'schema.md';
  });

  const allowedBaseIds = new Set(baseNodes.map((n) => n.id));
  const edges: WikiGraphEdge[] = (snapshot?.edges ?? []).filter(
    (e) => allowedBaseIds.has(e.source) && allowedBaseIds.has(e.target),
  );
  const seenEdge = new Set(edges.map((e) => e.id));

  const wikiIdByLowerPath = new Map<string, string>();
  for (const n of baseNodes) {
    if (n.kind === 'wiki_page' && n.path) {
      wikiIdByLowerPath.set(normalizePathKey(n.path), n.id);
    }
  }

  const sopNodes: WikiGraphNode[] = [];
  for (const wf of workflows) {
    const pinnedPaths = wf.definition.contextPolicy?.pinnedWikiPaths ?? [];
    for (const node of wf.definition.nodes) {
      const ctxInfo = extractNodeContext(node);
      const sopGraphId = `sop:${wf.id}:${node.id}`;
      sopNodes.push({
        id: sopGraphId,
        kind: 'workflow_node',
        label: node.label?.trim() || node.id,
        summary: `${wf.name} · ${node.type}${ctxInfo.teammateSlug ? ` (@${ctxInfo.teammateSlug})` : ''}`,
        ...(ctxInfo.teammateSlug ? { teammateSlug: ctxInfo.teammateSlug } : {}),
        workflowId: wf.id,
        workflowSlug: wf.slug,
        nodeId: node.id,
      });

      const addEdge = (source: string, target: string, kind: WikiGraphEdge['kind'], label: string) => {
        const id = `${kind}:${source}->${target}`;
        if (seenEdge.has(id)) return;
        seenEdge.add(id);
        edges.push({ id, source, target, kind, label });
      };

      for (const pp of pinnedPaths) {
        const targetId = wikiIdByLowerPath.get(normalizePathKey(pp));
        if (targetId) addEdge(targetId, sopGraphId, 'pins', '必读');
      }
      for (const rp of ctxInfo.readWikiPaths) {
        const targetId = wikiIdByLowerPath.get(normalizePathKey(rp));
        if (targetId) addEdge(targetId, sopGraphId, 'reads', '摘要读');
      }
      if (ctxInfo.writeWikiPath) {
        const targetId = wikiIdByLowerPath.get(normalizePathKey(ctxInfo.writeWikiPath));
        if (targetId) addEdge(sopGraphId, targetId, 'writes', '写入');
      }
    }
  }

  // 4-column deterministic layout
  const col0: WikiGraphNode[] = [];
  const col1: WikiGraphNode[] = [];
  const col2: WikiGraphNode[] = [];
  const col3: WikiGraphNode[] = sopNodes;

  for (const n of baseNodes) {
    if (n.kind === 'raw_asset') {
      col0.push(n);
    } else if (n.kind === 'wiki_page') {
      const sec = n.section ?? (n.path ? classifyWikiSection(n.path) : 'concepts');
      if (sec === 'sources' || sec === 'concepts' || sec === 'schema' || sec === 'navigation') {
        col1.push(n);
      } else {
        col2.push(n);
      }
    }
  }

  const colX: [number, number, number, number] = [32, 300, 576, 852];
  const positioned: PositionedGraphNode[] = [];
  const placeColumn = (list: WikiGraphNode[], col: 0 | 1 | 2 | 3) => {
    const gapY = list.length > 6 ? 98 : 114;
    list.forEach((n, i) => {
      positioned.push({ ...n, x: colX[col], y: 56 + i * gapY, column: col });
    });
  };
  placeColumn(col0, 0);
  placeColumn(col1, 1);
  placeColumn(col2, 2);
  placeColumn(col3, 3);

  return {
    projectId: snapshot?.projectId ?? '',
    nodes: positioned,
    edges,
    lintCount: snapshot?.lintCount ?? 0,
  };
}

/**
 * Computes 1-hop direct neighborhood and reverse-impact set for any selected node in the merged graph.
 */
export function computeNodeNeighborhood(
  graph: MergedKnowledgeGraph,
  selectedId: string,
): GraphNeighborhoodSummary {
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const directNeighborIds = new Set<string>([selectedId]);
  const impactNodeIds = new Set<string>([selectedId]);

  const outboundNodes: PositionedGraphNode[] = [];
  const backlinkNodes: PositionedGraphNode[] = [];
  const rawSourceNodes: PositionedGraphNode[] = [];
  const compiledTargetNodes: PositionedGraphNode[] = [];
  const readingSopNodes: PositionedGraphNode[] = [];
  const writingSopNodes: PositionedGraphNode[] = [];

  const pushUnique = (arr: PositionedGraphNode[], node: PositionedGraphNode | undefined) => {
    if (!node || arr.some((x) => x.id === node.id)) return;
    arr.push(node);
  };

  for (const e of graph.edges) {
    if (e.source === selectedId) {
      directNeighborIds.add(e.target);
      const target = nodeMap.get(e.target);
      if (e.kind === 'wikilink') pushUnique(outboundNodes, target);
      if (e.kind === 'compiled_from') {
        pushUnique(compiledTargetNodes, target);
        impactNodeIds.add(e.target);
      }
      if (e.kind === 'pins' || e.kind === 'reads') {
        pushUnique(readingSopNodes, target);
        impactNodeIds.add(e.target);
      }
      if (e.kind === 'writes') {
        pushUnique(outboundNodes, target);
      }
    } else if (e.target === selectedId) {
      directNeighborIds.add(e.source);
      const source = nodeMap.get(e.source);
      if (e.kind === 'wikilink') {
        pushUnique(backlinkNodes, source);
        impactNodeIds.add(e.source);
      }
      if (e.kind === 'compiled_from') pushUnique(rawSourceNodes, source);
      if (e.kind === 'writes') pushUnique(writingSopNodes, source);
      if (e.kind === 'pins' || e.kind === 'reads') pushUnique(outboundNodes, source);
    }
  }

  return {
    selectedId,
    directNeighborIds,
    impactNodeIds,
    outboundNodes,
    backlinkNodes,
    rawSourceNodes,
    compiledTargetNodes,
    readingSopNodes,
    writingSopNodes,
  };
}

/**
 * Projects a single SOP node's runtime context contract (Pinned / Read + 1-hop / Write + token budget comparison).
 */
export function computeSopNodeContextSummary(
  workflow: WorkflowRecord,
  node: WorkflowNode,
  pages: WikiPageRecord[],
): SopNodeContextProjection {
  const ctxInfo = extractNodeContext(node);
  const pinnedPaths = workflow.definition.contextPolicy?.pinnedWikiPaths ?? [];
  const pinnedKeys = new Set(pinnedPaths.map(normalizePathKey));
  const readPaths = ctxInfo.readWikiPaths.filter((p) => !pinnedKeys.has(normalizePathKey(p)));
  const writePaths = ctxInfo.writeWikiPath ? [ctxInfo.writeWikiPath] : [];
  const budgetTokens = ctxInfo.maxContextTokens ?? workflow.definition.contextPolicy?.maxContextTokens ?? 6000;

  const pageByKey = new Map(pages.map((p) => [normalizePathKey(p.path), p]));
  const backlinksByKey = new Map<string, WikiPageRecord[]>();
  for (const p of pages) {
    for (const link of p.links) {
      const k = resolveLinkTargetKey(link);
      if (!k) continue;
      const list = backlinksByKey.get(k) ?? [];
      list.push(p);
      backlinksByKey.set(k, list);
    }
  }

  const pinnedPages: WikiPageRecord[] = [];
  const readPages: WikiPageRecord[] = [];
  const writePages: WikiPageRecord[] = [];
  const missingPaths: string[] = [];

  for (const p of pinnedPaths) {
    const found = pageByKey.get(normalizePathKey(p));
    if (found) pinnedPages.push(found);
    else missingPaths.push(p);
  }
  for (const p of readPaths) {
    const found = pageByKey.get(normalizePathKey(p));
    if (found) readPages.push(found);
    else missingPaths.push(p);
  }
  for (const p of writePaths) {
    const found = pageByKey.get(normalizePathKey(p));
    if (found) writePages.push(found);
  }

  const seedPages = [...pinnedPages, ...readPages];
  const seedKeys = new Set(seedPages.map((p) => normalizePathKey(p.path)));
  const isMeta = (k: string) => k === 'wiki/index.md' || k === 'wiki/log.md' || k === 'schema.md';
  const oneHopNeighbors: SopNodeContextProjection['oneHopNeighbors'] = [];
  const seenHop = new Set<string>();

  if (ctxInfo.expandLinksHops > 0) {
    for (const seed of seedPages) {
      for (const link of seed.links) {
        const k = resolveLinkTargetKey(link);
        if (!k || seedKeys.has(k) || seenHop.has(k) || isMeta(k)) continue;
        const nbr = pageByKey.get(k);
        if (!nbr) continue;
        seenHop.add(k);
        oneHopNeighbors.push({ page: nbr, relation: 'outbound_link', viaPath: seed.path });
      }
      for (const bl of backlinksByKey.get(normalizePathKey(seed.path)) ?? []) {
        const k = normalizePathKey(bl.path);
        if (seedKeys.has(k) || seenHop.has(k) || isMeta(k)) continue;
        seenHop.add(k);
        oneHopNeighbors.push({ page: bl, relation: 'backlink', viaPath: seed.path });
      }
    }
  }

  const estTokens = (chars: number) => Math.max(1, Math.ceil(chars / 4));
  const pinnedTok = pinnedPages.reduce((sum, p) => sum + estTokens(p.content.length + 40), 0);
  const readFullTok = readPages.reduce((sum, p) => sum + estTokens(p.content.length + 40), 0);
  const readSummaryTok = readPages.reduce((sum, p) => sum + estTokens((p.summary || p.title).length + 140), 0);
  const hopSummaryTok = oneHopNeighbors.reduce(
    (sum, h) => sum + estTokens((h.page.summary || h.page.title).length + 80),
    0,
  );
  const estimatedTokensLegacy = pinnedTok + readFullTok;
  // Tiered mode uses full reads if comfortably under budget, otherwise compact summaries + 1-hop summaries
  const readFits = pinnedTok + readFullTok + hopSummaryTok <= Math.floor(budgetTokens * 0.85);
  const estimatedTokensTiered = pinnedTok + (readFits ? readFullTok : readSummaryTok) + hopSummaryTok;
  const savedPercent =
    estimatedTokensLegacy > estimatedTokensTiered && estimatedTokensLegacy > 0
      ? Math.round((1 - estimatedTokensTiered / estimatedTokensLegacy) * 100)
      : 0;

  return {
    workflowId: workflow.id,
    workflowSlug: workflow.slug,
    nodeId: node.id,
    nodeLabel: node.label?.trim() || node.id,
    nodeType: node.type,
    ...(ctxInfo.teammateSlug ? { teammateSlug: ctxInfo.teammateSlug } : {}),
    pinnedPaths,
    readPaths,
    writePaths,
    pinnedPages,
    readPages,
    oneHopNeighbors,
    writePages,
    missingPaths,
    estimatedTokensTiered,
    estimatedTokensLegacy,
    budgetTokens,
    savedPercent,
  };
}
