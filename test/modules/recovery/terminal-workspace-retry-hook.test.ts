import { expect, it, vi } from 'vitest';
import { createFinalizationRetryExecutionService } from '../../../packages/core/src/application/finalization-retry-execution.ts';

it.each([true, false])('re-evaluates retry-final eligibility only after successful terminal workspace recovery (%s)', async recovered => {
  const prepare = vi.fn().mockResolvedValueOnce({ status: 'rejected', reason: 'workspace_invalid', detail: null })
    .mockResolvedValue({ status: 'rejected', reason: 'run_not_terminal', detail: null });
  const recoverWorkspace = vi.fn(async () => recovered), readFacts = vi.fn();
  const service = createFinalizationRetryExecutionService({ planner: { prepare }, facts: { readFacts }, recoverWorkspace });
  const request = { featureId: 'feature', historicalRunId: 'run', workKey: 'work' };
  expect(await service.prepareExecutionRetryFinal('project', request)).toMatchObject({
    kind: 'rejected', reason: recovered ? 'run_not_terminal' : 'workspace_invalid',
  });
  expect(recoverWorkspace).toHaveBeenCalledExactlyOnceWith({ projectId: 'project', ...request });
  expect(prepare).toHaveBeenCalledTimes(recovered ? 2 : 1);
  expect(readFacts).not.toHaveBeenCalled();
});

it('does not invoke workspace recovery for unrelated eligibility refusals', async () => {
  const prepare = vi.fn(async () => ({ status: 'rejected' as const, reason: 'authorization_invalid' as const, detail: null }));
  const recoverWorkspace = vi.fn(), readFacts = vi.fn();
  const service = createFinalizationRetryExecutionService({ planner: { prepare }, facts: { readFacts }, recoverWorkspace });
  expect(await service.prepareExecutionRetryFinal('project', { featureId: 'feature', historicalRunId: 'run', workKey: 'work' }))
    .toMatchObject({ kind: 'rejected', reason: 'authorization_invalid' });
  expect(recoverWorkspace).not.toHaveBeenCalled();
});
