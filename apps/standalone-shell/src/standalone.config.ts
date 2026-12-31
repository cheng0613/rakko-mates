import type { ComponentType } from 'react';
import type { ServiceName } from '@rakko/contracts';
import type { HostShellBridge, ModuleUiManifest } from '@rakko/ui-host-sdk';

export type StandaloneModuleId = 'orca' | 'app-hosting' | 'knowledge';

export interface StandaloneModuleEntry {
  readonly moduleId: StandaloneModuleId;
  readonly title: string;
  readonly serviceName: ServiceName;
  readonly defaultServicePort: number;
  readonly manifest: ModuleUiManifest;
  readonly Component: ComponentType<{ bridge: HostShellBridge; connected: boolean }>;
}

export interface StandaloneModuleDescriptor {
  readonly id: StandaloneModuleId;
  readonly title: string;
  readonly uiPackage: string;
  readonly serviceName: ServiceName;
  readonly servicePackage: string;
  readonly defaultServicePort: number;
  readonly manifestModuleId: string;
  readonly forbiddenForeignMarkers: readonly string[];
}

export const STANDALONE_MODULES: Record<StandaloneModuleId, StandaloneModuleDescriptor> = {
  orca: {
    id: 'orca',
    title: 'Rakko Orca · 独立协同台',
    uiPackage: '@rakko/ui-orca',
    serviceName: 'orca-coordinator',
    servicePackage: '@rakko/service-orca-coordinator',
    defaultServicePort: 3756,
    manifestModuleId: 'ui-orca',
    forbiddenForeignMarkers: ['ui-app-hosting', 'ui-knowledge', 'ui-workflow', 'ui-settings-team'],
  },
  'app-hosting': {
    id: 'app-hosting',
    title: 'Rakko App Hosting · 独立托管台',
    uiPackage: '@rakko/ui-app-hosting',
    serviceName: 'app-hosting',
    servicePackage: '@rakko/service-app-hosting',
    defaultServicePort: 3758,
    manifestModuleId: 'ui-app-hosting',
    forbiddenForeignMarkers: ['ui-orca', 'ui-knowledge', 'ui-workflow', 'ui-settings-team'],
  },
  knowledge: {
    id: 'knowledge',
    title: 'Rakko Knowledge · 独立知识总书房',
    uiPackage: '@rakko/ui-knowledge',
    serviceName: 'knowledge-memory',
    servicePackage: '@rakko/service-knowledge-memory',
    defaultServicePort: 3753,
    manifestModuleId: 'ui-knowledge',
    forbiddenForeignMarkers: ['ui-orca', 'ui-app-hosting', 'ui-workflow', 'ui-settings-team'],
  },
};

export function resolveStandaloneModuleId(raw?: string): StandaloneModuleId {
  const normalized = (raw ?? 'orca').trim().toLowerCase();
  if (normalized === 'app-hosting' || normalized === 'knowledge' || normalized === 'orca') {
    return normalized;
  }
  return 'orca';
}
