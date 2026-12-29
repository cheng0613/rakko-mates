import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { WorkflowDslV1Schema, type AppCapabilities } from '@rakko/contracts';
import {
  CapturedTextBuffer,
  acceptWorkerDispatch,
  archiveWorker,
  buildScheduleFireKey,
  cancelQueuedMessage,
  completeTaskAndUnlock,
  computeAutoLayoutPositions,
  computeDownstreamNodes,
  computeLineDiff,
  computeNextCronTimestamp,
  computeUpstreamAncestors,
  createInitialTaskBoard,
  createInitialWorkerState,
  dequeueNextPending,
  detectSubWorkflowCycle,
  diffAppCapabilities,
  evaluateEdgeCondition,
  evaluateSafeTemplate,
  guardNestedCall,
  hibernateWorker,
  holdQueuedMessage,
  markWorkerReady,
  mergeCapabilityOverlay,
  mergeQueuedMessages,
  moveQueuedMessage,
  recordWorkerReport,
  releaseQueuedMessage,
  settleWorkerTurn,
  updateQueuedMessage,
  validateTaskDag,
  validateWorkflowGraph,
  type OrcaQueueState,
} from './index.js';

describe('@rakko/state-machines', () => {
  it('enforces Orca worker epoch fencing and fallback report semantics (CT-03 / CT-04)', () => {
    let w = markWorkerReady(createInitialWorkerState());
    w = acceptWorkerDispatch(w);
    expect(w.activeDispatchEpoch).toBe(1);

    // send_to_lead does NOT end the turn
    w = recordWorkerReport(w, 1);
    expect(w.status).toBe('running');
    expect(w.reportFulfilled).toBe(true);

    // Stale epoch is rejected
    expect(() => settleWorkerTurn(w, 0, 'failed')).toThrow(/Stale turn_end epoch/);

    const settled = settleWorkerTurn(w, 1, 'completed');
    expect(settled.state.status).toBe('idle');
    expect(settled.needsFallbackReport).toBe(false);

    // Forgotten report triggers fallback on completed/failed, but NOT on stopped_by_user
    const w2 = acceptWorkerDispatch(settled.state);
    expect(settleWorkerTurn(w2, 2, 'completed').needsFallbackReport).toBe(true);
    expect(settleWorkerTurn(w2, 2, 'stopped_by_user').needsFallbackReport).toBe(false);

    const idle2 = settleWorkerTurn(w2, 2, 'completed').state;
    const hib = hibernateWorker(idle2, {
      hasQueuedMessages: false,
      hasPendingApprovalOrQuestion: false,
      hasActiveControlLease: false,
      isResumable: true,
    });
    expect(archiveWorker(hib).status).toBe('archived');
  });

  it('property: every stale dispatch epoch is rejected by worker state machine', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 25 }), (cycles, probeEpoch) => {
        let state = markWorkerReady(createInitialWorkerState());
        for (let i = 0; i < cycles; i++) {
          state = acceptWorkerDispatch(state);
          if (i < cycles - 1) {
            state = settleWorkerTurn(state, state.activeDispatchEpoch, 'completed').state;
          }
        }
        if (probeEpoch !== state.activeDispatchEpoch) {
          expect(() => recordWorkerReport(state, probeEpoch)).toThrow();
          expect(() => settleWorkerTurn(state, probeEpoch, 'failed')).toThrow();
        }
      }),
    );
  });

  it('validates Task Board DAG via Kahn sort and unlocks downstream tasks atomically (CT-07)', () => {
    const board = createInitialTaskBoard([
      { id: 't1', title: 'Schema' },
      { id: 't2', title: 'API', dependsOn: ['t1'] },
      { id: 't3', title: 'UI', dependsOn: ['t1'] },
      { id: 't4', title: 'E2E', dependsOn: ['t2', 't3'] },
    ]);
    expect(board.map((n) => [n.id, n.status])).toEqual([
      ['t1', 'ready'],
      ['t2', 'pending'],
      ['t3', 'pending'],
      ['t4', 'pending'],
    ]);

    const step1 = completeTaskAndUnlock(board, 't1');
    expect(step1.unlockedTaskIds).toEqual(['t2', 't3']);

    const step2 = completeTaskAndUnlock(step1.nodes, 't2');
    expect(step2.unlockedTaskIds).toEqual([]);

    const step3 = completeTaskAndUnlock(step2.nodes, 't3');
    expect(step3.unlockedTaskIds).toEqual(['t4']);

    expect(() =>
      validateTaskDag([
        { id: 'a', dependsOn: ['b'] },
        { id: 'b', dependsOn: ['a'] },
      ]),
    ).toThrow(/Cycle detected/);
  });

  it('property: any acyclic forward-only graph passes Kahn topological sort', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 12 }), (count) => {
        const nodes = Array.from({ length: count }, (_, i) => ({
          id: `n${i}`,
          dependsOn: i === 0 ? [] : [`n${i - 1}`],
        }));
        const order = validateTaskDag(nodes);
        expect(order).toHaveLength(count);
        for (let i = 1; i < count; i++) {
          expect(order.indexOf(`n${i - 1}`)).toBeLessThan(order.indexOf(`n${i}`));
        }
      }),
    );
  });

  it('handles atomic queue edits, optimistic locks, ALREADY_DISPATCHED and Queue note (CT-05 / CT-06)', () => {
    let q: OrcaQueueState = {
      version: 1,
      items: [
        { id: 'q1', direction: 'lead_to_worker', content: 'first', status: 'pending', priority: 0 },
        { id: 'q2', direction: 'lead_to_worker', content: 'second', status: 'pending', priority: 0 },
        { id: 'q3', direction: 'lead_to_worker', content: 'third', status: 'pending', priority: 0 },
      ],
    };

    q = moveQueuedMessage(q, 'q3', 0, 1);
    expect(q.items[0]?.id).toBe('q3');

    q = updateQueuedMessage(q, 'q3', 'urgent third', 2);
    expect(q.items[0]?.content).toBe('urgent third');

    // Stale version fails with QUEUE_CHANGED
    expect(() => mergeQueuedMessages(q, ['q1', 'q2'], 'combined', 1)).toThrow(/Queue version conflict/);

    q = mergeQueuedMessages(q, ['q1', 'q2'], 'combined', 3);
    const popped = dequeueNextPending(q);
    expect(popped.dispatched?.id).toBe('q3');
    expect(popped.remainingQueueNote).toContain('q1');

    expect(() => cancelQueuedMessage(popped.state, 'q3')).toThrow(/already dispatched/);

    // B1 Cindy hold/release: hold h1 so h2 bypasses it, then release h1 in place
    let hq: OrcaQueueState = {
      version: 1,
      items: [
        { id: 'h1', direction: 'lead_to_worker', content: 'hold me', status: 'pending', priority: 0 },
        { id: 'h2', direction: 'lead_to_worker', content: 'run me', status: 'pending', priority: 0 },
      ],
    };
    hq = holdQueuedMessage(hq, 'h1', 1);
    const bypass = dequeueNextPending(hq);
    expect(bypass.dispatched?.id).toBe('h2');
    expect(bypass.remainingQueueNote).toContain('h1');
    const released = releaseQueuedMessage(bypass.state, 'h1');
    expect(dequeueNextPending(released).dispatched?.id).toBe('h1');

    // CapturedTextBuffer preserves UTF-16 surrogate pairs on truncation
    const cap = new CapturedTextBuffer(5);
    cap.append('A🚀B🚀C');
    expect(cap.wasTruncated()).toBe(true);
    expect(cap.getText().length).toBeLessThanOrEqual(5);
    expect(cap.getText().charCodeAt(0) < 0xdc00 || cap.getText().charCodeAt(0) > 0xdfff).toBe(true);
  });

  it('guards workflow graph cycles, call depth <= 3 and budget caps (WT-05)', () => {
    const valid = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'qa-flow' },
      nodes: [
        { id: 'build', type: 'orca_team' },
        { id: 'qa', type: 'cua_action' },
      ],
      edges: [
        { from: 'build', to: 'qa' },
        { from: 'qa', to: 'build', condition: 'loop:retry' },
      ],
    });
    expect(validateWorkflowGraph(valid)).toEqual(['build', 'qa']);

    const cyclic = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'bad-flow' },
      nodes: [
        { id: 'a', type: 'deterministic' },
        { id: 'b', type: 'deterministic' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    });
    expect(() => validateWorkflowGraph(cyclic)).toThrow(/Cycle detected/);

    const depth1 = guardNestedCall({ rootRunId: 'wfr_1', callStackDepth: 0, maxCallDepth: 3, budgetCapMicros: 500_000 });
    const depth2 = guardNestedCall(depth1, { spentMicros: 100_000 });
    const depth3 = guardNestedCall(depth2, { spentMicros: 100_000 });
    expect(depth3.callStackDepth).toBe(3);
    expect(() => guardNestedCall(depth3)).toThrow(/Nested call depth/);
    expect(() => guardNestedCall(depth1, { spentMicros: 500_000 })).toThrow(/budget exhausted/);
  });

  it('detects all 8 dimensions of app capability escalation (APP-03)', () => {
    const base: AppCapabilities = {
      kvStorage: { scope: 'per-user', maxMb: 5 },
      records: { collections: ['notes'], scope: 'per-user', externalShareWriteMode: 'none', maxMb: 10 },
      files: { scope: 'per-user', maxFileMb: 5, maxTotalMb: 20 },
      knowledgeBase: { mode: 'mounted', maxMb: 10, allowRuntimeUpload: false, mountedReadonlyKbSlugs: ['docs'] },
      aiCompletion: { allowedTiers: ['fast'] },
      workflows: ['flow-a'],
      mcpTools: ['tool-a'],
      networkDomains: ['api.example.com'],
    };

    // Identical or reduced permissions -> smooth upgrade
    expect(diffAppCapabilities(base, base).requiresReapproval).toBe(false);

    // Expanding any dimension -> requires re-approval
    const expanded: AppCapabilities = {
      kvStorage: { scope: 'per-workspace', maxMb: 5 },
      records: { collections: ['notes', 'invoices'], scope: 'per-user', externalShareWriteMode: 'append-only', maxMb: 10 },
      files: { scope: 'per-user', maxFileMb: 10, maxTotalMb: 20 },
      knowledgeBase: { mode: 'dedicated', maxMb: 20, allowRuntimeUpload: true, mountedReadonlyKbSlugs: ['docs', 'hr'] },
      aiCompletion: { allowedTiers: ['fast', 'reasoning'] },
      workflows: ['flow-a', 'flow-b'],
      mcpTools: ['tool-a', 'tool-b'],
      networkDomains: ['api.example.com', 'evil.example.org'],
    };
    const diff = diffAppCapabilities(base, expanded);
    expect(diff.requiresReapproval).toBe(true);
    expect(diff.escalations.map((e) => e.dimension)).toEqual([
      'kvStorage',
      'records',
      'files',
      'knowledgeBase',
      'aiCompletion',
      'workflows',
      'mcpTools',
      'networkDomains',
    ]);
  });

  it('evaluates safe workflow templates, conditions, upstream/downstream subgraphs, and 5-field cron schedules (WT-01 / WT-04 / KM-06)', () => {
    const scope = {
      inputs: { repo: 'rakko-mates', retries: 2 },
      nodes: { plan: { output: { summary: 'Auth Spec', tasks: ['api', 'ui'] } } },
      secrets: { API_KEY: 'top-secret' },
    };
    expect(evaluateSafeTemplate('Build {{ inputs.repo }}: {{ nodes.plan.output.summary }}', scope)).toBe(
      'Build rakko-mates: Auth Spec',
    );
    expect(evaluateSafeTemplate('{{ nodes.plan.output.tasks[1] }}', scope)).toBe('ui');
    // Secrets are redacted unless explicitly allowed at execution sink
    expect(evaluateSafeTemplate('{{ secrets.API_KEY }}', scope)).toBe('[REDACTED_SECRET]');
    expect(evaluateSafeTemplate('{{ secrets.API_KEY }}', scope, { allowSecrets: true })).toBe('top-secret');
    // Code injection and prototype traversal blocked
    expect(() => evaluateSafeTemplate('{{ process.exit(1) }}', scope)).toThrow();
    expect(() => evaluateSafeTemplate('{{ inputs.__proto__ }}', scope)).toThrow();

    expect(evaluateEdgeCondition("status == 'succeeded' && output.exitCode == 0", { status: 'succeeded', output: { exitCode: 0 } })).toBe(true);
    expect(evaluateEdgeCondition("decision == 'approved'", { status: 'succeeded', decision: 'rejected' })).toBe(false);

    const dsl = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'diamond-flow' },
      nodes: [
        { id: 'plan', type: 'teammate_agent' },
        { id: 'backend', type: 'orca_team' },
        { id: 'frontend', type: 'teammate_agent' },
        { id: 'test', type: 'deterministic' },
        { id: 'gate', type: 'human_gate' },
      ],
      edges: [
        { from: 'plan', to: 'backend' },
        { from: 'plan', to: 'frontend' },
        { from: 'backend', to: 'test' },
        { from: 'frontend', to: 'test' },
        { from: 'test', to: 'gate' },
        { from: 'gate', to: 'backend', condition: 'loop:rework' },
      ],
    });
    expect([...computeUpstreamAncestors(dsl, 'test')].sort()).toEqual(['backend', 'frontend', 'plan']);
    // Reworking from backend touches backend -> test -> gate, leaving frontend untouched!
    expect([...computeDownstreamNodes(dsl, 'backend')].sort()).toEqual(['backend', 'gate', 'test']);

    // 5-field cron next match + deterministic fire key
    const base = Date.UTC(2026, 11, 29, 8, 59, 10);
    const next = computeNextCronTimestamp('0 9 * * *', base);
    expect(next).toBe(Date.UTC(2026, 11, 29, 9, 0, 0));
    expect(buildScheduleFireKey('sch_1', next)).toBe(`sch_1:${Math.floor(next / 1000)}`);
  });

  it('validates B2.6 sub_workflow cycles/depth, capability overlays, auto-layout, and line diffs', () => {
    const mkFlow = (slug: string, childSlug?: string) =>
      WorkflowDslV1Schema.parse({
        apiVersion: 'rakko.dev/v1',
        kind: 'Workflow',
        metadata: { slug },
        nodes: childSlug
          ? [
              { id: 'start', type: 'deterministic', config: { kind: 'script', command: 'echo ok' } },
              { id: 'sub', type: 'sub_workflow', config: { workflowSlug: childSlug } },
            ]
          : [{ id: 'leaf', type: 'deterministic', config: { kind: 'script', command: 'echo leaf' } }],
        edges: childSlug ? [{ from: 'start', to: 'sub' }] : [],
      });

    // Valid 3-level nesting succeeds (depth 0 -> 1 -> 2 -> 3)
    const validMap = new Map([
      ['root-flow', mkFlow('root-flow', 'mid-flow')],
      ['mid-flow', mkFlow('mid-flow', 'inner-flow')],
      ['inner-flow', mkFlow('inner-flow', 'leaf-flow')],
      ['leaf-flow', mkFlow('leaf-flow')],
    ]);
    expect(detectSubWorkflowCycle('root-flow', validMap).maxDepthReached).toBe(3);

    // Depth 4 exceeds MAX_ALLOWED_CALL_DEPTH (3)
    const tooDeepMap = new Map([
      ...validMap,
      ['leaf-flow', mkFlow('leaf-flow', 'too-deep')],
      ['too-deep', mkFlow('too-deep')],
    ]);
    expect(() => detectSubWorkflowCycle('root-flow', tooDeepMap)).toThrow(/exceeds hard cap 3/);

    // Direct or indirect cycle rejected with DAG_CYCLE_DETECTED
    const cyclicMap = new Map([
      ['flow-a', mkFlow('flow-a', 'flow-b')],
      ['flow-b', mkFlow('flow-b', 'flow-a')],
    ]);
    expect(() => detectSubWorkflowCycle('flow-a', cyclicMap)).toThrow(/Sub-workflow cycle detected/);

    // Capability overlay merges extra skills/MCP/plugins while honoring disabledSkills
    const merged = mergeCapabilityOverlay(
      {
        boundSkills: ['vue', 'legacy-skill'],
        allowedMcpTools: ['github.search'],
        boundPlugins: ['app_a'],
        permissionMode: 'workspace-write',
        worktreeMode: 'isolated_worktree',
        primaryRoute: 'standard',
      },
      {
        extraSkills: ['unslop', 'vue'],
        disabledSkills: ['legacy-skill'],
        extraMcpTools: ['jira.create'],
        extraPlugins: ['app_b'],
        modelGroup: 'reasoning',
        promptAppendix: 'Keep diff minimal.',
      },
    );
    expect(merged.effectiveSkills).toEqual(['vue', 'unslop']);
    expect(merged.effectiveMcpTools).toEqual(['github.search', 'jira.create']);
    expect(merged.effectivePlugins).toEqual(['app_a', 'app_b']);
    expect(merged.effectiveModelGroup).toBe('reasoning');
    expect(merged.promptAppendix).toBe('Keep diff minimal.');

    // Auto-layout assigns strictly increasing x across topological layers
    const pos = computeAutoLayoutPositions(validMap.get('root-flow')!);
    expect(pos.sub!.x).toBeGreaterThan(pos.start!.x);

    // Strict JS === / !== edge conditions work alongside == / !=
    expect(evaluateEdgeCondition("status === 'succeeded'", { status: 'succeeded' })).toBe(true);
    expect(evaluateEdgeCondition("status !== 'failed'", { status: 'succeeded' })).toBe(true);
    expect(evaluateEdgeCondition("status === 'failed'", { status: 'succeeded' })).toBe(false);

    // Deterministic line diff
    const diff = computeLineDiff('alpha\nbeta\ngamma', 'alpha\nbeta2\ngamma\ndelta');
    expect(diff.addedLines).toBe(2);
    expect(diff.removedLines).toBe(1);
    expect(diff.unifiedText).toContain('-beta');
    expect(diff.unifiedText).toContain('+beta2');
    expect(diff.unifiedText).toContain('+delta');
  });
});
