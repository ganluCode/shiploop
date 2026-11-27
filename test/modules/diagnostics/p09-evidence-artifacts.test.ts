import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { verifyEvidenceArtifacts } from '../../helpers/p09-1/evidence-artifacts.ts';
import { assessStoredLoggingScenario, loggingScenarios } from '../../helpers/p09-1/logging-evidence.ts';

it('checks each required observation against a bounded, contained, hashed artifact', () => {
  const root = mkdtempSync(join(tmpdir(), 'p09-evidence-'));
  try {
    const body = '{"head":"abc"}\n';
    writeFileSync(join(root, 'git.json'), body);
    const ref = { observation: 'git', path: 'git.json', sha256: createHash('sha256').update(body).digest('hex') };
    expect(verifyEvidenceArtifacts(root, ['git'], [ref], ['private-sentinel'])).toEqual([]);
    expect(verifyEvidenceArtifacts(root, ['git', 'sqlite'], [ref], [])).toContain('missing:sqlite');
    writeFileSync(join(root, 'git.json'), 'changed');
    expect(verifyEvidenceArtifacts(root, ['git'], [ref], [])).toContain('digest:git');
    expect(verifyEvidenceArtifacts(root, ['git'], [{ ...ref, path: '../outside' }], [])).toContain('path:git');
    symlinkSync(join(root, 'git.json'), join(root, 'link.json'));
    expect(verifyEvidenceArtifacts(root, ['git'], [{ ...ref, path: 'link.json' }], [])).toContain('path:git');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('does not mark a claimed scenario complete if its supporting artifacts are absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'p09-evidence-'));
  try {
    const identity = { commit: 'a'.repeat(40), node: 'v22.19.0' };
    const evidence = { identity, scenario: 'normal-query', outcome: 'passed',
      observations: [...loggingScenarios[0].observations],
      cleanup: { processesStopped: true, resourcesRemoved: true, exitObserved: true } };
    expect(assessStoredLoggingScenario(evidence, identity, 'normal-query', root, [], [])).toBe('inconclusive');
    expect(assessStoredLoggingScenario(null, identity, 'normal-query', root, [], [])).toBe('not_run');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects secret-bearing, empty, duplicate and missing artifacts', () => {
  const root = mkdtempSync(join(tmpdir(), 'p09-evidence-'));
  try {
    const body = 'private-sentinel';
    writeFileSync(join(root, 'log.txt'), body);
    const ref = { observation: 'debug', path: 'log.txt', sha256: createHash('sha256').update(body).digest('hex') };
    expect(verifyEvidenceArtifacts(root, ['debug'], [ref], [body])).toContain('sensitive:debug');
    expect(verifyEvidenceArtifacts(root, ['debug'], [ref, ref], [])).toContain('duplicate:debug');
    expect(verifyEvidenceArtifacts(root, ['debug'], [{ ...ref, path: 'missing' }], [])).toContain('missing_file:debug');
    writeFileSync(join(root, 'log.txt'), '');
    expect(verifyEvidenceArtifacts(root, ['debug'], [ref], [])).toContain('empty:debug');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
