import { describe, expect, it } from 'vitest';
import {
  UI_SESSION_MANIFEST,
  buildScrubberItems,
  buildSparklineSvgPaths,
  computeAnchoredPopoverPos,
  computeFisheyeWidthPx,
  computeScrubberStepWidthPx,
  filterContextProjects,
  formatCompactTokens,
  formatDurationMinSec,
  formatModelSwitchLabel,
  formatTokenCountShort,
  formatTpsCompact,
  formatWorktreePolicyLabel,
  groupEventsIntoTurns,
  isRemoteProjectItem,
  parseMarkdownBlocks,
  tokenizeCode,
} from './index.js';

describe('@rakko/ui-session (M1-06 · SVC-08 · A3-04)', () => {
  it('exports a valid autonomous ModuleUiManifest with zero cross-UI dependencies', () => {
    expect(UI_SESSION_MANIFEST.moduleId).toBe('ui-session');
    expect(UI_SESSION_MANIFEST.routes.map((r) => r.path)).toEqual(['/tasks/new', '/tasks/:sessionId']);
    expect(UI_SESSION_MANIFEST.rightSidebarTabs?.map((t) => t.id)).toEqual(['diff', 'terminal']);
  });

  it('computes symmetric discrete steps and monotonic Gaussian fisheye widths for TurnScrubber', () => {
    const peak = computeFisheyeWidthPx(0);
    const mid = computeFisheyeWidthPx(24);
    const far = computeFisheyeWidthPx(140);
    expect(peak).toBeCloseTo(26, 1);
    expect(mid).toBeGreaterThan(far);
    expect(far).toBeCloseTo(6, 0);

    expect([0, 1, 2, 3, 4, -2].map(computeScrubberStepWidthPx)).toEqual([26, 20, 14, 10, 6, 14]);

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

    // Nested bullet list hierarchy
    const nested = parseMarkdownBlocks(['- Top A', '  - Child A1', '  - Child A2', '- Top B'].join('\n'));
    expect(nested).toHaveLength(1);
    expect(nested[0]?.kind).toBe('ul');
    expect(nested[0]?.nestedItems).toHaveLength(2);
    expect(nested[0]?.nestedItems?.[0]?.children?.[0]?.items).toEqual(['Child A1', 'Child A2']);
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

  it('filters local vs remote projects and formats worktree creation policies cleanly', () => {
    const sample = [
      { id: 'p1', name: 'rakko-mates', rootPath: 'C:/dev/rakko-mates', sourceKind: 'local_dir' as const, isGit: true },
      {
        id: 'p2',
        name: 'cloud-portal',
        rootPath: 'C:/cache/cloud-portal',
        repoUrl: 'https://github.com/org/cloud-portal.git',
        sourceKind: 'git_repo' as const,
        isGit: true,
      },
      {
        id: 'p3',
        name: 'hybrid-app',
        rootPath: 'C:/dev/hybrid-app',
        sourceKind: 'local_dir' as const,
        deploymentTarget: 'cloud_ready' as const,
        isGit: true,
      },
    ];
    expect(isRemoteProjectItem(sample[0]!)).toBe(false);
    expect(isRemoteProjectItem(sample[1]!)).toBe(true);
    expect(isRemoteProjectItem(sample[2]!)).toBe(true);
    expect(filterContextProjects(sample, '', 'local').map((p) => p.id)).toEqual(['p1']);
    expect(filterContextProjects(sample, '', 'remote').map((p) => p.id)).toEqual(['p2', 'p3']);
    expect(filterContextProjects(sample, 'portal', 'all').map((p) => p.id)).toEqual(['p2']);
    expect(formatWorktreePolicyLabel('on_demand')).toBe('按需创建');
    expect(formatWorktreePolicyLabel('eager')).toBe('立即创建');
    expect(formatWorktreePolicyLabel('direct')).toBe('直接在主目录');
  });

  it('formats Cindy model-switch, handover, and compaction timeline pills with expandable preview metadata', () => {
    expect(formatTokenCountShort(950)).toBe('950');
    expect(formatTokenCountShort(70_500)).toBe('70.5k');
    expect(formatTokenCountShort(518_900)).toBe('518.9k');
    expect(formatTokenCountShort(1_250_000)).toBe('1.25M');

    const catalog = [
      { providerId: 'google', protocol: 'openai-compatible', modelId: 'gemini-4-neon', modelGroup: 'expert' },
      { providerId: 'anthropic', protocol: 'anthropic', modelId: 'claude-sonnet-4-5', modelGroup: 'standard' },
    ];
    expect(formatModelSwitchLabel('expert', catalog)).toBe('Google Gemini · gemini-4-neon');
    expect(formatModelSwitchLabel('standard', catalog)).toBe('Anthropic · claude-sonnet-4-5');
    expect(formatModelSwitchLabel('fast', catalog)).toBe('fast');

    const turns = groupEventsIntoTurns([
      {
        subscriptionId: 'sub_1',
        seq: 1,
        topic: 'session.model.switched',
        data: { fromModelGroup: 'standard', toModelGroup: 'expert', harness: 'pi' },
      },
      {
        subscriptionId: 'sub_1',
        seq: 2,
        topic: 'session.handover.completed',
        data: {
          fromHarness: 'pi',
          toHarness: 'claude-code',
          modelGroup: 'expert',
          atSeq: 12,
          ledgerItemCount: 10,
          filesTouched: ['src/App.tsx'],
          handoverPreview: '[Rakko Cross-Harness Handover: pi -> claude-code]',
        },
      },
      {
        subscriptionId: 'sub_1',
        seq: 3,
        topic: 'session.event.appended',
        data: {
          role: 'system',
          eventKind: 'compaction',
          autoCompacted: true,
          tokensBefore: 518_900,
          tokensAfter: 70_500,
          compactedCount: 2,
          summary: '保留了核心 UI 重构与测试记录。',
          ledgerItemCount: 4,
          filesTouched: ['apps/web/src/styles.css'],
          text: '上下文使用率达 85%，已自动压缩',
        },
      },
      {
        subscriptionId: 'sub_1',
        seq: 4,
        topic: 'session.event.appended',
        data: {
          role: 'system',
          text: '会话上下文已压缩（第 1 次 · 已同步工作台账）。',
        },
      },
    ]);

    expect(turns).toHaveLength(4);
    expect(turns[0]?.timeline).toMatchObject({
      type: 'model_switch',
      fromModelGroup: 'standard',
      toModelGroup: 'expert',
    });
    expect(turns[1]?.timeline).toMatchObject({
      type: 'handover',
      fromHarness: 'pi',
      toHarness: 'claude-code',
      ledgerItemCount: 10,
    });
    expect(turns[2]?.timeline).toMatchObject({
      type: 'compaction',
      autoCompacted: true,
      tokensBefore: 518_900,
      tokensAfter: 70_500,
      summary: '保留了核心 UI 重构与测试记录。',
    });
    expect(turns[3]?.timeline).toMatchObject({
      type: 'compaction',
      autoCompacted: false,
    });
  });
});
