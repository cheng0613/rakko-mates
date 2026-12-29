export const DESIGN_SYSTEM_TOKENS = [
  '--surface',
  '--surface-subtle',
  '--surface-panel',
  '--surface-elevated',
  '--surface-hover',
  '--surface-selected',
  '--surface-code',
  '--surface-chip',
  '--border-default',
  '--border-subtle',
  '--border-strong',
  '--border-focus',
  '--text-primary',
  '--text-description',
  '--text-secondary',
  '--text-tertiary',
  '--text-placeholder',
  '--ink-solid',
  '--ink-on-solid',
  '--accent',
  '--accent-soft',
  '--accent-border',
  '--status-success',
  '--status-success-soft',
  '--status-warning',
  '--status-warning-soft',
  '--status-warning-border',
  '--status-danger',
  '--status-danger-soft',
  '--shadow-card',
  '--shadow-composer',
  '--shadow-menu',
] as const;

export type DesignTokenName = (typeof DESIGN_SYSTEM_TOKENS)[number];
export type ThemeMode = 'light' | 'dark';
export type ThemeTokenMap = Record<DesignTokenName, string>;

export const LIGHT_TOKENS: ThemeTokenMap = {
  '--surface': '#F7F6F2',
  '--surface-subtle': '#F2F1EC',
  '--surface-panel': '#F8F7F4',
  '--surface-elevated': '#FFFFFF',
  '--surface-hover': '#EAE8E1',
  '--surface-selected': '#FFFFFF',
  '--surface-code': '#EFEDE7',
  '--surface-chip': '#F0EEE8',
  '--border-default': '#E5E3DC',
  '--border-subtle': '#ECEAE3',
  '--border-strong': '#D6D3C9',
  '--border-focus': '#1F1E1C',
  '--text-primary': '#1F1E1C',
  '--text-description': '#4B4944',
  '--text-secondary': '#737069',
  '--text-tertiary': '#9B9890',
  '--text-placeholder': '#A9A69E',
  '--ink-solid': '#26292E',
  '--ink-on-solid': '#FFFFFF',
  '--accent': '#3B82F6',
  '--accent-soft': '#DBEAFE',
  '--accent-border': '#BFDBFE',
  '--status-success': '#18794E',
  '--status-success-soft': '#ECF8F2',
  '--status-warning': '#A16207',
  '--status-warning-soft': '#FEF8E8',
  '--status-warning-border': '#F2DFA8',
  '--status-danger': '#B91C1C',
  '--status-danger-soft': '#FEF2F2',
  '--shadow-card': '0 1px 2px rgba(24, 24, 20, 0.04), 0 0 0 1px rgba(24, 24, 20, 0.03)',
  '--shadow-composer': '0 2px 12px rgba(24, 24, 20, 0.045), 0 1px 2px rgba(24, 24, 20, 0.03)',
  '--shadow-menu': '0 14px 36px rgba(24, 24, 20, 0.12), 0 2px 8px rgba(24, 24, 20, 0.06)',
};

export const DARK_TOKENS: ThemeTokenMap = {
  '--surface': '#141413',
  '--surface-subtle': '#111110',
  '--surface-panel': '#161615',
  '--surface-elevated': '#1D1D1B',
  '--surface-hover': '#252522',
  '--surface-selected': '#232320',
  '--surface-code': '#242421',
  '--surface-chip': '#22221F',
  '--border-default': '#2B2B27',
  '--border-subtle': '#22221F',
  '--border-strong': '#3A3A35',
  '--border-focus': '#E7E5DE',
  '--text-primary': '#F2F1EC',
  '--text-description': '#C9C7BF',
  '--text-secondary': '#95938B',
  '--text-tertiary': '#6C6A63',
  '--text-placeholder': '#5B5953',
  '--ink-solid': '#F2F1EC',
  '--ink-on-solid': '#141413',
  '--accent': '#60A5FA',
  '--accent-soft': '#1E3A5F',
  '--accent-border': '#2B4C7E',
  '--status-success': '#4ADE80',
  '--status-success-soft': '#132A1E',
  '--status-warning': '#FBBF24',
  '--status-warning-soft': '#2A2212',
  '--status-warning-border': '#4A3A18',
  '--status-danger': '#F87171',
  '--status-danger-soft': '#2F1616',
  '--shadow-card': '0 1px 2px rgba(0, 0, 0, 0.35)',
  '--shadow-composer': '0 4px 18px rgba(0, 0, 0, 0.42)',
  '--shadow-menu': '0 16px 40px rgba(0, 0, 0, 0.65)',
};

export const THEME_TOKENS: Record<ThemeMode, ThemeTokenMap> = {
  light: LIGHT_TOKENS,
  dark: DARK_TOKENS,
};

export const FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
export const FONT_MONO =
  '"JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function buildThemeCss(): string {
  const formatVars = (tokens: ThemeTokenMap) =>
    DESIGN_SYSTEM_TOKENS.map((k) => `  ${k}: ${tokens[k]};`).join('\n');
  return `:root, [data-theme="light"] {\n${formatVars(LIGHT_TOKENS)}\n}\n\n[data-theme="dark"] {\n${formatVars(DARK_TOKENS)}\n}\n`;
}
