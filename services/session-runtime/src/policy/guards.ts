import crypto from 'node:crypto';
import path from 'node:path';
import type { PermissionMode } from '@rakko/contracts';

export type PermissionVerdict =
  | { decision: 'allow'; audit: boolean }
  | { decision: 'deny'; reason: string; riskLevel: 'high' | 'critical' }
  | { decision: 'require_approval'; reason: string; riskLevel: 'high' | 'critical' };

const READ_ONLY_TOOLS = new Set([
  'read',
  'read_file',
  'grep',
  'glob',
  'find',
  'ls',
  'list_files',
  'search',
  'update_steps',
  'todo_write',
  'todowrite',
]);
const ALWAYS_READ_ONLY_TOOL_RE =
  /^(?:read|read_file|grep|glob|find|ls|list_files|search|update_steps|todo_write|todowrite|memory_search|memory_read|wiki_list|wiki_read|wiki_search|wiki_history|wiki_diff|wiki_lint|wiki_neighbors|project_context_locate|project_context_list|ask_user_question_async|rakko_kb_|rakko_asset_list|rakko_asset_get|rakko_context_|cua_observe|cua_assert|cua_wait|cua_close|cua_request_human_takeover)/i;
const EXPLICIT_MUTATING_TOOL_RE =
  /^(?:write|write_file|edit|edit_file|apply_patch|patch|delete|delete_file|remove|rename|move|mkdir|create_file|multi_edit|replace_file_content|notebook_edit)/i;
const SHELL_TOOL_RE = /^(?:bash|shell|run_command|exec|terminal|sh|pwsh|powershell)$/i;
const READ_ONLY_SHELL_CMD_RE =
  /^\s*(?:pwd|ls|dir|git\s+(?:status|log|diff|branch|show|rev-parse|remote|tag|worktree\s+list)\b|cat|type|head|tail|wc|rg|grep|findstr|which|where|node\s+-v|pnpm\s+-v|npm\s+-v|python\s+--version)\b/i;
const SHELL_MUTATION_OPERATOR_RE = /(?:>>?|\|\s*tee\b|&&|\|\||;|`|\$\(|\b(?:rm|del|mv|cp|mkdir|rmdir|touch|chmod|chown|sed\s+-i|Set-Content|Out-File|Add-Content|Remove-Item|Move-Item|Copy-Item|New-Item)\b)/i;

/** Determines whether a tool call may modify files/repo state and should trigger on-demand worktree materialization. */
export function isWorkspaceMutatingToolCall(toolName: string, input: unknown): boolean {
  const name = toolName.trim();
  if (!name) return false;
  if (ALWAYS_READ_ONLY_TOOL_RE.test(name)) return false;
  if (EXPLICIT_MUTATING_TOOL_RE.test(name)) return true;
  if (SHELL_TOOL_RE.test(name)) {
    const cmdText =
      input && typeof input === 'object' && typeof (input as { command?: unknown }).command === 'string'
        ? (input as { command: string }).command.trim()
        : '';
    if (!cmdText) return true;
    if (READ_ONLY_SHELL_CMD_RE.test(cmdText) && !SHELL_MUTATION_OPERATOR_RE.test(cmdText)) {
      return false;
    }
    return true;
  }
  return false;
}
const SENSITIVE_PATH_RE =
  /(?:^|[\\/\s"'`])(?:\.ssh|\.aws|\.kube|\.gnupg|\.env(?:\.[^\\/\s"'`]+)?|master\.key(?:\.dpapi)?|local_access_token|solo\.sqlite|\/etc\/(?:passwd|shadow|sudoers)|id_rsa|id_ed25519)(?:$|[\\/\s"'`])/i;
const EXTERNAL_WRITE_CMD_RE =
  /\b(?:git\s+push(?:\s+--force|\s+-f)?|git\s+reset\s+--hard|gh\s+pr\s+(?:create|merge)|rm\s+-[a-z]*r[a-z]*f|remove-item\b[^\n]*-recurse|del\s+\/[sfq]|format\s+[a-z]:|mkfs\b|dd\s+if=|chmod\s+777|shutdown\b|drop\s+table|truncate\s+table)\b|(?:curl|wget|irm|invoke-webrequest)\b[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b/i;
const SHELL_TRAVERSAL_RE = /(?:^|[\s"'`])(?:\.\.[\\/]){2,}|(?:^|[\s"'`])~[\\/]\.(?:ssh|aws|kube|config)|%(?:USERPROFILE|APPDATA|LOCALAPPDATA)%/i;
const SHELL_ABS_WRITE_RE = /(?:>>?|\b(?:Set-Content|Out-File|Add-Content|tee)\b)\s+["']?(?:[A-Za-z]:[\\/]|\/(?:etc|usr|var|root|home)\/)/i;

function isInsideWorkingDir(workingDir: string, targetPath: string, containerWorkspaceDir?: string): boolean {
  if (containerWorkspaceDir) {
    const cRoot = path.posix.resolve(containerWorkspaceDir);
    const normTarget = targetPath.replaceAll('\\', '/');
    const resolved = normTarget.startsWith('/') ? path.posix.resolve(normTarget) : path.posix.resolve(cRoot, normTarget);
    const cRel = path.posix.relative(cRoot, resolved);
    if (cRel === '' || (!cRel.startsWith('..') && !path.posix.isAbsolute(cRel))) {
      return true;
    }
    return false;
  }
  const rel = path.relative(path.resolve(workingDir), path.resolve(workingDir, targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extractCandidatePaths(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const rec = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['path', 'filePath', 'file', 'target', 'cwd', 'directory']) {
    if (typeof rec[key] === 'string' && rec[key].trim()) out.push(rec[key].trim());
  }
  return out;
}

/** 3-tier tool permission, sandbox boundary & sensitive-path policy evaluator (RT-06). */
export function evaluateToolPermission(opts: {
  permissionMode: PermissionMode;
  workingDir: string;
  toolName: string;
  input: unknown;
  sessionAllowedTools?: ReadonlySet<string>;
  isIsolatedSandbox?: boolean;
  containerWorkspaceDir?: string;
}): PermissionVerdict {
  const { permissionMode, workingDir, toolName, input, sessionAllowedTools, isIsolatedSandbox, containerWorkspaceDir } = opts;
  const paths = extractCandidatePaths(input);
  const cmdText =
    input && typeof input === 'object' && typeof (input as { command?: unknown }).command === 'string'
      ? (input as { command: string }).command
      : '';

  // 1. Sensitive credential paths are hard-protected across ALL permission tiers (never bypassed by session allowlist).
  for (const p of paths) {
    if (SENSITIVE_PATH_RE.test(p)) {
      if (permissionMode === 'read-only') {
        return { decision: 'deny', reason: `Sensitive path "${p}" blocked in read-only mode`, riskLevel: 'critical' };
      }
      return {
        decision: 'require_approval',
        reason: `Accessing sensitive credential path "${p}" requires explicit human approval`,
        riskLevel: 'critical',
      };
    }
  }
  if (cmdText && (SENSITIVE_PATH_RE.test(cmdText) || SHELL_TRAVERSAL_RE.test(cmdText))) {
    return permissionMode === 'read-only'
      ? { decision: 'deny', reason: 'Command references sensitive or out-of-scope credential path in read-only mode', riskLevel: 'critical' }
      : { decision: 'require_approval', reason: 'Command references sensitive or parent-traversal path', riskLevel: 'critical' };
  }

  // 2. read-only mode blocks all write/execution tools
  if (permissionMode === 'read-only') {
    if (READ_ONLY_TOOLS.has(toolName.toLowerCase())) {
      return { decision: 'allow', audit: false };
    }
    return { decision: 'deny', reason: `Tool "${toolName}" denied in read-only mode`, riskLevel: 'high' };
  }

  // 3. full-access allows non-sensitive operations with audit log
  if (permissionMode === 'full-access') {
    return { decision: 'allow', audit: true };
  }

  // 4. workspace-write: allow inside workingDir, require approval outside or on external/destructive writes
  const sessionAllow = sessionAllowedTools?.has(toolName.toLowerCase()) ?? false;
  for (const p of paths) {
    if (!isInsideWorkingDir(workingDir, p, containerWorkspaceDir)) {
      if (sessionAllow) return { decision: 'allow', audit: true };
      return {
        decision: 'require_approval',
        reason: `Path "${p}" escapes workspace boundary "${containerWorkspaceDir ?? workingDir}"`,
        riskLevel: 'high',
      };
    }
  }
  if (cmdText && (EXTERNAL_WRITE_CMD_RE.test(cmdText) || SHELL_ABS_WRITE_RE.test(cmdText))) {
    return {
      decision: 'require_approval',
      reason: isIsolatedSandbox
        ? `External/cross-sandbox command "${cmdText.slice(0, 80)}" crosses sandbox boundary and requires approval`
        : `External or destructive command "${cmdText.slice(0, 80)}" requires approval`,
      riskLevel: 'high',
    };
  }
  return { decision: 'allow', audit: Boolean(isIsolatedSandbox && cmdText) };
}

/** Deterministic tool call loop breaker: trips on 4 consecutive identical structured errors (RT-07). */
export class ToolLoopGuard {
  private readonly threshold: number;
  private lastFingerprint: string | null = null;
  private consecutiveCount = 0;

  constructor(threshold = 4) {
    this.threshold = threshold;
  }

  record(toolName: string, input: unknown, ok: boolean, errorCode?: string): { tripped: boolean; count: number } {
    if (ok || !errorCode) {
      this.lastFingerprint = null;
      this.consecutiveCount = 0;
      return { tripped: false, count: 0 };
    }
    const fingerprint = `${toolName}|${errorCode}|${JSON.stringify(input ?? null)}`;
    if (fingerprint === this.lastFingerprint) {
      this.consecutiveCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.consecutiveCount = 1;
    }
    return { tripped: this.consecutiveCount >= this.threshold, count: this.consecutiveCount };
  }
}

/**
 * Prompt Cache stability builder (RT-09):
 * Static prefix is byte-identical across turns (zero timestamps/randomness);
 * dynamic daily context lives in user preface with YYYY-MM-DD granularity.
 */
export function buildStableSystemPrefix(parts: {
  baseInstructions: string;
  teammatePrompt?: string;
  toolContract?: string;
}): { text: string; sha256: string } {
  const sections = [parts.baseInstructions.trim()];
  if (parts.teammatePrompt?.trim()) sections.push(parts.teammatePrompt.trim());
  if (parts.toolContract?.trim()) sections.push(parts.toolContract.trim());
  const text = sections.join('\n\n');
  const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  return { text, sha256 };
}

export function buildDynamicUserPreface(opts: {
  dateUtc?: Date;
  worktreeBranch?: string;
  queueNote?: string;
}): string {
  const day = (opts.dateUtc ?? new Date()).toISOString().slice(0, 10);
  const lines = [`[Context Date: ${day}]`];
  if (opts.worktreeBranch) lines.push(`[Worktree Branch: ${opts.worktreeBranch}]`);
  if (opts.queueNote) lines.push(opts.queueNote);
  return lines.join('\n');
}
