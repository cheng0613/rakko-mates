import { useCallback, useEffect, useState } from 'react';
import type { OrcaSavedTeamRecord, OrcaTeamRecord, OrcaWorkerRecord } from '@rakko/contracts';
import { OrcaSplitView, UI_ORCA_MANIFEST } from '@rakko/ui-orca';
import type { HostShellBridge } from '@rakko/ui-host-sdk';

function StandaloneOrcaModule({ bridge, connected }: { bridge: HostShellBridge; connected: boolean }) {
  const [team, setTeam] = useState<OrcaTeamRecord | null>(null);
  const [workers, setWorkers] = useState<OrcaWorkerRecord[]>([]);
  const [savedTeams, setSavedTeams] = useState<OrcaSavedTeamRecord[]>([]);

  const invokeOrcaRpc = useCallback(
    <T = unknown>(method: string, params?: unknown) => bridge.rpcCall<T>(`orca-coordinator.${method}`, params),
    [bridge],
  );

  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      const [teams, saved] = await Promise.all([
        invokeOrcaRpc<OrcaTeamRecord[]>('listTeams', {}),
        invokeOrcaRpc<OrcaSavedTeamRecord[]>('listSavedTeams', {}),
      ]);
      const active = teams.find((t) => t.status === 'active') ?? teams[0] ?? null;
      setTeam(active);
      setSavedTeams(saved);
      if (active) {
        const list = await invokeOrcaRpc<OrcaWorkerRecord[]>('listWorkers', { teamId: active.id });
        setWorkers(list);
      } else {
        setWorkers([]);
      }
    } catch {
      // Standalone boot tolerates offline backend cleanly
    }
  }, [connected, invokeOrcaRpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <OrcaSplitView
      connected={connected}
      leadSessionId={team?.leadSessionId ?? 'ses_standalone_lead'}
      workingDir="."
      team={team}
      workers={workers}
      savedTeams={savedTeams}
      invokeOrcaRpc={invokeOrcaRpc}
      subscribeSession={(sid, afterSeq, onEv) => bridge.subscribeSession(sid, afterSeq, onEv)}
      onTeamChanged={() => void refresh()}
    />
  );
}

export const standaloneModule = {
  moduleId: 'orca' as const,
  title: 'Rakko Orca · 独立协同台',
  serviceName: 'orca-coordinator' as const,
  defaultServicePort: 3756,
  manifest: UI_ORCA_MANIFEST,
  Component: StandaloneOrcaModule,
};
