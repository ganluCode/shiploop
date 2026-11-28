import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { assessRunScenario, type ScenarioEvidence } from '../../helpers/p09-2/scenario-evidence.ts';

it('preserves not_run and requires distinct untampered artifacts bound to the tested identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'p09-evidence-contract-'));
  try {
    const artifacts = ['sqlite', 'git', 'host', 'cli'].map(name => {
      const body = JSON.stringify({ schemaVersion: 1, commit: 'a'.repeat(40), scenario: 'push-enabled', debug: false,
        runId: 'run-a', observation: name, value: { observation: name } }) + '\n';
      writeFileSync(join(root, `${name}.json`), body);
      return { observation: name, path: `${name}.json`, sha256: createHash('sha256').update(body).digest('hex') };
    });
    const expected = { commit: 'a'.repeat(40), scenario: 'push-enabled' as const, debug: false };
    const evidence: ScenarioEvidence = { ...expected, outcome: 'passed', sourceDirty: false,
      cleanup: { processesStopped: true, exitObserved: true, resourcesRemoved: true }, artifacts };
    expect(assessRunScenario(null, expected, root)).toBe('not_run');
    expect(assessRunScenario({ ...evidence, outcome: 'not_run' }, expected, root)).toBe('not_run');
    expect(assessRunScenario(evidence, expected, root)).toBe('complete');
    expect(assessRunScenario({ ...evidence, commit: 'b'.repeat(40) }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, sourceDirty: true }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, debug: true }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, cleanup: { ...evidence.cleanup, exitObserved: false } }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, artifacts: artifacts.slice(1) }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, artifacts: [null as never] }, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, artifacts: [...artifacts.slice(0, 3), { ...artifacts[0], observation: 'cli' }] }, expected, root)).toBe('inconclusive');
    writeFileSync(join(root, 'git.json'), 'tampered');
    expect(assessRunScenario(evidence, expected, root)).toBe('inconclusive');
    expect(assessRunScenario({ ...evidence, outcome: 'fail' }, expected, root)).toBe('fail');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('registers the real failure scenario only in the separate Phase index', () => {
  const phase = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/f010-phase-integration.json', 'utf8'));
  const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/tasks/F-010.json', 'utf8'));
  const file = 'test/modules/diagnostics/p09-2-run-verification-failed-phase.test.ts';
  expect(phase.task_id).toBe('F-010');
  expect(phase.projects[0].tests).toContainEqual({ file, all: true, level: 'integration' });
  expect(readFileSync(file, 'utf8')).toContain("runRunScenario('verification-failed'");
  expect(local.projects[0].tests.some((entry: { file: string }) => entry.file === file)).toBe(false);
});
