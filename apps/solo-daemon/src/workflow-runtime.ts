import { execFileSync } from 'node:child_process';
import { RakkoError, type ExternalWikiRef, type RuntimeKind } from '@rakko/contracts';
import type { AppHostingService } from '@rakko/service-app-hosting';
import type { CuaSandboxService } from '@rakko/service-cua-sandbox';
import type { IdentityTeamService } from '@rakko/service-identity-team';
import type { KnowledgeMemoryService } from '@rakko/service-knowledge-memory';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { OrcaCoordinatorService } from '@rakko/service-orca-coordinator';
import type { SessionRuntimeService } from '@rakko/service-session-runtime';
import { mergeCapabilityOverlay, type createWorkflowOrchestratorService } from '@rakko/service-workflow-orchestrator';
import type { WorkspaceNodeService } from '@rakko/service-workspace-node';

export interface WorkflowRuntimeWiringDeps {
  identityTeam: IdentityTeamService;
  modelGateway: ModelGatewayService;
  knowledgeMemory: KnowledgeMemoryService;
  workspaceNode: WorkspaceNodeService;
  sessionRuntime: SessionRuntimeService;
  orcaCoordinator: OrcaCoordinatorService;
  appHosting: AppHostingService;
  cuaSandbox?: CuaSandboxService;
  getSandboxOrigin: () => string | undefined;
  getBaseUrl: () => string;
}

/**
 * Stage B2-01: LoopForge-style Workflow Orchestrator runtime hooks wired cleanly
 * across services via assembly shell callbacks (zero cross-service imports).
 */
export function createWorkflowRuntimeHooks(
  deps: WorkflowRuntimeWiringDeps,
): NonNullable<Parameters<typeof createWorkflowOrchestratorService>[0]['runtime']> {
  const {
    identityTeam,
    modelGateway,
    knowledgeMemory,
    workspaceNode,
    sessionRuntime,
    orcaCoordinator,
    appHosting,
    cuaSandbox,
    getSandboxOrigin,
    getBaseUrl,
  } = deps;

  return {
    resolveTeammate: async (ctx, slug) => identityTeam.getTeammate(ctx, { slugOrId: slug }).catch(() => null),
    resolveTeamBlueprint: async (ctx, slug) => identityTeam.getTeamBlueprint(ctx, { slugOrId: slug }).catch(() => null),
    runAgentNode: async (ctx, input) => {
      const mergedCaps = mergeCapabilityOverlay(
        input.teammate
          ? {
              boundSkills: input.teammate.boundSkills,
              allowedMcpTools: input.teammate.allowedMcpTools,
              boundPlugins: input.teammate.boundPlugins,
              permissionMode: input.teammate.permissionMode,
              worktreeMode: input.teammate.worktreeMode,
              primaryRoute: input.teammate.modelPolicy.primaryRoute,
            }
          : null,
        input.capabilityOverlay ?? null,
      );
      const routes = [
        input.modelGroup ?? mergedCaps.effectiveModelGroup,
        ...(input.teammate?.modelPolicy.fallbackRoutes ?? []),
      ];
      const personaParts = [
        input.teammate?.personaPrompt
          ? `[Teammate: ${input.teammate.displayName} (${input.teammate.slug})]\n${input.teammate.personaPrompt}`
          : '',
        mergedCaps.effectivePermissionMode === 'read-only'
          ? '[Permission Mode: read-only — Do NOT call write/edit/bash tools; return your complete structured deliverable directly as Markdown text in your reply.]'
          : '',
        mergedCaps.promptAppendix ? `[Node Overlay Instructions]\n${mergedCaps.promptAppendix}` : '',
      ].filter(Boolean);
      const persona = personaParts.length > 0 ? `${personaParts.join('\n\n')}\n\n` : '';

      const sumSessionCostMicros = async (sid: string): Promise<number> => {
        const rows = await modelGateway.queryUsageLedger(ctx, { limit: 200 }).catch(() => []);
        return rows.filter((r) => r.sessionId === sid).reduce((acc, r) => acc + r.costMicros, 0);
      };

      // B2.5 / B2.7: resume_on_rework or share_run_session reuses an existing session so context stays continuous
      if (
        input.resumeSessionId &&
        (input.contextMode === 'resume_on_rework' || input.contextMode === 'share_run_session')
      ) {
        const existingSes = await sessionRuntime
          .getSession(ctx, { sessionId: input.resumeSessionId })
          .catch(() => null);
        if (existingSes) {
          input.onSessionBound?.(existingSes.id);
          const beforeMicros = await sumSessionCostMicros(existingSes.id);
          const prefix =
            input.contextMode === 'share_run_session'
              ? `${persona}[SOP Step: ${input.nodeId}]\n`
              : input.reworkReason
                ? `[Human Gate Rework Request]\nReason: ${input.reworkReason}\nPlease refine your prior output in this same context.\n\n`
                : '[Rework Continuation]\n';
          const turn = await sessionRuntime.sendTurn(ctx, {
            sessionId: existingSes.id,
            prompt: `${prefix}${input.prompt}`,
          });
          const afterMicros = await sumSessionCostMicros(existingSes.id);
          return { text: turn.text, sessionId: existingSes.id, costMicros: Math.max(0, afterMicros - beforeMicros) };
        }
      }

      // Honor merged worktreeMode='isolated_worktree' when project/workingDir is a Git repo
      let effectiveWorkingDir = input.workingDir;
      let worktreeId: string | undefined;
      if (mergedCaps.effectiveWorktreeMode === 'isolated_worktree') {
        try {
          const prepared = await workspaceNode.prepareWorkspaceRun(ctx, {
            ...(input.projectId ? { projectId: input.projectId } : {}),
            workingDir: input.workingDir,
            useWorktree: true,
            workerLabel: input.teammate?.slug ?? input.nodeId,
            teamShortId: input.runId.slice(-6).toLowerCase(),
          });
          effectiveWorkingDir = prepared.workingDir;
          worktreeId = prepared.worktreeId;
        } catch {
          // Non-git directories gracefully run in shared workingDir
        }
      }

      let lastErr: unknown;
      for (const group of routes) {
        try {
          const ses = await sessionRuntime.createSession(ctx, {
            title: input.teammate ? `SOP ${input.nodeId} · ${input.teammate.displayName}` : `SOP ${input.nodeId}`,
            harness: input.teammate?.defaultHarness ?? 'pi',
            modelGroup: group,
            ...(input.teammate?.modelPolicy.reasoningEffort
              ? { reasoningEffort: input.teammate.modelPolicy.reasoningEffort }
              : {}),
            permissionMode: mergedCaps.effectivePermissionMode,
            workingDir: effectiveWorkingDir,
            ...(worktreeId ? { worktreeId } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            sessionKind: 'workflow_node',
            ...(input.teammate?.slug ? { teammateSlug: input.teammate.slug } : {}),
            ...(input.capabilityOverlay ? { capabilityOverlay: input.capabilityOverlay } : {}),
            ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
          });
          input.onSessionBound?.(ses.id);
          const turn = await sessionRuntime.sendTurn(ctx, {
            sessionId: ses.id,
            prompt: `${persona}${input.prompt}`,
          });
          const spentMicros = await sumSessionCostMicros(ses.id);
          return { text: turn.text, sessionId: ses.id, costMicros: spentMicros };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr ?? new RakkoError('INTERNAL_ERROR', `All model routes failed for node "${input.nodeId}"`);
    },
    runOrcaTeamNode: async (ctx, input) => {
      const leadSes = await sessionRuntime.createSession(ctx, {
        title: `SOP Orca · ${input.nodeId}`,
        harness: 'pi',
        modelGroup: 'standard',
        permissionMode: 'workspace-write',
        workingDir: input.workingDir,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        sessionKind: 'workflow_node',
      });
      input.onSessionBound?.(leadSes.id);
      const started = await orcaCoordinator.startTeam(ctx, {
        leadSessionId: leadSes.id,
        title: `SOP ${input.nodeId}`,
        workingDir: input.workingDir,
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
      const memberSpecs =
        input.blueprint && input.blueprint.members.length > 0
          ? input.blueprint.members.flatMap((m) =>
              Array.from({ length: m.count }, (_, idx) => ({
                role: m.teammateSlug,
                label: m.label ? `${m.label}${m.count > 1 ? `-${idx + 1}` : ''}` : `${m.teammateSlug}-${idx + 1}`,
                harness: 'pi' as RuntimeKind,
                worktreeMode: m.worktreeMode ?? 'shared_root',
                ...(m.overridePermission ? { permissionMode: m.overridePermission } : {}),
                initialTask: input.goal,
              })),
            )
          : [
              {
                role: 'developer',
                label: 'sop-worker-1',
                harness: 'pi' as RuntimeKind,
                worktreeMode: 'shared_root' as const,
                initialTask: input.goal,
              },
            ];
      const created = await orcaCoordinator.createWorkers(ctx, {
        teamId: started.team.id,
        workers: memberSpecs,
      });
      return {
        teamId: started.team.id,
        summary: `Started Orca team ${started.team.id} with ${created.created.length} worker(s) for goal: ${input.goal}`,
        worktreeBranches: created.created
          .map((c) => c.worker.worktreeBranch)
          .filter((b): b is string => Boolean(b)),
        costMicros: 0,
      };
    },
    runMcpTool: async (ctx, input) =>
      knowledgeMemory.mcpCallTool(ctx, {
        serverId: input.serverId,
        toolName: input.toolName,
        ...(input.arguments ? { arguments: input.arguments } : {}),
      }),
    interruptSession: async (ctx, sessionId) => {
      await sessionRuntime.interruptTurn(ctx, { sessionId }).catch(() => {});
    },
    putProjectAsset: async (ctx, input) => {
      const asset = await knowledgeMemory.assetPut(ctx, {
        projectId: input.projectId,
        name: input.name,
        kind: 'artifact',
        textContent: input.textContent,
        sourceRunId: input.sourceRunId,
        sourceNodeId: input.sourceNodeId,
        ...(input.indexInKb ? { indexInKb: true } : {}),
      });
      return { id: asset.id, uri: asset.uri };
    },
    extractPreviewToSandbox: async (ctx, input) => {
      const slug = `sop-${input.nodeId.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${input.runId.slice(-6).toLowerCase()}`;
      const draft = await appHosting.forgePackDraft(ctx, {
        manifest: {
          manifestVersion: 1,
          slug,
          name: input.title,
          version: '0.1.0',
          description: `LoopForge SOP Preview (${input.runId}/${input.nodeId})`,
          entry: 'index.html',
          surfaces: ['sidebar'],
          capabilities: {},
        },
        files: { 'index.html': input.htmlContent },
        channel: 'draft',
        devDraftReload: true,
      });
      let assetUri: string | undefined;
      if (input.projectId) {
        const asset = await knowledgeMemory.assetPut(ctx, {
          projectId: input.projectId,
          name: `${slug}.html`,
          kind: 'artifact',
          mimeType: 'text/html',
          textContent: input.htmlContent,
          sourceRunId: input.runId,
          sourceNodeId: input.nodeId,
        });
        assetUri = asset.uri;
      }
      const origin = getSandboxOrigin() ?? getBaseUrl();
      return {
        previewUrl: `${origin}/app/${draft.release.id}/?surface=sidebar`,
        appId: draft.app.id,
        ...(assetUri ? { assetUri } : {}),
      };
    },
    createContextSnapshot: async (ctx, input) => {
      let gitHeadSha: string | undefined;
      if (input.workingDir) {
        try {
          gitHeadSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
            cwd: input.workingDir,
            encoding: 'utf8',
            windowsHide: true,
          }).trim();
        } catch {
          // Non-git directory
        }
      }
      const snap = await knowledgeMemory.contextSnapshotCreate(ctx, {
        projectId: input.projectId,
        label: input.label,
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(gitHeadSha ? { gitHeadSha } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
      });
      return { id: snap.id };
    },
    resolveNodeContextBlock: async (ctx, input) => {
      const mergedExternalRefs: ExternalWikiRef[] = [...(input.externalWikiRefs ?? [])];
      if (input.teammateSlug) {
        const tm = await identityTeam.getTeammate(ctx, { slugOrId: input.teammateSlug }).catch(() => null);
        if (tm?.externalWikiRefs?.length) {
          for (const ext of tm.externalWikiRefs) {
            const dup = mergedExternalRefs.some(
              (r) => r.projectId === ext.projectId && (r.snapshotId ?? '') === (ext.snapshotId ?? ''),
            );
            if (!dup) mergedExternalRefs.push(ext);
          }
        }
      }
      return knowledgeMemory.resolveNodeContextBlock(ctx, {
        projectId: input.projectId,
        readWikiPaths: input.readWikiPaths,
        pinnedWikiPaths: input.pinnedWikiPaths,
        ...(mergedExternalRefs.length > 0 ? { externalWikiRefs: mergedExternalRefs } : {}),
        ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
        ...(input.injectReworkLessons !== undefined ? { injectReworkLessons: input.injectReworkLessons } : {}),
        ...(input.maxContextTokens !== undefined ? { maxContextTokens: input.maxContextTokens } : {}),
        ...(input.expandLinksHops !== undefined ? { expandLinksHops: input.expandLinksHops } : {}),
        ...(input.summaryFallback !== undefined ? { summaryFallback: input.summaryFallback } : {}),
      });
    },
    onDistillRunSummary: async (ctx, { projectId, run, steps }) => {
      const shortId = run.id.slice(-8);
      const dateStr = new Date(run.finishedAtMs ?? Date.now()).toISOString();
      // B2.8-1: Preserve verbatim SOP raw outputs into immutable raw/ before writing wiki/outputs/ summary
      const rawTranscript = [
        `# Raw SOP Output · ${run.workflowSlug} (${run.id})`,
        `Status: ${run.status} | Version: v${run.workflowVersion} | Finished: ${dateStr}`,
        '',
        ...steps.map((s) => {
          const fullOut =
            s.output && typeof s.output === 'object' && 'text' in (s.output as Record<string, unknown>)
              ? String((s.output as Record<string, unknown>).text)
              : JSON.stringify(s.output ?? {}, null, 2);
          return `## Step ${s.nodeId} (${s.nodeType} #${s.attempt} · ${s.status})\n${s.error ? `Error: ${s.error}\n` : ''}${fullOut}\n`;
        }),
      ].join('\n');
      const rawAsset = await knowledgeMemory
        .assetPut(ctx, {
          projectId,
          name: `sop-${run.workflowSlug}-${shortId}.md`,
          kind: 'document',
          mimeType: 'text/markdown',
          textContent: rawTranscript.slice(0, 256_000),
          tags: ['raw_context', 'sop_run', run.workflowSlug],
          sourceRunId: run.id,
          indexInKb: true,
        })
        .catch(() => null);

      const lines = [
        `# SOP 运行摘要 · ${run.workflowSlug} (${shortId})`,
        '',
        `- 状态：\`${run.status}\` · 版本：v${run.workflowVersion} · 花费：$${(run.spentMicros / 1_000_000).toFixed(4)}`,
        `- 时间：${dateStr}`,
        ...(rawAsset ? [`- 完整原典：\`${rawAsset.uri}\`（\`raw/${rawAsset.name}\`）`] : []),
        ...(run.error ? [`- 错误：${run.error}`] : []),
        '',
        '## 节点执行摘要',
        ...steps.slice(-24).map((s) => {
          const snippet =
            s.output && typeof s.output === 'object' && 'text' in (s.output as Record<string, unknown>)
              ? String((s.output as Record<string, unknown>).text).slice(0, 180).replace(/\s+/g, ' ')
              : s.error
                ? `ERR: ${s.error.slice(0, 140)}`
                : '';
          return `- \`${s.nodeId}\` (${s.nodeType} · #${s.attempt}) → **${s.status}**${snippet ? ` — ${snippet}` : ''}`;
        }),
      ];
      await knowledgeMemory.wikiWrite(ctx, {
        projectId,
        path: `wiki/outputs/run-${shortId}.md`,
        title: `SOP 运行摘要 · ${run.workflowSlug} (${shortId})`,
        summary: `SOP ${run.workflowSlug} v${run.workflowVersion} ${run.status} (${steps.length} 步)`,
        content: lines.join('\n'),
        tags: ['outputs', 'run', run.status],
        sourceRunId: run.id,
        logSummary: `蒸馏 SOP ${run.workflowSlug} 运行摘要 (${run.status})`,
      });
    },
    onRecordReworkLesson: async (ctx, { projectId, run, gateNodeId, targetNodeId, reason }) => {
      const dateStr = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const existing = await knowledgeMemory
        .wikiRead(ctx, { projectId, path: 'wiki/lessons/rework-log.md' })
        .catch(() => null);
      const entry = `- [${dateStr}] \`${run.workflowSlug}\` 关卡 \`${gateNodeId ?? 'human_gate'}\` 打回至 \`${targetNodeId}\`：${reason.trim()}`;
      const nextContent = existing
        ? `${existing.content.trimEnd()}\n${entry}\n`
        : `# 审批打回与返工教训台账\n\n${entry}\n`;
      await knowledgeMemory.wikiWrite(ctx, {
        projectId,
        path: 'wiki/lessons/rework-log.md',
        title: '审批打回与返工教训台账',
        summary: `新增返工教训（${run.workflowSlug} → ${targetNodeId}）`,
        content: nextContent,
        tags: ['lessons', 'rework', 'L3'],
        sourceRunId: run.id,
        ...(gateNodeId ? { sourceNodeId: gateNodeId } : {}),
        logSummary: `沉淀审批打回教训至 wiki/lessons/rework-log.md`,
      });
    },
    writeWikiFromNode: async (ctx, input) => {
      let allowedWritePaths: string[] | undefined;
      if (input.teammateSlug) {
        const tm = await identityTeam.getTeammate(ctx, { slugOrId: input.teammateSlug }).catch(() => null);
        allowedWritePaths = tm?.wikiWritePaths;
      }
      const res = await knowledgeMemory.wikiWrite(ctx, {
        projectId: input.projectId,
        path: input.path,
        title: input.title,
        content: input.content,
        sourceRunId: input.sourceRunId,
        sourceNodeId: input.sourceNodeId,
        ...(input.teammateSlug ? { teammateSlug: input.teammateSlug } : {}),
        ...(allowedWritePaths ? { allowedWritePaths } : {}),
        logSummary: `SOP 节点 ${input.sourceNodeId} 自动写回 (${input.sourceRunId.slice(-6)})`,
      });
      return { path: res.page.path, version: res.page.version };
    },
    collectGateEvidence: async (ctx, input) => {
      let gitDiff = '';
      let changedFiles: string[] = [];
      let gitBranch: string | undefined;
      try {
        const diffRes = await workspaceNode.getWorktreeDiff(ctx, { path: input.workingDir, maxFileBytes: 48 * 1024 });
        changedFiles = diffRes.files.map((f) => `${f.status}: ${f.path}`);
        gitDiff = diffRes.files
          .map((f) => f.patch ?? `--- ${f.path} (${f.status}, ${f.bytes}B)`)
          .join('\n')
          .slice(0, 24_000);
        gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: input.workingDir,
          encoding: 'utf8',
          windowsHide: true,
        }).trim();
      } catch {
        // Non-git workingDir
      }
      const wikiChanges: Array<{ path: string; title: string; version: number; summary: string; diffPreview?: string }> =
        [];
      if (input.projectId) {
        const revs = await knowledgeMemory
          .listWikiRevisionsForRun(ctx, { projectId: input.projectId, runId: input.runId })
          .catch(() => []);
        for (const rev of revs.slice(-8)) {
          let diffPreview: string | undefined;
          if (rev.version > 1) {
            const d = await knowledgeMemory
              .wikiDiff(ctx, {
                projectId: input.projectId,
                path: rev.path,
                fromVersion: rev.version - 1,
                toVersion: rev.version,
              })
              .catch(() => null);
            if (d) diffPreview = d.unifiedText.slice(0, 4000);
          } else {
            diffPreview = rev.content.slice(0, 1500);
          }
          wikiChanges.push({
            path: rev.path,
            title: rev.title,
            version: rev.version,
            summary: rev.commitMessage || rev.summary,
            ...(diffPreview ? { diffPreview } : {}),
          });
        }
      }
      return {
        runId: input.runId,
        nodeId: input.nodeId,
        workingDir: input.workingDir,
        ...(gitBranch ? { gitBranch } : {}),
        gitDiff,
        changedFiles,
        previewUrls: input.previewUrls,
        previewAssetUris: input.previewAssetUris,
        wikiChanges,
        ...(input.childRunId ? { childRunId: input.childRunId } : {}),
        collectedAtMs: Date.now(),
      };
    },
    ...(cuaSandbox
      ? {
          runCuaAction: async (ctx, input) => {
            const targetUrl = input.url ?? getSandboxOrigin() ?? getBaseUrl();
            const res = await cuaSandbox.runAcceptanceCheck(ctx, {
              url: targetUrl,
              runId: input.runId,
              nodeId: input.nodeId,
              prompt: input.prompt,
              ...(input.steps ? { steps: input.steps } : {}),
              ...(input.checks ? { checks: input.checks } : {}),
              ...(input.captureScreenshot !== undefined ? { includeScreenshot: input.captureScreenshot } : {}),
            });
            const previewAssetUris: string[] = [];
            const screenshots: string[] = [];
            for (let i = 0; i < res.screenshots.length; i++) {
              const shot = res.screenshots[i]!;
              const ext = shot.mimeType === 'image/jpeg' ? 'jpg' : 'png';
              if (input.projectId) {
                try {
                  const stored = await knowledgeMemory.assetPut(ctx, {
                    projectId: input.projectId,
                    name: `cua-${input.nodeId}-${i + 1}.${ext}`,
                    kind: 'image',
                    mimeType: shot.mimeType,
                    dataBase64: shot.dataBase64,
                    sourceRunId: input.runId,
                    sourceNodeId: input.nodeId,
                    tags: ['cua', 'acceptance-screenshot'],
                  });
                  previewAssetUris.push(stored.uri);
                  screenshots.push(stored.uri);
                  continue;
                } catch {
                  // Fallback to data URL below
                }
              }
              screenshots.push(`data:${shot.mimeType};base64,${shot.dataBase64}`);
            }
            return {
              status: res.passed ? 'passed' : 'failed',
              passed: res.passed,
              checks: res.checks,
              failedChecks: res.failedChecks,
              screenshots,
              previewAssetUris,
              report: res.report,
              extractedData: res.extractedData,
            };
          },
        }
      : {}),
  };
}
