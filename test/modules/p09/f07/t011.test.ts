import { describe, expect, it, vi } from 'vitest';
import { FAULT_SCENARIOS, createFaultBarrier, assertSingleDelivery, assertFenced,
  assertUnknownStop, assertCleanup, initialFaultReport } from '../../../helpers/harness-faults/scenarios.ts';

it('registers independently selectable Phase groups, five real-process faults and durable restart', () => {
  expect(new Set(FAULT_SCENARIOS.map(s => s.group))).toEqual(new Set(['delivery', 'fencing', 'unknown-stop']));
  expect(FAULT_SCENARIOS.map(s => s.id)).toEqual(['duplicate-start-send', 'cancel-complete', 'late-generation', 'host-restart',
    'result-first', 'nonzero-exit', 'timeout', 'runner-crash', 'control-loss']);
  for (const scenario of FAULT_SCENARIOS) {
    expect(scenario.barriers.length).toBeGreaterThan(0);
    expect(scenario.components).toEqual(expect.arrayContaining(['SQLite', 'CommandProcessPort']));
    expect(scenario.fixtures).toContain('test/helpers/p03-6/stopping-fixture.ts');
    expect(scenario.success.length).toBeGreaterThan(0);
    expect(scenario.failure.length).toBeGreaterThan(0);
    expect(scenario.cleanup).toEqual(expect.arrayContaining(['close-client', 'close-host', 'close-database', 'verify-owned-processes']));
    expect(initialFaultReport(scenario.id)).toMatchObject({ status: 'not_run', evidence: [], cleanup: 'not_run' });
  }
});

it('holds both contenders until all named arrivals and explicit release, without sleeps', async () => {
  const barrier = createFaultBarrier(['first', 'replay'], 1000);
  const calls: string[] = [];
  try {
    const first = barrier.arrive('first').then(() => calls.push('first'));
    await Promise.resolve(); expect(calls).toEqual([]);
    expect(() => barrier.release()).toThrow('participants_missing');
    const replay = barrier.arrive('replay').then(() => calls.push('replay'));
    await barrier.ready; expect(calls).toEqual([]);
    expect(() => barrier.arrive('replay')).toThrow('duplicate_participant');
    expect(() => barrier.arrive('foreign')).toThrow('unknown_participant');
    barrier.release(); barrier.release(); await Promise.all([first, replay]);
    expect(calls.sort()).toEqual(['first', 'replay']);
  } finally { barrier.dispose(); }
});

it('bounds incomplete barriers and clears timers after failure/dispose', async () => {
  vi.useFakeTimers();
  try {
    const barrier = createFaultBarrier(['first', 'replay'], 50);
    const pending = expect(barrier.arrive('first')).rejects.toThrow('barrier_timeout');
    const ready = expect(barrier.ready).rejects.toThrow('barrier_timeout');
    await vi.advanceTimersByTimeAsync(50); await pending; await ready;
    barrier.dispose(); expect(vi.getTimerCount()).toBe(0);
    const disposed = createFaultBarrier(['only'], 50);
    const waiter = expect(disposed.arrive('only')).rejects.toThrow('barrier_disposed');
    disposed.dispose(); await waiter; expect(vi.getTimerCount()).toBe(0);
    expect(() => createFaultBarrier(['same', 'same'], 1)).toThrow();
  } finally { vi.useRealTimers(); }
});

const once = { processStarts: 1, inputDeliveries: 1, fileDeliveries: 1, runtimeStartsBefore: 7, runtimeStartsAfter: 8,
  reservations: 1, sessions: 1, settlements: 1, usageBefore: 12, usageAfter: 12 };
it('rejects duplicate process/input/accounting/file/settlement facts independently, preserving cumulative budget', () => {
  expect(() => assertSingleDelivery(once)).not.toThrow();
  for (const key of ['processStarts', 'inputDeliveries', 'fileDeliveries', 'reservations', 'sessions', 'settlements'] as const) {
    expect(() => assertSingleDelivery({ ...once, [key]: 2 }), key).toThrow();
  }
  expect(() => assertSingleDelivery({ ...once, runtimeStartsAfter: 1 })).toThrow();
  expect(() => assertSingleDelivery({ ...once, usageAfter: 24 })).toThrow();
});

const snapshot = { taskVersion: 2, attempt: 'interrupted', task: 'interrupted', sessions: 1, settlements: 1,
  runtimeStarts: 8, leases: ['quarantined'], passedTasks: ['already-passed'] };
it('rejects stale mutations of generation, status, occupancy, usage budget and passed tasks', () => {
  expect(() => assertFenced(1, snapshot, structuredClone(snapshot))).not.toThrow();
  expect(() => assertFenced(2, snapshot, snapshot)).toThrow();
  for (const delta of [{ taskVersion: 1 }, { attempt: 'completed' }, { task: 'passed' }, { sessions: 2 },
    { settlements: 2 }, { runtimeStarts: 0 }, { leases: [] }, { passedTasks: [] }]) {
    expect(() => assertFenced(1, snapshot, { ...snapshot, ...delta })).toThrow();
  }
});

const unknown = { confirmed: false, writerBefore: 1, writerAfter: 2, leases: ['quarantined'],
  attemptsBefore: 1, attemptsAfter: 1, startsBefore: 8, startsAfter: 8 };
it('requires durable quarantine and no successor while tools still write or stop cannot be proved', () => {
  expect(() => assertUnknownStop(unknown)).not.toThrow();
  expect(() => assertUnknownStop({ ...unknown, writerAfter: 1 })).not.toThrow();
  for (const delta of [{ leases: [] }, { leases: ['held'] }, { attemptsAfter: 2 }, { startsAfter: 0 }, { confirmed: true }]) {
    expect(() => assertUnknownStop({ ...unknown, ...delta })).toThrow();
  }
});

const cleaned = { independentlyConfirmed: true, groupMembers: [], writerBefore: 2, writerAfter: 2,
  hostClosed: true, databaseClosed: true, clientClosed: true };
describe('independent cleanup evidence', () => {
  it('cannot use simulated cancel acceptance, runner exit or stable files alone as proof', () => {
    expect(() => assertCleanup(cleaned)).not.toThrow();
    for (const delta of [{ independentlyConfirmed: false }, { groupMembers: [123] }, { writerAfter: 3 },
      { hostClosed: false }, { databaseClosed: false }, { clientClosed: false }]) {
      expect(() => assertCleanup({ ...cleaned, ...delta })).toThrow();
    }
  });
});
