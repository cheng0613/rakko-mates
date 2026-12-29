import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ID_PREFIXES,
  RakkoError,
  SidebarTagColorSchema,
  createPrefixedId,
  type ProjectDeploymentTarget,
  type ProjectPreferredMode,
  type ProjectSourceKind,
  type RequestContext,
  type SidebarTagColor,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
} from '@rakko/contracts';
import type { ServiceRegistry } from '@rakko/service-kit';
import { WorkspaceNodeRepository, type ProjectRecord, type WorktreeRecord } from '../db/repository.js';
import {
  createGitWorkspaceSnapshot,
  createGitWorktree,
  getGitWorktreeDiff,
  listWorkspaceDirectory,
  mergeGitWorktree,
  probeGitRepo,
  readWorkspaceFilePreview,
  removeGitWorktree,
  resolveMainRepoRoot,
  restoreGitWorkspaceSnapshot,
  revertGitFile,
  searchWorkspaceFiles,
  type DirectoryEntry,
  type MergeWorktreeResult,
  type WorktreeDiffResult,
} from '../git-worktree.js';
import { PtyManager, type PtySessionInfo } from '../pty-manager.js';
import {
  createSelfContainedSandboxClone,
  ensureGitRepoCloned,
  fetchSandboxBranchToRepo,
  isIsolatedSandboxDriver,
  listWorkspaceDriverCapabilities,
  normalizeGitRepoUrl,
  resolveGitRepoCachePath,
  startDockerSandboxContainer,
  stopDockerSandboxContainer,
} from '../workspace-driver.js';

export interface WorkspaceNodeServiceDeps {
  repository: WorkspaceNodeRepository;
  worktreesRoot: string;
  piRuntimeRootResolver?: () => string | null;
  localNodeId?: string;
  ptyManager?: PtyManager;
}

export interface RegisterProjectInput {
  sourceKind?: ProjectSourceKind;
  rootPath?: string;
  repoUrl?: string;
  gitProviderId?: string;
  defaultBranch?: string;
  defaultDriver?: WorkspaceDriverKind;
  preferredMode?: ProjectPreferredMode;
  defaultWorkflowSlug?: string;
  deploymentTarget?: ProjectDeploymentTarget;
  nodeId?: string;
  name?: string;
  cloneNow?: boolean;
}

export interface UpdateProjectInput {
  projectId: string;
  name?: string;
  repoUrl?: string | null;
  defaultDriver?: WorkspaceDriverKind;
  preferredMode?: ProjectPreferredMode | null;
  defaultWorkflowSlug?: string | null;
  deploymentTarget?: ProjectDeploymentTarget;
  defaultBranch?: string | null;
  isPinned?: boolean;
  archivedAtMs?: number | null;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor | null;
}

export interface PrepareWorkspaceRunInput {
  projectId?: string;
  workingDir?: string;
  repoUrl?: string;
  driver?: WorkspaceDriverKind;
  useWorktree?: boolean;
  branch?: string;
  baseRef?: string;
  workerLabel?: string;
  teamShortId?: string;
}

export interface PreparedWorkspaceRun {
  workingDir: string;
  nodeId: string;
  driver: WorkspaceDriverKind;
  isolated: boolean;
  worktreeId?: string;
  branch?: string;
  containerId?: string;
  containerAgentDir?: string;
}

export interface CreateWorktreeInput {
  reqId?: string;
  repoRoot: string;
  driver?: WorkspaceDriverKind;
  teamShortId?: string;
  workerLabel?: string;
  branch?: string;
  baseRef?: string;
}

export interface WorkspaceNodeService {
  readonly repository: WorkspaceNodeRepository;
  readonly ptyManager: PtyManager;
  readonly localNodeId: string;
  listNodes(ctx: RequestContext): Promise<Array<{ nodeId: string; kind: 'local'; ownership: 'personal'; status: 'online' }>>;
  getDriverCapabilities(ctx: RequestContext, input?: { forceRefresh?: boolean }): Promise<WorkspaceDriverCapability[]>;
  listProjects(ctx: RequestContext): Promise<ProjectRecord[]>;
  registerProject(ctx: RequestContext, input: RegisterProjectInput): Promise<ProjectRecord>;
  updateProject(ctx: RequestContext, input: UpdateProjectInput): Promise<ProjectRecord>;
  removeProject(ctx: RequestContext, input: { projectId: string }): Promise<{ removed: boolean }>;
  prepareWorkspaceRun(ctx: RequestContext, input: PrepareWorkspaceRunInput): Promise<PreparedWorkspaceRun>;
  listDirectory(
    ctx: RequestContext,
    input: { rootDir: string; relSubdir?: string; maxEntries?: number },
  ): Promise<{ rootDir: string; currentDir: string; entries: DirectoryEntry[] }>;
  searchFiles(ctx: RequestContext, input: { rootDir: string; query?: string; limit?: number }): Promise<string[]>;
  readFilePreview(
    ctx: RequestContext,
    input: { rootDir: string; relPath: string; maxBytes?: number },
  ): Promise<{ path: string; content: string; truncated: boolean; bytes: number }>;
  createWorktree(ctx: RequestContext, input: CreateWorktreeInput): Promise<WorktreeRecord>;
  getWorktree(ctx: RequestContext, input: { worktreeId: string }): Promise<WorktreeRecord | null>;
  listWorktrees(ctx: RequestContext): Promise<WorktreeRecord[]>;
  getWorktreeDiff(ctx: RequestContext, input: { worktreeId?: string; path?: string; maxFileBytes?: number }): Promise<WorktreeDiffResult>;
  revertFile(ctx: RequestContext, input: { worktreeId?: string; path?: string; relPath: string }): Promise<{ reverted: boolean; action: 'checkout' | 'deleted' }>;
  mergeWorktree(
    ctx: RequestContext,
    input: { worktreeId: string; targetBranch: string; strategy?: 'merge' | 'squash' | 'cherry_pick' },
  ): Promise<MergeWorktreeResult>;
  removeWorktree(ctx: RequestContext, input: { worktreeId: string; deleteBranch?: boolean }): Promise<{ removed: boolean }>;
  createWorkspaceSnapshot(ctx: RequestContext, input: { path: string }): Promise<{ isGit: boolean; gitRef?: string }>;
  restoreWorkspaceSnapshot(
    ctx: RequestContext,
    input: { path: string; gitRef: string },
  ): Promise<{ restored: boolean; removedFiles: number }>;
  openPty(ctx: RequestContext, input: { cwd: string; worktreeId?: string; cols?: number; rows?: number }): Promise<PtySessionInfo>;
  close(): Promise<void>;
}

export function createWorkspaceNodeService(deps: WorkspaceNodeServiceDeps): WorkspaceNodeService {
  const { repository, worktreesRoot, piRuntimeRootResolver } = deps;
  const ptyManager = deps.ptyManager ?? new PtyManager();
  const localNodeId = deps.localNodeId ?? createPrefixedId(ID_PREFIXES.node);
  const ephemeralContainers = new Set<string>();

  const service: WorkspaceNodeService = {
    repository,
    ptyManager,
    localNodeId,

    async listNodes() {
      return [{ nodeId: localNodeId, kind: 'local', ownership: 'personal', status: 'online' }];
    },

    async getDriverCapabilities(_ctx, input) {
      return listWorkspaceDriverCapabilities(Boolean(input?.forceRefresh));
    },

    async listProjects(ctx) {
      return repository.listProjects(ctx.workspaceId);
    },

    async registerProject(ctx, input) {
      const sourceKind: ProjectSourceKind =
        input.sourceKind ?? (input.repoUrl?.trim() && !input.rootPath?.trim() ? 'git_repo' : 'local_dir');
      const nodeId = input.nodeId ?? localNodeId;
      const deploymentTarget: ProjectDeploymentTarget = input.deploymentTarget ?? 'local';

      if (sourceKind === 'git_repo') {
        const repoUrl = normalizeGitRepoUrl(input.repoUrl ?? '');
        const cacheDir = input.rootPath?.trim()
          ? path.resolve(input.rootPath.trim()).replaceAll('\\', '/')
          : resolveGitRepoCachePath(worktreesRoot, repoUrl);
        let defaultBranch = input.defaultBranch?.trim() || 'main';
        if (input.cloneNow) {
          const cloned = ensureGitRepoCloned({
            repoUrl,
            cacheDir,
            ...(input.defaultBranch?.trim() ? { branch: input.defaultBranch.trim() } : {}),
          });
          defaultBranch = cloned.defaultBranch;
        }
        const inferredName =
          repoUrl
            .replace(/\.git$/i, '')
            .split(/[\\/]/)
            .filter(Boolean)
            .pop() || 'git-project';
        return repository.upsertProject({
          workspaceId: ctx.workspaceId,
          name: input.name?.trim() || inferredName,
          sourceKind: 'git_repo',
          nodeId,
          rootPath: cacheDir,
          repoUrl,
          ...(input.gitProviderId ? { gitProviderId: input.gitProviderId } : {}),
          defaultDriver: input.defaultDriver ?? 'local_worktree',
          ...(input.preferredMode ? { preferredMode: input.preferredMode } : {}),
          ...(input.defaultWorkflowSlug ? { defaultWorkflowSlug: input.defaultWorkflowSlug } : {}),
          deploymentTarget,
          isGit: true,
          defaultBranch,
        });
      }

      if (!input.rootPath?.trim()) {
        throw new RakkoError('INVALID_PARAMS', 'Local project requires rootPath');
      }
      const absRoot = path.resolve(input.rootPath);
      const probe = probeGitRepo(absRoot);
      const name = input.name?.trim() || path.basename(absRoot) || absRoot;
      const optionalRepoUrl = input.repoUrl?.trim() ? normalizeGitRepoUrl(input.repoUrl.trim()) : undefined;
      const defaultBranch = input.defaultBranch?.trim() || probe.defaultBranch;
      return repository.upsertProject({
        workspaceId: ctx.workspaceId,
        name,
        sourceKind: 'local_dir',
        nodeId,
        rootPath: absRoot.replaceAll('\\', '/'),
        ...(optionalRepoUrl ? { repoUrl: optionalRepoUrl } : {}),
        ...(input.gitProviderId ? { gitProviderId: input.gitProviderId } : {}),
        defaultDriver: input.defaultDriver ?? 'local_worktree',
        ...(input.preferredMode ? { preferredMode: input.preferredMode } : {}),
        ...(input.defaultWorkflowSlug ? { defaultWorkflowSlug: input.defaultWorkflowSlug } : {}),
        deploymentTarget,
        isGit: probe.isGit || Boolean(optionalRepoUrl),
        ...(defaultBranch ? { defaultBranch } : {}),
      });
    },

    async updateProject(ctx, input) {
      let validatedTag: SidebarTagColor | null | undefined;
      if (input.tagColor !== undefined) {
        if (input.tagColor === null) {
          validatedTag = null;
        } else {
          const parsed = SidebarTagColorSchema.safeParse(input.tagColor);
          if (!parsed.success) {
            throw new RakkoError('INVALID_PARAMS', `Invalid tagColor "${String(input.tagColor)}"`, {
              traceId: ctx.traceId,
            });
          }
          validatedTag = parsed.data;
        }
      }
      const nextName = input.name !== undefined ? input.name.trim() : undefined;
      if (input.name !== undefined && !nextName) {
        throw new RakkoError('INVALID_PARAMS', 'Project name cannot be empty', { traceId: ctx.traceId });
      }
      const updated = repository.updateProject(ctx.workspaceId, input.projectId, {
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(input.repoUrl !== undefined ? { repoUrl: input.repoUrl } : {}),
        ...(input.defaultDriver !== undefined ? { defaultDriver: input.defaultDriver } : {}),
        ...(input.preferredMode !== undefined ? { preferredMode: input.preferredMode } : {}),
        ...(input.defaultWorkflowSlug !== undefined ? { defaultWorkflowSlug: input.defaultWorkflowSlug } : {}),
        ...(input.deploymentTarget !== undefined ? { deploymentTarget: input.deploymentTarget } : {}),
        ...(input.defaultBranch !== undefined ? { defaultBranch: input.defaultBranch } : {}),
        ...(input.isPinned !== undefined ? { isPinned: input.isPinned } : {}),
        ...(input.archivedAtMs !== undefined ? { archivedAtMs: input.archivedAtMs } : {}),
        ...(input.isUnread !== undefined ? { isUnread: input.isUnread } : {}),
        ...(input.isMuted !== undefined ? { isMuted: input.isMuted } : {}),
        ...(validatedTag !== undefined ? { tagColor: validatedTag } : {}),
      });
      if (!updated) {
        throw new RakkoError('NOT_FOUND', `Project "${input.projectId}" not found`, { traceId: ctx.traceId });
      }
      return updated;
    },

    async removeProject(ctx, input) {
      return { removed: repository.removeProject(ctx.workspaceId, input.projectId) };
    },

    async prepareWorkspaceRun(ctx, input) {
      const project = input.projectId ? repository.getProject(ctx.workspaceId, input.projectId) : undefined;
      const driver: WorkspaceDriverKind = input.driver ?? project?.defaultDriver ?? 'local_worktree';

      if (driver === 'cloud_runner' || driver === 'ssh') {
        throw new RakkoError(
          'NODE_OFFLINE',
          `Workspace driver "${driver}" requires an active Stage D remote node. Switch to local_worktree or docker_sandbox.`,
        );
      }

      const repoUrl = input.repoUrl ?? project?.repoUrl;
      let baseDir = input.workingDir?.trim() || project?.rootPath || '.';

      // Materialize cloud Git repo into local cache on demand before running or branching worktree
      if (repoUrl && (project?.sourceKind === 'git_repo' || input.repoUrl)) {
        const cacheDir = project?.rootPath || resolveGitRepoCachePath(worktreesRoot, normalizeGitRepoUrl(repoUrl));
        const resolvedBranch = input.baseRef ?? project?.defaultBranch;
        const ensured = ensureGitRepoCloned({
          repoUrl,
          cacheDir,
          ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        });
        baseDir = ensured.cacheDir;
      }

      const wantsIsolation = Boolean(input.useWorktree) || driver === 'docker_sandbox' || Boolean(repoUrl);
      if (!wantsIsolation) {
        return {
          workingDir: path.resolve(baseDir).replaceAll('\\', '/'),
          nodeId: project?.nodeId ?? localNodeId,
          driver: 'local_worktree',
          isolated: false,
        };
      }

      const absBase = path.resolve(baseDir);
      const isGitRepo = fs.existsSync(absBase) && probeGitRepo(absBase).isGit;
      let worktree: WorktreeRecord | undefined;
      if (isGitRepo) {
        worktree = await service.createWorktree(ctx, {
          repoRoot: absBase,
          driver,
          ...(input.teamShortId ? { teamShortId: input.teamShortId } : {}),
          ...(input.workerLabel ? { workerLabel: input.workerLabel } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        });
      }

      const effectiveHostDir = worktree?.path ?? absBase.replaceAll('\\', '/');
      let containerId = worktree?.containerId;
      let containerAgentDir = worktree?.containerAgentDir;
      if (driver === 'docker_sandbox' && !containerId) {
        const dirHash = crypto.createHash('sha256').update(effectiveHostDir).digest('hex').slice(0, 8);
        containerAgentDir = path
          .join(worktreesRoot, 'agent-homes', `${dirHash}-${crypto.randomBytes(3).toString('hex')}`)
          .replaceAll('\\', '/');
        const piRoot = piRuntimeRootResolver?.() ?? undefined;
        const started = startDockerSandboxContainer({
          hostWorktreePath: effectiveHostDir,
          hostAgentDirPath: containerAgentDir,
          ...(piRoot ? { hostPiRuntimeRoot: piRoot } : {}),
          label: input.workerLabel ?? 'session',
          orgId: ctx.orgId,
          workspaceId: ctx.workspaceId,
        });
        containerId = started.containerId;
        ephemeralContainers.add(containerId);
      }

      return {
        workingDir: effectiveHostDir,
        nodeId: worktree?.nodeId ?? project?.nodeId ?? localNodeId,
        driver,
        isolated: isIsolatedSandboxDriver(driver, Boolean(worktree)),
        ...(worktree ? { worktreeId: worktree.id, branch: worktree.branch } : {}),
        ...(containerId ? { containerId } : {}),
        ...(containerAgentDir ? { containerAgentDir } : {}),
      };
    },

    async listDirectory(_ctx, input) {
      return listWorkspaceDirectory(input.rootDir, input.relSubdir ?? '', input.maxEntries ?? 200);
    },

    async searchFiles(_ctx, input) {
      return searchWorkspaceFiles(input.rootDir, input.query ?? '', input.limit ?? 30);
    },

    async readFilePreview(_ctx, input) {
      return readWorkspaceFilePreview(input.rootDir, input.relPath, input.maxBytes ?? 64 * 1024);
    },

    async createWorktree(ctx, input) {
      const reqId = input.reqId ?? ctx.idempotencyKey;
      if (reqId) {
        const existing = repository.findWorktreeByReqId(reqId);
        if (existing) return existing;
      }

      const driver: WorkspaceDriverKind = input.driver ?? 'local_worktree';
      const mainRoot = resolveMainRepoRoot(input.repoRoot);
      const repoHash = crypto.createHash('sha256').update(mainRoot).digest('hex').slice(0, 8);
      const teamShort = (input.teamShortId ?? 'solo').replace(/[^a-zA-Z0-9_-]/g, '');
      const label = (input.workerLabel ?? 'dev').replace(/[^a-zA-Z0-9_-]/g, '');
      const suffix = crypto.randomBytes(2).toString('hex');
      const branch = input.branch ?? `rakko/${teamShort}/${label}-${suffix}`;
      const wtPath = path.join(worktreesRoot, driver === 'docker_sandbox' ? 'sandboxes' : '', repoHash, teamShort, `${label}-${suffix}`);

      // Docker sandboxes use a self-contained Git clone (no Windows-absolute .gitdir pointer) so git works natively inside Linux containers.
      const created =
        driver === 'docker_sandbox'
          ? createSelfContainedSandboxClone({
              repoRoot: mainRoot,
              sandboxPath: wtPath,
              branch,
              ...(input.baseRef ? { baseRef: input.baseRef } : {}),
            })
          : createGitWorktree({
              repoRoot: mainRoot,
              worktreePath: wtPath,
              branch,
              ...(input.baseRef ? { baseRef: input.baseRef } : {}),
            });

      let containerId: string | undefined;
      let containerAgentDir: string | undefined;
      if (driver === 'docker_sandbox') {
        containerAgentDir = path
          .join(worktreesRoot, 'agent-homes', `${repoHash}-${teamShort}-${label}-${suffix}`)
          .replaceAll('\\', '/');
        const piRoot = piRuntimeRootResolver?.() ?? undefined;
        try {
          containerId = startDockerSandboxContainer({
            hostWorktreePath: created.worktreePath,
            hostAgentDirPath: containerAgentDir,
            ...(piRoot ? { hostPiRuntimeRoot: piRoot } : {}),
            label: `${teamShort}-${label}`,
            orgId: ctx.orgId,
            workspaceId: ctx.workspaceId,
          }).containerId;
          ephemeralContainers.add(containerId);
        } catch (err) {
          // Compensate cleanly: remove freshly cloned sandbox if Docker startup fails
          fs.rmSync(created.worktreePath, { recursive: true, force: true });
          fs.rmSync(containerAgentDir, { recursive: true, force: true });
          throw err;
        }
      }

      return repository.insertWorktree({
        ...(reqId ? { reqId } : {}),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        nodeId: localNodeId,
        driver,
        ...(containerId ? { containerId } : {}),
        ...(containerAgentDir ? { containerAgentDir } : {}),
        repoRoot: mainRoot,
        branch: created.branch,
        baseCommitSha: created.baseCommitSha,
        path: created.worktreePath,
        status: 'active',
      });
    },

    async getWorktree(_ctx, input) {
      return repository.getWorktree(input.worktreeId) ?? null;
    },

    async listWorktrees(ctx) {
      return repository.listWorktrees(ctx.workspaceId);
    },

    async getWorktreeDiff(_ctx, input) {
      if (input.worktreeId) {
        const rec = repository.getWorktree(input.worktreeId);
        if (!rec) throw new RakkoError('NOT_FOUND', `Worktree "${input.worktreeId}" not found`);
        return getGitWorktreeDiff(rec.path, input.maxFileBytes);
      }
      if (!input.path) throw new RakkoError('INVALID_PARAMS', 'Either worktreeId or path is required');
      return getGitWorktreeDiff(input.path, input.maxFileBytes);
    },

    async revertFile(_ctx, input) {
      let dir = input.path;
      if (input.worktreeId) {
        const rec = repository.getWorktree(input.worktreeId);
        if (!rec) throw new RakkoError('NOT_FOUND', `Worktree "${input.worktreeId}" not found`);
        dir = rec.path;
      }
      if (!dir) throw new RakkoError('INVALID_PARAMS', 'Either worktreeId or path is required');
      return revertGitFile(dir, input.relPath);
    },

    async mergeWorktree(_ctx, input) {
      const rec = repository.getWorktree(input.worktreeId);
      if (!rec) throw new RakkoError('NOT_FOUND', `Worktree "${input.worktreeId}" not found`);
      if (rec.driver === 'docker_sandbox') {
        fetchSandboxBranchToRepo({ repoRoot: rec.repoRoot, sandboxPath: rec.path, branch: rec.branch });
      }
      const res = mergeGitWorktree({
        repoRoot: rec.repoRoot,
        sourceBranch: rec.branch,
        targetBranch: input.targetBranch,
        ...(input.strategy ? { strategy: input.strategy } : {}),
      });
      if (res.merged) repository.updateWorktreeStatus(rec.id, 'merged');
      return res;
    },

    async removeWorktree(_ctx, input) {
      const rec = repository.getWorktree(input.worktreeId);
      if (!rec) return { removed: true };
      // Stop any bound Docker container and close PTY handles BEFORE removing directory (WN-04).
      if (rec.containerId) {
        stopDockerSandboxContainer(rec.containerId);
        ephemeralContainers.delete(rec.containerId);
      }
      await ptyManager.closeByWorktree(rec.id);
      const res =
        rec.driver === 'docker_sandbox'
          ? (() => {
              fs.rmSync(rec.path, { recursive: true, force: true });
              return { removed: true };
            })()
          : await removeGitWorktree({
              repoRoot: rec.repoRoot,
              worktreePath: rec.path,
              branch: rec.branch,
              ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
            });
      if (rec.containerAgentDir) {
        fs.rmSync(rec.containerAgentDir, { recursive: true, force: true });
      }
      repository.updateWorktreeStatus(rec.id, 'removed');
      return res;
    },

    async openPty(_ctx, input) {
      return ptyManager.open(input);
    },

    async createWorkspaceSnapshot(_ctx, input) {
      return createGitWorkspaceSnapshot(input.path);
    },

    async restoreWorkspaceSnapshot(_ctx, input) {
      return restoreGitWorkspaceSnapshot(input.path, input.gitRef);
    },

    async close() {
      for (const cid of ephemeralContainers) {
        stopDockerSandboxContainer(cid);
      }
      ephemeralContainers.clear();
      await ptyManager.closeAll();
      repository.close();
    },
  };

  return service;
}

export function registerWorkspaceNodeEndpoints(registry: ServiceRegistry, service: WorkspaceNodeService): void {
  registry.register('workspace-node', 'listNodes', (ctx) => service.listNodes(ctx));
  registry.register('workspace-node', 'getDriverCapabilities', (ctx, i) =>
    service.getDriverCapabilities(ctx, i as { forceRefresh?: boolean } | undefined),
  );
  registry.register('workspace-node', 'listProjects', (ctx) => service.listProjects(ctx));
  registry.register('workspace-node', 'registerProject', (ctx, i) =>
    service.registerProject(ctx, i as RegisterProjectInput),
  );
  registry.register('workspace-node', 'updateProject', (ctx, i) =>
    service.updateProject(ctx, i as UpdateProjectInput),
  );
  registry.register('workspace-node', 'removeProject', (ctx, i) =>
    service.removeProject(ctx, i as { projectId: string }),
  );
  registry.register('workspace-node', 'prepareWorkspaceRun', (ctx, i) =>
    service.prepareWorkspaceRun(ctx, i as PrepareWorkspaceRunInput),
  );
  registry.register('workspace-node', 'listDirectory', (ctx, i) =>
    service.listDirectory(ctx, i as { rootDir: string; relSubdir?: string; maxEntries?: number }),
  );
  registry.register('workspace-node', 'searchFiles', (ctx, i) =>
    service.searchFiles(ctx, i as { rootDir: string; query?: string; limit?: number }),
  );
  registry.register('workspace-node', 'readFilePreview', (ctx, i) =>
    service.readFilePreview(ctx, i as { rootDir: string; relPath: string; maxBytes?: number }),
  );
  registry.register('workspace-node', 'createWorktree', (ctx, i) =>
    service.createWorktree(ctx, i as CreateWorktreeInput),
  );
  registry.register('workspace-node', 'getWorktree', (ctx, i) =>
    service.getWorktree(ctx, i as { worktreeId: string }),
  );
  registry.register('workspace-node', 'listWorktrees', (ctx) => service.listWorktrees(ctx));
  registry.register('workspace-node', 'getWorktreeDiff', (ctx, i) =>
    service.getWorktreeDiff(ctx, i as { worktreeId?: string; path?: string; maxFileBytes?: number }),
  );
  registry.register('workspace-node', 'revertFile', (ctx, i) =>
    service.revertFile(ctx, i as { worktreeId?: string; path?: string; relPath: string }),
  );
  registry.register('workspace-node', 'mergeWorktree', (ctx, i) =>
    service.mergeWorktree(
      ctx,
      i as { worktreeId: string; targetBranch: string; strategy?: 'merge' | 'squash' | 'cherry_pick' },
    ),
  );
  registry.register('workspace-node', 'removeWorktree', (ctx, i) =>
    service.removeWorktree(ctx, i as { worktreeId: string; deleteBranch?: boolean }),
  );
  registry.register('workspace-node', 'createWorkspaceSnapshot', (ctx, i) =>
    service.createWorkspaceSnapshot(ctx, i as { path: string }),
  );
  registry.register('workspace-node', 'restoreWorkspaceSnapshot', (ctx, i) =>
    service.restoreWorkspaceSnapshot(ctx, i as { path: string; gitRef: string }),
  );
  registry.register('workspace-node', 'openPty', (ctx, i) =>
    service.openPty(ctx, i as { cwd: string; worktreeId?: string; cols?: number; rows?: number }),
  );
}
