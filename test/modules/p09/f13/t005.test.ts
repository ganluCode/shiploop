import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createP09Run, saveP09Check, verifyP09Run, type P09Identity } from '../../../../scripts/acceptance/p09-evidence.js';

it('F-002 封套保存 Git 分支与 worktree 登记事实', () => {
  const root = mkdtempSync(join(tmpdir(), 'p09-f13-t005-'));
  try {
    const hash = 'a'.repeat(64);
    const identity: P09Identity = { runId: 'fixture', commit: 'b'.repeat(40), tree: 'c'.repeat(40), sourceDirty: false, inputDigest: hash, lockDigest: hash, scopeDigest: hash, platform: 'darwin', arch: 'arm64', nodeVersion: '22.19.0', npmVersion: '10.9.3', nodeExecutableDigest: hash, npmExecutableDigest: hash, harness: null };
    const output = join(root, 'output.json');
    writeFileSync(output, '{"result":"ok"}');
    createP09Run(root, identity);
    const git = { category: 'git' as const, source: 'git' as const, head: identity.commit, tree: identity.tree, worktree: 'registered', branch: 'fixture-branch' };
    expect(() => saveP09Check(root, identity, { checkId: 'fixture', argvDigest: hash, startedAt: '2026-11-27T00:00:00.000Z', endedAt: '2026-11-27T00:00:00.000Z', durationMs: 0, exitCode: 0, signal: null, timedOut: false, assertions: [{ id: 'branch', passed: true }], facts: [git] }, output)).not.toThrow();
    const envelope = JSON.parse(readFileSync(join(root, identity.runId, 'fixture.json'), 'utf8'));
    expect(envelope.check.facts).toEqual([git]);
    expect(() => verifyP09Run(root, identity, ['fixture'], ['git'])).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
