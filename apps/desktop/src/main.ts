import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import type {
  DesktopBootstrap,
  DesktopDeepLinkTarget,
  DesktopNotificationPayload,
  DesktopPreferences,
  DesktopRelocateDataDirResult,
  LocalNodeRegistrationConfig,
} from '@rakko/contracts';
import type { SaveCloudProfileInput } from '@rakko/ui-host-sdk';
import {
  executeRelocateDataDirTransaction,
  isPathInsideOrEqual,
  resolveDesktopDataDir,
} from './bootstrap-paths.js';
import {
  DesktopProfileStore,
  LOCAL_SOLO_PROFILE_ID,
  probeControlPlaneHealth,
} from './profile-store.js';
import { ManagedDaemonSupervisor } from './runtime-supervisor.js';
import { createVaultCryptoBackend, SecureVault } from './secure-vault.js';
import { buildRakkoTrayIconPng } from './tray-icon.js';
import { checkUpdateManifest } from './update-checker.js';

const IS_SMOKE_TEST = process.argv.includes('--smoke-test');

// Enforce single-instance guard (C1-01) except during explicit smoke tests with isolated userData
if (IS_SMOKE_TEST && process.env.RAKKO_DESKTOP_USER_DATA) {
  app.setPath('userData', process.env.RAKKO_DESKTOP_USER_DATA);
}

const gotSingleInstanceLock = IS_SMOKE_TEST ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function resolveWorkspacePaths(): {
  workspaceRoot: string;
  daemonCliPath: string;
  webDistDir: string;
  dataDir: string;
} {
  const userDataDir = app.getPath('userData');
  const dataDir = resolveDesktopDataDir(userDataDir, process.env.RAKKO_DATA_DIR);
  const packagedResources = app.isPackaged ? process.resourcesPath : null;
  if (packagedResources) {
    const stageRoot = path.join(packagedResources, 'rakko-runtime');
    return {
      workspaceRoot: stageRoot,
      daemonCliPath: path.join(stageRoot, 'apps', 'solo-daemon', 'dist', 'cli.js'),
      webDistDir: path.join(stageRoot, 'apps', 'web', 'dist'),
      dataDir,
    };
  }
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  return {
    workspaceRoot: repoRoot,
    daemonCliPath: path.join(repoRoot, 'apps', 'solo-daemon', 'dist', 'cli.js'),
    webDistDir: path.join(repoRoot, 'apps', 'web', 'dist'),
    dataDir,
  };
}

let activeDataDir = '';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let supervisor: ManagedDaemonSupervisor | null = null;
let profileStore: DesktopProfileStore | null = null;
let vault: SecureVault | null = null;
let isQuitting = false;
let currentAttentionCount = 0;
let currentStatusLabel = '就绪';
let registeredHotkey = '';
let pendingDeepLink: DesktopDeepLinkTarget | null = null;

function focusMainWindow(deepLink?: DesktopDeepLinkTarget): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (deepLink) {
    if (mainWindow.webContents.isLoading()) {
      pendingDeepLink = deepLink;
    } else {
      mainWindow.webContents.send('desktop:deep-link', deepLink);
    }
  }
}

function toggleMainWindowVisibility(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    focusMainWindow();
  }
}

function applyGlobalHotkey(hotkey: string): { ok: boolean; error?: string } {
  if (registeredHotkey) {
    try {
      globalShortcut.unregister(registeredHotkey);
    } catch {
      // Ignore
    }
    registeredHotkey = '';
  }
  const trimmed = hotkey.trim();
  if (!trimmed) return { ok: true };
  try {
    const ok = globalShortcut.register(trimmed, () => {
      toggleMainWindowVisibility();
    });
    if (ok) {
      registeredHotkey = trimmed;
      return { ok: true };
    }
    return { ok: false, error: `全局快捷键 "${trimmed}" 已被其他程序占用` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function applyOpenAtLogin(openAtLogin: boolean): void {
  if (IS_SMOKE_TEST) return;
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try {
    app.setLoginItemSettings({ openAtLogin });
  } catch {
    // Non-fatal in unpackaged dev mode
  }
}

function buildBootstrapPayload(): DesktopBootstrap {
  if (!profileStore || !supervisor) {
    throw new Error('Desktop shell not initialized');
  }
  const { activeProfileId, profiles } = profileStore.listProfiles();
  const activeProfile = profileStore.getActiveProfile();
  const activeToken = profileStore.getTokenForProfile(activeProfileId);
  return {
    isDesktop: true,
    activeProfileId,
    activeProfile,
    activeToken,
    profiles,
    preferences: profileStore.getPreferences(),
    runtime: supervisor.getInfo(),
  };
}

function rebuildTrayMenu(): void {
  if (!tray || !profileStore) return;
  const { activeProfileId, profiles } = profileStore.listProfiles();
  const prefs = profileStore.getPreferences();
  const active = profiles.find((p) => p.id === activeProfileId);

  const icon = nativeImage.createFromBuffer(buildRakkoTrayIconPng(currentAttentionCount > 0));
  tray.setImage(icon);
  tray.setToolTip(
    `Rakko Mates · ${active?.name ?? '本机 Solo'} (${currentStatusLabel})${
      currentAttentionCount > 0 ? ` · ${currentAttentionCount} 项待处理` : ''
    }`,
  );

  const profileSubmenu: Electron.MenuItemConstructorOptions[] = profiles.map((p) => ({
    label: `${p.kind === 'local_solo' ? '本机' : '云端'} · ${p.name}`,
    type: 'radio',
    checked: p.id === activeProfileId,
    click: () => {
      profileStore?.switchProfile(p.id);
      rebuildTrayMenu();
      focusMainWindow({ kind: 'settings', section: 'general' });
    },
  }));

  const menu = Menu.buildFromTemplate([
    { label: `打开 Rakko Mates${currentAttentionCount > 0 ? ` (${currentAttentionCount})` : ''}`, click: () => focusMainWindow() },
    { label: '新建任务', click: () => focusMainWindow({ kind: 'new_task' }) },
    { label: '命令面板 (Ctrl/Cmd+K)', click: () => focusMainWindow({ kind: 'command_palette' }) },
    { label: `权限审批与待办 (${currentAttentionCount})`, click: () => focusMainWindow({ kind: 'inbox' }) },
    { type: 'separator' },
    { label: '切换工作区模式 (Solo ↔ 云端)', submenu: profileSubmenu },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: prefs.openAtLogin,
      click: (item) => {
        const next = profileStore?.updatePreferences({ openAtLogin: item.checked });
        if (next) applyOpenAtLogin(next.openAtLogin);
        rebuildTrayMenu();
      },
    },
    {
      label: '重启本机 Solo 引擎',
      click: () => {
        void supervisor?.restart().then((rt) => {
          profileStore?.setLocalDaemonPort(rt.daemonPort);
          rebuildTrayMenu();
        });
      },
    },
    { type: 'separator' },
    {
      label: '退出 Rakko Mates',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function registerIpcHandlers(): void {
  ipcMain.handle('desktop:getBootstrap', () => buildBootstrapPayload());
  ipcMain.handle('desktop:getRuntimeInfo', () => supervisor?.getInfo());
  ipcMain.handle('desktop:restartLocalDaemon', async () => {
    if (!supervisor || !profileStore) throw new Error('Supervisor not ready');
    const rt = await supervisor.restart();
    profileStore.setLocalDaemonPort(rt.daemonPort);
    rebuildTrayMenu();
    return buildBootstrapPayload();
  });

  ipcMain.handle('desktop:pickDirectory', async (_ev, opts?: { title?: string; defaultPath?: string }) => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const res = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      title: opts?.title || '选择本地项目工作目录',
      ...(opts?.defaultPath && fs.existsSync(opts.defaultPath) ? { defaultPath: opts.defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]!;
  });

  ipcMain.handle(
    'desktop:pickFiles',
    async (_ev, opts?: { title?: string; defaultPath?: string; multi?: boolean }) => {
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const properties: Array<'openFile' | 'multiSelections'> = opts?.multi
        ? ['openFile', 'multiSelections']
        : ['openFile'];
      const res = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
        title: opts?.title || '选择文件',
        ...(opts?.defaultPath && fs.existsSync(opts.defaultPath) ? { defaultPath: opts.defaultPath } : {}),
        properties,
      });
      return res.canceled ? [] : res.filePaths;
    },
  );

  ipcMain.handle('desktop:openExternal', async (_ev, rawUrl: string) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('desktop:openPathInExplorer', async (_ev, targetPath: string) => {
    const trimmed = typeof targetPath === 'string' ? targetPath.trim() : '';
    if (!trimmed) return false;
    const abs = path.resolve(trimmed);
    if (!fs.existsSync(abs)) {
      // Only create missing directories that live strictly inside our own managed appDataDir (e.g. cache/, owners/).
      if (activeDataDir && isPathInsideOrEqual(abs, activeDataDir)) {
        fs.mkdirSync(abs, { recursive: true });
      } else {
        return false;
      }
    }
    const err = await shell.openPath(abs);
    return err === '';
  });

  ipcMain.handle(
    'desktop:relocateDataDir',
    async (_ev, input: { targetDir: string; mode: 'migrate' | 'switch' }): Promise<DesktopRelocateDataDirResult> => {
      const paths = resolveWorkspacePaths();
      return executeRelocateDataDirTransaction<DesktopBootstrap>({
        userDataDir: app.getPath('userData'),
        previousDataDir: activeDataDir,
        targetDir: input?.targetDir,
        mode: input?.mode,
        stopCurrent: async () => {
          await supervisor?.stop();
        },
        activateDir: async (dir: string) => {
          const cryptoBackend = createVaultCryptoBackend(dir, safeStorage);
          const nextVault = new SecureVault(dir, cryptoBackend);
          const localToken = nextVault.getOrCreateLocalAccessToken(`profile:${LOCAL_SOLO_PROFILE_ID}`);
          const nextProfileStore = new DesktopProfileStore(dir, nextVault);
          const nextSupervisor = new ManagedDaemonSupervisor({
            appVersion: app.getVersion(),
            electronVersion: process.versions.electron ?? 'unknown',
            workspaceRoot: paths.workspaceRoot,
            dataDir: dir,
            webDistDir: paths.webDistDir,
            daemonCliPath: paths.daemonCliPath,
            localAccessToken: localToken,
            credentialBackend: nextVault.backendKind,
            onStatusChange: () => rebuildTrayMenu(),
          });
          // Assign active references before start() so stopCurrent() can clean up if start() fails
          activeDataDir = dir;
          vault = nextVault;
          profileStore = nextProfileStore;
          supervisor = nextSupervisor;
          const rtInfo = await nextSupervisor.start();
          nextProfileStore.setLocalDaemonPort(rtInfo.daemonPort);
          rebuildTrayMenu();
          return buildBootstrapPayload();
        },
      });
    },
  );

  ipcMain.handle('desktop:notify', (_ev, payload: DesktopNotificationPayload) => {
    if (!profileStore?.getPreferences().notificationsEnabled) {
      return { delivered: false };
    }
    if (!Notification.isSupported()) {
      return { delivered: false };
    }
    const notif = new Notification({
      title: payload.title,
      body: payload.body,
      urgency: payload.urgency === 'critical' ? 'critical' : payload.urgency === 'low' ? 'low' : 'normal',
      icon: nativeImage.createFromBuffer(buildRakkoTrayIconPng(payload.urgency === 'critical')),
    });
    notif.on('click', () => {
      focusMainWindow(payload.target ?? { kind: 'inbox' });
    });
    notif.show();
    return { delivered: true };
  });

  ipcMain.handle('desktop:setTrayBadge', (_ev, input: { attentionCount: number; statusLabel?: string }) => {
    currentAttentionCount = Math.max(0, Math.floor(input.attentionCount || 0));
    if (input.statusLabel) currentStatusLabel = input.statusLabel;
    rebuildTrayMenu();
  });

  ipcMain.handle('desktop:updatePreferences', (_ev, patch: Partial<DesktopPreferences>) => {
    if (!profileStore) throw new Error('ProfileStore not ready');
    const prev = profileStore.getPreferences();
    const next = profileStore.updatePreferences(patch);
    if (patch.openAtLogin !== undefined && patch.openAtLogin !== prev.openAtLogin) {
      applyOpenAtLogin(next.openAtLogin);
    }
    let hotkeyRegistered = true;
    let hotkeyError: string | undefined;
    if (patch.globalHotkey !== undefined) {
      const res = applyGlobalHotkey(next.globalHotkey);
      hotkeyRegistered = res.ok;
      hotkeyError = res.error;
    }
    rebuildTrayMenu();
    return {
      preferences: next,
      hotkeyRegistered,
      ...(hotkeyError ? { hotkeyError } : {}),
    };
  });

  ipcMain.handle('desktop:checkForUpdates', (_ev, manifestUrl?: string) => {
    const effectiveUrl =
      manifestUrl?.trim() ||
      profileStore?.getPreferences().updateManifestUrl ||
      process.env.RAKKO_UPDATE_MANIFEST_URL ||
      '';
    return checkUpdateManifest({
      currentVersion: app.getVersion(),
      manifestUrl: effectiveUrl,
    });
  });

  ipcMain.handle('desktop:listProfiles', () => {
    if (!profileStore) throw new Error('ProfileStore not ready');
    return profileStore.listProfiles();
  });

  ipcMain.handle('desktop:saveCloudProfile', (_ev, input: SaveCloudProfileInput) => {
    if (!profileStore) throw new Error('ProfileStore not ready');
    const saved = profileStore.saveCloudProfile(input);
    rebuildTrayMenu();
    return saved;
  });

  ipcMain.handle('desktop:deleteProfile', (_ev, profileId: string) => {
    if (!profileStore) throw new Error('ProfileStore not ready');
    const res = profileStore.deleteProfile(profileId);
    rebuildTrayMenu();
    return res;
  });

  ipcMain.handle('desktop:switchProfile', (_ev, profileId: string) => {
    if (!profileStore) throw new Error('ProfileStore not ready');
    profileStore.switchProfile(profileId);
    rebuildTrayMenu();
    return buildBootstrapPayload();
  });

  ipcMain.handle('desktop:probeControlPlane', (_ev, httpBaseUrl: string, token?: string) =>
    probeControlPlaneHealth(httpBaseUrl, token),
  );

  ipcMain.handle(
    'desktop:updateLocalNodeRegistration',
    (_ev, profileId: string, config: LocalNodeRegistrationConfig) => {
      if (!profileStore) throw new Error('ProfileStore not ready');
      return profileStore.updateLocalNodeRegistration(profileId, config);
    },
  );

  const resolveSenderWindow = (ev: Electron.IpcMainInvokeEvent): BrowserWindow | null => {
    const senderWin = BrowserWindow.fromWebContents(ev.sender);
    if (senderWin && !senderWin.isDestroyed()) return senderWin;
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  };
  ipcMain.handle('desktop:windowMinimize', (ev) => {
    resolveSenderWindow(ev)?.minimize();
  });
  ipcMain.handle('desktop:windowToggleMaximize', (ev) => {
    const win = resolveSenderWindow(ev);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });
  ipcMain.handle('desktop:windowClose', (ev) => {
    resolveSenderWindow(ev)?.close();
  });
  ipcMain.handle('desktop:windowIsMaximized', (ev) => Boolean(resolveSenderWindow(ev)?.isMaximized()));
}

async function createMainWindow(startUrl: string): Promise<BrowserWindow> {
  const icon = nativeImage.createFromBuffer(buildRakkoTrayIconPng(false));
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'Rakko Mates',
    icon,
    frame: process.platform === 'darwin',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
    show: !IS_SMOKE_TEST,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#282C34' : '#FAFAFA',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.setMenuBarVisibility(false);

  const emitWindowState = () => {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop:windowStateChanged', { maximized: win.isMaximized() });
    }
  };
  win.on('maximize', emitWindowState);
  win.on('unmaximize', emitWindowState);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      const target = pendingDeepLink;
      pendingDeepLink = null;
      win.webContents.send('desktop:deep-link', target);
    }
  });

  win.on('close', (ev) => {
    if (isQuitting || IS_SMOKE_TEST) return;
    if (profileStore?.getPreferences().minimizeToTrayOnClose) {
      ev.preventDefault();
      win.hide();
    }
  });

  await win.loadURL(startUrl);
  return win;
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    focusMainWindow();
  });

  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusMainWindow();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    void supervisor?.stop();
  });

  app.on('window-all-closed', () => {
    if (isQuitting || IS_SMOKE_TEST || process.platform !== 'darwin') {
      if (!profileStore?.getPreferences().minimizeToTrayOnClose || isQuitting || IS_SMOKE_TEST) {
        app.quit();
      }
    }
  });

  void app.whenReady().then(async () => {
    try {
      const paths = resolveWorkspacePaths();
      activeDataDir = paths.dataDir;
      fs.mkdirSync(paths.dataDir, { recursive: true });

      const cryptoBackend = createVaultCryptoBackend(paths.dataDir, safeStorage);
      vault = new SecureVault(paths.dataDir, cryptoBackend);
      const localToken = vault.getOrCreateLocalAccessToken(`profile:${LOCAL_SOLO_PROFILE_ID}`);

      profileStore = new DesktopProfileStore(paths.dataDir, vault);
      supervisor = new ManagedDaemonSupervisor({
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron ?? 'unknown',
        workspaceRoot: paths.workspaceRoot,
        dataDir: paths.dataDir,
        webDistDir: paths.webDistDir,
        daemonCliPath: paths.daemonCliPath,
        localAccessToken: localToken,
        credentialBackend: vault.backendKind,
        ...(IS_SMOKE_TEST ? { preferredPort: 0, preferredSandboxPort: 0 } : {}),
        onStatusChange: () => rebuildTrayMenu(),
      });

      const rtInfo = await supervisor.start();
      profileStore.setLocalDaemonPort(rtInfo.daemonPort);

      registerIpcHandlers();

      const prefs = profileStore.getPreferences();
      applyOpenAtLogin(prefs.openAtLogin);
      if (!IS_SMOKE_TEST) {
        applyGlobalHotkey(prefs.globalHotkey);
        tray = new Tray(nativeImage.createFromBuffer(buildRakkoTrayIconPng(false)));
        tray.on('click', () => focusMainWindow());
        tray.on('double-click', () => focusMainWindow());
        rebuildTrayMenu();
      }

      // Clean loopback URL with ZERO ?token= query parameter (token delivered via isolated preload IPC)
      const devUrl = process.env.RAKKO_DESKTOP_DEV_URL?.trim();
      const startUrl = devUrl || `http://127.0.0.1:${rtInfo.daemonPort}/`;
      mainWindow = await createMainWindow(startUrl);

      if (IS_SMOKE_TEST) {
        const result = await mainWindow.webContents.executeJavaScript(
          `(async () => {
            const bridge = window.rakkoDesktop;
            if (!bridge || !bridge.isDesktop) return { ok: false, reason: 'missing bridge' };
            const boot = await bridge.getBootstrap();
            const deadline = Date.now() + 8000;
            let connected = false;
            while (Date.now() < deadline) {
              if (document.body.innerText.includes('已连接')) {
                connected = true;
                break;
              }
              await new Promise(r => setTimeout(r, 200));
            }
            // Exercise C1-03 Dual-Mode Switcher + Local Node Registration over live preload IPC
            const cloud = await bridge.saveCloudProfile({
              name: 'Smoke Cloud Team',
              httpBaseUrl: 'http://127.0.0.1:' + boot.runtime.daemonPort,
              wsUrl: '',
              token: boot.activeToken,
              orgName: 'SmokeOrg',
              workspaceName: 'SmokeTeam',
            });
            const nodeReg = await bridge.updateLocalNodeRegistration(cloud.id, {
              enabled: true,
              shareMode: 'member_shared',
              nodeName: 'Smoke-Win11-Node',
              requireGuestSandbox: false,
            });
            const switchedCloud = await bridge.switchProfile(cloud.id);
            const switchedBack = await bridge.switchProfile('local_solo');
            await bridge.deleteProfile(cloud.id);
            // Exercise C1-02 preferences & update manifest validation over live IPC
            const prefRes = await bridge.updatePreferences({ notificationsEnabled: true, minimizeToTrayOnClose: true });
            const probe = await bridge.probeControlPlane('http://127.0.0.1:' + boot.runtime.daemonPort);

            // Verify Windows/Linux frameless window controls hit-test & live maximize IPC
            const winCtrls = document.querySelector('.rk-win-ctrls');
            const winBtns = Array.from(document.querySelectorAll('.rk-win-btn'));
            const topbarEl = document.querySelector('.rk-topbar');
            const winCtrlsAfterTopbar =
              !winCtrls ||
              !topbarEl ||
              Boolean(topbarEl.compareDocumentPosition(winCtrls) & Node.DOCUMENT_POSITION_FOLLOWING);
            const firstWinBtn = winBtns[0];
            let winBtnHitOk = true;
            if (firstWinBtn) {
              const r = firstWinBtn.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const style = getComputedStyle(firstWinBtn);
              const region = style.getPropertyValue('-webkit-app-region') || style.getPropertyValue('app-region');
              winBtnHitOk = hit === firstWinBtn && region.trim() === 'no-drag';
            }
            const beforeMax = await bridge.windowIsMaximized();
            const afterToggle = await bridge.windowToggleMaximize();
            const restoredMax = await bridge.windowToggleMaximize();
            const winControlIpcOk = typeof beforeMax === 'boolean' && afterToggle === !beforeMax && restoredMax === beforeMax;

            // Click user capsule -> open Settings -> open 存储空间 (Stage C2) to verify end-to-end UI wiring
            const userBtn = document.querySelector('[data-avatar-trigger="true"]');
            userBtn?.click();
            await new Promise(r => setTimeout(r, 150));
            const popoverEl = document.querySelector('.rk-avatar-popover');
            const popoverText = popoverEl?.textContent ?? '';
            const settingsBtn = popoverEl?.querySelector('button');
            settingsBtn?.click();
            await new Promise(r => setTimeout(r, 200));
            const storageTab = Array.from(document.querySelectorAll('button')).find(
              (b) => b.textContent?.trim() === '存储空间',
            );
            storageTab?.click();
            await new Promise(r => setTimeout(r, 350));
            const storagePageText = document.body.textContent ?? '';
            const storagePanelReady =
              storagePageText.includes('本地存储空间') &&
              storagePageText.includes('媒体文件') &&
              storagePageText.includes('存储位置') &&
              storagePageText.includes('自动归档') &&
              storagePageText.includes('.rakko-worktrees/');

            const ok =
              connected &&
              !window.location.search.includes('token=') &&
              switchedCloud.activeProfile.kind === 'cloud_team' &&
              switchedBack.activeProfile.kind === 'local_solo' &&
              nodeReg.nodeRegistration?.requireGuestSandbox === true &&
              probe.ok === true &&
              prefRes.preferences.notificationsEnabled === true &&
              winCtrlsAfterTopbar &&
              winBtnHitOk &&
              winControlIpcOk &&
              popoverText.includes('设置') &&
              storagePanelReady;

            return {
              ok,
              connected,
              url: window.location.href,
              hasTokenInUrl: window.location.search.includes('token='),
              credentialBackend: boot.runtime.credentialBackend,
              nodeRuntimeMode: boot.runtime.nodeRuntimeMode,
              daemonPort: boot.runtime.daemonPort,
              piInstalled: boot.runtime.piInstalled,
              dualModeRoundTripOk: switchedCloud.activeProfile.kind === 'cloud_team' && switchedBack.activeProfile.kind === 'local_solo',
              memberSharedGuestSandboxLocked: nodeReg.nodeRegistration?.requireGuestSandbox === true,
              probeOk: probe.ok,
              winCtrlsAfterTopbar,
              winBtnHitOk,
              winControlIpcOk,
              popoverHasSettings: popoverText.includes('设置'),
              storagePanelReady,
            };
          })()`,
        );
        console.log(`[rakko:desktop:smoke] ${JSON.stringify(result)}`);
        isQuitting = true;
        await supervisor.stop();
        app.exit(result?.ok ? 0 : 1);
      }
    } catch (err) {
      console.error('[rakko:desktop] Startup failed:', err);
      isQuitting = true;
      await supervisor?.stop();
      app.exit(1);
    }
  });
}
