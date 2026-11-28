import { describe, expect, it } from 'vitest';
import { observeExecutionPreflight } from '../../../packages/core/src/application/execution-preflight-observation.ts';

describe('execution preflight observation', () => {
  it('records the actual preflight result without inventing a Run and preserves returned issues', async () => {
    const records: any[] = [];
    let time = 1000;
    const issues = [{ kind: 'execution_preflight' as const, featureId: 'feature-1', stage: 'runtime', reason: 'runtime_missing' }];
    const preflight = observeExecutionPreflight(async () => { time = 1042; return issues; }, {
      hostInstanceId: 'host-1', now: () => time, emit: event => { records.push(event); },
    });
    expect(await preflight('project-1', ['feature-1'])).toBe(issues);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ node: 'execution.preflight.completed', projectId: 'project-1', featureId: 'feature-1',
      status: 'failed', errorCode: 'runtime_missing', durationMs: 42, nextAction: 'review_configuration' });
    expect(records[0]).not.toHaveProperty('runId');
  });

  it('associates a Run only when the trusted caller already knows it', async () => {
    const records: any[] = [], seen: unknown[] = [];
    const preflight = observeExecutionPreflight(async (_project, _features, context) => { seen.push(context); return []; }, {
      hostInstanceId: 'host-1', now: () => 1000, emit: event => { records.push(event); },
    });
    await preflight('project-1', ['feature-1'], { runId: 'run-1' });
    expect(seen).toEqual([{ runId: 'run-1' }]);
    expect(records[0]).toMatchObject({ runId: 'run-1', status: 'succeeded' });
  });

  it('contains an asynchronous sink rejection and assigns distinct identities to actual checks', async () => {
    const records: any[] = [];
    const preflight = observeExecutionPreflight(async () => [], { hostInstanceId: 'host-1', now: () => 1000,
      emit: event => { records.push(event); return Promise.reject(new Error('closed')); } });
    await preflight('project-1', ['feature-1', 'feature-1', 'feature-2']);
    await preflight('project-1', ['feature-1']);
    expect(records).toHaveLength(3);
    expect(new Set(records.map(event => event.eventId)).size).toBe(3);
    expect(records.map(event => event.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });

  it('preserves the original exception even if logging fails, and does not affect success', async () => {
    const error = new Error('original');
    const options = { hostInstanceId: 'host-1', now: () => 1000, emit: () => { throw new Error('log'); } };
    await expect(observeExecutionPreflight(async () => { throw error; }, options)('project-1', ['feature-1'])).rejects.toBe(error);
    await expect(observeExecutionPreflight(async () => [], options)('project-1', ['feature-1'])).resolves.toEqual([]);
  });
});
