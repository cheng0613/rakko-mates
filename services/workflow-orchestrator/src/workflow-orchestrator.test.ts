import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkflowDslV1Schema, type RequestContext, type WorkflowDslV1 } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import {
  WorkflowOrchestratorRepository,
  createWorkflowOrchestratorService,
  workflowDslToYaml,
  yamlToWorkflowDsl,
} from './index.js';
import { startWorkflowOrchestratorServer } from './server.js';

function makeCtx(overrides?: Partial<RequestContext>): RequestContext {
  return {
    traceId: 'tr_wf_test',
    orgId: 'org_solo',
    workspaceId: 'ws_solo',
    actorUserId: 'usr_solo',
    actorRole: 'owner',
    ...overrides,
  };
}

describe('@rakko/service-workflow-orchestrator (Stage B2 · LoopForge SOP Engine)', () => {
  it('WT-01 & WT-02: round-trips Workflow DSL v1 <-> YAML losslessly and rejects unbounded DAG cycles', async () => {
    const dsl: WorkflowDslV1 = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'feature-sop', name: 'Feature Delivery SOP', version: 1, visibility: 'workspace' },
      inputs: { requirement: { type: 'string', required: true } },
      nodes: [
        { id: 'plan', type: 'teammate_agent', label: 'Plan', config: { prompt: 'Plan {{ inputs.requirement }}' }, ui: { x: 40, y: 120 } },
        { id: 'build', type: 'orca_team', label: 'Build', config: { goal: '{{ nodes.plan.output.text }}' }, ui: { x: 320, y: 120 } },
        { id: 'test', type: 'deterministic', label: 'Test', config: { kind: 'script', command: 'echo ok' }, ui: { x: 600, y: 120 } },
        { id: 'gate', type: 'human_gate', label: 'Review', config: { mode: 'approve_reject' }, ui: { x: 880, y: 120 } },
      ],
      edges: [
        { from: 'plan', to: 'build' },
        { from: 'build', to: 'test' },
        { from: 'test', to: 'gate' },
        { from: 'gate', to: 'build', condition: 'loop:rework' },
      ],
    });

    const yamlText = workflowDslToYaml(dsl);
    const roundTripped = yamlToWorkflowDsl(yamlText);
    expect(roundTripped).toEqual(dsl);

    // Unbounded cycle without loop: prefix MUST throw DAG_CYCLE_DETECTED
    const badYaml = workflowDslToYaml({
      ...dsl,
      edges: [
        { from: 'plan', to: 'build' },
        { from: 'build', to: 'plan' },
      ],
    });
    expect(() => yamlToWorkflowDsl(badYaml)).toThrowError(/Cycle detected/);
  });

  it('WT-03 & WT-11: persists checkpoints across restart, supports human_gate reject_to_node preserving workspace files & sibling branches, deterministic exit-code gating, Preview extraction, and workspaceRunId borrowing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-wf-b2-'));
    const dbFile = path.join(tmpDir, 'wf.sqlite');
    const workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'keep-me.txt'), 'preserved across rework\n', 'utf8');

    const executedNodes: string[] = [];
    let scriptShouldFail = true;

    const makeRuntime = () => ({
      async runAgentNode(_ctx: RequestContext, input: { nodeId: string; prompt: string }) {
        executedNodes.push(input.nodeId);
        return { text: `output-of-${input.nodeId}`, output: { summary: `ok-${input.nodeId}` }, costMicros: 1000 };
      },
      async runShellCommand(_ctx: RequestContext, input: { command: string }) {
        executedNodes.push('test_gate');
        if (scriptShouldFail) {
          return { exitCode: 1, stdout: '', stderr: 'unit test failed' };
        }
        return { exitCode: 0, stdout: 'all tests green', stderr: '' };
      },
      async extractPreviewToSandbox(_ctx: RequestContext, input: { nodeId: string; title: string }) {
        executedNodes.push(input.nodeId);
        return { previewUrl: `http://127.0.0.1:3742/apps/preview-${input.nodeId}`, assetUri: 'asset://prj_1/ast_prev' };
      },
    });

    const dsl = WorkflowDslV1Schema.parse({
      apiVersion: 'rakko.dev/v1',
      kind: 'Workflow',
      metadata: { slug: 'loopforge-flow', name: 'LoopForge Pipeline' },
      nodes: [
        { id: 'plan', type: 'teammate_agent', config: { prompt: 'Design feature' } },
        { id: 'docs_branch', type: 'teammate_agent', config: { prompt: 'Write docs' } },
        { id: 'code_branch', type: 'teammate_agent', config: { prompt: 'Implement code' } },
        { id: 'test_gate', type: 'deterministic', config: { kind: 'script', command: 'pnpm test' } },
        { id: 'preview', type: 'deterministic', config: { kind: 'preview_extract', title: 'UI Preview', htmlContent: '<h1>Hi</h1>' } },
        { id: 'review_gate', type: 'human_gate', config: { mode: 'diff_review' } },
        { id: 'finish', type: 'control', config: { kind: 'pass' } },
      ],
      edges: [
        { from: 'plan', to: 'docs_branch' },
        { from: 'plan', to: 'code_branch' },
        { from: 'code_branch', to: 'test_gate' },
        { from: 'test_gate', to: 'preview' },
        { from: 'docs_branch', to: 'review_gate' },
        { from: 'preview', to: 'review_gate' },
        { from: 'review_gate', to: 'finish', condition: "decision == 'approved'" },
        { from: 'review_gate', to: 'code_branch', condition: 'loop:rework' },
      ],
    });

    const ctx = makeCtx();
    try {
      const repo1 = new WorkflowOrchestratorRepository(dbFile);
      const svc1 = createWorkflowOrchestratorService({ repository: repo1, runtime: makeRuntime() });
      await svc1.saveWorkflow(ctx, { definition: dsl, publish: true });

      // 1. First run fails deterministically at test_gate (exitCode=1) while docs_branch succeeded!
      const run1 = await svc1.startRun(ctx, { slugOrId: 'loopforge-flow', workingDir: workDir });
      expect(run1.run.status).toBe('failed');
      expect(run1.steps.find((s) => s.nodeId === 'docs_branch')?.status).toBe('succeeded');
      expect(run1.steps.find((s) => s.nodeId === 'test_gate')?.status).toBe('failed');

      // Borrow workspace via workspaceRunId, fix code, close & simulate daemon restart!
      const bound = await svc1.bindWorkspaceRun(ctx, { runId: run1.run.id, workspaceRunId: 'ses_borrowed_1' });
      expect(bound.workspaceRunId).toBe('ses_borrowed_1');
      repo1.close();

      // 2. WT-03: Reopen on same SQLite DB after restart -> resumeRun skips plan & docs_branch & code_branch!
      scriptShouldFail = false;
      executedNodes.length = 0;
      const repo2 = new WorkflowOrchestratorRepository(dbFile);
      const svc2 = createWorkflowOrchestratorService({ repository: repo2, runtime: makeRuntime() });
      const resumed = await svc2.resumeRun(ctx, { runId: run1.run.id });
      expect(resumed.run.status).toBe('waiting_human');
      expect(resumed.run.pendingGateNodeId).toBe('review_gate');
      expect(executedNodes).toEqual(['test_gate', 'preview']); // plan/docs/code NOT re-executed!
      expect(resumed.run.previewUrls).toContain('http://127.0.0.1:3742/apps/preview-preview');

      // 3. WT-11: human_gate reject_to_node('code_branch') reworks ONLY code_branch -> test_gate -> preview -> review_gate,
      //    preserving docs_branch Checkpoint AND workspace files on disk!
      executedNodes.length = 0;
      const reworked = await svc2.resolveHumanGate(ctx, {
        runId: run1.run.id,
        decision: 'reject_to_node',
        targetNodeId: 'code_branch',
        comment: 'Please tighten error handling',
      });
      expect(reworked.run.status).toBe('waiting_human');
      expect(executedNodes).toEqual(['code_branch', 'test_gate', 'preview']); // docs_branch & plan untouched!
      expect(fs.readFileSync(path.join(workDir, 'keep-me.txt'), 'utf8')).toContain('preserved across rework');

      // 4. Approve human_gate -> finish succeeds!
      const done = await svc2.resolveHumanGate(ctx, {
        runId: run1.run.id,
        decision: 'approve',
        comment: 'LGTM',
      });
      expect(done.run.status).toBe('succeeded');
      repo2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('WT-04 & WT-05: supports $0 Replay-from-Node Checkpoint reuse, CALL_DEPTH_EXCEEDED guard, and BUDGET_CAP_EXCEEDED freeze + resume', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    const executed: string[] = [];
    const svc = createWorkflowOrchestratorService({
      repository: repo,
      runtime: {
        async runAgentNode(_ctx, input) {
          executed.push(`${input.nodeId}:${input.prompt}`);
          return { text: `res:${input.prompt}`, costMicros: 50_000 };
        },
        async runOrcaTeamNode(_ctx, input) {
          executed.push(`orca:${input.nodeId}:depth=${input.callContext.callStackDepth}`);
          return { teamId: 'tm_sub', summary: 'sub team ok', costMicros: 20_000 };
        },
      },
    });
    const ctx = makeCtx();

    try {
      const dsl = WorkflowDslV1Schema.parse({
        apiVersion: 'rakko.dev/v1',
        kind: 'Workflow',
        metadata: { slug: 'replay-flow', name: 'Replay Flow' },
        limits: { maxBudgetUsd: 1, maxCallDepth: 3 },
        nodes: [
          { id: 'step1', type: 'teammate_agent', config: { prompt: 'A' } },
          { id: 'step2', type: 'teammate_agent', config: { prompt: 'B' } },
          { id: 'step3', type: 'orca_team', config: { goal: '{{ nodes.step2.output.text }}' } },
        ],
        edges: [
          { from: 'step1', to: 'step2' },
          { from: 'step2', to: 'step3' },
        ],
      });
      await svc.saveWorkflow(ctx, { definition: dsl, publish: true });

      const baseRun = await svc.startRun(ctx, { slugOrId: 'replay-flow' });
      expect(baseRun.run.status).toBe('succeeded');
      expect(baseRun.run.spentMicros).toBe(120_000);

      // WT-04: Replay from step2 with override prompt -> step1 is reused at $0 cost!
      executed.length = 0;
      const replayed = await svc.replayFromNode(ctx, {
        parentRunId: baseRun.run.id,
        fromNodeId: 'step2',
        overrideConfig: { prompt: 'B-v2' },
      });
      expect(replayed.run.status).toBe('succeeded');
      expect(replayed.run.parentRunId).toBe(baseRun.run.id);
      expect(replayed.run.replayFromNodeId).toBe('step2');
      const step1Reused = replayed.steps.find((s) => s.nodeId === 'step1')!;
      expect(step1Reused.reusedFromStepId).toBeTruthy();
      expect(step1Reused.costMicros).toBe(0);
      expect(executed).toEqual(['step2:B-v2', 'orca:step3:depth=1']);
      expect(replayed.run.spentMicros).toBe(70_000);

      // WT-05 (Part A): Call depth exceeded (depth 3 -> 4) rejected with CALL_DEPTH_EXCEEDED
      await expect(
        svc.startRun(
          makeCtx({
            callContext: { rootRunId: 'wfr_root', callStackDepth: 3, maxCallDepth: 3 },
          }),
          { slugOrId: 'replay-flow' },
        ),
      ).rejects.toMatchObject({ code: 'CALL_DEPTH_EXCEEDED' });

      // WT-05 (Part B): Tight budget freezes run into waiting_human rather than dropping state; top-up resumes cleanly!
      const tight = await svc.startRun(ctx, { slugOrId: 'replay-flow', budgetCapMicros: 50_000 });
      expect(tight.run.status).toBe('waiting_human');
      expect(tight.run.error).toContain('exhausted budget');
      const toppedUp = await svc.resumeRun(ctx, { runId: tight.run.id, extraBudgetMicros: 200_000 });
      expect(toppedUp.run.status).toBe('succeeded');
    } finally {
      repo.close();
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startWorkflowOrchestratorServer({ internalSecret: 'sec_wf_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'workflow-orchestrator' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'workflow-orchestrator': handle.baseUrl },
        internalSecret: 'sec_wf_test',
      });
      const ctx = makeCtx();
      const saved = await rpc.invoke<{ workflow: { id: string; slug: string } }>('workflow-orchestrator', 'saveWorkflow', ctx, {
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'smoke-sop', name: 'Smoke SOP' },
          nodes: [{ id: 'n1', type: 'control', config: { kind: 'pass' } }],
          edges: [],
        },
      });
      expect(saved.workflow.id).toMatch(/^wf_/);
      expect(saved.workflow.slug).toBe('smoke-sop');
    } finally {
      await handle.close();
    }
  });

  it('B2.5: runs draft startTestRun -> human teammate gate -> reject_to_node with resume_on_rework -> verified save', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    const sessionCalls: Array<{ nodeId: string; resumeSessionId?: string; reworkReason?: string }> = [];
    const svc = createWorkflowOrchestratorService({
      repository: repo,
      runtime: {
        resolveTeammate: async (_ctx, slug) =>
          slug === 'zhang-approver'
            ? {
                id: 'tmt_human_1',
                orgId: 'org_1',
                workspaceId: 'ws_1',
                slug: 'zhang-approver',
                displayName: '张工',
                kind: 'human',
                roleCategory: 'reviewer',
                visibility: 'workspace',
                version: 1,
                personaPrompt: '审核上线风险',
                defaultHarness: 'pi',
                modelPolicy: { primaryRoute: 'standard', fallbackRoutes: [] },
                permissionMode: 'read-only',
                worktreeMode: 'shared_root',
                boundSkills: [],
                allowedMcpTools: '*',
                boundPlugins: [],
                cuaEnabled: false,
                readProjectMemory: true,
                writeProjectMemory: false,
                wikiWritePaths: ['wiki/**'],
                humanProfile: { userId: 'usr_zhang', email: 'zhang@example.com', title: 'Architect', notifyChannel: 'inbox' },
                createdBy: 'usr_1',
                createdAtMs: 1,
                updatedAtMs: 1,
              }
            : null,
        runAgentNode: async (_ctx, input) => {
          sessionCalls.push({
            nodeId: input.nodeId,
            ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
            ...(input.reworkReason ? { reworkReason: input.reworkReason } : {}),
          });
          return {
            text: `done-${sessionCalls.length}`,
            sessionId: input.resumeSessionId ?? 'ses_dev_initial',
            costMicros: 5_000,
          };
        },
      },
    });
    const ctx = makeCtx();
    const projectId = 'prj_b25_wf';

    try {
      const draftDsl = {
        apiVersion: 'rakko.dev/v1' as const,
        kind: 'Workflow' as const,
        metadata: { slug: 'verified-delivery', name: '带真人审批的研发流', version: 1, visibility: 'workspace' as const },
        triggers: [{ type: 'manual' as const }],
        limits: { maxDurationSec: 3600, maxBudgetUsd: 10, maxCallDepth: 3, maxSteps: 20 },
        inputs: { requirement: { type: 'string' as const } },
        nodes: [
          {
            id: 'build',
            type: 'teammate_agent' as const,
            label: '编码伙伴',
            config: { teammateSlug: 'dev-ai', prompt: '实现需求', contextMode: 'resume_on_rework' },
          },
          {
            id: 'human_review',
            type: 'human_gate' as const,
            label: '张工审核',
            config: { mode: 'diff_review', approverTeammateSlugs: ['zhang-approver'], approverRoles: ['admin'] },
          },
        ],
        edges: [{ from: 'build', to: 'human_review' }],
      };

      // 1. Draft test run without polluting published workflow versions
      const testRun = await svc.startTestRun(ctx, { definition: draftDsl, projectId });
      expect(testRun.run.isTestRun).toBe(true);
      expect(testRun.run.status).toBe('waiting_human');
      expect(sessionCalls).toHaveLength(1);
      expect(sessionCalls[0]?.resumeSessionId).toBeUndefined();

      // 2. Non-approver viewer blocked by Host Authority on human_gate
      await expect(
        svc.resolveHumanGate(makeCtx({ actorUserId: 'usr_other', actorRole: 'viewer' }), {
          runId: testRun.run.id,
          decision: 'approve',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // 3. Assigned human teammate rejects to 'build' -> 'build' resumes SAME sessionId (resume_on_rework)!
      const reworked = await svc.resolveHumanGate(makeCtx({ actorUserId: 'usr_zhang', actorRole: 'operator' }), {
        runId: testRun.run.id,
        decision: 'reject_to_node',
        targetNodeId: 'build',
        comment: '请补齐边界校验',
      });
      expect(reworked.run.status).toBe('waiting_human');
      expect(sessionCalls).toHaveLength(2);
      expect(sessionCalls[1]?.resumeSessionId).toBe('ses_dev_initial');
      expect(sessionCalls[1]?.reworkReason).toBe('请补齐边界校验');

      // 4. Assigned human approves -> test run succeeds -> saveWorkflow binds verifiedRunId & projectId
      const passed = await svc.resolveHumanGate(makeCtx({ actorUserId: 'usr_zhang', actorRole: 'operator' }), {
        runId: testRun.run.id,
        decision: 'approve',
      });
      expect(passed.run.status).toBe('succeeded');

      const saved = await svc.saveWorkflow(ctx, {
        definition: draftDsl,
        projectId,
        publish: true,
        verifiedRunId: passed.run.id,
      });
      expect(saved.workflow.projectId).toBe(projectId);
      expect(saved.workflow.lastVerifiedRunId).toBe(passed.run.id);
      expect((await svc.listWorkflows(ctx, { projectId })).map((w) => w.slug)).toEqual(['verified-delivery']);
    } finally {
      repo.close();
    }
  });

  it('B2.6: runs sub_workflow with child human_gate passthrough, cycle guard, single-node Pin Mock, async stream, and context snapshots', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    const streamTopics: Array<{ runId: string; topic: string }> = [];
    const snapshotsCreated: string[] = [];
    const wikiWrites: Array<{ path: string; content: string }> = [];
    const capturedPrompts: string[] = [];

    const svc = createWorkflowOrchestratorService({
      repository: repo,
      onRunStreamEvent: (runId, topic) => streamTopics.push({ runId, topic }),
      runtime: {
        createContextSnapshot: async (_ctx, input) => {
          const id = `csn_${snapshotsCreated.length + 1}`;
          snapshotsCreated.push(`${id}:${input.label}`);
          return { id };
        },
        resolveNodeContextBlock: async (_ctx, input) =>
          `[Pinned Wiki ${input.contextSnapshotId ?? 'live'}: ${[...input.pinnedWikiPaths, ...input.readWikiPaths].join(',')}]`,
        writeWikiFromNode: async (_ctx, input) => {
          wikiWrites.push({ path: input.path, content: input.content });
          return { path: input.path, version: 1 };
        },
        runAgentNode: async (_ctx, input) => {
          capturedPrompts.push(input.prompt);
          return {
            text: `agent-out:${input.nodeId}:${input.capabilityOverlay?.extraSkills.join('+') ?? ''}`,
            sessionId: `ses_${input.nodeId}`,
            costMicros: 2_500,
          };
        },
      },
    });
    const ctx = makeCtx();
    const projectId = 'prj_b26';

    try {
      // 1. Save a reusable child SOP with a human_gate inside
      await svc.saveWorkflow(ctx, {
        projectId,
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'qa-sub-sop', name: 'QA 子流程', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 600, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 10 },
          inputs: { target: { type: 'string', default: 'auth' } },
          nodes: [
            {
              id: 'qa_agent',
              type: 'teammate_agent',
              label: 'QA 验证',
              config: {
                prompt: 'Verify {{ inputs.target }}',
                capabilityOverlay: { extraSkills: ['qa-skill'], extraMcpTools: ['jira.read'], extraPlugins: ['app_qa'] },
                contextConfig: { readWikiPaths: ['wiki/qa.md'], writeWikiPath: 'wiki/qa-report.md' },
              },
            },
            {
              id: 'qa_gate',
              type: 'human_gate',
              label: 'QA 签字',
              config: { mode: 'approve_reject', approverRoles: ['owner'] },
            },
          ],
          edges: [{ from: 'qa_agent', to: 'qa_gate' }],
        },
      });

      // 2. Save parent SOP embedding qa-sub-sop + pin_on_run_start contextPolicy
      await svc.saveWorkflow(ctx, {
        projectId,
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'master-release', name: '主发布 SOP', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 600, maxBudgetUsd: 10, maxCallDepth: 3, maxSteps: 20 },
          contextPolicy: {
            pinnedWikiPaths: ['wiki/arch.md'],
            snapshotMode: 'pin_on_run_start',
            maxContextTokens: 6000,
            autoSnapshotOnComplete: true,
          },
          inputs: { feature: { type: 'string', default: 'sso' } },
          nodes: [
            {
              id: 'call_qa',
              type: 'sub_workflow',
              label: '调用 QA 子流程',
              config: {
                workflowSlug: 'qa-sub-sop',
                inputMapping: { target: '{{ inputs.feature }}' },
              },
            },
            {
              id: 'finish_note',
              type: 'control',
              label: '收尾汇总',
              config: { kind: 'pass', inputs: '{{ nodes.call_qa.output.text }}' },
            },
          ],
          edges: [{ from: 'call_qa', to: 'finish_note' }],
        },
      });

      // 3. Static cycle rejection when child tries to call parent
      await expect(
        svc.saveWorkflow(ctx, {
          projectId,
          definition: {
            apiVersion: 'rakko.dev/v1',
            kind: 'Workflow',
            metadata: { slug: 'qa-sub-sop', name: 'Cyclic', version: 2, visibility: 'workspace' },
            triggers: [{ type: 'manual' }],
            limits: { maxDurationSec: 600, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 10 },
            inputs: {},
            nodes: [{ id: 'bad', type: 'sub_workflow', config: { workflowSlug: 'master-release' } }],
            edges: [],
          },
        }),
      ).rejects.toMatchObject({ code: 'DAG_CYCLE_DETECTED' });

      // 4. Start parent run -> pauses cleanly at child's human_gate!
      const pausedParent = await svc.startRun(ctx, { slugOrId: 'master-release', projectId });
      expect(pausedParent.run.status).toBe('waiting_human');
      expect(pausedParent.run.pendingGateNodeId).toBe('call_qa');
      expect(pausedParent.run.contextSnapshotId).toBe('csn_1');
      const subStep = pausedParent.steps.find((s) => s.nodeId === 'call_qa');
      expect(subStep?.childRunId).toBeTruthy();
      expect(capturedPrompts[0]).toContain('[Pinned Wiki csn_1: wiki/qa.md]');
      expect(capturedPrompts[0]).toContain('Verify sso');
      expect(wikiWrites).toHaveLength(1);
      expect(wikiWrites[0]?.path).toBe('wiki/qa-report.md');

      // 5. Transparent approval directly on parent run -> resolves child gate & auto-completes parent downstream!
      const finishedParent = await svc.resolveHumanGate(ctx, {
        runId: pausedParent.run.id,
        decision: 'approve',
        comment: 'LGTM',
      });
      expect(finishedParent.run.status).toBe('succeeded');
      expect(finishedParent.run.spentMicros).toBe(2_500);
      expect(finishedParent.steps.some((s) => s.nodeId === 'finish_note' && s.status === 'succeeded')).toBe(true);
      expect(snapshotsCreated.length).toBeGreaterThanOrEqual(2); // pin_on_run_start + autoSnapshotOnComplete
      expect(streamTopics.some((e) => e.topic === 'workflow.step.updated')).toBe(true);

      // 5b. Review #1 & #2: rejecting paused sub_workflow back to a parent node cancels child & re-runs parent,
      //     and cancelling a paused parent run cascades cancellation to the active child run!
      const pausedForReject = await svc.startRun(ctx, { slugOrId: 'master-release', projectId });
      const rejectChildId = pausedForReject.steps.find((s) => s.nodeId === 'call_qa')?.childRunId!;
      const rejectedParent = await svc.resolveHumanGate(ctx, {
        runId: pausedForReject.run.id,
        decision: 'reject_to_node',
        targetNodeId: 'call_qa',
        comment: 'Re-run QA sub-workflow',
      });
      expect((await svc.getRun(ctx, { runId: rejectChildId })).run.status).toBe('cancelled');
      expect(rejectedParent.run.status).toBe('waiting_human');

      const cancelChildId = rejectedParent.steps.filter((s) => s.nodeId === 'call_qa').at(-1)?.childRunId!;
      await svc.cancelRun(ctx, { runId: rejectedParent.run.id, reason: 'User clicked stop' });
      expect((await svc.getRun(ctx, { runId: cancelChildId })).run.status).toBe('cancelled');

      // 6. Single-node isolated execution with Pin Mock upstream output ($0 upstream cost)
      const single = await svc.runSingleNode(ctx, {
        slugOrId: 'master-release',
        nodeId: 'finish_note',
        pinnedOutputs: { call_qa: { text: 'mocked-qa-ok' } },
        projectId,
      });
      expect(single.step.status).toBe('succeeded');
      expect((single.step.output as { mergedInputs?: string }).mergedInputs).toBe('mocked-qa-ok');
      expect(single.steps.find((s) => s.nodeId === 'call_qa')?.reusedFromStepId).toBe('pin_mock');

      // 7. Non-blocking async test run returns immediately while driving in background
      const asyncRun = await svc.startTestRun(ctx, {
        slugOrId: 'master-release',
        pinnedOutputs: { call_qa: { text: 'mocked-fast' } },
        async: true,
        projectId,
      });
      expect(['running', 'succeeded']).toContain(asyncRun.run.status);
      await new Promise((r) => setTimeout(r, 80));
      const settled = await svc.getRun(ctx, { runId: asyncRun.run.id });
      expect(settled.run.status).toBe('succeeded');

      // 8. Version listing & rollback
      await svc.saveWorkflow(ctx, {
        projectId,
        definition: { ...pausedParent.run.definitionSnapshot, metadata: { slug: 'master-release', name: '主发布 v2', version: 2, visibility: 'workspace' } },
      });
      const versions = await svc.listWorkflowVersions(ctx, { slug: 'master-release' });
      expect(versions.map((v) => v.version)).toEqual([2, 1]);
      const rolled = await svc.rollbackWorkflowVersion(ctx, { slug: 'master-release', version: 1 });
      expect(rolled.workflow.version).toBe(1);
      expect(rolled.workflow.isDefault).toBe(true);
    } finally {
      repo.close();
    }
  });

  it('B2.7: binds step sessionId live, truly interrupts active sessions on cancelRun, and supports share_run_session', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    const ctx = makeCtx();
    const interrupted: string[] = [];
    const stepUpdates: Array<{ nodeId: string; status: string; sessionId?: string }> = [];
    const seenResumeIds: Array<{ nodeId: string; resumeSessionId?: string }> = [];
    let releaseSlowTurn: (() => void) | null = null;

    const svc = createWorkflowOrchestratorService({
      repository: repo,
      onRunStreamEvent: (_runId, topic, data) => {
        if (topic === 'workflow.step.updated') {
          const s = (data as { step?: { nodeId: string; status: string; sessionId?: string } }).step;
          if (s) stepUpdates.push({ nodeId: s.nodeId, status: s.status, ...(s.sessionId ? { sessionId: s.sessionId } : {}) });
        }
      },
      runtime: {
        runAgentNode: async (_ctx, input) => {
          seenResumeIds.push({ nodeId: input.nodeId, ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}) });
          const sid = input.resumeSessionId ?? `ses_live_${input.nodeId}`;
          input.onSessionBound?.(sid);
          if (input.nodeId === 'slow_step') {
            await new Promise<void>((resolve) => {
              releaseSlowTurn = resolve;
            });
          }
          return { text: `done:${input.nodeId}`, sessionId: sid, costMicros: 500 };
        },
        interruptSession: async (_ctx, sid) => {
          interrupted.push(sid);
          (releaseSlowTurn as (() => void) | null)?.();
        },
      },
    });

    try {
      // 1. share_run_session: step_b reuses step_a's sessionId in the same run
      await svc.saveWorkflow(ctx, {
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'shared-ctx-sop', name: '共享上下文 SOP', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 300, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 10 },
          inputs: {},
          nodes: [
            { id: 'step_a', type: 'teammate_agent', config: { prompt: 'A', contextMode: 'share_run_session' } },
            { id: 'step_b', type: 'teammate_agent', config: { prompt: 'B', contextMode: 'share_run_session' } },
          ],
          edges: [{ from: 'step_a', to: 'step_b' }],
        },
      });
      const sharedRun = await svc.startRun(ctx, { slugOrId: 'shared-ctx-sop' });
      expect(sharedRun.run.status).toBe('succeeded');
      expect(seenResumeIds).toEqual([
        { nodeId: 'step_a' },
        { nodeId: 'step_b', resumeSessionId: 'ses_live_step_a' },
      ]);

      // 2. Live onSessionBound + cancelRun interrupts active session & prevents cancelled step from flipping to succeeded
      await svc.saveWorkflow(ctx, {
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'cancel-live-sop', name: '取消实测 SOP', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 300, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 10 },
          inputs: {},
          nodes: [{ id: 'slow_step', type: 'teammate_agent', config: { prompt: 'Slow work' } }],
          edges: [],
        },
      });
      const asyncStarted = await svc.startRun(ctx, { slugOrId: 'cancel-live-sop', async: true });
      await new Promise((r) => setTimeout(r, 30));
      // Session was bound immediately while still running!
      expect(stepUpdates.some((u) => u.nodeId === 'slow_step' && u.status === 'running' && u.sessionId === 'ses_live_slow_step')).toBe(true);

      await svc.cancelRun(ctx, { runId: asyncStarted.run.id, reason: 'Stop now' });
      await new Promise((r) => setTimeout(r, 30));
      expect(interrupted).toEqual(['ses_live_slow_step']);
      const finalDetail = await svc.getRun(ctx, { runId: asyncStarted.run.id });
      expect(finalDetail.run.status).toBe('cancelled');
      expect(finalDetail.steps[0]?.status).toBe('cancelled');
    } finally {
      repo.close();
    }
  });

  it('B2.7-2: supports independent project <-> workflow bindings, cross-project refs propagation, and L3/L4 distillation hooks', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    const ctx = makeCtx();
    const seenExternalRefs: unknown[] = [];
    const distilledRuns: string[] = [];
    const recordedLessons: string[] = [];

    const svc = createWorkflowOrchestratorService({
      repository: repo,
      runtime: {
        resolveNodeContextBlock: async (_ctx, input) => {
          if (input.externalWikiRefs) seenExternalRefs.push(...input.externalWikiRefs);
          return '[Cross-Project Mount: prj_alpha/wiki/specs/api.md]';
        },
        onDistillRunSummary: async (_ctx, { run }) => {
          distilledRuns.push(`${run.workflowSlug}:${run.status}`);
        },
        onRecordReworkLesson: async (_ctx, { targetNodeId, reason }) => {
          recordedLessons.push(`${targetNodeId}:${reason}`);
        },
        runAgentNode: async (_ctx, input) => ({
          text: `agent_ran(${input.prompt.includes('Cross-Project Mount') ? 'with_ext' : 'plain'})`,
          sessionId: `ses_${input.nodeId}`,
          costMicros: 100,
        }),
      },
    });

    try {
      const globalSaved = await svc.saveWorkflow(ctx, {
        publish: true,
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'shared-release-sop', name: '公共发布 SOP', version: 1, visibility: 'workspace' },
          triggers: [{ type: 'manual' }],
          limits: { maxDurationSec: 300, maxBudgetUsd: 5, maxCallDepth: 3, maxSteps: 10 },
          inputs: {},
          nodes: [
            {
              id: 'dev',
              type: 'teammate_agent',
              config: {
                prompt: 'Build feature',
                contextConfig: {
                  readWikiPaths: [],
                  externalWikiRefs: [{ projectId: 'prj_alpha', paths: ['wiki/specs/api.md'] }],
                },
              },
            },
            { id: 'gate', type: 'human_gate', config: { mode: 'diff_review' } },
          ],
          edges: [{ from: 'dev', to: 'gate' }],
        },
      });

      // Bind independent workflow ID to project prj_beta without copying or mutating ownership
      const bound = await svc.bindWorkflowToProject(ctx, {
        projectId: 'prj_beta',
        workflowIdOrSlug: globalSaved.workflow.id,
        isDefault: true,
      });
      expect(bound.binding.workflowId).toBe(globalSaved.workflow.id);
      expect(bound.workflow.bindingKind).toBe('bound');

      const projList = await svc.listWorkflows(ctx, { projectId: 'prj_beta', includeGlobal: false });
      expect(projList).toHaveLength(1);
      expect(projList[0]?.id).toBe(globalSaved.workflow.id);
      expect(projList[0]?.bindingKind).toBe('bound');

      // Run in prj_beta -> hits human_gate -> reject_to_node -> records L3 lesson -> approve -> distills L4 summary
      const waiting = await svc.startRun(ctx, { slugOrId: globalSaved.workflow.id, projectId: 'prj_beta' });
      expect(waiting.run.status).toBe('waiting_human');
      expect(seenExternalRefs).toHaveLength(1);
      expect(waiting.steps[0]?.output).toMatchObject({ text: 'agent_ran(with_ext)' });

      const reworked = await svc.resolveHumanGate(ctx, {
        runId: waiting.run.id,
        decision: 'reject_to_node',
        targetNodeId: 'dev',
        comment: '补充错误码契约测试',
      });
      expect(reworked.run.status).toBe('waiting_human');
      expect(recordedLessons).toEqual(['dev:补充错误码契约测试']);

      const done = await svc.resolveHumanGate(ctx, { runId: waiting.run.id, decision: 'approve' });
      expect(done.run.status).toBe('succeeded');
      expect(distilledRuns).toEqual(['shared-release-sop:succeeded']);

      const unbindRes = await svc.unbindWorkflowFromProject(ctx, {
        projectId: 'prj_beta',
        workflowIdOrSlug: globalSaved.workflow.id,
      });
      expect(unbindRes.unbound).toBe(true);
      expect(await svc.listWorkflows(ctx, { projectId: 'prj_beta', includeGlobal: false })).toHaveLength(0);
    } finally {
      repo.close();
    }
  });

  it('Stage B3-01: cua_action passes assertions into previewAssetUris and fails + retries when checks fail', async () => {
    const repo = new WorkflowOrchestratorRepository(':memory:');
    let cuaCalls = 0;
    const svc = createWorkflowOrchestratorService({
      repository: repo,
      runtime: {
        runCuaAction: async (_ctx, input) => {
          cuaCalls += 1;
          if (input.url?.includes('flaky') && cuaCalls === 1) {
            return {
              status: 'failed',
              passed: false,
              failedChecks: ['text_contains failed: expected "Ready"'],
            };
          }
          return {
            status: 'passed',
            passed: true,
            screenshots: ['asset://prj_cua/ast_shot_1'],
            previewAssetUris: ['asset://prj_cua/ast_shot_1'],
          };
        },
      },
    });
    const ctx = makeCtx();

    try {
      const saved = await svc.saveWorkflow(ctx, {
        definition: {
          apiVersion: 'rakko.dev/v1',
          kind: 'Workflow',
          metadata: { slug: 'cua-verify-sop', name: 'CUA Verify SOP', version: 1, visibility: 'workspace' },
          limits: { maxCallDepth: 3, maxSteps: 20, maxDurationSec: 60, maxBudgetUsd: 1 },
          triggers: [],
          inputs: {},
          nodes: [
            {
              id: 'verify_ui',
              type: 'cua_action',
              config: {
                url: 'http://127.0.0.1:3742/flaky',
                steps: [{ action: 'click', elementRef: '#e1' }],
                checks: [{ kind: 'text_contains', text: 'Ready' }],
                captureScreenshot: true,
                retry: { maxAttempts: 2, backoffMs: 1 },
              },
            },
          ],
          edges: [],
        },
      });
      await svc.publishWorkflow(ctx, { workflowId: saved.workflow.id });

      const detail = await svc.startRun(ctx, { slugOrId: 'cua-verify-sop', projectId: 'prj_cua' });
      expect(detail.run.status).toBe('succeeded');
      expect(cuaCalls).toBe(2);
      expect(detail.run.previewAssetUris).toContain('asset://prj_cua/ast_shot_1');
      expect(JSON.stringify(detail.steps)).not.toContain('skipped_cua_pending_b3');
    } finally {
      repo.close();
    }
  });
});
