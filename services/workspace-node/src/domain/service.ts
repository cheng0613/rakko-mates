import crypto from 'node:crypto';
import path from 'node:path';
import { ID_PREFIXES, RakkoError, createPrefixedId, type RequestContext } from '@rakko/contracts';
import type { ServiceRegistry } from '@rakko/service-kit';
import { WorkspaceNodeRepository, type WorktreeRecord } from '../db/repository.js';
import {
  createGitWorktree,
  getGitWorktreeDiff,
  mergeGitWorktree,
  removeGitWorktree,
  resolveMainRepoRoot,
  type MergeWorktreeResult,
  type WorktreeDiffResult,
} from '../git-worktree.js';
import { PtyManager, type PtySessionInfo } from '../pty-manager.js';

export interface WorkspaceNodeServiceDeps {
  repository: WorkspaceNodeRepository;
  worktreesRoot: string;
  localNodeId?: string;
  ptyManager?: PtyManager;
}

export interface CreateWorktreeInput {
  reqId?: string;
  repoRoot: string;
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
  createWorktree(ctx: RequestContext, input: CreateWorktreeInput): Promise<WorktreeRecord>;
  listWorktrees(ctx: RequestContext): Promise<WorktreeRecord[]>;
  getWorktreeDiff(ctx: RequestContext, input: { worktreeId?: string; path?: string; maxFileBytes?: number }): Promise<WorktreeDiffResult>;
  mergeWorktree(
    ctx: RequestContext,
    input: { worktreeId: string; targetBranch: string; strategy?: 'merge' | 'squash' | 'cherry_pick' },
  ): Promise<MergeWorktreeResult>;
  removeWorktree(ctx: RequestContext, input: { worktreeId: string; deleteBranch?: boolean }): Promise<{ removed: boolean }>;
  openPty(ctx: RequestContext, input: { cwd: string; worktreeId?: string }): Promise<PtySessionInfo>;
  close(): Promise<void>;
}

export function createWorkspaceNodeService(deps: WorkspaceNodeServiceDeps): WorkspaceNodeService {
  const { repository, worktreesRoot } = deps;
  const ptyManager = deps.ptyManager ?? new PtyManager();
  const localNodeId = deps.localNodeId ?? createPrefixedId(ID_PREFIXES.node);

  return {
    repository,
    ptyManager,
    localNodeId,

    async listNodes() {
      return [{ nodeId: localNodeId, kind: 'local', ownership: 'personal', status: 'online' }];
    },

    async createWorktree(ctx, input) {
      const reqId = input.reqId ?? ctx.idempotencyKey;
      if (reqId) {
        const existing = repository.findWorktreeByReqId(reqId);
        if (existing) return existing;
      }

      const mainRoot = resolveMainRepoRoot(input.repoRoot);
      const repoHash = crypto.createHash('sha256').update(mainRoot).digest('hex').slice(0, 8);
      const teamShort = (input.teamShortId ?? 'solo').replace(/[^a-zA-Z0-9_-]/g, '');
      const label = (input.workerLabel ?? 'dev').replace(/[^a-zA-Z0-9_-]/g, '');
      const suffix = crypto.randomBytes(2).toString('hex');
      const branch = input.branch ?? `rakko/${teamShort}/${label}-${suffix}`;
      const wtPath = path.join(worktreesRoot, repoHash, teamShort, `${label}-${suffix}`);

      const created = createGitWorktree({
        repoRoot: mainRoot,
        worktreePath: wtPath,
        branch,
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      });

      return repository.insertWorktree({
        ...(reqId ? { reqId } : {}),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        nodeId: localNodeId,
        repoRoot: mainRoot,
        branch: created.branch,
        baseCommitSha: created.baseCommitSha,
        path: created.worktreePath,
        status: 'active',
      });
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

    async mergeWorktree(_ctx, input) {
      const rec = repository.getWorktree(input.worktreeId);
      if (!rec) throw new RakkoError('NOT_FOUND', `Worktree "${input.worktreeId}" not found`);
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
      // Close any PTY handles bound to this worktree BEFORE removing directory (WN-04).
      await ptyManager.closeByWorktree(rec.id);
      const res = await removeGitWorktree({
        repoRoot: rec.repoRoot,
        worktreePath: rec.path,
        branch: rec.branch,
        ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
      });
      repository.updateWorktreeStatus(rec.id, 'removed');
      return res;
    },

    async openPty(_ctx, input) {
      return ptyManager.open(input);
    },

    async close() {
      await ptyManager.closeAll();
      repository.close();
    },
  };
}

export function registerWorkspaceNodeEndpoints(registry: ServiceRegistry, service: WorkspaceNodeService): void {
  registry.register('workspace-node', 'listNodes', (ctx) => service.listNodes(ctx));
  registry.register('workspace-node', 'createWorktree', (ctx, i) =>
    service.createWorktree(ctx, i as CreateWorktreeInput),
  );
  registry.register('workspace-node', 'listWorktrees', (ctx) => service.listWorktrees(ctx));
  registry.register('workspace-node', 'getWorktreeDiff', (ctx, i) =>
    service.getWorktreeDiff(ctx, i as { worktreeId?: string; path?: string; maxFileBytes?: number }),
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
  registry.register('workspace-node', 'openPty', (ctx, i) =>
    service.openPty(ctx, i as { cwd: string; worktreeId?: string }),
  );
}
