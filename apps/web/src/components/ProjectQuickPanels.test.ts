import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProjectAssetRecord, WikiPageRecord } from '@rakko/contracts';
import {
  DocumentDetailView,
  KnowledgeHubView,
  ProjectKnowledgeRail,
  ProjectKnowledgeWorkbench,
} from '@rakko/ui-knowledge';
import { SettingsView } from '@rakko/ui-settings-team';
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

  it('renders @rakko/ui-knowledge Hub, Workbench, DocumentDetailView (read/edit/raw), and Rail without throwing', () => {
    const now = 1_767_139_200_000;
    const samplePage: WikiPageRecord = {
      id: 'wik_1',
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      path: 'wiki/concepts/arch.md',
      title: '结算状态机架构',
      summary: '四态状态机与幂等补偿',
      content: '# 结算状态机架构\n\n- 关联 [[entities/ledger.md]]\n',
      links: ['entities/ledger.md'],
      sourceAssetUris: ['asset://prj_1/ast_1'],
      tags: ['arch'],
      version: 2,
      updatedBy: 'usr_1',
      createdAtMs: now,
      updatedAtMs: now,
    };
    const sampleRaw: ProjectAssetRecord = {
      id: 'ast_1',
      uri: 'asset://prj_1/ast_1',
      workspaceId: 'ws_1',
      projectId: 'prj_1',
      name: 'diff-sample.csv',
      kind: 'document',
      mimeType: 'text/csv',
      sizeBytes: 128,
      sha256: 'abc',
      textIndexed: true,
      tags: [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    const noopRpc = async <T,>(): Promise<T> => [] as unknown as T;

    const readHtml = renderToStaticMarkup(
      createElement(DocumentDetailView, {
        vaultTitle: '订单结算中台',
        storageOriginLabel: '本机',
        canBackHistory: false,
        page: samplePage,
        asset: null,
        assetContent: null,
        assetCompiled: false,
        allPages: [samplePage],
        workflows: [],
        neighborhood: null,
        neighborsResult: null,
        revisions: [],
        activeDiff: null,
        initialTab: 'read',
        onBack: () => {},
        onNavigateWikiPath: () => {},
        onNavigateAssetUri: () => {},
        onSaveWiki: async () => {},
        onDeleteWiki: async () => {},
        onIngestAsset: async () => {},
        onLoadDiff: async () => {},
        onRevertVersion: async () => {},
      }),
    );
    expect(readHtml).toContain('结算状态机架构');
    expect(readHtml).toContain('entities/ledger.md');

    const editHtml = renderToStaticMarkup(
      createElement(DocumentDetailView, {
        vaultTitle: '订单结算中台',
        storageOriginLabel: '本机',
        canBackHistory: false,
        page: samplePage,
        asset: null,
        assetContent: null,
        assetCompiled: false,
        allPages: [samplePage],
        workflows: [],
        neighborhood: null,
        neighborsResult: null,
        revisions: [],
        activeDiff: null,
        initialTab: 'edit',
        onBack: () => {},
        onNavigateWikiPath: () => {},
        onNavigateAssetUri: () => {},
        onSaveWiki: async () => {},
        onDeleteWiki: async () => {},
        onIngestAsset: async () => {},
        onLoadDiff: async () => {},
        onRevertVersion: async () => {},
      }),
    );
    expect(editHtml).toContain('CodeMirror 6');
    expect(editHtml).toContain('保存为 v3');

    const rawHtml = renderToStaticMarkup(
      createElement(DocumentDetailView, {
        vaultTitle: '订单结算中台',
        storageOriginLabel: '本机',
        canBackHistory: false,
        page: null,
        asset: sampleRaw,
        assetContent: { asset: sampleRaw, textContent: 'order_id,diff\nORD-1,0\n' },
        assetCompiled: false,
        allPages: [samplePage],
        workflows: [],
        neighborhood: null,
        neighborsResult: null,
        revisions: [],
        activeDiff: null,
        onBack: () => {},
        onNavigateWikiPath: () => {},
        onNavigateAssetUri: () => {},
        onSaveWiki: async () => {},
        onDeleteWiki: async () => {},
        onIngestAsset: async () => {},
        onLoadDiff: async () => {},
        onRevertVersion: async () => {},
      }),
    );
    expect(rawHtml).toContain('CSV 表格预览');
    expect(rawHtml).toContain('ORD-1');

    const wbHtml = renderToStaticMarkup(
      createElement(ProjectKnowledgeWorkbench, {
        connected: false,
        projectId: 'prj_1',
        projectName: '订单结算中台',
        invokeKmRpc: noopRpc,
      }),
    );
    expect(wbHtml).toContain('订单结算中台');

    const hubHtml = renderToStaticMarkup(
      createElement(KnowledgeHubView, {
        connected: false,
        projects: [{ id: 'prj_1', name: '订单结算中台', rootPath: '/tmp/billing' }],
        activeProjectId: 'prj_1',
        onSelectProject: () => {},
        invokeKmRpc: noopRpc,
      }),
    );
    expect(hubHtml).toContain('待编译收集箱');

    const railHtml = renderToStaticMarkup(
      createElement(ProjectKnowledgeRail, {
        connected: false,
        projectId: 'prj_1',
        projectName: '订单结算中台',
        pages: [samplePage],
        invokeKmRpc: noopRpc,
        onPagesChanged: () => {},
        onExpandFull: () => {},
        onNotify: () => {},
      }),
    );
    expect(railHtml).toContain('本轮生效上下文');
  });

  it('renders @rakko/ui-settings-team SettingsView across general, providers, and storage sections without throwing', () => {
    const noopRpc = async <T,>(): Promise<T> => [] as unknown as T;
    const baseProps = {
      connected: false,
      providers: [],
      routes: [],
      onBack: () => {},
      onRefreshProviders: async () => {},
      invokeRpc: noopRpc,
      showToast: () => {},
    };
    const generalHtml = renderToStaticMarkup(createElement(SettingsView, { ...baseProps, initialSection: 'general' }));
    expect(generalHtml).toContain('通用');
    const providersHtml = renderToStaticMarkup(
      createElement(SettingsView, { ...baseProps, initialSection: 'providers' }),
    );
    expect(providersHtml).toContain('模型供应商');
    const storageHtml = renderToStaticMarkup(createElement(SettingsView, { ...baseProps, initialSection: 'storage' }));
    expect(storageHtml).toContain('存储空间');
  });
});
