import { createWorkResourceStopVerifier } from '../../../../packages/core/src/application/work-resource-stop.ts';
import type { WorkResourceSnapshot } from '../../../../packages/core/src/ports/work-resources.ts';
import { createExecutionDrain } from '../../../../packages/core/src/application/execution-drain.ts';
import { createHostStopController } from '../../../../packages/host/src/runtime/host-stop.ts';
import { superviseExecution } from '../../../../packages/core/src/application/execution-supervision.ts';
import type { RuntimeSession } from '../../../../packages/core/src/application/runtime-execution.ts';
import type { RuntimeExecutionResult, RuntimeStopEvidence } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { piRequest } from '../../../helpers/p04-1/pi-adapter-fixture.ts';
import { WorkEvidenceRecordingError, type WorkEvidenceRecordingOutcome } from '../../../../packages/core/src/application/work-evidence-recorder.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionStopControl, type ExecutionStopControlDeps } from '../../../../packages/core/src/application/execution-stop-control.ts';
import type { AttemptRecord } from '../../../../packages/core/src/ports/attempt-store.ts';
import type { AtomicCommandStore, CommandTransaction } from '../../../../packages/core/src/ports/atomic-commands.ts';
import type { ExecutionStopOperationRecord } from '../../../../packages/core/src/ports/execution-store.ts';
import type { ExecutionCompletion } from '../../../../packages/core/src/application/execution-supervision.ts';
import type { VerificationStopEvidence } from '../../../../packages/core/src/ports/verification-stop.ts';
import * as attemptAccess from '../../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import * as atomicAccess from '../../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import * as verificationAccess from '../../../../packages/core/src/adapters/sqlite/verification-store.ts';
import * as artifactVerify from '../../../../packages/core/src/application/artifact-verify.ts';
import { assembleWorkTaskVerification } from '../../../../packages/core/src/adapters/work-task-verification.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function view<T extends object>(fields: object): T {
  return new Proxy({} as T, { get: (_target, key) => {
    if (Object.hasOwn(fields, key)) return Reflect.get(fields, key);
    throw new Error(`Unexpected view read: ${String(key)}`);
  } });
}
function fixture() {
  const fields = { id: 'a', projectId: 'p', featureId: 'f', taskId: 't', runId: 'r', owner: 'owner',
    hostInstanceId: 'host', executionVersion: 1, status: 'executing', executionStage: 'runtime',
    diagnosticRef: null, exitCode: null };
  const attempt = view<AttemptRecord>(fields);
  const operation: ExecutionStopOperationRecord = { id: 'stop', projectId: 'p', revision: 1, commandId: 'cmd',
    targetKind: 'run', targetId: 'r', batchId: 'b', featureId: null, runId: 'r', reason: 'user_cancel',
    status: 'stopping', requestedAtUtcMs: 100, settledAtUtcMs: null, createdAtUtcMs: 100, updatedAtUtcMs: 100,
    evidenceRef: null, stopConfirmed: null, forced: null, checkedAtUtcMs: null };
  const snapshot = { identity: { projectId: 'p', attemptId: 'a', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
    invocationId: 'inv', processIdentity: null, leases: [] };
  const settle = vi.fn(); const quarantine = vi.fn(() => snapshot);
  const transaction = view<CommandTransaction>({ settleExecutionStop: settle, interruptAttemptForStop: () => true,
    getExecutionRun: () => ({ status: 'cancelling' }) });
  const atomic = view<AtomicCommandStore>({ getExecutionStopOperation: () => ({ ...operation }),
    transact: (_name: string, body: (tx: CommandTransaction) => unknown) => body(transaction) });
  const deps: ExecutionStopControlDeps = { atomic,
    attempts: { getAttempt: () => attempt, listActiveAttempts: () => [attempt], listAttemptsWithLeases: () => [] },
    resources: { read: () => snapshot, quarantineInTransaction: quarantine }, stopRuntime: async () => null,
    verifiers: { stop: async () => [], begin: () => { throw new Error('unexpected begin'); } },
    publishEvidence: vi.fn(async () => 'evidence'), nowUtcMs: () => 200 };
  return { deps, fields, operation, settle, quarantine, snapshot };
}
const request = { projectId: 'p', stopOperationId: 'stop' };
const completion: ExecutionCompletion = { stopConfirmed: true, persisted: true, retained: true, error: null, recordingFlushed: true };
const verifier: VerificationStopEvidence = { key: { projectId: 'p', runId: 'r', batchId: 'checks', attemptId: 'a', executionVersion: 1,
  operation: 'TaskVerification.local' }, state: 'stopped', stopConfirmed: true, checks: [], gaps: [] };
afterEach(() => vi.restoreAllMocks());

describe('F-005 fenced Harness stopping', () => {
  it.each(['projectId', 'runId', 'executionVersion'] as const)('rejects verifier proof from a different %s', async field => {
    const f = fixture(); f.fields.status = 'verifying';
    const evidence = { ...verifier, key: { ...verifier.key, [field]: field === 'executionVersion' ? 2 : 'old' } };
    const result = await createExecutionStopControl({ ...f.deps,
      verifiers: { ...f.deps.verifiers, stop: async () => [evidence] } }).stop(request);
    expect(result).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(result!.evidence.gaps).toContain('verifier_identity_unverified');
  });
  it('rejects a resource view from another execution generation', async () => {
    const f = fixture(); f.snapshot.identity.executionVersion = 2;
    const result = await createExecutionStopControl({ ...f.deps, stopRuntime: async () => completion }).stop(request);
    expect(result).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(result!.evidence.gaps).toContain('work_resource_identity_unverified');
  });
  it('accepts the current verification stage proof when Runtime has no active handle', async () => {
    const f = fixture(); f.fields.status = 'verifying'; f.fields.executionStage = 'verification';
    const result = await createExecutionStopControl({ ...f.deps,
      verifiers: { ...f.deps.verifiers, stop: async () => [verifier] } }).stop(request);
    expect(result).toMatchObject({ stopConfirmed: true, operationStatus: 'stopped' });
  });
  it('does not infer stop from terminal state and absent or expired leases', async () => {
    const f = fixture(); f.fields.status = 'failed';
    const result = await createExecutionStopControl(f.deps).stop(request);
    expect(result).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(result!.evidence.gaps).toContain('stop_not_observed');
  });
  it('does not let verifier proof replace required recording failure', async () => {
    const f = fixture(); f.fields.status = 'verifying';
    const result = await createExecutionStopControl({ ...f.deps,
      stopRuntime: async () => ({ ...completion, stopConfirmed: false, recordingFlushed: false, error: 'cleanup_unconfirmed' }),
      verifiers: { ...f.deps.verifiers, stop: async () => [verifier] } }).stop(request);
    expect(result).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
  });
  it('coalesces concurrent cancel and fences the publication/settlement race', async () => {
    const f = fixture(); const barrier = deferred<ExecutionCompletion | null>();
    const runtime = vi.fn(() => barrier.promise);
    const control = createExecutionStopControl({ ...f.deps, stopRuntime: runtime,
      publishEvidence: async () => { Object.assign(f.operation, { revision: 2 }); return 'evidence'; } });
    const one = control.stop(request); const two = control.stop(request);
    const outcomes = Promise.allSettled([one, two]);
    barrier.resolve(completion);
    const values = await outcomes;
    expect(runtime).toHaveBeenCalledOnce();
    expect(values[0]).toMatchObject({ status: 'rejected', reason: { details: { reason: 'model_facts_conflict' } } });
    expect(values[0]).toEqual(values[1]);
    expect(f.settle).not.toHaveBeenCalled();
  });
  it('keeps unknown process stop and cleanup failure uncertain despite cancel acceptance', async () => {
    const f = fixture();
    const result = await createExecutionStopControl({ ...f.deps,
      stopRuntime: async () => ({ ...completion, stopConfirmed: false, error: 'cleanup_unconfirmed' }) }).stop(request);
    expect(result).toMatchObject({ stopConfirmed: false, operationStatus: 'uncertain' });
    expect(f.settle).toHaveBeenCalledOnce();
  });
});

function supervision(recordingFailure?: WorkEvidenceRecordingError) {
  const result = deferred<PromiseSettledResult<RuntimeExecutionResult>>();
  const stopped = deferred<PromiseSettledResult<RuntimeStopEvidence>>();
  const recording = deferred<PromiseSettledResult<WorkEvidenceRecordingOutcome>>();
  const cancel = vi.fn(async () => ({ accepted: true, reason: null }));
  const stop = vi.fn(async () => ({ schemaVersion: 1 as const, confirmed: false, checkedAtUtc: '2026-01-01T00:00:00.000Z', detail: null }));
  const retain = vi.fn(async () => {}); const quarantine = vi.fn();
  const routeFailure = vi.fn(async () => true);
  const settle = vi.fn(async () => ({ disposition: 'applied' as const, attemptId: 'attempt-1', reason: null,
    waitingFor: null, runtimeCompleted: false, stopConfirmed: true, eventId: null, resultSaved: true, status: 'failed' as const }));
  const runtime = view<RuntimeSession>({ cancel, stop });
  const work = superviseExecution({ request: piRequest(), runtime, controller: new AbortController(), result: result.promise,
    stopped: stopped.promise, recording: recording.promise, options: { stopWaitMs: 5, drainWaitMs: 5, closeWaitMs: 5, retain, routeFailure },
    settlement: { settle }, quarantine, evidenceRef: () => 'evidence', timeoutMs: 100,
    timeoutReason: 'parent_deadline', timeoutLayer: 'run', timeoutLimitMs: 100, deadlineUtcMs: 300, nowUtcMs: () => 200 });
  const finish = (confirmed = true, includeRecording = true) => {
    stopped.resolve({ status: 'fulfilled', value: { schemaVersion: 1, confirmed, checkedAtUtc: '2026-01-01T00:00:00.000Z', detail: null } });
    result.resolve({ status: 'fulfilled', value: { schemaVersion: 1, terminal: 'completed', reason: null,
      exitCode: 0, signal: null, durationMs: 100, usage: null, lastEventSequence: 0 } });
    if (includeRecording) recording.resolve(recordingFailure ? { status: 'rejected', reason: recordingFailure }
      : { status: 'fulfilled', value: view<WorkEvidenceRecordingOutcome>({ status: 'complete' }) });
  };
  return { work, cancel, stop, retain, quarantine, routeFailure, settle, finish };
}
describe('F-005 supervision control facts', () => {
  afterEach(() => vi.useRealTimers());
  it('distinguishes cancellation acceptance from stopped confirmation and coalesces controls', async () => {
    const h = supervision();
    h.work.stop('user_cancelled'); h.work.stop('user_cancelled');
    await Promise.resolve(); await Promise.resolve();
    expect(h.cancel).toHaveBeenCalledOnce(); expect(h.stop).toHaveBeenCalledOnce();
    expect(h.settle).not.toHaveBeenCalled();
    h.finish(false);
    expect(await h.work.completion).toMatchObject({ stopConfirmed: false, retained: false });
    expect(h.quarantine).toHaveBeenCalled(); expect(h.retain).not.toHaveBeenCalled();
  });
  it('records the parent deadline layer without converting timeout into a user cancel', async () => {
    vi.useFakeTimers(); const h = supervision();
    await vi.advanceTimersByTimeAsync(100); h.finish();
    await vi.runAllTimersAsync(); await h.work.completion;
    expect(h.settle).toHaveBeenCalledWith(expect.objectContaining({ control: expect.objectContaining({
      reason: 'parent_deadline', timeout: expect.objectContaining({ layer: 'run', stage: 'runtime', limitMs: 100 }) }) }));
  });
  it('retains isolation on required recording failure even after confirmed process cleanup', async () => {
    const h = supervision(new WorkEvidenceRecordingError('event_publish_failed', 'required storage failed', {
      watermark: null, gaps: ['missing_record'], safeStopRequired: true, cleanupStatus: 'confirmed' }));
    h.finish();
    expect(await h.work.completion).toMatchObject({ stopConfirmed: true, retained: false, recordingFlushed: false });
    expect(h.quarantine).toHaveBeenCalled(); expect(h.retain).not.toHaveBeenCalled();
    expect(h.routeFailure).not.toHaveBeenCalled();
  });
  it('does not release occupancy when recording never settles within the drain budget', async () => {
    vi.useFakeTimers(); const h = supervision(); h.finish(true, false);
    await vi.runAllTimersAsync();
    expect(await h.work.completion).toMatchObject({ retained: false, recordingFlushed: false });
    expect(h.quarantine).toHaveBeenCalled(); expect(h.retain).not.toHaveBeenCalled();
  });
  it('does not route graceful service close into a new repair attempt', async () => {
    const h = supervision(); h.work.stop('service_close'); h.finish();
    await h.work.completion;
    expect(h.routeFailure.mock.calls.length).toBe(0);
  });
});

describe('F-005 supervised resource evidence', () => {
  it.each(['child_unknown', 'cleanup_failed'] as const)('retains identities and refuses a release token for %s', async failure => {
    const identity = { projectId: 'p', attemptId: 'a', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 };
    const parent = { launchId: 'parent', pid: 100, processGroupId: 100, startTime: 'parent-start' };
    const child = { launchId: 'child', pid: 101, processGroupId: 101, startTime: 'child-start' };
    const snapshot: WorkResourceSnapshot = { identity, invocationId: 'inv', processIdentity: parent,
      managedProcesses: [{ kind: 'mcp', projectId: 'p', sessionId: 's', serverId: 'tool', invocationId: 'inv', executionVersion: 1,
        processIdentity: child }], leases: ['global', 'project', 'workspace'].map(resourceKey => ({
        id: resourceKey, createdAtUtcMs: 100, updatedAtUtcMs: 100, revision: 1, projectId: 'p', resourceKey,
        resourceKind: 'workspace', ownerKind: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1,
        state: 'quarantined', leaseUntilUtcMs: 1, processIdentity: null })) };
    const before = structuredClone(snapshot);
    const recoverStop = vi.fn(async (process: typeof parent) => ({ confirmed: failure !== 'child_unknown' || process.launchId !== 'child' }));
    const finalize = vi.fn(async () => { throw new Error('cleanup failed'); });
    const verifier = createWorkResourceStopVerifier({ process: { recoverStop }, finalize });
    expect(await verifier.verify(snapshot)).toBeNull();
    expect(recoverStop).toHaveBeenCalledWith(parent); expect(recoverStop).toHaveBeenCalledWith(child);
    expect(snapshot).toEqual(before);
    expect(() => verifier.inspect({})).toThrow('Unverified stop evidence');
    expect(finalize.mock.calls.length).toBe(failure === 'child_unknown' ? 0 : 1);
  });
});

describe('F-005 Host graceful drain', () => {
  afterEach(() => vi.useRealTimers());
  it('closes admission once and waits for current verification and commit without cancelling them', async () => {
    vi.useFakeTimers();
    let pending = ['a'];
    const enter = vi.fn(); const close = vi.fn(async () => ({ closed: true, pendingAttemptIds: [] }));
    const ports = { enter, pending: () => pending, close };
    const drain = createExecutionDrain(ports);
    let state: 'ready' | 'quiescing' | 'stopping' = 'ready';
    const teardown = vi.fn(async () => {}); const release = vi.fn(async () => {});
    const host = createHostStopController({ activityGate: drain, quiesceBudgetMs: 100,
      getLifecycleState: () => state, setLifecycleState: next => { state = next; },
      prepareTeardown: teardown, releaseAfterTeardown: release });
    const stop = host.requestSignalShutdown();
    await vi.advanceTimersByTimeAsync(25);
    expect(close).not.toHaveBeenCalled(); expect(teardown).not.toHaveBeenCalled();
    pending = []; // Only the current Task's independently observed completion clears this view.
    await vi.advanceTimersByTimeAsync(25);
    expect(await stop).toBe('completed');
    expect(enter).toHaveBeenCalledOnce(); expect(teardown).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce();
  });
  it('keeps unknown writers pending at the budget boundary and supports a later explicit retry', async () => {
    vi.useFakeTimers(); let pending = ['a'];
    const ports = { enter: vi.fn(), pending: () => pending,
      close: vi.fn(async () => ({ closed: true, pendingAttemptIds: [] })) };
    const drain = createExecutionDrain(ports);
    drain.enterQuiesce(); drain.enterQuiesce();
    const first = drain.awaitQuiesce(50); await vi.advanceTimersByTimeAsync(50);
    expect(await first).toEqual({ confirmed: false, pending: ['a'] });
    expect(ports.enter).toHaveBeenCalledOnce();
    pending = [];
    expect(await drain.awaitQuiesce(50)).toEqual({ confirmed: true, pending: [] });
  });
});

describe('F-005 pause boundary through the real Verifier assembly', () => {
  it.each(['run', 'batch'])('allows the current Task to reach frozen verification inputs after %s pause', async target => {
    const attempt = view<AttemptRecord>({ id: 'a', projectId: 'p', featureId: 'f', taskId: 't', runId: 'r',
      owner: 'owner', hostInstanceId: 'host', status: 'verifying', inputSnapshot: { group: { snapshot: { artifactId: 'snapshot' } } } });
    vi.spyOn(attemptAccess, 'createSqliteAttemptAccess').mockReturnValue(view({ getAttempt: () => attempt }));
    vi.spyOn(verificationAccess, 'createSqliteVerificationStore').mockReturnValue(view({}));
    const tx = view<CommandTransaction>({ getExecutionRun: () => ({ batchId: 'b', status: target === 'run' ? 'pausing' : 'running',
      pauseRequestedAtUtcMs: target === 'run' ? 100 : null, startedAtUtcMs: 100, elapsedMs: 0, runTimeLimitMs: 10000 }),
    getExecutionBatch: () => ({ status: target === 'batch' ? 'pausing' : 'running', pauseRequestedAtUtcMs: target === 'batch' ? 100 : null,
      deadlineAtUtcMs: 10000 }) });
    vi.spyOn(atomicAccess, 'createSqliteAtomicCommandStore').mockReturnValue(view({
      transact: (_name: string, body: (tx: CommandTransaction) => unknown) => body(tx) }));
    const read = vi.fn(async () => { throw new Error('frozen_input_barrier'); });
    vi.spyOn(artifactVerify, 'createArtifactVerifier').mockReturnValue(view({ readVerifiedContent: read }));
    const service = assembleWorkTaskVerification(view<Parameters<typeof assembleWorkTaskVerification>[0]>({
      session: {}, artifacts: {}, files: {}, ownerId: 'owner', hostInstanceId: 'host', nowUtcMs: () => 200 }));
    await expect(service.execute('p', 'a')).rejects.toThrow('frozen_input_barrier');
    expect(read).toHaveBeenCalledWith('p', 'snapshot');
    await service.close();
  });
});
