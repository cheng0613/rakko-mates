import { describe, expect, it } from 'vitest';
import {
  buildProjectOnboardingEventData,
  buildSubtaskContextEventData,
  formatWorktreePolicyLabel,
} from './ProjectQuickPanels.js';

describe('ProjectQuickPanels onboarding event builders', () => {
  it('formats worktree policies consistently in Chinese', () => {
    expect(formatWorktreePolicyLabel('on_demand')).toBe('按需隔离');
    expect(formatWorktreePolicyLabel('eager')).toBe('始终新建');
    expect(formatWorktreePolicyLabel('direct')).toBe('直写主目录');
    expect(formatWorktreePolicyLabel(undefined)).toBe('按需隔离');
  });

  it('builds a zero-token project onboarding event with real wiki, flow, and git metadata', () => {
    const ev = buildProjectOnboardingEventData({
      projectName: '电商结算中心',
      rootPath: 'C:/Users/chiaki/Desktop/Project/billing-center',
      isGit: true,
      branch: 'main',
      worktreePolicy: 'on_demand',
      wikiPages: [{ path: 'wiki/index.md' }, { path: 'wiki/schema.md' }, { path: 'wiki/log.md' }],
      projectFlows: [],
      teammateCount: 4,
    });

    expect(ev.role).toBe('assistant');
    expect(ev.text).toContain('电商结算中心');
    expect(ev.text).toContain('wiki/index.md');
    expect(ev.onboardingCard).toEqual({
      variant: 'project_onboarding',
      projectName: '电商结算中心',
      rootPath: 'C:/Users/chiaki/Desktop/Project/billing-center',
      isGit: true,
      branch: 'main',
      worktreePolicyLabel: '按需隔离',
      wikiPageCount: 3,
      wikiPagesPreview: ['wiki/index.md', 'wiki/schema.md', 'wiki/log.md'],
      flowCount: 0,
      teammateCount: 4,
    });
  });

  it('builds a compact 1-line subtask inherited context event for existing projects', () => {
    const ev = buildSubtaskContextEventData({
      projectName: '电商结算中心',
      rootPath: 'C:/Users/chiaki/Desktop/Project/billing-center',
      isGit: true,
      branch: 'develop',
      worktreePolicy: 'eager',
      wikiPages: [{ path: 'wiki/index.md' }, { path: 'raw/prd.md' }],
      projectFlows: [{ name: '研发交付流', slug: 'delivery-sop' }],
    });

    expect(ev.role).toBe('assistant');
    expect(ev.onboardingCard.variant).toBe('subtask_context');
    expect(ev.onboardingCard.wikiPageCount).toBe(2);
    expect(ev.onboardingCard.flowCount).toBe(1);
    expect(ev.onboardingCard.worktreePolicyLabel).toBe('始终新建');
    expect(ev.text).toContain('已继承项目「电商结算中心」上下文');
  });
});
