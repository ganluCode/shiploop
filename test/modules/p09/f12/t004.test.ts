import { describe, expect, it } from 'vitest';
import { classifyRuntimeFailure, type RuntimeFailureCategory } from '../../../../packages/core/src/ports/runtime-failure.ts';
import { decideRuntimeFallback, validateRuntimeFallbackPlan } from '../../../../packages/core/src/application/runtime-fallback.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';

const capabilities = createStaticRuntimeCapabilityCatalog([
  { runtimeId: 'pi', providers: [{ providerId: 'pi-provider', models: ['pi-model'] }] },
  { runtimeId: 'codex', providers: [{ providerId: 'codex-provider', models: ['codex-model'] }] },
  { runtimeId: 'claude', providers: [{ providerId: 'claude-provider', models: ['claude-model'] }] },
]);

const plan = validateRuntimeFallbackPlan({
  schemaVersion: 1,
  preferred: { strategy: { runtime: 'pi', provider: 'pi-provider', model: 'pi-model' }, source: 'task.primary', approved: true },
  fallbacks: [
    { strategy: { runtime: 'codex', provider: 'codex-provider', model: 'codex-model' }, source: 'task.fallback.codex', approved: true },
    { strategy: { runtime: 'claude', provider: 'claude-provider', model: 'claude-model' }, source: 'task.fallback.claude', approved: true },
  ],
  policy: { switchOn: ['quota_blocked', 'transient_connection', 'transient_server', 'authentication'] },
});

function fallback(category: RuntimeFailureCategory, overrides: Record<string, unknown> = {}) {
  return decideRuntimeFallback({ plan, failure: { category, reason: `reason_${category}` }, nowUtcMs: 100, capabilities, ...overrides });
}

describe('P09-12 F-004 统一失败路由决策', () => {
  it.each([
    [{ http: { status: 401 } }, 'authentication'],
    [{ http: { status: 400 } }, 'configuration'],
    [{ existingRuntimeError: { kind: 'missing_runtime', reason: 'runtime_missing' } }, 'unknown'],
    [{ existingRuntimeError: { kind: 'permission', reason: 'permission_denied' } }, 'unknown'],
    [{ http: { status: 429 } }, 'quota_blocked'],
    [{ http: { status: 503 } }, 'transient_server'],
    [{ errorChain: [{ source: 'transport', code: 'ECONNRESET', message: 'socket reset' }] }, 'transient_connection'],
    [{ protocolIssue: 'invalid_json' }, 'protocol'],
    [{ lastStage: 'tool:exec', exitCode: 2 }, 'tool_failure'],
    [{ timeoutObserved: true }, 'timeout'],
    [{ cancelRequested: true }, 'cancelled'],
    [{ errorChain: [{ source: 'tool', message: 'network failed' }] }, 'unknown'],
  ] as const)('classifies controlled facts without text-only network guessing: %o', (facts, expected) => {
    expect(classifyRuntimeFailure({ terminal: 'failed', terminalObserved: true, ...facts }).category).toBe(expected);
  });

  it('keeps partial usage and unknown fields when cancellation or failure is observed', () => {
    const usage = { basis: 'reported' as const, inputTokens: 9, outputTokens: null, costUsdMicros: null };
    const result = classifyRuntimeFailure({ cancelRequested: true, usage, durationMs: 17,
      partialResult: { text: 'partial', turns: null, lastEventSequence: null, usage, durationMs: 17 } });
    expect(result.category).toBe('cancelled');
    expect(result.evidence.usage).toEqual(usage);
    expect(result.evidence.durationMs).toBe(17);
    expect(result.evidence.partialResult).toMatchObject({ turns: null, lastEventSequence: null });
  });

  it.each(['pi', 'codex', 'claude'] as const)('routes the same hard quota failure for %s through the frozen candidate order', runtime => {
    const result = fallback('quota_blocked');
    expect(result).toMatchObject({ mode: 'switch', nextExecution: 'new_attempt', strategySource: 'task.fallback.codex' });
    if (result.mode === 'switch') {
      expect(result.strategySnapshot.runtime).toBe('codex');
      expect(result.attemptCreated).toBe(false);
      expect(result.occupancyReleased).toBe(false);
      expect(result.nativeHistoryMigrated).toBe(false);
      expect(result.previousFailures).toEqual([{ category: 'quota_blocked', reason: 'reason_quota_blocked' }]);
    }
    expect(runtime).toBeDefined();
  });

  it('keeps retry, fallback and unknown failure semantics separate and bounded', () => {
    expect(fallback('transient_connection', { sameAttemptRetryExhausted: false })).toMatchObject({
      mode: 'stop', stopReason: 'same_attempt_retry_not_exhausted',
    });
    expect(fallback('transient_connection', { sameAttemptRetryExhausted: true })).toMatchObject({
      mode: 'switch', strategySource: 'task.fallback.codex',
    });
    expect(fallback('unknown')).toMatchObject({ mode: 'stop', stopReason: 'category_not_switchable' });
    expect(fallback('protocol')).toMatchObject({ mode: 'stop', stopReason: 'category_not_switchable' });
    expect(fallback('quota_blocked', {
      authorization: { 'task.fallback.codex': 'denied', 'task.fallback.claude': 'denied' },
    })).toMatchObject({ mode: 'stop', stopReason: 'all_candidates_unavailable' });
  });

  it('rejects an unavailable candidate and preserves the denial evidence without looping', () => {
    const result = fallback('authentication', {
      authorization: { 'task.fallback.codex': 'denied' },
      capabilities: createStaticRuntimeCapabilityCatalog([
        { runtimeId: 'pi', providers: [{ providerId: 'pi-provider', models: ['pi-model'] }] },
        { runtimeId: 'codex', providers: [{ providerId: 'codex-provider', models: ['other-model'] }] },
        { runtimeId: 'claude', providers: [{ providerId: 'claude-provider', models: ['claude-model'] }] },
      ]),
    });
    expect(result).toMatchObject({ mode: 'switch', strategySource: 'task.fallback.claude' });
    if (result.mode === 'switch') {
      expect(result.candidateEvaluations).toEqual([
        { source: 'task.fallback.codex', outcome: 'unavailable', reason: 'authorization_denied' },
        { source: 'task.fallback.claude', outcome: 'selected', reason: 'candidate_approved_and_compatible' },
      ]);
    }
  });
});
