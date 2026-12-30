import electron = require('electron');
import type {
  DesktopDeepLinkTarget,
  DesktopNotificationPayload,
  DesktopPreferences,
  LocalNodeRegistrationConfig,
} from '@rakko/contracts';
import type { DesktopBridge, SaveCloudProfileInput } from '@rakko/ui-host-sdk';

const { contextBridge, ipcRenderer } = electron;

const bridge: DesktopBridge = {
  isDesktop: true,
  getBootstrap: () => ipcRenderer.invoke('desktop:getBootstrap'),
  getRuntimeInfo: () => ipcRenderer.invoke('desktop:getRuntimeInfo'),
  restartLocalDaemon: () => ipcRenderer.invoke('desktop:restartLocalDaemon'),

  pickDirectory: (opts) => ipcRenderer.invoke('desktop:pickDirectory', opts),
  pickFiles: (opts) => ipcRenderer.invoke('desktop:pickFiles', opts),
  openExternal: (url) => ipcRenderer.invoke('desktop:openExternal', url),
  openPathInExplorer: (targetPath: string) => ipcRenderer.invoke('desktop:openPathInExplorer', targetPath),
  relocateDataDir: (input) => ipcRenderer.invoke('desktop:relocateDataDir', input),

  notify: (payload: DesktopNotificationPayload) => ipcRenderer.invoke('desktop:notify', payload),
  setTrayBadge: (input) => ipcRenderer.invoke('desktop:setTrayBadge', input),
  updatePreferences: (patch: Partial<DesktopPreferences>) => ipcRenderer.invoke('desktop:updatePreferences', patch),
  checkForUpdates: (manifestUrl?: string) => ipcRenderer.invoke('desktop:checkForUpdates', manifestUrl),
  onDeepLink: (listener: (target: DesktopDeepLinkTarget) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, target: DesktopDeepLinkTarget) => {
      listener(target);
    };
    ipcRenderer.on('desktop:deep-link', handler);
    return () => {
      ipcRenderer.removeListener('desktop:deep-link', handler);
    };
  },

  listProfiles: () => ipcRenderer.invoke('desktop:listProfiles'),
  saveCloudProfile: (input: SaveCloudProfileInput) => ipcRenderer.invoke('desktop:saveCloudProfile', input),
  deleteProfile: (profileId: string) => ipcRenderer.invoke('desktop:deleteProfile', profileId),
  switchProfile: (profileId: string) => ipcRenderer.invoke('desktop:switchProfile', profileId),
  probeControlPlane: (httpBaseUrl: string, token?: string) =>
    ipcRenderer.invoke('desktop:probeControlPlane', httpBaseUrl, token),
  updateLocalNodeRegistration: (profileId: string, config: LocalNodeRegistrationConfig) =>
    ipcRenderer.invoke('desktop:updateLocalNodeRegistration', profileId, config),

  windowMinimize: () => ipcRenderer.invoke('desktop:windowMinimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('desktop:windowToggleMaximize'),
  windowClose: () => ipcRenderer.invoke('desktop:windowClose'),
  windowIsMaximized: () => ipcRenderer.invoke('desktop:windowIsMaximized'),
  onWindowStateChange: (listener: (state: { maximized: boolean }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: { maximized: boolean }) => {
      listener(state);
    };
    ipcRenderer.on('desktop:windowStateChanged', handler);
    return () => {
      ipcRenderer.removeListener('desktop:windowStateChanged', handler);
    };
  },
};

contextBridge.exposeInMainWorld('rakkoDesktop', bridge);
