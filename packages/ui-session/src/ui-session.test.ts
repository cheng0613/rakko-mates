import { describe, expect, it } from 'vitest';
import {
  UI_SESSION_MANIFEST,
  buildScrubberItems,
  computeFisheyeWidthPx,
} from './index.js';

describe('@rakko/ui-session (M1-06 · SVC-08)', () => {
  it('exports a valid autonomous ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_SESSION_MANIFEST.moduleId).toBe('ui-session');
    expect(UI_SESSION_MANIFEST.routes.map((r) => r.path)).toEqual(['/tasks/new', '/tasks/:sessionId']);
    expect(UI_SESSION_MANIFEST.rightSidebarTabs?.map((t) => t.id)).toEqual(['diff', 'terminal']);
  });

  it('computes monotonic Gaussian fisheye widths and pairs user turns with assistant excerpts for TurnScrubber', () => {
    const peak = computeFisheyeWidthPx(0);
    const mid = computeFisheyeWidthPx(24);
    const far = computeFisheyeWidthPx(140);
    expect(peak).toBeCloseTo(30, 1);
    expect(mid).toBeGreaterThan(far);
    expect(far).toBeCloseTo(8, 0);

    const items = buildScrubberItems(
      [
        { id: 'u1', kind: 'user', text: 'First prompt', tools: [] },
        { id: 'a1', kind: 'assistant', text: 'First reply excerpt', tools: [] },
        { id: 'u2', kind: 'user', text: 'Second prompt', tools: [] },
      ],
      'Pi · 本机',
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.reply).toBe('First reply excerpt');
    expect(items[1]?.reply).toBe('');
  });
});
