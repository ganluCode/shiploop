import { expect, it } from 'vitest';
import { addPiRequestUsage } from '../../../packages/host/src/runtime/pi-usage-total.ts';
import { normalizeUsageObservations } from '../../../packages/core/src/application/usage-normalization.ts';

const request = { basis: 'reported' as const, inputTokens: 100, outputTokens: 10, costUsdMicros: 20,
  cacheReadTokens: 50, cacheWriteTokens: 0, cacheReadIncludedInInput: false,
  cacheWriteIncludedInInput: false, accounting: 'incremental' as const };

it('adds current-invocation requests while retaining unknown counts and overflow as null', () => {
  const first = addPiRequestUsage(null, request);
  expect(addPiRequestUsage(first, { ...request, inputTokens: null, cacheReadTokens: null }))
    .toMatchObject({ inputTokens: null, outputTokens: 20, cacheReadTokens: null, cacheWriteTokens: 0, costUsdMicros: 40 });
  expect(addPiRequestUsage({ ...first, inputTokens: Number.MAX_SAFE_INTEGER }, request).inputTokens).toBeNull();
  expect(addPiRequestUsage(first, { ...request, cacheReadIncludedInInput: true }).cacheReadIncludedInInput).toBeUndefined();
});

it('counts a resumed invocation total once and excludes its request details without requiring historical usage', () => {
  const total = addPiRequestUsage(addPiRequestUsage(null, request), request);
  const identity = { projectId: 'project', attemptId: 'attempt', invocationId: 'invocation',
    sessionId: 'session', runtime: 'pi', provider: 'test', model: 'model', recovery: 'resume' as const,
    requestId: null, messageId: null, eventId: null, providerSessionId: null, providerRequestId: null };
  const rows = normalizeUsageObservations([
    { identity, usage: request, kind: 'request', observationKey: 'request-1' },
    { identity, usage: total, kind: 'attempt', final: true, observationKey: 'final' },
  ]);
  expect(rows.map(row => row.counted)).toEqual([false, true]);
  expect(rows[1]?.normalizedUsage).toMatchObject({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 100 });
});
