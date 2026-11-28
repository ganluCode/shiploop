import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runScenarios, validateRunScenario } from '../../helpers/p09-2/run-scenario-config.ts';

it('defines all six required isolated scenarios and both debug settings without model or external notification calls', () => {
  expect(runScenarios.map(s => s.id)).toEqual(['push-enabled', 'push-disabled', 'no-change', 'preflight-rejected', 'verification-failed', 'manual-gate']);
  for (const s of runScenarios) {
    expect(validateRunScenario(s.id)).toEqual(s);
    expect(s.taskIds).toEqual(['run-chain-a', 'run-chain-b']);
    expect(s.debugModes).toEqual([false, true]);
    expect(s.modelCalls).toBe(0);
    expect(s.notificationChannel).toBe('local-results');
  }
  expect(() => validateRunScenario('other')).toThrow();
});

it('registers six Phase-only entrypoints separately from the Task-local checks', () => {
  const phase = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/f010-phase-integration.json', 'utf8'));
  const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-2/tasks/F-010.json', 'utf8'));
  expect(phase.projects[0].tests.map((t: { file: string }) => t.file).sort()).toEqual(
    runScenarios.map(s => `test/modules/diagnostics/p09-2-run-${s.id}-phase.test.ts`).sort());
  for (const s of runScenarios) {
    const file = `test/modules/diagnostics/p09-2-run-${s.id}-phase.test.ts`;
    expect(readFileSync(file, 'utf8')).toContain(`runRunScenario('${s.id}'`);
    expect(phase.projects[0].tests).toContainEqual({ file, all: true, level: 'integration' });
  }
  expect(local.projects[0].tests.every((t: { file: string }) => !t.file.endsWith('-phase.test.ts'))).toBe(true);
});
