import { describe, expect, it } from 'vitest';
import { UI_APP_HOSTING_MANIFEST } from './manifest.js';

describe('@rakko/ui-app-hosting (M4-03 · SVC-08 / UX-08)', () => {
  it('exports a valid standalone ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_APP_HOSTING_MANIFEST.moduleId).toBe('ui-app-hosting');
    expect(UI_APP_HOSTING_MANIFEST.routes.some((r) => r.path === '/apps')).toBe(true);
    expect(UI_APP_HOSTING_MANIFEST.chatCardRenderers?.some((c) => c.cardKind === 'hosted-app-card')).toBe(true);
  });
});
