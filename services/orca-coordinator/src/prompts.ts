import {
  ORCA_LEAD_TOOL_NAMES,
  ORCA_WORKER_TOOL_NAMES,
  type OrcaReportRecord,
  type OrcaTeamRecord,
  type OrcaWorkerRecord,
} from '@rakko/contracts';

/** Standard Lead -> Worker message envelope (Spec 01 §4.1). */
export function formatLeadToWorkerEnvelope(input: {
  dispatchEpoch: number;
  message: string;
  queueNote?: string | null;
}): string {
  const parts = [`[From Orca Lead | dispatch_epoch=${input.dispatchEpoch}]`, input.message.trim()];
  if (input.queueNote) {
    parts.push('', input.queueNote);
  }
  return parts.join('\n');
}

/** Standard Worker -> Lead report envelope (Spec 01 §4.1). */
export function formatWorkerToLeadEnvelope(input: {
  report: OrcaReportRecord;
  worktreeBranch?: string;
  diffStat?: { files: number; dirty: boolean };
  maxInlineChars?: number;
}): string {
  const maxChars = input.maxInlineChars ?? 4000;
  const header = `[From Orca Worker ${input.report.workerRole} (label: ${input.report.workerLabel}) | worker_id=${input.report.workerId} | dispatch_epoch=${input.report.dispatchEpoch} | status=${input.report.statusHint} | report_id=${input.report.id}]`;
  const truncated = input.report.content.length > maxChars;
  const body = truncated
    ? `${input.report.content.slice(0, maxChars)}\n... (truncated; call read_report(reportId="${input.report.id}", offset=${maxChars}) for full text)`
    : input.report.content;
  const lines = [header, body];
  if (input.report.artifacts.length > 0) {
    lines.push(`[Artifacts: ${input.report.artifacts.join(', ')}]`);
  }
  if (input.worktreeBranch) {
    const diffDesc = input.diffStat
      ? input.diffStat.dirty
        ? `${input.diffStat.files} changed files`
        : 'clean'
      : 'active';
    lines.push(`[Worktree Diff: branch=${input.worktreeBranch} (${diffDesc})]`);
  }
  return lines.join('\n');
}

/** Standard host fallback envelope when a Worker finishes a turn without calling send_to_lead (CT-04). */
export function formatHostFallbackReportEnvelope(input: {
  workerRole: string;
  workerLabel: string;
  workerId: string;
  dispatchEpoch: number;
  capturedTail: string;
}): string {
  const tail = input.capturedTail.trim() || '(no assistant output captured)';
  return [
    `[Host Fallback Report from Orca Worker ${input.workerRole} (${input.workerLabel}) | worker_id=${input.workerId} | dispatch_epoch=${input.dispatchEpoch}]`,
    'Worker finished its turn without calling send_to_lead. Captured tail output:',
    tail,
  ].join('\n');
}

/** Standard Human Intervention Notice injected into Lead context (CT-09). */
export function formatHumanInterventionNotice(input: {
  workerLabel: string;
  workerId: string;
  actorUserId: string;
  atMs: number;
  message: string;
}): string {
  const timeStr = new Date(input.atMs).toISOString().slice(11, 19);
  return [
    `[Human Intervention Notice | worker=${input.workerLabel} (${input.workerId})]`,
    `User (${input.actorUserId}) directly sent an instruction to ${input.workerLabel} at ${timeStr} UTC:`,
    JSON.stringify(input.message),
  ].join('\n');
}

/** Lead system prompt appendix aligned 1:1 with ORCA_LEAD_TOOL_NAMES (CT-02). */
export function buildOrcaLeadSystemPrompt(team: OrcaTeamRecord, workers: OrcaWorkerRecord[]): string {
  const roster =
    workers.length > 0
      ? workers
          .map(
            (w) =>
              `- ${w.label} (id=${w.id}, role=${w.role}, status=${w.status}, harness=${w.harness}/${w.modelGroup}${w.worktreeBranch ? `, branch=${w.worktreeBranch}` : ''})`,
          )
          .join('\n')
      : '- (no workers yet; call create_workers to spawn parallel Pi/multi-harness workers)';

  return [
    `[Rakko Orca Collaboration — Lead Mode | team_id=${team.id} | title=${team.title}]`,
    `Available Orca Lead tools: ${ORCA_LEAD_TOOL_NAMES.join(', ')}.`,
    'Active Workers:',
    roster,
    'Lead Rules:',
    '1. Never poll list_workers in a loop waiting for workers. After dispatching via create_workers(initial_task) or send_to_worker (optionally calling wait_for_batch), end your turn; the host wakes you automatically with batched reports.',
    '2. Creating a worker without initial_task does not start work; verify dispatched=true or queued=true.',
    '3. Use interrupt_worker to atomically reserve a next instruction and stop a worker turn cleanly; use hold_queued_message / release_queue_hold to pause/resume a single queued item; use move_queued_message(position=0) if steer_fallback_reason occurs.',
    '4. Respect any [Human Intervention Notice] — never silently override direct user instructions given to a worker.',
    '5. When ending or archiving workers with uncommitted code, specify explicit diffDisposition ("merge" | "keep_branch" | "discard").',
  ].join('\n');
}

/** Worker system prompt appendix aligned 1:1 with ORCA_WORKER_TOOL_NAMES (CT-02). */
export function buildOrcaWorkerSystemPrompt(team: OrcaTeamRecord, worker: OrcaWorkerRecord): string {
  return [
    `[Rakko Orca Collaboration — Worker Mode | team_id=${team.id} | worker_id=${worker.id} | role=${worker.role} | label=${worker.label}]`,
    `Available Orca Worker tools: ${ORCA_WORKER_TOOL_NAMES.join(', ')}.`,
    `Working directory: ${worker.workingDir}${worker.worktreeBranch ? ` (isolated branch: ${worker.worktreeBranch})` : ''}.`,
    'Worker Rules:',
    '1. When you finish an assignment or hit a blocker, ALWAYS call send_to_lead(message, statusHint?, artifacts?) to report concisely to your Lead.',
    '2. Long-term memory (memory_write / memory_delete / memory_consolidate) is strictly read-only for Workers (returns MEMORY_WRITE_FORBIDDEN_FOR_WORKER). Report durable findings to your Lead instead.',
    '3. Do not run git push or merge into main unless explicitly instructed; leave clean diffs in your assigned worktree for review.',
    '4. Never attempt to spawn nested Orca teams.',
  ].join('\n');
}
