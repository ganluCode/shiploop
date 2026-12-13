import { describe, expect, it, vi } from 'vitest';
import { createWorkScheduler } from '../../../packages/core/src/application/work-scheduler.ts';
import { PublicError } from '../../../packages/core/src/ports/commands.ts';
import { createSqliteSchedulerStore } from '../../../packages/core/src/adapters/sqlite/scheduler-store.ts';
import { createSqliteTaskDagStore } from '../../../packages/core/src/adapters/sqlite/task-dag-store.ts';
import { createTaskDagService } from '../../../packages/core/src/application/task-dag.ts';
import { openClaimFixture } from '../../helpers/p03-4/task-claim-fixture.ts';
import { NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { persistVerifiedPassFixture } from '../../helpers/p03-4/task-dag-state-fixture.ts';

function schedulerOptions(f: Awaited<ReturnType<typeof openClaimFixture>>) {
  return { store: createSqliteSchedulerStore(f.box.session, { nowUtcMs: () => NOW }),
    dag: createTaskDagService({ store: createSqliteTaskDagStore(f.box.session), nowMs: () => NOW }),
    intervalMs: 100, pageSize: 1, maxPages: 1, maxWakeups: 2 };
}

// A clock with explicit callbacks avoids wall-clock waits and leaked services.
function manualTimers() {
  let next = 0;
  const callbacks = new Map<number, () => void>();
  return { callbacks, setTimeout(callback: () => void, _delay: number) {
    const id = ++next; callbacks.set(id, callback); return id;
  }, clearTimeout(handle: unknown) { callbacks.delete(handle as number); },
  fire() {
    const [id, callback] = callbacks.entries().next().value!;
    callbacks.delete(id); callback();
  } };
}

describe('F-006 bounded Work Scheduler', () => {
  it.each(['paused', 'pausing', 'cancelling'])('preserves %s control intent against late preparation diagnostics', async status => {
    const f = await openClaimFixture();
    try {
      f.box.session.database.prepare('UPDATE runs SET status=?,reason=?,pause_requested_at=? WHERE id=?')
        .run(status, 'user_pause', NOW, f.ids.runId);
      const before = f.box.session.database.prepare('SELECT reason,revision FROM runs WHERE id=?').get(f.ids.runId);
      schedulerOptions(f).store.recordRunReason(f.ids.projectId, f.ids.runId, 'execution_not_current');
      expect(f.box.session.database.prepare('SELECT reason,revision FROM runs WHERE id=?').get(f.ids.runId)).toEqual(before);
    } finally { f.box.close(); }
  });
  function minimalRun(status: 'queued' | 'running' = 'queued') {
    return { id: 'r-1', createdAtUtcMs: NOW, projectId: 'p-1', revision: 1, updatedAtUtcMs: NOW,
      batchId: 'b-1', featureId: 'f-1', purpose: 'execute', labels: [], inputSnapshot: {}, configSnapshot: {},
      status, scopeDigest: 'scope', workKey: 'work', dispatchOrdinal: 0, maxAttemptsPerRun: 1,
      runTimeLimitMs: 60_000, attemptsCreated: 0, reason: null, startedAtUtcMs: null, endedAtUtcMs: null,
      pauseRequestedAtUtcMs: null } as const;
  }

  it('hands an integration repair Run to its consumer before beforeRun or the coding DAG', async () => {
    const run = minimalRun();
    const beforeRun = vi.fn();
    const consume = vi.fn(async () => true);
    const store = {
      listActiveRuns: () => ({ runs: [{ projectId: run.projectId, runId: run.id }], hasMore: false, nextCursor: null }),
      readRun: () => run,
      recordRunReason: vi.fn(),
      isFinalVerificationHandoffClaimed: () => false,
      recordFinalVerificationHandoff: () => false,
    } as never;
    const scheduler = createWorkScheduler({ store, dag: { evaluate: () => ({ reason: 'ready', readyTaskIds: ['t-1'] }) } as never,
      integrationRepair: { consume }, beforeRun });
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({ reason: 'repair_consumer_handed_off', claimed: false });
      expect(consume).toHaveBeenCalledWith({ projectId: 'p-1', runId: 'r-1' });
      expect(beforeRun).not.toHaveBeenCalled();
    } finally { await scheduler.close(); }
  });

  it('keeps the normal beforeRun and coding path when no integration repair is consumed', async () => {
    const run = minimalRun();
    const beforeRun = vi.fn();
    const consume = vi.fn(async () => false);
    const store = {
      listActiveRuns: () => ({ runs: [{ projectId: run.projectId, runId: run.id }], hasMore: false, nextCursor: null }),
      readRun: () => run,
      recordRunReason: vi.fn(),
      isFinalVerificationHandoffClaimed: () => false,
      recordFinalVerificationHandoff: () => false,
    } as never;
    const scheduler = createWorkScheduler({ store, dag: { evaluate: () => ({ reason: 'ready', readyTaskIds: ['t-1'] }) } as never,
      integrationRepair: { consume }, beforeRun });
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({ reason: 'scheduler_capability_missing', claimed: false });
      expect(consume).toHaveBeenCalledTimes(1);
      expect(beforeRun).toHaveBeenCalledWith({ projectId: 'p-1', runId: 'r-1' });
    } finally { await scheduler.close(); }
  });

  it('retains integration repair failure instead of reporting a handoff or entering coding', async () => {
    const f = await openClaimFixture();
    const beforeRun = vi.fn();
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), beforeRun,
      integrationRepair: { consume: async () => { throw new PublicError('conflict', 'integration.repair', undefined,
        { details: { reason: 'connection_interrupted' } }); } } });
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({ reason: 'scheduler_exception', diagnostic: 'connection_interrupted' });
      expect(beforeRun).not.toHaveBeenCalled();
      expect(f.box.session.database.prepare('SELECT reason FROM runs').get()).toEqual({ reason: 'connection_interrupted' });
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
    } finally { await scheduler.close(); f.box.close(); }
  });

  it('retains dependency preparation failure without claiming or overwriting its cause', async () => {
    const f=await openClaimFixture();
    const prepareClaim=vi.fn();
    const scheduler=createWorkScheduler({...schedulerOptions(f),claims:f.store(),prepareClaim,
      consumeClaim:async()=>undefined,beforeRun:async()=>{throw new PublicError('conflict','integration.prepare',undefined,
        {details:{reason:'integration_workspace_changed'}});}});
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({reason:'scheduler_exception',diagnostic:'integration_workspace_changed'});
      expect(prepareClaim).not.toHaveBeenCalled();
      expect(f.box.session.database.prepare('SELECT reason FROM runs').get()).toEqual({reason:'integration_workspace_changed'});
      expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({n:0});
    }finally{await scheduler.close();f.box.close();}
  });

  it('persists the public preparation failure reason without creating an attempt', async () => {
    const f = await openClaimFixture();
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), claims: f.store(),
      prepareClaim: async () => { throw new PublicError('conflict', 'planning.input.prepare', undefined,
        { details: { reason: 'code_baseline_unavailable' } }); },
      consumeClaim: async () => undefined });
    try {
      const result = await scheduler.scan();
      expect(result.runs[0]).toMatchObject({ reason: 'claim_rejected', diagnostic: 'code_baseline_unavailable' });
      expect(f.box.session.database.prepare('SELECT reason FROM runs').get())
        .toEqual({ reason: 'code_baseline_unavailable' });
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
    } finally { await scheduler.close(); f.box.close(); }
  });
  it('discovers a lost wakeup from SQLite and persists a capability gap without claiming', async () => {
    const f = await openClaimFixture();
    const scheduler = createWorkScheduler(schedulerOptions(f));
    try {
      const claim = vi.spyOn(f.store(), 'claimTask');
      const result = await scheduler.scan();
      expect(result.runs).toHaveLength(1);
      expect(result.runs[0]).toMatchObject({ runId: f.ids.runId, reason: 'scheduler_capability_missing',
        capabilityGaps: ['workspace_input_preparation', 'committed_claim_consumer'] });
      expect(scheduler.inspect(f.ids.projectId, f.ids.runId)!).toMatchObject({ runId: f.ids.runId, reason: 'scheduler_capability_missing' });
      expect(f.box.session.database.prepare('SELECT reason, status FROM runs').get())
        .toEqual({ reason: 'scheduler_capability_missing', status: 'queued' });
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
      expect(claim).not.toHaveBeenCalled();
      const before = f.snapshot();
      await scheduler.scan();
      expect(f.snapshot()).toEqual(before);
    } finally { await scheduler.close(); f.box.close(); }
  });

  it('coalesces wakes and reentrant scans and consumes a fresh receipt only after commit', async () => {
    const f = await openClaimFixture([[], []]);
    const claims = f.store();
    const consume = vi.fn(async (receipt) => {
      expect(f.box.session.database.inTransaction).toBe(false);
      expect(f.box.session.database.prepare('SELECT id FROM attempts WHERE id = ?').get(receipt.attempt.id))
        .toEqual({ id: receipt.attempt.id });
      expect(receipt.attempt.taskId).toBe('t-1');
      scheduler.wake(f.ids.projectId, f.ids.runId);
      expect(scheduler.scan()).toBe(scanning);
    });
    const claim = vi.spyOn(claims, 'claimTask');
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), claims,
      prepareClaim: async ({ taskId }) => f.input(Number(taskId.slice(2)) - 1), consumeClaim: consume });
    let scanning: ReturnType<typeof scheduler.scan>;
    try {
      scheduler.wake(f.ids.projectId, f.ids.runId);
      scheduler.wake(f.ids.projectId, f.ids.runId);
      scanning = scheduler.scan();
      expect(scheduler.scan()).toBe(scanning);
      await scanning;
      await scheduler.scan();
      expect(consume).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    } finally { await scheduler.close(); f.box.close(); }
  });

  it('emits one durable final-verification handoff and never marks the Run complete', async () => {
    const f = await openClaimFixture();
    const snapshot = f.input().inputSnapshot;
    persistVerifiedPassFixture(f.box, f.ids, 't-1', snapshot);
    const onHandoff = vi.fn(async () => undefined);
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), pageSize: 2, onHandoff });
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({ reason: 'all_passed', claimed: false,
        handoff: { handoffKey: `${f.ids.runId}:feature_final_verification` } });
      expect((await scheduler.scan()).runs[0]).toMatchObject({ reason: 'all_passed', handoff: null });
      expect(onHandoff).toHaveBeenCalledTimes(1);
      expect(f.box.session.database.prepare('SELECT status, reason FROM runs').get())
        .toEqual({ status: 'queued', reason: 'feature_final_verification_handed_off' });
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    } finally { await scheduler.close(); f.box.close(); }
  });
  it('preserves a consumer-owned pause reason when handoff acknowledgement is declined', async () => {
    const f = await openClaimFixture();
    persistVerifiedPassFixture(f.box, f.ids, 't-1', f.input().inputSnapshot);
    const store = schedulerOptions(f).store;
    const record = vi.spyOn(store, 'recordFinalVerificationHandoff');
    const onHandoff = vi.fn(async () => {
      store.recordRunReason(f.ids.projectId, f.ids.runId, 'closeout_policy_blocked');
      return { recordHandoff: false };
    });
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), store, onHandoff });
    try {
      expect((await scheduler.scan()).runs[0]).toMatchObject({ handoff: null });
      expect(record).not.toHaveBeenCalled();
      expect(f.box.session.database.prepare('SELECT reason FROM runs').get())
        .toEqual({ reason: 'closeout_policy_blocked' });
      expect(scheduler.handedOffCount()).toBe(0);
    } finally { await scheduler.close(); f.box.close(); }
  });

  it('re-scans after a synchronously empty scan instead of reusing the settled promise', async () => {
    const run = { projectId: 'p-1', runId: 'r-1', status: 'queued', featureId: 'f-1',
      inputSnapshot: { schemaVersion: 1 }, revision: 1 };
    let active = false;
    const listActiveRuns = vi.fn(() => ({
      runs: active ? [{ projectId: run.projectId, runId: run.runId }] : [],
      hasMore: false,
    }));
    const recordRunReason = vi.fn();
    const store = {
      listActiveRuns,
      readRun: () => run,
      recordRunReason,
      isFinalVerificationHandoffClaimed: () => false,
      recordFinalVerificationHandoff: () => false,
    } as never;
    const scheduler = createWorkScheduler({
      store,
      dag: { evaluate: () => ({ reason: 'all_passed', readyTaskIds: [] }) } as never,
    });
    try {
      expect((await scheduler.scan()).runs).toEqual([]);
      active = true;
      const second = await scheduler.scan();
      expect(listActiveRuns).toHaveBeenCalledTimes(2);
      expect(second.runs).toHaveLength(1);
      expect(recordRunReason).toHaveBeenCalledWith('p-1', 'r-1', 'scheduler_capability_missing');
    } finally {
      await scheduler.close();
    }
  });

  it('uses explicit compensation ticks and clears timers and queued wakes on close', async () => {
    const f = await openClaimFixture();
    const timers = manualTimers();
    const scheduler = createWorkScheduler({ ...schedulerOptions(f), timers });
    try {
      scheduler.start();
      expect(timers.callbacks.size).toBe(1);
      timers.fire();
      await scheduler.scan();
      expect(scheduler.inspect(f.ids.projectId, f.ids.runId)!.reason).toBe('scheduler_capability_missing');
      scheduler.wake(f.ids.projectId, f.ids.runId);
      await scheduler.close();
      expect(timers.callbacks.size).toBe(0);
      expect(scheduler.wake(f.ids.projectId, f.ids.runId)).toBe(false);
      expect((await scheduler.scan()).closed).toBe(true);
      expect(f.box.session.database.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
    } finally { await scheduler.close(); f.box.close(); }
  });
});
