import { describe, expect, it } from 'vitest';
import { createRecoveryCoordinator } from '../../../packages/core/src/application/recovery-coordinator.ts';

describe('recovery coordinator', () => {
  it('runs the six recovery stages in order', async () => {
    const seen: string[] = [];
    const coordinator = createRecoveryCoordinator({ runId: 'run-1' });
    const result = await coordinator.run({
      observe: () => { seen.push('observe'); return 1; },
      settle: value => { seen.push(`settle:${value}`); return value + 1; },
      revalidate: value => { seen.push(`revalidate:${value}`); return value + 1; },
      decide: value => { seen.push(`decide:${value}`); return value + 1; },
      execute: value => { seen.push(`execute:${value}`); return value + 1; },
      record: value => { seen.push(`record:${value}`); return value + 1; },
    });
    expect(result).toEqual({ status: 'completed', value: 6,
      stages: ['observe', 'settle', 'revalidate', 'decide', 'execute', 'record'] });
    expect(seen).toEqual(['observe', 'settle:1', 'revalidate:2', 'decide:3', 'execute:4', 'record:5']);
  });

  it('stops at the first blocked stage and returns a structured blocker', async () => {
    const seen: string[] = [];
    const result = await createRecoveryCoordinator({ runId: 'run-2' }).run({
      observe: () => { seen.push('observe'); return true; },
      settle: () => { seen.push('settle'); throw Object.assign(new Error('stop_unconfirmed'), { reason: 'stop_unconfirmed' }); },
      revalidate: value => value,
      decide: value => value,
      execute: value => value,
      record: value => value,
    });
    expect(result).toMatchObject({ status: 'blocked', blockers: [{ code: 'stop_unconfirmed', stage: 'settle', nextAction: 'execution.stop.reconcile' }], stages: ['observe'] });
    expect(seen).toEqual(['observe', 'settle']);
  });
});
