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

export type AppHostingTab = 'market' | 'space' | 'publish' | 'manage';

export interface AppHostingWorkbenchProps {
  connected: boolean;
  theme: 'light' | 'dark';
  sandboxOrigin: string;
  activeAppId?: string | null;
  externalTab?: AppHostingTab;
  launchInSidePanel?: boolean;
  onTabChange?: (tab: AppHostingTab) => void;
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

const SHARE_POLICY_LABELS: Record<ShareAccessPolicy, string> = {
  public: '公开访问',
  passcode: '口令访问',
  workspace_members: '仅工作区成员',
};

function formatSyncTime(ts?: number): string {
  if (!ts) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function renderAppIcon(slug: string, hasBinding: boolean) {
  if (slug.includes('note') || slug.includes('doc')) {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <path d="M14 2v6h6M8 13h8M8 17h5" />
      </svg>
    );
  }
  if (hasBinding || slug.includes('invoice') || slug.includes('ai')) {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z" />
        <path d="M8 9h8M8 13h6" />
      </svg>
    );
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}

export function AppHostingWorkbench({
  connected,
  theme,
  sandboxOrigin,
  activeAppId,
  externalTab,
  launchInSidePanel = false,
  onTabChange,
  onSelectActiveApp,
  onInstallsChanged,
  invokeRpc,
}: AppHostingWorkbenchProps) {
  const [tab, setTab] = useState<AppHostingTab>(externalTab ?? 'market');
  const [showCreateAppForm, setShowCreateAppForm] = useState(false);

  const selectTab = useCallback(
    (next: AppHostingTab) => {
      setTab(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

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

  const bindingByAppId = useMemo(() => {
    const map = new Map<string, AppGitBindingSummary>();
    for (const binding of gitBindings) map.set(binding.appId, binding);
    return map;
  }, [gitBindings]);

  const demoApp = useMemo(
    () => apps.find((a) => a.slug === 'quick-notes') ?? apps[0] ?? null,
    [apps],
  );
  const demoInstall = useMemo(
    () => (demoApp ? installByAppId.get(demoApp.id) ?? null : null),
    [demoApp, installByAppId],
  );
  const activeShareCount = useMemo(
    () => shareLinks.filter((l) => !l.revokedAtMs).length,
    [shareLinks],
  );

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
      setShowCreateAppForm(false);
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
      <div className="rk-runner-frame">
        <div className="rk-runner-bar">
          <div className="rk-runner-bar-group">
            <strong>{activeApp.name}</strong>
            <span className="rk-pill-ok tabular-nums">
              v{activeInstall.installedVersion} · {activeInstall.channelFollow}
            </span>
            <span className="font-mono rk-muted-sm">Origin: {sandboxOrigin} (Isolated)</span>
          </div>
          <div className="rk-runner-bar-group">
            <button
              type="button"
              className="rk-btn"
              onClick={() => setPreviewSurface((s) => (s === 'sidebar' ? 'chat-card' : 'sidebar'))}
            >
              视图: {previewSurface === 'sidebar' ? '全画布' : '内嵌卡'}
            </button>
            {hasUpdate && (
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy}
                onClick={() => void handleUpgrade(activeInstall, activeApp.name, false)}
              >
                升级至 v{latestOnChannel}
              </button>
            )}
            <button type="button" className="rk-btn" onClick={() => onSelectActiveApp?.(null)}>
              返回市场
            </button>
          </div>
        </div>

        {notice && (
          <div style={{ padding: '10px 14px 0' }}>
            <div className={`rk-notice ${notice.kind === 'error' ? 'rk-notice-error' : ''}`}>
              <span>{notice.text}</span>
              <button type="button" className="rk-chip-x" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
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

  // ---- View 2: App Hosting Market, Space & Share Control Center (1:1 Cindy Design Spec) ----
  const createFormVisible = showCreateAppForm || gitBindings.length === 0;

  return (
    <div className="rk-app-view">
      <div className="rk-app-container">
        <div className="rk-app-page-header">
          <div>
            <div className="rk-app-eyebrow">应用插件托管与分发中心</div>
            <h1 className="rk-app-page-title">托管应用与 Space 空间</h1>
          </div>
          <div className="rk-seg-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'market'}
              className={`rk-seg-tab tabular-nums${tab === 'market' ? ' active' : ''}`}
              onClick={() => selectTab('market')}
            >
              市场与已装 ({apps.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'space'}
              className={`rk-seg-tab${tab === 'space' ? ' active' : ''}`}
              onClick={() => selectTab('space')}
            >
              Space 与 GitHub/GitLab
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'publish'}
              className={`rk-seg-tab${tab === 'publish' ? ' active' : ''}`}
              onClick={() => selectTab('publish')}
            >
              打包 / 导入
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'manage'}
              className={`rk-seg-tab${tab === 'manage' ? ' active' : ''}`}
              onClick={() => selectTab('manage')}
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
            <div className="rk-flat-card">
              <div className="rk-flat-card-head">
                <div className="rk-flat-card-head-main">
                  <div className="rk-flat-card-title">零构建微应用隔离沙箱</div>
                  <div className="rk-flat-card-desc">
                    所有托管微应用运行在独立隔离 Origin
                    {sandboxOrigin ? ` (${sandboxOrigin})` : ''}
                    ，自动注入 /_rakko/bridge.js 与双主题同步。
                  </div>
                </div>
                <div className="rk-app-head-actions">
                  <button
                    type="button"
                    className="rk-btn"
                    onClick={() => {
                      setShowCreateAppForm(true);
                      selectTab('space');
                    }}
                  >
                    + 新建 Space 应用
                  </button>
                  {demoInstall && (
                    <button
                      type="button"
                      className="rk-btn"
                      disabled={!connected || busy}
                      title="发布 v1.1.0 权限扩容版以体验 8 维权限复审拦截"
                      onClick={() => void handleInstallDemo(true)}
                    >
                      推送扩容演示版
                    </button>
                  )}
                  {demoApp && demoInstall && demoApp.status !== 'suspended' ? (
                    <button
                      type="button"
                      className="rk-btn-solid"
                      onClick={() => {
                        setSelectedAppId(demoApp.id);
                        onSelectActiveApp?.(demoApp.id);
                      }}
                    >
                      在右侧栏打开示范应用
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rk-btn-solid"
                      disabled={!connected || busy}
                      onClick={() => void handleInstallDemo(false)}
                    >
                      一键安装示范应用
                    </button>
                  )}
                </div>
              </div>
            </div>

            {apps.length === 0 ? (
              <div className="rk-flat-card">
                <div className="rk-flat-card-head">
                  <div className="rk-flat-card-head-main">
                    <div className="rk-flat-card-title">暂无已托管应用</div>
                    <div className="rk-flat-card-desc">
                      点击上方「一键安装示范应用」立即体验，或前往 Space 创建并绑定 Git 实时推送。
                    </div>
                  </div>
                  <div className="rk-app-head-actions">
                    <button type="button" className="rk-btn" onClick={() => selectTab('publish')}>
                      从本地目录打包
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="rk-app-grid">
                {apps.map((app) => {
                  const ins = installByAppId.get(app.id);
                  const binding = bindingByAppId.get(app.id);
                  const activeChannel: AppChannel = ins
                    ? ins.channelFollow
                    : app.channels.stable
                      ? 'stable'
                      : app.channels.beta
                        ? 'beta'
                        : 'draft';
                  const displayVersion = ins
                    ? ins.installedVersion
                    : app.channels.stable ?? app.channels.beta ?? app.channels.draft;
                  const latest = ins
                    ? app.channels[ins.channelFollow]
                    : app.channels.stable ?? app.channels.beta ?? app.channels.draft;
                  const canUpgrade = Boolean(ins && latest && latest !== ins.installedVersion);
                  const channelPillClass =
                    activeChannel === 'stable' ? 'rk-pill-ok tabular-nums' : 'rk-pill-warn tabular-nums';

                  return (
                    <div key={app.id} className="rk-flat-card">
                      <div className="rk-app-card-top">
                        <div className="rk-app-icon-sq">{renderAppIcon(app.slug, Boolean(binding))}</div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="rk-flat-card-title rk-truncate">{app.name}</div>
                          <div className="rk-flat-card-desc rk-app-card-desc">
                            {app.description ||
                              (binding
                                ? `Space 托管应用 · 自动推送至 ${binding.draftBranch} 分支`
                                : `隔离沙箱微应用 · ${app.slug}`)}
                          </div>
                        </div>
                      </div>

                      <div className="rk-tag-row">
                        {app.status === 'suspended' ? (
                          <span className="rk-badge-danger">已下架</span>
                        ) : displayVersion ? (
                          <span className={channelPillClass}>
                            {activeChannel} · v{displayVersion}
                          </span>
                        ) : (
                          <span className="rk-pill">未发布版本</span>
                        )}
                        {ins?.pinnedToSidebar && <span className="rk-pill">已钉选侧栏</span>}
                        {binding?.autoSync && <span className="rk-pill-accent">自动同步开启</span>}
                        {binding ? (
                          <span className="rk-pill font-mono rk-truncate" title={binding.repoFullName}>
                            {binding.repoFullName}
                          </span>
                        ) : (
                          <span className="rk-pill font-mono">{app.slug}</span>
                        )}
                      </div>

                      <div className="rk-app-card-actions">
                        {ins ? (
                          <button
                            type="button"
                            className="rk-btn-solid"
                            disabled={app.status === 'suspended'}
                            onClick={() => {
                              setSelectedAppId(app.id);
                              onSelectActiveApp?.(app.id);
                            }}
                          >
                            右侧栏运行
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rk-btn-solid"
                            disabled={busy || app.status === 'suspended'}
                            onClick={() => void handleInstallApp(app)}
                          >
                            安装应用
                          </button>
                        )}
                        {canUpgrade && ins && (
                          <button
                            type="button"
                            className="rk-btn"
                            disabled={busy}
                            onClick={() => void handleUpgrade(ins, app.name, false)}
                          >
                            升级 → v{latest}
                          </button>
                        )}
                        {binding ? (
                          <button type="button" className="rk-btn" onClick={() => selectTab('space')}>
                            Git 同步详情
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rk-btn"
                            onClick={() => {
                              setSelectedAppId(app.id);
                              selectTab('manage');
                            }}
                          >
                            版本与分享
                          </button>
                        )}
                        {ins && (
                          <button
                            type="button"
                            className={`rk-btn rk-app-pin-btn${ins.pinnedToSidebar ? ' pinned' : ''}`}
                            title={ins.pinnedToSidebar ? '取消钉选到左侧栏' : '钉选到左侧栏'}
                            aria-label={ins.pinnedToSidebar ? '取消钉选到左侧栏' : '钉选到左侧栏'}
                            onClick={() => void handleTogglePin(ins)}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill={ins.pinnedToSidebar ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 17v5" />
                              <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                            </svg>
                          </button>
                        )}
                        {app.status !== 'suspended' && (
                          <button
                            type="button"
                            className="rk-btn-danger"
                            style={{ marginLeft: 'auto' }}
                            disabled={busy}
                            onClick={() => void handleSuspend(app)}
                          >
                            下架
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'space' && (
          <div className="rk-app-grid-col">
            <div className="rk-flat-card">
              <div className="rk-flat-card-head">
                <div className="rk-flat-card-head-main">
                  <div className="rk-flat-card-title">用户托管空间 (App Space)</div>
                  <div className="rk-flat-card-desc">
                    为当前用户创建独立 Space，每个页面/AI 应用自动建仓并绑定实时推送。
                  </div>
                </div>
                <span className="rk-pill-ok">默认空间 · {spaceSlug || 'personal'}</span>
              </div>

              <div className="rk-app-form-grid">
                <div className="rk-app-field">
                  <label htmlFor="rk-space-name">空间名称</label>
                  <input
                    id="rk-space-name"
                    className="rk-input"
                    value={spaceName}
                    onChange={(e) => setSpaceName(e.target.value)}
                    placeholder="默认应用空间"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-space-provider">Git 托管连接</label>
                  <select
                    id="rk-space-provider"
                    className="rk-select"
                    value={spaceProviderId}
                    onChange={(e) => setSpaceProviderId(e.target.value)}
                  >
                    <option value="">暂不绑定远端（仅本地 Space）</option>
                    {gitProviders.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.defaultNamespace || p.kind} ({p.hasToken ? '已静态加密' : '未设 Token'})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-space-slug">空间标识 (Slug)</label>
                  <input
                    id="rk-space-slug"
                    className="rk-input font-mono"
                    value={spaceSlug}
                    onChange={(e) => setSpaceSlug(e.target.value)}
                    placeholder="personal"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-space-ns">默认 Org / Group 命名空间</label>
                  <input
                    id="rk-space-ns"
                    className="rk-input font-mono"
                    value={spaceNamespace}
                    onChange={(e) => setSpaceNamespace(e.target.value)}
                    placeholder="留空使用账号默认空间"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-space-vis">新建仓库默认可见性</label>
                  <select
                    id="rk-space-vis"
                    className="rk-select"
                    value={spaceVisibility}
                    onChange={(e) => setSpaceVisibility(e.target.value as GitRepoVisibility)}
                  >
                    <option value="private">私有仓库 (private)</option>
                    <option value="internal">组织内部 (internal)</option>
                    <option value="public">公开仓库 (public)</option>
                  </select>
                </div>
              </div>

              <div className="rk-app-form-foot">
                <label className="rk-check-label">
                  <input
                    type="checkbox"
                    checked={spaceAutoSyncDefault}
                    onChange={(e) => setSpaceAutoSyncDefault(e.target.checked)}
                  />
                  默认开启变更防抖实时推送 (draft)
                </label>
                <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveSpace()}>
                  保存空间配置
                </button>
              </div>
            </div>

            <div className="rk-flat-card">
              <div className="rk-flat-card-head">
                <div className="rk-flat-card-head-main">
                  <div className="rk-flat-card-title tabular-nums">
                    Space 应用源码与实时推送状态 ({gitBindings.length})
                  </div>
                  <div className="rk-flat-card-desc">
                    保存源码自动推送 draft 分支；发版晋升 stable 时自动合并 main 并打不可变 Tag。
                  </div>
                </div>
                <button
                  type="button"
                  className={createFormVisible && gitBindings.length > 0 ? 'rk-btn' : 'rk-btn-solid'}
                  onClick={() => setShowCreateAppForm((v) => !v)}
                >
                  {createFormVisible && gitBindings.length > 0 ? '收起新建表单' : '+ 一键新建应用并建仓'}
                </button>
              </div>

              {createFormVisible && (
                <div className="rk-app-subpanel">
                  <div className="rk-app-form-grid">
                    <div className="rk-app-field">
                      <label htmlFor="rk-new-app-name">应用名称</label>
                      <input
                        id="rk-new-app-name"
                        className="rk-input"
                        value={newAppName}
                        onChange={(e) => setNewAppName(e.target.value)}
                        placeholder="如：发票核验助手"
                      />
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-new-app-slug">应用 Slug（仓库名）</label>
                      <input
                        id="rk-new-app-slug"
                        className="rk-input font-mono"
                        value={newAppSlug}
                        onChange={(e) => setNewAppSlug(e.target.value)}
                        placeholder="如：invoice-helper"
                      />
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-new-app-tpl">应用模板</label>
                      <select
                        id="rk-new-app-tpl"
                        className="rk-select"
                        value={newAppTemplate}
                        onChange={(e) => setNewAppTemplate(e.target.value as AppTemplateKind)}
                      >
                        <option value="ai-app">AI 交互微应用模板</option>
                        <option value="web-page">轻量页面应用模板</option>
                      </select>
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-new-app-desc">应用简介（可选）</label>
                      <input
                        id="rk-new-app-desc"
                        className="rk-input"
                        value={newAppDesc}
                        onChange={(e) => setNewAppDesc(e.target.value)}
                        placeholder="简述该应用的业务场景与能力"
                      />
                    </div>
                  </div>
                  <div className="rk-app-form-foot">
                    <div className="rk-tag-row">
                      <label className="rk-check-label">
                        <input
                          type="checkbox"
                          checked={newAppCreateRemote}
                          onChange={(e) => setNewAppCreateRemote(e.target.checked)}
                        />
                        自动在 GitHub/GitLab 建仓
                      </label>
                      <label className="rk-check-label">
                        <input
                          type="checkbox"
                          checked={newAppAutoSync}
                          onChange={(e) => setNewAppAutoSync(e.target.checked)}
                        />
                        开启文件变更防抖实时推送 (draft)
                      </label>
                    </div>
                    <button
                      type="button"
                      className="rk-btn-solid"
                      disabled={busy || !connected || !newAppSlug.trim()}
                      onClick={() => void handleCreateSpaceApp()}
                    >
                      一键创建并托管
                    </button>
                  </div>
                </div>
              )}

              {gitBindings.length === 0 ? (
                <div className="rk-flat-card-desc">
                  暂无 Space 绑定应用。填写上方表单即可自动初始化源码、注册应用并绑定 Git 实时推送。
                </div>
              ) : (
                <div className="rk-app-list">
                  {gitBindings.map((b) => (
                    <div key={b.id} className="rk-sync-row">
                      <div className="rk-sync-main">
                        <div className="rk-sync-title">
                          <span className="font-mono">{b.repoFullName}</span>
                          {b.autoSync ? (
                            <span className="rk-pill-accent">自动推送 {b.draftBranch}</span>
                          ) : (
                            <span className="rk-pill">手动同步</span>
                          )}
                          <span
                            className={
                              b.syncStatus === 'synced'
                                ? 'rk-pill-ok'
                                : b.syncStatus === 'error'
                                  ? 'rk-badge-danger'
                                  : 'rk-pill'
                            }
                          >
                            {b.syncStatus}
                          </span>
                          {b.lastTag && <span className="rk-pill font-mono">{b.lastTag}</span>}
                        </div>
                        <div className="rk-sync-meta font-mono tabular-nums">
                          {b.repoWebUrl || b.localDir}
                          {b.lastCommitSha ? ` · commit ${b.lastCommitSha.slice(0, 7)}` : ''}
                          {` · 上次同步 ${formatSyncTime(b.lastSyncAtMs)}`}
                        </div>
                        {b.lastError && <div className="rk-notice rk-notice-error">{b.lastError}</div>}
                      </div>
                      <div className="rk-sync-actions">
                        <button
                          type="button"
                          className="rk-btn"
                          disabled={busy}
                          onClick={() => void handleSyncAppNow(b.appId, 'push')}
                        >
                          立即推送
                        </button>
                        {b.repoCloneUrl && (
                          <button
                            type="button"
                            className="rk-btn"
                            disabled={busy}
                            onClick={() => void handleSyncAppNow(b.appId, 'pull')}
                          >
                            拉取远端
                          </button>
                        )}
                        <button type="button" className="rk-btn" onClick={() => void handleToggleAutoSync(b)}>
                          实时监听: {b.autoSync ? '开' : '关'}
                        </button>
                        <button
                          type="button"
                          className="rk-btn-solid"
                          onClick={() => {
                            setSelectedAppId(b.appId);
                            selectTab('manage');
                          }}
                        >
                          版本与打 Tag
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rk-flat-card">
              <div className="rk-flat-card-head">
                <div className="rk-flat-card-head-main">
                  <div className="rk-flat-card-title">GitHub / GitLab 托管连接</div>
                  <div className="rk-flat-card-desc">
                    Personal Access Token 使用 DPAPI + AES-256-GCM 静态加密存储，绝不写入 .git/config。
                  </div>
                </div>
                <span className="rk-pill tabular-nums">已配置 · {gitProviders.length}</span>
              </div>

              {gitProviders.length > 0 && (
                <div className="rk-app-list">
                  {gitProviders.map((prov) => (
                    <div key={prov.id} className="rk-sync-row">
                      <div className="rk-sync-main">
                        <div className="rk-sync-title">
                          <span>{prov.name}</span>
                          <span className="rk-pill font-mono">{prov.kind}</span>
                          <span className={prov.hasToken ? 'rk-pill-ok' : 'rk-pill-warn'}>
                            {prov.hasToken ? '凭据已静态加密' : '未配置 Token'}
                          </span>
                        </div>
                        <div className="rk-sync-meta font-mono">
                          {prov.webBaseUrl} · 命名空间: {prov.defaultNamespace || '(账号默认)'} · 默认 {prov.defaultVisibility}
                        </div>
                      </div>
                      <div className="rk-sync-actions">
                        <button
                          type="button"
                          className="rk-btn"
                          disabled={busy}
                          onClick={() => void handleTestGitProvider(prov.id)}
                        >
                          测试连接
                        </button>
                        <button
                          type="button"
                          className="rk-btn-danger"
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

              <div className="rk-app-form-grid">
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-kind">托管平台</label>
                  <select
                    id="rk-gp-kind"
                    className="rk-select"
                    value={gpKind}
                    onChange={(e) => setGpKind(e.target.value as GitProviderKind)}
                  >
                    <option value="github">GitHub / GitHub Enterprise</option>
                    <option value="gitlab">GitLab.com / 自建私有 GitLab</option>
                  </select>
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-name">连接名称</label>
                  <input
                    id="rk-gp-name"
                    className="rk-input"
                    value={gpName}
                    onChange={(e) => setGpName(e.target.value)}
                    placeholder="如：公司自建 GitLab"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-url">服务地址（留空默认官方）</label>
                  <input
                    id="rk-gp-url"
                    className="rk-input font-mono"
                    value={gpBaseUrl}
                    onChange={(e) => setGpBaseUrl(e.target.value)}
                    placeholder={gpKind === 'github' ? 'https://github.com' : 'https://gitlab.internal.corp'}
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-ns">默认 Org / Group 命名空间</label>
                  <input
                    id="rk-gp-ns"
                    className="rk-input font-mono"
                    value={gpNamespace}
                    onChange={(e) => setGpNamespace(e.target.value)}
                    placeholder="如：rakko-apps"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-token">Personal Access Token</label>
                  <input
                    id="rk-gp-token"
                    className="rk-input font-mono"
                    type="password"
                    value={gpToken}
                    onChange={(e) => setGpToken(e.target.value)}
                    placeholder="静态加密存储，不落 .git/config"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-gp-vis">默认仓库可见性</label>
                  <select
                    id="rk-gp-vis"
                    className="rk-select"
                    value={gpVisibility}
                    onChange={(e) => setGpVisibility(e.target.value as GitRepoVisibility)}
                  >
                    <option value="private">private</option>
                    <option value="internal">internal</option>
                    <option value="public">public</option>
                  </select>
                </div>
              </div>

              <div className="rk-app-head-actions">
                <button
                  type="button"
                  className="rk-btn"
                  disabled={busy || !gpToken.trim()}
                  onClick={() => void handleTestGitProvider()}
                >
                  测试连通性
                </button>
                <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleSaveGitProvider()}>
                  保存托管连接
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === 'publish' && (
          <div className="rk-app-grid-col">
            <div className="rk-flat-card">
              <div>
                <div className="rk-flat-card-title">从本地目录 Pre-flight 自检并打包发布</div>
                <div className="rk-flat-card-desc">
                  严格校验 rakko.app.json、阻断路径穿越/符号链接/非法 MIME，并生成 CHECKSUMS.sha256。
                </div>
              </div>

              <div className="rk-app-form-grid">
                <div className="rk-app-field">
                  <label htmlFor="rk-pub-dir">源码目录路径</label>
                  <input
                    id="rk-pub-dir"
                    className="rk-input font-mono"
                    value={sourceDir}
                    onChange={(e) => setSourceDir(e.target.value)}
                    placeholder="C:\projects\my-rakko-app"
                  />
                </div>
                <div className="rk-app-field">
                  <label htmlFor="rk-pub-ch">发布通道</label>
                  <select
                    id="rk-pub-ch"
                    className="rk-select"
                    value={publishChannel}
                    onChange={(e) => setPublishChannel(e.target.value as AppChannel)}
                  >
                    <option value="draft">draft（草稿预览）</option>
                    <option value="beta">beta（团队灰度）</option>
                    <option value="stable">stable（正式版）</option>
                  </select>
                </div>
                <div className="rk-app-field rk-app-field-full">
                  <label htmlFor="rk-pub-log">版本变更说明（可选）</label>
                  <input
                    id="rk-pub-log"
                    className="rk-input"
                    value={changelog}
                    onChange={(e) => setChangelog(e.target.value)}
                    placeholder="描述本次打包新增的能力或修复内容"
                  />
                </div>
              </div>

              <div className="rk-app-head-actions">
                <button
                  type="button"
                  className="rk-btn"
                  disabled={busy || !sourceDir.trim()}
                  onClick={() => void handleValidateDir()}
                >
                  运行 Pre-flight 自检
                </button>
                <button
                  type="button"
                  className="rk-btn"
                  disabled={busy || !sourceDir.trim()}
                  onClick={() => void handlePackDir(true)}
                >
                  一键打草稿预览 / 重刷
                </button>
                <button
                  type="button"
                  className="rk-btn-solid"
                  disabled={busy || !sourceDir.trim()}
                  onClick={() => void handlePackDir(false)}
                >
                  打包并发布
                </button>
              </div>
            </div>

            <div className="rk-flat-card">
              <div>
                <div className="rk-flat-card-title">导入离线 .rakko 标准插件包</div>
                <div className="rk-flat-card-desc">
                  导入时强制执行路径穿越/Symlink 阻断、白名单 MIME 与 CHECKSUMS.sha256 全量验签。
                </div>
              </div>
              <div className="rk-sync-row">
                <input
                  className="rk-app-file-input"
                  type="file"
                  accept=".rakko,.zip"
                  disabled={busy}
                  onChange={(e) => void handleImportBundleFile(e)}
                />
                <span className="rk-pill">支持 .rakko / .zip</span>
              </div>
            </div>

            {preflight && (
              <div className="rk-flat-card">
                <div className="rk-flat-card-head">
                  <div className="rk-flat-card-title">Pre-flight 自检报告</div>
                  <span className={preflight.valid ? 'rk-pill-ok' : 'rk-badge-danger'}>
                    {preflight.valid ? '校验通过' : '未通过'}
                  </span>
                </div>
                <div className="rk-sync-meta font-mono tabular-nums">
                  文件数: {preflight.fileCount} · 总大小: {(preflight.totalBytes / 1024).toFixed(1)} KB
                </div>
                {preflight.errors.map((err, i) => (
                  <div key={i} className="rk-notice rk-notice-error">
                    {err}
                  </div>
                ))}
                {preflight.escalations.length > 0 && (
                  <div className="rk-flat-card-desc">
                    检测到权限扩容（升级时将触发人工复审确认）：
                    {preflight.escalations.map((e) => `${DIMENSION_LABELS[e.dimension] ?? e.dimension}`).join('、')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {tab === 'manage' && (
          <div className="rk-app-grid-col">
            <div className="rk-flat-card">
              <div className="rk-flat-card-head">
                <div className="rk-flat-card-head-main">
                  <div className="rk-flat-card-title">选择管理应用</div>
                  <div className="rk-flat-card-desc">查看并管理指定应用的不可变版本、独立分享链接与隔离存储数据。</div>
                </div>
                {apps.length > 0 ? (
                  <select
                    className="rk-select"
                    style={{ minWidth: 240 }}
                    value={selectedAppId}
                    onChange={(e) => setSelectedAppId(e.target.value)}
                  >
                    {apps.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.slug})
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="rk-pill">暂无可管理应用</span>
                )}
              </div>
            </div>

            {selectedApp && (
              <>
                <div className="rk-flat-card">
                  <div className="rk-flat-card-head">
                    <div className="rk-flat-card-head-main">
                      <div className="rk-flat-card-title">独立分享 URL（口令 + 微美元配额 + 访客 BYOK）</div>
                      <div className="rk-flat-card-desc">
                        分享链接直接运行在隔离沙箱 Origin，支持口令防爆破、RPM 限流与配额熔断。
                      </div>
                    </div>
                    <span className="rk-pill-ok tabular-nums">有效链接 · {activeShareCount}</span>
                  </div>

                  <div className="rk-app-form-grid">
                    <div className="rk-app-field">
                      <label htmlFor="rk-sh-kind">绑定目标类型</label>
                      <select
                        id="rk-sh-kind"
                        className="rk-select"
                        value={shareTargetKind}
                        onChange={(e) => setShareTargetKind(e.target.value as 'channel' | 'version')}
                      >
                        <option value="channel">绑定通道</option>
                        <option value="version">绑定固定版本</option>
                      </select>
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-sh-val">目标通道 / 版本号</label>
                      <input
                        id="rk-sh-val"
                        className="rk-input font-mono"
                        value={shareTargetValue}
                        onChange={(e) => setShareTargetValue(e.target.value)}
                        placeholder="stable 或 1.0.0"
                      />
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-sh-policy">访问策略</label>
                      <select
                        id="rk-sh-policy"
                        className="rk-select"
                        value={sharePolicy}
                        onChange={(e) => setSharePolicy(e.target.value as ShareAccessPolicy)}
                      >
                        <option value="passcode">口令保护 (passcode)</option>
                        <option value="public">公开链接 (public)</option>
                        <option value="workspace_members">仅工作区成员</option>
                      </select>
                    </div>
                    {sharePolicy === 'passcode' && (
                      <div className="rk-app-field">
                        <label htmlFor="rk-sh-pass">访问口令</label>
                        <input
                          id="rk-sh-pass"
                          className="rk-input"
                          value={sharePasscode}
                          onChange={(e) => setSharePasscode(e.target.value)}
                          placeholder="至少 4 位口令"
                        />
                      </div>
                    )}
                    <div className="rk-app-field">
                      <label htmlFor="rk-sh-quota">AI 预算上限 (USD)</label>
                      <input
                        id="rk-sh-quota"
                        className="rk-input font-mono tabular-nums"
                        value={shareQuotaUsd}
                        onChange={(e) => setShareQuotaUsd(e.target.value)}
                        placeholder="2.00"
                      />
                    </div>
                    <div className="rk-app-field">
                      <label htmlFor="rk-sh-rpm">限频 (RPM)</label>
                      <input
                        id="rk-sh-rpm"
                        className="rk-input font-mono tabular-nums"
                        value={shareRpm}
                        onChange={(e) => setShareRpm(e.target.value)}
                        placeholder="30"
                      />
                    </div>
                  </div>

                  <div className="rk-app-form-foot">
                    <label className="rk-check-label">
                      <input type="checkbox" checked={shareByok} onChange={(e) => setShareByok(e.target.checked)} />
                      允许访客自带 BYOK Key
                    </label>
                    <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void handleCreateShareLink()}>
                      生成分享链接
                    </button>
                  </div>

                  {lastCreatedShareUrl && (
                    <div className="rk-sync-row">
                      <div className="rk-sync-main">
                        <div className="rk-sync-title">
                          <span className="font-mono rk-truncate">{lastCreatedShareUrl}</span>
                          <span className="rk-pill-accent">新生成 · 仅显示一次</span>
                        </div>
                      </div>
                      <div className="rk-sync-actions">
                        <button
                          type="button"
                          className="rk-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(lastCreatedShareUrl);
                            setNotice({ kind: 'info', text: '已复制分享链接到剪贴板' });
                          }}
                        >
                          复制链接
                        </button>
                      </div>
                    </div>
                  )}

                  {shareLinks.length > 0 && (
                    <div className="rk-app-list">
                      {shareLinks.map((link) => (
                        <div key={link.id} className="rk-sync-row">
                          <div className="rk-sync-main">
                            <div className="rk-sync-title">
                              <span className="font-mono">
                                {link.targetKind}:{link.targetValue}
                              </span>
                              <span className={link.revokedAtMs ? 'rk-pill' : 'rk-pill-ok'}>
                                {link.revokedAtMs ? '已吊销' : '生效中'}
                              </span>
                            </div>
                            <div className="rk-sync-meta tabular-nums">
                              策略：{SHARE_POLICY_LABELS[link.accessPolicy] ?? link.accessPolicy} · 配额 $
                              {microsToUsd(link.spentMicros).toFixed(4)} / ${microsToUsd(link.quotaMicros).toFixed(2)} ·{' '}
                              {link.rateLimitRpm} RPM
                              {link.allowVisitorByok ? ' · 允许访客 BYOK' : ''}
                            </div>
                          </div>
                          {!link.revokedAtMs && (
                            <div className="rk-sync-actions">
                              <button
                                type="button"
                                className="rk-btn-danger"
                                onClick={() =>
                                  void invokeRpc('app-hosting.revokeShareLink', { shareLinkId: link.id }).then(() =>
                                    refreshAppDetails(selectedApp.id),
                                  )
                                }
                              >
                                一键吊销
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rk-flat-card">
                  <div className="rk-flat-card-head">
                    <div className="rk-flat-card-head-main">
                      <div className="rk-flat-card-title">不可变版本历史与通道回滚</div>
                      <div className="rk-flat-card-desc">
                        每个版本均带 SHA-256 校验与不可变归档，支持一键晋升 stable 并同步打 Git Tag。
                      </div>
                    </div>
                    <span className="rk-pill tabular-nums">{releases.length} 个版本</span>
                  </div>

                  {releases.length === 0 ? (
                    <div className="rk-flat-card-desc">暂无已发布版本记录。</div>
                  ) : (
                    <div className="rk-app-list">
                      {releases.map((rel) => {
                        const isStable = selectedApp.channels.stable === rel.version;
                        const isBeta = selectedApp.channels.beta === rel.version;
                        const isDraft = selectedApp.channels.draft === rel.version;
                        return (
                          <div key={rel.id} className="rk-sync-row">
                            <div className="rk-sync-main">
                              <div className="rk-sync-title">
                                <span className="font-mono tabular-nums">v{rel.version}</span>
                                {isStable && <span className="rk-pill-ok">stable</span>}
                                {isBeta && <span className="rk-pill-warn">beta</span>}
                                {isDraft && <span className="rk-pill">draft</span>}
                                <span className="rk-pill">{rel.approvalStatus}</span>
                              </div>
                              <div className="rk-sync-meta font-mono">
                                sha256:{rel.packageSha256.slice(0, 12)}
                                {rel.gitCommitSha ? ` · git:${rel.gitCommitSha.slice(0, 7)}` : ''}
                                {rel.changelog ? ` · ${rel.changelog}` : ''}
                              </div>
                            </div>
                            <div className="rk-sync-actions">
                              <button
                                type="button"
                                className={isStable ? 'rk-btn' : 'rk-btn-solid'}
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
                                晋升 stable + 打 Tag
                              </button>
                              <button type="button" className="rk-btn" onClick={() => void handleExportBundle(rel.id)}>
                                导出 .rakko
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="rk-flat-card">
                  <div className="rk-flat-card-head">
                    <div className="rk-flat-card-head-main">
                      <div className="rk-flat-card-title">隔离数据检视（KV & Records）</div>
                      <div className="rk-flat-card-desc tabular-nums">
                        KV 条目 ({kvItems.length}) · Records ({recordItems.length})
                      </div>
                    </div>
                    <div className="rk-app-head-actions">
                      <input
                        className="rk-input font-mono"
                        style={{ width: 168 }}
                        value={recordCollection}
                        onChange={(e) => setRecordCollection(e.target.value)}
                        placeholder="集合名 (如 notes)"
                      />
                      <button type="button" className="rk-btn" onClick={() => void handleInspectData()}>
                        刷新数据
                      </button>
                    </div>
                  </div>
                  {kvItems.length > 0 && (
                    <div className="rk-app-list">
                      {kvItems.slice(0, 8).map((kv) => (
                        <div key={kv.key} className="rk-kv-row">
                          <span className="font-mono">{kv.key}</span>
                          <span className="font-mono rk-muted-sm tabular-nums">{kv.sizeBytes} B</span>
                        </div>
                      ))}
                    </div>
                  )}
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
      <div className="rk-modal-card">
        <div>
          <div className="rk-flat-card-title">权限扩容复审：{pending.appName}</div>
          <div className="rk-flat-card-desc font-mono tabular-nums">
            v{pending.currentVersion} → v{pending.targetVersion}（升级已冻结，需人工确认新增权限）
          </div>
        </div>
        <div className="rk-app-list">
          {pending.escalations.map((esc, idx) => (
            <div key={idx} className="rk-sync-row">
              <div className="rk-sync-main">
                <div className="rk-sync-title">{DIMENSION_LABELS[esc.dimension] ?? esc.dimension}</div>
                <div className="rk-flat-card-desc">{esc.reason}</div>
                {esc.added && esc.added.length > 0 && (
                  <div className="rk-sync-meta font-mono">新增: {esc.added.join(', ')}</div>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="rk-app-head-actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="rk-btn" disabled={busy} onClick={onCancel}>
            拒绝并保持旧版
          </button>
          <button type="button" className="rk-btn-solid" disabled={busy} onClick={onApprove}>
            确认授权并升级
          </button>
        </div>
      </div>
    </div>
  );
}
