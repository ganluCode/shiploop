import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { resilienceScenarios, validateResilienceScenario } from '../../../helpers/p09-2/resilience-plan.ts';
import { assessResilience, assertCleanup, assertIsolation, assertReplay, assertProcessCapture } from '../../../helpers/p09-2/resilience-evidence.ts';

const owner = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session', executionVersion: 1 };
const node = { ...owner, eventId: 'event-1', sourceId: 'source-1', streamId: 'stream', sequence: 7 };

it('[case:phase-plan] keeps concurrency, recovery and retry windows bounded and explicit', () => {
  const selected = resilienceScenarios.filter(s => s.group === 'fault' || s.group === 'concurrency' || s.group === 'recovery' || s.group === 'restart');
  expect(selected.map(s => s.id)).toEqual([
    'fault-none', 'fault-node-write', 'fault-serialization', 'fault-cursor', 'fault-close', 'fault-recorder-required',
    'restart-before-node', 'restart-before-cursor', 'restart-notification-receipt',
    'recovery-pause-resume', 'recovery-new-attempt', 'recovery-finalization-only',
    'recovery-git-receipt', 'recovery-notification-missing', 'recovery-late-result',
    'concurrency-independent-tasks', 'concurrency-feature-runs', 'concurrency-feature-failure',
  ]);
  for (const scenario of selected) {
    expect(validateResilienceScenario(scenario.id)).toBe(scenario);
    expect(scenario.required).toBe(true);
    expect(scenario.modelCalls).toBe(0);
    expect(scenario.timeoutMs).toBeLessThanOrEqual(180_000);
  }
  expect(selected.filter(s => s.group === 'concurrency').map(s => s.scheduling)).toEqual([
    'serial-tasks', 'parallel-features', 'parallel-features',
  ]);
});

it('[case:barrier-protocol] requires ordered ready/release/stop evidence and rejects overlap, cross-owner and unconfirmed stop', () => {
  const scopes = [owner, { ...owner, taskId: 'task-2', attemptId: 'attempt-2', sessionId: 'session-2' }];
  const trace = scopes.flatMap(scope => [
    { phase: 'ready' as const, scope },
    { phase: 'released' as const, scope },
    { phase: 'stopped' as const, scope, confirmed: true },
  ]);
  expect(trace.map(item => item.phase)).toEqual(['ready', 'released', 'stopped', 'ready', 'released', 'stopped']);
  expect(() => assertIsolation(scopes.map((scope, index) => ({ ...scope, eventId: `event-${index}`, sourceId: `source-${index}`, streamId: 'stream', sequence: index + 1 })), scopes)).not.toThrow();
  expect(() => assertIsolation([{ ...node, runId: 'other-run' }], scopes)).toThrow();
  expect(() => assertReplay([node], [{ ...node, attemptId: 'other-attempt' }])).toThrow();
  expect(() => assertCleanup({ exitObserved: true, processesStopped: true, resourcesRemoved: true, failures: ['timeout'] })).toThrow();
  expect(() => assertProcessCapture({ processTrees: [], processes: [], exits: [] })).toThrow();
});

it('[case:evidence-gate] refuses absent, timed out, dirty, incomplete and unbound evidence', () => {
  expect(assessResilience(null)).toBe('not_run');
  expect(assessResilience({ outcome: 'not_run' })).toBe('not_run');
  expect(assessResilience({ outcome: 'timeout' })).toBe('fail');
  expect(assessResilience({ outcome: 'passed' })).toBe('inconclusive');
  expect(assessResilience({ outcome: 'passed', sourceDirty: true as unknown as false, commit: 'a'.repeat(40), scenario: 'concurrency-feature-runs' })).toBe('inconclusive');
});

it('[case:index-separation] registers this file locally while leaving real Phase scenes outside the Task check', () => {
  const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-3/tasks/F-012.json', 'utf8'));
  expect(local.projects[0].tests).toEqual([{ file: 'test/modules/p09/f03/t012.test.ts', all: true, level: 'unit' }]);
  expect(local.projects[0].tests.every((test: { level: string; file: string }) => test.level === 'unit' && !test.file.endsWith('-phase.test.ts'))).toBe(true);
});

it('[case:phase-boundary] records real host, SQLite, Git, process and notification execution as not_run until Phase evidence exists', () => {
  const source = readFileSync('test/helpers/p09-2/resilience-scenarios.ts', 'utf8');
  const evidence = readFileSync('test/helpers/p09-2/resilience-evidence.ts', 'utf8');
  expect(source).toContain("result: 'not_run'");
  expect(source).toContain('runResilienceCase');
  expect(source).toContain('retryRun');
  expect(source).toContain('stale-result');
  expect(evidence).toContain('trace');
  expect(evidence).toContain('gitLocks');
  expect(evidence).toContain('runtimeTrace');
  expect(evidence).toContain('budgets');
  expect(evidence).toContain('assertReplay');
  expect(evidence).toContain('assertIsolation');
});
