import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { assertSuccessfulWork, assertRecorderBlocked, assertSameBusiness } from '../../helpers/p09-1/logging-assertions.ts';
import { fixtureLimits, loggingFaults, phaseGroups, sentinels, validateFixtureConfig } from '../../helpers/p09-1/scenario-config.ts';
import { projectionFault } from '../../helpers/p09-1/projection-fault.ts';
import { loggingFailureResult, MissingLoggingEvidenceError } from '../../helpers/p09-1/evidence-result.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { BusinessSnapshot } from '../../helpers/p09-1/logging-fixture.ts';

function successful(): BusinessSnapshot {
  return {
    tasks: [{ id: 'task-a', feature_id: 'feature-a', status: 'passed' }],
    runs: [{ id: 'run-a', feature_id: 'feature-a', status: 'succeeded' }],
    attempts: [{ id: 'attempt-a', run_id: 'run-a', task_id: 'task-a', session_id: 'session-a', status: 'succeeded',
      usage_summary: JSON.stringify({ inputTokens: 11, outputTokens: 3, costMicros: null }) }],
    sessions: [{ id: 'session-a', status: 'stopped', recording_watermark: 4 }],
    leases: [], slots: [], workspaces: [],
    gitOperations: [{ run_id: 'run-a', operation_type: 'task_commit', status: 'succeeded', actual_commit: 'a'.repeat(40), expected_head: 'b'.repeat(40) }],
    repositories: [{ path: 'feature-a', head: 'a'.repeat(40), tree: 'c'.repeat(40), status: '', commits: 1,
      resultDigest: createHash('sha256').update(sentinels.code + '\n').digest('hex') }],
  };
}

it('observes controlled serialization/redaction faults at the real safe projection boundary', () => {
  for (const kind of ['serialization', 'redaction'] as const) {
    const drops: string[] = [], records: unknown[] = [];
    const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } }, onDrop: code => drops.push(code) });
    const fault = projectionFault(kind);
    expect(() => logger.log('info', 'fixture.fault', fault.fields)).not.toThrow();
    expect(fault.observed()).toBe(true);
    expect(drops).toEqual(['log_projection_failed']);
    expect(records).toEqual([]);
  }
});

it('rejects success claims without actual Task, Session, commit, worktree, usage or occupancy facts', () => {
  expect(() => assertSuccessfulWork(successful(), 'run-a', 'task-a')).not.toThrow();
  for (const mutate of [
    (s: BusinessSnapshot) => { s.tasks[0].status = 'running'; },
    (s: BusinessSnapshot) => { s.sessions[0].recording_watermark = null; },
    (s: BusinessSnapshot) => { s.gitOperations = []; },
    (s: BusinessSnapshot) => { s.repositories[0].resultDigest = null; },
    (s: BusinessSnapshot) => { s.repositories[0].status = ' M result.txt'; },
    (s: BusinessSnapshot) => { s.attempts[0].usage_summary = '{}'; },
    (s: BusinessSnapshot) => { s.leases = [{ state: 'held' }]; },
    (s: BusinessSnapshot) => { s.slots = [{ state: 'quarantined' }]; },
  ]) {
    const s = successful(); mutate(s);
    expect(() => assertSuccessfulWork(s, 'run-a', 'task-a')).toThrow();
  }
});

it('compares actual business facts and refuses to treat required Recorder failure as auxiliary', () => {
  const baseline = assertSuccessfulWork(successful(), 'run-a', 'task-a');
  expect(() => assertSameBusiness(baseline, { ...baseline, tree: 'different' })).toThrow();
  expect(() => assertRecorderBlocked(successful(), 'run-a', 'task-a')).toThrow();
  const failed = successful(); failed.tasks[0].status = 'failed'; failed.runs[0].status = 'failed';
  failed.attempts[0].status = 'failed'; failed.gitOperations = []; failed.repositories[0].commits = 0;
  expect(() => assertRecorderBlocked(failed, 'run-a', 'task-a')).not.toThrow();
  failed.gitOperations = successful().gitOperations;
  expect(() => assertRecorderBlocked(failed, 'run-a', 'task-a')).toThrow();
});

it('keeps missing real effects or stopping evidence inconclusive and timeouts failed', () => {
  expect(loggingFailureResult(new Error('work_timeout'))).toBe('fail');
  expect(loggingFailureResult(new Error('business_mismatch'))).toBe('fail');
  expect(loggingFailureResult(new Error('cli_exit_unconfirmed'))).toBe('inconclusive');
  expect(loggingFailureResult(new MissingLoggingEvidenceError('snapshot'))).toBe('inconclusive');
  const missing = successful(); missing.gitOperations = [];
  try { assertSuccessfulWork(missing, 'run-a', 'task-a'); throw new Error('unexpected_success'); }
  catch (error) { expect(loggingFailureResult(error)).toBe('inconclusive'); }
});

it('registers every real Phase group separately from Task-local checks and bounds fixture waits', () => {
  const phase = JSON.parse(readFileSync('test/index/phases/P09/features/P09-1/phase-integration.json', 'utf8'));
  expect(phase.projects[0].tests.map((entry: { file: string }) => entry.file).sort()).toEqual(
    phaseGroups.map(group => `test/modules/diagnostics/p09-logging-${group}-phase.test.ts`).sort());
  for (const entry of phase.projects[0].tests) {
    expect(entry.level).toBe('integration');
    expect(readFileSync(entry.file, 'utf8')).toContain('runLoggingPhaseGroup');
  }
  const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-1/tasks/F-007.json', 'utf8'));
  expect(local.projects[0].tests.some((entry: { file: string }) => entry.file.endsWith('-phase.test.ts'))).toBe(false);
  expect(loggingFaults).toEqual(['none', 'write', 'serialization', 'redaction', 'rotation', 'close', 'recorder-required']);
  const valid = { commit: 'a'.repeat(40), node: 'v22.19.0', group: 'normal-query', fault: 'none' };
  expect(validateFixtureConfig(valid)).toEqual(valid);
  for (const bad of [{ ...valid, fault: 'unbounded' }, { ...valid, commit: 'HEAD' }, { ...valid, group: 'other' }]) {
    expect(() => validateFixtureConfig(bad)).toThrow();
  }
  expect(Object.values(fixtureLimits).every(value => Number.isSafeInteger(value) && value > 0)).toBe(true);
  expect(fixtureLimits.workMs).toBeLessThan(600_000);
});
