import { expect, it } from 'vitest';
import { evaluateResumeBudget } from '../../../packages/core/src/application/execution-resume.ts';
import type { ExecutionBatchRecord, RunRecord } from '../../../packages/core/src/ports/execution-store.ts';

const now = 1_900_000_000_000;
const batch = { budgetSnapshot: { batch: { maxRuns: 2, maxTotalAttempts: 30, maxRuntimeStarts: 30,
  maxNoProgressRuns: 1, deadlineUtcMs: now + 1000 } }, runsCreated: 2,
  attemptsCreated: 5, runtimeStarts: 5, noProgressRuns: 0 } as ExecutionBatchRecord;
const run = { inputSnapshot: { finalization: { schemaVersion: 1, kind: 'finalization-only' } },
  maxAttemptsPerRun: 15, attemptsCreated: 0, runTimeLimitMs: 1000, startedAtUtcMs: null } as unknown as RunRecord;

it('resumes an existing finalization Run at maxRuns without reserving another Run', () => {
  expect(evaluateResumeBudget(batch, run, now)).toBe(true);
});

it('resumes the existing coding Run with maxRuns=1 without changing counters', () => {
  const codingBatch = { ...batch, budgetSnapshot: { ...batch.budgetSnapshot, batch: { ...batch.budgetSnapshot.batch, maxRuns: 1 } }, runsCreated: 1 };
  const codingRun = { ...run, inputSnapshot: {} };
  const before = structuredClone({ batch: codingBatch, run: codingRun });
  expect(evaluateResumeBudget(codingBatch, codingRun, now)).toBe(true);
  expect(evaluateResumeBudget(codingBatch, codingRun, now)).toBe(true);
  expect({ batch: codingBatch, run: codingRun }).toEqual(before);
});

it.each([run, { ...run, inputSnapshot: {} }])('preserves deadline, Batch counters and Run limits for resume (%j)', (run) => {
  expect(evaluateResumeBudget(batch, run, now + 1000)).toBe(false);
  expect(evaluateResumeBudget({ ...batch, attemptsCreated: 30 }, run, now)).toBe(false);
  expect(evaluateResumeBudget({ ...batch, runtimeStarts: 30 }, run, now)).toBe(false);
  expect(evaluateResumeBudget({ ...batch, noProgressRuns: 1 }, run, now)).toBe(false);
  expect(evaluateResumeBudget(batch, { ...run, attemptsCreated: 15 }, now)).toBe(false);
  expect(evaluateResumeBudget(batch, { ...run, startedAtUtcMs: now - 1000 }, now)).toBe(false);
});
