import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  AudioWaveform,
  BarChart3,
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  Cpu,
  Database,
  Eye,
  EyeOff,
  Fish,
  ICON_STROKE,
  Info,
  Keyboard,
  MoreHorizontal,
  Network,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
} from '@rakko/design-system/icons';
import type { DesktopBootstrap, WorkspaceStorageOverview } from '@rakko/contracts';
import { DesktopSettingsPanel } from './components/DesktopSettingsPanel.js';
import { StorageSettingsPanel } from './components/StorageSettingsPanel.js';

export interface ProviderModelEntry {
  id: string;
  displayName?: string;
  vendor?: string;
  kind?: 'chat' | 'embedding';
  contextWindow?: number;
  inputMicrosPer1k?: number;
  outputMicrosPer1k?: number;
  reasoningEffort?: '' | 'low' | 'medium' | 'high';
  enabled: boolean;
}

export interface SettingsProviderItem {
  providerId: string;
  displayName?: string;
  enabled?: boolean;
  sortOrder?: number;
  allowRemoteCall?: boolean;
  modelGroup: 'all' | 'fast' | 'standard' | 'expert' | 'vision-cua';
  protocol: 'openai-chat' | 'anthropic-messages' | 'gemini-native';
  baseUrl: string;
  modelId: string;
  models?: ProviderModelEntry[];
  customHeaders?: Record<string, string>;
  hasApiKey: boolean;
  isEnvDefault?: boolean;
}

export interface SettingsRouteSummary {
  group: 'fast' | 'standard' | 'expert' | 'vision-cua';
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
}

export interface SettingsViewProps {
  connected: boolean;
  initialSection?: SettingsSectionId;
  desktopBoot?: DesktopBootstrap | null;
  storageOverview?: WorkspaceStorageOverview | null;
  onStorageOverviewChange?: (next: WorkspaceStorageOverview) => void;
  wsUrl?: string;
  wsState?: string;
  accountName?: string;
  accountId?: string;
  onAccountNameChange?: (name: string) => void;
  onDesktopBootChange?: (next: DesktopBootstrap) => void;
  onSwitchControlPlane?: (profileId: string) => Promise<void>;
  providers: SettingsProviderItem[];
  activeEnvProvider?: SettingsProviderItem | null;
  routes: SettingsRouteSummary[];
  onBack: () => void;
  onRefreshProviders: () => Promise<void>;
  invokeRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  showToast: (text: string) => void;
}

type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'personalize'
  | 'providers'
  | 'billing'
  | 'usage'
  | 'shortcuts'
  | 'storage'
  | 'about';

const SETTINGS_NAV: ReadonlyArray<{ id: SettingsSectionId; label: string; ready?: boolean }> = [
  { id: 'general', label: '通用', ready: true },
  { id: 'appearance', label: '外观' },
  { id: 'personalize', label: '个性化' },
  { id: 'providers', label: '模型供应商', ready: true },
  { id: 'billing', label: '用量和计费' },
  { id: 'usage', label: '用量历史' },
  { id: 'shortcuts', label: '键盘快捷键', ready: true },
  { id: 'storage', label: '存储空间', ready: true },
  { id: 'about', label: '关于', ready: true },
];

const PROTOCOL_LABELS: Record<SettingsProviderItem['protocol'], string> = {
  'openai-chat': 'OpenAI 兼容',
  'anthropic-messages': 'Anthropic',
  'gemini-native': 'Google Gemini',
};

const GROUP_LABELS: Record<SettingsProviderItem['modelGroup'], string> = {
  all: '全部路由组',
  standard: '主力 (standard)',
  fast: '极速 (fast)',
  expert: '专家 (expert)',
  'vision-cua': '视觉 (vision-cua)',
};

const EFFORT_LABELS: Record<string, string> = {
  '': '',
  low: '低',
  medium: '中',
  high: '高',
};

function formatHost(baseUrl: string): string {
  return baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function formatContextWindow(n?: number): string {
  if (!n || n <= 0) return '—';
  return n.toLocaleString('en-US');
}

function formatPricePerMillion(microsPer1k?: number): string {
  if (microsPer1k === undefined || microsPer1k <= 0) return '';
  // micros per 1k tokens * 1000 / 1_000_000 = microsPer1k / 1000 USD per 1M tokens
  const usd = microsPer1k / 1000;
  return `$${usd < 0.01 ? usd.toFixed(4) : usd < 1 ? usd.toFixed(2) : usd.toFixed(2)}`;
}

function slugifyProviderId(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || `custom-${Date.now().toString(36)}`;
}

function inferVendorClient(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (/deepseek/i.test(lower)) return '深度求索';
  if (/minimax|abab/i.test(lower)) return 'MINIMAX';
  if (/claude|anthropic/i.test(lower)) return 'Anthropic';
  if (/gpt|o1|o3|o4|openai/i.test(lower)) return 'OpenAI';
  if (/gemini|gemma|google/i.test(lower)) return 'Google';
  if (/qwen|qwq/i.test(lower)) return '通义千问';
  if (/glm|chatglm/i.test(lower)) return '智谱';
  if (/kimi|moonshot/i.test(lower)) return 'Moonshot';
  if (/llama|meta/i.test(lower)) return 'Meta';
  if (/grok|xai/i.test(lower)) return 'xAI';
  if (/mistral|mixtral/i.test(lower)) return 'Mistral';
  return '其他';
}

function renderNavIcon(id: SettingsSectionId) {
  switch (id) {
    case 'general':
      return <SlidersHorizontal size={15} strokeWidth={ICON_STROKE} />;
    case 'appearance':
      return <Palette size={15} strokeWidth={ICON_STROKE} />;
    case 'personalize':
      return <Sparkles size={15} strokeWidth={ICON_STROKE} />;
    case 'providers':
      return <Network size={15} strokeWidth={ICON_STROKE} />;
    case 'billing':
      return <CircleDollarSign size={15} strokeWidth={ICON_STROKE} />;
    case 'usage':
      return <BarChart3 size={15} strokeWidth={ICON_STROKE} />;
    case 'shortcuts':
      return <Keyboard size={15} strokeWidth={ICON_STROKE} />;
    case 'storage':
      return <Database size={15} strokeWidth={ICON_STROKE} />;
    default:
      return <Info size={15} strokeWidth={ICON_STROKE} />;
  }
}

function renderVendorGlyph(vendor: string) {
  const lower = vendor.toLowerCase();
  if (lower.includes('深度求索') || lower.includes('deepseek')) {
    return <Fish size={15} strokeWidth={ICON_STROKE} />;
  }
  if (lower.includes('minimax')) {
    return <AudioWaveform size={15} strokeWidth={ICON_STROKE} />;
  }
  if (lower.includes('google') || lower.includes('anthropic')) {
    return <Sparkles size={15} strokeWidth={ICON_STROKE} />;
  }
  return <Cpu size={15} strokeWidth={ICON_STROKE} />;
}

interface ProviderModalDraft {
  mode: 'create' | 'edit';
  originalProviderId?: string;
  providerId: string;
  displayName: string;
  baseUrl: string;
  apiKey: string;
  hasExistingKey: boolean;
  protocol: SettingsProviderItem['protocol'];
  modelGroup: SettingsProviderItem['modelGroup'];
  models: ProviderModelEntry[];
  primaryModelId: string;
  enabled: boolean;
  allowRemoteCall: boolean;
  sortOrder: number;
}

export function SettingsView({
  connected,
  initialSection,
  desktopBoot = null,
  storageOverview = null,
  onStorageOverviewChange,
  wsUrl = '',
  wsState = 'disconnected',
  accountName,
  accountId,
  onAccountNameChange,
  onDesktopBootChange,
  onSwitchControlPlane,
  providers,
  activeEnvProvider,
  routes,
  onBack,
  onRefreshProviders,
  invokeRpc,
  showToast,
}: SettingsViewProps) {
  const [section, setSection] = useState<SettingsSectionId>(initialSection ?? 'general');
  useEffect(() => {
    if (initialSection) setSection(initialSection);
  }, [initialSection]);
  const [navQuery, setNavQuery] = useState('');

  // Merge DB-saved providers + read-only .env.local active provider when not yet persisted
  const allProviders = useMemo<SettingsProviderItem[]>(() => {
    const hasEnvInDb =
      activeEnvProvider &&
      providers.some((p) => p.providerId === activeEnvProvider.providerId);
    if (activeEnvProvider && activeEnvProvider.baseUrl && !hasEnvInDb) {
      return [
        ...providers,
        {
          ...activeEnvProvider,
          displayName: activeEnvProvider.displayName || activeEnvProvider.providerId,
          enabled: true,
          isEnvDefault: true,
          models:
            activeEnvProvider.models && activeEnvProvider.models.length > 0
              ? activeEnvProvider.models
              : [
                  {
                    id: activeEnvProvider.modelId,
                    vendor: inferVendorClient(activeEnvProvider.modelId),
                    kind: 'chat',
                    contextWindow: 128_000,
                    enabled: true,
                  },
                ],
        },
      ];
    }
    return providers;
  }, [providers, activeEnvProvider]);

  const enabledProviders = useMemo(
    () => allProviders.filter((p) => p.enabled !== false),
    [allProviders],
  );
  const disabledProviders = useMemo(
    () => allProviders.filter((p) => p.enabled === false),
    [allProviders],
  );

  // Selected left-rail target: 'routing' | providerId
  const [selectedTarget, setSelectedTarget] = useState<string>(() =>
    enabledProviders[0]?.providerId ?? allProviders[0]?.providerId ?? 'routing',
  );
  const [disabledExpanded, setDisabledExpanded] = useState(false);

  useEffect(() => {
    if (selectedTarget === 'routing') return;
    if (!allProviders.some((p) => p.providerId === selectedTarget)) {
      setSelectedTarget(enabledProviders[0]?.providerId ?? allProviders[0]?.providerId ?? 'routing');
    }
  }, [allProviders, enabledProviders, selectedTarget]);

  const selectedProvider = useMemo(
    () => (selectedTarget === 'routing' ? null : allProviders.find((p) => p.providerId === selectedTarget) ?? null),
    [allProviders, selectedTarget],
  );

  // Detail pane state
  const [modelKindFilter, setModelKindFilter] = useState<'all' | 'chat' | 'embedding'>('all');
  const [modelSearch, setModelSearch] = useState('');
  const [groupByVendor, setGroupByVendor] = useState(true);
  const [collapsedVendors, setCollapsedVendors] = useState<Record<string, boolean>>({});
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [manageMenuOpen, setManageMenuOpen] = useState(false);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [inlineAddOpen, setInlineAddOpen] = useState(false);
  const [inlineNewModelId, setInlineNewModelId] = useState('');
  const [inlineNewModelCtx, setInlineNewModelCtx] = useState('128000');
  const [busy, setBusy] = useState(false);
  const [fetchingProviderModels, setFetchingProviderModels] = useState(false);
  const [dragProviderId, setDragProviderId] = useState<string | null>(null);

  // Add / Edit Custom Provider Modal (Cindy Image 4)
  const [modalDraft, setModalDraft] = useState<ProviderModalDraft | null>(null);
  const [showApiKey, setShowApiKey] = useState(false);
  const [modalFetchBusy, setModalFetchBusy] = useState(false);
  const [modalFetchMsg, setModalFetchMsg] = useState('');
  const [modalModelPickerOpen, setModalModelPickerOpen] = useState(false);
  const [modalModelSearch, setModalModelSearch] = useState('');
  const [modalManualOpen, setModalManualOpen] = useState(false);
  const [modalManualId, setModalManualId] = useState('');
  const [modalManualCtx, setModalManualCtx] = useState('128000');
  const [modalManualKind, setModalManualKind] = useState<'chat' | 'embedding'>('chat');
  const [modalAdvOpen, setModalAdvOpen] = useState(false);
  const [modalTestBusy, setModalTestBusy] = useState(false);
  const [modalTestResult, setModalTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const manageMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
      if (manageMenuOpen && manageMenuRef.current && !manageMenuRef.current.contains(target)) {
        setManageMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (modalDraft) setModalDraft(null);
        else if (editingModelId) setEditingModelId(null);
        else if (moreMenuOpen) setMoreMenuOpen(false);
        else if (manageMenuOpen) setManageMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [modalDraft, editingModelId, moreMenuOpen, manageMenuOpen]);

  const filteredNav = useMemo(() => {
    const q = navQuery.trim().toLowerCase();
    if (!q) return SETTINGS_NAV;
    return SETTINGS_NAV.filter((n) => n.label.toLowerCase().includes(q));
  }, [navQuery]);

  const persistProviderUpdate = useCallback(
    async (prov: SettingsProviderItem, patch: Partial<SettingsProviderItem>, toastMsg?: string) => {
      if (!connected) return;
      setBusy(true);
      try {
        const nextModels = patch.models ?? prov.models ?? [{ id: prov.modelId, enabled: true }];
        const nextPrimary =
          patch.modelId ??
          (nextModels.some((m) => m.id === prov.modelId && m.enabled)
            ? prov.modelId
            : nextModels.find((m) => m.enabled && m.kind !== 'embedding')?.id ?? prov.modelId);
        await invokeRpc('model-gateway.saveProviderConfig', {
          providerId: prov.providerId,
          displayName: patch.displayName ?? prov.displayName ?? prov.providerId,
          enabled: patch.enabled ?? prov.enabled ?? true,
          sortOrder: patch.sortOrder ?? prov.sortOrder ?? 0,
          allowRemoteCall: patch.allowRemoteCall ?? prov.allowRemoteCall ?? false,
          modelGroup: patch.modelGroup ?? prov.modelGroup,
          protocol: patch.protocol ?? prov.protocol,
          baseUrl: patch.baseUrl ?? prov.baseUrl,
          modelId: nextPrimary,
          models: nextModels,
          customHeaders: patch.customHeaders ?? prov.customHeaders ?? {},
        });
        await onRefreshProviders();
        if (toastMsg) showToast(toastMsg);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [connected, invokeRpc, onRefreshProviders, showToast],
  );

  const openCreateModal = useCallback(() => {
    setShowApiKey(false);
    setModalFetchMsg('');
    setModalModelPickerOpen(false);
    setModalModelSearch('');
    setModalManualOpen(false);
    setModalManualId('');
    setModalManualCtx('128000');
    setModalManualKind('chat');
    setModalAdvOpen(false);
    setModalTestResult(null);
    setModalDraft({
      mode: 'create',
      providerId: '',
      displayName: '',
      baseUrl: '',
      apiKey: '',
      hasExistingKey: false,
      protocol: 'openai-chat',
      modelGroup: 'all',
      models: [],
      primaryModelId: '',
      enabled: true,
      allowRemoteCall: false,
      sortOrder: providers.length,
    });
  }, [providers.length]);

  const openEditModal = useCallback((prov: SettingsProviderItem, asCreate = false) => {
    setShowApiKey(false);
    setModalFetchMsg('');
    setModalModelPickerOpen(false);
    setModalModelSearch('');
    setModalManualOpen(false);
    setModalManualId('');
    setModalManualCtx('128000');
    setModalManualKind('chat');
    setModalAdvOpen(false);
    setModalTestResult(null);
    setModalDraft({
      mode: asCreate ? 'create' : 'edit',
      ...(asCreate ? {} : { originalProviderId: prov.providerId }),
      providerId: prov.providerId,
      displayName: prov.displayName || prov.providerId,
      baseUrl: prov.baseUrl,
      apiKey: '',
      hasExistingKey: prov.hasApiKey,
      protocol: prov.protocol,
      modelGroup: prov.modelGroup,
      models: prov.models && prov.models.length > 0 ? prov.models : [{ id: prov.modelId, enabled: true }],
      primaryModelId: prov.modelId,
      enabled: prov.enabled !== false,
      allowRemoteCall: Boolean(prov.allowRemoteCall),
      sortOrder: prov.sortOrder ?? 0,
    });
  }, []);

  const handleModalFetchModels = async () => {
    if (!modalDraft || !connected) return;
    if (!modalDraft.baseUrl.trim()) {
      setModalFetchMsg('请先填写基础 URL');
      return;
    }
    setModalFetchBusy(true);
    setModalFetchMsg('');
    try {
      const res = await invokeRpc<{
        ok: boolean;
        message: string;
        models: ProviderModelEntry[];
      }>('model-gateway.fetchProviderModels', {
        ...(modalDraft.originalProviderId ? { providerId: modalDraft.originalProviderId } : {}),
        protocol: modalDraft.protocol,
        baseUrl: modalDraft.baseUrl.trim(),
        ...(modalDraft.apiKey.trim() ? { apiKey: modalDraft.apiKey.trim() } : {}),
      });
      if (!res.ok) {
        setModalFetchMsg(`获取失败：${res.message}`);
        return;
      }
      setModalDraft((prev) => {
        if (!prev) return prev;
        const existingMap = new Map(prev.models.map((m) => [m.id, m]));
        const merged: ProviderModelEntry[] = [];
        for (const m of res.models) {
          const old = existingMap.get(m.id);
          const effort = old?.reasoningEffort ?? m.reasoningEffort;
          merged.push(
            old
              ? {
                  ...m,
                  enabled: old.enabled,
                  ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                }
              : m,
          );
          existingMap.delete(m.id);
        }
        for (const rest of existingMap.values()) merged.push(rest);
        const primaryModelId = prev.primaryModelId || merged[0]?.id || '';
        return { ...prev, models: merged, primaryModelId };
      });
      setModalModelPickerOpen(true);
      setModalFetchMsg(res.message);
    } catch (err) {
      setModalFetchMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setModalFetchBusy(false);
    }
  };

  const handleModalAddManualModel = () => {
    const id = modalManualId.trim();
    if (!id || !modalDraft) return;
    const ctxNum = Number.parseInt(modalManualCtx, 10);
    setModalDraft((prev) => {
      if (!prev) return prev;
      if (prev.models.some((m) => m.id === id)) return prev;
      const entry: ProviderModelEntry = {
        id,
        vendor: inferVendorClient(id),
        kind: modalManualKind,
        contextWindow: Number.isFinite(ctxNum) && ctxNum > 0 ? ctxNum : 128_000,
        enabled: true,
      };
      return {
        ...prev,
        models: [entry, ...prev.models],
        primaryModelId: prev.primaryModelId || id,
      };
    });
    setModalManualId('');
  };

  const handleModalTestConnection = async () => {
    if (!modalDraft || !connected) return;
    const testModel =
      modalDraft.models.find((m) => m.enabled && m.kind !== 'embedding')?.id ??
      modalDraft.primaryModelId.trim() ??
      modalManualId.trim();
    if (!modalDraft.baseUrl.trim() || !testModel) {
      setModalTestResult({ ok: false, text: '请先填写基础 URL 并至少获取或添加一个模型' });
      return;
    }
    setModalTestBusy(true);
    setModalTestResult(null);
    try {
      const res = await invokeRpc<{ ok: boolean; latencyMs: number; message: string }>(
        'model-gateway.testProviderConnection',
        {
          ...(modalDraft.originalProviderId ? { providerId: modalDraft.originalProviderId } : {}),
          protocol: modalDraft.protocol,
          baseUrl: modalDraft.baseUrl.trim(),
          modelId: testModel,
          ...(modalDraft.apiKey.trim() ? { apiKey: modalDraft.apiKey.trim() } : {}),
        },
      );
      setModalTestResult({ ok: res.ok, text: res.ok ? `连接成功 · ${res.latencyMs}ms (${testModel})` : res.message });
    } catch (err) {
      setModalTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setModalTestBusy(false);
    }
  };

  const handleModalSave = async () => {
    if (!modalDraft || !connected) return;
    const displayName = modalDraft.displayName.trim() || modalDraft.providerId.trim();
    const providerId =
      modalDraft.mode === 'edit' && modalDraft.originalProviderId
        ? modalDraft.originalProviderId
        : modalDraft.providerId.trim() || slugifyProviderId(displayName);
    const baseUrl = modalDraft.baseUrl.trim();
    const models = [...modalDraft.models];
    if (modalManualId.trim() && !models.some((m) => m.id === modalManualId.trim())) {
      models.unshift({
        id: modalManualId.trim(),
        vendor: inferVendorClient(modalManualId.trim()),
        kind: modalManualKind,
        contextWindow: Number.parseInt(modalManualCtx, 10) || 128_000,
        enabled: true,
      });
    }
    const primaryModelId =
      (models.some((m) => m.id === modalDraft.primaryModelId && m.enabled) ? modalDraft.primaryModelId : '') ||
      models.find((m) => m.enabled && m.kind !== 'embedding')?.id ||
      models[0]?.id ||
      '';
    if (!displayName || !baseUrl) {
      setModalTestResult({ ok: false, text: '请填写显示名称和基础 URL' });
      return;
    }
    if (!primaryModelId) {
      setModalTestResult({ ok: false, text: '请先「获取并选择模型」或通过「手动添加模型」指定至少一个模型' });
      return;
    }
    setBusy(true);
    try {
      await invokeRpc('model-gateway.saveProviderConfig', {
        providerId,
        displayName,
        enabled: modalDraft.enabled,
        sortOrder: modalDraft.sortOrder,
        allowRemoteCall: modalDraft.allowRemoteCall,
        modelGroup: modalDraft.modelGroup,
        protocol: modalDraft.protocol,
        baseUrl,
        ...(modalDraft.apiKey.trim() ? { apiKey: modalDraft.apiKey.trim() } : {}),
        modelId: primaryModelId,
        models,
      });
      await onRefreshProviders();
      setSelectedTarget(providerId);
      setModalDraft(null);
      showToast(`已加密保存供应商「${displayName}」`);
    } catch (err) {
      setModalTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshSelectedModels = async () => {
    if (!selectedProvider || !connected) return;
    setFetchingProviderModels(true);
    try {
      const res = await invokeRpc<{ ok: boolean; message: string; models: ProviderModelEntry[] }>(
        'model-gateway.fetchProviderModels',
        {
          providerId: selectedProvider.providerId,
          protocol: selectedProvider.protocol,
          baseUrl: selectedProvider.baseUrl,
        },
      );
      if (!res.ok) {
        showToast(`刷新失败：${res.message}`);
        return;
      }
      if (selectedProvider.isEnvDefault) {
        showToast(`探测到 ${res.models.length} 个模型（点击「保存为可编辑供应商」后可自由开关）`);
        return;
      }
      const existing = new Map((selectedProvider.models ?? []).map((m) => [m.id, m]));
      const merged: ProviderModelEntry[] = [];
      for (const m of res.models) {
        const old = existing.get(m.id);
        const ctx = old?.contextWindow ?? m.contextWindow;
        const effort = old?.reasoningEffort ?? m.reasoningEffort;
        merged.push(
          old
            ? {
                ...m,
                enabled: old.enabled,
                ...(ctx !== undefined ? { contextWindow: ctx } : {}),
                ...(effort !== undefined ? { reasoningEffort: effort } : {}),
              }
            : m,
        );
        existing.delete(m.id);
      }
      for (const rest of existing.values()) merged.push(rest);
      await persistProviderUpdate(selectedProvider, { models: merged }, `已同步 ${merged.length} 个模型`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingProviderModels(false);
    }
  };

  const handleTestSelectedProvider = async (prov: SettingsProviderItem) => {
    if (!connected) return;
    setBusy(true);
    try {
      const res = await invokeRpc<{ ok: boolean; latencyMs: number; message: string }>(
        'model-gateway.testProviderConnection',
        {
          providerId: prov.providerId,
          protocol: prov.protocol,
          baseUrl: prov.baseUrl,
          modelId: prov.modelId,
        },
      );
      showToast(res.ok ? `「${prov.displayName || prov.providerId}」连通正常 (${res.latencyMs}ms)` : `连接失败：${res.message}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProvider = async (prov: SettingsProviderItem) => {
    if (!connected || prov.isEnvDefault) return;
    setBusy(true);
    try {
      await invokeRpc('model-gateway.deleteProviderConfig', { providerId: prov.providerId });
      await onRefreshProviders();
      setMoreMenuOpen(false);
      showToast(`已删除供应商「${prov.displayName || prov.providerId}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReorderProvider = async (sourceId: string, targetId: string) => {
    if (!sourceId || sourceId === targetId) return;
    const editable = enabledProviders.filter((p) => !p.isEnvDefault);
    const fromIdx = editable.findIndex((p) => p.providerId === sourceId);
    const toIdx = editable.findIndex((p) => p.providerId === targetId);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...editable];
    const [moved] = next.splice(fromIdx, 1);
    if (!moved) return;
    next.splice(toIdx, 0, moved);
    setBusy(true);
    try {
      await Promise.all(
        next.map((p, idx) =>
          invokeRpc('model-gateway.saveProviderConfig', {
            providerId: p.providerId,
            displayName: p.displayName ?? p.providerId,
            enabled: p.enabled !== false,
            sortOrder: idx,
            allowRemoteCall: Boolean(p.allowRemoteCall),
            modelGroup: p.modelGroup,
            protocol: p.protocol,
            baseUrl: p.baseUrl,
            modelId: p.modelId,
            models: p.models ?? [{ id: p.modelId, enabled: true }],
          }),
        ),
      );
      await onRefreshProviders();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const selectedModels = useMemo<ProviderModelEntry[]>(() => {
    if (!selectedProvider) return [];
    if (selectedProvider.models && selectedProvider.models.length > 0) return selectedProvider.models;
    return [
      {
        id: selectedProvider.modelId,
        vendor: inferVendorClient(selectedProvider.modelId),
        kind: 'chat',
        contextWindow: 128_000,
        enabled: true,
      },
    ];
  }, [selectedProvider]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return selectedModels.filter((m) => {
      const kind = m.kind ?? 'chat';
      if (modelKindFilter !== 'all' && kind !== modelKindFilter) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        (m.displayName ?? '').toLowerCase().includes(q) ||
        (m.vendor ?? '').toLowerCase().includes(q)
      );
    });
  }, [selectedModels, modelKindFilter, modelSearch]);

  const groupedModels = useMemo(() => {
    if (!groupByVendor) {
      return [{ vendor: '全部模型', items: filteredModels }];
    }
    const groups = new Map<string, ProviderModelEntry[]>();
    for (const m of filteredModels) {
      const v = m.vendor?.trim() || inferVendorClient(m.id);
      const list = groups.get(v) ?? [];
      list.push(m);
      groups.set(v, list);
    }
    return Array.from(groups.entries()).map(([vendor, items]) => ({ vendor, items }));
  }, [filteredModels, groupByVendor]);

  const handleToggleModel = (modelId: string) => {
    if (!selectedProvider || selectedProvider.isEnvDefault) return;
    const nextModels = selectedModels.map((m) => (m.id === modelId ? { ...m, enabled: !m.enabled } : m));
    void persistProviderUpdate(selectedProvider, { models: nextModels });
  };

  const handleUpdateModelMeta = (modelId: string, patch: Partial<ProviderModelEntry>, setPrimary = false) => {
    if (!selectedProvider || selectedProvider.isEnvDefault) return;
    const nextModels = selectedModels.map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    void persistProviderUpdate(
      selectedProvider,
      { models: nextModels, ...(setPrimary ? { modelId } : {}) },
      setPrimary ? `已设「${modelId}」为默认主力模型` : undefined,
    );
  };

  const handleRemoveModel = (modelId: string) => {
    if (!selectedProvider || selectedProvider.isEnvDefault) return;
    const nextModels = selectedModels.filter((m) => m.id !== modelId);
    if (nextModels.length === 0) {
      showToast('供应商至少需保留 1 个模型');
      return;
    }
    setEditingModelId(null);
    void persistProviderUpdate(selectedProvider, { models: nextModels }, `已移除模型 ${modelId}`);
  };

  const handleInlineAddModel = () => {
    const id = inlineNewModelId.trim();
    if (!id || !selectedProvider || selectedProvider.isEnvDefault) return;
    if (selectedModels.some((m) => m.id === id)) {
      showToast('该模型已存在');
      return;
    }
    const ctxNum = Number.parseInt(inlineNewModelCtx, 10);
    const nextModels: ProviderModelEntry[] = [
      {
        id,
        vendor: inferVendorClient(id),
        kind: 'chat',
        contextWindow: Number.isFinite(ctxNum) && ctxNum > 0 ? ctxNum : 128_000,
        enabled: true,
      },
      ...selectedModels,
    ];
    setInlineNewModelId('');
    setInlineAddOpen(false);
    void persistProviderUpdate(selectedProvider, { models: nextModels }, `已添加模型 ${id}`);
  };

  const activeSectionMeta = SETTINGS_NAV.find((n) => n.id === section) ?? SETTINGS_NAV[3]!;

  return (
    <div className="rk-settings-shell">
      {/* Left Cindy Settings Sidebar */}
      <aside className="rk-settings-sb">
        <button type="button" className="rk-settings-back" onClick={onBack}>
          <ArrowLeft size={15} strokeWidth={ICON_STROKE} />
          <span>设置</span>
        </button>

        <div className="rk-settings-search">
          <Search size={13} strokeWidth={ICON_STROKE} />
          <input
            value={navQuery}
            onChange={(e) => setNavQuery(e.target.value)}
            placeholder="搜索设置"
            aria-label="搜索设置"
          />
        </div>

        <nav className="rk-settings-nav" aria-label="设置导航">
          {filteredNav.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`rk-settings-nav-item${section === item.id ? ' active' : ''}`}
              onClick={() => setSection(item.id)}
            >
              {renderNavIcon(item.id)}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>

      {/* Main Content Area */}
      <main className="rk-settings-main">
        <div className="rk-settings-container">
          {section === 'storage' ? (
            <StorageSettingsPanel
              connected={connected}
              storageOverview={storageOverview}
              invokeRpc={invokeRpc}
              onStorageOverviewChange={(next) => onStorageOverviewChange?.(next)}
              {...(onDesktopBootChange ? { onDesktopBootChange } : {})}
              onSessionsArchived={onRefreshProviders}
              showToast={showToast}
            />
          ) : section === 'general' || section === 'shortcuts' || section === 'about' ? (
            <DesktopSettingsPanel
              section={section}
              desktopBoot={desktopBoot}
              wsUrl={wsUrl}
              wsState={wsState}
              {...(accountName ? { accountName } : {})}
              {...(accountId ? { accountId } : {})}
              {...(onAccountNameChange ? { onAccountNameChange } : {})}
              onBootstrapChange={(next) => onDesktopBootChange?.(next)}
              onSwitchProfile={async (profileId) => {
                if (onSwitchControlPlane) await onSwitchControlPlane(profileId);
              }}
              showToast={showToast}
            />
          ) : section !== 'providers' ? (
            <div className="rk-settings-placeholder">
              <div className="rk-settings-head">
                <div>
                  <h1 className="rk-settings-page-title">{activeSectionMeta.label}</h1>
                  <p className="rk-settings-page-sub">该设置分区正在规划中，当前已优先开放「模型供应商」配置。</p>
                </div>
              </div>
              <div className="rk-flat-card">
                <div className="rk-flat-card-head">
                  <div className="rk-flat-card-head-main">
                    <div className="rk-flat-card-title">{activeSectionMeta.label} · 即将上线</div>
                    <div className="rk-flat-card-desc">
                      你可以先在「模型供应商」中配置自定义 OpenAI / Anthropic / Gemini 供应商、拉取模型并开关可见性。
                    </div>
                  </div>
                  <button type="button" className="rk-btn-solid" onClick={() => setSection('providers')}>
                    前往模型供应商
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="rk-settings-head">
                <div>
                  <h1 className="rk-settings-page-title">模型供应商</h1>
                  <p className="rk-settings-page-sub">
                    选择模型时的来源。每个来源提供它支持的模型与计费方式，可按任务分别切换。
                  </p>
                </div>
                <button
                  type="button"
                  className="rk-settings-top-btn"
                  disabled={!connected || busy}
                  onClick={() => void onRefreshProviders().then(() => showToast('已刷新供应商状态'))}
                >
                  刷新列表
                </button>
              </div>

              <div className="rk-mp-card">
                {/* Left Provider Rail */}
                <div className="rk-mp-rail">
                  <div className="rk-mp-rail-top">
                    <button
                      type="button"
                      className={`rk-mp-route-btn${selectedTarget === 'routing' ? ' active' : ''}`}
                      onClick={() => setSelectedTarget('routing')}
                    >
                      <Sparkles size={15} strokeWidth={ICON_STROKE} />
                      <span>智能路由</span>
                    </button>
                  </div>

                  <div className="rk-mp-rail-body">
                    <div className="rk-mp-rail-hint">拖动排序</div>

                    {enabledProviders.length === 0 ? (
                      <div className="rk-mp-rail-empty">暂无已启用供应商</div>
                    ) : (
                      enabledProviders.map((prov) => {
                        const label = prov.displayName || prov.providerId;
                        const count = prov.models?.length || 1;
                        return (
                          <button
                            key={prov.providerId}
                            type="button"
                            draggable={!prov.isEnvDefault}
                            onDragStart={() => setDragProviderId(prov.providerId)}
                            onDragOver={(e) => {
                              if (!prov.isEnvDefault && dragProviderId && dragProviderId !== prov.providerId) {
                                e.preventDefault();
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              if (dragProviderId && !prov.isEnvDefault) {
                                void handleReorderProvider(dragProviderId, prov.providerId);
                              }
                              setDragProviderId(null);
                            }}
                            onDragEnd={() => setDragProviderId(null)}
                            className={`rk-mp-prov-item${selectedTarget === prov.providerId ? ' active' : ''}`}
                            onClick={() => {
                              setSelectedTarget(prov.providerId);
                              setEditingModelId(null);
                              setInlineAddOpen(false);
                              setMoreMenuOpen(false);
                            }}
                          >
                            <span className="rk-mp-monogram">{label.slice(0, 1).toUpperCase()}</span>
                            <span className="rk-mp-prov-name rk-truncate">{label}</span>
                            <span className="rk-mp-prov-count tabular-nums">
                              {prov.isEnvDefault ? '环境变量' : `${count} 个模型`}
                            </span>
                            <span className="rk-mp-dot on" />
                          </button>
                        );
                      })
                    )}

                    {disabledProviders.length > 0 && (
                      <div className="rk-mp-disabled-sec">
                        <button
                          type="button"
                          className="rk-mp-disabled-toggle tabular-nums"
                          onClick={() => setDisabledExpanded((v) => !v)}
                        >
                          <ChevronRight
                            size={12}
                            strokeWidth={ICON_STROKE}
                            style={{ transform: disabledExpanded ? 'rotate(90deg)' : 'none', transition: 'transform 120ms ease' }}
                          />
                          <span>已停用 {disabledProviders.length}</span>
                        </button>
                        {disabledExpanded &&
                          disabledProviders.map((prov) => {
                            const label = prov.displayName || prov.providerId;
                            const count = prov.models?.length || 1;
                            return (
                              <button
                                key={prov.providerId}
                                type="button"
                                className={`rk-mp-prov-item muted${selectedTarget === prov.providerId ? ' active' : ''}`}
                                onClick={() => {
                                  setSelectedTarget(prov.providerId);
                                  setEditingModelId(null);
                                }}
                              >
                                <span className="rk-mp-monogram">{label.slice(0, 1).toUpperCase()}</span>
                                <span className="rk-mp-prov-name rk-truncate">{label}</span>
                                <span className="rk-mp-prov-count tabular-nums">{count} 个模型</span>
                                <span className="rk-mp-dot" />
                              </button>
                            );
                          })}
                      </div>
                    )}
                  </div>

                  <div className="rk-mp-rail-foot">
                    <button type="button" className="rk-mp-add-btn" disabled={!connected} onClick={openCreateModal}>
                      <Plus size={14} strokeWidth={ICON_STROKE} />
                      <span>添加供应商</span>
                    </button>
                  </div>
                </div>

                {/* Right Detail Panel */}
                <div className="rk-mp-main">
                  {selectedTarget === 'routing' || !selectedProvider ? (
                    <div className="rk-mp-routing-view">
                      <div className="rk-mp-detail-head">
                        <div className="rk-mp-head-left">
                          <div className="rk-mp-monogram lg">
                            <Sparkles size={16} strokeWidth={ICON_STROKE} />
                          </div>
                          <div>
                            <div className="rk-mp-detail-name">智能路由</div>
                            <div className="rk-mp-detail-sub">
                              按语义路由组自动调度已启用的供应商，遇到 429 / 5xx 时按优先级自动降级容灾。
                            </div>
                          </div>
                        </div>
                        <button type="button" className="rk-mp-pill-btn" onClick={openCreateModal}>
                          + 添加供应商
                        </button>
                      </div>

                      <div className="rk-mp-routing-grid">
                        {(['standard', 'fast', 'expert', 'vision-cua'] as const).map((group) => {
                          const entry = routes.find((r) => r.group === group);
                          const targets = entry?.targets ?? [];
                          return (
                            <div key={group} className="rk-mp-route-card">
                              <div className="rk-mp-route-card-head">
                                <span className="rk-mp-route-group">{GROUP_LABELS[group]}</span>
                                <span className="rk-pill tabular-nums">{targets.length} 条链路</span>
                              </div>
                              {targets.length === 0 ? (
                                <div className="rk-mp-detail-sub">未绑定供应商</div>
                              ) : (
                                <div className="rk-mp-route-targets">
                                  {targets.map((t, idx) => (
                                    <div key={`${t.providerId}-${t.modelId}-${idx}`} className="rk-mp-route-target">
                                      <span className="rk-pill tabular-nums">#{idx + 1}</span>
                                      <span className="font-mono rk-truncate" style={{ fontWeight: 500 }}>
                                        {t.modelId}
                                      </span>
                                      <span className="rk-mp-detail-sub font-mono" style={{ marginLeft: 'auto' }}>
                                        {t.providerId} · {PROTOCOL_LABELS[t.protocol as SettingsProviderItem['protocol']] ?? t.protocol}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* Provider Detail Header */}
                      <div className="rk-mp-detail-head">
                        <div className="rk-mp-head-left">
                          <div className="rk-mp-monogram lg">
                            {(selectedProvider.displayName || selectedProvider.providerId).slice(0, 1).toUpperCase()}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div className="rk-mp-detail-name rk-truncate">
                              {selectedProvider.displayName || selectedProvider.providerId}
                            </div>
                            <div className="rk-mp-detail-sub rk-truncate font-mono">
                              {formatHost(selectedProvider.baseUrl)} · {PROTOCOL_LABELS[selectedProvider.protocol]} ·{' '}
                              {GROUP_LABELS[selectedProvider.modelGroup]}
                            </div>
                          </div>
                        </div>

                        <div className="rk-mp-head-right">
                          <span className="rk-mp-status-text">
                            {selectedProvider.isEnvDefault
                              ? '环境变量'
                              : selectedProvider.enabled === false
                                ? '已停用'
                                : '已配置'}
                          </span>
                          {selectedProvider.isEnvDefault ? (
                            <button
                              type="button"
                              className="rk-mp-pill-btn"
                              onClick={() => openEditModal(selectedProvider, true)}
                            >
                              保存为自定义供应商
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="rk-mp-pill-btn"
                                disabled={busy}
                                onClick={() =>
                                  void persistProviderUpdate(
                                    selectedProvider,
                                    { enabled: selectedProvider.enabled === false },
                                    selectedProvider.enabled === false ? '已重新启用供应商' : '已断开该供应商',
                                  )
                                }
                              >
                                {selectedProvider.enabled === false ? '启用' : '断开'}
                              </button>
                              <div className="rk-mp-menu-anchor" ref={moreMenuRef}>
                                <button
                                  type="button"
                                  className="rk-icon-btn"
                                  aria-label="更多操作"
                                  onClick={() => setMoreMenuOpen((v) => !v)}
                                >
                                  <MoreHorizontal size={15} strokeWidth={ICON_STROKE} />
                                </button>
                                {moreMenuOpen && (
                                  <div className="rk-mp-dropdown" role="menu">
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item"
                                      onClick={() => {
                                        setMoreMenuOpen(false);
                                        openEditModal(selectedProvider);
                                      }}
                                    >
                                      编辑供应商配置
                                    </button>
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item"
                                      onClick={() => {
                                        setMoreMenuOpen(false);
                                        void handleTestSelectedProvider(selectedProvider);
                                      }}
                                    >
                                      测试连接
                                    </button>
                                    <div className="rk-mp-dropdown-sep" />
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item danger"
                                      onClick={() => void handleDeleteProvider(selectedProvider)}
                                    >
                                      删除供应商
                                    </button>
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Allow Remote Call Row (Cindy Image 3) */}
                      <div className="rk-mp-remote-row">
                        <div style={{ flex: 1, minWidth: 200 }}>
                          <div className="rk-mp-section-title">允许被远程调用</div>
                          <div className="rk-mp-detail-sub">
                            开启后，你的其他节点和你分享的人可以通过网关使用这个供应商的模型。关闭期间，已有的分享暂时不可用，不会被删除。
                          </div>
                        </div>
                        <div className="rk-mp-head-right">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(selectedProvider.allowRemoteCall)}
                            aria-label="允许被远程调用"
                            disabled={busy || Boolean(selectedProvider.isEnvDefault)}
                            className={`rk-cindy-switch${selectedProvider.allowRemoteCall ? ' on' : ''}`}
                            onClick={() =>
                              void persistProviderUpdate(selectedProvider, {
                                allowRemoteCall: !selectedProvider.allowRemoteCall,
                              })
                            }
                          />
                        </div>
                      </div>

                      {/* Models Catalog Section */}
                      <div className="rk-mp-models-section">
                        <div className="rk-mp-models-head">
                          <div>
                            <div className="rk-mp-models-title-row">
                              <span className="rk-mp-section-title">模型</span>
                              <span className="rk-mp-detail-sub tabular-nums">显示 {filteredModels.length} 个</span>
                            </div>
                            <div className="rk-mp-detail-sub">
                              开关决定模型是否出现在模型选择器里。关掉只是隐藏，仍可在「设置」里随时重新启用。
                            </div>
                          </div>

                          <div className="rk-mp-head-right">
                            <button
                              type="button"
                              className="rk-icon-btn"
                              title="从供应商重新拉取模型列表"
                              disabled={!connected || fetchingProviderModels}
                              onClick={() => void handleRefreshSelectedModels()}
                            >
                              <RefreshCw
                                size={14}
                                strokeWidth={ICON_STROKE}
                                className={fetchingProviderModels ? 'rk-spin' : ''}
                              />
                            </button>
                            <button
                              type="button"
                              className="rk-mp-pill-btn"
                              onClick={() => setGroupByVendor((v) => !v)}
                            >
                              <span>{groupByVendor ? '按厂商分组' : '平铺列表'}</span>
                              <ChevronDown size={12} strokeWidth={ICON_STROKE} />
                            </button>
                            {!selectedProvider.isEnvDefault && (
                              <div className="rk-mp-menu-anchor" ref={manageMenuRef}>
                                <button
                                  type="button"
                                  className="rk-mp-pill-btn"
                                  onClick={() => setManageMenuOpen((v) => !v)}
                                >
                                  <span>管理</span>
                                  <ChevronDown size={12} strokeWidth={ICON_STROKE} />
                                </button>
                                {manageMenuOpen && (
                                  <div className="rk-mp-dropdown" role="menu">
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item"
                                      onClick={() => {
                                        setManageMenuOpen(false);
                                        setInlineAddOpen(true);
                                      }}
                                    >
                                      + 手动添加模型
                                    </button>
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item"
                                      onClick={() => {
                                        setManageMenuOpen(false);
                                        void persistProviderUpdate(
                                          selectedProvider,
                                          { models: selectedModels.map((m) => ({ ...m, enabled: true })) },
                                          '已启用全部模型',
                                        );
                                      }}
                                    >
                                      全部启用
                                    </button>
                                    <button
                                      type="button"
                                      className="rk-mp-dropdown-item"
                                      onClick={() => {
                                        setManageMenuOpen(false);
                                        void persistProviderUpdate(
                                          selectedProvider,
                                          { models: selectedModels.map((m) => ({ ...m, enabled: false })) },
                                          '已隐藏全部模型',
                                        );
                                      }}
                                    >
                                      全部隐藏
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>

                        {inlineAddOpen && !selectedProvider.isEnvDefault && (
                          <div className="rk-mp-inline-add">
                            <input
                              className="rk-input font-mono"
                              style={{ flex: 2 }}
                              value={inlineNewModelId}
                              onChange={(e) => setInlineNewModelId(e.target.value)}
                              placeholder="模型 ID（如 deepseek-v4.1-flash / claude-sonnet-4-5）"
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleInlineAddModel();
                              }}
                            />
                            <input
                              className="rk-input font-mono tabular-nums"
                              style={{ width: 120 }}
                              value={inlineNewModelCtx}
                              onChange={(e) => setInlineNewModelCtx(e.target.value)}
                              placeholder="上下文上限"
                            />
                            <button type="button" className="rk-btn-solid" disabled={!inlineNewModelId.trim() || busy} onClick={handleInlineAddModel}>
                              添加
                            </button>
                            <button type="button" className="rk-btn" onClick={() => setInlineAddOpen(false)}>
                              取消
                            </button>
                          </div>
                        )}

                        {/* Filter Pills + Search */}
                        <div className="rk-mp-filter-bar">
                          <div className="rk-mp-filter-tabs">
                            {(
                              [
                                { id: 'all', label: '全部' },
                                { id: 'chat', label: '对话' },
                                { id: 'embedding', label: '向量' },
                              ] as const
                            ).map((t) => (
                              <button
                                key={t.id}
                                type="button"
                                className={`rk-mp-filter-tab${modelKindFilter === t.id ? ' active' : ''}`}
                                onClick={() => setModelKindFilter(t.id)}
                              >
                                {t.label}
                              </button>
                            ))}
                          </div>
                          <div className="rk-mp-model-search">
                            <Search size={13} strokeWidth={ICON_STROKE} />
                            <input
                              value={modelSearch}
                              onChange={(e) => setModelSearch(e.target.value)}
                              placeholder="搜索模型"
                              aria-label="搜索模型"
                            />
                          </div>
                        </div>

                        {/* Table Header */}
                        <div className="rk-mp-table-head">
                          <span />
                          <span className="rk-mp-col-num">上下文上限</span>
                          <span className="rk-mp-col-num">输入</span>
                          <span className="rk-mp-col-num">输出</span>
                          <span className="rk-mp-col-num">推理强度</span>
                          <span />
                        </div>

                        {/* Grouped Model Rows */}
                        <div className="rk-mp-table-body">
                          {filteredModels.length === 0 ? (
                            <div className="rk-mp-empty-models">
                              <span>未匹配到模型</span>
                              {!selectedProvider.isEnvDefault && (
                                <button type="button" className="rk-mp-pill-btn" onClick={() => setInlineAddOpen(true)}>
                                  + 手动添加模型
                                </button>
                              )}
                            </div>
                          ) : (
                            groupedModels.map((group) => {
                              const collapsed = Boolean(collapsedVendors[group.vendor]);
                              return (
                                <div key={group.vendor} className="rk-mp-vendor-group">
                                  {groupByVendor && (
                                    <button
                                      type="button"
                                      className="rk-mp-vendor-head tabular-nums"
                                      onClick={() =>
                                        setCollapsedVendors((prev) => ({
                                          ...prev,
                                          [group.vendor]: !prev[group.vendor],
                                        }))
                                      }
                                    >
                                      <ChevronDown
                                        size={12}
                                        strokeWidth={ICON_STROKE}
                                        style={{
                                          transform: collapsed ? 'rotate(-90deg)' : 'none',
                                          transition: 'transform 120ms ease',
                                        }}
                                      />
                                      <span>{group.vendor}</span>
                                      <span className="rk-mp-vendor-count">{group.items.length}</span>
                                    </button>
                                  )}

                                  {!collapsed &&
                                    group.items.map((m) => {
                                      const isPrimary = m.id === selectedProvider.modelId;
                                      const isEditing = editingModelId === m.id;
                                      return (
                                        <div key={m.id} className="rk-mp-model-row-wrap">
                                          <div className={`rk-mp-model-row${m.enabled ? '' : ' is-off'}`}>
                                            <div className="rk-mp-model-name-cell">
                                              <span className="rk-mp-model-glyph">
                                                {renderVendorGlyph(m.vendor ?? group.vendor)}
                                              </span>
                                              <span className="rk-mp-model-title rk-truncate" title={m.id}>
                                                {m.displayName || m.id}
                                              </span>
                                              {isPrimary && <span className="rk-pill">主力</span>}
                                            </div>
                                            <span className="rk-mp-col-num tabular-nums">
                                              {formatContextWindow(m.contextWindow)}
                                            </span>
                                            <span className="rk-mp-col-num tabular-nums">
                                              {formatPricePerMillion(m.inputMicrosPer1k)}
                                            </span>
                                            <span className="rk-mp-col-num tabular-nums">
                                              {formatPricePerMillion(m.outputMicrosPer1k)}
                                            </span>
                                            <span className="rk-mp-col-num">
                                              {EFFORT_LABELS[m.reasoningEffort ?? ''] ?? ''}
                                            </span>
                                            <div className="rk-mp-model-actions">
                                              {!selectedProvider.isEnvDefault && (
                                                <button
                                                  type="button"
                                                  className={`rk-icon-btn${isEditing ? ' active' : ''}`}
                                                  title="调整模型参数"
                                                  onClick={() => setEditingModelId(isEditing ? null : m.id)}
                                                >
                                                  <SlidersHorizontal size={13} strokeWidth={ICON_STROKE} />
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                role="switch"
                                                aria-checked={m.enabled}
                                                aria-label={`启用模型 ${m.id}`}
                                                disabled={busy || Boolean(selectedProvider.isEnvDefault)}
                                                className={`rk-cindy-switch${m.enabled ? ' on' : ''}`}
                                                onClick={() => handleToggleModel(m.id)}
                                              />
                                            </div>
                                          </div>

                                          {isEditing && !selectedProvider.isEnvDefault && (
                                            <div className="rk-mp-model-editor">
                                              <div className="rk-mp-model-editor-field">
                                                <label>上下文上限</label>
                                                <input
                                                  className="rk-input font-mono tabular-nums"
                                                  defaultValue={String(m.contextWindow ?? 128000)}
                                                  onBlur={(e) => {
                                                    const n = Number.parseInt(e.target.value, 10);
                                                    if (Number.isFinite(n) && n > 0 && n !== m.contextWindow) {
                                                      handleUpdateModelMeta(m.id, { contextWindow: n });
                                                    }
                                                  }}
                                                />
                                              </div>
                                              <div className="rk-mp-model-editor-field">
                                                <label>推理强度</label>
                                                <select
                                                  className="rk-select"
                                                  value={m.reasoningEffort ?? ''}
                                                  onChange={(e) =>
                                                    handleUpdateModelMeta(m.id, {
                                                      reasoningEffort: e.target.value as '' | 'low' | 'medium' | 'high',
                                                    })
                                                  }
                                                >
                                                  <option value="">默认</option>
                                                  <option value="low">低</option>
                                                  <option value="medium">中</option>
                                                  <option value="high">高</option>
                                                </select>
                                              </div>
                                              <div className="rk-mp-model-editor-actions">
                                                {!isPrimary && (
                                                  <button
                                                    type="button"
                                                    className="rk-btn"
                                                    onClick={() => handleUpdateModelMeta(m.id, { enabled: true }, true)}
                                                  >
                                                    设为默认主力
                                                  </button>
                                                )}
                                                <button
                                                  type="button"
                                                  className="rk-btn-danger"
                                                  onClick={() => handleRemoveModel(m.id)}
                                                >
                                                  移除
                                                </button>
                                              </div>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      {/* Add / Edit Custom Provider Modal (1:1 Cindy Image 4) */}
      {modalDraft && (
        <div
          className="rk-modal-backdrop rk-mp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={modalDraft.mode === 'create' ? '添加自定义供应商' : '编辑自定义供应商'}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setModalDraft(null);
          }}
        >
          <div className="rk-mp-modal">
            <div className="rk-mp-modal-head">
              <div className="rk-mp-modal-title-row">
                <Sparkles size={17} strokeWidth={ICON_STROKE} />
                <h2>{modalDraft.mode === 'create' ? '添加自定义供应商' : '编辑自定义供应商'}</h2>
              </div>
              <p>配置与 OpenAI / Anthropic 兼容的供应商。</p>
            </div>

            <div className="rk-mp-modal-field">
              <label htmlFor="rk-mp-display-name">显示名称</label>
              <input
                id="rk-mp-display-name"
                className="rk-mp-modal-input"
                autoFocus
                value={modalDraft.displayName}
                onChange={(e) => setModalDraft({ ...modalDraft, displayName: e.target.value })}
                placeholder="我的 AI 供应商"
              />
            </div>

            <div className="rk-mp-modal-box">
              <div className="rk-mp-modal-field">
                <label htmlFor="rk-mp-base-url">基础 URL</label>
                <input
                  id="rk-mp-base-url"
                  className="rk-mp-modal-input inner font-mono"
                  value={modalDraft.baseUrl}
                  onChange={(e) => setModalDraft({ ...modalDraft, baseUrl: e.target.value })}
                  placeholder="https://api.myprovider.com/v1"
                />
              </div>

              <div className="rk-mp-modal-field">
                <label htmlFor="rk-mp-api-key">API 密钥</label>
                <div className="rk-mp-key-wrap">
                  <input
                    id="rk-mp-api-key"
                    className="rk-mp-modal-input inner font-mono"
                    type={showApiKey ? 'text' : 'password'}
                    value={modalDraft.apiKey}
                    onChange={(e) => setModalDraft({ ...modalDraft, apiKey: e.target.value })}
                    placeholder={modalDraft.hasExistingKey ? '已静态加密保存，留空保持不变' : 'API 密钥'}
                  />
                  <button
                    type="button"
                    className="rk-mp-eye-btn"
                    aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? (
                      <Eye size={15} strokeWidth={ICON_STROKE} />
                    ) : (
                      <EyeOff size={15} strokeWidth={ICON_STROKE} />
                    )}
                  </button>
                </div>
              </div>

              <div className="rk-mp-modal-divider" />

              {/* Fetch & Select Models Row */}
              <div className="rk-mp-modal-fetch-row">
                <span className="rk-mp-modal-muted tabular-nums">
                  {modalDraft.models.length === 0
                    ? '尚未获取模型列表'
                    : `已加载 ${modalDraft.models.length} 个模型 · 已启用 ${modalDraft.models.filter((m) => m.enabled).length} 个`}
                </span>
                <button
                  type="button"
                  className="rk-mp-pill-btn"
                  disabled={modalFetchBusy || !connected}
                  onClick={() => void handleModalFetchModels()}
                >
                  <RefreshCw size={13} strokeWidth={ICON_STROKE} className={modalFetchBusy ? 'rk-spin' : ''} />
                  <span>{modalFetchBusy ? '获取中…' : '获取并选择模型'}</span>
                </button>
              </div>
              {modalFetchMsg && <div className="rk-mp-modal-hint">{modalFetchMsg}</div>}

              {modalDraft.models.length > 0 && (
                <div className="rk-mp-modal-model-list-wrap">
                  <div className="rk-mp-modal-list-bar">
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={() => setModalModelPickerOpen((v) => !v)}
                    >
                      {modalModelPickerOpen ? '收起模型勾选列表' : `展开勾选模型 (${modalDraft.models.length})`}
                    </button>
                    {modalModelPickerOpen && (
                      <div className="rk-mp-head-right">
                        <input
                          className="rk-input"
                          style={{ height: 26, width: 150, fontSize: 12 }}
                          value={modalModelSearch}
                          onChange={(e) => setModalModelSearch(e.target.value)}
                          placeholder="筛选模型…"
                        />
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() =>
                            setModalDraft((prev) =>
                              prev ? { ...prev, models: prev.models.map((m) => ({ ...m, enabled: true })) } : prev,
                            )
                          }
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          className="rk-btn-ghost-sm"
                          onClick={() =>
                            setModalDraft((prev) =>
                              prev ? { ...prev, models: prev.models.map((m) => ({ ...m, enabled: false })) } : prev,
                            )
                          }
                        >
                          全不选
                        </button>
                      </div>
                    )}
                  </div>
                  {modalModelPickerOpen && (
                    <div className="rk-mp-modal-model-list">
                      {modalDraft.models
                        .filter(
                          (m) =>
                            !modalModelSearch.trim() ||
                            m.id.toLowerCase().includes(modalModelSearch.trim().toLowerCase()),
                        )
                        .map((m) => (
                          <label key={m.id} className="rk-mp-modal-model-item">
                            <input
                              type="checkbox"
                              checked={m.enabled}
                              onChange={() =>
                                setModalDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        models: prev.models.map((x) =>
                                          x.id === m.id ? { ...x, enabled: !x.enabled } : x,
                                        ),
                                      }
                                    : prev,
                                )
                              }
                            />
                            <span className="font-mono rk-truncate" style={{ flex: 1 }}>
                              {m.id}
                            </span>
                            <span className="rk-mp-detail-sub tabular-nums">
                              {formatContextWindow(m.contextWindow)}
                            </span>
                          </label>
                        ))}
                    </div>
                  )}
                </div>
              )}

              <div className="rk-mp-modal-divider" />

              {/* Collapsible Manual Add Model */}
              <button
                type="button"
                className="rk-mp-collapse-trigger"
                onClick={() => setModalManualOpen((v) => !v)}
              >
                <ChevronDown
                  size={13}
                  strokeWidth={ICON_STROKE}
                  style={{ transform: modalManualOpen ? 'none' : 'rotate(-90deg)', transition: 'transform 120ms ease' }}
                />
                <span>手动添加模型</span>
              </button>
              {modalManualOpen && (
                <div className="rk-mp-collapse-body">
                  <div className="rk-mp-manual-row">
                    <input
                      className="rk-mp-modal-input inner font-mono"
                      style={{ flex: 1 }}
                      value={modalManualId}
                      onChange={(e) => setModalManualId(e.target.value)}
                      placeholder="模型 ID（如 deepseek-chat / claude-sonnet-4）"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleModalAddManualModel();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="rk-mp-pill-btn"
                      disabled={!modalManualId.trim()}
                      onClick={handleModalAddManualModel}
                    >
                      + 添加
                    </button>
                  </div>
                  <div className="rk-mp-adv-grid">
                    <div className="rk-app-field">
                      <label>上下文上限</label>
                      <input
                        className="rk-mp-modal-input inner font-mono tabular-nums"
                        value={modalManualCtx}
                        onChange={(e) => setModalManualCtx(e.target.value)}
                        placeholder="128000"
                      />
                    </div>
                    <div className="rk-app-field">
                      <label>模型类型</label>
                      <select
                        className="rk-mp-modal-input inner"
                        value={modalManualKind}
                        onChange={(e) => setModalManualKind(e.target.value as 'chat' | 'embedding')}
                      >
                        <option value="chat">对话模型</option>
                        <option value="embedding">向量模型</option>
                      </select>
                    </div>
                  </div>
                </div>
              )}

              <div className="rk-mp-modal-divider" />

              {/* Collapsible Advanced Connection Settings */}
              <button
                type="button"
                className="rk-mp-collapse-trigger"
                onClick={() => setModalAdvOpen((v) => !v)}
              >
                <ChevronDown
                  size={13}
                  strokeWidth={ICON_STROKE}
                  style={{ transform: modalAdvOpen ? 'none' : 'rotate(-90deg)', transition: 'transform 120ms ease' }}
                />
                <span>高级连接设置</span>
              </button>
              {modalAdvOpen && (
                <div className="rk-mp-collapse-body">
                  <div className="rk-mp-adv-grid">
                    <div className="rk-app-field">
                      <label>协议类型</label>
                      <select
                        className="rk-mp-modal-input inner"
                        value={modalDraft.protocol}
                        onChange={(e) =>
                          setModalDraft({
                            ...modalDraft,
                            protocol: e.target.value as SettingsProviderItem['protocol'],
                          })
                        }
                      >
                        <option value="openai-chat">OpenAI 兼容 (chat/completions)</option>
                        <option value="anthropic-messages">Anthropic (messages)</option>
                        <option value="gemini-native">Google Gemini (native)</option>
                      </select>
                    </div>
                    <div className="rk-app-field">
                      <label>绑定路由组</label>
                      <select
                        className="rk-mp-modal-input inner"
                        value={modalDraft.modelGroup}
                        onChange={(e) =>
                          setModalDraft({
                            ...modalDraft,
                            modelGroup: e.target.value as SettingsProviderItem['modelGroup'],
                          })
                        }
                      >
                        <option value="all">全部路由组 (all)</option>
                        <option value="standard">主力 (standard)</option>
                        <option value="fast">极速 (fast)</option>
                        <option value="expert">专家 (expert)</option>
                        <option value="vision-cua">视觉 (vision-cua)</option>
                      </select>
                    </div>
                    <div className="rk-app-field rk-app-field-full">
                      <label>供应商标识 ID（可选，留空自动生成）</label>
                      <input
                        className="rk-mp-modal-input inner font-mono"
                        disabled={modalDraft.mode === 'edit'}
                        value={modalDraft.providerId}
                        onChange={(e) => setModalDraft({ ...modalDraft, providerId: e.target.value })}
                        placeholder="如 deepseek / openai-prod"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="rk-mp-modal-divider" />

              {/* Test Connection */}
              <div className="rk-mp-test-wrap">
                <button
                  type="button"
                  className="rk-mp-pill-btn"
                  disabled={modalTestBusy || !connected}
                  onClick={() => void handleModalTestConnection()}
                >
                  <Plug size={13} strokeWidth={ICON_STROKE} />
                  <span>{modalTestBusy ? '测试中…' : '测试连接'}</span>
                </button>
                <div className="rk-mp-modal-hint">测试会发送简短生成请求，可能产生少量费用。</div>
                {modalTestResult && (
                  <div className={`rk-mp-test-res${modalTestResult.ok ? ' ok' : ' err'}`}>
                    {modalTestResult.text}
                  </div>
                )}
              </div>
            </div>

            <div className="rk-mp-modal-foot">
              <button type="button" className="rk-mp-modal-cancel" onClick={() => setModalDraft(null)}>
                取消
              </button>
              <button
                type="button"
                className="rk-mp-modal-save"
                disabled={busy || !connected}
                onClick={() => void handleModalSave()}
              >
                保存供应商
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
