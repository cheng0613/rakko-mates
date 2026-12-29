import { describe, expect, it } from 'vitest';
import {
  UI_SESSION_MANIFEST,
  buildScrubberItems,
  buildSparklineSvgPaths,
  computeAnchoredPopoverPos,
  computeFisheyeWidthPx,
  formatCompactTokens,
  formatDurationMinSec,
  formatTpsCompact,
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

  it('never stalls or loops on streaming partial headings, complex code fences, or any character prefix', () => {
    const edgeInputs = [
      '## ',
      '### ',
      '```ts:src/app.ts\nconst x = 1;\n```',
      '````markdown title="nested"\n```js\n1\n```\n````',
      '| a | b |\n|---|',
      '> ',
      '- ',
      '1. ',
    ];
    for (const sample of edgeInputs) {
      const blocks = parseMarkdownBlocks(sample);
      expect(blocks.length).toBeGreaterThan(0);
    }

    const streamingDoc = [
      '## 《年度复盘》要点汇总',
      '',
      '### 一、项目清单',
      '',
      '| # | 项目 | 状态 |',
      '|---|---|---|',
      '| 1 | AI 平台 | 已上线 |',
      '',
      '```ts:demo.ts title="example"',
      'export const ok = true;',
      '```',
      '',
      '> 结论：**可复用**',
      '',
      '- 条目 A',
      '1. 步骤 1',
      '---',
    ].join('\n');

    // Simulate token-by-token streaming from 1 char to full document
    for (let len = 1; len <= streamingDoc.length; len += 1) {
      const blocks = parseMarkdownBlocks(streamingDoc.slice(0, len));
      expect(blocks.length).toBeLessThanOrEqual(len + 1);
    }
  });

  it('formats live Cindy telemetry durations, compact token counts, and sparkline SVG paths cleanly', () => {
    expect(formatDurationMinSec(0)).toBe('0s');
    expect(formatDurationMinSec(45)).toBe('45s');
    expect(formatDurationMinSec(158)).toBe('2m 38s');
    expect(formatCompactTokens(420)).toBe('420 tok');
    expect(formatCompactTokens(63_500)).toBe('63.5k tok');
    expect(formatTpsCompact(4.26)).toBe('4.3 tok/s');
    expect(formatTpsCompact(181.4)).toBe('181 tok/s');

    const emptySpark = buildSparklineSvgPaths([]);
    expect(emptySpark.linePoints).toContain(',');
    expect(emptySpark.areaPoints).toContain(',');

    const spark = buildSparklineSvgPaths([30, 120, 180, 95, 190]);
    expect(spark.linePoints.split(' ')).toHaveLength(5);
    expect(spark.areaPoints.split(' ')).toHaveLength(7);
  });

  it('anchors composer popovers directly to trigger buttons and clamps inside short viewports without clipping', () => {
    // Centered new-task screen on 900p viewport: opens cleanly below model button, right-aligned
    const newTaskPos = computeAnchoredPopoverPos(
      { left: 780, right: 980, top: 430, bottom: 458 },
      { width: 416, height: 410 },
      { width: 1440, height: 900 },
      { align: 'right', preferSide: 'below' },
    );
    expect(newTaskPos.side).toBe('below');
    expect(newTaskPos.top).toBe(466);
    expect(newTaskPos.left).toBe(980 - 416);
    expect(newTaskPos.top + Math.min(410, newTaskPos.maxHeight)).toBeLessThanOrEqual(900 - 12);

    // Short 720p viewport on centered new-task screen: never clips off top (<12) or bottom (>708)
    const shortPos = computeAnchoredPopoverPos(
      { left: 780, right: 980, top: 340, bottom: 368 },
      { width: 416, height: 410 },
      { width: 1280, height: 720 },
      { align: 'right', preferSide: 'below' },
    );
    expect(shortPos.top).toBeGreaterThanOrEqual(12);
    expect(shortPos.top + Math.min(410, shortPos.maxHeight)).toBeLessThanOrEqual(720 - 12);

    // Bottom-docked active chat screen: opens cleanly above model button
    const chatPos = computeAnchoredPopoverPos(
      { left: 780, right: 980, top: 820, bottom: 848 },
      { width: 416, height: 410 },
      { width: 1440, height: 900 },
      { align: 'right', preferSide: 'above' },
    );
    expect(chatPos.side).toBe('above');
    expect(chatPos.top).toBe(820 - 8 - 410);
    expect(chatPos.left).toBe(980 - 416);
  });
});
