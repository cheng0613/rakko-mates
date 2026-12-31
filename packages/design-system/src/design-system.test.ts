import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DARK_TOKENS,
  DESIGN_SYSTEM_MOTION_TOKENS,
  DESIGN_SYSTEM_SIZE_TOKENS,
  DESIGN_SYSTEM_TOKENS,
  LIGHT_TOKENS,
  MOTION_TOKENS,
  SIZE_TOKENS,
  buildThemeCss,
} from './index.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('@rakko/design-system', () => {
  it('defines matching Light/Dark values for all 52 color tokens, 49 size tokens, and 7 motion tokens', () => {
    expect(DESIGN_SYSTEM_TOKENS).toHaveLength(52);
    expect(DESIGN_SYSTEM_SIZE_TOKENS).toHaveLength(49);
    expect(DESIGN_SYSTEM_MOTION_TOKENS).toHaveLength(7);
    for (const token of DESIGN_SYSTEM_TOKENS) {
      expect(LIGHT_TOKENS[token]).toBeTruthy();
      expect(DARK_TOKENS[token]).toBeTruthy();
    }
    for (const token of DESIGN_SYSTEM_SIZE_TOKENS) {
      expect(SIZE_TOKENS[token]).toBeTruthy();
    }
    for (const token of DESIGN_SYSTEM_MOTION_TOKENS) {
      expect(MOTION_TOKENS[token]).toBeTruthy();
    }
    const css = buildThemeCss();
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain('--running-amber:');
    expect(css).toContain('--halo-c1:');
    expect(css).toContain('--brand-dot:');
    expect(css).toContain('--tag-red:');
    expect(css).toContain('--font-size-base: 14px;');
    expect(css).toContain('--size-topbar-h: 44px;');
    expect(css).toContain('--size-rp-w: 360px;');
    expect(css).toContain('--motion-transition-switch: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);');
    expect(css).toContain('--tooltip-bg: #24272E;');
    expect(css).toContain('--surface-running-soft:');
    expect(css).toContain('--radius-tooltip: 12px;');
    expect(css).toContain('--motion-transition-tooltip:');
    expect(css).toContain('--motion-transition-scrubber:');
    expect(css).toContain('--scrubber-idle:');
    expect(css).toContain('--size-win-ctrl-w: 132px;');
  });

  it('keeps static tokens.css strictly in sync with TS token definitions', () => {
    const tokensCss = fs.readFileSync(path.join(pkgRoot, 'tokens.css'), 'utf8');
    for (const token of DESIGN_SYSTEM_SIZE_TOKENS) {
      expect(tokensCss).toContain(`${token}: ${SIZE_TOKENS[token]};`);
    }
    for (const token of DESIGN_SYSTEM_MOTION_TOKENS) {
      expect(tokensCss).toContain(`${token}: ${MOTION_TOKENS[token]};`);
    }
    for (const token of DESIGN_SYSTEM_TOKENS) {
      expect(tokensCss).toContain(`${token}: ${LIGHT_TOKENS[token]};`);
      expect(tokensCss).toContain(`${token}: ${DARK_TOKENS[token]};`);
    }

    // Mechanical guard: form controls must inherit typography & color so Windows Chrome never falls back to SimSun/Arial
    expect(tokensCss).toMatch(/button,\s*input,\s*select,\s*textarea\s*\{[^}]*font:\s*inherit;[^}]*color:\s*inherit;/s);

    // Mechanical guard: every CSS var(--*) referenced by apps/web & packages/ui-*/styles.css must exist in tokens.css
    const cssTargets = [
      path.resolve(pkgRoot, '../../apps/web/src/styles.css'),
      ...fs
        .readdirSync(path.resolve(pkgRoot, '..'))
        .filter((d) => d.startsWith('ui-'))
        .map((d) => path.resolve(pkgRoot, '..', d, 'styles.css')),
    ].filter((p) => fs.existsSync(p));
    for (const cssPath of cssTargets) {
      const cssText = fs.readFileSync(cssPath, 'utf8');
      const usedVars = new Set(Array.from(cssText.matchAll(/var\((--[a-z0-9-]+)/g), (m) => m[1]!));
      const missing = Array.from(usedVars).filter((v) => !tokensCss.includes(`${v}:`));
      expect(missing, `Missing tokens in ${path.basename(path.dirname(cssPath))}`).toEqual([]);
    }
  });
});
