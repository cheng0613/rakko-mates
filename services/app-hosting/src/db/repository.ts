import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ID_PREFIXES,
  RakkoError,
  createPrefixedId,
  type AppApprovalStatus,
  type AppCapabilities,
  type AppChannel,
  type AppChannelPointers,
  type AppGitBindingSummary,
  type AppGitProviderSummary,
  type AppGitSyncStatus,
  type AppSpaceSummary,
  type AppStatus,
  type AppVisibility,
  type GitProviderKind,
  type GitRepoVisibility,
  type HostedAppInstallSummary,
  type HostedAppReleaseSummary,
  type HostedAppShareLinkSummary,
  type HostedAppSummary,
  type RakkoAppManifest,
  type ShareAccessPolicy,
} from '@rakko/contracts';

export interface GitProviderInternalRecord extends AppGitProviderSummary {
  encryptedToken?: string;
}

export interface AppKvEntry {
  appId: string;
  scopeKey: string;
  key: string;
  value: unknown;
  sizeBytes: number;
  updatedAtMs: number;
}

export interface AppRecordEntry {
  id: string;
  appId: string;
  collection: string;
  scopeKey: string;
  authorRef: string;
  data: Record<string, unknown>;
  sizeBytes: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AppFileEntry {
  id: string;
  appId: string;
  scopeKey: string;
  filename: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  storageUri: string;
  expiresAtMs?: number;
  createdAtMs: number;
}

export interface ShareLinkInternalRecord extends HostedAppShareLinkSummary {
  tokenHash: string;
  passcodeHash?: string;
}

/** Exclusive app-hosting SQLite repository (only touches app_* tables). */
export class AppHostingRepository {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbOrPath: DatabaseSync | string) {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') fs.mkdirSync(path.dirname(dbOrPath), { recursive: true });
      this.db = new DatabaseSync(dbOrPath);
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_apps (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        visibility TEXT NOT NULL DEFAULT 'workspace',
        channel_pointers_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        owner_user_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug)
      );

      CREATE TABLE IF NOT EXISTS app_releases (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        version TEXT NOT NULL,
        package_sha256 TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        changelog TEXT,
        approval_status TEXT NOT NULL DEFAULT 'draft',
        approved_by TEXT,
        artifact_uri TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(app_id, version)
      );

      CREATE TABLE IF NOT EXISTS app_installs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        installed_version TEXT NOT NULL,
        channel_follow TEXT NOT NULL DEFAULT 'stable',
        approved_capabilities_json TEXT NOT NULL,
        pinned_to_sidebar INTEGER NOT NULL DEFAULT 0,
        installed_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, user_id, app_id)
      );

      CREATE TABLE IF NOT EXISTS app_share_links (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        target_kind TEXT NOT NULL,
        target_value TEXT NOT NULL,
        access_policy TEXT NOT NULL,
        passcode_hash TEXT,
        expires_at_ms INTEGER,
        quota_micros INTEGER NOT NULL DEFAULT 0,
        spent_micros INTEGER NOT NULL DEFAULT 0,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 30,
        allow_visitor_byok INTEGER NOT NULL DEFAULT 0,
        revoked_at_ms INTEGER,
        created_by TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_kv (
        app_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        k TEXT NOT NULL,
        v_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (app_id, scope_key, k)
      );

      CREATE TABLE IF NOT EXISTS app_records (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        author_ref TEXT NOT NULL,
        data_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_records_lookup
        ON app_records(app_id, collection, scope_key, created_at_ms);

      CREATE TABLE IF NOT EXISTS app_files (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        storage_uri TEXT NOT NULL,
        expires_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_files_lookup
        ON app_files(app_id, scope_key, created_at_ms);

      CREATE TABLE IF NOT EXISTS app_outbox_events (
        event_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        published_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS app_idempotency_keys (
        key TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_spaces (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        git_provider_id TEXT,
        git_namespace TEXT,
        default_repo_visibility TEXT NOT NULL DEFAULT 'private',
        auto_sync_default INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(workspace_id, slug)
      );

      CREATE TABLE IF NOT EXISTS app_git_providers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        api_base_url TEXT NOT NULL,
        web_base_url TEXT NOT NULL,
        default_namespace TEXT NOT NULL DEFAULT '',
        default_visibility TEXT NOT NULL DEFAULT 'private',
        encrypted_token TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_git_bindings (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL UNIQUE,
        space_id TEXT NOT NULL,
        provider_id TEXT,
        provider_kind TEXT,
        repo_full_name TEXT NOT NULL,
        repo_web_url TEXT NOT NULL,
        repo_clone_url TEXT NOT NULL,
        local_dir TEXT NOT NULL,
        draft_branch TEXT NOT NULL DEFAULT 'draft',
        default_branch TEXT NOT NULL DEFAULT 'main',
        auto_sync INTEGER NOT NULL DEFAULT 1,
        sync_status TEXT NOT NULL DEFAULT 'idle',
        last_commit_sha TEXT,
        last_tag TEXT,
        last_sync_at_ms INTEGER,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    // Idempotent column migration for existing SQLite databases
    const relCols = this.db.prepare('PRAGMA table_info(app_releases)').all() as Array<{ name: string }>;
    if (!relCols.some((c) => c.name === 'git_commit_sha')) {
      this.db.exec('ALTER TABLE app_releases ADD COLUMN git_commit_sha TEXT');
    }
  }

  private mapApp(row: Record<string, unknown>): HostedAppSummary {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      workspaceId: String(row.workspace_id),
      slug: String(row.slug),
      name: String(row.name),
      ...(row.description ? { description: String(row.description) } : {}),
      visibility: String(row.visibility) as AppVisibility,
      channels: JSON.parse(String(row.channel_pointers_json || '{}')) as AppChannelPointers,
      status: String(row.status) as AppStatus,
      ownerUserId: String(row.owner_user_id),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapRelease(row: Record<string, unknown>): HostedAppReleaseSummary {
    return {
      id: String(row.id),
      appId: String(row.app_id),
      version: String(row.version),
      packageSha256: String(row.package_sha256),
      ...(row.git_commit_sha ? { gitCommitSha: String(row.git_commit_sha) } : {}),
      manifest: JSON.parse(String(row.manifest_json)) as RakkoAppManifest,
      capabilities: JSON.parse(String(row.capabilities_json)) as AppCapabilities,
      ...(row.changelog ? { changelog: String(row.changelog) } : {}),
      approvalStatus: String(row.approval_status) as AppApprovalStatus,
      ...(row.approved_by ? { approvedBy: String(row.approved_by) } : {}),
      artifactUri: String(row.artifact_uri),
      sizeBytes: Number(row.size_bytes),
      createdBy: String(row.created_by),
      createdAtMs: Number(row.created_at_ms),
    };
  }

  private mapSpace(row: Record<string, unknown>): AppSpaceSummary {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      workspaceId: String(row.workspace_id),
      ownerUserId: String(row.owner_user_id),
      slug: String(row.slug),
      name: String(row.name),
      ...(row.description ? { description: String(row.description) } : {}),
      ...(row.git_provider_id ? { gitProviderId: String(row.git_provider_id) } : {}),
      ...(row.git_namespace ? { gitNamespace: String(row.git_namespace) } : {}),
      defaultRepoVisibility: String(row.default_repo_visibility) as GitRepoVisibility,
      autoSyncDefault: Number(row.auto_sync_default) === 1,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapGitProvider(row: Record<string, unknown>): GitProviderInternalRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      kind: String(row.kind) as GitProviderKind,
      name: String(row.name),
      apiBaseUrl: String(row.api_base_url),
      webBaseUrl: String(row.web_base_url),
      defaultNamespace: String(row.default_namespace ?? ''),
      defaultVisibility: String(row.default_visibility) as GitRepoVisibility,
      hasToken: Boolean(row.encrypted_token),
      ...(row.encrypted_token ? { encryptedToken: String(row.encrypted_token) } : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapGitBinding(row: Record<string, unknown>): AppGitBindingSummary {
    return {
      id: String(row.id),
      appId: String(row.app_id),
      spaceId: String(row.space_id),
      ...(row.provider_id ? { providerId: String(row.provider_id) } : {}),
      ...(row.provider_kind ? { providerKind: String(row.provider_kind) as GitProviderKind } : {}),
      repoFullName: String(row.repo_full_name),
      repoWebUrl: String(row.repo_web_url),
      repoCloneUrl: String(row.repo_clone_url),
      localDir: String(row.local_dir),
      draftBranch: String(row.draft_branch),
      defaultBranch: String(row.default_branch),
      autoSync: Number(row.auto_sync) === 1,
      syncStatus: String(row.sync_status) as AppGitSyncStatus,
      ...(row.last_commit_sha ? { lastCommitSha: String(row.last_commit_sha) } : {}),
      ...(row.last_tag ? { lastTag: String(row.last_tag) } : {}),
      ...(row.last_sync_at_ms != null ? { lastSyncAtMs: Number(row.last_sync_at_ms) } : {}),
      ...(row.last_error ? { lastError: String(row.last_error) } : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapInstall(row: Record<string, unknown>): HostedAppInstallSummary {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      userId: String(row.user_id),
      appId: String(row.app_id),
      ...(row.app_slug ? { appSlug: String(row.app_slug) } : {}),
      ...(row.app_name ? { appName: String(row.app_name) } : {}),
      installedVersion: String(row.installed_version),
      channelFollow: String(row.channel_follow) as AppChannel,
      approvedCapabilities: JSON.parse(String(row.approved_capabilities_json)) as AppCapabilities,
      pinnedToSidebar: Number(row.pinned_to_sidebar) === 1,
      installedAtMs: Number(row.installed_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private mapShareLink(row: Record<string, unknown>): ShareLinkInternalRecord {
    return {
      id: String(row.id),
      appId: String(row.app_id),
      tokenHash: String(row.token_hash),
      targetKind: String(row.target_kind) as 'version' | 'channel',
      targetValue: String(row.target_value),
      accessPolicy: String(row.access_policy) as ShareAccessPolicy,
      ...(row.passcode_hash ? { passcodeHash: String(row.passcode_hash) } : {}),
      ...(row.expires_at_ms != null ? { expiresAtMs: Number(row.expires_at_ms) } : {}),
      quotaMicros: Number(row.quota_micros),
      spentMicros: Number(row.spent_micros),
      rateLimitRpm: Number(row.rate_limit_rpm),
      allowVisitorByok: Number(row.allow_visitor_byok) === 1,
      ...(row.revoked_at_ms != null ? { revokedAtMs: Number(row.revoked_at_ms) } : {}),
      createdBy: String(row.created_by),
      createdAtMs: Number(row.created_at_ms),
    };
  }

  // ---- Apps ----

  getAppById(appId: string): HostedAppSummary | null {
    const row = this.db.prepare('SELECT * FROM app_apps WHERE id = ?').get(appId) as Record<string, unknown> | undefined;
    return row ? this.mapApp(row) : null;
  }

  getAppBySlug(workspaceId: string, slug: string): HostedAppSummary | null {
    const row = this.db
      .prepare('SELECT * FROM app_apps WHERE workspace_id = ? AND slug = ?')
      .get(workspaceId, slug) as Record<string, unknown> | undefined;
    return row ? this.mapApp(row) : null;
  }

  listApps(workspaceId: string): HostedAppSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_apps WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApp(r));
  }

  upsertApp(input: {
    orgId: string;
    workspaceId: string;
    slug: string;
    name: string;
    description?: string;
    visibility?: AppVisibility;
    ownerUserId: string;
  }): HostedAppSummary {
    const existing = this.getAppBySlug(input.workspaceId, input.slug);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare('UPDATE app_apps SET name = ?, description = ?, updated_at_ms = ? WHERE id = ?')
        .run(input.name, input.description ?? existing.description ?? null, now, existing.id);
      return this.getAppById(existing.id)!;
    }
    const id = createPrefixedId(ID_PREFIXES.hostedApp);
    this.db
      .prepare(
        `INSERT INTO app_apps (id, org_id, workspace_id, slug, name, description, visibility, channel_pointers_json, status, owner_user_id, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 'active', ?, ?, ?)`,
      )
      .run(
        id,
        input.orgId,
        input.workspaceId,
        input.slug,
        input.name,
        input.description ?? null,
        input.visibility ?? 'workspace',
        input.ownerUserId,
        now,
        now,
      );
    return this.getAppById(id)!;
  }

  updateAppChannels(appId: string, channels: AppChannelPointers): HostedAppSummary {
    const now = Date.now();
    this.db
      .prepare('UPDATE app_apps SET channel_pointers_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(channels), now, appId);
    return this.getAppById(appId)!;
  }

  setAppStatus(appId: string, status: AppStatus): HostedAppSummary {
    const now = Date.now();
    this.db
      .prepare('UPDATE app_apps SET status = ?, updated_at_ms = ? WHERE id = ?')
      .run(status, now, appId);
    return this.getAppById(appId)!;
  }

  // ---- Releases ----

  getReleaseById(releaseId: string): HostedAppReleaseSummary | null {
    const row = this.db.prepare('SELECT * FROM app_releases WHERE id = ?').get(releaseId) as Record<string, unknown> | undefined;
    return row ? this.mapRelease(row) : null;
  }

  getReleaseByVersion(appId: string, version: string): HostedAppReleaseSummary | null {
    const row = this.db
      .prepare('SELECT * FROM app_releases WHERE app_id = ? AND version = ?')
      .get(appId, version) as Record<string, unknown> | undefined;
    return row ? this.mapRelease(row) : null;
  }

  listReleases(appId: string): HostedAppReleaseSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_releases WHERE app_id = ? ORDER BY created_at_ms DESC')
      .all(appId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRelease(r));
  }

  createRelease(input: {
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
    overwriteDraft?: boolean;
  }): HostedAppReleaseSummary {
    const existing = this.getReleaseByVersion(input.appId, input.version);
    const now = Date.now();
    if (existing) {
      if (input.overwriteDraft && existing.approvalStatus === 'draft') {
        this.db
          .prepare(
            `UPDATE app_releases
             SET package_sha256 = ?, git_commit_sha = COALESCE(?, git_commit_sha), manifest_json = ?, capabilities_json = ?, changelog = ?, artifact_uri = ?, size_bytes = ?, created_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            input.packageSha256,
            input.gitCommitSha ?? null,
            JSON.stringify(input.manifest),
            JSON.stringify(input.capabilities),
            input.changelog ?? null,
            input.artifactUri,
            input.sizeBytes,
            now,
            existing.id,
          );
        return this.getReleaseById(existing.id)!;
      }
      throw new RakkoError(
        'ALREADY_EXISTS',
        `Release version "${input.version}" already exists for app "${input.appId}" (immutable SemVer required)`,
      );
    }

    const id = createPrefixedId(ID_PREFIXES.hostedAppRelease);
    this.db
      .prepare(
        `INSERT INTO app_releases
         (id, app_id, version, package_sha256, git_commit_sha, manifest_json, capabilities_json, changelog, approval_status, approved_by, artifact_uri, size_bytes, created_by, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.appId,
        input.version,
        input.packageSha256,
        input.gitCommitSha ?? null,
        JSON.stringify(input.manifest),
        JSON.stringify(input.capabilities),
        input.changelog ?? null,
        input.approvalStatus,
        input.approvedBy ?? null,
        input.artifactUri,
        input.sizeBytes,
        input.createdBy,
        now,
      );
    return this.getReleaseById(id)!;
  }

  updateReleaseGitCommit(releaseId: string, gitCommitSha: string): HostedAppReleaseSummary {
    this.db.prepare('UPDATE app_releases SET git_commit_sha = ? WHERE id = ?').run(gitCommitSha, releaseId);
    return this.getReleaseById(releaseId)!;
  }

  updateReleaseApproval(releaseId: string, status: AppApprovalStatus, approvedBy?: string): HostedAppReleaseSummary {
    this.db
      .prepare('UPDATE app_releases SET approval_status = ?, approved_by = ? WHERE id = ?')
      .run(status, approvedBy ?? null, releaseId);
    return this.getReleaseById(releaseId)!;
  }

  // ---- Installs ----

  getInstallById(installId: string): HostedAppInstallSummary | null {
    const row = this.db
      .prepare(
        `SELECT i.*, a.slug AS app_slug, a.name AS app_name
         FROM app_installs i LEFT JOIN app_apps a ON a.id = i.app_id
         WHERE i.id = ?`,
      )
      .get(installId) as Record<string, unknown> | undefined;
    return row ? this.mapInstall(row) : null;
  }

  getInstallForUserApp(workspaceId: string, userId: string, appId: string): HostedAppInstallSummary | null {
    const row = this.db
      .prepare(
        `SELECT i.*, a.slug AS app_slug, a.name AS app_name
         FROM app_installs i LEFT JOIN app_apps a ON a.id = i.app_id
         WHERE i.workspace_id = ? AND i.user_id = ? AND i.app_id = ?`,
      )
      .get(workspaceId, userId, appId) as Record<string, unknown> | undefined;
    return row ? this.mapInstall(row) : null;
  }

  listInstalls(workspaceId: string, userId: string): HostedAppInstallSummary[] {
    const rows = this.db
      .prepare(
        `SELECT i.*, a.slug AS app_slug, a.name AS app_name
         FROM app_installs i LEFT JOIN app_apps a ON a.id = i.app_id
         WHERE i.workspace_id = ? AND i.user_id = ?
         ORDER BY i.pinned_to_sidebar DESC, i.updated_at_ms DESC`,
      )
      .all(workspaceId, userId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInstall(r));
  }

  upsertInstall(input: {
    workspaceId: string;
    userId: string;
    appId: string;
    installedVersion: string;
    channelFollow: AppChannel;
    approvedCapabilities: AppCapabilities;
    pinnedToSidebar?: boolean;
  }): HostedAppInstallSummary {
    const existing = this.getInstallForUserApp(input.workspaceId, input.userId, input.appId);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE app_installs
           SET installed_version = ?, channel_follow = ?, approved_capabilities_json = ?, pinned_to_sidebar = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.installedVersion,
          input.channelFollow,
          JSON.stringify(input.approvedCapabilities),
          input.pinnedToSidebar !== undefined ? (input.pinnedToSidebar ? 1 : 0) : existing.pinnedToSidebar ? 1 : 0,
          now,
          existing.id,
        );
      return this.getInstallById(existing.id)!;
    }
    const id = createPrefixedId(ID_PREFIXES.hostedAppInstall);
    this.db
      .prepare(
        `INSERT INTO app_installs
         (id, workspace_id, user_id, app_id, installed_version, channel_follow, approved_capabilities_json, pinned_to_sidebar, installed_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.userId,
        input.appId,
        input.installedVersion,
        input.channelFollow,
        JSON.stringify(input.approvedCapabilities),
        input.pinnedToSidebar ? 1 : 0,
        now,
        now,
      );
    return this.getInstallById(id)!;
  }

  setInstallPinned(installId: string, pinned: boolean): HostedAppInstallSummary {
    this.db
      .prepare('UPDATE app_installs SET pinned_to_sidebar = ?, updated_at_ms = ? WHERE id = ?')
      .run(pinned ? 1 : 0, Date.now(), installId);
    return this.getInstallById(installId)!;
  }

  deleteInstall(installId: string): boolean {
    const res = this.db.prepare('DELETE FROM app_installs WHERE id = ?').run(installId);
    return Number(res.changes) > 0;
  }

  // ---- Share Links ----

  createShareLink(input: {
    appId: string;
    tokenHash: string;
    targetKind: 'version' | 'channel';
    targetValue: string;
    accessPolicy: ShareAccessPolicy;
    passcodeHash?: string;
    expiresAtMs?: number;
    quotaMicros: number;
    rateLimitRpm: number;
    allowVisitorByok: boolean;
    createdBy: string;
  }): ShareLinkInternalRecord {
    const id = createPrefixedId(ID_PREFIXES.hostedAppShareLink);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO app_share_links
         (id, app_id, token_hash, target_kind, target_value, access_policy, passcode_hash, expires_at_ms, quota_micros, spent_micros, rate_limit_rpm, allow_visitor_byok, created_by, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.appId,
        input.tokenHash,
        input.targetKind,
        input.targetValue,
        input.accessPolicy,
        input.passcodeHash ?? null,
        input.expiresAtMs ?? null,
        input.quotaMicros,
        input.rateLimitRpm,
        input.allowVisitorByok ? 1 : 0,
        input.createdBy,
        now,
      );
    return this.getShareLinkById(id)!;
  }

  getShareLinkById(shareLinkId: string): ShareLinkInternalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM app_share_links WHERE id = ?')
      .get(shareLinkId) as Record<string, unknown> | undefined;
    return row ? this.mapShareLink(row) : null;
  }

  getShareLinkByTokenHash(tokenHash: string): ShareLinkInternalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM app_share_links WHERE token_hash = ?')
      .get(tokenHash) as Record<string, unknown> | undefined;
    return row ? this.mapShareLink(row) : null;
  }

  listShareLinks(appId: string): HostedAppShareLinkSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_share_links WHERE app_id = ? ORDER BY created_at_ms DESC')
      .all(appId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const { tokenHash: _t, passcodeHash: _p, ...pub } = this.mapShareLink(r);
      return pub;
    });
  }

  revokeShareLink(shareLinkId: string): boolean {
    const res = this.db
      .prepare('UPDATE app_share_links SET revoked_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL')
      .run(Date.now(), shareLinkId);
    return Number(res.changes) > 0;
  }

  /** Atomically charges share-link micro-USD spend; throws SHARE_QUOTA_EXCEEDED if cap reached (APP-09). */
  chargeShareLinkQuota(shareLinkId: string, deltaMicros: number): { spentMicros: number; quotaMicros: number } {
    if (!Number.isSafeInteger(deltaMicros) || deltaMicros < 0) {
      throw new RakkoError('INVALID_PARAMS', 'deltaMicros must be a non-negative safe integer');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT quota_micros, spent_micros, revoked_at_ms FROM app_share_links WHERE id = ?')
        .get(shareLinkId) as { quota_micros: number; spent_micros: number; revoked_at_ms: number | null } | undefined;
      if (!row || row.revoked_at_ms != null) {
        throw new RakkoError('UNAUTHORIZED', 'Share link is invalid or revoked');
      }
      const nextSpent = Number(row.spent_micros) + deltaMicros;
      const quota = Number(row.quota_micros);
      if (quota > 0 && nextSpent > quota) {
        throw new RakkoError('SHARE_QUOTA_EXCEEDED', 'Share link AI budget quota exceeded', {
          details: { spentMicros: Number(row.spent_micros), quotaMicros: quota },
        });
      }
      this.db.prepare('UPDATE app_share_links SET spent_micros = ? WHERE id = ?').run(nextSpent, shareLinkId);
      this.db.exec('COMMIT');
      return { spentMicros: nextSpent, quotaMicros: quota };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- L1: Isolated KV Storage (APP-06) ----

  kvGet(appId: string, scopeKey: string, key: string): AppKvEntry | null {
    const row = this.db
      .prepare('SELECT * FROM app_kv WHERE app_id = ? AND scope_key = ? AND k = ?')
      .get(appId, scopeKey, key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      appId: String(row.app_id),
      scopeKey: String(row.scope_key),
      key: String(row.k),
      value: JSON.parse(String(row.v_json)),
      sizeBytes: Number(row.size_bytes),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  kvList(appId: string, scopeKey: string, prefix = ''): AppKvEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM app_kv WHERE app_id = ? AND scope_key = ? AND k LIKE ? ORDER BY k ASC')
      .all(appId, scopeKey, `${prefix}%`) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      appId: String(row.app_id),
      scopeKey: String(row.scope_key),
      key: String(row.k),
      value: JSON.parse(String(row.v_json)),
      sizeBytes: Number(row.size_bytes),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  kvSetWithQuota(appId: string, scopeKey: string, key: string, value: unknown, maxBytes: number): AppKvEntry {
    const encoded = JSON.stringify(value ?? null);
    const sizeBytes = Buffer.byteLength(encoded, 'utf8');
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sumRow = this.db
        .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM app_kv WHERE app_id = ? AND scope_key = ? AND k != ?')
        .get(appId, scopeKey, key) as { total: number };
      const projected = Number(sumRow.total) + sizeBytes;
      if (projected > maxBytes) {
        throw new RakkoError('BUDGET_CAP_EXCEEDED', `KV storage quota exceeded (${projected} > ${maxBytes} bytes)`);
      }
      this.db
        .prepare(
          `INSERT INTO app_kv (app_id, scope_key, k, v_json, size_bytes, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(app_id, scope_key, k) DO UPDATE SET
             v_json = excluded.v_json,
             size_bytes = excluded.size_bytes,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(appId, scopeKey, key, encoded, sizeBytes, now);
      this.db.exec('COMMIT');
      return { appId, scopeKey, key, value: value ?? null, sizeBytes, updatedAtMs: now };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  kvDelete(appId: string, scopeKey: string, key: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_kv WHERE app_id = ? AND scope_key = ? AND k = ?')
      .run(appId, scopeKey, key);
    return Number(res.changes) > 0;
  }

  // ---- L2: Structured Records Storage (APP-06) ----

  recordCreateWithQuota(input: {
    appId: string;
    collection: string;
    scopeKey: string;
    authorRef: string;
    data: Record<string, unknown>;
    maxBytes: number;
  }): AppRecordEntry {
    const id = createPrefixedId(ID_PREFIXES.hostedAppRelease).replace('rel_', 'rec_');
    const encoded = JSON.stringify(input.data);
    const sizeBytes = Buffer.byteLength(encoded, 'utf8');
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sumRow = this.db
        .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM app_records WHERE app_id = ? AND scope_key = ?')
        .get(input.appId, input.scopeKey) as { total: number };
      const projected = Number(sumRow.total) + sizeBytes;
      if (projected > input.maxBytes) {
        throw new RakkoError('BUDGET_CAP_EXCEEDED', `Records storage quota exceeded (${projected} > ${input.maxBytes} bytes)`);
      }
      this.db
        .prepare(
          `INSERT INTO app_records (id, app_id, collection, scope_key, author_ref, data_json, size_bytes, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.appId, input.collection, input.scopeKey, input.authorRef, encoded, sizeBytes, now, now);
      this.db.exec('COMMIT');
      return {
        id,
        appId: input.appId,
        collection: input.collection,
        scopeKey: input.scopeKey,
        authorRef: input.authorRef,
        data: input.data,
        sizeBytes,
        createdAtMs: now,
        updatedAtMs: now,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recordQuery(input: {
    appId: string;
    collection: string;
    scopeKey: string;
    where?: Record<string, unknown>;
    orderDir?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  }): AppRecordEntry[] {
    const dir = input.orderDir === 'asc' ? 'ASC' : 'DESC';
    const rows = this.db
      .prepare(
        `SELECT * FROM app_records
         WHERE app_id = ? AND collection = ? AND scope_key = ?
         ORDER BY created_at_ms ${dir}`,
      )
      .all(input.appId, input.collection, input.scopeKey) as Array<Record<string, unknown>>;

    let list: AppRecordEntry[] = rows.map((row) => ({
      id: String(row.id),
      appId: String(row.app_id),
      collection: String(row.collection),
      scopeKey: String(row.scope_key),
      authorRef: String(row.author_ref),
      data: JSON.parse(String(row.data_json)) as Record<string, unknown>,
      sizeBytes: Number(row.size_bytes),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }));

    if (input.where && Object.keys(input.where).length > 0) {
      list = list.filter((rec) =>
        Object.entries(input.where!).every(([k, v]) => rec.data[k] === v),
      );
    }

    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.min(500, Math.max(1, input.limit ?? 50));
    return list.slice(offset, offset + limit);
  }

  recordDelete(appId: string, scopeKey: string, recordId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_records WHERE id = ? AND app_id = ? AND scope_key = ?')
      .run(recordId, appId, scopeKey);
    return Number(res.changes) > 0;
  }

  // ---- L3: Binary Files Storage (APP-06) ----

  fileCreateWithQuota(input: {
    appId: string;
    scopeKey: string;
    filename: string;
    mimeType: string;
    sha256: string;
    sizeBytes: number;
    storageUri: string;
    expiresAtMs?: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  }): AppFileEntry {
    if (input.sizeBytes > input.maxFileBytes) {
      throw new RakkoError(
        'BUDGET_CAP_EXCEEDED',
        `File exceeds maxFileMb limit (${input.sizeBytes} > ${input.maxFileBytes} bytes)`,
      );
    }
    const id = createPrefixedId(ID_PREFIXES.kbDocument).replace('doc_', 'fil_');
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sumRow = this.db
        .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM app_files WHERE app_id = ? AND scope_key = ?')
        .get(input.appId, input.scopeKey) as { total: number };
      const projected = Number(sumRow.total) + input.sizeBytes;
      if (projected > input.maxTotalBytes) {
        throw new RakkoError(
          'BUDGET_CAP_EXCEEDED',
          `Total files quota exceeded (${projected} > ${input.maxTotalBytes} bytes)`,
        );
      }
      this.db
        .prepare(
          `INSERT INTO app_files (id, app_id, scope_key, filename, mime_type, sha256, size_bytes, storage_uri, expires_at_ms, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.appId,
          input.scopeKey,
          input.filename,
          input.mimeType,
          input.sha256,
          input.sizeBytes,
          input.storageUri,
          input.expiresAtMs ?? null,
          now,
        );
      this.db.exec('COMMIT');
      return {
        id,
        appId: input.appId,
        scopeKey: input.scopeKey,
        filename: input.filename,
        mimeType: input.mimeType,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        storageUri: input.storageUri,
        ...(input.expiresAtMs != null ? { expiresAtMs: input.expiresAtMs } : {}),
        createdAtMs: now,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  fileGet(appId: string, scopeKey: string, fileId: string): AppFileEntry | null {
    const row = this.db
      .prepare('SELECT * FROM app_files WHERE id = ? AND app_id = ? AND scope_key = ?')
      .get(fileId, appId, scopeKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      appId: String(row.app_id),
      scopeKey: String(row.scope_key),
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      sha256: String(row.sha256),
      sizeBytes: Number(row.size_bytes),
      storageUri: String(row.storage_uri),
      ...(row.expires_at_ms != null ? { expiresAtMs: Number(row.expires_at_ms) } : {}),
      createdAtMs: Number(row.created_at_ms),
    };
  }

  fileList(appId: string, scopeKey: string): AppFileEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM app_files WHERE app_id = ? AND scope_key = ? ORDER BY created_at_ms DESC')
      .all(appId, scopeKey) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      appId: String(row.app_id),
      scopeKey: String(row.scope_key),
      filename: String(row.filename),
      mimeType: String(row.mime_type),
      sha256: String(row.sha256),
      sizeBytes: Number(row.size_bytes),
      storageUri: String(row.storage_uri),
      ...(row.expires_at_ms != null ? { expiresAtMs: Number(row.expires_at_ms) } : {}),
      createdAtMs: Number(row.created_at_ms),
    }));
  }

  fileDelete(appId: string, scopeKey: string, fileId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_files WHERE id = ? AND app_id = ? AND scope_key = ?')
      .run(fileId, appId, scopeKey);
    return Number(res.changes) > 0;
  }

  // ---- Spaces, Git Providers & Git Bindings (APP-11) ----

  getSpaceById(spaceId: string): AppSpaceSummary | null {
    const row = this.db.prepare('SELECT * FROM app_spaces WHERE id = ?').get(spaceId) as Record<string, unknown> | undefined;
    return row ? this.mapSpace(row) : null;
  }

  getSpaceBySlug(workspaceId: string, slug: string): AppSpaceSummary | null {
    const row = this.db
      .prepare('SELECT * FROM app_spaces WHERE workspace_id = ? AND slug = ?')
      .get(workspaceId, slug) as Record<string, unknown> | undefined;
    return row ? this.mapSpace(row) : null;
  }

  listSpaces(workspaceId: string): AppSpaceSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_spaces WHERE workspace_id = ? ORDER BY created_at_ms ASC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSpace(r));
  }

  upsertSpace(input: {
    id?: string;
    orgId: string;
    workspaceId: string;
    ownerUserId: string;
    slug: string;
    name: string;
    description?: string;
    gitProviderId?: string | null;
    gitNamespace?: string | null;
    defaultRepoVisibility?: GitRepoVisibility;
    autoSyncDefault?: boolean;
  }): AppSpaceSummary {
    const existing = input.id ? this.getSpaceById(input.id) : this.getSpaceBySlug(input.workspaceId, input.slug);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE app_spaces
           SET name = ?, description = ?, git_provider_id = ?, git_namespace = ?, default_repo_visibility = ?, auto_sync_default = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          input.description ?? existing.description ?? null,
          input.gitProviderId === undefined ? (existing.gitProviderId ?? null) : input.gitProviderId,
          input.gitNamespace === undefined ? (existing.gitNamespace ?? null) : input.gitNamespace,
          input.defaultRepoVisibility ?? existing.defaultRepoVisibility,
          input.autoSyncDefault !== undefined ? (input.autoSyncDefault ? 1 : 0) : existing.autoSyncDefault ? 1 : 0,
          now,
          existing.id,
        );
      return this.getSpaceById(existing.id)!;
    }
    const id = createPrefixedId(ID_PREFIXES.hostedApp).replace('app_', 'spc_');
    this.db
      .prepare(
        `INSERT INTO app_spaces
         (id, org_id, workspace_id, owner_user_id, slug, name, description, git_provider_id, git_namespace, default_repo_visibility, auto_sync_default, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.orgId,
        input.workspaceId,
        input.ownerUserId,
        input.slug,
        input.name,
        input.description ?? null,
        input.gitProviderId ?? null,
        input.gitNamespace ?? null,
        input.defaultRepoVisibility ?? 'private',
        input.autoSyncDefault === false ? 0 : 1,
        now,
        now,
      );
    return this.getSpaceById(id)!;
  }

  getGitProviderById(providerId: string): GitProviderInternalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM app_git_providers WHERE id = ?')
      .get(providerId) as Record<string, unknown> | undefined;
    return row ? this.mapGitProvider(row) : null;
  }

  listGitProviders(workspaceId: string): AppGitProviderSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_git_providers WHERE workspace_id = ? ORDER BY updated_at_ms DESC')
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const { encryptedToken: _e, ...pub } = this.mapGitProvider(r);
      return pub;
    });
  }

  upsertGitProvider(input: {
    id?: string;
    workspaceId: string;
    kind: GitProviderKind;
    name: string;
    apiBaseUrl: string;
    webBaseUrl: string;
    defaultNamespace: string;
    defaultVisibility: GitRepoVisibility;
    encryptedToken?: string;
  }): AppGitProviderSummary {
    const existing = input.id ? this.getGitProviderById(input.id) : null;
    const now = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE app_git_providers
           SET kind = ?, name = ?, api_base_url = ?, web_base_url = ?, default_namespace = ?, default_visibility = ?, encrypted_token = COALESCE(?, encrypted_token), updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.kind,
          input.name,
          input.apiBaseUrl,
          input.webBaseUrl,
          input.defaultNamespace,
          input.defaultVisibility,
          input.encryptedToken ?? null,
          now,
          existing.id,
        );
      const { encryptedToken: _e, ...pub } = this.getGitProviderById(existing.id)!;
      return pub;
    }
    const id = createPrefixedId(ID_PREFIXES.hostedApp).replace('app_', 'git_');
    this.db
      .prepare(
        `INSERT INTO app_git_providers
         (id, workspace_id, kind, name, api_base_url, web_base_url, default_namespace, default_visibility, encrypted_token, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.kind,
        input.name,
        input.apiBaseUrl,
        input.webBaseUrl,
        input.defaultNamespace,
        input.defaultVisibility,
        input.encryptedToken ?? null,
        now,
        now,
      );
    const { encryptedToken: _e, ...pub } = this.getGitProviderById(id)!;
    return pub;
  }

  deleteGitProvider(workspaceId: string, providerId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM app_git_providers WHERE id = ? AND workspace_id = ?')
      .run(providerId, workspaceId);
    return Number(res.changes) > 0;
  }

  getGitBindingByAppId(appId: string): AppGitBindingSummary | null {
    const row = this.db
      .prepare('SELECT * FROM app_git_bindings WHERE app_id = ?')
      .get(appId) as Record<string, unknown> | undefined;
    return row ? this.mapGitBinding(row) : null;
  }

  listGitBindings(workspaceId: string): AppGitBindingSummary[] {
    const rows = this.db
      .prepare(
        `SELECT b.* FROM app_git_bindings b
         INNER JOIN app_apps a ON a.id = b.app_id
         WHERE a.workspace_id = ?
         ORDER BY b.updated_at_ms DESC`,
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGitBinding(r));
  }

  listAllAutoSyncBindings(): AppGitBindingSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM app_git_bindings WHERE auto_sync = 1')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGitBinding(r));
  }

  upsertGitBinding(input: {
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
    lastError?: string | null;
  }): AppGitBindingSummary {
    const existing = this.getGitBindingByAppId(input.appId);
    const now = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE app_git_bindings
           SET space_id = ?, provider_id = ?, provider_kind = ?, repo_full_name = ?, repo_web_url = ?, repo_clone_url = ?, local_dir = ?, draft_branch = ?, default_branch = ?, auto_sync = ?, sync_status = ?, last_commit_sha = ?, last_tag = ?, last_sync_at_ms = ?, last_error = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          input.spaceId,
          input.providerId ?? null,
          input.providerKind ?? null,
          input.repoFullName,
          input.repoWebUrl,
          input.repoCloneUrl,
          input.localDir,
          input.draftBranch,
          input.defaultBranch,
          input.autoSync ? 1 : 0,
          input.syncStatus,
          input.lastCommitSha ?? existing.lastCommitSha ?? null,
          input.lastTag ?? existing.lastTag ?? null,
          input.lastSyncAtMs ?? existing.lastSyncAtMs ?? null,
          input.lastError === undefined ? (existing.lastError ?? null) : input.lastError,
          now,
          existing.id,
        );
      return this.getGitBindingByAppId(input.appId)!;
    }
    const id = createPrefixedId(ID_PREFIXES.hostedApp).replace('app_', 'bnd_');
    this.db
      .prepare(
        `INSERT INTO app_git_bindings
         (id, app_id, space_id, provider_id, provider_kind, repo_full_name, repo_web_url, repo_clone_url, local_dir, draft_branch, default_branch, auto_sync, sync_status, last_commit_sha, last_tag, last_sync_at_ms, last_error, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.appId,
        input.spaceId,
        input.providerId ?? null,
        input.providerKind ?? null,
        input.repoFullName,
        input.repoWebUrl,
        input.repoCloneUrl,
        input.localDir,
        input.draftBranch,
        input.defaultBranch,
        input.autoSync ? 1 : 0,
        input.syncStatus,
        input.lastCommitSha ?? null,
        input.lastTag ?? null,
        input.lastSyncAtMs ?? null,
        input.lastError ?? null,
        now,
        now,
      );
    return this.getGitBindingByAppId(input.appId)!;
  }

  updateGitBindingSyncState(
    appId: string,
    patch: {
      autoSync?: boolean;
      syncStatus?: AppGitSyncStatus;
      lastCommitSha?: string;
      lastTag?: string;
      lastSyncAtMs?: number;
      lastError?: string | null;
    },
  ): AppGitBindingSummary | null {
    const existing = this.getGitBindingByAppId(appId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE app_git_bindings
         SET auto_sync = ?, sync_status = ?, last_commit_sha = ?, last_tag = ?, last_sync_at_ms = ?, last_error = ?, updated_at_ms = ?
         WHERE app_id = ?`,
      )
      .run(
        patch.autoSync !== undefined ? (patch.autoSync ? 1 : 0) : existing.autoSync ? 1 : 0,
        patch.syncStatus ?? existing.syncStatus,
        patch.lastCommitSha ?? existing.lastCommitSha ?? null,
        patch.lastTag ?? existing.lastTag ?? null,
        patch.lastSyncAtMs ?? existing.lastSyncAtMs ?? null,
        patch.lastError === undefined ? (existing.lastError ?? null) : patch.lastError,
        Date.now(),
        appId,
      );
    return this.getGitBindingByAppId(appId);
  }

  appendOutbox(eventId: string, topic: string, payload: unknown): void {
    this.db
      .prepare('INSERT INTO app_outbox_events (event_id, topic, payload_json, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(eventId, topic, JSON.stringify(payload), Date.now());
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
