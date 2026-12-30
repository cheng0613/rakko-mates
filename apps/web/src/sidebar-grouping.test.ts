import { describe, expect, it } from 'vitest';
import { filterStandaloneSessions, sessionMatchesProject } from './sidebar-grouping.js';

describe('sidebar session/project grouping', () => {
  const projA = { id: 'prj_a', rootPath: 'C:\\repo\\alpha' };
  const projB = { id: 'prj_b', rootPath: '/workspace/beta/' };

  it('matches sessions explicitly linked by projectId or strictly within project rootPath', () => {
    expect(sessionMatchesProject({ id: 's1', projectId: 'prj_a', workingDir: '.' }, projA)).toBe(true);
    expect(sessionMatchesProject({ id: 's2', projectId: 'prj_b', workingDir: 'C:\\repo\\alpha' }, projA)).toBe(false);
    expect(sessionMatchesProject({ id: 's3', workingDir: 'C:/repo/alpha/sub' }, projA)).toBe(true);
    // Must not falsely match sibling directory with shared string prefix
    expect(sessionMatchesProject({ id: 's4', workingDir: 'C:/repo/alpha2' }, projA)).toBe(false);
    expect(sessionMatchesProject({ id: 's5', workingDir: '/workspace/beta' }, projB)).toBe(true);
  });

  it('keeps project sessions out of the standalone 会话 list and excludes project_control', () => {
    const sessions = [
      { id: 's_standalone', workingDir: '.', sessionKind: 'chat' },
      { id: 's_proj_by_id', projectId: 'prj_a', workingDir: 'C:\\repo\\alpha', sessionKind: 'chat' },
      { id: 's_proj_by_dir', workingDir: '/workspace/beta/src', sessionKind: 'chat' },
      { id: 's_proj_ctrl', projectId: 'prj_a', workingDir: 'C:\\repo\\alpha', sessionKind: 'project_control' },
    ];
    const standalone = filterStandaloneSessions(sessions, [projA, projB]);
    expect(standalone.map((s) => s.id)).toEqual(['s_standalone']);
  });
});
