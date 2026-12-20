import { describe, expect, it } from 'vitest';
import { validateCommitMessage } from './check-commit-msg.mjs';

describe('check-commit-msg validator', () => {
  it('accepts valid Conventional Commits with module scopes and trailers', () => {
    const validMessages = [
      'feat(session-runtime): implement PiAdapter strict LF RPC framing\n\nTask: M1-05\nTests: RT-01',
      'fix(runtime-pi): avoid broken Windows NTFS junctions via hoisted linker',
      'docs(adr): add ADR-0001 managed Pi runtime versioning',
      'feat(contracts,session-runtime): expose managed Pi runtime types',
      'feat(contracts)!: rename sendTurn payload\n\nBREAKING CHANGE: replace prompt with message',
      'chore(repo): initialize M0 monorepo skeleton',
      'Merge pull request #12 from rakko/feat-m0',
      'Revert "feat(ui-orca): add split view"',
    ];

    for (const msg of validMessages) {
      const res = validateCommitMessage(msg);
      expect(res.ok, `Expected valid: ${msg} -> ${res.errors.join('; ')}`).toBe(true);
    }
  });

  it('rejects invalid types, unknown scopes, generic subjects, missing blank line, and secrets', () => {
    expect(validateCommitMessage('added new feature').ok).toBe(false);
    expect(validateCommitMessage('feature(contracts): add schema').ok).toBe(false);
    expect(validateCommitMessage('feat(unknown-mod): add something').ok).toBe(false);
    expect(validateCommitMessage('feat(contracts): update').ok).toBe(false);
    expect(validateCommitMessage('feat(contracts): add schema.').ok).toBe(false);
    expect(validateCommitMessage('feat(contracts): add schema\nBody without blank line').ok).toBe(false);
    expect(validateCommitMessage('feat(contracts)!: breaking without footer').ok).toBe(false);
    expect(
      validateCommitMessage('chore(repo): test sk-1234567890abcdefghijklmno leak').ok,
    ).toBe(false);
  });
});
