#!/usr/bin/env node
/**
 * Git Commit Message Validator (Conventional Commits for rakko-mates)
 * Spec: docs/contributing/git-commit-conventions.md
 *
 * Usage:
 *   node scripts/check-commit-msg.mjs <commit-msg-file>
 *   node scripts/check-commit-msg.mjs --msg "feat(contracts): add ServicePort"
 *   node scripts/check-commit-msg.mjs --range HEAD~5..HEAD
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ALLOWED_TYPES = new Set([
  'feat',
  'fix',
  'docs',
  'refactor',
  'test',
  'chore',
  'perf',
  'ci',
  'revert',
]);

export const ALLOWED_SCOPES = new Set([
  // Shared packages
  'contracts',
  'service-kit',
  'state-machines',
  'design-system',
  'ui-host-sdk',
  'app-sdk',
  // 9 autonomous services
  'identity-team',
  'model-gateway',
  'knowledge-memory',
  'workspace-node',
  'cua-sandbox',
  'session-runtime',
  'orca-coordinator',
  'workflow-orchestrator',
  'app-hosting',
  // 7 autonomous UI packages
  'ui-session',
  'ui-orca',
  'ui-workflow',
  'ui-cua',
  'ui-app-hosting',
  'ui-knowledge',
  'ui-settings-team',
  // App shells
  'solo-daemon',
  'api-gateway',
  'node-agent',
  'web',
  'desktop',
  'standalone-shell',
  // Engineering, runtimes & docs
  'runtime-pi',
  'runtimes',
  'arch',
  'deps',
  'docs',
  'adr',
  'repo',
]);

const HEADER_RE = /^([a-z]+)(?:\(([a-z0-9,-]+)\))?(!)?: (.+)$/;
const GENERIC_SUBJECT_RE = /^(?:update|updates|fix|fix bug|wip|misc|temp|test|changes?|修改代码|更新|修复)$/i;
const SECRET_LEAK_RE = /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/;
const SKIP_HEADER_RE = /^(?:Merge (?:branch|pull request|remote-tracking branch)|Revert "|fixup! |squash! |Initial commit$)/;

function stripCommentsAndScissor(raw) {
  const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if (line.startsWith('# ------------------------ >8 ------------------------')) {
      break;
    }
    if (line.startsWith('#')) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

export function validateCommitMessage(rawMessage) {
  const cleaned = stripCommentsAndScissor(rawMessage);
  const errors = [];

  if (!cleaned) {
    return { ok: false, errors: ['Commit message is empty.'] };
  }

  if (SECRET_LEAK_RE.test(cleaned)) {
    errors.push('Commit message appears to contain a raw API key or token (sk- / ghp_ / AIza).');
  }

  const lines = cleaned.split('\n');
  const header = (lines[0] ?? '').trim();

  if (SKIP_HEADER_RE.test(header)) {
    return { ok: errors.length === 0, skipped: true, errors };
  }

  const match = HEADER_RE.exec(header);
  if (!match) {
    errors.push(
      `Header does not match "<type>(<scope>): <subject>": "${header}"`,
    );
    return { ok: false, errors };
  }

  const [, type, rawScope, breakingBang, subject] = match;

  if (!ALLOWED_TYPES.has(type)) {
    errors.push(
      `Invalid commit type "${type}". Allowed: ${[...ALLOWED_TYPES].join(', ')}`,
    );
  }

  if (rawScope) {
    const scopes = rawScope.split(',').filter(Boolean);
    if (scopes.length > 2) {
      errors.push(`Too many scopes (${scopes.length}); use at most 2 comma-separated scopes or "repo".`);
    }
    for (const s of scopes) {
      if (!ALLOWED_SCOPES.has(s)) {
        errors.push(`Unknown scope "${s}". See docs/contributing/git-commit-conventions.md for allowed scopes.`);
      }
    }
  }

  if (subject.length < 3) {
    errors.push(`Subject is too short (${subject.length} chars; minimum 3).`);
  }
  if (subject.length > 72) {
    errors.push(`Subject is too long (${subject.length} chars; maximum 72).`);
  }
  if (/[.。]$/.test(subject)) {
    errors.push('Subject must not end with a trailing period ("." or "。").');
  }
  if (GENERIC_SUBJECT_RE.test(subject.trim())) {
    errors.push(`Subject "${subject}" is too generic; describe the concrete change.`);
  }

  if (lines.length > 1 && lines[1].trim() !== '') {
    errors.push('Second line must be blank to separate header from body/trailers.');
  }

  if (breakingBang && !cleaned.includes('BREAKING CHANGE:')) {
    errors.push('Breaking header ("!") requires a "BREAKING CHANGE: <migration note>" footer.');
  }

  return { ok: errors.length === 0, errors };
}

function printFailure(label, errors) {
  console.error(`\n[check:commit] FAILED (${label}):`);
  for (const e of errors) console.error(`  - ${e}`);
  console.error('\nExpected format: <type>(<scope>): <subject>');
  console.error('Example:');
  console.error('  feat(session-runtime): implement PiAdapter strict LF RPC framing\n');
  console.error('  Task: M1-05');
  console.error('  Tests: RT-01');
  console.error('\nFull guide: docs/contributing/git-commit-conventions.md\n');
}

function main() {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  if (argv.length === 0) {
    console.error('Usage: node scripts/check-commit-msg.mjs <file> | --msg "<message>" | --range <base..head>');
    process.exit(1);
  }

  if (argv[0] === '--msg') {
    const msg = argv.slice(1).join(' ');
    const res = validateCommitMessage(msg);
    if (!res.ok) {
      printFailure('--msg', res.errors);
      process.exit(1);
    }
    console.log(`[check:commit] OK — valid commit message.`);
    return;
  }

  if (argv[0] === '--range') {
    const range = argv[1];
    if (!range) {
      console.error('[check:commit] Missing range argument, e.g. --range origin/main..HEAD');
      process.exit(1);
    }
    const rawLog = execFileSync('git', ['log', '--format=%H%x1f%B%x1e', range], { encoding: 'utf8' });
    const records = rawLog.split('\x1e').map((s) => s.trim()).filter(Boolean);
    let failed = 0;
    for (const rec of records) {
      const [sha, body] = rec.split('\x1f');
      const res = validateCommitMessage(body ?? '');
      if (!res.ok) {
        failed += 1;
        printFailure(sha.slice(0, 8), res.errors);
      }
    }
    if (failed > 0) process.exit(1);
    console.log(`[check:commit] OK — validated ${records.length} commit(s) in range ${range}.`);
    return;
  }

  const msgFile = path.resolve(argv[0]);
  if (!fs.existsSync(msgFile)) {
    console.error(`[check:commit] Commit message file not found: ${msgFile}`);
    process.exit(1);
  }
  const raw = fs.readFileSync(msgFile, 'utf8');
  const res = validateCommitMessage(raw);
  if (!res.ok) {
    printFailure(path.basename(msgFile), res.errors);
    process.exit(1);
  }
  console.log('[check:commit] OK — commit message follows rakko-mates conventions.');
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
