#!/usr/bin/env node
/**
 * Configures local Git repository to use .githooks, .gitmessage, and LF line endings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function main() {
  const gitDir = path.join(REPO_ROOT, '.git');
  if (!fs.existsSync(gitDir)) {
    console.log(
      '[hooks:install] No .git directory found yet. Run "git init" first, then re-run "pnpm hooks:install".',
    );
    return;
  }

  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: REPO_ROOT, stdio: 'inherit' });
  execFileSync('git', ['config', 'commit.template', '.gitmessage'], { cwd: REPO_ROOT, stdio: 'inherit' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: REPO_ROOT, stdio: 'inherit' });

  // Ensure POSIX executable bit on Unix/macOS
  if (process.platform !== 'win32') {
    for (const hook of ['commit-msg', 'pre-commit']) {
      const p = path.join(REPO_ROOT, '.githooks', hook);
      if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
    }
  }

  console.log('[hooks:install] Configured git core.hooksPath=.githooks, commit.template=.gitmessage, core.autocrlf=false.');
}

main();
