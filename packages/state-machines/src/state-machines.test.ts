import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { WorkflowDslV1Schema, type AppCapabilities } from '@rakko/contracts';
import {
  CapturedTextBuffer,
  acceptWorkerDispatch,
  archiveWorker,
  cancelQueuedMessage,
  completeTaskAndUnlock,
  createInitialTaskBoard,
  createInitialWorkerState,
  dequeueNextPending,
  diffAppCapabilities,
  guardNestedCall,
  hibernateWorker,
  holdQueuedMessage,
  markWorkerReady,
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
});
