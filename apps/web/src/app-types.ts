import type {
  ProjectDeploymentTarget,
  ProjectPreferredMode,
  ProjectSourceKind,
  SidebarTagColor,
  WorkspaceDriverKind,
  WorktreeCreationPolicy,
} from '@rakko/contracts';
import type { SettingsProviderItem } from '@rakko/ui-settings-team';

export interface RouteSummary {
  group: string;
  targets: Array<{ providerId: string; protocol: string; modelId: string }>;
}

export type ProviderSummary = SettingsProviderItem;

export interface LedgerSummary {
  id: string;
  providerId: string;
  modelId: string;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
}

export interface BudgetRecord {
  limitMicros: number;
  spentMicros: number;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string;
  createdAtMs: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  sourceKind?: ProjectSourceKind;
  nodeId?: string;
  rootPath: string;
  repoUrl?: string;
  defaultDriver?: WorkspaceDriverKind;
  preferredMode?: ProjectPreferredMode;
  defaultWorkflowSlug?: string;
  deploymentTarget?: ProjectDeploymentTarget;
  isGit: boolean;
  defaultBranch?: string;
  worktreePolicyOverride?: WorktreeCreationPolicy;
  defaultBaseRef?: string;
  isPinned?: boolean;
  archivedAtMs?: number;
  isUnread?: boolean;
  isMuted?: boolean;
  tagColor?: SidebarTagColor;
}

export const SIDEBAR_TAG_SWATCHES: ReadonlyArray<{ key: SidebarTagColor; label: string; cssVar: string }> = [
  { key: 'red', label: '红', cssVar: 'var(--tag-red)' },
  { key: 'orange', label: '橙', cssVar: 'var(--tag-orange)' },
  { key: 'yellow', label: '黄', cssVar: 'var(--tag-yellow)' },
  { key: 'green', label: '绿', cssVar: 'var(--tag-green)' },
  { key: 'blue', label: '蓝', cssVar: 'var(--tag-blue)' },
  { key: 'purple', label: '紫', cssVar: 'var(--tag-purple)' },
  { key: 'terracotta', label: '陶土', cssVar: 'var(--tag-terracotta)' },
];

export function getTagCssVar(color?: SidebarTagColor): string | undefined {
  return color ? `var(--tag-${color})` : undefined;
}

export interface WorktreeSummary {
  id: string;
  repoRoot: string;
  branch: string;
  path: string;
  status: string;
}

export interface DirectoryEntry {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
}

export interface DiffSummary {
  worktreePath: string;
  totalFiles: number;
  truncatedFiles: number;
  files: Array<{ path: string; status: string; bytes: number; binary?: boolean; statOnly: boolean; patch?: string }>;
}

export interface LiveRunState {
  running: boolean;
  turnId?: string;
  streamingText: string;
  streamingThinking: string;
  activeTools: Array<{ toolCallId: string; toolName: string; startedAtMs: number }>;
}

export type InspectorTabId =
  | 'launcher'
  | 'project_wiki'
  | 'project_flows'
  | 'inbox'
  | 'gateway'
  | 'ecosystem'
  | 'files'
  | 'diff'
  | 'terminal';

export type RightPanelTabId = InspectorTabId | `app:${string}`;
export type PinnedProjectTabId = 'project_wiki' | 'project_flows';

export const isPinnedProjectTab = (id: RightPanelTabId): id is PinnedProjectTabId =>
  id === 'project_wiki' || id === 'project_flows';

export interface OpenRightTab {
  id: Exclude<RightPanelTabId, 'launcher'>;
  label: string;
  isApp: boolean;
}

export interface SidebarCtxMenuState {
  kind: 'session' | 'project';
  id: string;
  left: number;
  top: number;
  moveOpen?: boolean;
}

export interface RenameModalState {
  kind: 'session' | 'project';
  id: string;
  value: string;
}

export interface QuickProjectSettingsState {
  id: string;
  name: string;
  sourceKind?: ProjectSourceKind;
  rootPath: string;
  repoUrl?: string;
  defaultDriver: WorkspaceDriverKind;
  defaultBranch: string;
}

export const SB_MIN_EXPANDED = 230;
export const SB_MAX_WIDTH = 420;
export const SB_SNAP_MINI_THRESHOLD = 150;

export const RP_MIN_WIDTH = 300;
export const RP_MAX_WIDTH = 780;
export const RP_SNAP_CLOSE_THRESHOLD = 160;

export const DEFAULT_WS_URL = (() => {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (window.location.port === '5173') {
    const isLoopback = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
    return isLoopback ? 'ws://127.0.0.1:3741/ws' : `${proto}//${window.location.host}/ws`;
  }
  if (window.location.port) {
    return `${proto}//${window.location.host}/ws`;
  }
  return 'ws://127.0.0.1:3741/ws';
})();

export const INITIAL_URL_TOKEN = (() => {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') ?? '';
  if (token) {
    params.delete('token');
    const nextSearch = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
    try {
      sessionStorage.setItem('rakko_solo_token', token);
    } catch {
      // Ignore storage errors in private/restricted browsers
    }
    return token;
  }
  try {
    return sessionStorage.getItem('rakko_solo_token') ?? '';
  } catch {
    return '';
  }
})();

export const INITIAL_URL_SESSION_ID = (() => {
  const params = new URLSearchParams(window.location.search);
  return params.get('session') ?? '';
})();

export function formatRelativeTime(ms?: number): string {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时`;
  return `${Math.floor(hr / 24)} 天`;
}
