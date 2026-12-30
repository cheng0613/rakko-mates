import type {
  ControlPlaneProfile,
  DesktopBootstrap,
  DesktopDeepLinkTarget,
  DesktopNotificationPayload,
  DesktopPreferences,
  DesktopRelocateDataDirResult,
  DesktopRuntimeSlotInfo,
  DesktopUpdateStatus,
  LocalNodeRegistrationConfig,
} from '@rakko/contracts';

export interface SaveCloudProfileInput {
  id?: string;
  name: string;
  wsUrl: string;
  httpBaseUrl: string;
  token?: string;
  orgName?: string;
  workspaceName?: string;
  nodeRegistration?: LocalNodeRegistrationConfig;
}

export interface DesktopProbeResult {
  ok: boolean;
  statusCode?: number;
  mode?: string;
  latencyMs: number;
  error?: string;
}

/**
 * Zero-Electron-dependency preload bridge contract injected by apps/desktop into window.rakkoDesktop.
 * In plain browser mode getDesktopBridge() returns null and apps/web degrades gracefully.
 */
export interface DesktopBridge {
  readonly isDesktop: true;
  getBootstrap(): Promise<DesktopBootstrap>;
  getRuntimeInfo(): Promise<DesktopRuntimeSlotInfo>;
  restartLocalDaemon(): Promise<DesktopBootstrap>;

  // Native dialogs (C1-01)
  pickDirectory(opts?: { title?: string; defaultPath?: string }): Promise<string | null>;
  pickFiles(opts?: { title?: string; defaultPath?: string; multi?: boolean }): Promise<string[]>;
  openExternal(url: string): Promise<boolean>;
  openPathInExplorer(targetPath: string): Promise<boolean>;
  relocateDataDir(input: { targetDir: string; mode: 'migrate' | 'switch' }): Promise<DesktopRelocateDataDirResult>;

  // Native OS notifications, tray badge & global hotkeys (C1-02)
  notify(payload: DesktopNotificationPayload): Promise<{ delivered: boolean }>;
  setTrayBadge(input: { attentionCount: number; statusLabel?: string }): Promise<void>;
  updatePreferences(patch: Partial<DesktopPreferences>): Promise<{
    preferences: DesktopPreferences;
    hotkeyRegistered: boolean;
    hotkeyError?: string;
  }>;
  checkForUpdates(manifestUrl?: string): Promise<DesktopUpdateStatus>;
  onDeepLink(listener: (target: DesktopDeepLinkTarget) => void): () => void;

  // Local Solo <-> Cloud Team dual-mode switcher (C1-03)
  listProfiles(): Promise<{ activeProfileId: string; profiles: ControlPlaneProfile[] }>;
  saveCloudProfile(input: SaveCloudProfileInput): Promise<ControlPlaneProfile>;
  deleteProfile(profileId: string): Promise<{ activeProfileId: string; profiles: ControlPlaneProfile[] }>;
  switchProfile(profileId: string): Promise<DesktopBootstrap>;
  probeControlPlane(httpBaseUrl: string, token?: string): Promise<DesktopProbeResult>;
  updateLocalNodeRegistration(
    profileId: string,
    config: LocalNodeRegistrationConfig,
  ): Promise<ControlPlaneProfile>;

  // Custom frameless window controls (Windows/Linux)
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<boolean>;
  windowClose(): Promise<void>;
  windowIsMaximized(): Promise<boolean>;
  onWindowStateChange(listener: (state: { maximized: boolean }) => void): () => void;
}

export function getDesktopBridge(): DesktopBridge | null {
  const g = globalThis as { rakkoDesktop?: DesktopBridge };
  const candidate = g.rakkoDesktop;
  return candidate && candidate.isDesktop === true ? candidate : null;
}
