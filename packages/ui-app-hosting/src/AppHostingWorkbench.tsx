import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  microsToUsd,
  usdToMicros,
  type AppChannel,
  type AppGitBindingSummary,
  type AppGitProviderSummary,
  type AppPreflightReport,
  type AppSpaceSummary,
  type AppTemplateKind,
  type GitProviderKind,
  type GitRepoVisibility,
  type HostedAppInstallSummary,
  type HostedAppReleaseSummary,
  type HostedAppShareLinkSummary,
  type HostedAppSummary,
  type ShareAccessPolicy,
} from '@rakko/contracts';
import { HostedAppFrame } from './HostedAppFrame.js';

export type AppRpcInvoker = <T = unknown>(method: string, params?: unknown) => Promise<T>;

export interface AppHostingWorkbenchProps {
  connected: boolean;
  theme: 'light' | 'dark';
  sandboxOrigin: string;
  activeAppId?: string | null;
  externalTab?: 'market' | 'space' | 'publish' | 'manage';
  launchInSidePanel?: boolean;
  onSelectActiveApp?: (appId: string | null) => void;
  onInstallsChanged?: (installs: HostedAppInstallSummary[]) => void;
  invokeRpc: AppRpcInvoker;
}

interface PendingReapproval {
  installId: string;
  appName: string;
  currentVersion: string;
  targetVersion: string;
  escalations: Array<{ dimension: string; reason: string; added?: string[] }>;
}

const DIMENSION_LABELS: Record<string, string> = {
  kvStorage: 'KV 轻量存储',
  records: '结构化记录表',
  files: '文件对象存储',
  knowledgeBase: '知识库访问',
  aiCompletion: 'AI 模型推理档位',
  workflows: 'Workflow 工作流调用',
  mcpTools: 'MCP 工具白名单',
  networkDomains: '外网出站域名 (CSP)',
};

export function AppHostingWorkbench({
  connected,
  theme,
  sandboxOrigin,
  activeAppId,
  externalTab,
  launchInSidePanel = false,
  onSelectActiveApp,
  onInstallsChanged,
  invokeRpc,
}: AppHostingWorkbenchProps) {
  const [tab, setTab] = useState<'market' | 'space' | 'publish' | 'manage'>(externalTab ?? 'market');

  useEffect(() => {
    if (externalTab) setTab(externalTab);
  }, [externalTab]);
  const [apps, setApps] = useState<HostedAppSummary[]>([]);
  const [installs, setInstalls] = useState<HostedAppInstallSummary[]>([]);
  const [spaces, setSpaces] = useState<AppSpaceSummary[]>([]);
  const [gitProviders, setGitProviders] = useState<AppGitProviderSummary[]>([]);
  const [gitBindings, setGitBindings] = useState<AppGitBindingSummary[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>('');
  const [releases, setReleases] = useState<HostedAppReleaseSummary[]>([]);
  const [shareLinks, setShareLinks] = useState<HostedAppShareLinkSummary[]>([]);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Space & GitHub/GitLab provider configuration state (APP-11)
  const [spaceName, setSpaceName] = useState('默认应用空间');
  const [spaceSlug, setSpaceSlug] = useState('personal');
  const [spaceProviderId, setSpaceProviderId] = useState('');
  const [spaceNamespace, setSpaceNamespace] = useState('');
  const [spaceVisibility, setSpaceVisibility] = useState<GitRepoVisibility>('private');
  const [spaceAutoSyncDefault, setSpaceAutoSyncDefault] = useState(true);

  const [gpKind, setGpKind] = useState<GitProviderKind>('github');
  const [gpName, setGpName] = useState('');
  const [gpBaseUrl, setGpBaseUrl] = useState('');
  const [gpNamespace, setGpNamespace] = useState('');
  const [gpVisibility, setGpVisibility] = useState<GitRepoVisibility>('private');
  const [gpToken, setGpToken] = useState('');

  // Create Space App form
  const [newAppName, setNewAppName] = useState('');
  const [newAppSlug, setNewAppSlug] = useState('');
  const [newAppDesc, setNewAppDesc] = useState('');
  const [newAppTemplate, setNewAppTemplate] = useState<AppTemplateKind>('ai-app');
  const [newAppCreateRemote, setNewAppCreateRemote] = useState(true);
  const [newAppAutoSync, setNewAppAutoSync] = useState(true);

  // Active running app preview mode (sidebar full stage vs chat-card adaptive height preview)
  const [previewSurface, setPreviewSurface] = useState<'sidebar' | 'chat-card'>('sidebar');

  // Local directory publish & Pre-flight state
  const [sourceDir, setSourceDir] = useState('');
  const [publishChannel, setPublishChannel] = useState<AppChannel>('draft');
  const [changelog, setChangelog] = useState('');
  const [preflight, setPreflight] = useState<AppPreflightReport | null>(null);

  // Share link creation form
  const [shareTargetKind, setShareTargetKind] = useState<'channel' | 'version'>('channel');
  const [shareTargetValue, setShareTargetValue] = useState('stable');
  const [sharePolicy, setSharePolicy] = useState<ShareAccessPolicy>('passcode');
  const [sharePasscode, setSharePasscode] = useState('rakko2026');
  const [shareQuotaUsd, setShareQuotaUsd] = useState('2.00');
  const [shareRpm, setShareRpm] = useState('30');
  const [shareByok, setShareByok] = useState(true);
  const [lastCreatedShareUrl, setLastCreatedShareUrl] = useState('');

  // Data inspector
  const [kvItems, setKvItems] = useState<Array<{ key: string; value: unknown; sizeBytes: number }>>([]);
  const [recordCollection, setRecordCollection] = useState('notes');
  const [recordItems, setRecordItems] = useState<Array<{ id: string; data: Record<string, unknown>; authorRef: string }>>([]);

  // 8-dim Permission Re-approval modal (APP-03 / UX-07)
  const [pendingReapproval, setPendingReapproval] = useState<PendingReapproval | null>(null);

  const refreshCore = useCallback(async () => {
    if (!connected) return;
    try {
      const [appList, installList, spaceList, providerList, bindingList] = await Promise.all([
        invokeRpc<HostedAppSummary[]>('app-hosting.listApps', {}),
        invokeRpc<HostedAppInstallSummary[]>('app-hosting.listInstalls', {}),
        invokeRpc<AppSpaceSummary[]>('app-hosting.listSpaces', {}).catch(() => []),
        invokeRpc<AppGitProviderSummary[]>('app-hosting.listGitProviders', {}).catch(() => []),
        invokeRpc<AppGitBindingSummary[]>('app-hosting.listGitBindings', {}).catch(() => []),
      ]);
      setApps(appList);
      setInstalls(installList);
      setSpaces(spaceList);
      setGitProviders(providerList);
      setGitBindings(bindingList);
      const firstSpace = spaceList[0];
      if (firstSpace) {
        setSpaceSlug(firstSpace.slug);
        setSpaceName(firstSpace.name);
        setSpaceProviderId(firstSpace.gitProviderId ?? '');
        setSpaceNamespace(firstSpace.gitNamespace ?? '');
        setSpaceVisibility(firstSpace.defaultRepoVisibility);
        setSpaceAutoSyncDefault(firstSpace.autoSyncDefault);
      }
      onInstallsChanged?.(installList);
      setSelectedAppId((prev) => prev || appList[0]?.id || '');
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  }, [connected, invokeRpc, onInstallsChanged]);

  const refreshAppDetails = useCallback(
    async (appId: string) => {
      if (!connected || !appId) return;
      try {
        const [rels, shares] = await Promise.all([
          invokeRpc<HostedAppReleaseSummary[]>('app-hosting.listReleases', { appId }),
          invokeRpc<HostedAppShareLinkSummary[]>('app-hosting.listShareLinks', { appId }),
        ]);
        setReleases(rels);
        setShareLinks(shares);
      } catch (err) {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      }
    },
    [connected, invokeRpc],
  );

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  useEffect(() => {
    const targetId = activeAppId || selectedAppId;
    if (targetId) void refreshAppDetails(targetId);
  }, [activeAppId, selectedAppId, refreshAppDetails]);

  const installByAppId = useMemo(() => {
    const map = new Map<string, HostedAppInstallSummary>();
    for (const ins of installs) map.set(ins.appId, ins);
    return map;
  }, [installs]);

  const activeApp = useMemo(() => apps.find((a) => a.id === activeAppId) ?? null, [apps, activeAppId]);
  const activeInstall = useMemo(
    () => (activeApp ? installByAppId.get(activeApp.id) ?? null : null),
    [activeApp, installByAppId],
  );
  const activeRelease = useMemo(() => {
    if (!activeApp || !activeInstall) return null;
    return releases.find((r) => r.appId === activeApp.id && r.version === activeInstall.installedVersion) ?? null;
  }, [activeApp, activeInstall, releases]);

  const selectedApp = useMemo(() => apps.find((a) => a.id === selectedAppId) ?? null, [apps, selectedAppId]);

  const handleInstallDemo = async (escalate = false) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeRpc<{ app: HostedAppSummary; release: HostedAppReleaseSummary }>('app-hosting.installDemoApp', {
        version: escalate ? '1.1.0' : '1.0.0',
        escalatePermissions: escalate,
        channel: 'stable',
      });
      await refreshCore();
      setSelectedAppId(res.app.id);
      await refreshAppDetails(res.app.id);
      setNotice({
        kind: 'info',
        text: escalate
          ? `已发布扩容演示版 v1.1.0（新增 expert 档位与 api.github.com）。请点击「检查升级」体验 8 维权限复审拦截！`
          : `已安装并钉选示范微应用「${res.app.name}」v${res.release.version}`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleInstallApp = async (app: HostedAppSummary) => {
    setBusy(true);
    setNotice(null);
    try {
      await invokeRpc('app-hosting.installApp', { appId: app.id, pinnedToSidebar: true });
      await refreshCore();
      setNotice({ kind: 'info', text: `已安装「${app.name}」并钉选到左侧栏` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePin = async (ins: HostedAppInstallSummary) => {
    try {
      await invokeRpc('app-hosting.setInstallPinned', { installId: ins.id, pinned: !ins.pinnedToSidebar });
      await refreshCore();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleUpgrade = async (ins: HostedAppInstallSummary, appName: string, approveEscalations = false) => {
    setBusy(true);
    setNotice(null);
    try {
      const updated = await invokeRpc<HostedAppInstallSummary>('app-hosting.upgradeInstall', {
        installId: ins.id,
        approveEscalations,
      });
      setPendingReapproval(null);
      await refreshCore();
      await refreshAppDetails(ins.appId);
      setNotice({ kind: 'info', text: `「${appName}」已升级至 v${updated.installedVersion}` });
    } catch (err) {
      const e = err as Error & { code?: string; details?: Record<string, unknown> };
      if (e.code === 'PERMISSION_REAPPROVAL_REQUIRED' && e.details) {
        setPendingReapproval({
          installId: ins.id,
          appName,
          currentVersion: String(e.details.currentVersion ?? ins.installedVersion),
          targetVersion: String(e.details.targetVersion ?? ''),
          escalations: (e.details.escalations as PendingReapproval['escalations']) ?? [],
        });
      } else {
        setNotice({ kind: 'error', text: e.message || String(err) });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSuspend = async (app: HostedAppSummary) => {
    setBusy(true);
    try {
      const res = await invokeRpc<{ revokedTokens: number }>('app-hosting.suspendApp', {
        appId: app.id,
        reason: '管理员在工作台紧急下架',
      });
      await refreshCore();
      if (activeAppId === app.id) onSelectActiveApp?.(null);
      setNotice({ kind: 'info', text: `已紧急下架「${app.name}」，即时吊销 ${res.revokedTokens} 个活跃令牌` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleValidateDir = async () => {
    if (!sourceDir.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const report = await invokeRpc<AppPreflightReport>('app-hosting.validateManifest', {
        sourceDir: sourceDir.trim(),
      });
      setPreflight(report);
      setNotice({
        kind: report.valid ? 'info' : 'error',
        text: report.valid
          ? `Pre-flight 自检通过：${report.fileCount} 个文件，共 ${(report.totalBytes / 1024).toFixed(1)} KB`
          : `自检发现 ${report.errors.length} 项错误`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handlePackDir = async (devDraftReload: boolean) => {
    if (!sourceDir.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeRpc<{ app: HostedAppSummary; release: HostedAppReleaseSummary }>('app-hosting.packRelease', {
        sourceDir: sourceDir.trim(),
        channel: devDraftReload ? 'draft' : publishChannel,
        changelog: changelog.trim() || undefined,
        devDraftReload,
      });
      await refreshCore();
      setSelectedAppId(res.app.id);
      await refreshAppDetails(res.app.id);
      setNotice({
        kind: 'info',
        text: devDraftReload
          ? `已重刷草稿「${res.app.name}」v${res.release.version} (SHA256: ${res.release.packageSha256.slice(0, 10)})`
          : `已打包发布「${res.app.name}」v${res.release.version} → ${publishChannel}`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleImportBundleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setNotice(null);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
      const archiveBase64 = btoa(bin);
      const res = await invokeRpc<{
        app: HostedAppSummary;
        release: HostedAppReleaseSummary;
        preflight: AppPreflightReport;
      }>('app-hosting.importBundle', { archiveBase64, channel: publishChannel });
      setPreflight(res.preflight);
      await refreshCore();
      setSelectedAppId(res.app.id);
      await refreshAppDetails(res.app.id);
      setNotice({ kind: 'info', text: `已验签并导入 .rakko 包：${res.app.name} v${res.release.version}` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleExportBundle = async (releaseId: string) => {
    try {
      const res = await invokeRpc<{ filename: string; archiveBase64: string }>('app-hosting.exportBundle', { releaseId });
      const raw = atob(res.archiveBase64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCreateShareLink = async () => {
    if (!selectedApp) return;
    setBusy(true);
    setNotice(null);
    try {
      const quotaMicros = usdToMicros(Math.max(0, Number.parseFloat(shareQuotaUsd) || 0));
      const res = await invokeRpc<{ shareLink: HostedAppShareLinkSummary; shareToken: string }>(
        'app-hosting.createShareLink',
        {
          appId: selectedApp.id,
          targetKind: shareTargetKind,
          targetValue: shareTargetValue.trim() || 'stable',
          accessPolicy: sharePolicy,
          ...(sharePolicy === 'passcode' ? { passcode: sharePasscode } : {}),
          quotaMicros,
          rateLimitRpm: Math.max(1, Number.parseInt(shareRpm, 10) || 30),
          allowVisitorByok: shareByok,
        },
      );
      const fullUrl = `${sandboxOrigin.replace(/\/+$/, '')}/s/${res.shareToken}/`;
      setLastCreatedShareUrl(fullUrl);
      await refreshAppDetails(selectedApp.id);
      setNotice({ kind: 'info', text: '已生成独立分享 URL（仅显示一次，请及时复制）' });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleInspectData = async () => {
    if (!selectedApp) return;
    try {
      const [kvs, recs] = await Promise.all([
        invokeRpc<Array<{ key: string; value: unknown; sizeBytes: number }>>('app-hosting.kvOp', {
          op: 'list',
          appId: selectedApp.id,
        }).catch(() => []),
        invokeRpc<Array<{ id: string; data: Record<string, unknown>; authorRef: string }>>('app-hosting.recordsOp', {
          op: 'query',
          appId: selectedApp.id,
          collection: recordCollection.trim() || 'notes',
        }).catch(() => []),
      ]);
      setKvItems(kvs);
      setRecordItems(recs);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveSpace = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const current = spaces[0];
      await invokeRpc('app-hosting.saveSpace', {
        ...(current ? { id: current.id } : {}),
        slug: spaceSlug.trim() || 'personal',
        name: spaceName.trim() || '默认应用空间',
        gitProviderId: spaceProviderId || null,
        gitNamespace: spaceNamespace.trim() || null,
        defaultRepoVisibility: spaceVisibility,
        autoSyncDefault: spaceAutoSyncDefault,
      });
      await refreshCore();
      setNotice({ kind: 'info', text: `已保存托管空间「${spaceName.trim() || spaceSlug}」配置` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGitProvider = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const saved = await invokeRpc<AppGitProviderSummary>('app-hosting.saveGitProvider', {
        kind: gpKind,
        name: gpName.trim() || `${gpKind.toUpperCase()} 托管源`,
        baseUrl: gpBaseUrl.trim() || undefined,
        defaultNamespace: gpNamespace.trim(),
        defaultVisibility: gpVisibility,
        token: gpToken.trim() || undefined,
      });
      setGpToken('');
      setSpaceProviderId((prev) => prev || saved.id);
      await refreshCore();
      setNotice({ kind: 'info', text: `已加密保存 Git 托管连接「${saved.name}」(${saved.webBaseUrl})` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleTestGitProvider = async (providerId?: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeRpc<{ ok: boolean; latencyMs: number; message: string }>('app-hosting.testGitProvider', {
        ...(providerId ? { providerId } : { kind: gpKind, baseUrl: gpBaseUrl.trim() || undefined, defaultNamespace: gpNamespace.trim(), token: gpToken.trim() }),
      });
      setNotice({ kind: res.ok ? 'info' : 'error', text: `${res.message} (${res.latencyMs}ms)` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSpaceApp = async () => {
    if (!newAppSlug.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeRpc<{
        app: HostedAppSummary;
        binding: AppGitBindingSummary;
      }>('app-hosting.createSpaceApp', {
        ...(spaces[0] ? { spaceId: spaces[0].id } : {}),
        slug: newAppSlug.trim(),
        name: newAppName.trim() || newAppSlug.trim(),
        description: newAppDesc.trim() || undefined,
        templateKind: newAppTemplate,
        ...(spaceProviderId ? { gitProviderId: spaceProviderId } : {}),
        ...(spaceNamespace.trim() ? { gitNamespace: spaceNamespace.trim() } : {}),
        repoVisibility: spaceVisibility,
        createRemoteRepo: newAppCreateRemote && Boolean(spaceProviderId),
        autoSync: newAppAutoSync,
        installAndPin: true,
      });
      setNewAppName('');
      setNewAppSlug('');
      setNewAppDesc('');
      await refreshCore();
      setSelectedAppId(res.app.id);
      setNotice({
        kind: 'info',
        text: `已创建应用「${res.app.name}」→ ${res.binding.repoFullName} (${res.binding.syncStatus === 'synced' ? '已首次推送 draft' : '本地 Space 已初始化'})`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncAppNow = async (appId: string, direction: 'push' | 'pull') => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeRpc<{ binding: AppGitBindingSummary }>('app-hosting.syncAppNow', { appId, direction });
      await refreshCore();
      setNotice({
        kind: 'info',
        text: `${direction === 'push' ? '推送' : '拉取'}完成 · ${res.binding.draftBranch} @ ${res.binding.lastCommitSha?.slice(0, 8) ?? ''}`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      await refreshCore();
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoSync = async (binding: AppGitBindingSummary) => {
    try {
      await invokeRpc('app-hosting.toggleAutoSync', { appId: binding.appId, enabled: !binding.autoSync });
      await refreshCore();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  // ---- View 1: Inline Sandboxed Active Hosted App Stage (only when NOT launching in side panel) ----
  if (!launchInSidePanel && activeApp && activeInstall && activeRelease && sandboxOrigin) {
    const latestOnChannel = activeApp.channels[activeInstall.channelFollow];
    const hasUpdate = Boolean(latestOnChannel && latestOnChannel !== activeInstall.installedVersion);
    return (
      <div className="rk-app-view">
        <div className="rk-session-bar">
          <div className="rk-session-bar-left">
            <button type="button" className="rk-capsule" onClick={() => onSelectActiveApp?.(null)}>
              ← 返回应用托管台
            </button>
            <strong>{activeApp.name}</strong>
            <span className="rk-badge font-mono">v{activeInstall.installedVersion}</span>
            <span className="rk-section-label font-mono">隔离源: {sandboxOrigin}</span>
          </div>
          <div className="rk-session-bar-right">
            <button
              type="button"
              className="rk-capsule"
              onClick={() => setPreviewSurface((s) => (s === 'sidebar' ? 'chat-card' : 'sidebar'))}
            >
              视图: {previewSurface === 'sidebar' ? '全画布 (sidebar)' : '内嵌卡 (chat-card 自适应)'}
            </button>
            {hasUpdate && (
              <button
                type="button"
                className="rk-capsule"
                data-accent="true"
                disabled={busy}
                onClick={() => void handleUpgrade(activeInstall, activeApp.name, false)}
              >
                升级至 v{latestOnChannel}
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div className={`rk-notice ${notice.kind === 'error' ? 'rk-notice-error' : ''}`}>
            <span>{notice.text}</span>
            <button type="button" className="rk-chip-x" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        )}

        <HostedAppFrame
          sandboxOrigin={sandboxOrigin}
          appId={activeApp.id}
          releaseId={activeRelease.id}
          appVersion={activeRelease.version}
          surface={previewSurface}
          theme={theme}
          approvedCapabilities={activeInstall.approvedCapabilities}
          title={activeApp.name}
          onBridgeInvoke={(method, payload) =>
            invokeRpc('app-hosting.bridgeInvoke', {
              appId: activeApp.id,
              releaseId: activeRelease.id,
              surface: previewSurface,
              method,
              payload,
            })
          }
        />

        {pendingReapproval && (
          <PermissionReapprovalModal
            pending={pendingReapproval}
            busy={busy}
            onCancel={() => setPendingReapproval(null)}
            onApprove={() => {
              const ins = installs.find((i) => i.id === pendingReapproval.installId);
              if (ins) void handleUpgrade(ins, pendingReapproval.appName, true);
            }}
          />
        )}
      </div>
    );
  }

  // ---- View 2: App Hosting Market, Space & Share Control Center (Cindy Warm Aesthetic) ----
  return (
    <div className="rk-app-view">
      <div className="rk-app-page-header">
        <div>
          <div className="rk-app-eyebrow">应用插件托管与分发中心</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <strong className="rk-app-page-title">应用托管与分发市场</strong>
            <span className="rk-pill font-mono">{sandboxOrigin || 'sandbox 待就绪'}</span>
          </div>
        </div>
        <div className="rk-seg-tabs" role="tablist">
          <button
            type="button"
            className={`rk-seg-tab${tab === 'market' ? ' active' : ''}`}
            onClick={() => setTab('market')}
          >
            市场与已装 ({apps.length})
          </button>
          <button
            type="button"
            className={`rk-seg-tab${tab === 'space' ? ' active' : ''}`}
            onClick={() => setTab('space')}
          >
            Space 与 GitHub/GitLab ({gitBindings.length})
          </button>
          <button
            type="button"
            className={`rk-seg-tab${tab === 'publish' ? ' active' : ''}`}
            onClick={() => setTab('publish')}
          >
            打包 / 导入
          </button>
          <button
            type="button"
            className={`rk-seg-tab${tab === 'manage' ? ' active' : ''}`}
            onClick={() => setTab('manage')}
          >
            版本 / 数据 / 分享
          </button>
        </div>
      </div>

      {notice && (
        <div className={`rk-notice ${notice.kind === 'error' ? 'rk-notice-error' : ''}`}>
          <span>{notice.text}</span>
          <button type="button" className="rk-chip-x" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}

      {tab === 'market' && (
        <div className="rk-app-grid-col">
          <div className="rk-card">
            <div className="rk-section-head">
              <strong>快速体验零构建微应用沙箱</strong>
              <div className="rk-capsules">
                <button
                  type="button"
                  className="rk-capsule"
                  data-accent="true"
                  disabled={!connected || busy}
                  onClick={() => void handleInstallDemo(false)}
                >
                  一键安装示范应用 (v1.0.0)
                </button>
                <button
                  type="button"
                  className="rk-capsule"
                  disabled={!connected || busy}
                  onClick={() => void handleInstallDemo(true)}
                >
                  推送扩容演示版 (v1.1.0)
                </button>
              </div>
            </div>
            <p className="rk-section-label">
              示范微应用运行在独立隔离端口 Origin，由网关自动注入 /_rakko/bridge.js，演示双主题联动、KV 偏好、结构化 Records 与受控 AI 推理。
            </p>
          </div>

          {apps.length === 0 ? (
            <div className="rk-card">
              <div className="rk-section-label">暂无托管应用。可点击上方「一键安装示范应用」，或切到「打包 / 导入」加载本地项目目录。</div>
            </div>
          ) : (
            apps.map((app) => {
              const ins = installByAppId.get(app.id);
              const latest = ins ? app.channels[ins.channelFollow] : app.channels.stable ?? app.channels.beta ?? app.channels.draft;
              const canUpgrade = Boolean(ins && latest && latest !== ins.installedVersion);
              return (
                <div key={app.id} className="rk-card">
                  <div className="rk-section-head">
                    <div>
                      <strong>{app.name}</strong>{' '}
                      <span className="rk-badge font-mono">{app.slug}</span>{' '}
                      <span className="rk-badge">{app.status}</span>
                    </div>
                    <div className="rk-capsules">
                      {ins ? (
                        <>
                          <button
                            type="button"
                            className="rk-capsule"
                            data-accent="true"
                            disabled={app.status === 'suspended'}
                            onClick={() => {
                              setSelectedAppId(app.id);
                              onSelectActiveApp?.(app.id);
                            }}
                          >
                            打开运行 (v{ins.installedVersion})
                          </button>
                          <button type="button" className="rk-capsule" onClick={() => void handleTogglePin(ins)}>
                            {ins.pinnedToSidebar ? '取消钉选' : '钉选侧栏'}
                          </button>
                          {canUpgrade && (
                            <button
                              type="button"
                              className="rk-capsule"
                              data-accent="true"
                              disabled={busy}
                              onClick={() => void handleUpgrade(ins, app.name, false)}
                            >
                              检查升级 → v{latest}
                            </button>
                          )}
                        </>
                      ) : (
                        <button
                          type="button"
                          className="rk-capsule"
                          data-accent="true"
                          disabled={busy || app.status === 'suspended'}
                          onClick={() => void handleInstallApp(app)}
                        >
                          安装应用
                        </button>
                      )}
                      <button
                        type="button"
                        className="rk-capsule"
                        onClick={() => {
                          setSelectedAppId(app.id);
                          setTab('manage');
                        }}
                      >
                        版本与分享
                      </button>
                      {app.status !== 'suspended' && (
                        <button
                          type="button"
                          className="rk-capsule rk-capsule-danger"
                          disabled={busy}
                          onClick={() => void handleSuspend(app)}
                        >
                          紧急下架
                        </button>
                      )}
                    </div>
                  </div>
                  {app.description && <p className="rk-section-label">{app.description}</p>}
                  <div className="rk-section-label font-mono">
                    通道指针：draft={app.channels.draft ?? '-'} · beta={app.channels.beta ?? '-'} · stable={app.channels.stable ?? '-'}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'space' && (
        <div className="rk-app-grid-col">
          <div className="rk-card">
            <div className="rk-section-head">
              <strong>当前用户托管空间 (App Space)</strong>
              <span className="rk-badge font-mono">每应用独立建仓 · draft 实时推送 · stable 打 Tag</span>
            </div>
            <div className="rk-form-row">
              <input
                className="rk-input"
                value={spaceName}
                onChange={(e) => setSpaceName(e.target.value)}
                placeholder="空间显示名称"
              />
              <input
                className="rk-input font-mono"
                value={spaceSlug}
                onChange={(e) => setSpaceSlug(e.target.value)}
                placeholder="space-slug"
              />
              <select
                className="rk-select"
                value={spaceProviderId}
                onChange={(e) => setSpaceProviderId(e.target.value)}
              >
                <option value="">暂不绑定远端（仅本地 Space）</option>
                {gitProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.kind})
                  </option>
                ))}
              </select>
            </div>
            <div className="rk-form-row">
              <input
                className="rk-input font-mono"
                value={spaceNamespace}
                onChange={(e) => setSpaceNamespace(e.target.value)}
                placeholder="默认 GitHub Org / GitLab Group（留空用账号名）"
              />
              <select
                className="rk-select"
                value={spaceVisibility}
                onChange={(e) => setSpaceVisibility(e.target.value as GitRepoVisibility)}
              >
                <option value="private">仓库默认私有 (private)</option>
                <option value="internal">组织内部 (internal)</option>
                <option value="public">公开 (public)</option>
              </select>
              <label className="rk-section-label">
                <input
                  type="checkbox"
                  checked={spaceAutoSyncDefault}
                  onChange={(e) => setSpaceAutoSyncDefault(e.target.checked)}
                />{' '}
                默认开启变更实时推送
              </label>
              <button type="button" className="rk-capsule" data-accent="true" disabled={busy} onClick={() => void handleSaveSpace()}>
                保存空间配置
              </button>
            </div>
          </div>

          <div className="rk-card">
            <strong>GitHub / GitLab 托管连接配置（凭据静态加密）</strong>
            <div className="rk-form-row">
              <select className="rk-select" value={gpKind} onChange={(e) => setGpKind(e.target.value as GitProviderKind)}>
                <option value="github">GitHub / GitHub Enterprise</option>
                <option value="gitlab">GitLab.com / 自建私有 GitLab</option>
              </select>
              <input
                className="rk-input"
                value={gpName}
                onChange={(e) => setGpName(e.target.value)}
                placeholder="连接名（如 公司自建 GitLab）"
              />
              <input
                className="rk-input font-mono"
                value={gpBaseUrl}
                onChange={(e) => setGpBaseUrl(e.target.value)}
                placeholder={gpKind === 'github' ? '留空默认 github.com，或填企业地址' : '留空默认 gitlab.com，或填自建地址如 https://gitlab.internal'}
              />
            </div>
            <div className="rk-form-row">
              <input
                className="rk-input font-mono"
                value={gpNamespace}
                onChange={(e) => setGpNamespace(e.target.value)}
                placeholder="默认 Org / Group 命名空间"
              />
              <input
                className="rk-input font-mono"
                type="password"
                value={gpToken}
                onChange={(e) => setGpToken(e.target.value)}
                placeholder="Personal Access Token（DPAPI + AES-256-GCM 加密，不落 .git/config）"
              />
              <select
                className="rk-select"
                value={gpVisibility}
                onChange={(e) => setGpVisibility(e.target.value as GitRepoVisibility)}
              >
                <option value="private">private</option>
                <option value="internal">internal</option>
                <option value="public">public</option>
              </select>
            </div>
            <div className="rk-capsules">
              <button type="button" className="rk-capsule" disabled={busy || !gpToken.trim()} onClick={() => void handleTestGitProvider()}>
                测试连通性
              </button>
              <button type="button" className="rk-capsule" data-accent="true" disabled={busy} onClick={() => void handleSaveGitProvider()}>
                保存托管连接
              </button>
            </div>

            {gitProviders.length > 0 && (
              <div className="rk-app-list">
                {gitProviders.map((prov) => (
                  <div key={prov.id} className="rk-app-row">
                    <div>
                      <strong>{prov.name}</strong>{' '}
                      <span className="rk-badge font-mono">{prov.kind}</span>{' '}
                      <span className="rk-section-label font-mono">
                        {prov.webBaseUrl} · ns:{prov.defaultNamespace || '(account)'} · {prov.hasToken ? 'Token 已加密' : '未设 Token'}
                      </span>
                    </div>
                    <div className="rk-capsules">
                      <button type="button" className="rk-capsule" disabled={busy} onClick={() => void handleTestGitProvider(prov.id)}>
                        测试连接
                      </button>
                      <button
                        type="button"
                        className="rk-capsule rk-capsule-danger"
                        disabled={busy}
                        onClick={() =>
                          void invokeRpc('app-hosting.deleteGitProvider', { providerId: prov.id }).then(() => refreshCore())
                        }
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rk-card">
            <strong>在当前 Space 新建页面 / AI 应用（自动建仓 + 初始化代码 + 实时推送）</strong>
            <div className="rk-form-row">
              <input
                className="rk-input"
                value={newAppName}
                onChange={(e) => setNewAppName(e.target.value)}
                placeholder="应用名称（如 发票核验助手）"
              />
              <input
                className="rk-input font-mono"
                value={newAppSlug}
                onChange={(e) => setNewAppSlug(e.target.value)}
                placeholder="应用 slug（如 invoice-helper，也是仓库名）"
              />
              <select
                className="rk-select"
                value={newAppTemplate}
                onChange={(e) => setNewAppTemplate(e.target.value as AppTemplateKind)}
              >
                <option value="ai-app">AI 交互微应用模板</option>
                <option value="web-page">轻量页面应用模板</option>
              </select>
            </div>
            <div className="rk-form-row">
              <input
                className="rk-input"
                value={newAppDesc}
                onChange={(e) => setNewAppDesc(e.target.value)}
                placeholder="可选：应用简介"
              />
              <label className="rk-section-label">
                <input
                  type="checkbox"
                  checked={newAppCreateRemote}
                  onChange={(e) => setNewAppCreateRemote(e.target.checked)}
                />{' '}
                自动在 GitHub/GitLab 建仓
              </label>
              <label className="rk-section-label">
                <input
                  type="checkbox"
                  checked={newAppAutoSync}
                  onChange={(e) => setNewAppAutoSync(e.target.checked)}
                />{' '}
                开启文件变更防抖实时推送 (draft)
              </label>
              <button
                type="button"
                className="rk-capsule"
                data-accent="true"
                disabled={busy || !connected || !newAppSlug.trim()}
                onClick={() => void handleCreateSpaceApp()}
              >
                一键创建并托管
              </button>
            </div>
          </div>

          <div className="rk-card">
            <strong>Space 应用源码与实时推送状态 ({gitBindings.length})</strong>
            {gitBindings.length === 0 ? (
              <div className="rk-section-label">暂无 Space 绑定应用。请在上方一键创建页面/AI 应用。</div>
            ) : (
              <div className="rk-app-list">
                {gitBindings.map((b) => (
                  <div key={b.id} className="rk-app-row">
                    <div>
                      <strong className="font-mono">{b.repoFullName}</strong>{' '}
                      <span className="rk-badge font-mono">{b.syncStatus}</span>{' '}
                      <span className="rk-badge font-mono">
                        {b.draftBranch} → {b.defaultBranch}
                      </span>
                      {b.lastCommitSha && <span className="rk-badge font-mono">@{b.lastCommitSha.slice(0, 7)}</span>}
                      {b.lastTag && <span className="rk-badge font-mono">{b.lastTag}</span>}
                      <div className="rk-section-label font-mono">
                        本地目录: {b.localDir}
                        {b.repoWebUrl ? ` · 远端: ${b.repoWebUrl}` : ''}
                      </div>
                      {b.lastError && <div className="rk-notice rk-notice-error">{b.lastError}</div>}
                    </div>
                    <div className="rk-capsules">
                      <button type="button" className="rk-capsule" data-accent="true" onClick={() => onSelectActiveApp?.(b.appId)}>
                        打开运行
                      </button>
                      <button type="button" className="rk-capsule" disabled={busy} onClick={() => void handleSyncAppNow(b.appId, 'push')}>
                        立即推送 draft
                      </button>
                      {b.repoCloneUrl && (
                        <button type="button" className="rk-capsule" disabled={busy} onClick={() => void handleSyncAppNow(b.appId, 'pull')}>
                          拉取远端
                        </button>
                      )}
                      <button type="button" className="rk-capsule" onClick={() => void handleToggleAutoSync(b)}>
                        实时监听: {b.autoSync ? '开' : '关'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'publish' && (
        <div className="rk-app-grid-col">
          <div className="rk-card">
            <strong>从本地项目目录打包 / 一键打草稿预览</strong>
            <div className="rk-form-row">
              <input
                className="rk-input font-mono"
                value={sourceDir}
                onChange={(e) => setSourceDir(e.target.value)}
                placeholder="输入包含 rakko.app.json 的本地目录绝对路径..."
              />
              <select
                className="rk-select"
                value={publishChannel}
                onChange={(e) => setPublishChannel(e.target.value as AppChannel)}
              >
                <option value="draft">draft (草稿)</option>
                <option value="beta">beta (测试)</option>
                <option value="stable">stable (正式)</option>
              </select>
            </div>
            <div className="rk-form-row">
              <input
                className="rk-input"
                value={changelog}
                onChange={(e) => setChangelog(e.target.value)}
                placeholder="可选：版本变更说明 (Changelog)"
              />
            </div>
            <div className="rk-capsules">
              <button type="button" className="rk-capsule" disabled={busy || !sourceDir.trim()} onClick={() => void handleValidateDir()}>
                Pre-flight 清单自检
              </button>
              <button type="button" className="rk-capsule" disabled={busy || !sourceDir.trim()} onClick={() => void handlePackDir(true)}>
                一键打草稿预览 / 重刷
              </button>
              <button
                type="button"
                className="rk-capsule"
                data-accent="true"
                disabled={busy || !sourceDir.trim()}
                onClick={() => void handlePackDir(false)}
              >
                打包发布不可变版本
              </button>
            </div>
          </div>

          <div className="rk-card">
            <strong>导入离线 `.rakko` 标准插件包</strong>
            <p className="rk-section-label">导入时强制执行路径穿越/Symlink 阻断、白名单 MIME 与 CHECKSUMS.sha256 全量验签。</p>
            <input type="file" accept=".rakko,.zip" disabled={busy} onChange={(e) => void handleImportBundleFile(e)} />
          </div>

          {preflight && (
            <div className="rk-card">
              <strong>Pre-flight 自检报告：{preflight.valid ? '通过' : '未通过'}</strong>
              <div className="rk-section-label font-mono">
                文件数: {preflight.fileCount} · 总大小: {(preflight.totalBytes / 1024).toFixed(1)} KB
              </div>
              {preflight.errors.map((err, i) => (
                <div key={i} className="rk-notice rk-notice-error">
                  {err}
                </div>
              ))}
              {preflight.escalations.length > 0 && (
                <div className="rk-section-label">
                  检测到权限扩容（升级时将触发二次确认）：
                  {preflight.escalations.map((e) => `${DIMENSION_LABELS[e.dimension] ?? e.dimension}`).join('、')}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'manage' && (
        <div className="rk-app-grid-col">
          <div className="rk-card">
            <div className="rk-form-row">
              <span className="rk-section-label">选择管理应用：</span>
              <select
                className="rk-select"
                value={selectedAppId}
                onChange={(e) => setSelectedAppId(e.target.value)}
              >
                {apps.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.slug})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {selectedApp && (
            <>
              <div className="rk-card">
                <strong>不可变版本历史与通道回滚</strong>
                <div className="rk-app-list">
                  {releases.map((rel) => (
                    <div key={rel.id} className="rk-app-row">
                      <div>
                        <strong className="font-mono">v{rel.version}</strong>{' '}
                        <span className="rk-badge">{rel.approvalStatus}</span>{' '}
                        <span className="rk-section-label font-mono">sha256:{rel.packageSha256.slice(0, 10)}</span>
                        {rel.gitCommitSha && (
                          <>
                            {' '}
                            <span className="rk-badge font-mono">git:{rel.gitCommitSha.slice(0, 7)}</span>
                          </>
                        )}
                      </div>
                      <div className="rk-capsules">
                        <button
                          type="button"
                          className="rk-capsule"
                          onClick={() =>
                            void invokeRpc('app-hosting.promoteChannel', {
                              appId: selectedApp.id,
                              version: rel.version,
                              channel: 'stable',
                            }).then(() => {
                              setNotice({
                                kind: 'info',
                                text: `已将 v${rel.version} 设为 stable（如已绑定仓库已同步推送 main 并打 v${rel.version} Tag）`,
                              });
                              return Promise.all([refreshCore(), refreshAppDetails(selectedApp.id)]);
                            })
                          }
                        >
                          设为 stable + 打 Tag
                        </button>
                        <button type="button" className="rk-capsule" onClick={() => void handleExportBundle(rel.id)}>
                          导出 .rakko
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rk-card">
                <strong>独立托管分享 URL（防刷配额 + 口令 + 访客 BYOK）</strong>
                <div className="rk-form-row">
                  <select className="rk-select" value={shareTargetKind} onChange={(e) => setShareTargetKind(e.target.value as 'channel' | 'version')}>
                    <option value="channel">绑定通道</option>
                    <option value="version">绑定固定版本</option>
                  </select>
                  <input
                    className="rk-input font-mono"
                    value={shareTargetValue}
                    onChange={(e) => setShareTargetValue(e.target.value)}
                    placeholder="stable 或 1.0.0"
                  />
                  <select className="rk-select" value={sharePolicy} onChange={(e) => setSharePolicy(e.target.value as ShareAccessPolicy)}>
                    <option value="public">公开链接 (public)</option>
                    <option value="passcode">口令保护 (passcode)</option>
                    <option value="workspace_members">仅工作区成员</option>
                  </select>
                </div>
                <div className="rk-form-row">
                  {sharePolicy === 'passcode' && (
                    <input
                      className="rk-input"
                      value={sharePasscode}
                      onChange={(e) => setSharePasscode(e.target.value)}
                      placeholder="访问口令（至少 4 位）"
                    />
                  )}
                  <input
                    className="rk-input font-mono"
                    value={shareQuotaUsd}
                    onChange={(e) => setShareQuotaUsd(e.target.value)}
                    placeholder="AI 预算上限 USD"
                  />
                  <input
                    className="rk-input font-mono"
                    value={shareRpm}
                    onChange={(e) => setShareRpm(e.target.value)}
                    placeholder="限频 RPM"
                  />
                  <label className="rk-section-label">
                    <input type="checkbox" checked={shareByok} onChange={(e) => setShareByok(e.target.checked)} /> 允许访客自带 BYOK
                  </label>
                  <button type="button" className="rk-capsule" data-accent="true" disabled={busy} onClick={() => void handleCreateShareLink()}>
                    生成分享链接
                  </button>
                </div>

                {lastCreatedShareUrl && (
                  <div className="rk-notice">
                    <span className="font-mono rk-truncate">{lastCreatedShareUrl}</span>
                    <button
                      type="button"
                      className="rk-capsule"
                      onClick={() => void navigator.clipboard?.writeText(lastCreatedShareUrl)}
                    >
                      复制链接
                    </button>
                  </div>
                )}

                <div className="rk-app-list">
                  {shareLinks.map((link) => (
                    <div key={link.id} className="rk-app-row">
                      <div className="font-mono rk-section-label">
                        {link.targetKind}:{link.targetValue} · {link.accessPolicy} · 已用 ${microsToUsd(link.spentMicros).toFixed(4)} / $
                        {microsToUsd(link.quotaMicros).toFixed(2)} · {link.revokedAtMs ? '已吊销' : '生效中'}
                      </div>
                      {!link.revokedAtMs && (
                        <button
                          type="button"
                          className="rk-capsule rk-capsule-danger"
                          onClick={() =>
                            void invokeRpc('app-hosting.revokeShareLink', { shareLinkId: link.id }).then(() =>
                              refreshAppDetails(selectedApp.id),
                            )
                          }
                        >
                          吊销
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="rk-card">
                <div className="rk-section-head">
                  <strong>隔离数据检视（KV & Records）</strong>
                  <div className="rk-capsules">
                    <input
                      className="rk-input font-mono"
                      value={recordCollection}
                      onChange={(e) => setRecordCollection(e.target.value)}
                      placeholder="集合名 (如 notes)"
                    />
                    <button type="button" className="rk-capsule" onClick={() => void handleInspectData()}>
                      刷新数据
                    </button>
                  </div>
                </div>
                <div className="rk-section-label">KV 条目 ({kvItems.length}) · Records ({recordItems.length})</div>
                {recordItems.length > 0 && (
                  <pre className="rk-md-pre font-mono">{JSON.stringify(recordItems.slice(0, 10), null, 2)}</pre>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {pendingReapproval && (
        <PermissionReapprovalModal
          pending={pendingReapproval}
          busy={busy}
          onCancel={() => setPendingReapproval(null)}
          onApprove={() => {
            const ins = installs.find((i) => i.id === pendingReapproval.installId);
            if (ins) void handleUpgrade(ins, pendingReapproval.appName, true);
          }}
        />
      )}
    </div>
  );
}

function PermissionReapprovalModal({
  pending,
  busy,
  onCancel,
  onApprove,
}: {
  pending: PendingReapproval;
  busy: boolean;
  onCancel: () => void;
  onApprove: () => void;
}) {
  return (
    <div className="rk-modal-backdrop" role="dialog" aria-label="权限扩容复审确认">
      <div className="rk-cmd-palette">
        <strong>权限扩容复审：{pending.appName}</strong>
        <p className="rk-section-label font-mono">
          v{pending.currentVersion} → v{pending.targetVersion}（升级已冻结，需人工确认新增权限）
        </p>
        <div className="rk-app-list">
          {pending.escalations.map((esc, idx) => (
            <div key={idx} className="rk-notice">
              <div>
                <strong>{DIMENSION_LABELS[esc.dimension] ?? esc.dimension}</strong>：{esc.reason}
                {esc.added && esc.added.length > 0 && (
                  <div className="font-mono">新增: {esc.added.join(', ')}</div>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="rk-capsules">
          <button type="button" className="rk-capsule" disabled={busy} onClick={onCancel}>
            拒绝并保持旧版
          </button>
          <button type="button" className="rk-capsule" data-accent="true" disabled={busy} onClick={onApprove}>
            确认授权并升级
          </button>
        </div>
      </div>
    </div>
  );
}
