import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ID_PREFIXES,
  RakkoError,
  SidebarTagColorSchema,
  StorageCacheTargetSchema,
  UpdateWorkspaceStorageSettingsInputSchema,
  WorktreeCreationPolicySchema,
  createPrefixedId,
  type ClearStorageCacheResult,
  type ExportTaskMarkdownResult,
  type GitWorkspaceInspection,
  type ProjectDeploymentTarget,
  type ProjectPreferredMode,
  type ProjectSourceKind,
  type RequestContext,
  type SidebarTagColor,
  type StorageCacheTarget,
  type UpdateWorkspaceStorageSettingsInput,
  type WorkspaceDriverCapability,
  type WorkspaceDriverKind,
  type WorkspaceStorageOverview,
  type WorktreeCreationPolicy,
  type WorktreeLocationMode,
  type WorktreePolicyState,
} from '@rakko/contracts';
import type { ServiceRegistry } from '@rakko/service-kit';
import { WorkspaceNodeRepository, type ProjectRecord, type WorktreeRecord } from '../db/repository.js';
import {
  assertSafeGitRef,
  createGitWorkspaceSnapshot,
  createGitWorktree,
  ensureGitInfoExclude,
  fetchGitRemote,
  generateReadableWorktreeSlug,
  getGitWorktreeDiff,
  initLocalGitRepo,
  inspectGitWorkspace,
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
  dataDir?: string;
  defaultProjectsDir?: string;
  piRuntimeRootResolver?: () => string | null;
  localNodeId?: string;
  ptyManager?: PtyManager;
}

export interface RegisterProjectInput {
  sourceKind?: ProjectSourceKind;
  rootPath?: string;
  parentDir?: string;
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
  shallow?: boolean;
  createUnderDefaultRoot?: boolean;
  autoGitInit?: boolean;
  isMuted?: boolean;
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
  worktreePolicyOverride?: WorktreeCreationPolicy | null;
  defaultBaseRef?: string | null;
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
  getStorageOverview(ctx: RequestContext): Promise<WorkspaceStorageOverview>;
  ensureDefaultStorageDirs(ctx: RequestContext): Promise<void>;
  updateStorageSettings(ctx: RequestContext, input: UpdateWorkspaceStorageSettingsInput): Promise<WorkspaceStorageOverview>;
  clearStorageCache(ctx: RequestContext, input: { target: StorageCacheTarget }): Promise<ClearStorageCacheResult>;
  allocateTaskWorkspace(ctx: RequestContext, input?: { titleHint?: string }): Promise<{ workingDir: string; isolated: true }>;
  allocateTeammateWorkspace(
    ctx: RequestContext,
    input: { teammateSlug: string },
  ): Promise<{ workingDir: string; isolated: true }>;
  exportTaskMarkdown(
    ctx: RequestContext,
    input: { filename: string; content: string },
  ): Promise<ExportTaskMarkdownResult>;
  listProjects(ctx: RequestContext): Promise<ProjectRecord[]>;
  registerProject(ctx: RequestContext, input: RegisterProjectInput): Promise<ProjectRecord>;
  updateProject(ctx: RequestContext, input: UpdateProjectInput): Promise<ProjectRecord>;
  removeProject(ctx: RequestContext, input: { projectId: string }): Promise<{ removed: boolean }>;
  prepareWorkspaceRun(ctx: RequestContext, input: PrepareWorkspaceRunInput): Promise<PreparedWorkspaceRun>;
  inspectGitWorkspace(
    ctx: RequestContext,
    input: { projectId?: string; workingDir?: string },
  ): Promise<GitWorkspaceInspection>;
  fetchGitRemote(
    ctx: RequestContext,
    input: { projectId?: string; workingDir?: string },
  ): Promise<{ ok: boolean; error?: string; inspection: GitWorkspaceInspection }>;
  getWorktreePolicy(ctx: RequestContext, input?: { projectId?: string }): Promise<WorktreePolicyState>;
  setWorktreePolicy(
    ctx: RequestContext,
    input: {
      globalDefault?: WorktreeCreationPolicy;
      projectId?: string;
      projectOverride?: WorktreeCreationPolicy | null;
      defaultBaseRef?: string | null;
    },
  ): Promise<WorktreePolicyState>;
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

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrChildPath(candidate: string, base: string): boolean {
  const c = normalizeComparePath(candidate);
  const b = normalizeComparePath(base);
  return c === b || c.startsWith(`${b}/`);
}

function assertNotProtectedHostDir(candidatePath: string, appDataDir: string | undefined, traceId?: string): void {
  if (!appDataDir) return;
  const absCand = path.resolve(candidatePath);
  const absData = path.resolve(appDataDir);
  if (isSameOrChildPath(absCand, absData)) {
    throw new RakkoError(
      'FORBIDDEN',
      `不能将应用数据目录或其子目录（"${absData}"）用作项目工作区`,
      ...(traceId ? [{ traceId }] : []),
    );
  }
  if (isSameOrChildPath(absData, absCand)) {
    throw new RakkoError(
      'FORBIDDEN',
      `不能选择包含应用数据目录的上级目录（"${absCand}"，例如用户主目录或磁盘根目录）作为项目工作区`,
      ...(traceId ? [{ traceId }] : []),
    );
  }
}

function slugifyFolderName(raw: string | undefined, fallbackPrefix = 'project'): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || `${fallbackPrefix}-${crypto.randomBytes(3).toString('hex')}`;
}

function allocateUniqueSubdirPath(parentDir: string, baseSlug: string): string {
  fs.mkdirSync(parentDir, { recursive: true });
  let candidate = path.join(parentDir, baseSlug);
  let idx = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(parentDir, `${baseSlug}-${idx}`);
    idx += 1;
  }
  return candidate;
}

function allocateUniqueSubdir(parentDir: string, baseSlug: string): string {
  const candidate = allocateUniqueSubdirPath(parentDir, baseSlug);
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

function computeDirectoryBytes(rootDir: string, maxDepth = 5): number {
  if (!fs.existsSync(rootDir)) return 0;
  let total = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Ignore transient locks
        }
      }
    }
  };
  walk(rootDir, 0);
  return total;
}

const DB_ALERT_THRESHOLD_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

interface StoredWorkspaceStoragePrefs {
  defaultProjectsDir?: string;
  tasksScratchDir?: string;
  teammatesWorkspaceDir?: string;
  taskExportDir?: string | null;
  autoArchiveAfterDays?: number;
  worktreeLocationMode?: WorktreeLocationMode;
  autoGitInitNewProjects?: boolean;
}

function allocateNonOverwritingFilePath(dir: string, rawFilename: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const baseOnly = path.basename(rawFilename.trim() || 'session.md').replace(/[\\/:*?"<>|]+/g, '-');
  const ext = path.extname(baseOnly) || '.md';
  const stem = (ext ? baseOnly.slice(0, -ext.length) : baseOnly).replace(/^\.+$/, '') || 'session';
  let candidate = path.join(dir, `${stem}${ext}`);
  let idx = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}-${idx}${ext}`);
    idx += 1;
  }
  return candidate;
}

export function createWorkspaceNodeService(deps: WorkspaceNodeServiceDeps): WorkspaceNodeService {
  const { repository, worktreesRoot, piRuntimeRootResolver } = deps;
  const appDataDir = deps.dataDir ? path.resolve(deps.dataDir) : path.dirname(path.resolve(worktreesRoot));
  // Cindy-aligned defaults: new projects land on the user's Desktop (visible, recommended);
  // dialogue / teammate workspaces are app-managed under <appData>/owners/<workspaceId>/{dialogues,bots}.
  const resolveDefaultProjectsDir = (): string => {
    if (deps.defaultProjectsDir) return path.resolve(deps.defaultProjectsDir);
    const desktop = path.join(os.homedir(), 'Desktop');
    try {
      if (fs.statSync(desktop).isDirectory()) return desktop;
    } catch {
      // No Desktop folder (headless / Linux server) -> dedicated visible fallback
    }
    return path.join(os.homedir(), 'RakkoProjects');
  };
  const fallbackProjectsDir = resolveDefaultProjectsDir();
  const ownerDir = (workspaceId: string): string =>
    path.join(appDataDir, 'owners', workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  const cacheRootDir = path.join(appDataDir, 'cache');
  const cacheDirMap: Record<StorageCacheTarget, string> = {
    image_cache: path.join(cacheRootDir, 'images'),
    attachment_cache: path.join(cacheRootDir, 'attachments'),
    remote_image_cache: path.join(cacheRootDir, 'remote-images'),
  };
  const ptyManager = deps.ptyManager ?? new PtyManager();
  const localNodeId = deps.localNodeId ?? createPrefixedId(ID_PREFIXES.node);
  const ephemeralContainers = new Set<string>();

  const readStorageSettings = (workspaceId: string): {
    defaultProjectsDir: string;
    tasksScratchDir: string;
    teammatesWorkspaceDir: string;
    taskExportDir: string | null;
    isDefaultProjectsDirDefault: boolean;
    isTasksScratchDirDefault: boolean;
    isTeammatesWorkspaceDirDefault: boolean;
    autoArchiveAfterDays: number;
    worktreeLocationMode: WorktreeLocationMode;
    autoGitInitNewProjects: boolean;
  } => {
    const saved = repository.getSetting<StoredWorkspaceStoragePrefs>(workspaceId, 'storage_prefs') ?? {};
    const hasCustomProjects = Boolean(saved.defaultProjectsDir?.trim());
    const defaultProjectsDir = path
      .resolve(hasCustomProjects ? saved.defaultProjectsDir!.trim() : fallbackProjectsDir)
      .replaceAll('\\', '/');
    const hasCustomTasks = Boolean(saved.tasksScratchDir?.trim());
    const tasksScratchDir = path
      .resolve(hasCustomTasks ? saved.tasksScratchDir!.trim() : path.join(ownerDir(workspaceId), 'dialogues'))
      .replaceAll('\\', '/');
    const hasCustomTeammates = Boolean(saved.teammatesWorkspaceDir?.trim());
    const teammatesWorkspaceDir = path
      .resolve(hasCustomTeammates ? saved.teammatesWorkspaceDir!.trim() : path.join(ownerDir(workspaceId), 'bots'))
      .replaceAll('\\', '/');
    const taskExportDir = saved.taskExportDir?.trim()
      ? path.resolve(saved.taskExportDir.trim()).replaceAll('\\', '/')
      : null;
    const autoArchiveAfterDays =
      typeof saved.autoArchiveAfterDays === 'number' &&
      Number.isInteger(saved.autoArchiveAfterDays) &&
      saved.autoArchiveAfterDays >= 0 &&
      saved.autoArchiveAfterDays <= 365
        ? saved.autoArchiveAfterDays
        : 0;
    const worktreeLocationMode: WorktreeLocationMode =
      saved.worktreeLocationMode === 'app_data' ? 'app_data' : 'project_local';
    const autoGitInitNewProjects = saved.autoGitInitNewProjects !== false;
    return {
      defaultProjectsDir,
      tasksScratchDir,
      teammatesWorkspaceDir,
      taskExportDir,
      isDefaultProjectsDirDefault: !hasCustomProjects,
      isTasksScratchDirDefault: !hasCustomTasks,
      isTeammatesWorkspaceDirDefault: !hasCustomTeammates,
      autoArchiveAfterDays,
      worktreeLocationMode,
      autoGitInitNewProjects,
    };
  };

  const buildStorageOverview = (workspaceId: string): WorkspaceStorageOverview => {
    const settings = readStorageSettings(workspaceId);
    const dbFiles = [
      path.join(appDataDir, 'solo.sqlite'),
      path.join(appDataDir, 'solo.sqlite-wal'),
      path.join(appDataDir, 'solo.sqlite-shm'),
    ];
    let dbBytes = 0;
    for (const f of dbFiles) {
      if (fs.existsSync(f)) {
        try {
          dbBytes += fs.statSync(f).size;
        } catch {
          // Ignore
        }
      }
    }
    const assetsBytes = computeDirectoryBytes(path.join(appDataDir, 'project-assets'));
    const imageCacheBytes = computeDirectoryBytes(cacheDirMap.image_cache);
    const attachmentCacheBytes = computeDirectoryBytes(cacheDirMap.attachment_cache);
    const remoteImageCacheBytes = computeDirectoryBytes(cacheDirMap.remote_image_cache);
    const worktreesBytes = computeDirectoryBytes(worktreesRoot);
    const runtimesBytes = computeDirectoryBytes(path.join(appDataDir, 'runtimes'));
    const totalBytes = dbBytes + assetsBytes + imageCacheBytes + attachmentCacheBytes + remoteImageCacheBytes;
    return {
      defaultProjectsDir: settings.defaultProjectsDir,
      tasksScratchDir: settings.tasksScratchDir,
      teammatesWorkspaceDir: settings.teammatesWorkspaceDir,
      taskExportDir: settings.taskExportDir,
      isDefaultProjectsDirDefault: settings.isDefaultProjectsDirDefault,
      isTasksScratchDirDefault: settings.isTasksScratchDirDefault,
      isTeammatesWorkspaceDirDefault: settings.isTeammatesWorkspaceDirDefault,
      appDataDir: appDataDir.replaceAll('\\', '/'),
      cacheDirs: {
        imageCacheDir: cacheDirMap.image_cache.replaceAll('\\', '/'),
        attachmentCacheDir: cacheDirMap.attachment_cache.replaceAll('\\', '/'),
        remoteImageCacheDir: cacheDirMap.remote_image_cache.replaceAll('\\', '/'),
      },
      dbAlertThresholdBytes: DB_ALERT_THRESHOLD_BYTES,
      autoArchiveAfterDays: settings.autoArchiveAfterDays,
      worktreeLocationMode: settings.worktreeLocationMode,
      autoGitInitNewProjects: settings.autoGitInitNewProjects,
      usage: {
        dbBytes,
        assetsBytes,
        imageCacheBytes,
        attachmentCacheBytes,
        remoteImageCacheBytes,
        worktreesBytes,
        runtimesBytes,
        totalBytes,
      },
    };
  };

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

    async getStorageOverview(ctx) {
      return buildStorageOverview(ctx.workspaceId);
    },

    async ensureDefaultStorageDirs(ctx) {
      const settings = readStorageSettings(ctx.workspaceId);
      for (const dir of [settings.defaultProjectsDir, settings.tasksScratchDir, settings.teammatesWorkspaceDir]) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          // Read-only / unavailable volume: leave to explicit allocation errors
        }
      }
    },

    async updateStorageSettings(ctx, rawInput) {
      const input = UpdateWorkspaceStorageSettingsInputSchema.parse(rawInput);
      const current = repository.getSetting<StoredWorkspaceStoragePrefs>(ctx.workspaceId, 'storage_prefs') ?? {};
      const next: StoredWorkspaceStoragePrefs = { ...current };
      if (input.defaultProjectsDir !== undefined) {
        if (input.defaultProjectsDir === null) {
          delete next.defaultProjectsDir;
        } else {
          const absDir = path.resolve(input.defaultProjectsDir.trim());
          assertNotProtectedHostDir(absDir, deps.dataDir, ctx.traceId);
          fs.mkdirSync(absDir, { recursive: true });
          next.defaultProjectsDir = absDir.replaceAll('\\', '/');
        }
      }
      if (input.tasksScratchDir !== undefined) {
        if (input.tasksScratchDir === null) {
          delete next.tasksScratchDir;
        } else {
          const absDir = path.resolve(input.tasksScratchDir.trim());
          assertNotProtectedHostDir(absDir, deps.dataDir, ctx.traceId);
          fs.mkdirSync(absDir, { recursive: true });
          next.tasksScratchDir = absDir.replaceAll('\\', '/');
        }
      }
      if (input.teammatesWorkspaceDir !== undefined) {
        if (input.teammatesWorkspaceDir === null) {
          delete next.teammatesWorkspaceDir;
        } else {
          const absDir = path.resolve(input.teammatesWorkspaceDir.trim());
          assertNotProtectedHostDir(absDir, deps.dataDir, ctx.traceId);
          fs.mkdirSync(absDir, { recursive: true });
          next.teammatesWorkspaceDir = absDir.replaceAll('\\', '/');
        }
      }
      if (input.taskExportDir !== undefined) {
        if (input.taskExportDir === null) {
          next.taskExportDir = null;
        } else {
          const absDir = path.resolve(input.taskExportDir.trim());
          assertNotProtectedHostDir(absDir, deps.dataDir, ctx.traceId);
          fs.mkdirSync(absDir, { recursive: true });
          next.taskExportDir = absDir.replaceAll('\\', '/');
        }
      }
      if (input.autoArchiveAfterDays !== undefined) {
        next.autoArchiveAfterDays = input.autoArchiveAfterDays;
      }
      if (input.worktreeLocationMode !== undefined) {
        next.worktreeLocationMode = input.worktreeLocationMode;
      }
      if (input.autoGitInitNewProjects !== undefined) {
        next.autoGitInitNewProjects = input.autoGitInitNewProjects;
      }
      repository.setSetting(ctx.workspaceId, 'storage_prefs', next);
      return buildStorageOverview(ctx.workspaceId);
    },

    async clearStorageCache(ctx, rawInput) {
      const target = StorageCacheTargetSchema.parse(rawInput.target);
      const targetDir = cacheDirMap[target];
      // Strictly ensure targetDir stays inside appDataDir/cache/ before deleting anything.
      if (!isSameOrChildPath(targetDir, cacheRootDir)) {
        throw new RakkoError('FORBIDDEN', 'Invalid cache target path', { traceId: ctx.traceId });
      }
      const beforeBytes = computeDirectoryBytes(targetDir);
      let removedEntries = 0;
      if (fs.existsSync(targetDir)) {
        for (const ent of fs.readdirSync(targetDir, { withFileTypes: true })) {
          const full = path.join(targetDir, ent.name);
          try {
            fs.rmSync(full, { recursive: true, force: true });
            removedEntries += 1;
          } catch {
            // Skip locked transient files
          }
        }
      }
      const afterBytes = computeDirectoryBytes(targetDir);
      const freedBytes = Math.max(0, beforeBytes - afterBytes);
      return {
        target,
        freedBytes,
        removedEntries,
        overview: buildStorageOverview(ctx.workspaceId),
      };
    },

    async allocateTaskWorkspace(ctx, input) {
      const settings = readStorageSettings(ctx.workspaceId);
      const slug = slugifyFolderName(input?.titleHint, 'task');
      const dir = allocateUniqueSubdir(settings.tasksScratchDir, `${slug}-${crypto.randomBytes(2).toString('hex')}`);
      return { workingDir: dir.replaceAll('\\', '/'), isolated: true };
    },

    async allocateTeammateWorkspace(ctx, input) {
      const settings = readStorageSettings(ctx.workspaceId);
      const slug = slugifyFolderName(input.teammateSlug, 'teammate');
      const dir = path.join(settings.teammatesWorkspaceDir, slug);
      fs.mkdirSync(dir, { recursive: true });
      return { workingDir: dir.replaceAll('\\', '/'), isolated: true };
    },

    async exportTaskMarkdown(ctx, input) {
      const settings = readStorageSettings(ctx.workspaceId);
      if (!settings.taskExportDir) {
        return { saved: false };
      }
      const destPath = allocateNonOverwritingFilePath(settings.taskExportDir, input.filename);
      const normalized = input.content.replace(/\r\n/g, '\n');
      fs.writeFileSync(destPath, normalized, 'utf8');
      return { saved: true, filePath: destPath.replaceAll('\\', '/') };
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
        const inferredName =
          repoUrl
            .replace(/\.git$/i, '')
            .split(/[\\/:]/)
            .filter(Boolean)
            .pop() || 'git-project';
        let cacheDir: string;
        if (input.rootPath?.trim()) {
          const absRoot = path.resolve(input.rootPath.trim());
          assertNotProtectedHostDir(absRoot, deps.dataDir, ctx.traceId);
          cacheDir = absRoot.replaceAll('\\', '/');
        } else if (input.parentDir?.trim()) {
          const absParent = path.resolve(input.parentDir.trim());
          assertNotProtectedHostDir(absParent, deps.dataDir, ctx.traceId);
          const folderSlug = slugifyFolderName(input.name?.trim() || inferredName, 'repo');
          cacheDir = allocateUniqueSubdirPath(absParent, folderSlug).replaceAll('\\', '/');
        } else {
          cacheDir = resolveGitRepoCachePath(worktreesRoot, repoUrl);
        }
        let defaultBranch = input.defaultBranch?.trim() || 'main';
        if (input.cloneNow) {
          const cloned = ensureGitRepoCloned({
            repoUrl,
            cacheDir,
            ...(input.defaultBranch?.trim() ? { branch: input.defaultBranch.trim() } : {}),
            ...(input.shallow ? { shallow: true } : {}),
          });
          defaultBranch = cloned.defaultBranch;
        }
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
          ...(input.isMuted !== undefined ? { isMuted: input.isMuted } : {}),
        });
      }

      const settings = readStorageSettings(ctx.workspaceId);
      const rawRoot = input.rootPath?.trim() ?? '';
      const shouldAutoCreate = input.createUnderDefaultRoot === true || !rawRoot || rawRoot === '.';
      let absRoot: string;
      let autoInitializedGit = false;
      if (shouldAutoCreate) {
        const folderSlug = slugifyFolderName(input.name, 'project');
        absRoot = allocateUniqueSubdir(settings.defaultProjectsDir, folderSlug);
        const wantGitInit = input.autoGitInit ?? settings.autoGitInitNewProjects;
        if (wantGitInit && !probeGitRepo(absRoot).isGit) {
          initLocalGitRepo(absRoot, input.name?.trim() || folderSlug);
          autoInitializedGit = true;
        }
      } else {
        absRoot = path.resolve(rawRoot);
        assertNotProtectedHostDir(absRoot, deps.dataDir, ctx.traceId);
        if (!fs.existsSync(absRoot)) {
          fs.mkdirSync(absRoot, { recursive: true });
        }
      }
      const probe = probeGitRepo(absRoot);
      const name = input.name?.trim() || path.basename(absRoot) || absRoot;
      const optionalRepoUrl = input.repoUrl?.trim() ? normalizeGitRepoUrl(input.repoUrl.trim()) : undefined;
      const defaultBranch = input.defaultBranch?.trim() || probe.defaultBranch || (autoInitializedGit ? 'main' : undefined);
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
        ...(input.isMuted !== undefined ? { isMuted: input.isMuted } : {}),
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
        ...(input.worktreePolicyOverride !== undefined ? { worktreePolicyOverride: input.worktreePolicyOverride } : {}),
        ...(input.defaultBaseRef !== undefined ? { defaultBaseRef: input.defaultBaseRef } : {}),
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

    async inspectGitWorkspace(ctx, input) {
      const project = input.projectId ? repository.getProject(ctx.workspaceId, input.projectId) : undefined;
      const targetDir = input.workingDir?.trim() || project?.rootPath || '';
      const managed = repository.listWorktrees(ctx.workspaceId).filter((w) => w.status === 'active');
      return inspectGitWorkspace(targetDir, managed);
    },

    async fetchGitRemote(ctx, input) {
      const project = input.projectId ? repository.getProject(ctx.workspaceId, input.projectId) : undefined;
      const targetDir = input.workingDir?.trim() || project?.rootPath || '';
      const managed = repository.listWorktrees(ctx.workspaceId).filter((w) => w.status === 'active');
      return fetchGitRemote(targetDir, managed);
    },

    async getWorktreePolicy(ctx, input) {
      const stored = repository.getSetting<{ globalDefault?: WorktreeCreationPolicy }>(ctx.workspaceId, 'worktree_policy');
      const parsedGlobal = WorktreeCreationPolicySchema.safeParse(stored?.globalDefault);
      const globalDefault: WorktreeCreationPolicy = parsedGlobal.success ? parsedGlobal.data : 'on_demand';
      const project = input?.projectId ? repository.getProject(ctx.workspaceId, input.projectId) : undefined;
      const projectOverride = project?.worktreePolicyOverride ?? null;
      return {
        globalDefault,
        projectOverride,
        effectivePolicy: projectOverride ?? globalDefault,
        defaultBaseRef: project?.defaultBaseRef ?? null,
      };
    },

    async setWorktreePolicy(ctx, input) {
      const stored = repository.getSetting<{ globalDefault?: WorktreeCreationPolicy }>(ctx.workspaceId, 'worktree_policy');
      const parsedPrev = WorktreeCreationPolicySchema.safeParse(stored?.globalDefault);
      let globalDefault: WorktreeCreationPolicy = parsedPrev.success ? parsedPrev.data : 'on_demand';
      if (input.globalDefault !== undefined) {
        globalDefault = WorktreeCreationPolicySchema.parse(input.globalDefault);
        repository.setSetting(ctx.workspaceId, 'worktree_policy', { globalDefault });
      }
      let projectOverride: WorktreeCreationPolicy | null = null;
      let defaultBaseRef: string | null = null;
      if (input.projectId) {
        const patch: {
          worktreePolicyOverride?: WorktreeCreationPolicy | null;
          defaultBaseRef?: string | null;
        } = {};
        if (input.projectOverride !== undefined) {
          patch.worktreePolicyOverride =
            input.projectOverride === null ? null : WorktreeCreationPolicySchema.parse(input.projectOverride);
        }
        if (input.defaultBaseRef !== undefined) {
          patch.defaultBaseRef = input.defaultBaseRef ? assertSafeGitRef(input.defaultBaseRef) : null;
        }
        const updated =
          Object.keys(patch).length > 0
            ? repository.updateProject(ctx.workspaceId, input.projectId, patch)
            : repository.getProject(ctx.workspaceId, input.projectId);
        if (!updated) {
          throw new RakkoError('NOT_FOUND', `Project "${input.projectId}" not found`, { traceId: ctx.traceId });
        }
        projectOverride = updated.worktreePolicyOverride ?? null;
        defaultBaseRef = updated.defaultBaseRef ?? null;
      }
      return {
        globalDefault,
        projectOverride,
        effectivePolicy: projectOverride ?? globalDefault,
        defaultBaseRef,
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
      const settings = readStorageSettings(ctx.workspaceId);
      const mainRoot = resolveMainRepoRoot(input.repoRoot);
      const repoHash = crypto.createHash('sha256').update(mainRoot).digest('hex').slice(0, 8);
      const teamShort = (input.teamShortId ?? 'solo').replace(/[^a-zA-Z0-9_-]/g, '');
      const readableSlug = generateReadableWorktreeSlug(input.workerLabel);
      const branch =
        input.branch ??
        (teamShort === 'solo' ? `rakko/${readableSlug}` : `rakko/${teamShort}/${readableSlug}`);

      let wtPath: string;
      if (driver === 'local_worktree' && settings.worktreeLocationMode === 'project_local') {
        ensureGitInfoExclude(mainRoot, '.rakko-worktrees/');
        wtPath = path.join(mainRoot, '.rakko-worktrees', readableSlug);
      } else {
        wtPath = path.join(worktreesRoot, driver === 'docker_sandbox' ? 'sandboxes' : '', repoHash, teamShort, readableSlug);
      }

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
          .join(worktreesRoot, 'agent-homes', `${repoHash}-${teamShort}-${readableSlug}`)
          .replaceAll('\\', '/');
        const piRoot = piRuntimeRootResolver?.() ?? undefined;
        try {
          containerId = startDockerSandboxContainer({
            hostWorktreePath: created.worktreePath,
            hostAgentDirPath: containerAgentDir,
            ...(piRoot ? { hostPiRuntimeRoot: piRoot } : {}),
            label: `${teamShort}-${readableSlug}`,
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
  registry.register('workspace-node', 'getStorageOverview', (ctx) => service.getStorageOverview(ctx));
  registry.register('workspace-node', 'updateStorageSettings', (ctx, i) =>
    service.updateStorageSettings(ctx, i as UpdateWorkspaceStorageSettingsInput),
  );
  registry.register('workspace-node', 'clearStorageCache', (ctx, i) =>
    service.clearStorageCache(ctx, i as { target: StorageCacheTarget }),
  );
  registry.register('workspace-node', 'allocateTaskWorkspace', (ctx, i) =>
    service.allocateTaskWorkspace(ctx, i as { titleHint?: string } | undefined),
  );
  registry.register('workspace-node', 'allocateTeammateWorkspace', (ctx, i) =>
    service.allocateTeammateWorkspace(ctx, i as { teammateSlug: string }),
  );
  registry.register('workspace-node', 'exportTaskMarkdown', (ctx, i) =>
    service.exportTaskMarkdown(ctx, i as { filename: string; content: string }),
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
  registry.register('workspace-node', 'inspectGitWorkspace', (ctx, i) =>
    service.inspectGitWorkspace(ctx, i as { projectId?: string; workingDir?: string }),
  );
  registry.register('workspace-node', 'fetchGitRemote', (ctx, i) =>
    service.fetchGitRemote(ctx, i as { projectId?: string; workingDir?: string }),
  );
  registry.register('workspace-node', 'getWorktreePolicy', (ctx, i) =>
    service.getWorktreePolicy(ctx, i as { projectId?: string } | undefined),
  );
  registry.register('workspace-node', 'setWorktreePolicy', (ctx, i) =>
    service.setWorktreePolicy(
      ctx,
      i as {
        globalDefault?: WorktreeCreationPolicy;
        projectId?: string;
        projectOverride?: WorktreeCreationPolicy | null;
        defaultBaseRef?: string | null;
      },
    ),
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
