import { describe, expect, it } from 'vitest';
import { DARK_TOKENS, DESIGN_SYSTEM_TOKENS, LIGHT_TOKENS, buildThemeCss } from './index.js';

describe('@rakko/design-system', () => {
  it('defines matching Light and Dark values for all 32 semantic tokens', () => {
    expect(DESIGN_SYSTEM_TOKENS).toHaveLength(32);
    for (const token of DESIGN_SYSTEM_TOKENS) {
      expect(LIGHT_TOKENS[token]).toBeTruthy();
      expect(DARK_TOKENS[token]).toBeTruthy();
    }
    const css = buildThemeCss();
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain('--surface:');
    expect(css).toContain('--surface-panel:');
    expect(css).toContain('--ink-solid:');
    expect(css).toContain('--shadow-menu:');
  });
});
