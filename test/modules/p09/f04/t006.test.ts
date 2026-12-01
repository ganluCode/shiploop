import { createSqliteAtomicCommandStore } from '../../../../packages/core/src/adapters/sqlite/atomic-commands.js';
import * as executionAccess from '../../../../packages/core/src/adapters/sqlite/execution-store.js';
import type { SqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.js';
import type { ExecutionCancelResult, RunRecord } from '../../../../packages/core/src/ports/execution-store.js';
import { decideStopObservation, observeRunShutdown } from '../../../../packages/core/src/ports/run-verification-poc/stop-adapter.js';
import * as runModel from '../../../../packages/core/src/ports/run-verification-poc/run-machine.js';
import { createHostStopController, wireHostSignalShutdown } from '../../../../packages/host/src/runtime/host-stop.js';
import type { LifecycleState } from '../../../../packages/host/src/contract/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createExecutionStopControl } from '../../../../packages/core/src/application/execution-stop-control.js';
import type { ExecutionStopControlDeps } from '../../../../packages/core/src/application/execution-stop-control.js';
import type { AttemptRecord } from '../../../../packages/core/src/ports/attempt-store.js';
import type { AtomicCommandStore, CommandTransaction } from '../../../../packages/core/src/ports/atomic-commands.js';
import type { ExecutionStopOperationRecord } from '../../../../packages/core/src/ports/execution-store.js';
import type { ExecutionCompletion } from '../../../../packages/core/src/application/execution-supervision.js';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function harness() {
  const fields = { id: 'a', projectId: 'p', featureId: 'f', taskId: 't', runId: 'r', owner: 'owner', hostInstanceId: 'host', executionVersion: 1,
    status: 'executing', executionStage: 'runtime', diagnosticRef: null, exitCode: null };
  const attempt = new Proxy({} as AttemptRecord, { get: (_target, key) => Reflect.get(fields, key) });
  let current = attempt;
  const operation: ExecutionStopOperationRecord = { id: 'stop', projectId: 'p', revision: 1, commandId: 'cmd', targetKind: 'run', targetId: 'r', batchId: 'b', featureId: null, runId: 'r', reason: 'user_cancel', status: 'stopping', requestedAtUtcMs: 100, settledAtUtcMs: null, createdAtUtcMs: 100, updatedAtUtcMs: 100, evidenceRef: null, stopConfirmed: null, forced: null, checkedAtUtcMs: null };
  const snapshot = { identity: { projectId: 'p', attemptId: 'a', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 }, invocationId: null, processIdentity: null,
    leases: [{ id: 'lease', createdAtUtcMs: 100, updatedAtUtcMs: 100, revision: 1, projectId: 'p', resourceKey: 'workspace', resourceKind: 'workspace', ownerKind: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1, state: 'held', leaseUntilUtcMs: 300, processIdentity: null }] } as const;
  const settle = vi.fn(); const quarantine = vi.fn(() => snapshot);
  const methods = { settleExecutionStop: settle, interruptAttemptForStop: () => true, getExecutionRun: () => ({ status: 'cancelling' }) };
  const transaction = new Proxy({} as CommandTransaction, { get: (_target, key) => { if (Object.hasOwn(methods, key)) return Reflect.get(methods, key); throw new Error(`Unexpected transaction ${String(key)}`); } });
  const atomic: AtomicCommandStore = { findReceipt: () => undefined, getPlanningContextByCandidate: () => null, getGlobalSettingsOrNull: () => null,
    getExecutionStopOperation: () => operation, transact: (_operation, body) => body(transaction) };
  const read = vi.fn(() => snapshot);
  const deps: ExecutionStopControlDeps = { atomic, attempts: { getAttempt: () => current, listActiveAttempts: () => [attempt], listAttemptsWithLeases: () => [attempt] },
    resources: { read, quarantineInTransaction: quarantine },
    stopRuntime: vi.fn(async () => null), verifiers: { stop: vi.fn(async () => []), begin: () => { throw new Error('Unexpected verifier start'); } },
    publishEvidence: vi.fn(async () => 'evidence'), nowUtcMs: () => 200 };
  return { deps, fields, settle, quarantine, read, operation, setCurrent: (value: AttemptRecord) => { current = value; }, attempt };
}
const request = { projectId: 'p', stopOperationId: 'stop' };
const completion: ExecutionCompletion = { stopConfirmed: true, persisted: true, retained: true, error: null, recordingFlushed: true };

describe('F-006 stop boundaries', () => {
  it('registers cancel intent validation in the real atomic transaction before its primitive', () => {
    const db = { inTransaction: false, prepare: () => ({ get: () => ({ n: 1 }) }) };
    const session = new Proxy({} as SqliteStorageSession, { get: (_target, key) => {
      if (key === 'database') return db;
      if (key === 'isOpen') return () => true;
      if (key === 'transactWrite') return (_operation: string, body: () => unknown) => { db.inTransaction = true; try { return body(); } finally { db.inTransaction = false; } };
      throw new Error(`Unexpected session ${String(key)}`);
    } });
    const primitive = vi.fn(() => ({ status: 'cancelling', revision: 2, changed: true, stopOperationId: 'stop' }) as ExecutionCancelResult);
    const original = executionAccess.createSqliteExecutionAccess;
    const access = vi.spyOn(executionAccess, 'createSqliteExecutionAccess').mockImplementation((...args) => ({ ...original(...args),
      getExecutionRunInTransaction: () => ({ id: 'r', status: 'running', revision: 1 }) as RunRecord,
      requestExecutionCancelInTransaction: primitive }));
    const decide = vi.spyOn(runModel, 'decideRunTransition');
    try {
      const atomic = createSqliteAtomicCommandStore(session, {}, { runStop: true });
      atomic.transact('execution.cancel', tx => tx.requestExecutionCancel({ projectId: 'p', targetKind: 'run', targetId: 'r', expectedRevision: 1, commandId: 'cmd' }));
      expect(decide).toHaveBeenCalledWith('running', { type: 'stop' }, expect.anything());
      expect(primitive).toHaveBeenCalledOnce();
    } finally { access.mockRestore(); decide.mockRestore(); }
  });
  it('rejects a late completion belonging to the old execution identity', async () => {
    const h = harness();
    h.setCurrent({ ...h.attempt, ...h.fields, executionVersion: 2 } as AttemptRecord);
    const outcome = await createExecutionStopControl({ ...h.deps, stopRuntime: vi.fn(async () => completion) }).stop(request);
    expect(outcome).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(h.quarantine).toHaveBeenCalled();
  });
  it('rejects identity drift while evidence publication is outside the settlement transaction', async () => {
    const h = harness();
    const service = createExecutionStopControl({ ...h.deps, stopRuntime: async () => completion,
      publishEvidence: async () => { h.setCurrent({ ...h.fields, executionVersion: 2 } as AttemptRecord); return 'evidence'; } });
    await expect(service.stop(request)).rejects.toMatchObject({ details: { reason: 'model_facts_conflict' } });
    expect(h.settle).not.toHaveBeenCalled();
  });
  it('resource probe failure cannot become no-process success for an inactive Attempt', async () => {
    const h = harness(); h.fields.status = 'failed'; h.read.mockImplementation(() => { throw new Error('identity probe failed'); });
    const outcome = await createExecutionStopControl(h.deps).stop(request);
    expect(outcome).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
  });
  it('adapts trusted stop observations to the central model before settlement', async () => {
    const h = harness(); const decide = vi.spyOn(runModel, 'decideRunTransition');
    try {
      await createExecutionStopControl({ ...h.deps, runStopModel: true }).stop(request);
      expect(decide).toHaveBeenCalledWith('stopping', { type: 'stop-observed' }, expect.objectContaining({ gates: { stop: expect.objectContaining({ result: 'blocked' }) } }));
    } finally { decide.mockRestore(); }
  });
  it('coalesces duplicate stop while runtime completion is behind a barrier', async () => {
    const h = harness(); const stop = deferred<ExecutionCompletion | null>(); const runtime = vi.fn(() => stop.promise);
    const service = createExecutionStopControl({ ...h.deps, stopRuntime: runtime });
    const first = service.stop(request); const second = service.stop(request);
    expect(h.settle).not.toHaveBeenCalled(); expect(runtime).toHaveBeenCalledOnce();
    stop.resolve(completion);
    expect(await first).toMatchObject({ stopConfirmed: true }); expect(await second).toEqual(await first);
    expect(h.settle).toHaveBeenCalledOnce();
  });
  it.each([null, false])('unknown or negative stop proof (%s) cannot become model stopped', stopConfirmed => {
    const h = harness();
    for (const field of ['processesStopped', 'recordsSettled', 'resourcesReleasable'] as const) {
      const progress = { requestAccepted: true, processesStopped: true, recordsSettled: true, resourcesReleasable: true, [field]: stopConfirmed };
      expect(decideStopObservation(h.operation, progress, 'evidence', 200)).toMatchObject({ kind: 'rejected', reason: 'stop_not_confirmed' });
    }
    expect(decideStopObservation(h.operation, { requestAccepted: true, processesStopped: true, recordsSettled: true, resourcesReleasable: true }, 'evidence', 200)).toMatchObject({ kind: 'allowed', target: 'stopped', next: { kind: 'none' } });
  });
  it.each(['persisted', 'recordingFlushed', 'stopConfirmed'] as const)('incomplete %s retains isolation', async field => {
    const h = harness();
    const outcome = await createExecutionStopControl({ ...h.deps, runStopModel: true,
      stopRuntime: async () => ({ ...completion, [field]: false }) }).stop(request);
    expect(outcome).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(h.quarantine).toHaveBeenCalledOnce();
  });
  it('Verifier unconfirmed overrides an otherwise settled Runtime', async () => {
    const h = harness();
    const outcome = await createExecutionStopControl({ ...h.deps, runStopModel: true, stopRuntime: async () => completion,
      verifiers: { ...h.deps.verifiers, stop: async () => [{ key: { projectId: 'p', runId: 'r', batchId: 'v', attemptId: 'a', executionVersion: 1, operation: 'verify' }, state: 'unconfirmed', stopConfirmed: false, checks: [], gaps: ['verifier_stop_unconfirmed'] }] } }).stop(request);
    expect(outcome).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(h.quarantine).toHaveBeenCalledOnce();
  });
  it('graceful drain preserves current Run facts and never grants success or recovery', () => {
    for (const status of ['running', 'cancelling', 'interrupted', 'failed', 'succeeded']) {
      const facts = { phase: 'persisted', run: { id: 'r', status } } as const;
      const before = structuredClone(facts);
      expect(observeRunShutdown(facts, 200)).toBe({ running: 'running', cancelling: 'stopping', interrupted: 'interrupted', failed: 'failed', succeeded: 'completed' }[status]);
      expect(facts).toEqual(before);
    }
    expect(() => observeRunShutdown({ phase: 'persisted', run: { id: 'r', status: 'cancelled' } }, 200)).toThrow();
  });
});

function hostHarness(awaitQuiesce: (budget: number) => Promise<{ confirmed: boolean; pending: readonly string[] }>) {
  let state: LifecycleState = 'ready'; const events: string[] = [];
  const gate = { enterQuiesce: vi.fn(() => ({ accepted: 1 })), awaitQuiesce };
  const controller = createHostStopController({ activityGate: gate, quiesceBudgetMs: 10,
    getLifecycleState: () => state, setLifecycleState: next => { state = next; events.push(next); },
    prepareTeardown: async () => { events.push('close-listener-core'); }, releaseAfterTeardown: async () => { events.push('release-lock'); } });
  return { controller, events, gate, state: () => state };
}
describe('F-006 Host drain and signals', () => {
  it('quiesce timeout retains lock and permits only an explicit later retry', async () => {
    vi.useFakeTimers();
    try {
      let confirmed = false;
      const h = hostHarness(budget => new Promise(resolve => { setTimeout(() => resolve({ confirmed, pending: confirmed ? [] : ['a'] }), budget); }));
      const first = h.controller.requestSignalShutdown();
      await vi.advanceTimersByTimeAsync(10);
      expect(await first).toBe('unconfirmed'); expect(h.events).toEqual(['quiescing']); expect(h.state()).toBe('quiescing');
      confirmed = true; const retry = h.controller.requestSignalShutdown(); await vi.advanceTimersByTimeAsync(10);
      expect(await retry).toBe('completed'); expect(h.events).toEqual(['quiescing', 'close-listener-core', 'release-lock']);
      expect(h.gate.enterQuiesce).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it.each(['SIGTERM', 'SIGINT'] as const)('%s exits only after the drain barrier; no duplicate teardown', async signal => {
    const barrier = deferred<{ confirmed: boolean; pending: readonly string[] }>();
    const h = hostHarness(() => barrier.promise); const exit = vi.fn();
    const previous = new Set(process.listeners(signal));
    const otherSignal = signal === 'SIGTERM' ? 'SIGINT' : 'SIGTERM';
    const previousOther = new Set(process.listeners(otherSignal));
    wireHostSignalShutdown(h.controller, exit);
    const handler = process.listeners(signal).find(listener => !previous.has(listener))!;
    try {
      handler(signal); await Promise.resolve();
      expect(h.events).toEqual(['quiescing']); expect(exit).not.toHaveBeenCalled();
      expect(await h.controller.requestSignalShutdown()).toBe('already_in_progress');
      barrier.resolve({ confirmed: true, pending: [] }); await h.controller.whenSettled(); await Promise.resolve();
      expect(h.events).toEqual(['quiescing', 'close-listener-core', 'release-lock']); expect(exit).toHaveBeenCalledOnce();
    } finally {
      for (const listener of process.listeners(signal)) if (!previous.has(listener)) process.removeListener(signal, listener);
      for (const listener of process.listeners(otherSignal)) if (!previousOther.has(listener)) process.removeListener(otherSignal, listener);
    }
  });
});
