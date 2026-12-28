import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  APP_ALLOWED_STATIC_MIMES,
  ID_PREFIXES,
  RakkoAppManifestSchema,
  RakkoError,
  createPrefixedId,
  type AiModelTier,
  type AppCapabilities,
  type AppCapabilityTokenPayload,
  type AppChannel,
  type AppPreflightReport,
  type AppSurface,
  type AppVisibility,
  type HostedAppInstallSummary,
  type HostedAppReleaseSummary,
  type HostedAppShareLinkSummary,
  type HostedAppSummary,
  type RequestContext,
  type ShareAccessPolicy,
} from '@rakko/contracts';
import type { EventBus, ServiceRegistry } from '@rakko/service-kit';
import { diffAppCapabilities } from '@rakko/state-machines';
import {
  assertAllowedDistMime,
  assertSafeBundlePath,
  collectLocalAppFiles,
  packDirectoryToRakko,
  packFilesToRakko,
  sha256Hex,
  unpackAndVerifyRakko,
  type BundleLimits,
  type PackedRakkoBundle,
} from '../bundle/rakko-zip.js';
import {
  AppHostingRepository,
  type AppFileEntry,
  type AppKvEntry,
  type AppRecordEntry,
} from '../db/repository.js';

export interface AppHostingServiceOptions {
  repository: AppHostingRepository;
  artifactsRoot: string;
  appDataRoot: string;
  tokenSecret?: string;
  eventBus?: EventBus;
  bundleLimits?: BundleLimits;
}

export interface ValidateManifestInput {
  sourceDir?: string;
  manifest?: unknown;
  files?: Record<string, string>;
  compareAppSlug?: string;
}

export interface PackReleaseInput {
  sourceDir?: string;
  manifest?: unknown;
  /** UTF-8 string or base64-encoded (`base64:...`) file map relative to dist/ */
  files?: Record<string, string>;
  channel?: AppChannel;
  changelog?: string;
  visibility?: AppVisibility;
  /** Allows in-place refresh ONLY when channel==='draft' and existing version is still draft. */
  devDraftReload?: boolean;
}

export interface ForgePackDraftInput extends PackReleaseInput {
  targetChannel?: string;
  autoApprove?: boolean;
}

export interface InstallAppInput {
  appId?: string;
  slug?: string;
  channel?: AppChannel;
  version?: string;
  pinnedToSidebar?: boolean;
}

export interface UpgradeInstallInput {
  installId: string;
  targetVersion?: string;
  approveEscalations?: boolean;
}

export interface CreateShareLinkInput {
  appId: string;
  targetKind: 'version' | 'channel';
  targetValue: string;
  accessPolicy: ShareAccessPolicy;
  passcode?: string;
  expiresAtMs?: number;
  quotaMicros?: number;
  rateLimitRpm?: number;
  allowVisitorByok?: boolean;
}

export interface VerifyShareAccessInput {
  shareToken: string;
  passcode?: string;
  authenticatedWorkspaceId?: string;
  authenticatedUserId?: string;
  visitorIp?: string;
}

export type KvOpInput =
  | { op: 'get'; appId: string; key: string; capabilities?: AppCapabilities; shareVisitorRef?: string }
  | { op: 'set'; appId: string; key: string; value: unknown; capabilities?: AppCapabilities; shareVisitorRef?: string }
  | { op: 'delete'; appId: string; key: string; capabilities?: AppCapabilities; shareVisitorRef?: string }
  | { op: 'list'; appId: string; prefix?: string; capabilities?: AppCapabilities; shareVisitorRef?: string };

export type RecordsOpInput =
  | {
      op: 'create';
      appId: string;
      collection: string;
      data: Record<string, unknown>;
      capabilities?: AppCapabilities;
      shareVisitorRef?: string;
    }
  | {
      op: 'query';
      appId: string;
      collection: string;
      where?: Record<string, unknown>;
      orderDir?: 'asc' | 'desc';
      limit?: number;
      offset?: number;
      capabilities?: AppCapabilities;
      shareVisitorRef?: string;
    }
  | {
      op: 'delete';
      appId: string;
      collection: string;
      recordId: string;
      capabilities?: AppCapabilities;
      shareVisitorRef?: string;
    };

export type FilesOpInput =
  | {
      op: 'upload';
      appId: string;
      filename: string;
      mimeType: string;
      contentBase64: string;
      ttlDays?: number;
      capabilities?: AppCapabilities;
      shareVisitorRef?: string;
    }
  | { op: 'get'; appId: string; fileId: string; capabilities?: AppCapabilities; shareVisitorRef?: string }
  | { op: 'list'; appId: string; capabilities?: AppCapabilities; shareVisitorRef?: string }
  | { op: 'delete'; appId: string; fileId: string; capabilities?: AppCapabilities; shareVisitorRef?: string };

export interface SandboxCspOptions {
  surface: AppSurface;
  approvedCapabilities: AppCapabilities;
  mainWorkbenchOrigin: string;
  appBridgeOrigin: string;
  allowInlineScript?: boolean;
}

export interface AppHostingService {
  readonly repository: AppHostingRepository;
  validateManifest(ctx: RequestContext, input: ValidateManifestInput): Promise<AppPreflightReport>;
  packRelease(
    ctx: RequestContext,
    input: PackReleaseInput,
  ): Promise<{ app: HostedAppSummary; release: HostedAppReleaseSummary }>;
  forgePackDraft(
    ctx: RequestContext,
    input: ForgePackDraftInput,
  ): Promise<{ app: HostedAppSummary; release: HostedAppReleaseSummary; preflight: AppPreflightReport }>;
  listApps(ctx: RequestContext): Promise<HostedAppSummary[]>;
  getApp(ctx: RequestContext, input: { appId?: string; slug?: string }): Promise<HostedAppSummary>;
  listReleases(ctx: RequestContext, input: { appId: string }): Promise<HostedAppReleaseSummary[]>;
  promoteChannel(
    ctx: RequestContext,
    input: { appId: string; version: string; channel: AppChannel },
  ): Promise<HostedAppSummary>;
  rollbackChannel(
    ctx: RequestContext,
    input: { appId: string; channel: AppChannel; targetVersion: string },
  ): Promise<HostedAppSummary>;
  approveRelease(
    ctx: RequestContext,
    input: { releaseId: string; status: 'approved' | 'rejected' },
  ): Promise<HostedAppReleaseSummary>;
  suspendApp(
    ctx: RequestContext,
    input: { appId: string; reason?: string },
  ): Promise<{ app: HostedAppSummary; revokedTokens: number }>;
  installApp(ctx: RequestContext, input: InstallAppInput): Promise<HostedAppInstallSummary>;
  listInstalls(ctx: RequestContext): Promise<HostedAppInstallSummary[]>;
  upgradeInstall(ctx: RequestContext, input: UpgradeInstallInput): Promise<HostedAppInstallSummary>;
  setInstallPinned(ctx: RequestContext, input: { installId: string; pinned: boolean }): Promise<HostedAppInstallSummary>;
  uninstallApp(ctx: RequestContext, input: { installId: string }): Promise<{ removed: boolean }>;
  createShareLink(
    ctx: RequestContext,
    input: CreateShareLinkInput,
  ): Promise<{ shareLink: HostedAppShareLinkSummary; shareToken: string }>;
  listShareLinks(ctx: RequestContext, input: { appId: string }): Promise<HostedAppShareLinkSummary[]>;
  revokeShareLink(ctx: RequestContext, input: { shareLinkId: string }): Promise<{ revoked: boolean }>;
  verifyShareAccess(input: VerifyShareAccessInput): Promise<{
    app: HostedAppSummary;
    release: HostedAppReleaseSummary;
    shareLink: HostedAppShareLinkSummary;
    capabilityToken: string;
    payload: AppCapabilityTokenPayload;
  }>;
  issueCapabilityToken(input: {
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
    ttlMs?: number;
  }): { token: string; payload: AppCapabilityTokenPayload };
  verifyCapabilityToken(token: string): AppCapabilityTokenPayload;
  assertAiTierAllowed(payload: AppCapabilityTokenPayload, tier: AiModelTier): void;
  assertWorkflowAllowed(payload: AppCapabilityTokenPayload, workflowSlug: string): void;
  assertMcpToolAllowed(payload: AppCapabilityTokenPayload, toolName: string): void;
  assertKbAllowed(payload: AppCapabilityTokenPayload, kbTarget: 'dedicated' | string): void;
  checkShareRateLimit(shareLinkId: string, visitorKey: string, rpmLimit: number): void;
  chargeShareAiSpend(shareLinkId: string, deltaMicros: number): { spentMicros: number; quotaMicros: number };
  kvOp(ctx: RequestContext, input: KvOpInput): Promise<unknown>;
  recordsOp(ctx: RequestContext, input: RecordsOpInput): Promise<unknown>;
  filesOp(ctx: RequestContext, input: FilesOpInput): Promise<unknown>;
  exportBundle(ctx: RequestContext, input: { releaseId: string }): Promise<{ filename: string; packageSha256: string; archiveBase64: string }>;
  importBundle(
    ctx: RequestContext,
    input: { archiveBase64: string; channel?: AppChannel; visibility?: AppVisibility },
  ): Promise<{ app: HostedAppSummary; release: HostedAppReleaseSummary; preflight: AppPreflightReport }>;
  buildSandboxCsp(opts: SandboxCspOptions): string;
  readReleaseAsset(input: {
    releaseId: string;
    relPath?: string;
    injectBridge?: boolean;
  }): { content: Buffer; mimeType: string; isEntryHtml: boolean };
  close(): Promise<void>;
}

const MB = 1024 * 1024;
const PASSCODE_FAIL_WINDOW_MS = 60_000;
const PASSCODE_MAX_FAILS_PER_MIN = 5;

function decodeFileMap(files: Record<string, string>): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const [rel, raw] of Object.entries(files)) {
    if (raw.startsWith('base64:')) {
      out.set(rel, Buffer.from(raw.slice('base64:'.length), 'base64'));
    } else {
      out.set(rel, Buffer.from(raw, 'utf8'));
    }
  }
  return out;
}

function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPasscode(passcode: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actual = crypto.scryptSync(passcode, salt!, 32);
  const expected = Buffer.from(expectedHex!, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sanitizeCspDomain(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s;,'"]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+(?::\d+)?$/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

/** Injects /_rakko/bridge.js right after <head> (or prepends if no <head>) without breaking existing scripts. */
export function injectBridgeScriptIntoHtml(html: string): string {
  const tag = '<script src="/_rakko/bridge.js"></script>';
  if (html.includes('/_rakko/bridge.js')) return html;
  const headMatch = html.match(/<head(\s[^>]*)?>/i);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}\n  ${tag}${html.slice(insertAt)}`;
  }
  return `${tag}\n${html}`;
}

export function createAppHostingService(opts: AppHostingServiceOptions): AppHostingService {
  const { repository, artifactsRoot, appDataRoot, eventBus, bundleLimits } = opts;
  fs.mkdirSync(artifactsRoot, { recursive: true });
  fs.mkdirSync(appDataRoot, { recursive: true });

  const tokenSecret = opts.tokenSecret ?? crypto.randomBytes(32).toString('hex');
  // In-memory active token registry for instant O(1) revocation on suspendApp (APP-08)
  const activeTokensById = new Map<string, AppCapabilityTokenPayload>();
  const passcodeFailures = new Map<string, number[]>();
  const shareRateBuckets = new Map<string, number[]>();

  const artifactPaths = (packageSha256: string) => {
    const dir = path.join(artifactsRoot, 'sha256', packageSha256.slice(0, 2), packageSha256);
    return {
      dir,
      archivePath: path.join(dir, 'bundle.rakko'),
      distDir: path.join(dir, 'dist'),
    };
  };

  const persistBundleToDisk = (packed: PackedRakkoBundle): string => {
    const { dir, archivePath, distDir } = artifactPaths(packed.packageSha256);
    fs.mkdirSync(distDir, { recursive: true });
    if (!fs.existsSync(archivePath)) {
      fs.writeFileSync(archivePath, packed.archiveBytes);
    }
    for (const [rel, buf] of packed.files.entries()) {
      const target = path.resolve(distDir, rel);
      if (!target.startsWith(path.resolve(distDir))) {
        throw new RakkoError('FORBIDDEN', `Extracted file "${rel}" escapes artifact directory`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
    }
    return `local://sha256/${packed.packageSha256.slice(0, 2)}/${packed.packageSha256}`;
  };

  const resolveScopeKey = (
    ctx: RequestContext,
    scope: 'per-user' | 'per-workspace',
    shareVisitorRef?: string,
  ): string => {
    if (scope === 'per-workspace') {
      return `ws:${ctx.orgId}:${ctx.workspaceId}`;
    }
    const subject = shareVisitorRef ? `visitor:${shareVisitorRef}` : `user:${ctx.actorUserId}`;
    return `usr:${ctx.orgId}:${ctx.workspaceId}:${subject}`;
  };

  const resolveApprovedCapabilities = (
    ctx: RequestContext,
    appId: string,
    override?: AppCapabilities,
  ): AppCapabilities => {
    if (override) return override;
    const install = repository.getInstallForUserApp(ctx.workspaceId, ctx.actorUserId, appId);
    if (!install) {
      throw new RakkoError('FORBIDDEN', `App "${appId}" is not installed or approved for this user`);
    }
    const app = repository.getAppById(appId);
    if (!app || app.status === 'suspended') {
      throw new RakkoError('FORBIDDEN', `App "${appId}" is suspended`);
    }
    return install.approvedCapabilities;
  };

  const publishEvent = async (
    ctx: RequestContext,
    topic: 'app.release.published' | 'app.suspended',
    aggregateId: string,
    payload: Record<string, unknown>,
  ) => {
    const eventId = createPrefixedId(ID_PREFIXES.sessionEvent);
    repository.appendOutbox(eventId, topic, payload);
    if (eventBus) {
      await eventBus.publish({
        eventId,
        topic,
        aggregateId,
        aggregateVersion: Date.now(),
        orgId: ctx.orgId,
        workspaceId: ctx.workspaceId,
        traceId: ctx.traceId,
        occurredAt: Date.now(),
        payload,
      } as never);
    }
  };

  const buildPreflight = (
    ctx: RequestContext,
    input: ValidateManifestInput,
  ): AppPreflightReport => {
    const errors: string[] = [];
    const warnings: string[] = [];
    let manifestRaw: unknown = input.manifest;
    let distFiles = new Map<string, Buffer>();
    let totalBytes = 0;

    try {
      if (input.sourceDir) {
        const collected = collectLocalAppFiles(input.sourceDir, bundleLimits);
        manifestRaw = collected.manifestRaw;
        distFiles = collected.distFiles;
        totalBytes = collected.totalBytes;
      } else if (input.files) {
        distFiles = decodeFileMap(input.files);
        for (const [rel, buf] of distFiles.entries()) {
          assertSafeBundlePath(rel);
          assertAllowedDistMime(rel);
          totalBytes += buf.byteLength;
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return {
        valid: false,
        errors,
        warnings,
        fileCount: distFiles.size,
        totalBytes,
        escalations: [],
        requiresReapproval: false,
      };
    }

    const parsed = RakkoAppManifestSchema.safeParse(manifestRaw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`${issue.path.join('.') || 'manifest'}: ${issue.message}`);
      }
      return {
        valid: false,
        errors,
        warnings,
        fileCount: distFiles.size,
        totalBytes,
        escalations: [],
        requiresReapproval: false,
      };
    }

    const manifest = parsed.data;
    try {
      const safeEntry = assertSafeBundlePath(manifest.entry);
      if (distFiles.size > 0 && !distFiles.has(safeEntry)) {
        errors.push(`Declared entry "${safeEntry}" not found in app files`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    if (manifest.capabilities.networkDomains.length > 0) {
      warnings.push(`Declares outbound network domains: ${manifest.capabilities.networkDomains.join(', ')}`);
    }

    // Compare against currently installed capabilities if app already exists
    let prevCaps: AppCapabilities | undefined;
    const slugToCheck = input.compareAppSlug ?? manifest.slug;
    const existingApp = repository.getAppBySlug(ctx.workspaceId, slugToCheck);
    if (existingApp) {
      const existingInstall = repository.getInstallForUserApp(ctx.workspaceId, ctx.actorUserId, existingApp.id);
      prevCaps = existingInstall?.approvedCapabilities;
    }
    const diff = diffAppCapabilities(prevCaps, manifest.capabilities);

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      manifest,
      fileCount: distFiles.size,
      totalBytes,
      escalations: diff.escalations,
      requiresReapproval: diff.requiresReapproval,
    };
  };

  const persistPackedRelease = async (
    ctx: RequestContext,
    packed: PackedRakkoBundle,
    optsRel: { channel: AppChannel; changelog?: string; visibility?: AppVisibility; overwriteDraft?: boolean },
  ) => {
    const app = repository.upsertApp({
      orgId: ctx.orgId,
      workspaceId: ctx.workspaceId,
      slug: packed.manifest.slug,
      name: packed.manifest.name,
      ...(packed.manifest.description ? { description: packed.manifest.description } : {}),
      ...(optsRel.visibility ? { visibility: optsRel.visibility } : {}),
      ownerUserId: ctx.actorUserId,
    });

    const artifactUri = persistBundleToDisk(packed);
    const approvalStatus = optsRel.channel === 'stable' ? 'approved' : 'draft';
    const release = repository.createRelease({
      appId: app.id,
      version: packed.manifest.version,
      packageSha256: packed.packageSha256,
      manifest: packed.manifest,
      capabilities: packed.manifest.capabilities,
      ...(optsRel.changelog ? { changelog: optsRel.changelog } : {}),
      approvalStatus,
      ...(approvalStatus === 'approved' ? { approvedBy: ctx.actorUserId } : {}),
      artifactUri,
      sizeBytes: packed.totalBytes,
      createdBy: ctx.actorUserId,
      ...(optsRel.overwriteDraft ? { overwriteDraft: true } : {}),
    });

    const nextChannels = { ...app.channels, [optsRel.channel]: release.version };
    const updatedApp = repository.updateAppChannels(app.id, nextChannels);

    await publishEvent(ctx, 'app.release.published', app.id, {
      appId: app.id,
      version: release.version,
      channel: optsRel.channel,
    });

    return { app: updatedApp, release };
  };

  const service: AppHostingService = {
    repository,

    async validateManifest(ctx, input) {
      return buildPreflight(ctx, input);
    },

    async packRelease(ctx, input) {
      const channel: AppChannel = input.channel ?? 'draft';
      const packed = input.sourceDir
        ? packDirectoryToRakko(input.sourceDir, bundleLimits)
        : packFilesToRakko(input.manifest, decodeFileMap(input.files ?? {}), bundleLimits);
      return persistPackedRelease(ctx, packed, {
        channel,
        ...(input.changelog ? { changelog: input.changelog } : {}),
        ...(input.visibility ? { visibility: input.visibility } : {}),
        overwriteDraft: channel === 'draft' && input.devDraftReload === true,
      });
    },

    async forgePackDraft(ctx, input) {
      const targetChannel = input.targetChannel ?? input.channel ?? 'draft';
      // APP-04: Agent side forge is strictly barred from promoting to stable or auto-approving permissions
      if (targetChannel !== 'draft' && targetChannel !== 'beta') {
        throw new RakkoError(
          'FORBIDDEN',
          `Agent rakko_app_forge cannot publish directly to "${targetChannel}"; only "draft" or "beta" is permitted`,
        );
      }
      if (input.autoApprove) {
        throw new RakkoError('FORBIDDEN', 'Agent rakko_app_forge cannot auto-approve permissions or releases');
      }
      const preflight = buildPreflight(ctx, {
        ...(input.sourceDir ? { sourceDir: input.sourceDir } : {}),
        ...(input.manifest ? { manifest: input.manifest } : {}),
        ...(input.files ? { files: input.files } : {}),
      });
      if (!preflight.valid) {
        throw new RakkoError('INVALID_PARAMS', `Manifest pre-flight failed: ${preflight.errors.join('; ')}`);
      }
      const packed = input.sourceDir
        ? packDirectoryToRakko(input.sourceDir, bundleLimits)
        : packFilesToRakko(input.manifest, decodeFileMap(input.files ?? {}), bundleLimits);
      const { app, release } = await persistPackedRelease(ctx, packed, {
        channel: targetChannel,
        ...(input.changelog ? { changelog: input.changelog } : {}),
        ...(input.visibility ? { visibility: input.visibility } : {}),
        overwriteDraft: targetChannel === 'draft' && input.devDraftReload === true,
      });
      return { app, release, preflight };
    },

    async listApps(ctx) {
      return repository.listApps(ctx.workspaceId);
    },

    async getApp(ctx, input) {
      const app = input.appId
        ? repository.getAppById(input.appId)
        : input.slug
          ? repository.getAppBySlug(ctx.workspaceId, input.slug)
          : null;
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app not found`);
      }
      return app;
    },

    async listReleases(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      return repository.listReleases(app.id);
    },

    async promoteChannel(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      const rel = repository.getReleaseByVersion(app.id, input.version);
      if (!rel) {
        throw new RakkoError('NOT_FOUND', `Release "${input.version}" not found for app "${app.slug}"`);
      }
      if (input.channel === 'stable' && rel.approvalStatus !== 'approved') {
        repository.updateReleaseApproval(rel.id, 'approved', ctx.actorUserId);
      }
      const updated = repository.updateAppChannels(app.id, { ...app.channels, [input.channel]: rel.version });
      await publishEvent(ctx, 'app.release.published', app.id, {
        appId: app.id,
        version: rel.version,
        channel: input.channel,
      });
      return updated;
    },

    async rollbackChannel(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      const rel = repository.getReleaseByVersion(app.id, input.targetVersion);
      if (!rel) {
        throw new RakkoError('NOT_FOUND', `Target rollback version "${input.targetVersion}" not found`);
      }
      const updated = repository.updateAppChannels(app.id, { ...app.channels, [input.channel]: rel.version });
      await publishEvent(ctx, 'app.release.published', app.id, {
        appId: app.id,
        version: rel.version,
        channel: input.channel,
      });
      return updated;
    },

    async approveRelease(ctx, input) {
      const rel = repository.getReleaseById(input.releaseId);
      if (!rel) throw new RakkoError('NOT_FOUND', `Release "${input.releaseId}" not found`);
      const app = repository.getAppById(rel.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('FORBIDDEN', 'Release does not belong to current workspace');
      }
      return repository.updateReleaseApproval(rel.id, input.status, ctx.actorUserId);
    },

    async suspendApp(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      const updated = repository.setAppStatus(app.id, 'suspended');
      let revokedTokens = 0;
      for (const [tokenId, payload] of activeTokensById.entries()) {
        if (payload.appId === app.id) {
          activeTokensById.delete(tokenId);
          revokedTokens += 1;
        }
      }
      await publishEvent(ctx, 'app.suspended', app.id, {
        appId: app.id,
        ...(input.reason ? { reason: input.reason } : {}),
      });
      return { app: updated, revokedTokens };
    },

    async installApp(ctx, input) {
      const app = input.appId
        ? repository.getAppById(input.appId)
        : input.slug
          ? repository.getAppBySlug(ctx.workspaceId, input.slug)
          : null;
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', 'Hosted app not found');
      }
      if (app.status === 'suspended') {
        throw new RakkoError('FORBIDDEN', `Hosted app "${app.slug}" is suspended`);
      }
      const channel: AppChannel = input.channel ?? (app.channels.stable ? 'stable' : app.channels.beta ? 'beta' : 'draft');
      const version = input.version ?? app.channels[channel];
      if (!version) {
        throw new RakkoError('NOT_FOUND', `No release published on channel "${channel}" for "${app.slug}"`);
      }
      const release = repository.getReleaseByVersion(app.id, version);
      if (!release) {
        throw new RakkoError('NOT_FOUND', `Release "${version}" not found`);
      }
      return repository.upsertInstall({
        workspaceId: ctx.workspaceId,
        userId: ctx.actorUserId,
        appId: app.id,
        installedVersion: release.version,
        channelFollow: channel,
        approvedCapabilities: release.capabilities,
        ...(input.pinnedToSidebar !== undefined ? { pinnedToSidebar: input.pinnedToSidebar } : {}),
      });
    },

    async listInstalls(ctx) {
      return repository.listInstalls(ctx.workspaceId, ctx.actorUserId);
    },

    async upgradeInstall(ctx, input) {
      const install = repository.getInstallById(input.installId);
      if (!install || install.workspaceId !== ctx.workspaceId || install.userId !== ctx.actorUserId) {
        throw new RakkoError('NOT_FOUND', `Install "${input.installId}" not found`);
      }
      const app = repository.getAppById(install.appId);
      if (!app || app.status === 'suspended') {
        throw new RakkoError('FORBIDDEN', 'App is suspended or unavailable');
      }
      const targetVersion = input.targetVersion ?? app.channels[install.channelFollow];
      if (!targetVersion) {
        throw new RakkoError('NOT_FOUND', `No release found for channel "${install.channelFollow}"`);
      }
      const targetRelease = repository.getReleaseByVersion(app.id, targetVersion);
      if (!targetRelease) {
        throw new RakkoError('NOT_FOUND', `Release "${targetVersion}" not found`);
      }

      // APP-03: Pure 8-dimension capability diff gate
      const diff = diffAppCapabilities(install.approvedCapabilities, targetRelease.capabilities);
      if (diff.requiresReapproval && !input.approveEscalations) {
        throw new RakkoError(
          'PERMISSION_REAPPROVAL_REQUIRED',
          `Upgrading "${app.slug}" to ${targetVersion} expands capabilities and requires explicit re-approval`,
          {
            details: {
              installId: install.id,
              currentVersion: install.installedVersion,
              targetVersion,
              escalations: diff.escalations,
            },
          },
        );
      }

      return repository.upsertInstall({
        workspaceId: install.workspaceId,
        userId: install.userId,
        appId: install.appId,
        installedVersion: targetRelease.version,
        channelFollow: install.channelFollow,
        approvedCapabilities: targetRelease.capabilities,
        pinnedToSidebar: install.pinnedToSidebar,
      });
    },

    async setInstallPinned(ctx, input) {
      const install = repository.getInstallById(input.installId);
      if (!install || install.workspaceId !== ctx.workspaceId || install.userId !== ctx.actorUserId) {
        throw new RakkoError('NOT_FOUND', `Install "${input.installId}" not found`);
      }
      return repository.setInstallPinned(install.id, input.pinned);
    },

    async uninstallApp(ctx, input) {
      const install = repository.getInstallById(input.installId);
      if (!install || install.workspaceId !== ctx.workspaceId || install.userId !== ctx.actorUserId) {
        throw new RakkoError('NOT_FOUND', `Install "${input.installId}" not found`);
      }
      return { removed: repository.deleteInstall(install.id) };
    },

    async createShareLink(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      if (app.status === 'suspended') {
        throw new RakkoError('FORBIDDEN', 'Cannot create share link for a suspended app');
      }
      if (input.accessPolicy === 'passcode' && (!input.passcode || input.passcode.length < 4)) {
        throw new RakkoError('INVALID_PARAMS', 'Passcode policy requires a passcode of at least 4 characters');
      }
      const shareToken = `rk_shr_${crypto.randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(shareToken);
      const passcodeHash = input.accessPolicy === 'passcode' ? hashPasscode(input.passcode!) : undefined;
      const quotaMicros = input.quotaMicros ?? 2_000_000; // default $2.00
      if (!Number.isSafeInteger(quotaMicros) || quotaMicros < 0) {
        throw new RakkoError('INVALID_PARAMS', 'quotaMicros must be a non-negative safe integer');
      }
      const created = repository.createShareLink({
        appId: app.id,
        tokenHash,
        targetKind: input.targetKind,
        targetValue: input.targetValue,
        accessPolicy: input.accessPolicy,
        ...(passcodeHash ? { passcodeHash } : {}),
        ...(input.expiresAtMs != null ? { expiresAtMs: input.expiresAtMs } : {}),
        quotaMicros,
        rateLimitRpm: input.rateLimitRpm ?? 30,
        allowVisitorByok: input.allowVisitorByok ?? false,
        createdBy: ctx.actorUserId,
      });
      const { tokenHash: _t, passcodeHash: _p, ...publicShare } = created;
      return { shareLink: publicShare, shareToken };
    },

    async listShareLinks(ctx, input) {
      const app = repository.getAppById(input.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('NOT_FOUND', `Hosted app "${input.appId}" not found`);
      }
      return repository.listShareLinks(app.id);
    },

    async revokeShareLink(ctx, input) {
      const link = repository.getShareLinkById(input.shareLinkId);
      if (!link) throw new RakkoError('NOT_FOUND', `Share link "${input.shareLinkId}" not found`);
      const app = repository.getAppById(link.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('FORBIDDEN', 'Share link does not belong to current workspace');
      }
      const revoked = repository.revokeShareLink(link.id);
      for (const [tid, payload] of activeTokensById.entries()) {
        if (payload.shareLinkId === link.id) activeTokensById.delete(tid);
      }
      return { revoked };
    },

    async verifyShareAccess(input) {
      const link = repository.getShareLinkByTokenHash(sha256Hex(input.shareToken));
      if (!link || link.revokedAtMs != null) {
        throw new RakkoError('UNAUTHORIZED', 'Share link is invalid or has been revoked');
      }
      if (link.expiresAtMs != null && Date.now() > link.expiresAtMs) {
        throw new RakkoError('UNAUTHORIZED', 'Share link has expired');
      }
      const app = repository.getAppById(link.appId);
      if (!app || app.status === 'suspended') {
        throw new RakkoError('FORBIDDEN', 'Hosted app is suspended');
      }

      // APP-10: Enforce access policy
      if (link.accessPolicy === 'workspace_members') {
        if (!input.authenticatedWorkspaceId || input.authenticatedWorkspaceId !== app.workspaceId) {
          throw new RakkoError('UNAUTHORIZED', 'Workspace member authentication required');
        }
      } else if (link.accessPolicy === 'passcode') {
        const failKey = `${link.id}:${input.visitorIp ?? 'anon'}`;
        const now = Date.now();
        const recent = (passcodeFailures.get(failKey) ?? []).filter((t) => now - t < PASSCODE_FAIL_WINDOW_MS);
        if (recent.length >= PASSCODE_MAX_FAILS_PER_MIN) {
          throw new RakkoError('RATE_LIMITED', 'Too many invalid passcode attempts; try again later', {
            details: { retryAfterMs: PASSCODE_FAIL_WINDOW_MS },
          });
        }
        if (!input.passcode || !link.passcodeHash || !verifyPasscode(input.passcode, link.passcodeHash)) {
          recent.push(now);
          passcodeFailures.set(failKey, recent);
          throw new RakkoError('UNAUTHORIZED', 'Invalid share link passcode');
        }
        passcodeFailures.delete(failKey);
      }

      const targetVersion =
        link.targetKind === 'version' ? link.targetValue : app.channels[link.targetValue as AppChannel];
      if (!targetVersion) {
        throw new RakkoError('NOT_FOUND', `Target release "${link.targetValue}" is unavailable`);
      }
      const release = repository.getReleaseByVersion(app.id, targetVersion);
      if (!release) {
        throw new RakkoError('NOT_FOUND', `Release "${targetVersion}" not found`);
      }

      const remainingQuotaMicros = link.quotaMicros > 0 ? Math.max(0, link.quotaMicros - link.spentMicros) : undefined;
      const visitorRef = sha256Hex(`${link.id}:${input.visitorIp ?? input.authenticatedUserId ?? 'anon'}`).slice(0, 16);
      const { token, payload } = service.issueCapabilityToken({
        appId: app.id,
        releaseId: release.id,
        orgId: app.orgId,
        workspaceId: app.workspaceId,
        ...(input.authenticatedUserId ? { userId: input.authenticatedUserId } : {}),
        shareLinkId: link.id,
        visitorRef,
        surface: 'standalone-url',
        approvedCapabilities: release.capabilities,
        ...(remainingQuotaMicros !== undefined ? { remainingQuotaMicros } : {}),
        allowVisitorByok: link.allowVisitorByok,
      });
      const { tokenHash: _t, passcodeHash: _p, ...publicShare } = link;
      return { app, release, shareLink: publicShare, capabilityToken: token, payload };
    },

    issueCapabilityToken(input) {
      const now = Date.now();
      const tokenId = `act_${crypto.randomBytes(12).toString('hex')}`;
      const payload: AppCapabilityTokenPayload = {
        tokenId,
        appId: input.appId,
        releaseId: input.releaseId,
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.shareLinkId ? { shareLinkId: input.shareLinkId } : {}),
        ...(input.visitorRef ? { visitorRef: input.visitorRef } : {}),
        surface: input.surface,
        approvedCapabilities: input.approvedCapabilities,
        ...(input.remainingQuotaMicros !== undefined ? { remainingQuotaMicros: input.remainingQuotaMicros } : {}),
        ...(input.allowVisitorByok !== undefined ? { allowVisitorByok: input.allowVisitorByok } : {}),
        issuedAtMs: now,
        expiresAtMs: now + (input.ttlMs ?? 30 * 60_000),
      };
      const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const sig = crypto.createHmac('sha256', tokenSecret).update(body).digest('base64url');
      activeTokensById.set(tokenId, payload);
      return { token: `${body}.${sig}`, payload };
    },

    verifyCapabilityToken(token) {
      const dot = token.indexOf('.');
      if (dot <= 0) throw new RakkoError('UNAUTHORIZED', 'Malformed capability token');
      const body = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      const expectedSig = crypto.createHmac('sha256', tokenSecret).update(body).digest('base64url');
      if (sig.length !== expectedSig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
        throw new RakkoError('UNAUTHORIZED', 'Invalid capability token signature');
      }
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AppCapabilityTokenPayload;
      if (Date.now() > payload.expiresAtMs) {
        activeTokensById.delete(payload.tokenId);
        throw new RakkoError('UNAUTHORIZED', 'Capability token has expired');
      }
      if (!activeTokensById.has(payload.tokenId)) {
        throw new RakkoError('UNAUTHORIZED', 'Capability token has been revoked');
      }
      const app = repository.getAppById(payload.appId);
      if (!app || app.status === 'suspended') {
        activeTokensById.delete(payload.tokenId);
        throw new RakkoError('UNAUTHORIZED', 'App has been suspended; token revoked');
      }
      if (payload.shareLinkId) {
        const link = repository.getShareLinkById(payload.shareLinkId);
        if (!link || link.revokedAtMs != null || (link.expiresAtMs != null && Date.now() > link.expiresAtMs)) {
          activeTokensById.delete(payload.tokenId);
          throw new RakkoError('UNAUTHORIZED', 'Share link is no longer active');
        }
      }
      return payload;
    },

    assertAiTierAllowed(payload, tier) {
      const allowed = payload.approvedCapabilities.aiCompletion?.allowedTiers ?? [];
      if (!allowed.includes(tier)) {
        throw new RakkoError('FORBIDDEN', `AI tier "${tier}" is not in approved capabilities`);
      }
    },

    assertWorkflowAllowed(payload, workflowSlug) {
      const allowed = payload.approvedCapabilities.workflows ?? [];
      if (!allowed.includes(workflowSlug)) {
        throw new RakkoError('FORBIDDEN', `Workflow "${workflowSlug}" is not in approved capabilities`);
      }
    },

    assertMcpToolAllowed(payload, toolName) {
      const allowed = payload.approvedCapabilities.mcpTools ?? [];
      if (!allowed.includes(toolName)) {
        throw new RakkoError('FORBIDDEN', `MCP tool "${toolName}" is not in approved capabilities`);
      }
    },

    assertKbAllowed(payload, kbTarget) {
      const kb = payload.approvedCapabilities.knowledgeBase;
      if (!kb || kb.mode === 'none') {
        throw new RakkoError('FORBIDDEN', 'Knowledge base access is not enabled for this app');
      }
      if (kbTarget === 'dedicated') {
        if (kb.mode !== 'dedicated') {
          throw new RakkoError('FORBIDDEN', 'Dedicated knowledge base is not approved for this app');
        }
        return;
      }
      if (!kb.mountedReadonlyKbSlugs.includes(kbTarget)) {
        throw new RakkoError('FORBIDDEN', `Mounted knowledge base "${kbTarget}" is not in approved capabilities`);
      }
    },

    checkShareRateLimit(shareLinkId, visitorKey, rpmLimit) {
      if (rpmLimit <= 0) return;
      const key = `${shareLinkId}:${visitorKey}`;
      const now = Date.now();
      const recent = (shareRateBuckets.get(key) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= rpmLimit) {
        throw new RakkoError('RATE_LIMITED', `Share link rate limit exceeded (${rpmLimit} req/min)`, {
          details: { retryAfterMs: 60_000 },
        });
      }
      recent.push(now);
      shareRateBuckets.set(key, recent);
    },

    chargeShareAiSpend(shareLinkId, deltaMicros) {
      return repository.chargeShareLinkQuota(shareLinkId, deltaMicros);
    },

    async kvOp(ctx, input) {
      const caps = resolveApprovedCapabilities(ctx, input.appId, input.capabilities);
      if (!caps.kvStorage) {
        throw new RakkoError('FORBIDDEN', 'kvStorage capability is not approved for this app');
      }
      const scopeKey = resolveScopeKey(ctx, caps.kvStorage.scope, input.shareVisitorRef);
      const maxBytes = Math.floor(caps.kvStorage.maxMb * MB);
      if (input.op === 'get') {
        const entry: AppKvEntry | null = repository.kvGet(input.appId, scopeKey, input.key);
        return entry ? entry.value : null;
      }
      if (input.op === 'list') {
        return repository.kvList(input.appId, scopeKey, input.prefix ?? '');
      }
      if (input.op === 'delete') {
        return { deleted: repository.kvDelete(input.appId, scopeKey, input.key) };
      }
      return repository.kvSetWithQuota(input.appId, scopeKey, input.key, input.value, maxBytes);
    },

    async recordsOp(ctx, input) {
      const caps = resolveApprovedCapabilities(ctx, input.appId, input.capabilities);
      if (!caps.records) {
        throw new RakkoError('FORBIDDEN', 'records capability is not approved for this app');
      }
      if (!caps.records.collections.includes(input.collection)) {
        throw new RakkoError('FORBIDDEN', `Collection "${input.collection}" is not declared in approved capabilities`);
      }
      // APP-06: Enforce external share write/read rules
      if (input.shareVisitorRef) {
        const mode = caps.records.externalShareWriteMode;
        if (input.op === 'create' && mode === 'none') {
          throw new RakkoError('FORBIDDEN', 'External share visitors are not permitted to write records');
        }
        if (input.op === 'query' && mode === 'append-only') {
          throw new RakkoError('FORBIDDEN', 'External share records mode is append-only; reading other submissions is forbidden');
        }
        if (input.op === 'delete' && mode !== 'read-write') {
          throw new RakkoError('FORBIDDEN', 'External share visitors cannot delete records');
        }
      }

      const scopeKey = resolveScopeKey(ctx, caps.records.scope, input.shareVisitorRef);
      const maxBytes = Math.floor(caps.records.maxMb * MB);
      if (input.op === 'create') {
        return repository.recordCreateWithQuota({
          appId: input.appId,
          collection: input.collection,
          scopeKey,
          authorRef: input.shareVisitorRef ? `visitor:${input.shareVisitorRef}` : ctx.actorUserId,
          data: input.data,
          maxBytes,
        });
      }
      if (input.op === 'query') {
        const rows: AppRecordEntry[] = repository.recordQuery({
          appId: input.appId,
          collection: input.collection,
          scopeKey,
          ...(input.where ? { where: input.where } : {}),
          ...(input.orderDir ? { orderDir: input.orderDir } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
        });
        return rows;
      }
      return { deleted: repository.recordDelete(input.appId, scopeKey, input.recordId) };
    },

    async filesOp(ctx, input) {
      const caps = resolveApprovedCapabilities(ctx, input.appId, input.capabilities);
      if (!caps.files) {
        throw new RakkoError('FORBIDDEN', 'files capability is not approved for this app');
      }
      const scopeKey = resolveScopeKey(ctx, caps.files.scope, input.shareVisitorRef);
      if (input.op === 'list') {
        return repository.fileList(input.appId, scopeKey);
      }
      if (input.op === 'delete') {
        const existing = repository.fileGet(input.appId, scopeKey, input.fileId);
        if (!existing) return { deleted: false };
        return { deleted: repository.fileDelete(input.appId, scopeKey, input.fileId) };
      }
      if (input.op === 'get') {
        const meta: AppFileEntry | null = repository.fileGet(input.appId, scopeKey, input.fileId);
        if (!meta) throw new RakkoError('NOT_FOUND', `File "${input.fileId}" not found`);
        const diskPath = path.join(appDataRoot, 'files', meta.sha256.slice(0, 2), meta.sha256);
        const contentBase64 = fs.existsSync(diskPath) ? fs.readFileSync(diskPath).toString('base64') : '';
        return { ...meta, contentBase64 };
      }
      const buf = Buffer.from(input.contentBase64, 'base64');
      const digest = sha256Hex(buf);
      const blobDir = path.join(appDataRoot, 'files', digest.slice(0, 2));
      fs.mkdirSync(blobDir, { recursive: true });
      const blobPath = path.join(blobDir, digest);
      if (!fs.existsSync(blobPath)) fs.writeFileSync(blobPath, buf);
      const expiresAtMs = input.ttlDays ? Date.now() + input.ttlDays * 86_400_000 : undefined;
      return repository.fileCreateWithQuota({
        appId: input.appId,
        scopeKey,
        filename: path.basename(input.filename),
        mimeType: input.mimeType || 'application/octet-stream',
        sha256: digest,
        sizeBytes: buf.byteLength,
        storageUri: `local://app-data/files/${digest.slice(0, 2)}/${digest}`,
        ...(expiresAtMs != null ? { expiresAtMs } : {}),
        maxFileBytes: Math.floor(caps.files.maxFileMb * MB),
        maxTotalBytes: Math.floor(caps.files.maxTotalMb * MB),
      });
    },

    async exportBundle(ctx, input) {
      const rel = repository.getReleaseById(input.releaseId);
      if (!rel) throw new RakkoError('NOT_FOUND', `Release "${input.releaseId}" not found`);
      const app = repository.getAppById(rel.appId);
      if (!app || app.workspaceId !== ctx.workspaceId) {
        throw new RakkoError('FORBIDDEN', 'Release does not belong to current workspace');
      }
      const { archivePath } = artifactPaths(rel.packageSha256);
      if (!fs.existsSync(archivePath)) {
        throw new RakkoError('NOT_FOUND', 'Archived .rakko artifact is missing on disk');
      }
      const bytes = fs.readFileSync(archivePath);
      return {
        filename: `${app.slug}-${rel.version}.rakko`,
        packageSha256: rel.packageSha256,
        archiveBase64: bytes.toString('base64'),
      };
    },

    async importBundle(ctx, input) {
      const archiveBytes = Buffer.from(input.archiveBase64, 'base64');
      const unpacked = unpackAndVerifyRakko(archiveBytes, bundleLimits);
      const existingApp = repository.getAppBySlug(ctx.workspaceId, unpacked.manifest.slug);
      const existingInstall = existingApp
        ? repository.getInstallForUserApp(ctx.workspaceId, ctx.actorUserId, existingApp.id)
        : null;
      const diff = diffAppCapabilities(existingInstall?.approvedCapabilities, unpacked.manifest.capabilities);
      const preflight: AppPreflightReport = {
        valid: true,
        errors: [],
        warnings:
          unpacked.manifest.capabilities.networkDomains.length > 0
            ? [`Declares outbound network domains: ${unpacked.manifest.capabilities.networkDomains.join(', ')}`]
            : [],
        manifest: unpacked.manifest,
        fileCount: unpacked.files.size,
        totalBytes: unpacked.totalBytes,
        escalations: diff.escalations,
        requiresReapproval: diff.requiresReapproval,
      };
      const { app, release } = await persistPackedRelease(ctx, unpacked, {
        channel: input.channel ?? 'draft',
        ...(input.visibility ? { visibility: input.visibility } : {}),
      });
      return { app, release, preflight };
    },

    buildSandboxCsp(cspOpts) {
      const scriptSrc = cspOpts.allowInlineScript ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'";
      const safeDomains = (cspOpts.approvedCapabilities.networkDomains ?? [])
        .map(sanitizeCspDomain)
        .filter((d): d is string => Boolean(d));

      let connectSrc: string;
      if (cspOpts.surface === 'standalone-url') {
        const targets = [cspOpts.appBridgeOrigin, ...safeDomains];
        connectSrc = `connect-src ${targets.join(' ')}`;
      } else {
        // Embedded sidebar/chat-card: default connect-src 'none' unless networkDomains explicitly approved (APP-05)
        connectSrc = safeDomains.length > 0 ? `connect-src ${safeDomains.join(' ')}` : "connect-src 'none'";
      }

      const frameAncestors =
        cspOpts.surface === 'standalone-url'
          ? "frame-ancestors 'none'"
          : `frame-ancestors ${cspOpts.mainWorkbenchOrigin}`;

      return [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        connectSrc,
        frameAncestors,
        "base-uri 'self'",
        "object-src 'none'",
      ].join('; ');
    },

    readReleaseAsset(input) {
      const rel = repository.getReleaseById(input.releaseId);
      if (!rel) throw new RakkoError('NOT_FOUND', `Release "${input.releaseId}" not found`);
      const { distDir } = artifactPaths(rel.packageSha256);
      const requested = input.relPath && input.relPath !== '/' ? input.relPath.replace(/^\/+/, '') : rel.manifest.entry;
      const safeRel = assertSafeBundlePath(requested);
      const mimeType = APP_ALLOWED_STATIC_MIMES[path.posix.extname(safeRel).toLowerCase()];
      if (!mimeType) {
        throw new RakkoError('FORBIDDEN', `Asset "${safeRel}" has disallowed extension`);
      }
      const absTarget = path.resolve(distDir, safeRel);
      if (!absTarget.startsWith(path.resolve(distDir)) || !fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
        throw new RakkoError('NOT_FOUND', `Asset "${safeRel}" not found in release "${rel.version}"`);
      }
      const raw = fs.readFileSync(absTarget);
      const isEntryHtml = safeRel === assertSafeBundlePath(rel.manifest.entry) && mimeType.startsWith('text/html');
      if (isEntryHtml && input.injectBridge !== false) {
        return {
          content: Buffer.from(injectBridgeScriptIntoHtml(raw.toString('utf8')), 'utf8'),
          mimeType,
          isEntryHtml: true,
        };
      }
      return { content: raw, mimeType, isEntryHtml };
    },

    async close() {
      activeTokensById.clear();
      repository.close();
    },
  };

  return service;
}

export function registerAppHostingEndpoints(registry: ServiceRegistry, service: AppHostingService): void {
  registry.register('app-hosting', 'validateManifest', (ctx, i) =>
    service.validateManifest(ctx, i as ValidateManifestInput),
  );
  registry.register('app-hosting', 'packRelease', (ctx, i) => service.packRelease(ctx, i as PackReleaseInput));
  registry.register('app-hosting', 'forgePackDraft', (ctx, i) =>
    service.forgePackDraft(ctx, i as ForgePackDraftInput),
  );
  registry.register('app-hosting', 'listApps', (ctx) => service.listApps(ctx));
  registry.register('app-hosting', 'listReleases', (ctx, i) =>
    service.listReleases(ctx, i as { appId: string }),
  );
  registry.register('app-hosting', 'promoteChannel', (ctx, i) =>
    service.promoteChannel(ctx, i as { appId: string; version: string; channel: AppChannel }),
  );
  registry.register('app-hosting', 'rollbackChannel', (ctx, i) =>
    service.rollbackChannel(ctx, i as { appId: string; channel: AppChannel; targetVersion: string }),
  );
  registry.register('app-hosting', 'approveRelease', (ctx, i) =>
    service.approveRelease(ctx, i as { releaseId: string; status: 'approved' | 'rejected' }),
  );
  registry.register('app-hosting', 'suspendApp', (ctx, i) =>
    service.suspendApp(ctx, i as { appId: string; reason?: string }),
  );
  registry.register('app-hosting', 'installApp', (ctx, i) => service.installApp(ctx, i as InstallAppInput));
  registry.register('app-hosting', 'listInstalls', (ctx) => service.listInstalls(ctx));
  registry.register('app-hosting', 'upgradeInstall', (ctx, i) =>
    service.upgradeInstall(ctx, i as UpgradeInstallInput),
  );
  registry.register('app-hosting', 'setInstallPinned', (ctx, i) =>
    service.setInstallPinned(ctx, i as { installId: string; pinned: boolean }),
  );
  registry.register('app-hosting', 'uninstallApp', (ctx, i) =>
    service.uninstallApp(ctx, i as { installId: string }),
  );
  registry.register('app-hosting', 'createShareLink', (ctx, i) =>
    service.createShareLink(ctx, i as CreateShareLinkInput),
  );
  registry.register('app-hosting', 'listShareLinks', (ctx, i) =>
    service.listShareLinks(ctx, i as { appId: string }),
  );
  registry.register('app-hosting', 'revokeShareLink', (ctx, i) =>
    service.revokeShareLink(ctx, i as { shareLinkId: string }),
  );
  registry.register('app-hosting', 'kvOp', (ctx, i) => service.kvOp(ctx, i as KvOpInput));
  registry.register('app-hosting', 'recordsOp', (ctx, i) => service.recordsOp(ctx, i as RecordsOpInput));
  registry.register('app-hosting', 'filesOp', (ctx, i) => service.filesOp(ctx, i as FilesOpInput));
  registry.register('app-hosting', 'exportBundle', (ctx, i) =>
    service.exportBundle(ctx, i as { releaseId: string }),
  );
  registry.register('app-hosting', 'importBundle', (ctx, i) =>
    service.importBundle(ctx, i as { archiveBase64: string; channel?: AppChannel; visibility?: AppVisibility }),
  );
}
