import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ControlPlaneProfileSchema,
  DesktopPreferencesSchema,
  LocalNodeRegistrationConfigSchema,
  type ControlPlaneProfile,
  type DesktopPreferences,
  type LocalNodeRegistrationConfig,
} from '@rakko/contracts';
import type { DesktopProbeResult, SaveCloudProfileInput } from '@rakko/ui-host-sdk';
import type { SecureVault } from './secure-vault.js';

export const LOCAL_SOLO_PROFILE_ID = 'local_solo';

interface PersistedDesktopConfig {
  version: 1;
  activeProfileId: string;
  cloudProfiles: ControlPlaneProfile[];
  preferences: DesktopPreferences;
}

function vaultKeyFor(profileId: string): string {
  return `profile:${profileId}`;
}

function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('Control plane HTTP URL must start with http:// or https://');
  }
  return trimmed;
}

function normalizeWsUrl(raw: string, fallbackHttp: string): string {
  const trimmed = raw.trim();
  if (trimmed) {
    if (!/^wss?:\/\//i.test(trimmed)) {
      throw new Error('Control plane WebSocket URL must start with ws:// or wss://');
    }
    return trimmed;
  }
  const u = new URL(fallbackHttp);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  return u.toString();
}

/**
 * Persists non-secret dual-mode control plane profiles (Local Solo + Cloud Team) and desktop preferences.
 * Credentials are NEVER stored here; they live exclusively in SecureVault (DPAPI / Keychain).
 */
export class DesktopProfileStore {
  private readonly filePath: string;
  private readonly vault: SecureVault;
  private activeProfileId: string = LOCAL_SOLO_PROFILE_ID;
  private cloudProfiles: ControlPlaneProfile[] = [];
  private preferences: DesktopPreferences = DesktopPreferencesSchema.parse({});
  private localDaemonPort = 3741;

  constructor(dataDir: string, vault: SecureVault) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'desktop-config.json');
    this.vault = vault;
    this.load();
  }

  setLocalDaemonPort(port: number): void {
    if (Number.isInteger(port) && port > 0) {
      this.localDaemonPort = port;
    }
  }

  private buildLocalSoloProfile(): ControlPlaneProfile {
    return {
      id: LOCAL_SOLO_PROFILE_ID,
      kind: 'local_solo',
      name: '本机 Solo 工作区',
      wsUrl: `ws://127.0.0.1:${this.localDaemonPort}/ws`,
      httpBaseUrl: `http://127.0.0.1:${this.localDaemonPort}`,
      workspaceName: os.hostname(),
      hasStoredCredential: this.vault.has(vaultKeyFor(LOCAL_SOLO_PROFILE_ID)),
    };
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PersistedDesktopConfig>;
      if (raw.preferences) {
        const parsedPrefs = DesktopPreferencesSchema.safeParse(raw.preferences);
        if (parsedPrefs.success) this.preferences = parsedPrefs.data;
      }
      if (Array.isArray(raw.cloudProfiles)) {
        this.cloudProfiles = raw.cloudProfiles
          .map((item) => ControlPlaneProfileSchema.safeParse(item))
          .filter((res): res is { success: true; data: ControlPlaneProfile } => res.success)
          .map((res) => res.data)
          .filter((p) => p.kind === 'cloud_team' && p.id !== LOCAL_SOLO_PROFILE_ID);
      }
      if (typeof raw.activeProfileId === 'string' && raw.activeProfileId.trim()) {
        const exists =
          raw.activeProfileId === LOCAL_SOLO_PROFILE_ID ||
          this.cloudProfiles.some((p) => p.id === raw.activeProfileId);
        this.activeProfileId = exists ? raw.activeProfileId : LOCAL_SOLO_PROFILE_ID;
      }
    } catch {
      // Corrupt config falls back cleanly to safe Local Solo defaults
    }
  }

  private persist(): void {
    const payload: PersistedDesktopConfig = {
      version: 1,
      activeProfileId: this.activeProfileId,
      cloudProfiles: this.cloudProfiles,
      preferences: this.preferences,
    };
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  getPreferences(): DesktopPreferences {
    return { ...this.preferences };
  }

  updatePreferences(patch: Partial<DesktopPreferences>): DesktopPreferences {
    this.preferences = DesktopPreferencesSchema.parse({
      ...this.preferences,
      ...patch,
    });
    this.persist();
    return this.getPreferences();
  }

  listProfiles(): { activeProfileId: string; profiles: ControlPlaneProfile[] } {
    const local = this.buildLocalSoloProfile();
    const clouds = this.cloudProfiles.map((p) => ({
      ...p,
      hasStoredCredential: this.vault.has(vaultKeyFor(p.id)),
    }));
    return {
      activeProfileId: this.activeProfileId,
      profiles: [local, ...clouds],
    };
  }

  getActiveProfile(): ControlPlaneProfile {
    const { profiles } = this.listProfiles();
    return profiles.find((p) => p.id === this.activeProfileId) ?? profiles[0]!;
  }

  getTokenForProfile(profileId: string): string {
    if (profileId === LOCAL_SOLO_PROFILE_ID) {
      return this.vault.getOrCreateLocalAccessToken(vaultKeyFor(LOCAL_SOLO_PROFILE_ID));
    }
    return this.vault.get(vaultKeyFor(profileId)) ?? '';
  }

  saveCloudProfile(input: SaveCloudProfileInput): ControlPlaneProfile {
    const name = input.name.trim();
    if (!name) throw new Error('Profile name is required');
    const httpBaseUrl = normalizeHttpUrl(input.httpBaseUrl);
    const wsUrl = normalizeWsUrl(input.wsUrl, httpBaseUrl);
    const id = input.id && input.id !== LOCAL_SOLO_PROFILE_ID
      ? input.id.trim()
      : `cloud_${crypto.randomBytes(6).toString('hex')}`;

    const existingIdx = this.cloudProfiles.findIndex((p) => p.id === id);
    const existing = existingIdx >= 0 ? this.cloudProfiles[existingIdx] : undefined;

    if (input.token !== undefined && input.token.trim().length > 0) {
      this.vault.set(vaultKeyFor(id), input.token.trim());
    }

    const rawNodeReg = input.nodeRegistration ?? existing?.nodeRegistration ?? {
      enabled: false,
      shareMode: 'personal' as const,
      nodeName: os.hostname() || 'My Desktop Node',
      requireGuestSandbox: true,
    };
    const parsedNodeReg = LocalNodeRegistrationConfigSchema.parse({
      ...rawNodeReg,
      // Invariant #5: member_shared MUST enforce guest sandbox isolation
      requireGuestSandbox: rawNodeReg.shareMode === 'member_shared' ? true : rawNodeReg.requireGuestSandbox,
    });

    const profile: ControlPlaneProfile = ControlPlaneProfileSchema.parse({
      id,
      kind: 'cloud_team',
      name,
      wsUrl,
      httpBaseUrl,
      ...(input.orgName?.trim() ? { orgName: input.orgName.trim() } : existing?.orgName ? { orgName: existing.orgName } : {}),
      ...(input.workspaceName?.trim()
        ? { workspaceName: input.workspaceName.trim() }
        : existing?.workspaceName
          ? { workspaceName: existing.workspaceName }
          : {}),
      hasStoredCredential: this.vault.has(vaultKeyFor(id)),
      nodeRegistration: parsedNodeReg,
      ...(existing?.lastConnectedAtMs ? { lastConnectedAtMs: existing.lastConnectedAtMs } : {}),
    });

    if (existingIdx >= 0) {
      this.cloudProfiles[existingIdx] = profile;
    } else {
      this.cloudProfiles.push(profile);
    }
    this.persist();
    return profile;
  }

  deleteProfile(profileId: string): { activeProfileId: string; profiles: ControlPlaneProfile[] } {
    if (profileId === LOCAL_SOLO_PROFILE_ID) {
      throw new Error('Cannot delete built-in Local Solo profile');
    }
    this.cloudProfiles = this.cloudProfiles.filter((p) => p.id !== profileId);
    this.vault.delete(vaultKeyFor(profileId));
    if (this.activeProfileId === profileId) {
      this.activeProfileId = LOCAL_SOLO_PROFILE_ID;
    }
    this.persist();
    return this.listProfiles();
  }

  switchProfile(profileId: string): ControlPlaneProfile {
    const { profiles } = this.listProfiles();
    const target = profiles.find((p) => p.id === profileId);
    if (!target) {
      throw new Error(`Control plane profile "${profileId}" not found`);
    }
    this.activeProfileId = target.id;
    if (target.kind === 'cloud_team') {
      const idx = this.cloudProfiles.findIndex((p) => p.id === target.id);
      if (idx >= 0) {
        this.cloudProfiles[idx] = { ...this.cloudProfiles[idx]!, lastConnectedAtMs: Date.now() };
      }
    }
    this.persist();
    return this.getActiveProfile();
  }

  updateLocalNodeRegistration(profileId: string, config: LocalNodeRegistrationConfig): ControlPlaneProfile {
    if (profileId === LOCAL_SOLO_PROFILE_ID) {
      throw new Error('Local node registration only applies to cloud team profiles');
    }
    const idx = this.cloudProfiles.findIndex((p) => p.id === profileId);
    if (idx < 0) {
      throw new Error(`Cloud profile "${profileId}" not found`);
    }
    const sanitized = LocalNodeRegistrationConfigSchema.parse({
      ...config,
      // Invariant #5: hard-enforce guest sandbox whenever shared with other members
      requireGuestSandbox: config.shareMode === 'member_shared' ? true : config.requireGuestSandbox,
      ...(config.enabled && !config.registeredNodeId
        ? { registeredNodeId: `nod_${crypto.randomBytes(6).toString('hex')}`, lastRegisteredAtMs: Date.now() }
        : {}),
    });
    const updated: ControlPlaneProfile = {
      ...this.cloudProfiles[idx]!,
      nodeRegistration: sanitized,
      hasStoredCredential: this.vault.has(vaultKeyFor(profileId)),
    };
    this.cloudProfiles[idx] = updated;
    this.persist();
    return updated;
  }
}

export async function probeControlPlaneHealth(
  httpBaseUrl: string,
  token?: string,
  timeoutMs = 5000,
): Promise<DesktopProbeResult> {
  const started = Date.now();
  try {
    const base = normalizeHttpUrl(httpBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (token?.trim()) headers.authorization = `Bearer ${token.trim()}`;
      const res = await fetch(`${base}/healthz`, { method: 'GET', headers, signal: controller.signal });
      let mode: string | undefined;
      try {
        const body = (await res.json()) as { mode?: string };
        if (typeof body?.mode === 'string') mode = body.mode;
      } catch {
        // Non-JSON healthz still succeeds on 2xx
      }
      return {
        ok: res.ok,
        statusCode: res.status,
        ...(mode ? { mode } : {}),
        latencyMs: Date.now() - started,
        ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
