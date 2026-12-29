import { describe, expect, it } from 'vitest';
import {
  UI_SESSION_MANIFEST,
  buildScrubberItems,
  computeFisheyeWidthPx,
  parseMarkdownBlocks,
  tokenizeCode,
} from './index.js';

describe('@rakko/ui-session (M1-06 · SVC-08 · A3-04)', () => {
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

  it('A3-04: parses GFM pipe tables, horizontal rules, and tokenizes code/diff blocks cleanly', () => {
    const md = [
      '# Report',
      '',
      '| Module | Status | Count |',
      '| :--- | :---: | ---: |',
      '| Runtime | **OK** | 42 |',
      '',
      '---',
      '',
      '```ts',
      'const count = 42; // comment',
      'return "ok";',
      '```',
    ].join('\n');

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'table', 'hr', 'code']);
    const table = blocks[1]!;
    expect(table.headers).toEqual(['Module', 'Status', 'Count']);
    expect(table.alignments).toEqual(['left', 'center', 'right']);
    expect(table.rows).toEqual([['Runtime', '**OK**', '42']]);

    const tsTokens = tokenizeCode('const n = 42; // note\nreturn "hi";', 'ts');
    expect(tsTokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tsTokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(tsTokens.some((t) => t.kind === 'comment' && t.text.includes('note'))).toBe(true);
    expect(tsTokens.some((t) => t.kind === 'string' && t.text === '"hi"')).toBe(true);

    const diffTokens = tokenizeCode('@@ -1 +1 @@\n-old\n+new', 'diff');
    expect(diffTokens.some((t) => t.kind === 'del' && t.text.startsWith('-old'))).toBe(true);
    expect(diffTokens.some((t) => t.kind === 'add' && t.text.startsWith('+new'))).toBe(true);
  });
});
