import { z } from 'zod';

export const AppSurfaceSchema = z.enum(['sidebar', 'chat-card', 'standalone-url']);
export type AppSurface = z.infer<typeof AppSurfaceSchema>;

export const AppStorageScopeSchema = z.enum(['per-user', 'per-workspace']);
export type AppStorageScope = z.infer<typeof AppStorageScopeSchema>;

export const ExternalShareWriteModeSchema = z.enum(['none', 'append-only', 'read-write']);
export type ExternalShareWriteMode = z.infer<typeof ExternalShareWriteModeSchema>;

export const AiModelTierSchema = z.enum(['fast', 'standard', 'expert', 'reasoning']);
export type AiModelTier = z.infer<typeof AiModelTierSchema>;

export const AppCapabilitiesSchema = z.object({
  kvStorage: z
    .object({
      scope: AppStorageScopeSchema,
      maxMb: z.number().positive(),
    })
    .optional(),
  records: z
    .object({
      collections: z.array(z.string().min(1)),
      scope: AppStorageScopeSchema,
      externalShareWriteMode: ExternalShareWriteModeSchema.default('none'),
      maxMb: z.number().positive(),
    })
    .optional(),
  files: z
    .object({
      scope: AppStorageScopeSchema,
      maxFileMb: z.number().positive(),
      maxTotalMb: z.number().positive(),
    })
    .optional(),
  knowledgeBase: z
    .object({
      mode: z.enum(['none', 'dedicated', 'mounted']),
      maxMb: z.number().nonnegative().default(0),
      allowRuntimeUpload: z.boolean().default(false),
      mountedReadonlyKbSlugs: z.array(z.string().min(1)).default([]),
    })
    .optional(),
  aiCompletion: z
    .object({
      allowedTiers: z.array(AiModelTierSchema),
    })
    .optional(),
  workflows: z.array(z.string().min(1)).default([]),
  mcpTools: z.array(z.string().min(1)).default([]),
  networkDomains: z.array(z.string().min(1)).default([]),
});
export type AppCapabilities = z.infer<typeof AppCapabilitiesSchema>;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export const RakkoAppManifestSchema = z.object({
  manifestVersion: z.literal(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid app slug'),
  name: z.string().min(1),
  version: z.string().regex(SEMVER_RE, 'Must be valid SemVer'),
  description: z.string().optional(),
  entry: z.string().min(1),
  icon: z.string().min(1).optional(),
  surfaces: z.array(AppSurfaceSchema).min(1),
  minHostVersion: z.string().regex(SEMVER_RE).optional(),
  capabilities: AppCapabilitiesSchema.default({}),
});
export type RakkoAppManifest = z.infer<typeof RakkoAppManifestSchema>;

export const AppChannelSchema = z.enum(['draft', 'beta', 'stable']);
export type AppChannel = z.infer<typeof AppChannelSchema>;

export const AppStatusSchema = z.enum(['active', 'unlisted', 'suspended']);
export type AppStatus = z.infer<typeof AppStatusSchema>;

export const AppVisibilitySchema = z.enum(['personal', 'workspace', 'org']);
export type AppVisibility = z.infer<typeof AppVisibilitySchema>;

export const AppApprovalStatusSchema = z.enum(['draft', 'pending_review', 'approved', 'rejected']);
export type AppApprovalStatus = z.infer<typeof AppApprovalStatusSchema>;

export const ShareAccessPolicySchema = z.enum(['public', 'workspace_members', 'passcode']);
export type ShareAccessPolicy = z.infer<typeof ShareAccessPolicySchema>;

/** Whitelist of static file extensions permitted inside a .rakko bundle (APP-01). */
export const APP_ALLOWED_STATIC_MIMES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

export interface AppChannelPointers {
  draft?: string;
  beta?: string;
  stable?: string;
}

export interface HostedAppSummary {
  id: string;
  orgId: string;
  workspaceId: string;
  slug: string;
  name: string;
  description?: string;
  visibility: AppVisibility;
  channels: AppChannelPointers;
  status: AppStatus;
  ownerUserId: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface HostedAppReleaseSummary {
  id: string;
  appId: string;
  version: string;
  packageSha256: string;
  gitCommitSha?: string;
  manifest: RakkoAppManifest;
  capabilities: AppCapabilities;
  changelog?: string;
  approvalStatus: AppApprovalStatus;
  approvedBy?: string;
  artifactUri: string;
  sizeBytes: number;
  createdBy: string;
  createdAtMs: number;
}

export interface HostedAppInstallSummary {
  id: string;
  workspaceId: string;
  userId: string;
  appId: string;
  appSlug?: string;
  appName?: string;
  installedVersion: string;
  channelFollow: AppChannel;
  approvedCapabilities: AppCapabilities;
  pinnedToSidebar: boolean;
  installedAtMs: number;
  updatedAtMs: number;
}

export interface HostedAppShareLinkSummary {
  id: string;
  appId: string;
  targetKind: 'version' | 'channel';
  targetValue: string;
  accessPolicy: ShareAccessPolicy;
  expiresAtMs?: number;
  quotaMicros: number;
  spentMicros: number;
  rateLimitRpm: number;
  allowVisitorByok: boolean;
  revokedAtMs?: number;
  createdBy: string;
  createdAtMs: number;
}

export interface AppPreflightReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  manifest?: RakkoAppManifest;
  fileCount: number;
  totalBytes: number;
  escalations: Array<{ dimension: string; reason: string; added?: string[] }>;
  requiresReapproval: boolean;
}

export interface AppCapabilityTokenPayload {
  tokenId: string;
  appId: string;
  releaseId: string;
  orgId: string;
  workspaceId: string;
  userId?: string;
  shareLinkId?: string;
  visitorRef?: string;
  surface: AppSurface;
  approvedCapabilities: AppCapabilities;
  remainingQuotaMicros?: number;
  allowVisitorByok?: boolean;
  issuedAtMs: number;
  expiresAtMs: number;
}

export const APP_BRIDGE_PROTOCOL_VERSION = '2026-01-26';
export const APP_BRIDGE_EVENTS = {
  hello: 'rakko:hello',
  helloAck: 'rakko:hello_ack',
  themeChanged: 'rakko:theme_changed',
  resize: 'rakko:resize',
  rpcRequest: 'rakko:rpc_req',
  rpcResponse: 'rakko:rpc_res',
} as const;

export const GitProviderKindSchema = z.enum(['github', 'gitlab']);
export type GitProviderKind = z.infer<typeof GitProviderKindSchema>;

export const GitRepoVisibilitySchema = z.enum(['private', 'internal', 'public']);
export type GitRepoVisibility = z.infer<typeof GitRepoVisibilitySchema>;

export const AppTemplateKindSchema = z.enum(['web-page', 'ai-app']);
export type AppTemplateKind = z.infer<typeof AppTemplateKindSchema>;

export interface AppGitProviderSummary {
  id: string;
  workspaceId: string;
  kind: GitProviderKind;
  name: string;
  /** e.g. https://api.github.com or https://gitlab.com or https://gitlab.company.internal */
  apiBaseUrl: string;
  /** Web origin for clone/browse links (e.g. https://github.com or https://gitlab.company.internal) */
  webBaseUrl: string;
  /** Target GitHub org/user or GitLab group/user namespace */
  defaultNamespace: string;
  defaultVisibility: GitRepoVisibility;
  hasToken: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AppSpaceSummary {
  id: string;
  orgId: string;
  workspaceId: string;
  ownerUserId: string;
  slug: string;
  name: string;
  description?: string;
  gitProviderId?: string;
  gitNamespace?: string;
  defaultRepoVisibility: GitRepoVisibility;
  autoSyncDefault: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export type AppGitSyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

export interface AppGitBindingSummary {
  id: string;
  appId: string;
  spaceId: string;
  providerId?: string;
  providerKind?: GitProviderKind;
  repoFullName: string;
  repoWebUrl: string;
  repoCloneUrl: string;
  localDir: string;
  draftBranch: string;
  defaultBranch: string;
  autoSync: boolean;
  syncStatus: AppGitSyncStatus;
  lastCommitSha?: string;
  lastTag?: string;
  lastSyncAtMs?: number;
  lastError?: string;
  createdAtMs: number;
  updatedAtMs: number;
}
