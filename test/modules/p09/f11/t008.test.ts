import { describe, expect, it } from 'vitest';
import { mapHarnessRetryToRuntimePolicy, createRuntimeRequestRetryController } from '../../../../packages/core/src/application/runtime-request-retry.ts';
import { mapHarnessFallbackPolicy, decideRuntimeFallback, validateRuntimeFallbackPlan } from '../../../../packages/core/src/application/runtime-fallback.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';

const capabilities = createStaticRuntimeCapabilityCatalog([
  { runtimeId: 'pi', providers: [{ providerId: 'p', models: ['m'] }] },
  { runtimeId: 'backup', providers: [{ providerId: 'b', models: ['bm'] }] },
]);

const basePlan = (policy: ReturnType<typeof mapHarnessFallbackPolicy>) => validateRuntimeFallbackPlan({
  schemaVersion: 1,
  preferred: { strategy: { runtime: 'pi', provider: 'p', model: 'm' }, source: 'task.primary', approved: true },
  fallbacks: [{ strategy: { runtime: 'backup', provider: 'b', model: 'bm' }, source: 'task.fallback.1', approved: true }],
  policy,
});

describe('P09-11 F-008 retry/fallback mapping', () => {
  it('maps frozen retry attempts and backoff to the existing single request controller', () => {
    const mapped = mapHarnessRetryToRuntimePolicy({ attempts: 2, backoffMs: 10_000 }, 'task.source');
    expect(mapped).toEqual({
      source: 'task.source',
      policy: { maxRetries: 2, maxTotalRetries: 2, baseBackoffMs: 10_000, maxBackoffMs: 10_000,
        budgetScope: 'attempt', backoffMode: 'exponential' },
    });
  });

  it('keeps retries bounded and reports source plus exhaustion without the failure text', async () => {
    let now = 0;
    const events: Array<Record<string, unknown>> = [];
    const retry = createRuntimeRequestRetryController({
      policy: mapHarnessRetryToRuntimePolicy({ attempts: 1, backoffMs: 5 }, 'frozen.task').policy,
      deadlineUtcMs: 100,
      nowUtcMs: () => now,
      runnerAlive: () => true,
      wait: async delay => { now += delay; },
      strategySource: 'frozen.task',
      observe: event => events.push(event as unknown as Record<string, unknown>),
    });
    const result = await retry.execute(async () => ({ value: 'secret must not be copied', failure: { category: 'transient_server' as const, reason: 'provider_secret_value' } }));
    expect(result).toBe('secret must not be copied');
    expect(retry.counters()).toMatchObject({ requestCount: 2, retryCount: 1 });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ strategySource: 'frozen.task', stopReason: 'retry_limit_exhausted' }),
    ]));
    expect(JSON.stringify(events)).not.toContain('provider_secret_value');
  });

  it('maps explicit fallback policy to the existing ordered switch plan', () => {
    expect(mapHarnessFallbackPolicy('on_transient')).toEqual({ switchOn: ['transient_connection', 'transient_server'] });
    expect(mapHarnessFallbackPolicy('on_quota')).toEqual({ switchOn: ['quota_blocked'] });
    expect(mapHarnessFallbackPolicy('on_authentication')).toEqual({ switchOn: ['authentication'] });
    expect(mapHarnessFallbackPolicy('always')).toEqual({ switchOn: ['quota_blocked', 'transient_connection', 'transient_server', 'authentication'] });
    const result = decideRuntimeFallback({ plan: basePlan(mapHarnessFallbackPolicy('on_quota')), failure: { category: 'quota_blocked', reason: 'quota' },
      nowUtcMs: 1, capabilities });
    expect(result).toMatchObject({ mode: 'switch', strategySource: 'task.fallback.1', nextExecution: 'new_attempt' });
  });

  it('rejects duplicate candidates and refuses unknown or unauthorized categories', () => {
    expect(() => validateRuntimeFallbackPlan({ ...basePlan({ switchOn: ['quota_blocked'] }), fallbacks: [
      { strategy: { runtime: 'backup', provider: 'b', model: 'bm' }, source: 'a', approved: true },
      { strategy: { runtime: 'backup', provider: 'b', model: 'bm' }, source: 'b', approved: true },
    ] })).toThrow();
    const stopped = decideRuntimeFallback({ plan: basePlan({ switchOn: ['quota_blocked'] }), failure: { category: 'unknown', reason: 'unknown' },
      nowUtcMs: 1, capabilities });
    expect(stopped).toMatchObject({ mode: 'stop', stopReason: 'category_not_switchable' });
  });

  it('does not change the frozen plan when the caller later changes configuration', () => {
    const policy = mapHarnessFallbackPolicy('on_transient');
    const plan = basePlan(policy);
    const changed = mapHarnessFallbackPolicy('on_quota');
    expect(plan.policy).toEqual(policy);
    expect(changed).not.toEqual(plan.policy);
    expect(decideRuntimeFallback({ plan, failure: { category: 'transient_connection', reason: 'temporary' }, sameAttemptRetryExhausted: true,
      nowUtcMs: 1, capabilities })).toMatchObject({ mode: 'switch' });
  });
});
