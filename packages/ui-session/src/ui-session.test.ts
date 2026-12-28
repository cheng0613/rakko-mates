import { describe, expect, it } from 'vitest';
import { UI_SESSION_MANIFEST } from './index.js';

describe('@rakko/ui-session (M1-06 · SVC-08)', () => {
  it('exports a valid autonomous ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_SESSION_MANIFEST.moduleId).toBe('ui-session');
    expect(UI_SESSION_MANIFEST.routes.map((r) => r.path)).toEqual(['/tasks/new', '/tasks/:sessionId']);
    expect(UI_SESSION_MANIFEST.rightSidebarTabs?.map((t) => t.id)).toEqual(['diff', 'terminal']);
  });
});
