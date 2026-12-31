import { useCallback, useState } from 'react';
import { KnowledgeHubView, UI_KNOWLEDGE_MANIFEST } from '@rakko/ui-knowledge';
import '@rakko/ui-knowledge/styles.css';
import type { HostShellBridge } from '@rakko/ui-host-sdk';

function StandaloneKnowledgeModule({ bridge, connected }: { bridge: HostShellBridge; connected: boolean }) {
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const invokeKmRpc = useCallback(
    <T = unknown>(method: string, params?: unknown) => bridge.rpcCall<T>(`knowledge-memory.${method}`, params),
    [bridge],
  );

  return (
    <KnowledgeHubView
      connected={connected}
      projects={[]}
      activeProjectId={activeProjectId}
      onSelectProject={setActiveProjectId}
      invokeKmRpc={invokeKmRpc}
    />
  );
}

export const standaloneModule = {
  moduleId: 'knowledge' as const,
  title: 'Rakko Knowledge · 独立知识总书房',
  serviceName: 'knowledge-memory' as const,
  defaultServicePort: 3753,
  manifest: UI_KNOWLEDGE_MANIFEST,
  Component: StandaloneKnowledgeModule,
};
