import { describe, expect, it } from 'vitest';
import {
  RUN_MODEL_STATES,
  createRunMachine,
  decideRunTransition,
  type RunGateSnapshot,
  type RunModelEvent,
} from '../../../../packages/core/src/ports/run-verification-poc/run-machine.js';

const confirmed = (validUntilUtcMs: number | null = null) => ({
  result: 'confirmed' as const,
  reason: null,
  evidenceRef: 'evidence-1',
  checkedRevision: 1,
  validUntilUtcMs,
});
const gates = (overrides: Partial<RunGateSnapshot['gates']> = {}): RunGateSnapshot => ({
  nowUtcMs: 100,
  runId: 'run-1',
  gates: {
    authorization: confirmed(), budget: confirmed(), occupancy: confirmed(), lease: confirmed(),
    stop: confirmed(), evidence: confirmed(), git: confirmed(), ...overrides,
  },
});
const event = (type: RunModelEvent['type'], extra: Partial<RunModelEvent> = {}) => ({ type, ...extra } as RunModelEvent);

describe('pure XState Run model', () => {
  it('declares the complete Run topology without starting an actor', () => {
    expect(RUN_MODEL_STATES).toEqual([
      'queued', 'preflight', 'running', 'pausing', 'paused', 'stopping', 'stopped',
      'interrupted', 'failed', 'completed',
    ]);
    expect(createRunMachine().config.states).toBeDefined();
  });

  it.each([
    ['queued', 'preflight', 'preflight'], ['preflight', 'running', 'dispatch'],
    ['queued', 'running', 'dispatch'], ['running', 'pausing', 'pause'],
    ['pausing', 'paused', 'pause-boundary'], ['paused', 'queued', 'resume'],
    ['interrupted', 'queued', 'recover'], ['running', 'stopping', 'stop'],
    ['stopping', 'stopped', 'stop-observed'], ['running', 'completed', 'complete'],
    ['running', 'failed', 'fail'],
  ] as const)('allows %s + %s', (source, target, type) => {
    const result = decideRunTransition(source, event(type), gates());
    expect(result).toMatchObject({ kind: 'allowed', source, target });
  });

  it.each([
    ['queued', 'resume'], ['pausing', 'pause'], ['stopping', 'stop'],
    ['stopped', 'resume'], ['failed', 'pause'], ['completed', 'stop'],
  ] as const)('rejects %s + %s instead of treating an ignored event as success', (source, type) => {
    const result = decideRunTransition(source, event(type), gates());
    expect(result.kind).toBe('rejected');
    expect(result.next).toEqual({ kind: 'none' });
  });

  it('keeps terminal Runs closed and makes retry-final a new Run intent', () => {
    const result = decideRunTransition('completed', event('retry-final', { historicalRunId: 'run-1' }), gates());
    expect(result).toMatchObject({
      kind: 'allowed', source: 'completed', target: 'completed',
      next: { kind: 'create-finalization-run', historicalRunId: 'run-1' },
    });
    expect(decideRunTransition('completed', event('resume'), gates()).kind).toBe('rejected');
  });

  it('returns a stable rejection when a trusted gate is false, unknown, missing, or expired', () => {
    for (const gate of ['authorization', 'budget', 'occupancy', 'lease'] as const) {
      for (const result of ['blocked', 'unknown'] as const) {
        const decision = decideRunTransition('paused', event('resume'), gates({ [gate]: { ...confirmed(), result } }));
        expect(decision).toMatchObject({ kind: 'rejected', reason: 'gate_not_confirmed' });
      }
    }
    expect(decideRunTransition('paused', event('resume'), gates({ budget: undefined }))).toMatchObject({ kind: 'rejected', reason: 'gate_not_confirmed' });
    expect(decideRunTransition('paused', event('resume'), gates({ budget: confirmed(99) }))).toMatchObject({ kind: 'rejected', reason: 'gate_expired' });
  });

  it('requires trusted dispatch gates before leaving queued for execution', () => {
    const decision = decideRunTransition('queued', event('dispatch'), gates({ budget: { ...confirmed(), result: 'blocked' } }));
    expect(decision).toEqual({ kind: 'rejected', reason: 'gate_not_confirmed', next: { kind: 'none' } });
  });

  it('does not accept a stop observation without all stop facts being confirmed', () => {
    const decision = decideRunTransition('stopping', event('stop-observed'), gates({
      stop: { ...confirmed(), result: 'confirmed', evidenceRef: null },
    }));
    expect(decision).toEqual({ kind: 'rejected', reason: 'stop_not_confirmed', next: { kind: 'none' } });
  });
});
