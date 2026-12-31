import { execFile } from 'node:child_process';
import { z } from 'zod';
import {
  CuaActionNodeConfigSchema,
  HumanGateDecisionSchema,
  ID_PREFIXES,
  RakkoError,
  WorkflowCapabilityOverlaySchema,
  WorkflowDslV1Schema,
  WorkflowNodeContextConfigSchema,
  WorkflowVisibilitySchema,
  createPrefixedId,
  usdToMicros,
  type CallContext,
  type CuaActionStep,
  type CuaCheck,
  type CuaCheckResult,
  type ExternalWikiRef,
  type HumanGateDecision,
  type ProjectWorkflowBinding,
  type RequestContext,
  type TeamBlueprintRecord,
  type TeammateRecord,
  type WorkflowCapabilityOverlay,
  type WorkflowDslV1,
  type WorkflowGateEvidence,
  type WorkflowNode,
  type WorkflowNodeContextConfig,
  type WorkflowNodeContextMode,
  type WorkflowRecord,
  type WorkflowRunRecord,
  type WorkflowStepRunRecord,
  type WorkflowVisibility,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import {
  computeDownstreamNodes,
  computeUpstreamAncestors,
  detectSubWorkflowCycle,
  evaluateEdgeCondition,
  evaluateSafeTemplate,
  guardNestedCall,
  validateWorkflowGraph,
} from '@rakko/state-machines';
import { WorkflowOrchestratorRepository } from '../db/repository.js';
import { workflowDslToYaml, yamlToWorkflowDsl } from '../dsl-yaml.js';

/** Cross-service runtime hooks injected by assembly shell (solo-daemon or HttpRpcTransport). Zero cross-service imports! */
export interface WorkflowRuntimeDeps {
  resolveTeammate?(ctx: RequestContext, slug: string): Promise<TeammateRecord | null>;
  resolveTeamBlueprint?(ctx: RequestContext, slug: string): Promise<TeamBlueprintRecord | null>;
  runAgentNode?(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId: string;
      prompt: string;
      workingDir: string;
      projectId?: string;
      teammate?: TeammateRecord | null;
      capabilityOverlay?: WorkflowCapabilityOverlay;
      contextConfig?: WorkflowNodeContextConfig;
      contextSnapshotId?: string;
      modelGroup?: string;
      resumeSessionId?: string;
      contextMode?: WorkflowNodeContextMode;
      reworkReason?: string;
      callContext: CallContext;
      onSessionBound?: (sessionId: string) => void;
    },
  ): Promise<{ text: string; output?: unknown; costMicros?: number; sessionId?: string; previewAssetUris?: string[] }>;
  runOrcaTeamNode?(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId: string;
      goal: string;
      workingDir: string;
      projectId?: string;
      teamBlueprintSlug?: string;
      blueprint?: TeamBlueprintRecord | null;
      initialTasks?: unknown[];
      callContext: CallContext;
      onSessionBound?: (sessionId: string) => void;
    },
  ): Promise<{ teamId: string; summary: string; worktreeBranches?: string[]; costMicros?: number }>;
  interruptSession?(ctx: RequestContext, sessionId: string): Promise<void>;
  runShellCommand?(
    ctx: RequestContext,
    input: { command: string; cwd: string; timeoutSec?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  runHttpRequest?(
    ctx: RequestContext,
    input: { url: string; method?: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<{ status: number; ok: boolean; body: unknown }>;
  runMcpTool?(
    ctx: RequestContext,
    input: { serverId: string; toolName: string; arguments?: Record<string, unknown> },
  ): Promise<unknown>;
  runCuaAction?(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId: string;
      prompt: string;
      projectId?: string;
      url?: string;
      steps?: CuaActionStep[];
      checks?: CuaCheck[];
      captureScreenshot?: boolean;
    },
  ): Promise<{
    status: 'passed' | 'completed' | 'failed' | string;
    passed?: boolean;
    checks?: CuaCheckResult[];
    failedChecks?: string[];
    screenshots?: string[];
    previewAssetUris?: string[];
    report?: unknown;
    extractedData?: unknown;
  }>;
  putProjectAsset?(
    ctx: RequestContext,
    input: {
      projectId: string;
      name: string;
      textContent: string;
      sourceRunId: string;
      sourceNodeId: string;
      indexInKb?: boolean;
    },
  ): Promise<{ id: string; uri: string }>;
  extractPreviewToSandbox?(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId: string;
      projectId?: string;
      title: string;
      htmlContent: string;
    },
  ): Promise<{ previewUrl: string; appId?: string; assetUri?: string }>;
  createContextSnapshot?(
    ctx: RequestContext,
    input: { projectId: string; label: string; sourceRunId?: string; workingDir?: string; notes?: string },
  ): Promise<{ id: string }>;
  resolveNodeContextBlock?(
    ctx: RequestContext,
    input: {
      projectId: string;
      readWikiPaths: string[];
      pinnedWikiPaths: string[];
      externalWikiRefs?: ExternalWikiRef[];
      teammateSlug?: string;
      contextSnapshotId?: string;
      injectReworkLessons?: boolean;
      maxContextTokens?: number;
      expandLinksHops?: 0 | 1;
      summaryFallback?: boolean;
    },
  ): Promise<string>;
  onDistillRunSummary?(
    ctx: RequestContext,
    input: { projectId: string; run: WorkflowRunRecord; steps: WorkflowStepRunRecord[] },
  ): Promise<void>;
  onRecordReworkLesson?(
    ctx: RequestContext,
    input: { projectId: string; run: WorkflowRunRecord; gateNodeId?: string; targetNodeId: string; reason: string },
  ): Promise<void>;
  writeWikiFromNode?(
    ctx: RequestContext,
    input: {
      projectId: string;
      path: string;
      title: string;
      content: string;
      sourceRunId: string;
      sourceNodeId: string;
      teammateSlug?: string;
    },
  ): Promise<{ path: string; version: number }>;
  collectGateEvidence?(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId: string;
      workingDir: string;
      projectId?: string;
      previewUrls: string[];
      previewAssetUris: string[];
      childRunId?: string;
    },
  ): Promise<WorkflowGateEvidence>;
}

export interface WorkflowOrchestratorServiceOptions {
  repository: WorkflowOrchestratorRepository;
  runtime?: WorkflowRuntimeDeps;
  eventBus?: EventBus;
  onRunStreamEvent?: (runId: string, topic: string, data: unknown) => void;
}

export interface WorkflowRunDetail {
  run: WorkflowRunRecord;
  steps: WorkflowStepRunRecord[];
}

export interface WorkflowOrchestratorService {
  readonly repository: WorkflowOrchestratorRepository;
  saveWorkflow(
    ctx: RequestContext,
    input: {
      definition?: WorkflowDslV1 | undefined;
      yaml?: string | undefined;
      projectId?: string | undefined;
      name?: string | undefined;
      visibility?: WorkflowVisibility | undefined;
      publish?: boolean | undefined;
      verifiedRunId?: string | undefined;
    },
  ): Promise<{ workflow: WorkflowRecord; yaml: string }>;
  listWorkflows(
    ctx: RequestContext,
    input?: { includeAllVersions?: boolean | undefined; projectId?: string | undefined; includeGlobal?: boolean | undefined },
  ): Promise<WorkflowRecord[]>;
  getWorkflow(
    ctx: RequestContext,
    input: { slugOrId: string; version?: number | undefined },
  ): Promise<{ workflow: WorkflowRecord; yaml: string }>;
  deleteWorkflow(ctx: RequestContext, input: { slugOrId: string }): Promise<{ deleted: boolean }>;
  publishWorkflow(
    ctx: RequestContext,
    input: { workflowId: string; verifiedRunId?: string | undefined },
  ): Promise<WorkflowRecord>;
  validateWorkflow(
    ctx: RequestContext,
    input: { definition?: WorkflowDslV1 | undefined; yaml?: string | undefined },
  ): Promise<{ valid: true; topoOrder: string[]; definition: WorkflowDslV1; yaml: string }>;
  setDefaultVersion(ctx: RequestContext, input: { slug: string; version: number }): Promise<WorkflowRecord>;
  listWorkflowVersions(ctx: RequestContext, input: { slug: string }): Promise<WorkflowRecord[]>;
  rollbackWorkflowVersion(
    ctx: RequestContext,
    input: { slug: string; version: number },
  ): Promise<{ workflow: WorkflowRecord; yaml: string }>;
  bindWorkflowToProject(
    ctx: RequestContext,
    input: {
      projectId: string;
      workflowIdOrSlug: string;
      pinnedVersion?: number | undefined;
      isDefault?: boolean | undefined;
    },
  ): Promise<{ binding: ProjectWorkflowBinding; workflow: WorkflowRecord }>;
  unbindWorkflowFromProject(
    ctx: RequestContext,
    input: { projectId: string; workflowIdOrSlug: string },
  ): Promise<{ unbound: boolean }>;
  listProjectWorkflowBindings(
    ctx: RequestContext,
    input: { projectId: string },
  ): Promise<Array<{ binding: ProjectWorkflowBinding; workflow?: WorkflowRecord }>>;

  startRun(
    ctx: RequestContext,
    input: {
      slugOrId: string;
      version?: number | undefined;
      inputs?: Record<string, unknown> | undefined;
      projectId?: string | undefined;
      workingDir?: string | undefined;
      workspaceRunId?: string | undefined;
      budgetCapMicros?: number | undefined;
      async?: boolean | undefined;
    },
  ): Promise<WorkflowRunDetail>;
  startTestRun(
    ctx: RequestContext,
    input: {
      definition?: WorkflowDslV1 | undefined;
      yaml?: string | undefined;
      slugOrId?: string | undefined;
      version?: number | undefined;
      inputs?: Record<string, unknown> | undefined;
      pinnedOutputs?: Record<string, unknown> | undefined;
      projectId?: string | undefined;
      workingDir?: string | undefined;
      workspaceRunId?: string | undefined;
      budgetCapMicros?: number | undefined;
      async?: boolean | undefined;
    },
  ): Promise<WorkflowRunDetail>;
  runSingleNode(
    ctx: RequestContext,
    input: {
      definition?: WorkflowDslV1 | undefined;
      yaml?: string | undefined;
      slugOrId?: string | undefined;
      version?: number | undefined;
      nodeId: string;
      inputs?: Record<string, unknown> | undefined;
      pinnedOutputs?: Record<string, unknown> | undefined;
      projectId?: string | undefined;
      workingDir?: string | undefined;
    },
  ): Promise<{ run: WorkflowRunRecord; step: WorkflowStepRunRecord; steps: WorkflowStepRunRecord[] }>;
  getRun(ctx: RequestContext, input: { runId: string }): Promise<WorkflowRunDetail>;
  getGateReviewEvidence(ctx: RequestContext, input: { runId: string; nodeId?: string | undefined }): Promise<WorkflowGateEvidence>;
  listRuns(
    ctx: RequestContext,
    input?: { workflowSlug?: string | undefined; projectId?: string | undefined; limit?: number | undefined },
  ): Promise<WorkflowRunRecord[]>;
  cancelRun(ctx: RequestContext, input: { runId: string; reason?: string | undefined }): Promise<WorkflowRunDetail>;
  resumeRun(
    ctx: RequestContext,
    input: { runId: string; recoverCancelledSiblings?: boolean | undefined; extraBudgetMicros?: number | undefined },
  ): Promise<WorkflowRunDetail>;
  resolveHumanGate(
    ctx: RequestContext,
    input: {
      runId: string;
      nodeId?: string | undefined;
      decision: HumanGateDecision;
      targetNodeId?: string | undefined;
      comment?: string | undefined;
      formData?: Record<string, unknown> | undefined;
    },
  ): Promise<WorkflowRunDetail>;
  rejectToNode(
    ctx: RequestContext,
    input: { runId: string; targetNodeId: string; reason?: string | undefined },
  ): Promise<WorkflowRunDetail>;
  replayFromNode(
    ctx: RequestContext,
    input: {
      parentRunId: string;
      fromNodeId: string;
      overrideConfig?: Record<string, unknown> | undefined;
      overrideInputs?: Record<string, unknown> | undefined;
    },
  ): Promise<WorkflowRunDetail>;
  bindWorkspaceRun(
    ctx: RequestContext,
    input: { runId: string; workingDir?: string | undefined; workspaceRunId?: string | undefined },
  ): Promise<WorkflowRunRecord>;
}

async function defaultShellExec(command: string, cwd: string, timeoutSec = 120): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const file = isWin ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    execFile(
      file,
      args,
      { cwd, timeout: timeoutSec * 1000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code?: unknown }).code) : 1;
        resolve({ exitCode: code === 0 ? 1 : code, stdout: String(stdout), stderr: String(stderr || err.message) });
      },
    );
  });
}

function validateSimpleOutputSchema(output: unknown, schema: Record<string, unknown> | undefined): string | null {
  if (!schema) return null;
  if (schema.type === 'object') {
    if (!output || typeof output !== 'object' || Array.isArray(output)) {
      return 'Expected JSON object output';
    }
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    const obj = output as Record<string, unknown>;
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) {
        return `Missing required output field "${key}"`;
      }
    }
  }
  return null;
}

export function createWorkflowOrchestratorService(opts: WorkflowOrchestratorServiceOptions): WorkflowOrchestratorService {
  const { repository, eventBus, onRunStreamEvent } = opts;
  const runtime: WorkflowRuntimeDeps = opts.runtime ?? {};
  const cancelledRuns = new Set<string>();
  const activeRunSessions = new Map<string, Set<string>>();

  const trackRunSession = (runId: string, sessionId: string) => {
    let set = activeRunSessions.get(runId);
    if (!set) {
      set = new Set<string>();
      activeRunSessions.set(runId, set);
    }
    set.add(sessionId);
  };
  const untrackRunSession = (runId: string, sessionId: string) => {
    const set = activeRunSessions.get(runId);
    if (!set) return;
    set.delete(sessionId);
    if (set.size === 0) activeRunSessions.delete(runId);
  };

  const emitRunUpdated = (ctx: RequestContext, run: WorkflowRunRecord, currentStepIds: string[]) => {
    const payload = {
      runId: run.id,
      status: run.status,
      currentStepIds,
      spentMicros: run.spentMicros,
    };
    onRunStreamEvent?.(run.id, 'workflow.run.updated', payload);
    if (eventBus) {
      void eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: 'workflow.run.updated',
        aggregateId: run.id,
        aggregateVersion: run.updatedAtMs,
        orgId: ctx.orgId,
        workspaceId: run.workspaceId,
        traceId: ctx.traceId,
        occurredAt: Date.now(),
        payload,
      });
    }
  };

  const emitStepUpdated = (runId: string, step: WorkflowStepRunRecord) => {
    onRunStreamEvent?.(runId, 'workflow.step.updated', { runId, step });
  };

  const validateSubWorkflowReferences = (workspaceId: string, dsl: WorkflowDslV1): void => {
    const existing = repository.listWorkflows(workspaceId);
    const dslMap = new Map<string, WorkflowDslV1>();
    for (const w of existing) dslMap.set(w.slug, w.definition);
    dslMap.set(dsl.metadata.slug, dsl);
    detectSubWorkflowCycle(dsl.metadata.slug, dslMap, dsl.limits.maxCallDepth);
  };

  const emitHumanGateWaiting = (
    ctx: RequestContext,
    run: WorkflowRunRecord,
    stepRunId: string,
    approverRoles: string[],
  ) => {
    const payload = { runId: run.id, stepRunId, approverRoles };
    onRunStreamEvent?.(run.id, 'workflow.human_gate.waiting', payload);
    if (eventBus) {
      void eventBus.publish({
        eventId: createPrefixedId(ID_PREFIXES.sessionEvent),
        topic: 'workflow.human_gate.waiting',
        aggregateId: run.id,
        aggregateVersion: run.updatedAtMs,
        orgId: ctx.orgId,
        workspaceId: run.workspaceId,
        traceId: ctx.traceId,
        occurredAt: Date.now(),
        payload,
      });
    }
  };

  const getRunOrThrow = (ctx: RequestContext, runId: string): WorkflowRunRecord => {
    const run = repository.getRunById(runId);
    if (!run || run.workspaceId !== ctx.workspaceId) {
      throw new RakkoError('NOT_FOUND', `Workflow run "${runId}" not found`, { traceId: ctx.traceId });
    }
    return run;
  };

  const buildTemplateScope = (run: WorkflowRunRecord, latestSteps: Map<string, WorkflowStepRunRecord>): Record<string, unknown> => {
    const nodesScope: Record<string, unknown> = {};
    for (const [nodeId, step] of latestSteps.entries()) {
      nodesScope[nodeId] = {
        status: step.status,
        output: step.output ?? {},
        error: step.error,
        previewAssetUris: step.previewAssetUris,
      };
    }
    return {
      inputs: run.inputs,
      nodes: nodesScope,
      env: {
        WORKSPACE_ID: run.workspaceId,
        PROJECT_ID: run.projectId ?? '',
        WORKING_DIR: run.workingDir,
        RUN_ID: run.id,
      },
    };
  };

  /** Executes one workflow node with retry, safe templating, budget accounting, and LoopForge artifact/preview hooks. */
  const executeSingleNode = async (
    ctx: RequestContext,
    run: WorkflowRunRecord,
    node: WorkflowNode,
    latestSteps: Map<string, WorkflowStepRunRecord>,
  ): Promise<WorkflowStepRunRecord> => {
    const prevAttempt = latestSteps.get(node.id)?.attempt ?? 0;
    const retryCfg = (node.config.retry as { maxAttempts?: number; backoffMs?: number } | undefined) ?? {};
    const maxAttempts = Math.max(1, Math.min(5, Number(retryCfg.maxAttempts ?? 1)));
    const scope = buildTemplateScope(run, latestSteps);
    const resolvedConfig = evaluateSafeTemplate(node.config, scope) as Record<string, unknown>;

    // Helper to suspend at a human approval gate (used by human_gate nodes and human teammates)
    const suspendAtHumanGate = async (
      gateConfig: Record<string, unknown>,
      teammateSlugs: string[],
    ): Promise<WorkflowStepRunRecord> => {
      const resolvedApprovers: Array<{ slug: string; displayName: string; userId?: string; email?: string; title?: string }> = [];
      const approverUserIds = new Set<string>(
        Array.isArray(gateConfig.approverUserIds)
          ? gateConfig.approverUserIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
          : [],
      );
      if (runtime.resolveTeammate) {
        for (const s of teammateSlugs) {
          const tm = await runtime.resolveTeammate(ctx, s).catch(() => null);
          if (tm) {
            resolvedApprovers.push({
              slug: tm.slug,
              displayName: tm.displayName,
              ...(tm.humanProfile?.userId ? { userId: tm.humanProfile.userId } : {}),
              ...(tm.humanProfile?.email ? { email: tm.humanProfile.email } : {}),
              ...(tm.humanProfile?.title ? { title: tm.humanProfile.title } : {}),
            });
            if (tm.humanProfile?.userId) approverUserIds.add(tm.humanProfile.userId);
          }
        }
      }
      const enrichedInput: Record<string, unknown> = {
        ...gateConfig,
        ...(teammateSlugs.length > 0 ? { approverTeammateSlugs: teammateSlugs } : {}),
        ...(resolvedApprovers.length > 0 ? { resolvedApprovers } : {}),
        ...(approverUserIds.size > 0 ? { approverUserIds: [...approverUserIds] } : {}),
      };
      const step = repository.insertStepRun({
        runId: run.id,
        nodeId: node.id,
        nodeType: node.type,
        attempt: prevAttempt + 1,
        status: 'waiting_human',
        input: enrichedInput,
        previewAssetUris: [],
        costMicros: 0,
        startedAtMs: Date.now(),
      });
      emitStepUpdated(run.id, step);
      const updatedRun = repository.updateRun(run.id, {
        status: 'waiting_human',
        pendingGateNodeId: node.id,
        updatedAtMs: Date.now(),
      })!;
      const roles = Array.isArray(gateConfig.approverRoles) ? (gateConfig.approverRoles as string[]) : ['owner', 'admin'];
      const labels =
        resolvedApprovers.length > 0 ? resolvedApprovers.map((a) => `${a.displayName} (@${a.slug})`) : roles;
      emitHumanGateWaiting(ctx, updatedRun, step.id, labels);
      return step;
    };

    // human_gate suspends execution immediately without consuming compute
    if (node.type === 'human_gate') {
      const slugs: string[] = [];
      if (typeof resolvedConfig.approverTeammateSlug === 'string' && resolvedConfig.approverTeammateSlug.trim()) {
        slugs.push(resolvedConfig.approverTeammateSlug.trim());
      }
      if (typeof resolvedConfig.teammateSlug === 'string' && resolvedConfig.teammateSlug.trim()) {
        slugs.push(resolvedConfig.teammateSlug.trim());
      }
      if (Array.isArray(resolvedConfig.approverTeammateSlugs)) {
        for (const s of resolvedConfig.approverTeammateSlugs) {
          if (typeof s === 'string' && s.trim() && !slugs.includes(s.trim())) slugs.push(s.trim());
        }
      }
      return suspendAtHumanGate(resolvedConfig, slugs);
    }

    // If a teammate_agent node is bound to a human teammate, treat it seamlessly as a human approval gate!
    if (node.type === 'teammate_agent' && typeof resolvedConfig.teammateSlug === 'string' && resolvedConfig.teammateSlug.trim() && runtime.resolveTeammate) {
      const maybeHuman = await runtime.resolveTeammate(ctx, resolvedConfig.teammateSlug.trim()).catch(() => null);
      if (maybeHuman?.kind === 'human') {
        return suspendAtHumanGate(
          { ...resolvedConfig, mode: resolvedConfig.mode ?? 'diff_review' },
          [maybeHuman.slug],
        );
      }
    }

    let lastStep: WorkflowStepRunRecord | undefined;
    for (let localTry = 1; localTry <= maxAttempts; localTry += 1) {
      const attemptNum = prevAttempt + localTry;
      const startedAtMs = Date.now();
      const step = repository.insertStepRun({
        runId: run.id,
        nodeId: node.id,
        nodeType: node.type,
        attempt: attemptNum,
        status: 'running',
        input: resolvedConfig,
        previewAssetUris: [],
        costMicros: 0,
        startedAtMs,
      });
      emitStepUpdated(run.id, step);
      emitRunUpdated(ctx, run, [node.id]);

      const callContext: CallContext = {
        rootRunId: run.rootRunId,
        callStackDepth: run.callStackDepth,
        maxCallDepth: run.definitionSnapshot.limits.maxCallDepth,
        budgetCapMicros: run.budgetCapMicros,
      };

      try {
        // Hard budget check before starting paid nodes (WT-05)
        const latestRun = repository.getRunById(run.id)!;
        if (latestRun.budgetCapMicros > 0 && latestRun.spentMicros >= latestRun.budgetCapMicros) {
          throw new RakkoError(
            'BUDGET_CAP_EXCEEDED',
            `Workflow run "${run.id}" exhausted budget (${latestRun.spentMicros} >= ${latestRun.budgetCapMicros} micros)`,
          );
        }

        let output: unknown = {};
        let costMicros = 0;
        let stepSessionId: string | undefined;
        let stepChildRunId: string | undefined;
        const previewAssetUris: string[] = [];
        const newPreviewUrls: string[] = [];

        if (node.type === 'teammate_agent') {
          const slug = typeof resolvedConfig.teammateSlug === 'string' ? resolvedConfig.teammateSlug : '';
          const teammate = slug && runtime.resolveTeammate ? await runtime.resolveTeammate(ctx, slug) : null;
          const basePrompt = typeof resolvedConfig.prompt === 'string' ? resolvedConfig.prompt : String(node.label ?? node.id);
          const overlayParsed =
            resolvedConfig.capabilityOverlay && typeof resolvedConfig.capabilityOverlay === 'object'
              ? WorkflowCapabilityOverlaySchema.safeParse(resolvedConfig.capabilityOverlay)
              : null;
          const capabilityOverlay = overlayParsed?.success ? overlayParsed.data : undefined;
          const ctxCfgParsed =
            resolvedConfig.contextConfig && typeof resolvedConfig.contextConfig === 'object'
              ? WorkflowNodeContextConfigSchema.safeParse(resolvedConfig.contextConfig)
              : null;
          const contextConfig = ctxCfgParsed?.success ? ctxCfgParsed.data : undefined;

          // Assemble targeted B2.6-C Context Engineering prefix (Select + Upstream Summary Digest)
          const contextChunks: string[] = [];
          const pinnedWikiPaths = run.definitionSnapshot.contextPolicy?.pinnedWikiPaths ?? [];
          const readWikiPaths = contextConfig?.readWikiPaths ?? [];
          const externalWikiRefs = contextConfig?.externalWikiRefs ?? [];
          if (
            runtime.resolveNodeContextBlock &&
            ((run.projectId &&
              (pinnedWikiPaths.length > 0 ||
                readWikiPaths.length > 0 ||
                contextConfig?.injectReworkLessons ||
                Boolean(slug))) ||
              externalWikiRefs.length > 0)
          ) {
            const effectiveMaxTokens =
              contextConfig?.maxContextTokens ?? run.definitionSnapshot.contextPolicy?.maxContextTokens;
            const ctxBlock = await runtime
              .resolveNodeContextBlock(ctx, {
                projectId: run.projectId ?? '',
                readWikiPaths,
                pinnedWikiPaths,
                ...(externalWikiRefs.length > 0 ? { externalWikiRefs } : {}),
                ...(slug ? { teammateSlug: slug } : {}),
                ...(run.contextSnapshotId ? { contextSnapshotId: run.contextSnapshotId } : {}),
                ...(contextConfig?.injectReworkLessons !== undefined
                  ? { injectReworkLessons: contextConfig.injectReworkLessons }
                  : {}),
                ...(effectiveMaxTokens !== undefined ? { maxContextTokens: effectiveMaxTokens } : {}),
                ...(contextConfig?.expandLinksHops !== undefined
                  ? { expandLinksHops: contextConfig.expandLinksHops as 0 | 1 }
                  : {}),
                ...(contextConfig?.summaryFallback !== undefined
                  ? { summaryFallback: contextConfig.summaryFallback }
                  : {}),
              })
              .catch(() => '');
            if (ctxBlock.trim()) contextChunks.push(ctxBlock.trim());
          }
          if (contextConfig?.upstreamMode === 'summary_and_assets' || contextConfig?.upstreamMode === 'selected_nodes') {
            const filterSet =
              contextConfig.upstreamMode === 'selected_nodes' && contextConfig.upstreamNodeIds.length > 0
                ? new Set(contextConfig.upstreamNodeIds)
                : null;
            const digestLines: string[] = [];
            for (const [upId, upStep] of latestSteps.entries()) {
              if (upId === node.id || upStep.status !== 'succeeded') continue;
              if (filterSet && !filterSet.has(upId)) continue;
              const rawText =
                upStep.output && typeof upStep.output === 'object' && 'text' in (upStep.output as Record<string, unknown>)
                  ? String((upStep.output as Record<string, unknown>).text)
                  : JSON.stringify(upStep.output ?? {});
              const assets = upStep.previewAssetUris.length > 0 ? ` [assets: ${upStep.previewAssetUris.join(', ')}]` : '';
              digestLines.push(`- ${upId}: ${rawText.slice(0, 320).replace(/\s+/g, ' ')}${assets}`);
            }
            if (digestLines.length > 0) {
              contextChunks.push(`[Upstream Summary Digest]\n${digestLines.join('\n')}`);
            }
          }
          const prompt = contextChunks.length > 0 ? `${contextChunks.join('\n\n')}\n\n${basePrompt}` : basePrompt;

          const contextMode: WorkflowNodeContextMode =
            resolvedConfig.contextMode === 'resume_on_rework'
              ? 'resume_on_rework'
              : resolvedConfig.contextMode === 'share_run_session'
                ? 'share_run_session'
                : 'fresh';
          const reworkInfo =
            run.inputs.__rework && typeof run.inputs.__rework === 'object'
              ? (run.inputs.__rework as { reason?: string })
              : undefined;
          let resumeSessionId: string | undefined;
          if (contextMode === 'resume_on_rework') {
            const priorWithSession = repository
              .listStepRuns(run.id)
              .filter((s) => s.nodeId === node.id && Boolean(s.sessionId))
              .pop();
            resumeSessionId = priorWithSession?.sessionId;
          } else if (contextMode === 'share_run_session') {
            const priorShared = repository
              .listStepRuns(run.id)
              .filter((s) => s.nodeType === 'teammate_agent' && Boolean(s.sessionId))
              .pop();
            resumeSessionId = priorShared?.sessionId;
          }
          if (!runtime.runAgentNode) {
            output = { text: `[Simulated agent ${slug || 'default'}] ${prompt}`, simulated: true };
          } else {
            let boundSid: string | undefined;
            try {
              const res = await runtime.runAgentNode(ctx, {
                runId: run.id,
                nodeId: node.id,
                prompt,
                workingDir: run.workingDir,
                ...(run.projectId ? { projectId: run.projectId } : {}),
                teammate,
                ...(capabilityOverlay ? { capabilityOverlay } : {}),
                ...(contextConfig ? { contextConfig } : {}),
                ...(run.contextSnapshotId ? { contextSnapshotId: run.contextSnapshotId } : {}),
                ...(typeof resolvedConfig.modelGroup === 'string'
                  ? { modelGroup: resolvedConfig.modelGroup }
                  : capabilityOverlay?.modelGroup
                    ? { modelGroup: capabilityOverlay.modelGroup }
                    : {}),
                ...(resumeSessionId ? { resumeSessionId } : {}),
                contextMode,
                ...(reworkInfo?.reason ? { reworkReason: reworkInfo.reason } : {}),
                callContext,
                onSessionBound: (sid) => {
                  boundSid = sid;
                  stepSessionId = sid;
                  trackRunSession(run.id, sid);
                  const boundStep = repository.updateStepRun(step.id, { sessionId: sid });
                  if (boundStep) emitStepUpdated(run.id, boundStep);
                },
              });
              costMicros = res.costMicros ?? 0;
              stepSessionId = res.sessionId ?? boundSid;
              output = res.output ?? { text: res.text, sessionId: stepSessionId };
              if (res.previewAssetUris) previewAssetUris.push(...res.previewAssetUris);
            } finally {
              if (boundSid) untrackRunSession(run.id, boundSid);
            }
          }

          // Optional JSON output schema verification
          const schemaErr = validateSimpleOutputSchema(
            output,
            resolvedConfig.outputSchema as Record<string, unknown> | undefined,
          );
          if (schemaErr) {
            throw new RakkoError('INVALID_PARAMS', `Output schema validation failed: ${schemaErr}`);
          }

          // Optional project asset archiving (B0 asset:// bridge)
          if (run.projectId && runtime.putProjectAsset && typeof resolvedConfig.saveAsAssetName === 'string') {
            const textContent = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
            const asset = await runtime.putProjectAsset(ctx, {
              projectId: run.projectId,
              name: resolvedConfig.saveAsAssetName,
              textContent,
              sourceRunId: run.id,
              sourceNodeId: node.id,
              indexInKb: Boolean(resolvedConfig.indexInKb),
            });
            previewAssetUris.push(asset.uri);
            if (output && typeof output === 'object' && !Array.isArray(output)) {
              (output as Record<string, unknown>).assetUri = asset.uri;
            }
          }

          // Optional B2.6-C Wiki Write-back with run/node provenance
          const writeWikiPath = contextConfig?.writeWikiPath;
          if (writeWikiPath && run.projectId && runtime.writeWikiFromNode) {
            const mdText =
              output && typeof output === 'object' && 'text' in (output as Record<string, unknown>)
                ? String((output as Record<string, unknown>).text)
                : typeof output === 'string'
                  ? output
                  : JSON.stringify(output, null, 2);
            const written = await runtime.writeWikiFromNode(ctx, {
              projectId: run.projectId,
              path: writeWikiPath,
              title: node.label ?? node.id,
              content: mdText,
              sourceRunId: run.id,
              sourceNodeId: node.id,
              ...(teammate?.slug ? { teammateSlug: teammate.slug } : {}),
            });
            if (output && typeof output === 'object' && !Array.isArray(output)) {
              (output as Record<string, unknown>).wikiWritten = written;
            }
          }
        } else if (node.type === 'sub_workflow') {
          const childSlug = typeof resolvedConfig.workflowSlug === 'string' ? resolvedConfig.workflowSlug.trim() : '';
          if (!childSlug) {
            throw new RakkoError('INVALID_PARAMS', `sub_workflow node "${node.id}" requires config.workflowSlug`);
          }
          // Dynamic cycle guard walking active parentRunId chain
          const activeSlugs = new Set<string>([run.workflowSlug]);
          let cursorParentId = run.parentRunId;
          while (cursorParentId) {
            const anc = repository.getRunById(cursorParentId);
            if (!anc) break;
            activeSlugs.add(anc.workflowSlug);
            cursorParentId = anc.parentRunId;
          }
          if (activeSlugs.has(childSlug)) {
            throw new RakkoError(
              'DAG_CYCLE_DETECTED',
              `Sub-workflow runtime cycle detected: "${childSlug}" is already active in call stack`,
            );
          }

          const childCapUsd = typeof resolvedConfig.budgetCapUsd === 'number' ? resolvedConfig.budgetCapUsd : undefined;
          const guardedCtx = guardNestedCall(callContext, {
            spentMicros: latestRun.spentMicros,
            ...(childCapUsd !== undefined ? { childBudgetCapMicros: usdToMicros(childCapUsd) } : {}),
          });

          const rawPin = resolvedConfig.versionPin;
          const pinnedVersion =
            typeof rawPin === 'number' && Number.isInteger(rawPin) && rawPin > 0 ? rawPin : undefined;
          const childWf = repository.getWorkflowBySlug(ctx.workspaceId, childSlug, pinnedVersion);
          if (!childWf) {
            throw new RakkoError(
              'NOT_FOUND',
              `Sub-workflow "${childSlug}"${pinnedVersion ? ` v${pinnedVersion}` : ''} not found`,
            );
          }
          if (resolvedConfig.requireVerified && !childWf.lastVerifiedRunId) {
            throw new RakkoError(
              'CONFLICT',
              `Sub-workflow "${childSlug}" v${childWf.version} has not been verified yet`,
            );
          }
          validateWorkflowGraph(childWf.definition);

          // Build child inputs from defaults + explicit inputMapping/inputs
          const childInputs: Record<string, unknown> = {};
          for (const [k, spec] of Object.entries(childWf.definition.inputs)) {
            if (spec.default !== undefined) childInputs[k] = spec.default;
          }
          const mapping =
            resolvedConfig.inputMapping && typeof resolvedConfig.inputMapping === 'object'
              ? (resolvedConfig.inputMapping as Record<string, unknown>)
              : resolvedConfig.inputs && typeof resolvedConfig.inputs === 'object'
                ? (resolvedConfig.inputs as Record<string, unknown>)
                : run.inputs;
          Object.assign(childInputs, mapping);

          const childNow = Date.now();
          const childRunId = createPrefixedId(ID_PREFIXES.workflowRun, childNow);
          const childBudget = guardedCtx.budgetCapMicros ?? usdToMicros(childWf.definition.limits.maxBudgetUsd);
          repository.createRun({
            id: childRunId,
            workspaceId: ctx.workspaceId,
            workflowId: childWf.id,
            workflowSlug: childWf.slug,
            workflowVersion: childWf.version,
            ...(run.projectId ? { projectId: run.projectId } : {}),
            workingDir: run.workingDir,
            ...(run.workspaceRunId ? { workspaceRunId: run.workspaceRunId } : {}),
            parentRunId: run.id,
            ...(run.contextSnapshotId ? { contextSnapshotId: run.contextSnapshotId } : {}),
            rootRunId: guardedCtx.rootRunId,
            callStackDepth: guardedCtx.callStackDepth,
            actorUserId: ctx.actorUserId,
            isTestRun: run.isTestRun,
            status: 'queued',
            inputs: childInputs,
            definitionSnapshot: childWf.definition,
            budgetCapMicros: childBudget,
            spentMicros: 0,
            previewUrls: [],
            previewAssetUris: [],
            startedAtMs: childNow,
          });
          // Link childRunId early so UI can drill into live sub-workflow execution
          repository.updateStepRun(step.id, { childRunId });
          stepChildRunId = childRunId;

          const childDetail = await driveRun(ctx, childRunId);
          costMicros = childDetail.run.spentMicros;
          newPreviewUrls.push(...childDetail.run.previewUrls);
          previewAssetUris.push(...childDetail.run.previewAssetUris);

          if (childDetail.run.status === 'waiting_human') {
            const pausedStep = repository.updateStepRun(step.id, {
              status: 'waiting_human',
              childRunId,
              output: {
                childRunId,
                workflowSlug: childWf.slug,
                workflowVersion: childWf.version,
                pendingGateNodeId: childDetail.run.pendingGateNodeId ?? null,
              },
              previewAssetUris,
              costMicros,
            })!;
            const pausedParent = repository.updateRun(run.id, {
              status: 'waiting_human',
              pendingGateNodeId: node.id,
              spentMicros: latestRun.spentMicros + costMicros,
              previewUrls: [...new Set([...latestRun.previewUrls, ...newPreviewUrls])],
              previewAssetUris: [...new Set([...latestRun.previewAssetUris, ...previewAssetUris])],
              updatedAtMs: Date.now(),
            })!;
            emitStepUpdated(run.id, pausedStep);
            emitHumanGateWaiting(ctx, pausedParent, pausedStep.id, ['owner', 'admin']);
            return pausedStep;
          }

          if (childDetail.run.status !== 'succeeded') {
            throw new RakkoError(
              'CONFLICT',
              `Sub-workflow "${childWf.slug}" (${childRunId}) ended with status "${childDetail.run.status}": ${childDetail.run.error ?? 'unknown error'}`,
            );
          }

          // Isolate child internal chatter: expose only compact final node outputs + assets
          const childOutputs: Record<string, unknown> = {};
          for (const cs of childDetail.steps) {
            if (cs.status === 'succeeded' && cs.output !== undefined) {
              childOutputs[cs.nodeId] = cs.output;
            }
          }
          const lastSucceeded = [...childDetail.steps].reverse().find((s) => s.status === 'succeeded');
          const summaryText =
            lastSucceeded?.output &&
            typeof lastSucceeded.output === 'object' &&
            'text' in (lastSucceeded.output as Record<string, unknown>)
              ? String((lastSucceeded.output as Record<string, unknown>).text)
              : `Sub-workflow ${childWf.slug} v${childWf.version} succeeded (${childDetail.steps.length} steps)`;
          output = {
            text: summaryText,
            childRunId,
            workflowSlug: childWf.slug,
            workflowVersion: childWf.version,
            status: 'succeeded',
            outputs: childOutputs,
            previewUrls: childDetail.run.previewUrls,
            previewAssetUris: childDetail.run.previewAssetUris,
          };
        } else if (node.type === 'orca_team') {
          const childCapUsd = typeof resolvedConfig.budgetCapUsd === 'number' ? resolvedConfig.budgetCapUsd : undefined;
          const guardedCtx = guardNestedCall(callContext, {
            spentMicros: latestRun.spentMicros,
            ...(childCapUsd !== undefined ? { childBudgetCapMicros: usdToMicros(childCapUsd) } : {}),
          });
          const bpSlug = typeof resolvedConfig.teamBlueprintSlug === 'string' ? resolvedConfig.teamBlueprintSlug : undefined;
          const blueprint =
            bpSlug && runtime.resolveTeamBlueprint ? await runtime.resolveTeamBlueprint(ctx, bpSlug) : null;
          const goal = typeof resolvedConfig.goal === 'string' ? resolvedConfig.goal : String(node.label ?? node.id);
          const initialTasks = Array.isArray(resolvedConfig.initialTasksExpr)
            ? resolvedConfig.initialTasksExpr
            : Array.isArray(resolvedConfig.initialTasks)
              ? resolvedConfig.initialTasks
              : undefined;

          if (!runtime.runOrcaTeamNode) {
            output = { teamId: 'tm_simulated', summary: `Simulated Orca team for: ${goal}`, worktreeBranches: [] };
          } else {
            let boundOrcaSid: string | undefined;
            try {
              const res = await runtime.runOrcaTeamNode(ctx, {
                runId: run.id,
                nodeId: node.id,
                goal,
                workingDir: run.workingDir,
                ...(run.projectId ? { projectId: run.projectId } : {}),
                ...(bpSlug ? { teamBlueprintSlug: bpSlug } : {}),
                blueprint,
                ...(initialTasks ? { initialTasks } : {}),
                callContext: guardedCtx,
                onSessionBound: (sid) => {
                  boundOrcaSid = sid;
                  stepSessionId = sid;
                  trackRunSession(run.id, sid);
                  const boundStep = repository.updateStepRun(step.id, { sessionId: sid });
                  if (boundStep) emitStepUpdated(run.id, boundStep);
                },
              });
              costMicros = res.costMicros ?? 0;
              output = {
                teamId: res.teamId,
                summary: res.summary,
                worktreeBranches: res.worktreeBranches ?? [],
              };
            } finally {
              if (boundOrcaSid) untrackRunSession(run.id, boundOrcaSid);
            }
          }
        } else if (node.type === 'deterministic') {
          const kind = String(resolvedConfig.kind ?? 'script');
          if (kind === 'script' || kind === 'shell' || kind === 'git') {
            const command = String(resolvedConfig.command ?? '').trim();
            if (!command) throw new RakkoError('INVALID_PARAMS', `Deterministic ${kind} node requires "command"`);
            const timeoutSec = typeof resolvedConfig.timeoutSec === 'number' ? resolvedConfig.timeoutSec : 120;
            const execRes = runtime.runShellCommand
              ? await runtime.runShellCommand(ctx, { command, cwd: run.workingDir, timeoutSec })
              : await defaultShellExec(command, run.workingDir, timeoutSec);
            output = execRes;
            // LoopForge deterministic exit-code gate!
            if (execRes.exitCode !== 0 && !resolvedConfig.allowNonZeroExit) {
              throw new RakkoError(
                'CONFLICT',
                `Script exited with code ${execRes.exitCode}: ${(execRes.stderr || execRes.stdout).slice(0, 400)}`,
              );
            }
          } else if (kind === 'http') {
            const url = String(resolvedConfig.url ?? '').trim();
            if (!url) throw new RakkoError('INVALID_PARAMS', 'Deterministic http node requires "url"');
            const method = typeof resolvedConfig.method === 'string' ? resolvedConfig.method : 'GET';
            const headers = (resolvedConfig.headers as Record<string, string> | undefined) ?? undefined;
            const res = runtime.runHttpRequest
              ? await runtime.runHttpRequest(ctx, {
                  url,
                  method,
                  ...(headers ? { headers } : {}),
                  ...(resolvedConfig.body !== undefined ? { body: resolvedConfig.body } : {}),
                })
              : await (async () => {
                  const r = await fetch(url, {
                    method,
                    ...(headers ? { headers } : {}),
                    ...(resolvedConfig.body !== undefined
                      ? { body: typeof resolvedConfig.body === 'string' ? resolvedConfig.body : JSON.stringify(resolvedConfig.body) }
                      : {}),
                  });
                  const text = await r.text();
                  let body: unknown = text;
                  try {
                    body = JSON.parse(text);
                  } catch {
                    // keep text
                  }
                  return { status: r.status, ok: r.ok, body };
                })();
            output = res;
            if (!res.ok && !resolvedConfig.allowHttpError) {
              throw new RakkoError('CONFLICT', `HTTP request failed with status ${res.status}`);
            }
          } else if (kind === 'mcp') {
            if (!runtime.runMcpTool) throw new RakkoError('INTERNAL_ERROR', 'MCP runtime hook is not configured');
            const serverId = String(resolvedConfig.serverId ?? '');
            const toolName = String(resolvedConfig.toolName ?? resolvedConfig.tool ?? '');
            output = await runtime.runMcpTool(ctx, {
              serverId,
              toolName,
              ...(resolvedConfig.args && typeof resolvedConfig.args === 'object'
                ? { arguments: resolvedConfig.args as Record<string, unknown> }
                : {}),
            });
          } else if (kind === 'asset_put') {
            if (!run.projectId || !runtime.putProjectAsset) {
              throw new RakkoError('INVALID_PARAMS', 'asset_put node requires projectId and project asset hub');
            }
            const name = String(resolvedConfig.name ?? `${node.id}.txt`);
            const textContent = String(resolvedConfig.content ?? '');
            const asset = await runtime.putProjectAsset(ctx, {
              projectId: run.projectId,
              name,
              textContent,
              sourceRunId: run.id,
              sourceNodeId: node.id,
              indexInKb: Boolean(resolvedConfig.indexInKb),
            });
            previewAssetUris.push(asset.uri);
            output = { assetId: asset.id, assetUri: asset.uri };
          } else if (kind === 'preview_extract') {
            const htmlContent = String(resolvedConfig.htmlContent ?? resolvedConfig.html ?? '');
            const title = String(resolvedConfig.title ?? node.label ?? node.id);
            if (!htmlContent.trim()) {
              throw new RakkoError('INVALID_PARAMS', 'preview_extract node requires htmlContent');
            }
            if (runtime.extractPreviewToSandbox) {
              const prev = await runtime.extractPreviewToSandbox(ctx, {
                runId: run.id,
                nodeId: node.id,
                ...(run.projectId ? { projectId: run.projectId } : {}),
                title,
                htmlContent,
              });
              newPreviewUrls.push(prev.previewUrl);
              if (prev.assetUri) previewAssetUris.push(prev.assetUri);
              output = prev;
            } else {
              output = { previewUrl: `about:blank#${node.id}`, htmlLength: htmlContent.length };
            }
          } else {
            throw new RakkoError('INVALID_PARAMS', `Unsupported deterministic kind "${kind}"`);
          }
        } else if (node.type === 'control') {
          output = {
            kind: resolvedConfig.kind ?? 'pass',
            passed: true,
            branch: resolvedConfig.branch ?? 'default',
            mergedInputs: resolvedConfig.inputs ?? null,
          };
        } else if (node.type === 'cua_action') {
          const parsedCfg = CuaActionNodeConfigSchema.safeParse(resolvedConfig);
          const cfg = parsedCfg.success ? parsedCfg.data : {};
          const prompt = String(cfg.prompt ?? resolvedConfig.prompt ?? node.label ?? node.id);
          if (runtime.runCuaAction) {
            const cuaRes = await runtime.runCuaAction(ctx, {
              runId: run.id,
              nodeId: node.id,
              prompt,
              ...(run.projectId ? { projectId: run.projectId } : {}),
              ...(typeof cfg.url === 'string' && cfg.url.trim() ? { url: cfg.url.trim() } : {}),
              ...(cfg.steps && cfg.steps.length > 0 ? { steps: cfg.steps } : {}),
              ...(cfg.checks && cfg.checks.length > 0 ? { checks: cfg.checks } : {}),
              ...(cfg.captureScreenshot !== undefined ? { captureScreenshot: cfg.captureScreenshot } : {}),
            });
            for (const uri of cuaRes.previewAssetUris ?? []) {
              if (uri && !previewAssetUris.includes(uri)) previewAssetUris.push(uri);
            }
            for (const shot of cuaRes.screenshots ?? []) {
              if (shot.startsWith('asset://') && !previewAssetUris.includes(shot)) {
                previewAssetUris.push(shot);
              }
            }
            output = cuaRes;
            if (cuaRes.status === 'failed' || cuaRes.passed === false) {
              const reason =
                cuaRes.failedChecks && cuaRes.failedChecks.length > 0
                  ? cuaRes.failedChecks.join('; ')
                  : `CUA acceptance check failed on node "${node.id}"`;
              throw new RakkoError('CONFLICT', reason, { details: cuaRes });
            }
          } else {
            output = { status: 'skipped_cua_pending_b3', note: 'Lightweight browser_cdp driver lands in Stage B3-01' };
          }
        } else if (node.type === 'dify_app') {
          throw new RakkoError(
            'NOT_FOUND',
            'DifyWorkflowAdapter is an optional Stage D extension and is not enabled in this workspace',
          );
        }

        // Respect mid-flight cancellation so interrupted turns never overwrite 'cancelled' with 'succeeded'
        if (cancelledRuns.has(run.id) || repository.getRunById(run.id)?.status === 'cancelled') {
          const cancelled = repository.updateStepRun(step.id, {
            status: 'cancelled',
            ...(stepSessionId ? { sessionId: stepSessionId } : {}),
            error: 'Cancelled by user',
            finishedAtMs: Date.now(),
          })!;
          emitStepUpdated(run.id, cancelled);
          return cancelled;
        }

        const finished = repository.updateStepRun(step.id, {
          status: 'succeeded',
          ...(stepSessionId ? { sessionId: stepSessionId } : {}),
          ...(stepChildRunId ? { childRunId: stepChildRunId } : {}),
          output,
          previewAssetUris,
          costMicros,
          finishedAtMs: Date.now(),
        })!;
        emitStepUpdated(run.id, finished);

        // Accumulate spent micros & preview URLs/assets on the run record
        const curRun = repository.getRunById(run.id)!;
        const nextSpent = curRun.spentMicros + costMicros;
        const nextPreviewUrls = [...new Set([...curRun.previewUrls, ...newPreviewUrls])];
        const nextPreviewAssets = [...new Set([...curRun.previewAssetUris, ...previewAssetUris])];
        repository.updateRun(run.id, {
          spentMicros: nextSpent,
          previewUrls: nextPreviewUrls,
          previewAssetUris: nextPreviewAssets,
          updatedAtMs: Date.now(),
        });

        emitRunUpdated(ctx, repository.getRunById(run.id)!, [node.id]);
        return finished;
      } catch (err) {
        if (cancelledRuns.has(run.id) || repository.getRunById(run.id)?.status === 'cancelled') {
          const cancelled = repository.updateStepRun(step.id, {
            status: 'cancelled',
            error: 'Cancelled by user',
            finishedAtMs: Date.now(),
          })!;
          emitStepUpdated(run.id, cancelled);
          return cancelled;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const errCode = err instanceof RakkoError ? err.code : 'INTERNAL_ERROR';

        // Hard guardrails (CALL_DEPTH_EXCEEDED / BUDGET_CAP_EXCEEDED / DAG_CYCLE_DETECTED) never silently retry!
        if (errCode === 'CALL_DEPTH_EXCEEDED' || errCode === 'BUDGET_CAP_EXCEEDED' || errCode === 'DAG_CYCLE_DETECTED') {
          const failed = repository.updateStepRun(step.id, {
            status: errCode === 'BUDGET_CAP_EXCEEDED' ? 'waiting_human' : 'failed',
            error: `[${errCode}] ${errMsg}`,
            finishedAtMs: Date.now(),
          })!;
          emitStepUpdated(run.id, failed);
          throw err;
        }

        const isLast = localTry >= maxAttempts;
        lastStep = repository.updateStepRun(step.id, {
          status: isLast ? 'failed' : 'retrying',
          error: errMsg,
          finishedAtMs: Date.now(),
        })!;
        emitStepUpdated(run.id, lastStep);
        if (!isLast) {
          const backoffMs = Math.min(5000, Math.max(0, Number(retryCfg.backoffMs ?? 50)));
          if (backoffMs > 0) await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }

        // Check node-level onError policy
        const onError = String(resolvedConfig.onError ?? 'fail_run');
        if (onError === 'continue_with_fallback') {
          return repository.updateStepRun(step.id, {
            status: 'skipped',
            output: resolvedConfig.fallbackOutput ?? { fallback: true, error: errMsg },
            error: errMsg,
            finishedAtMs: Date.now(),
          })!;
        }
        return lastStep;
      }
    }

    return lastStep!;
  };

  /** Drives the DAG forward until completion, waiting_human pause, cancellation, or unrecoverable failure. */
  const driveRun = async (ctx: RequestContext, runId: string): Promise<WorkflowRunDetail> => {
    let run = getRunOrThrow(ctx, runId);
    const dsl = run.definitionSnapshot;
    const nodeById = new Map(dsl.nodes.map((n) => [n.id, n]));
    const incomingEdges = new Map<string, Array<{ from: string; condition?: string }>>();
    for (const n of dsl.nodes) incomingEdges.set(n.id, []);
    for (const e of dsl.edges) {
      if (e.condition?.startsWith('loop:')) continue;
      incomingEdges.get(e.to)?.push({ from: e.from, ...(e.condition ? { condition: e.condition } : {}) });
    }

    let stepsExecutedThisDrive = 0;
    const maxSteps = dsl.limits.maxSteps;

    // B2.6-C: Optionally pin immutable project context snapshot on run start to prevent mid-run doc drift
    if (
      dsl.contextPolicy?.snapshotMode === 'pin_on_run_start' &&
      !run.contextSnapshotId &&
      run.projectId &&
      runtime.createContextSnapshot
    ) {
      const snap = await runtime
        .createContextSnapshot(ctx, {
          projectId: run.projectId,
          label: `pin:${run.workflowSlug}:${run.id.slice(-6)}`,
          sourceRunId: run.id,
          workingDir: run.workingDir,
          notes: 'Auto-pinned context snapshot at SOP run start',
        })
        .catch(() => null);
      if (snap?.id) {
        repository.updateRun(run.id, { contextSnapshotId: snap.id, updatedAtMs: Date.now() });
      }
    }

    repository.updateRun(run.id, {
      status: 'running',
      pendingGateNodeId: null,
      error: null,
      finishedAtMs: null,
      updatedAtMs: Date.now(),
    });

    while (true) {
      if (cancelledRuns.has(run.id)) {
        cancelledRuns.delete(run.id);
        repository.updateRun(run.id, {
          status: 'cancelled',
          finishedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        });
        break;
      }

      run = repository.getRunById(run.id)!;
      const latestMap = repository.getLatestStepMap(run.id);

      // Pause immediately if any step is waiting_human
      const waitingStep = [...latestMap.values()].find((s) => s.status === 'waiting_human');
      if (waitingStep) {
        repository.updateRun(run.id, {
          status: 'waiting_human',
          pendingGateNodeId: waitingStep.nodeId,
          updatedAtMs: Date.now(),
        });
        break;
      }

      // Compute all ready nodes whose incoming non-loop edges are all satisfied
      const readyNodes: WorkflowNode[] = [];
      let blockedByUnroutedFailure: WorkflowStepRunRecord | undefined;

      for (const node of dsl.nodes) {
        const cur = latestMap.get(node.id);
        // Skip already-terminal nodes (succeeded, skipped, failed, waiting_human, cancelled)
        if (cur && cur.status !== 'queued' && cur.status !== 'retrying') {
          continue;
        }
        const inEdges = incomingEdges.get(node.id) ?? [];
        if (inEdges.length === 0) {
          readyNodes.push(node);
          continue;
        }

        let allParentsDone = true;
        let anyEdgeMatched = false;
        let allRequiredEdgesMatched = true;
        for (const edge of inEdges) {
          const pStep = latestMap.get(edge.from);
          if (!pStep || pStep.status === 'queued' || pStep.status === 'running' || pStep.status === 'retrying') {
            allParentsDone = false;
            break;
          }
          const decision =
            pStep.output && typeof pStep.output === 'object' && 'decision' in (pStep.output as Record<string, unknown>)
              ? String((pStep.output as Record<string, unknown>).decision)
              : undefined;
          const matched = evaluateEdgeCondition(edge.condition, {
            status: pStep.status,
            ...(decision ? { decision } : {}),
            output: pStep.output,
          });
          if (matched) {
            anyEdgeMatched = true;
          } else {
            allRequiredEdgesMatched = false;
          }
        }
        if (allParentsDone && anyEdgeMatched && (allRequiredEdgesMatched || inEdges.some((e) => e.condition))) {
          readyNodes.push(node);
        }
      }

      if (readyNodes.length === 0) {
        // Check if any node failed without an error edge handling it
        for (const step of latestMap.values()) {
          if (step.status === 'failed') {
            const hasHandledErrorOut = dsl.edges.some(
              (e) =>
                e.from === step.nodeId &&
                e.condition?.includes('failed') &&
                latestMap.get(e.to)?.status === 'succeeded',
            );
            if (!hasHandledErrorOut) {
              blockedByUnroutedFailure = step;
              break;
            }
          }
        }
        if (blockedByUnroutedFailure) {
          const failedRun = repository.updateRun(run.id, {
            status: 'failed',
            error: blockedByUnroutedFailure.error ?? `Node "${blockedByUnroutedFailure.nodeId}" failed`,
            finishedAtMs: Date.now(),
            updatedAtMs: Date.now(),
          })!;
          emitRunUpdated(ctx, failedRun, [blockedByUnroutedFailure.nodeId]);
          if (failedRun.projectId && runtime.onDistillRunSummary) {
            await runtime
              .onDistillRunSummary(ctx, {
                projectId: failedRun.projectId,
                run: failedRun,
                steps: repository.listStepRuns(failedRun.id),
              })
              .catch((err) => {
                console.warn('[workflow-orchestrator] Failed to distill failed run summary:', err);
              });
          }
        } else {
          const finishedAt = Date.now();
          const doneRun = repository.updateRun(run.id, {
            status: 'succeeded',
            finishedAtMs: finishedAt,
            updatedAtMs: finishedAt,
          })!;
          if (doneRun.workflowId && doneRun.workflowId !== 'wf_draft_test') {
            repository.markWorkflowVerified(doneRun.workflowId, doneRun.id, finishedAt);
          }
          if (doneRun.projectId && runtime.onDistillRunSummary) {
            await runtime
              .onDistillRunSummary(ctx, {
                projectId: doneRun.projectId,
                run: doneRun,
                steps: repository.listStepRuns(doneRun.id),
              })
              .catch((err) => {
                console.warn('[workflow-orchestrator] Failed to distill completed run summary:', err);
              });
          }
          if (
            doneRun.projectId &&
            !doneRun.isTestRun &&
            dsl.contextPolicy?.autoSnapshotOnComplete !== false &&
            runtime.createContextSnapshot
          ) {
            await runtime
              .createContextSnapshot(ctx, {
                projectId: doneRun.projectId,
                label: `run:${doneRun.workflowSlug}:v${doneRun.workflowVersion}`,
                sourceRunId: doneRun.id,
                workingDir: doneRun.workingDir,
                notes: `Auto context milestone after SOP run ${doneRun.id} succeeded`,
              })
              .catch((err) => {
                console.warn('[workflow-orchestrator] Failed to auto-create context snapshot:', err);
              });
          }
          emitRunUpdated(ctx, doneRun, []);
        }
        break;
      }

      if (stepsExecutedThisDrive + readyNodes.length > maxSteps) {
        repository.updateRun(run.id, {
          status: 'failed',
          error: `Workflow exceeded maxSteps limit (${maxSteps})`,
          finishedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        });
        break;
      }

      // Run all ready parallel branches concurrently!
      try {
        const results = await Promise.all(
          readyNodes.map((node) => executeSingleNode(ctx, run, node, latestMap)),
        );
        stepsExecutedThisDrive += results.length;

        // If any branch hit waiting_human, pause cleanly
        const gateStep = results.find((r) => r.status === 'waiting_human');
        if (gateStep) {
          break;
        }
      } catch (err) {
        const errCode = err instanceof RakkoError ? err.code : 'INTERNAL_ERROR';
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errCode === 'BUDGET_CAP_EXCEEDED') {
          // Freeze into waiting_human so Admin can top up budget and resume without losing progress (WT-05)
          const paused = repository.updateRun(run.id, {
            status: 'waiting_human',
            error: errMsg,
            updatedAtMs: Date.now(),
          })!;
          emitHumanGateWaiting(ctx, paused, paused.id, ['owner', 'admin']);
          break;
        }
        const failed = repository.updateRun(run.id, {
          status: 'failed',
          error: `[${errCode}] ${errMsg}`,
          finishedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        })!;
        emitRunUpdated(ctx, failed, []);
        // Re-throw hard structural guardrails so callers can assert directly when nested!
        if (errCode === 'CALL_DEPTH_EXCEEDED' || errCode === 'DAG_CYCLE_DETECTED') {
          throw err;
        }
        break;
      }
    }

    // Sanity check unused variable
    void nodeById;
    return {
      run: repository.getRunById(runId)!,
      steps: repository.listStepRuns(runId),
    };
  };

  /** B2.6-A: Propagates child sub_workflow terminal state back into waiting parent run and resumes parent DAG. */
  const propagateChildRunCompletion = async (
    ctx: RequestContext,
    childDetail: WorkflowRunDetail,
  ): Promise<WorkflowRunDetail | null> => {
    if (!childDetail.run.parentRunId) return null;
    if (childDetail.run.status === 'waiting_human' || childDetail.run.status === 'running') return null;
    const parentStep = repository.findWaitingStepByChildRunId(childDetail.run.id);
    if (!parentStep) return null;
    const parentRun = repository.getRunById(parentStep.runId);
    if (!parentRun) return null;

    const now = Date.now();
    const extraSpent = Math.max(0, childDetail.run.spentMicros - parentStep.costMicros);
    const nextPreviewUrls = [...new Set([...parentRun.previewUrls, ...childDetail.run.previewUrls])];
    const nextPreviewAssets = [...new Set([...parentRun.previewAssetUris, ...childDetail.run.previewAssetUris])];

    if (childDetail.run.status === 'succeeded') {
      const childOutputs: Record<string, unknown> = {};
      for (const cs of childDetail.steps) {
        if (cs.status === 'succeeded' && cs.output !== undefined) childOutputs[cs.nodeId] = cs.output;
      }
      const lastSucceeded = [...childDetail.steps].reverse().find((s) => s.status === 'succeeded');
      const summaryText =
        lastSucceeded?.output &&
        typeof lastSucceeded.output === 'object' &&
        'text' in (lastSucceeded.output as Record<string, unknown>)
          ? String((lastSucceeded.output as Record<string, unknown>).text)
          : `Sub-workflow ${childDetail.run.workflowSlug} v${childDetail.run.workflowVersion} succeeded`;
      const doneStep = repository.updateStepRun(parentStep.id, {
        status: 'succeeded',
        output: {
          text: summaryText,
          childRunId: childDetail.run.id,
          workflowSlug: childDetail.run.workflowSlug,
          workflowVersion: childDetail.run.workflowVersion,
          status: 'succeeded',
          outputs: childOutputs,
          previewUrls: childDetail.run.previewUrls,
          previewAssetUris: childDetail.run.previewAssetUris,
        },
        previewAssetUris: childDetail.run.previewAssetUris,
        costMicros: childDetail.run.spentMicros,
        finishedAtMs: now,
      })!;
      emitStepUpdated(parentRun.id, doneStep);
      repository.updateRun(parentRun.id, {
        pendingGateNodeId: null,
        spentMicros: parentRun.spentMicros + extraSpent,
        previewUrls: nextPreviewUrls,
        previewAssetUris: nextPreviewAssets,
        updatedAtMs: now,
      });
      return driveRun(ctx, parentRun.id);
    }

    const failStep = repository.updateStepRun(parentStep.id, {
      status: 'failed',
      error: childDetail.run.error ?? `Sub-workflow ended with status "${childDetail.run.status}"`,
      costMicros: childDetail.run.spentMicros,
      finishedAtMs: now,
    })!;
    emitStepUpdated(parentRun.id, failStep);
    repository.updateRun(parentRun.id, {
      pendingGateNodeId: null,
      spentMicros: parentRun.spentMicros + extraSpent,
      updatedAtMs: now,
    });
    return driveRun(ctx, parentRun.id);
  };

  const service: WorkflowOrchestratorService = {
    repository,

    async saveWorkflow(ctx, input) {
      let dsl: WorkflowDslV1;
      if (input.yaml) {
        dsl = yamlToWorkflowDsl(input.yaml);
      } else if (input.definition) {
        dsl = WorkflowDslV1Schema.parse(input.definition);
        validateWorkflowGraph(dsl);
      } else {
        throw new RakkoError('INVALID_PARAMS', 'Either definition or yaml is required', { traceId: ctx.traceId });
      }
      validateSubWorkflowReferences(ctx.workspaceId, dsl);
      const slug = dsl.metadata.slug;
      const name = input.name?.trim() || dsl.metadata.name || slug;
      const visibility = input.visibility ?? dsl.metadata.visibility ?? 'workspace';
      let verifiedAtMs: number | undefined;
      if (input.verifiedRunId) {
        const vr = repository.getRunById(input.verifiedRunId);
        if (!vr || vr.workspaceId !== ctx.workspaceId || vr.status !== 'succeeded') {
          throw new RakkoError(
            'CONFLICT',
            `Verified run "${input.verifiedRunId}" does not exist or has not succeeded`,
            { traceId: ctx.traceId },
          );
        }
        verifiedAtMs = vr.finishedAtMs ?? Date.now();
      }
      const saved = repository.saveWorkflow({
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        slug,
        name,
        driver: 'rakko_native',
        status: input.publish ? 'published' : 'draft',
        visibility,
        definition: dsl,
        ...(input.verifiedRunId ? { lastVerifiedRunId: input.verifiedRunId } : {}),
        ...(verifiedAtMs !== undefined ? { lastVerifiedAtMs: verifiedAtMs } : {}),
        createdBy: ctx.actorUserId,
        nowMs: Date.now(),
      });
      return { workflow: saved, yaml: workflowDslToYaml(saved.definition) };
    },

    async listWorkflows(ctx, input) {
      return repository.listWorkflows(ctx.workspaceId, {
        ...(input?.includeAllVersions ? { includeAllVersions: true } : {}),
        ...(input?.projectId ? { projectId: input.projectId } : {}),
        ...(input?.includeGlobal ? { includeGlobal: true } : {}),
      });
    },

    async getWorkflow(ctx, input) {
      const wf =
        repository.getWorkflowById(input.slugOrId) ??
        repository.getWorkflowBySlug(ctx.workspaceId, input.slugOrId, input.version);
      if (!wf || wf.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.slugOrId}" not found`, { traceId: ctx.traceId });
      }
      return { workflow: wf, yaml: workflowDslToYaml(wf.definition) };
    },

    async deleteWorkflow(ctx, input) {
      return { deleted: repository.deleteWorkflow(ctx.workspaceId, input.slugOrId) };
    },

    async publishWorkflow(ctx, input) {
      const wf = repository.getWorkflowById(input.workflowId);
      if (!wf || wf.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.workflowId}" not found`, { traceId: ctx.traceId });
      }
      validateWorkflowGraph(wf.definition);
      if (input.verifiedRunId) {
        const vr = repository.getRunById(input.verifiedRunId);
        if (!vr || vr.workspaceId !== ctx.workspaceId || vr.status !== 'succeeded') {
          throw new RakkoError('CONFLICT', `Verified run "${input.verifiedRunId}" has not succeeded`, {
            traceId: ctx.traceId,
          });
        }
      }
      return repository.updateWorkflowStatus(wf.id, 'published', Date.now(), input.verifiedRunId)!;
    },

    async validateWorkflow(ctx, input) {
      const dsl = input.yaml
        ? yamlToWorkflowDsl(input.yaml)
        : WorkflowDslV1Schema.parse(input.definition);
      const topoOrder = validateWorkflowGraph(dsl);
      validateSubWorkflowReferences(ctx.workspaceId, dsl);
      return { valid: true, topoOrder, definition: dsl, yaml: workflowDslToYaml(dsl) };
    },

    async setDefaultVersion(ctx, input) {
      const updated = repository.setDefaultWorkflowVersion(ctx.workspaceId, input.slug, input.version, Date.now());
      if (!updated) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.slug}" v${input.version} not found`, { traceId: ctx.traceId });
      }
      return updated;
    },

    async listWorkflowVersions(ctx, input) {
      return repository.listWorkflowVersions(ctx.workspaceId, input.slug);
    },

    async rollbackWorkflowVersion(ctx, input) {
      const updated = repository.setDefaultWorkflowVersion(ctx.workspaceId, input.slug, input.version, Date.now());
      if (!updated) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.slug}" v${input.version} not found`, { traceId: ctx.traceId });
      }
      return { workflow: updated, yaml: workflowDslToYaml(updated.definition) };
    },

    async bindWorkflowToProject(ctx, input) {
      const projectId = input.projectId.trim();
      if (!projectId) throw new RakkoError('INVALID_PARAMS', 'projectId is required', { traceId: ctx.traceId });
      const wf =
        repository.getWorkflowById(input.workflowIdOrSlug) ??
        repository.getWorkflowBySlug(ctx.workspaceId, input.workflowIdOrSlug, input.pinnedVersion);
      if (!wf || wf.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.workflowIdOrSlug}" not found`, { traceId: ctx.traceId });
      }
      const binding = repository.bindWorkflowToProject({
        workspaceId: ctx.workspaceId,
        projectId,
        workflowId: wf.id,
        workflowSlug: wf.slug,
        ...(input.pinnedVersion !== undefined ? { pinnedVersion: input.pinnedVersion } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        createdBy: ctx.actorUserId,
        nowMs: Date.now(),
      });
      return { binding, workflow: { ...wf, bindingKind: wf.projectId === projectId ? 'owned' : 'bound' } };
    },

    async unbindWorkflowFromProject(ctx, input) {
      const unbound = repository.unbindWorkflowFromProject(
        ctx.workspaceId,
        input.projectId.trim(),
        input.workflowIdOrSlug.trim(),
      );
      return { unbound };
    },

    async listProjectWorkflowBindings(ctx, input) {
      const bindings = repository.listProjectWorkflowBindings(ctx.workspaceId, input.projectId.trim());
      return bindings.map((binding) => {
        const wf =
          repository.getWorkflowById(binding.workflowId) ??
          repository.getWorkflowBySlug(ctx.workspaceId, binding.workflowSlug, binding.pinnedVersion);
        return { binding, ...(wf ? { workflow: wf } : {}) };
      });
    },

    async startRun(ctx, input) {
      const wf =
        repository.getWorkflowById(input.slugOrId) ??
        repository.getWorkflowBySlug(ctx.workspaceId, input.slugOrId, input.version);
      if (!wf || wf.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Workflow "${input.slugOrId}" not found`, { traceId: ctx.traceId });
      }
      validateWorkflowGraph(wf.definition);

      // Enforce nested CallContext depth & budget cap (WT-05)
      let callStackDepth = 0;
      let rootRunId = '';
      let budgetCapMicros = input.budgetCapMicros ?? usdToMicros(wf.definition.limits.maxBudgetUsd);
      if (ctx.callContext) {
        const guarded = guardNestedCall(ctx.callContext, {
          childBudgetCapMicros: budgetCapMicros,
        });
        callStackDepth = guarded.callStackDepth;
        rootRunId = guarded.rootRunId;
        if (guarded.budgetCapMicros !== undefined) {
          budgetCapMicros = guarded.budgetCapMicros;
        }
      }

      // Apply default inputs from DSL spec
      const mergedInputs: Record<string, unknown> = {};
      for (const [k, spec] of Object.entries(wf.definition.inputs)) {
        if (spec.default !== undefined) mergedInputs[k] = spec.default;
      }
      Object.assign(mergedInputs, input.inputs ?? {});

      const now = Date.now();
      const runId = createPrefixedId(ID_PREFIXES.workflowRun, now);
      repository.createRun({
        id: runId,
        workspaceId: ctx.workspaceId,
        workflowId: wf.id,
        workflowSlug: wf.slug,
        workflowVersion: wf.version,
        ...(input.projectId ?? wf.projectId ? { projectId: input.projectId ?? wf.projectId } : {}),
        workingDir: input.workingDir ?? '.',
        ...(input.workspaceRunId ? { workspaceRunId: input.workspaceRunId } : {}),
        rootRunId: rootRunId || runId,
        callStackDepth,
        actorUserId: ctx.actorUserId,
        isTestRun: false,
        status: 'queued',
        inputs: mergedInputs,
        definitionSnapshot: wf.definition,
        budgetCapMicros,
        spentMicros: 0,
        previewUrls: [],
        previewAssetUris: [],
        startedAtMs: now,
      });

      if (input.async) {
        const running = repository.updateRun(runId, { status: 'running', updatedAtMs: now })!;
        emitRunUpdated(ctx, running, []);
        void driveRun(ctx, runId).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const failed = repository.updateRun(runId, {
            status: 'failed',
            error: msg,
            finishedAtMs: Date.now(),
            updatedAtMs: Date.now(),
          });
          if (failed) emitRunUpdated(ctx, failed, []);
        });
        return { run: running, steps: [] };
      }

      return driveRun(ctx, runId);
    },

    async startTestRun(ctx, input) {
      let dsl: WorkflowDslV1;
      let existingWf: WorkflowRecord | undefined;
      if (input.yaml) {
        dsl = yamlToWorkflowDsl(input.yaml);
      } else if (input.definition) {
        dsl = WorkflowDslV1Schema.parse(input.definition);
        validateWorkflowGraph(dsl);
      } else if (input.slugOrId) {
        existingWf =
          repository.getWorkflowById(input.slugOrId) ??
          repository.getWorkflowBySlug(ctx.workspaceId, input.slugOrId, input.version);
        if (!existingWf || existingWf.workspaceId !== ctx.workspaceId) {
          throw new RakkoError('NOT_FOUND', `Workflow "${input.slugOrId}" not found`, { traceId: ctx.traceId });
        }
        dsl = existingWf.definition;
        validateWorkflowGraph(dsl);
      } else {
        throw new RakkoError('INVALID_PARAMS', 'startTestRun requires definition, yaml, or slugOrId', {
          traceId: ctx.traceId,
        });
      }

      if (!existingWf) {
        existingWf = repository.getWorkflowBySlug(ctx.workspaceId, dsl.metadata.slug);
      }

      const mergedInputs: Record<string, unknown> = {};
      for (const [k, spec] of Object.entries(dsl.inputs)) {
        if (spec.default !== undefined) mergedInputs[k] = spec.default;
      }
      Object.assign(mergedInputs, input.inputs ?? {});

      const now = Date.now();
      const runId = createPrefixedId(ID_PREFIXES.workflowRun, now);
      const budgetCapMicros = input.budgetCapMicros ?? usdToMicros(dsl.limits.maxBudgetUsd);
      repository.createRun({
        id: runId,
        workspaceId: ctx.workspaceId,
        workflowId: existingWf?.id ?? 'wf_draft_test',
        workflowSlug: dsl.metadata.slug,
        workflowVersion: existingWf?.version ?? dsl.metadata.version,
        ...(input.projectId ?? existingWf?.projectId ? { projectId: input.projectId ?? existingWf?.projectId } : {}),
        workingDir: input.workingDir ?? '.',
        ...(input.workspaceRunId ? { workspaceRunId: input.workspaceRunId } : {}),
        rootRunId: runId,
        callStackDepth: 0,
        actorUserId: ctx.actorUserId,
        isTestRun: true,
        status: 'queued',
        inputs: mergedInputs,
        definitionSnapshot: dsl,
        budgetCapMicros,
        spentMicros: 0,
        previewUrls: [],
        previewAssetUris: [],
        startedAtMs: now,
      });

      // B2.6-A: Pre-seed Pin Mock outputs so test runs can bypass frozen upstream steps at $0!
      if (input.pinnedOutputs) {
        for (const [pinNodeId, pinOutput] of Object.entries(input.pinnedOutputs)) {
          const targetNode = dsl.nodes.find((n) => n.id === pinNodeId);
          if (!targetNode) continue;
          repository.insertStepRun({
            runId,
            nodeId: pinNodeId,
            nodeType: targetNode.type,
            attempt: 1,
            status: 'succeeded',
            reusedFromStepId: 'pin_mock',
            output: pinOutput,
            previewAssetUris: [],
            costMicros: 0,
            startedAtMs: now,
            finishedAtMs: now,
          });
        }
      }

      if (input.async) {
        const running = repository.updateRun(runId, { status: 'running', updatedAtMs: now })!;
        emitRunUpdated(ctx, running, []);
        void driveRun(ctx, runId).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const failed = repository.updateRun(runId, {
            status: 'failed',
            error: msg,
            finishedAtMs: Date.now(),
            updatedAtMs: Date.now(),
          });
          if (failed) emitRunUpdated(ctx, failed, []);
        });
        return { run: running, steps: repository.listStepRuns(runId) };
      }

      return driveRun(ctx, runId);
    },

    async runSingleNode(ctx, input) {
      let dsl: WorkflowDslV1;
      let existingWf: WorkflowRecord | undefined;
      if (input.yaml) {
        dsl = yamlToWorkflowDsl(input.yaml);
      } else if (input.definition) {
        dsl = WorkflowDslV1Schema.parse(input.definition);
        validateWorkflowGraph(dsl);
      } else if (input.slugOrId) {
        existingWf =
          repository.getWorkflowById(input.slugOrId) ??
          repository.getWorkflowBySlug(ctx.workspaceId, input.slugOrId, input.version);
        if (!existingWf || existingWf.workspaceId !== ctx.workspaceId) {
          throw new RakkoError('NOT_FOUND', `Workflow "${input.slugOrId}" not found`, { traceId: ctx.traceId });
        }
        dsl = existingWf.definition;
      } else {
        throw new RakkoError('INVALID_PARAMS', 'runSingleNode requires definition, yaml, or slugOrId', {
          traceId: ctx.traceId,
        });
      }

      const targetNode = dsl.nodes.find((n) => n.id === input.nodeId);
      if (!targetNode) {
        throw new RakkoError('NOT_FOUND', `Node "${input.nodeId}" not found in workflow`, { traceId: ctx.traceId });
      }

      const mergedInputs: Record<string, unknown> = {};
      for (const [k, spec] of Object.entries(dsl.inputs)) {
        if (spec.default !== undefined) mergedInputs[k] = spec.default;
      }
      Object.assign(mergedInputs, input.inputs ?? {});

      const now = Date.now();
      const runId = createPrefixedId(ID_PREFIXES.workflowRun, now);
      const run = repository.createRun({
        id: runId,
        workspaceId: ctx.workspaceId,
        workflowId: existingWf?.id ?? 'wf_draft_test',
        workflowSlug: dsl.metadata.slug,
        workflowVersion: existingWf?.version ?? dsl.metadata.version,
        ...(input.projectId ?? existingWf?.projectId ? { projectId: input.projectId ?? existingWf?.projectId } : {}),
        workingDir: input.workingDir ?? '.',
        rootRunId: runId,
        callStackDepth: 0,
        actorUserId: ctx.actorUserId,
        isTestRun: true,
        status: 'running',
        inputs: mergedInputs,
        definitionSnapshot: dsl,
        budgetCapMicros: usdToMicros(dsl.limits.maxBudgetUsd),
        spentMicros: 0,
        previewUrls: [],
        previewAssetUris: [],
        startedAtMs: now,
      });

      const latestSteps = new Map<string, WorkflowStepRunRecord>();
      if (input.pinnedOutputs) {
        for (const [pinNodeId, pinOutput] of Object.entries(input.pinnedOutputs)) {
          if (pinNodeId === targetNode.id) continue;
          const pinDef = dsl.nodes.find((n) => n.id === pinNodeId);
          const seeded = repository.insertStepRun({
            runId,
            nodeId: pinNodeId,
            nodeType: pinDef?.type ?? 'teammate_agent',
            attempt: 1,
            status: 'succeeded',
            reusedFromStepId: 'pin_mock',
            output: pinOutput,
            previewAssetUris: [],
            costMicros: 0,
            startedAtMs: now,
            finishedAtMs: now,
          });
          latestSteps.set(pinNodeId, seeded);
        }
      }

      const step = await executeSingleNode(ctx, run, targetNode, latestSteps);
      const finalStatus =
        step.status === 'waiting_human' ? 'waiting_human' : step.status === 'failed' ? 'failed' : 'succeeded';
      const updatedRun = repository.updateRun(runId, {
        status: finalStatus,
        pendingGateNodeId: finalStatus === 'waiting_human' ? targetNode.id : null,
        error: step.error ?? null,
        finishedAtMs: finalStatus === 'waiting_human' ? null : Date.now(),
        updatedAtMs: Date.now(),
      })!;
      emitRunUpdated(ctx, updatedRun, [targetNode.id]);
      return { run: updatedRun, step, steps: repository.listStepRuns(runId) };
    },

    async getRun(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      return { run, steps: repository.listStepRuns(run.id) };
    },

    async getGateReviewEvidence(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      const nodeId = input.nodeId ?? run.pendingGateNodeId ?? '';
      const latestMap = repository.getLatestStepMap(run.id);
      const step = nodeId ? latestMap.get(nodeId) : undefined;
      if (runtime.collectGateEvidence) {
        return runtime.collectGateEvidence(ctx, {
          runId: run.id,
          nodeId: nodeId || 'gate',
          workingDir: run.workingDir,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          previewUrls: run.previewUrls,
          previewAssetUris: run.previewAssetUris,
          ...(step?.childRunId ? { childRunId: step.childRunId } : {}),
        });
      }
      return {
        runId: run.id,
        nodeId: nodeId || 'gate',
        workingDir: run.workingDir,
        gitDiff: '',
        changedFiles: [],
        previewUrls: run.previewUrls,
        previewAssetUris: run.previewAssetUris,
        wikiChanges: [],
        ...(step?.childRunId ? { childRunId: step.childRunId } : {}),
        collectedAtMs: Date.now(),
      };
    },

    async listRuns(ctx, input) {
      return repository.listRuns(ctx.workspaceId, {
        ...(input?.workflowSlug ? { workflowSlug: input.workflowSlug } : {}),
        ...(input?.projectId ? { projectId: input.projectId } : {}),
        ...(input?.limit ? { limit: input.limit } : {}),
      });
    },

    async cancelRun(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      cancelledRuns.add(run.id);
      const latestMap = repository.getLatestStepMap(run.id);
      const now = Date.now();
      const childRunIds: string[] = [];
      const sessionIdsToInterrupt = new Set<string>(activeRunSessions.get(run.id) ?? []);
      for (const step of latestMap.values()) {
        if (step.status === 'running' || step.status === 'waiting_human' || step.status === 'queued') {
          if (step.childRunId) childRunIds.push(step.childRunId);
          if (step.sessionId) sessionIdsToInterrupt.add(step.sessionId);
          repository.updateStepRun(step.id, {
            status: 'cancelled',
            error: input.reason ?? 'Cancelled by user',
            finishedAtMs: now,
          });
        }
      }
      const updated = repository.updateRun(run.id, {
        status: 'cancelled',
        pendingGateNodeId: null,
        error: input.reason ?? 'Cancelled by user',
        finishedAtMs: now,
        updatedAtMs: now,
      })!;
      emitRunUpdated(ctx, updated, []);
      if (runtime.interruptSession) {
        for (const sid of sessionIdsToInterrupt) {
          await runtime.interruptSession(ctx, sid).catch(() => {});
        }
      }
      for (const cid of childRunIds) {
        const child = repository.getRunById(cid);
        if (child && (child.status === 'running' || child.status === 'waiting_human' || child.status === 'queued')) {
          await service.cancelRun(ctx, { runId: cid, reason: input.reason ?? 'Parent workflow run cancelled' });
        }
      }
      return { run: updated, steps: repository.listStepRuns(run.id) };
    },

    async resumeRun(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      const now = Date.now();
      const latestMap = repository.getLatestStepMap(run.id);

      // Optional budget top-up when resuming from BUDGET_CAP_EXCEEDED freeze
      if (input.extraBudgetMicros && input.extraBudgetMicros > 0) {
        repository.updateRun(run.id, {
          budgetCapMicros: run.budgetCapMicros + input.extraBudgetMicros,
          error: null,
          updatedAtMs: now,
        });
        for (const step of latestMap.values()) {
          if (step.status === 'waiting_human' && step.nodeType !== 'human_gate') {
            repository.updateStepRun(step.id, { status: 'queued', error: null, finishedAtMs: null });
          }
        }
      }

      // LoopForge single-branch recovery: restore cancelled/failed/interrupted steps to queued while keeping succeeded Checkpoints!
      for (const step of latestMap.values()) {
        if (
          step.status === 'running' ||
          step.status === 'failed' ||
          (input.recoverCancelledSiblings !== false && step.status === 'cancelled')
        ) {
          repository.insertStepRun({
            runId: run.id,
            nodeId: step.nodeId,
            nodeType: step.nodeType,
            attempt: step.attempt + 1,
            status: 'queued',
            previewAssetUris: [],
            costMicros: 0,
            startedAtMs: now,
          });
        }
      }

      return driveRun(ctx, run.id);
    },

    async resolveHumanGate(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      const gateNodeId = input.nodeId ?? run.pendingGateNodeId;
      if (!gateNodeId) {
        throw new RakkoError('CONFLICT', `Run "${run.id}" has no pending human_gate`, { traceId: ctx.traceId });
      }
      const latestMap = repository.getLatestStepMap(run.id);
      const gateStep = latestMap.get(gateNodeId);
      if (!gateStep || gateStep.status !== 'waiting_human') {
        throw new RakkoError('CONFLICT', `Node "${gateNodeId}" is not waiting for human approval`, {
          traceId: ctx.traceId,
        });
      }

      // B2.6-A: Transparent gate resolution passthrough when parent run is paused on a sub_workflow gate
      if (gateStep.nodeType === 'sub_workflow' && gateStep.childRunId) {
        if (
          input.decision === 'reject_to_node' &&
          input.targetNodeId &&
          run.definitionSnapshot.nodes.some((n) => n.id === input.targetNodeId)
        ) {
          await service.cancelRun(ctx, {
            runId: gateStep.childRunId,
            reason: input.comment ?? `Parent run rejected back to node "${input.targetNodeId}"`,
          });
          return service.rejectToNode(ctx, {
            runId: run.id,
            targetNodeId: input.targetNodeId,
            ...(input.comment ? { reason: input.comment } : {}),
          });
        }
        await service.resolveHumanGate(ctx, {
          runId: gateStep.childRunId,
          decision: input.decision,
          ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
          ...(input.comment ? { comment: input.comment } : {}),
          ...(input.formData ? { formData: input.formData } : {}),
        });
        return { run: repository.getRunById(run.id)!, steps: repository.listStepRuns(run.id) };
      }

      // Host Authority check for assigned human approvers (Stage D team mode enforces strict userId/role match; Solo owner may test-approve)
      const gateInput = (gateStep.input && typeof gateStep.input === 'object' ? gateStep.input : {}) as Record<string, unknown>;
      const assignedUserIds = Array.isArray(gateInput.approverUserIds)
        ? gateInput.approverUserIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [];
      const assignedRoles = Array.isArray(gateInput.approverRoles)
        ? gateInput.approverRoles.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [];
      if (ctx.actorRole !== 'owner') {
        const userOk = assignedUserIds.length === 0 || assignedUserIds.includes(ctx.actorUserId);
        const roleOk = assignedRoles.length === 0 || assignedRoles.includes(ctx.actorRole);
        if (!userOk && !roleOk) {
          throw new RakkoError(
            'FORBIDDEN',
            `User "${ctx.actorUserId}" (${ctx.actorRole}) is not an assigned approver for gate "${gateNodeId}"`,
            { traceId: ctx.traceId },
          );
        }
      }

      if (input.decision === 'reject_to_node') {
        if (!input.targetNodeId) {
          throw new RakkoError('INVALID_PARAMS', 'reject_to_node requires targetNodeId', { traceId: ctx.traceId });
        }
        return service.rejectToNode(ctx, {
          runId: run.id,
          targetNodeId: input.targetNodeId,
          ...(input.comment ? { reason: input.comment } : {}),
        });
      }

      const now = Date.now();
      if (input.decision === 'reject_fail') {
        repository.updateStepRun(gateStep.id, {
          status: 'failed',
          output: { decision: 'rejected', comment: input.comment ?? '' },
          error: input.comment ?? 'Rejected at human gate',
          finishedAtMs: now,
        });
        const failed = repository.updateRun(run.id, {
          status: 'failed',
          pendingGateNodeId: null,
          error: input.comment ?? 'Rejected at human gate',
          finishedAtMs: now,
          updatedAtMs: now,
        })!;
        emitRunUpdated(ctx, failed, [gateNodeId]);
        const failedDetail = { run: failed, steps: repository.listStepRuns(run.id) };
        await propagateChildRunCompletion(ctx, failedDetail);
        return failedDetail;
      }

      // Approved -> mark gate succeeded and resume downstream!
      const approvedStep = repository.updateStepRun(gateStep.id, {
        status: 'succeeded',
        output: {
          decision: 'approved',
          approvedBy: ctx.actorUserId,
          comment: input.comment ?? '',
          ...(input.formData ? { formData: input.formData } : {}),
        },
        finishedAtMs: now,
      })!;
      emitStepUpdated(run.id, approvedStep);
      repository.updateRun(run.id, { pendingGateNodeId: null, updatedAtMs: now });
      const detail = await driveRun(ctx, run.id);
      await propagateChildRunCompletion(ctx, detail);
      return detail;
    },

    async rejectToNode(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      const dsl = run.definitionSnapshot;
      const targetExists = dsl.nodes.some((n) => n.id === input.targetNodeId);
      if (!targetExists) {
        throw new RakkoError('NOT_FOUND', `Target rework node "${input.targetNodeId}" not found in workflow`, {
          traceId: ctx.traceId,
        });
      }

      // Compute ONLY the rework subgraph downstream from targetNodeId; untouched sibling branches stay succeeded!
      const reworkNodes = computeDownstreamNodes(dsl, input.targetNodeId);
      const latestMap = repository.getLatestStepMap(run.id);
      const now = Date.now();

      for (const nodeId of reworkNodes) {
        const cur = latestMap.get(nodeId);
        const nodeDef = dsl.nodes.find((n) => n.id === nodeId)!;
        if (cur) {
          repository.insertStepRun({
            runId: run.id,
            nodeId,
            nodeType: nodeDef.type,
            attempt: cur.attempt + 1,
            status: 'queued',
            previewAssetUris: [],
            costMicros: 0,
            startedAtMs: now,
          });
        }
      }

      // Preserve workingDir and inject rework feedback into run inputs!
      const nextInputs = {
        ...run.inputs,
        __rework: {
          targetNodeId: input.targetNodeId,
          rejectedFromNodeId: run.pendingGateNodeId ?? null,
          reason: input.reason ?? 'Rework requested at human gate',
          atMs: now,
        },
      };
      repository.updateRun(run.id, {
        inputs: nextInputs,
        pendingGateNodeId: null,
        error: null,
        updatedAtMs: now,
      });

      if (run.projectId && runtime.onRecordReworkLesson) {
        await runtime
          .onRecordReworkLesson(ctx, {
            projectId: run.projectId,
            run,
            ...(run.pendingGateNodeId ? { gateNodeId: run.pendingGateNodeId } : {}),
            targetNodeId: input.targetNodeId,
            reason: input.reason ?? 'Rework requested at human gate',
          })
          .catch((err) => {
            console.warn('[workflow-orchestrator] Failed to record rework lesson:', err);
          });
      }

      const detail = await driveRun(ctx, run.id);
      await propagateChildRunCompletion(ctx, detail);
      return detail;
    },

    async replayFromNode(ctx, input) {
      const parentRun = getRunOrThrow(ctx, input.parentRunId);
      const parentDsl = parentRun.definitionSnapshot;
      const targetNode = parentDsl.nodes.find((n) => n.id === input.fromNodeId);
      if (!targetNode) {
        throw new RakkoError('NOT_FOUND', `Replay node "${input.fromNodeId}" not found in parent run`, {
          traceId: ctx.traceId,
        });
      }

      // Optional config override on the replayed node only
      const nextDsl: WorkflowDslV1 = {
        ...parentDsl,
        nodes: parentDsl.nodes.map((n) =>
          n.id === input.fromNodeId && input.overrideConfig
            ? { ...n, config: { ...n.config, ...input.overrideConfig } }
            : n,
        ),
      };

      const ancestors = computeUpstreamAncestors(nextDsl, input.fromNodeId);
      const parentSteps = repository.getLatestStepMap(parentRun.id);
      const now = Date.now();
      const newRunId = createPrefixedId(ID_PREFIXES.workflowRun, now);

      repository.createRun({
        id: newRunId,
        workspaceId: parentRun.workspaceId,
        workflowId: parentRun.workflowId,
        workflowSlug: parentRun.workflowSlug,
        workflowVersion: parentRun.workflowVersion,
        ...(parentRun.projectId ? { projectId: parentRun.projectId } : {}),
        workingDir: parentRun.workingDir,
        ...(parentRun.workspaceRunId ? { workspaceRunId: parentRun.workspaceRunId } : {}),
        parentRunId: parentRun.id,
        replayFromNodeId: input.fromNodeId,
        rootRunId: newRunId,
        callStackDepth: 0,
        actorUserId: ctx.actorUserId,
        status: 'queued',
        inputs: { ...parentRun.inputs, ...(input.overrideInputs ?? {}) },
        definitionSnapshot: nextDsl,
        budgetCapMicros: parentRun.budgetCapMicros,
        spentMicros: 0,
        previewUrls: [],
        previewAssetUris: [],
        startedAtMs: now,
      });

      // WT-04: Zero-cost shallow copy of all strictly upstream succeeded Checkpoints!
      for (const ancId of ancestors) {
        const prev = parentSteps.get(ancId);
        if (prev && prev.status === 'succeeded') {
          repository.insertStepRun({
            runId: newRunId,
            nodeId: prev.nodeId,
            nodeType: prev.nodeType,
            attempt: 1,
            status: 'succeeded',
            reusedFromStepId: prev.id,
            input: prev.input,
            output: prev.output,
            previewAssetUris: prev.previewAssetUris,
            costMicros: 0, // Strictly $0 reused Checkpoint!
            startedAtMs: now,
            finishedAtMs: now,
          });
        }
      }

      return driveRun(ctx, newRunId);
    },

    async bindWorkspaceRun(ctx, input) {
      const run = getRunOrThrow(ctx, input.runId);
      return repository.updateRun(run.id, {
        ...(input.workingDir ? { workingDir: input.workingDir } : {}),
        ...(input.workspaceRunId !== undefined ? { workspaceRunId: input.workspaceRunId } : {}),
        updatedAtMs: Date.now(),
      })!;
    },
  };

  return service;
}

export function registerWorkflowOrchestratorEndpoints(
  registry: ServiceRegistry,
  service: WorkflowOrchestratorService,
): void {
  registry.register('workflow-orchestrator', 'saveWorkflow', (ctx, raw) => {
    const input = z
      .object({
        definition: WorkflowDslV1Schema.optional(),
        yaml: z.string().optional(),
        projectId: z.string().optional(),
        name: z.string().optional(),
        visibility: WorkflowVisibilitySchema.optional(),
        publish: z.boolean().optional(),
        verifiedRunId: z.string().optional(),
      })
      .parse(raw);
    return service.saveWorkflow(ctx, input);
  });

  registry.register('workflow-orchestrator', 'listWorkflows', (ctx, raw) => {
    const input = z
      .object({
        includeAllVersions: z.boolean().optional(),
        projectId: z.string().optional(),
        includeGlobal: z.boolean().optional(),
      })
      .optional()
      .parse(raw);
    return service.listWorkflows(ctx, input);
  });

  registry.register('workflow-orchestrator', 'getWorkflow', (ctx, raw) => {
    const input = z.object({ slugOrId: z.string().min(1), version: z.number().int().positive().optional() }).parse(raw);
    return service.getWorkflow(ctx, input);
  });

  registry.register('workflow-orchestrator', 'deleteWorkflow', (ctx, raw) => {
    const input = z.object({ slugOrId: z.string().min(1) }).parse(raw);
    return service.deleteWorkflow(ctx, input);
  });

  registry.register('workflow-orchestrator', 'publishWorkflow', (ctx, raw) => {
    const input = z.object({ workflowId: z.string().min(1), verifiedRunId: z.string().optional() }).parse(raw);
    return service.publishWorkflow(ctx, input);
  });

  registry.register('workflow-orchestrator', 'validateWorkflow', (ctx, raw) => {
    const input = z
      .object({ definition: WorkflowDslV1Schema.optional(), yaml: z.string().optional() })
      .parse(raw);
    return service.validateWorkflow(ctx, input);
  });

  registry.register('workflow-orchestrator', 'setDefaultVersion', (ctx, raw) => {
    const input = z.object({ slug: z.string().min(1), version: z.number().int().positive() }).parse(raw);
    return service.setDefaultVersion(ctx, input);
  });

  registry.register('workflow-orchestrator', 'listWorkflowVersions', (ctx, raw) => {
    const input = z.object({ slug: z.string().min(1) }).parse(raw);
    return service.listWorkflowVersions(ctx, input);
  });

  registry.register('workflow-orchestrator', 'rollbackWorkflowVersion', (ctx, raw) => {
    const input = z.object({ slug: z.string().min(1), version: z.number().int().positive() }).parse(raw);
    return service.rollbackWorkflowVersion(ctx, input);
  });

  registry.register('workflow-orchestrator', 'bindWorkflowToProject', (ctx, raw) => {
    const input = z
      .object({
        projectId: z.string().min(1),
        workflowIdOrSlug: z.string().min(1),
        pinnedVersion: z.number().int().positive().optional(),
        isDefault: z.boolean().optional(),
      })
      .parse(raw);
    return service.bindWorkflowToProject(ctx, input);
  });

  registry.register('workflow-orchestrator', 'unbindWorkflowFromProject', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1), workflowIdOrSlug: z.string().min(1) }).parse(raw);
    return service.unbindWorkflowFromProject(ctx, input);
  });

  registry.register('workflow-orchestrator', 'listProjectWorkflowBindings', (ctx, raw) => {
    const input = z.object({ projectId: z.string().min(1) }).parse(raw);
    return service.listProjectWorkflowBindings(ctx, input);
  });

  registry.register('workflow-orchestrator', 'startRun', (ctx, raw) => {
    const input = z
      .object({
        slugOrId: z.string().min(1),
        version: z.number().int().positive().optional(),
        inputs: z.record(z.unknown()).optional(),
        projectId: z.string().optional(),
        workingDir: z.string().optional(),
        workspaceRunId: z.string().optional(),
        budgetCapMicros: z.number().int().nonnegative().optional(),
        async: z.boolean().optional(),
      })
      .parse(raw);
    return service.startRun(ctx, input);
  });

  registry.register('workflow-orchestrator', 'startTestRun', (ctx, raw) => {
    const input = z
      .object({
        definition: WorkflowDslV1Schema.optional(),
        yaml: z.string().optional(),
        slugOrId: z.string().optional(),
        version: z.number().int().positive().optional(),
        inputs: z.record(z.unknown()).optional(),
        pinnedOutputs: z.record(z.unknown()).optional(),
        projectId: z.string().optional(),
        workingDir: z.string().optional(),
        workspaceRunId: z.string().optional(),
        budgetCapMicros: z.number().int().nonnegative().optional(),
        async: z.boolean().optional(),
      })
      .parse(raw);
    return service.startTestRun(ctx, input);
  });

  registry.register('workflow-orchestrator', 'runSingleNode', (ctx, raw) => {
    const input = z
      .object({
        definition: WorkflowDslV1Schema.optional(),
        yaml: z.string().optional(),
        slugOrId: z.string().optional(),
        version: z.number().int().positive().optional(),
        nodeId: z.string().min(1),
        inputs: z.record(z.unknown()).optional(),
        pinnedOutputs: z.record(z.unknown()).optional(),
        projectId: z.string().optional(),
        workingDir: z.string().optional(),
      })
      .parse(raw);
    return service.runSingleNode(ctx, input);
  });

  registry.register('workflow-orchestrator', 'getRun', (ctx, raw) => {
    const input = z.object({ runId: z.string().min(1) }).parse(raw);
    return service.getRun(ctx, input);
  });

  registry.register('workflow-orchestrator', 'getGateReviewEvidence', (ctx, raw) => {
    const input = z.object({ runId: z.string().min(1), nodeId: z.string().optional() }).parse(raw);
    return service.getGateReviewEvidence(ctx, input);
  });

  registry.register('workflow-orchestrator', 'listRuns', (ctx, raw) => {
    const input = z
      .object({
        workflowSlug: z.string().optional(),
        projectId: z.string().optional(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .optional()
      .parse(raw);
    return service.listRuns(ctx, input);
  });

  registry.register('workflow-orchestrator', 'cancelRun', (ctx, raw) => {
    const input = z.object({ runId: z.string().min(1), reason: z.string().optional() }).parse(raw);
    return service.cancelRun(ctx, input);
  });

  registry.register('workflow-orchestrator', 'resumeRun', (ctx, raw) => {
    const input = z
      .object({
        runId: z.string().min(1),
        recoverCancelledSiblings: z.boolean().optional(),
        extraBudgetMicros: z.number().int().positive().optional(),
      })
      .parse(raw);
    return service.resumeRun(ctx, input);
  });

  registry.register('workflow-orchestrator', 'resolveHumanGate', (ctx, raw) => {
    const input = z
      .object({
        runId: z.string().min(1),
        nodeId: z.string().optional(),
        decision: HumanGateDecisionSchema,
        targetNodeId: z.string().optional(),
        comment: z.string().optional(),
        formData: z.record(z.unknown()).optional(),
      })
      .parse(raw);
    return service.resolveHumanGate(ctx, input);
  });

  registry.register('workflow-orchestrator', 'rejectToNode', (ctx, raw) => {
    const input = z
      .object({
        runId: z.string().min(1),
        targetNodeId: z.string().min(1),
        reason: z.string().optional(),
      })
      .parse(raw);
    return service.rejectToNode(ctx, input);
  });

  registry.register('workflow-orchestrator', 'replayFromNode', (ctx, raw) => {
    const input = z
      .object({
        parentRunId: z.string().min(1),
        fromNodeId: z.string().min(1),
        overrideConfig: z.record(z.unknown()).optional(),
        overrideInputs: z.record(z.unknown()).optional(),
      })
      .parse(raw);
    return service.replayFromNode(ctx, input);
  });

  registry.register('workflow-orchestrator', 'bindWorkspaceRun', (ctx, raw) => {
    const input = z
      .object({
        runId: z.string().min(1),
        workingDir: z.string().optional(),
        workspaceRunId: z.string().optional(),
      })
      .parse(raw);
    return service.bindWorkspaceRun(ctx, input);
  });
}
