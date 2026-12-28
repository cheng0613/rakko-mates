export const DESIGN_SYSTEM_TOKENS = [
  '--surface',
  '--surface-subtle',
  '--surface-elevated',
  '--surface-hover',
  '--surface-selected',
  '--border-default',
  '--border-subtle',
  '--border-focus',
  '--text-primary',
  '--text-description',
  '--text-secondary',
  '--text-tertiary',
  '--text-placeholder',
  '--accent',
  '--accent-soft',
  '--status-success',
  '--status-warning',
  '--status-danger',
  '--shadow-menu',
] as const;

export type DesignTokenName = (typeof DESIGN_SYSTEM_TOKENS)[number];
export type ThemeMode = 'light' | 'dark';
export type ThemeTokenMap = Record<DesignTokenName, string>;

export const LIGHT_TOKENS: ThemeTokenMap = {
  '--surface': '#FFFFFF',
  '--surface-subtle': '#F7F7F5',
  '--surface-elevated': '#FFFFFF',
  '--surface-hover': '#EFEFEC',
  '--surface-selected': '#EAEAE6',
  '--border-default': '#E6E6E2',
  '--border-subtle': '#F0F0EC',
  '--border-focus': '#1D4ED8',
  '--text-primary': '#18181B',
  '--text-description': '#3F3F46',
  '--text-secondary': '#63636B',
  '--text-tertiary': '#8E8E96',
  '--text-placeholder': '#A8A8B0',
  '--accent': '#2563EB',
  '--accent-soft': '#EFF6FF',
  '--status-success': '#15803D',
  '--status-warning': '#B45309',
  '--status-danger': '#B91C1C',
  '--shadow-menu': '0 8px 24px rgba(15, 23, 42, 0.08)',
};

export const DARK_TOKENS: ThemeTokenMap = {
  '--surface': '#0F1115',
  '--surface-subtle': '#14171D',
  '--surface-elevated': '#1A1E26',
  '--surface-hover': '#202530',
  '--surface-selected': '#252B38',
  '--border-default': '#262B36',
  '--border-subtle': '#1E232C',
  '--border-focus': '#60A5FA',
  '--text-primary': '#F2F4F8',
  '--text-description': '#C7CDD8',
  '--text-secondary': '#949DAA',
  '--text-tertiary': '#6B7482',
  '--text-placeholder': '#525B68',
  '--accent': '#3B82F6',
  '--accent-soft': '#172554',
  '--status-success': '#4ADE80',
  '--status-warning': '#FBBF24',
  '--status-danger': '#F87171',
  '--shadow-menu': '0 10px 28px rgba(0, 0, 0, 0.45)',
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
