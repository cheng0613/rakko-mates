import type { SessionWorkLedger } from '@rakko/contracts';
import type { SessionEventRecord } from './db/repository.js';

const MAX_FILES = 30;
const MAX_COMMANDS = 20;
const MAX_CONCLUSIONS = 10;

const FILE_TOOLS = new Set([
  'write',
  'edit',
  'read',
  'create_file',
  'write_file',
  'edit_file',
  'read_file',
  'patch',
  'apply_patch',
  'delete_file',
]);
const CMD_TOOLS = new Set(['bash', 'shell', 'exec', 'run_command', 'terminal']);

function pushUniqueCapped(target: string[], item: string, max: number): void {
  const clean = item.trim();
  if (!clean) return;
  const idx = target.indexOf(clean);
  if (idx >= 0) target.splice(idx, 1);
  target.push(clean);
  if (target.length > max) {
    target.splice(0, target.length - max);
  }
}

function extractFilePathFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'filePath', 'targetPath', 'filename', 'file']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 180);
  }
  return undefined;
}

function extractCommandFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'commandLine', 'script']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return val.replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  }
  return undefined;
}

function extractConclusionSnippet(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .filter((l) => l.length >= 6 && !l.startsWith('```'));
  if (lines.length === 0) return undefined;
  const first = lines[0]!;
  return first.length > 160 ? `${first.slice(0, 160)}…` : first;
}

/**
 * Deterministically extracts/merges a structured Work Ledger from session events (A3-01).
 * Pure zero-IO function so unit tests & compaction hooks stay 100% reproducible.
 */
export function buildWorkLedger(
  sessionId: string,
  events: readonly SessionEventRecord[],
  opts?: {
    existing?: SessionWorkLedger;
    compactedIncrement?: number;
    compactedSeq?: number;
  },
): SessionWorkLedger {
  const filesTouched = [...(opts?.existing?.filesTouched ?? [])];
  const commandsRun = [...(opts?.existing?.commandsRun ?? [])];
  const conclusions = [...(opts?.existing?.conclusions ?? [])];

  for (const ev of events) {
    const d = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.topic === 'tool.call.started') {
      const toolName = String(d.toolName ?? '').toLowerCase();
      if (FILE_TOOLS.has(toolName)) {
        const fp = extractFilePathFromInput(d.input);
        if (fp) pushUniqueCapped(filesTouched, fp, MAX_FILES);
      } else if (CMD_TOOLS.has(toolName)) {
        const cmd = extractCommandFromInput(d.input);
        if (cmd) pushUniqueCapped(commandsRun, cmd, MAX_COMMANDS);
      }
    } else if (ev.topic === 'session.event.appended' && d.role === 'assistant' && typeof d.text === 'string') {
      const summary = extractConclusionSnippet(d.text);
      if (summary) pushUniqueCapped(conclusions, summary, MAX_CONCLUSIONS);
    }
  }

  const prevCompacted = opts?.existing?.compactedCount ?? 0;
  const prevCompactedSeq = opts?.existing?.lastCompactedSeq ?? 0;
  return {
    sessionId,
    filesTouched,
    commandsRun,
    conclusions,
    compactedCount: prevCompacted + (opts?.compactedIncrement ?? 0),
    lastCompactedSeq: opts?.compactedSeq ?? prevCompactedSeq,
    updatedAtMs: Date.now(),
  };
}

export function renderWorkLedgerAppendix(ledger: SessionWorkLedger | undefined): string | undefined {
  if (!ledger) return undefined;
  if (
    ledger.filesTouched.length === 0 &&
    ledger.commandsRun.length === 0 &&
    ledger.conclusions.length === 0
  ) {
    return undefined;
  }
  const lines: string[] = [
    `[Rakko Work Ledger (compactions: ${ledger.compactedCount})]`,
  ];
  if (ledger.filesTouched.length > 0) {
    lines.push(`- Files touched: ${ledger.filesTouched.slice(-15).join(', ')}`);
  }
  if (ledger.commandsRun.length > 0) {
    lines.push(`- Recent commands: ${ledger.commandsRun.slice(-8).join(' | ')}`);
  }
  if (ledger.conclusions.length > 0) {
    lines.push('- Key progress:');
    for (const c of ledger.conclusions.slice(-6)) {
      lines.push(`  - ${c}`);
    }
  }
  return lines.join('\n');
}

export function buildAutoCompactInstructions(ledger: SessionWorkLedger): string {
  const parts = [
    'Preserve concrete engineering state in the compacted summary: exact file paths modified, commands executed with outcomes, architectural decisions, and pending next steps.',
  ];
  const rendered = renderWorkLedgerAppendix(ledger);
  if (rendered) {
    parts.push(rendered);
  }
  return parts.join('\n\n');
}

/** Concise transcript recap injected once after rewinding so rebuilt native Pi session preserves pre-rewind context. */
export function buildRewindContextPreface(
  events: readonly SessionEventRecord[],
  ledger?: SessionWorkLedger,
): string | undefined {
  const lines: string[] = [];
  for (const ev of events) {
    if (ev.topic !== 'session.event.appended') continue;
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const role = String(d.role ?? '');
    const text = typeof d.text === 'string' ? d.text.trim() : '';
    if ((role === 'user' || role === 'assistant') && text) {
      lines.push(`[${role}]: ${text.length > 320 ? `${text.slice(0, 320)}…` : text}`);
    }
  }
  const recent = lines.slice(-12);
  const ledgerText = renderWorkLedgerAppendix(ledger);
  if (recent.length === 0 && !ledgerText) return undefined;
  const sections: string[] = [
    '[Rakko Rewind Notice] The user rewound this conversation to an earlier checkpoint. Continue accurately from the state below and discard anything that happened after this checkpoint.',
  ];
  if (ledgerText) sections.push(ledgerText);
  if (recent.length > 0) {
    sections.push(`[Preserved Conversation Transcript]\n${recent.join('\n')}`);
  }
  return sections.join('\n\n');
}
