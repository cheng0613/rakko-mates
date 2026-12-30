import { z } from 'zod';

/** Stage C (C1-01..C1-03): Native Desktop Shell, Secure Credential Vault & Dual-Mode Control Plane contracts. */

export const ControlPlaneKindSchema = z.enum(['local_solo', 'cloud_team']);
export type ControlPlaneKind = z.infer<typeof ControlPlaneKindSchema>;

export const LocalNodeShareModeSchema = z.enum(['personal', 'member_shared']);
export type LocalNodeShareMode = z.infer<typeof LocalNodeShareModeSchema>;

export const LocalNodeRegistrationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  shareMode: LocalNodeShareModeSchema.default('personal'),
  nodeName: z.string().min(1).max(64).default('My Desktop Node'),
  /** Guest sandbox isolation is mandatory whenever shareMode === 'member_shared' (Invariant #5). */
  requireGuestSandbox: z.boolean().default(true),
  registeredNodeId: z.string().optional(),
  lastRegisteredAtMs: z.number().int().optional(),
});
export type LocalNodeRegistrationConfig = z.infer<typeof LocalNodeRegistrationConfigSchema>;

export const ControlPlaneProfileSchema = z.object({
  id: z.string().min(1).max(64),
  kind: ControlPlaneKindSchema,
  name: z.string().min(1).max(80),
  wsUrl: z.string().min(1),
  httpBaseUrl: z.string().min(1),
  orgName: z.string().max(80).optional(),
  workspaceName: z.string().max(80).optional(),
  hasStoredCredential: z.boolean().default(false),
  nodeRegistration: LocalNodeRegistrationConfigSchema.optional(),
  lastConnectedAtMs: z.number().int().optional(),
});
export type ControlPlaneProfile = z.infer<typeof ControlPlaneProfileSchema>;

export const DesktopPreferencesSchema = z.object({
  openAtLogin: z.boolean().default(false),
  minimizeToTrayOnClose: z.boolean().default(true),
  notificationsEnabled: z.boolean().default(true),
  globalHotkey: z.string().max(64).default('Alt+Shift+R'),
  updateManifestUrl: z.string().max(512).default(''),
});
export type DesktopPreferences = z.infer<typeof DesktopPreferencesSchema>;

export const DesktopCredentialBackendSchema = z.enum([
  'dpapi',
  'keychain',
  'libsecret',
  'safe_storage',
  'fallback_aes',
]);
export type DesktopCredentialBackend = z.infer<typeof DesktopCredentialBackendSchema>;

export const DesktopRuntimeSlotInfoSchema = z.object({
  appVersion: z.string(),
  electronVersion: z.string(),
  nodeVersion: z.string(),
  nodeRuntimeMode: z.enum(['bundled_slot', 'electron_as_node', 'system_node']),
  piRuntimeDir: z.string(),
  piInstalled: z.boolean(),
  daemonPid: z.number().int().optional(),
  daemonPort: z.number().int().positive(),
  sandboxPort: z.number().int().positive(),
  daemonStatus: z.enum(['starting', 'running', 'stopped', 'error']),
  daemonError: z.string().optional(),
  credentialBackend: DesktopCredentialBackendSchema,
  platform: z.string(),
  arch: z.string(),
});
export type DesktopRuntimeSlotInfo = z.infer<typeof DesktopRuntimeSlotInfoSchema>;

export const DesktopDeepLinkTargetSchema = z.object({
  kind: z.enum(['inbox', 'session', 'workflow_run', 'settings', 'command_palette', 'new_task']),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  approvalId: z.string().optional(),
  section: z.string().optional(),
});
export type DesktopDeepLinkTarget = z.infer<typeof DesktopDeepLinkTargetSchema>;

export const DesktopNotificationPayloadSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(120),
  body: z.string().max(400),
  urgency: z.enum(['low', 'normal', 'critical']).default('normal'),
  target: DesktopDeepLinkTargetSchema.optional(),
});
export type DesktopNotificationPayload = z.infer<typeof DesktopNotificationPayloadSchema>;

export const DesktopUpdateStatusSchema = z.object({
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean(),
  releaseNotes: z.string().optional(),
  downloadUrl: z.string().optional(),
  checkedAtMs: z.number().int(),
  error: z.string().optional(),
});
export type DesktopUpdateStatus = z.infer<typeof DesktopUpdateStatusSchema>;

export const DesktopBootstrapSchema = z.object({
  isDesktop: z.literal(true),
  activeProfileId: z.string().min(1),
  activeProfile: ControlPlaneProfileSchema,
  /** Delivered strictly over isolated preload IPC into memory; never placed in URL query params. */
  activeToken: z.string(),
  profiles: z.array(ControlPlaneProfileSchema),
  preferences: DesktopPreferencesSchema,
  runtime: DesktopRuntimeSlotInfoSchema,
});
export type DesktopBootstrap = z.infer<typeof DesktopBootstrapSchema>;

/** Stage C2 / C2.1: Workspace directory, Cindy-aligned storage space & project-local Worktree policies. */
export const WorktreeLocationModeSchema = z.enum(['project_local', 'app_data']);
export type WorktreeLocationMode = z.infer<typeof WorktreeLocationModeSchema>;

export const StorageCacheTargetSchema = z.enum(['image_cache', 'attachment_cache', 'remote_image_cache']);
export type StorageCacheTarget = z.infer<typeof StorageCacheTargetSchema>;

export const WorkspaceStorageBreakdownSchema = z.object({
  dbBytes: z.number().int().nonnegative(),
  assetsBytes: z.number().int().nonnegative(),
  imageCacheBytes: z.number().int().nonnegative(),
  attachmentCacheBytes: z.number().int().nonnegative(),
  remoteImageCacheBytes: z.number().int().nonnegative(),
  worktreesBytes: z.number().int().nonnegative(),
  runtimesBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
export type WorkspaceStorageBreakdown = z.infer<typeof WorkspaceStorageBreakdownSchema>;

export const WorkspaceStorageCacheDirsSchema = z.object({
  imageCacheDir: z.string().min(1),
  attachmentCacheDir: z.string().min(1),
  remoteImageCacheDir: z.string().min(1),
});
export type WorkspaceStorageCacheDirs = z.infer<typeof WorkspaceStorageCacheDirsSchema>;

export const WorkspaceStorageOverviewSchema = z.object({
  defaultProjectsDir: z.string().min(1),
  tasksScratchDir: z.string().min(1),
  teammatesWorkspaceDir: z.string().min(1),
  taskExportDir: z.string().nullable(),
  isDefaultProjectsDirDefault: z.boolean(),
  isTasksScratchDirDefault: z.boolean(),
  isTeammatesWorkspaceDirDefault: z.boolean(),
  appDataDir: z.string().min(1),
  cacheDirs: WorkspaceStorageCacheDirsSchema,
  dbAlertThresholdBytes: z.number().int().positive(),
  autoArchiveAfterDays: z.number().int().min(0).max(365),
  worktreeLocationMode: WorktreeLocationModeSchema,
  autoGitInitNewProjects: z.boolean(),
  usage: WorkspaceStorageBreakdownSchema,
});
export type WorkspaceStorageOverview = z.infer<typeof WorkspaceStorageOverviewSchema>;

export const UpdateWorkspaceStorageSettingsInputSchema = z.object({
  defaultProjectsDir: z.string().trim().min(1).nullable().optional(),
  tasksScratchDir: z.string().trim().min(1).nullable().optional(),
  teammatesWorkspaceDir: z.string().trim().min(1).nullable().optional(),
  taskExportDir: z.string().trim().min(1).nullable().optional(),
  autoArchiveAfterDays: z.number().int().min(0).max(365).optional(),
  worktreeLocationMode: WorktreeLocationModeSchema.optional(),
  autoGitInitNewProjects: z.boolean().optional(),
});
export type UpdateWorkspaceStorageSettingsInput = z.infer<typeof UpdateWorkspaceStorageSettingsInputSchema>;

export const ClearStorageCacheResultSchema = z.object({
  target: StorageCacheTargetSchema,
  freedBytes: z.number().int().nonnegative(),
  removedEntries: z.number().int().nonnegative(),
  overview: WorkspaceStorageOverviewSchema,
});
export type ClearStorageCacheResult = z.infer<typeof ClearStorageCacheResultSchema>;

export const ExportTaskMarkdownResultSchema = z.object({
  saved: z.boolean(),
  filePath: z.string().optional(),
});
export type ExportTaskMarkdownResult = z.infer<typeof ExportTaskMarkdownResultSchema>;

export const DesktopRelocateDataDirResultSchema = z.object({
  ok: z.boolean(),
  previousDataDir: z.string(),
  newDataDir: z.string(),
  mode: z.enum(['migrate', 'switch']),
  bootstrap: DesktopBootstrapSchema.optional(),
  error: z.string().optional(),
});
export type DesktopRelocateDataDirResult = z.infer<typeof DesktopRelocateDataDirResultSchema>;
