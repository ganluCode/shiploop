import { expect, it } from 'vitest';
import { validateRuntimeExecutionResult } from '../../../packages/core/src/ports/runtime-execution.ts';
const base = { schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0, signal: null,
  durationMs: 10, usage: null, lastEventSequence: 1 };
it('preserves structured Work outcomes independently of process completion', () => {
  expect(validateRuntimeExecutionResult({ ...base, workOutcome: { status: 'blocked', reason: 'native_installation_missing', dependencies: ['codex'] } }))
    .toMatchObject({ terminal: 'completed', workOutcome: { status: 'blocked', dependencies: ['codex'] } });
  expect(validateRuntimeExecutionResult({ ...base, workOutcome: { status: 'ready_for_verification' } }))
    .toHaveProperty('workOutcome.status', 'ready_for_verification');
});
it('rejects unknown, unbounded, or misleading Work outcome declarations', () => {
  for (const workOutcome of [{ status: 'passed' }, { status: 'blocked' },
    { status: 'blocked', reason: 'x', dependencies: Array(17).fill('d') },
    { status: 'blocked', reason: 'raw secret text' }, { status: 'failed', reason: 'x', passed: true }]) {
    expect(() => validateRuntimeExecutionResult({ ...base, workOutcome })).toThrow();
  }
});
