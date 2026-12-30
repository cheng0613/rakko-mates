import type { AttentionInboxItem } from '@rakko/contracts';
import type { StreamEventMessage } from './ws-client.js';

export type HostThemeMode = 'light' | 'dark';

export interface NavEntrySpec {
  id: string;
  label: string;
  path: string;
  order: number;
  badgeCount?: number;
}

export interface ModuleRouteSpec {
  path: string;
  title: string;
}

export interface SidebarTabSpec {
  id: string;
  label: string;
}

export interface CardRendererSpec {
  cardKind: string;
}

export interface SettingsTabSpec {
  id: string;
  label: string;
}

export interface InboxSourceSpec {
  sourceId: string;
  listItems(): Promise<AttentionInboxItem[]>;
}

/** Standard manifest exported by every autonomous packages/ui-* module (SVC-08 / UX-08). */
export interface ModuleUiManifest {
  moduleId: string;
  navEntries?: NavEntrySpec[];
  routes: ModuleRouteSpec[];
  rightSidebarTabs?: SidebarTabSpec[];
  chatCardRenderers?: CardRendererSpec[];
  settingsTabs?: SettingsTabSpec[];
  inboxProviders?: InboxSourceSpec[];
}

/** Thin bridge injected by apps/web or apps/standalone-shell; prevents cross-UI imports. */
export interface HostShellBridge {
  navigate(path: string): void;
  getTheme(): HostThemeMode;
  setTheme(theme: HostThemeMode): void;
  openRightSidebar(tabId: string): void;
  closeRightSidebar(): void;
  rpcCall<TResult = unknown>(method: string, params?: unknown, idempotencyKey?: string): Promise<TResult>;
  subscribeSession(sessionId: string, afterSeq: number, onEvent: (ev: StreamEventMessage) => void): () => void;
  getAttentionInbox(): AttentionInboxItem[];
}

export * from './ws-client.js';
export * from './desktop-bridge.js';
