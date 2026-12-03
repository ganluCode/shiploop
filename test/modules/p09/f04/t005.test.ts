import { describe, expect, it } from 'vitest';
import { decideRunTransition } from '../../../../packages/core/src/ports/run-verification-poc/run-machine.ts';
import type { RunGateSnapshot } from '../../../../packages/core/src/ports/run-verification-poc/run-machine.ts';
function snapshot(): RunGateSnapshot {
  const confirmed = { result: 'confirmed' as const, reason: null, checkedRevision: 1, validUntilUtcMs: 200, evidenceRef: 'trusted-fact' };
  return { nowUtcMs: 100, runId: 'run-1', gates: { authorization: confirmed, budget: confirmed, occupancy: confirmed, lease: confirmed } };
}
describe('F-005 resume queues before dispatch', () => {
  it.each(['resume', 'recover'] as const)('%s delegates to the existing workflow and queues without starting work', type => {
    const facts = snapshot(); const before = structuredClone(facts);
    const decision = decideRunTransition(type === 'resume' ? 'paused' : 'interrupted', { type }, facts);
    expect(decision).toMatchObject({ kind: 'allowed', target: 'queued', next: { kind: 'delegate-resume', operation: 'execution.resume', mode: type === 'recover' ? 'verification-recovery' : 'workflow' } });
    expect(facts).toEqual(before);
  });
  it.each(['authorization', 'budget', 'occupancy', 'lease'] as const)('retains the %s requirement before queuing', gate => {
    const facts = snapshot(); const gates = { ...facts.gates, [gate]: undefined };
    expect(decideRunTransition('paused', { type: 'resume' }, { ...facts, gates })).toMatchObject({ kind: 'rejected', reason: 'gate_not_confirmed' });
    const expired = { ...facts.gates, [gate]: { result: 'confirmed', validUntilUtcMs: 100, evidenceRef: 'expired' } } as RunGateSnapshot['gates'];
    expect(decideRunTransition('paused', { type: 'resume' }, { ...facts, gates: expired })).toMatchObject({ kind: 'rejected', reason: 'gate_expired' });
  });
  it('keeps dispatch as a separate gated transition', () => {
    const facts = snapshot();
    expect(decideRunTransition('queued', { type: 'dispatch' }, facts)).toMatchObject({ kind: 'allowed', source: 'queued', target: 'running' });
    expect(decideRunTransition('queued', { type: 'dispatch' }, { ...facts, gates: {} })).toMatchObject({ kind: 'rejected' });
  });
  it.each(['completed', 'failed', 'stopped'] as const)('never reopens terminal %s on resume', source => {
    expect(decideRunTransition(source, { type: 'resume' }, snapshot())).toMatchObject({ kind: 'rejected', reason: 'already_terminal' });
  });
});
