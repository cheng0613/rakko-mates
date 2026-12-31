import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { startAppHostingServer } from '@rakko/service-app-hosting/server';
import { startKnowledgeMemoryServer } from '@rakko/service-knowledge-memory/server';
import { startOrcaCoordinatorServer } from '@rakko/service-orca-coordinator/server';
import { createStandaloneBridge } from './bridge.js';
import { standaloneModule as appHostingEntry } from './modules/app-hosting.js';
import { standaloneModule as knowledgeEntry } from './modules/knowledge.js';
import { standaloneModule as orcaEntry } from './modules/orca.js';
import { StandaloneShell } from './shell.js';
import { STANDALONE_MODULES, resolveStandaloneModuleId } from './standalone.config.js';

describe('apps/standalone-shell (UX-08 / SVC-05 / SVC-08)', () => {
  it('resolves module descriptors and declares strict isolation markers', () => {
    expect(resolveStandaloneModuleId('orca')).toBe('orca');
    expect(resolveStandaloneModuleId('app-hosting')).toBe('app-hosting');
    expect(resolveStandaloneModuleId('knowledge')).toBe('knowledge');
    expect(resolveStandaloneModuleId('unknown-mod')).toBe('orca');

    expect(STANDALONE_MODULES.orca.forbiddenForeignMarkers).toContain('ui-app-hosting');
    expect(STANDALONE_MODULES.orca.forbiddenForeignMarkers).toContain('ui-knowledge');
    expect(STANDALONE_MODULES['app-hosting'].forbiddenForeignMarkers).toContain('ui-orca');
    expect(STANDALONE_MODULES.knowledge.forbiddenForeignMarkers).toContain('ui-orca');
  });

  it('implements HostShellBridge navigation, theme, sidebar, inbox, and rpcExecutor', async () => {
    const navigated: string[] = [];
    const themes: string[] = [];
    const sidebars: Array<string | null> = [];
    const rpcCalls: Array<{ method: string; params: unknown; idempotencyKey?: string }> = [];

    const bridge = createStandaloneBridge({
      defaultService: 'orca-coordinator',
      initialTheme: 'light',
      onNavigate: (p) => navigated.push(p),
      onThemeChange: (t) => themes.push(t),
      onSidebarChange: (tab) => sidebars.push(tab),
      rpcExecutor: async <T,>(method: string, params?: unknown, idempotencyKey?: string) => {
        rpcCalls.push({ method, params, ...(idempotencyKey ? { idempotencyKey } : {}) });
        return { echoed: method } as T;
      },
    });

    expect(bridge.getTheme()).toBe('light');
    bridge.setTheme('dark');
    expect(bridge.getTheme()).toBe('dark');
    bridge.navigate('/orca');
    bridge.openRightSidebar('inspector');
    bridge.closeRightSidebar();
    expect(bridge.getAttentionInbox()).toEqual([]);

    const unsub = bridge.subscribeSession('ses_1', 0, () => {});
    expect(typeof unsub).toBe('function');
    unsub();

    const res = await bridge.rpcCall<{ echoed: string }>('orca-coordinator.listTeams', { includeEnded: false }, 'idem_1');
    expect(res.echoed).toBe('orca-coordinator.listTeams');
    expect(navigated).toEqual(['/orca']);
    expect(themes).toEqual(['dark']);
    expect(sidebars).toEqual(['inspector', null]);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]?.idempotencyKey).toBe('idem_1');
  });

  it('renders all 3 standalone modules via React SSR with zero apps/web dependency (UX-08)', () => {
    for (const entry of [orcaEntry, appHostingEntry, knowledgeEntry]) {
      const html = renderToStaticMarkup(
        createElement(StandaloneShell, {
          entry,
          serviceBaseUrl: 'http://127.0.0.1:3756',
          initialConnected: false,
        }),
      );
      expect(html).toContain(`data-standalone-module="${entry.moduleId}"`);
      expect(html).toContain(entry.manifest.moduleId);
    }
  });

  it('connects standalone bridge over real HTTP-RPC to extracted orca-coordinator server (SVC-05 / SVC-08)', async () => {
    const server = await startOrcaCoordinatorServer({
      port: 0,
      internalSecret: 'standalone-orca-secret',
    });
    try {
      const healthResp = await fetch(`${server.baseUrl}/healthz`);
      expect(healthResp.status).toBe(200);
      const health = (await healthResp.json()) as { ok: boolean; service: string };
      expect(health.ok).toBe(true);
      expect(health.service).toBe('orca-coordinator');

      const bridge = createStandaloneBridge({
        defaultService: 'orca-coordinator',
        serviceBaseUrl: server.baseUrl,
        internalSecret: 'standalone-orca-secret',
      });

      const created = await bridge.rpcCall<{ team: { id: string; title: string } }>('orca-coordinator.startTeam', {
        leadSessionId: 'ses_standalone_01',
        title: 'Standalone Orca Smoke',
        workingDir: '.',
      });
      expect(created.team.title).toBe('Standalone Orca Smoke');

      const teams = await bridge.rpcCall<Array<{ id: string; title: string }>>('listTeams', {});
      expect(teams.some((t) => t.id === created.team.id)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('verifies extracted app-hosting and knowledge-memory standalone servers respond on /healthz & HTTP-RPC', async () => {
    const appServer = await startAppHostingServer({
      port: 0,
      internalSecret: 'standalone-app-secret',
    });
    const kmServer = await startKnowledgeMemoryServer({
      port: 0,
      internalSecret: 'standalone-km-secret',
    });
    try {
      const [appHealth, kmHealth] = await Promise.all([
        fetch(`${appServer.baseUrl}/healthz`).then((r) => r.json() as Promise<{ ok: boolean; service: string }>),
        fetch(`${kmServer.baseUrl}/healthz`).then((r) => r.json() as Promise<{ ok: boolean; service: string }>),
      ]);
      expect(appHealth).toMatchObject({ ok: true, service: 'app-hosting' });
      expect(kmHealth).toMatchObject({ ok: true, service: 'knowledge-memory' });

      const appBridge = createStandaloneBridge({
        defaultService: 'app-hosting',
        serviceBaseUrl: appServer.baseUrl,
        internalSecret: 'standalone-app-secret',
      });
      const apps = await appBridge.rpcCall<unknown[]>('app-hosting.listApps', {});
      expect(Array.isArray(apps)).toBe(true);

      const kmBridge = createStandaloneBridge({
        defaultService: 'knowledge-memory',
        serviceBaseUrl: kmServer.baseUrl,
        internalSecret: 'standalone-km-secret',
      });
      const vaults = await kmBridge.rpcCall<unknown[]>('knowledge-memory.vaultList', {});
      expect(Array.isArray(vaults)).toBe(true);
    } finally {
      await appServer.close();
      await kmServer.close();
    }
  });
});
