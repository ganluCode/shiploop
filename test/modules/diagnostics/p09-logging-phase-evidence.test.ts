import { describe, expect, it } from 'vitest';
import { assessLoggingScenario, loggingScenarios } from '../../helpers/p09-1/logging-evidence.ts';

const identity = { commit: 'a'.repeat(40), node: 'v22.19.0' };
const complete = {
  identity, scenario: 'normal-query', outcome: 'passed',
  observations: ['host', 'cli', 'sqlite', 'git', 'work', 'json', 'batch', 'debug', 'query', 'usage', 'toggle'],
  cleanup: { processesStopped: true, resourcesRemoved: true, exitObserved: true },
} as const;

describe('P09 logging phase evidence', () => {
  it('requires all four independently identified scenario groups', () => {
    expect(loggingScenarios.map(s => s.id)).toEqual(['normal-query', 'fault-isolation', 'context-overlap', 'restart-persistence']);
  });
  it('accepts only evidence bound to the expected commit, Node and scenario', () => {
    expect(assessLoggingScenario(complete, identity, 'normal-query')).toBe('complete');
    expect(assessLoggingScenario(complete, { ...identity, commit: 'b'.repeat(40) }, 'normal-query')).toBe('inconclusive');
    expect(assessLoggingScenario(complete, { ...identity, node: 'v24.14.1' }, 'normal-query')).toBe('inconclusive');
    expect(assessLoggingScenario(complete, identity, 'fault-isolation')).toBe('inconclusive');
  });
  it('never turns unexecuted, timed out, incomplete or unconfirmed cleanup into success', () => {
    expect(assessLoggingScenario({ ...complete, outcome: 'not_run' }, identity, 'normal-query')).toBe('not_run');
    expect(assessLoggingScenario({ ...complete, outcome: 'timeout' }, identity, 'normal-query')).toBe('fail');
    expect(assessLoggingScenario({ ...complete, observations: ['host'] }, identity, 'normal-query')).toBe('inconclusive');
    expect(assessLoggingScenario({ ...complete, cleanup: { ...complete.cleanup, exitObserved: false } }, identity, 'normal-query')).toBe('inconclusive');
    expect(assessLoggingScenario(null, identity, 'normal-query')).toBe('not_run');
  });
});
