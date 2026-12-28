import type { RuntimeKind } from '@rakko/contracts';

export interface HandoverEventSnippet {
  seq: number;
  topic: string;
  data: unknown;
}

export interface HandoverLayer2Summary {
  completedMilestones: string[];
  keyDecisions: string[];
  knownPitfalls: string[];
  pendingWork: string[];
}

export interface HandoverSnapshot {
  fromHarness: RuntimeKind;
  toHarness: RuntimeKind;
  atSeq: number;
  layer1: {
    goal: string;
    workingDir: string;
    worktreeBranch?: string;
    recentEvents: HandoverEventSnippet[];
  };
  layer2?: HandoverLayer2Summary;
  layer2Degraded: boolean;
  renderedContextPrompt: string;
}

/**
 * Dual-layer cross-harness Handover builder (RT-08).
 * Layer 1 is 100% deterministic; optional Layer 2 summary silently degrades to pure L1 on failure.
 */
export async function buildHandoverSnapshot(opts: {
  fromHarness: RuntimeKind;
  toHarness: RuntimeKind;
  atSeq: number;
  goal: string;
  workingDir: string;
  worktreeBranch?: string;
  events: readonly HandoverEventSnippet[];
  recentLimit?: number;
  summarizeLayer2?: (olderEvents: readonly HandoverEventSnippet[]) => Promise<HandoverLayer2Summary>;
}): Promise<HandoverSnapshot> {
  const recentLimit = opts.recentLimit ?? 6;
  const recentEvents = opts.events.slice(-recentLimit);
  const olderEvents = opts.events.slice(0, Math.max(0, opts.events.length - recentLimit));

  let layer2: HandoverLayer2Summary | undefined;
  let layer2Degraded = false;
  if (olderEvents.length > 0 && opts.summarizeLayer2) {
    try {
      layer2 = await opts.summarizeLayer2(olderEvents);
    } catch {
      layer2Degraded = true;
    }
  }

  const lines = [
    `[Rakko Cross-Harness Handover: ${opts.fromHarness} -> ${opts.toHarness} @ seq ${opts.atSeq}]`,
    `Goal: ${opts.goal}`,
    `WorkingDir: ${opts.workingDir}`,
    ...(opts.worktreeBranch ? [`WorktreeBranch: ${opts.worktreeBranch}`] : []),
  ];
  if (layer2) {
    lines.push(`Summary Milestones: ${layer2.completedMilestones.join('; ')}`);
    lines.push(`Pending Work: ${layer2.pendingWork.join('; ')}`);
  }
  lines.push(`Recent Events (${recentEvents.length}):`);
  for (const ev of recentEvents) {
    lines.push(`- #${ev.seq} [${ev.topic}] ${JSON.stringify(ev.data).slice(0, 240)}`);
  }

  return {
    fromHarness: opts.fromHarness,
    toHarness: opts.toHarness,
    atSeq: opts.atSeq,
    layer1: {
      goal: opts.goal,
      workingDir: opts.workingDir,
      ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
      recentEvents,
    },
    ...(layer2 ? { layer2 } : {}),
    layer2Degraded,
    renderedContextPrompt: lines.join('\n'),
  };
}
