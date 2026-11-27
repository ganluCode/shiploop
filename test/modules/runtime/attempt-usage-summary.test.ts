import { expect, it } from 'vitest';
import { validateAttemptUsageSummary } from '../../../packages/core/src/ports/attempt-store.ts';
import { workSessionWireChecks } from '../../../packages/host/src/client/work-session-wire.ts';

it('preserves cache counts and inclusion semantics while accepting legacy summaries', () => {
  const legacy = { schemaVersion: 1, inputTokens: 180, outputTokens: 30, costMicros: 0, currency: 'USD' };
  expect(validateAttemptUsageSummary(legacy)).toEqual(legacy);
  const cached = { ...legacy, cacheReadTokens: 80, cacheWriteTokens: 10,
    cacheReadIncludedInInput: false, cacheWriteIncludedInInput: false };
  expect(validateAttemptUsageSummary(cached)).toEqual(cached);
  expect(() => validateAttemptUsageSummary({ ...cached, cacheReadTokens: -1 })).toThrow();
  expect(() => validateAttemptUsageSummary({ ...cached, cacheReadIncludedInInput: 'false' })).toThrow();
});

it('accepts cached usage in Session wire attempts while rejecting unknown or invalid fields', () => {
  const attempt = { id: 'attempt', projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task',
    number: 1, owner: 'owner', hostInstanceId: 'host', executionVersion: 1, status: 'failed', executionStage: 'runtime',
    inputDigest: 'a'.repeat(64), inputRef: 'input', sessionId: 'session', invocationId: 'invocation',
    errorKind: 'process', diagnosticRef: null, startedAt: null, endedAt: null, durationMs: 1, exitCode: 0,
    usageSummary: { schemaVersion: 1, inputTokens: 12, outputTokens: 3, costMicros: null, currency: null,
      cacheReadTokens: 120, cacheWriteTokens: 0, cacheReadIncludedInInput: false, cacheWriteIncludedInInput: false } };
  expect(workSessionWireChecks.attempt(attempt)).toBe(true);
  expect(workSessionWireChecks.attempt({ ...attempt, usageSummary: { ...attempt.usageSummary, cacheReadTokens: -1 } })).toBe(false);
  expect(workSessionWireChecks.attempt({ ...attempt, usageSummary: { ...attempt.usageSummary, arbitrary: true } })).toBe(false);
});
