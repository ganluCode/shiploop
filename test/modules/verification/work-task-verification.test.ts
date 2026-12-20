import { describe, it, expect, vi } from 'vitest';
import { createWorkTaskVerificationConsumer } from '../../../packages/core/src/application/work-task-verification.ts';
import type { AttemptRecord } from '../../../packages/core/src/ports/attempt-store.ts';
import { selectFrozenTaskChecks, taskVerificationFailureReason, recordTaskVerificationFailure } from '../../../packages/core/src/adapters/work-task-verification.ts';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteAttemptAccess } from '../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import { createSqliteNotificationDeliveryStore } from '../../../packages/core/src/adapters/sqlite/notification-delivery-store.ts';
import { GitCommitProcessError } from '../../../packages/core/src/ports/controlled-git-commit.ts';
import { WorkspaceInspectionError } from '../../../packages/core/src/ports/workspace-inspector.ts';
import { StorageError } from '../../../packages/core/src/ports/errors.ts';
import { PublicError } from '../../../packages/core/src/ports/commands.ts';

describe('production Task verification consumer', () => {
  it('atomically records a visible pause after verification delivery fails, without duplicate events or releasing leases', async () => {
    const f = await openBindingFixture();
    try {
      const bound = f.claimAndLaunch('t-1');
      const a = bound.receipt.attempt;
      f.session.database.prepare("UPDATE attempts SET status='verifying',execution_stage='verification' WHERE id=?").run(a.id);
      f.session.database.prepare("UPDATE runs SET status='paused',reason='verification_not_assembled' WHERE id=?").run(f.runId);
      const attempt = createSqliteAttemptAccess(f.session).getAttempt(f.projectId, a.id);
      const error = new StorageError('conflict', 'Git.autoPush', 'private error text', { details: {
        reason: 'auto_push_failed_or_unknown', stage: 'push', causeReason: 'timeout', stopConfirmed: true, exitCode: null,
      } });
      const leases = f.session.database.prepare('SELECT * FROM workspace_leases ORDER BY id').all();
      const budget = f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches');
      recordTaskVerificationFailure(f.session, attempt, error, BINDING_NOW);
      recordTaskVerificationFailure(f.session, attempt, error, BINDING_NOW);
      expect(f.query('SELECT reason FROM runs WHERE id=?', f.runId)).toEqual({ reason: 'auto_push_push_timeout' });
      const events = f.session.database.prepare("SELECT payload FROM state_events WHERE aggregate_id=? AND event_type='execution.run.paused'").all(f.runId) as { payload: string }[];
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!.payload)).toEqual({ paused: true });
      expect(events[0]!.payload).not.toContain('private error text');
      const outbox = createSqliteNotificationDeliveryStore({ session: f.session, nowUtcMs: () => BINDING_NOW });
      outbox.projectNotificationBatch({ channelId: 'local-results', batchSize: 500 });
      const delivery = f.query("SELECT summary_json FROM notification_deliveries WHERE event_type='execution.run.paused'") as { summary_json: string };
      expect(JSON.parse(delivery.summary_json)).toMatchObject({ kind: 'run_paused', reason: 'auto_push_push_timeout', runId: f.runId });
      expect(f.session.database.prepare('SELECT * FROM workspace_leases ORDER BY id').all()).toEqual(leases);
      expect(f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches')).toEqual(budget);
      f.session.database.prepare("UPDATE runs SET reason='user_pause',pause_requested_at=? WHERE id=?").run(BINDING_NOW, f.runId);
      recordTaskVerificationFailure(f.session, attempt, error, BINDING_NOW);
      expect(f.query('SELECT reason FROM runs WHERE id=?', f.runId)).toEqual({ reason: 'user_pause' });
      f.session.database.prepare("UPDATE runs SET reason='verification_not_assembled',pause_requested_at=NULL WHERE id=?").run(f.runId);
      recordTaskVerificationFailure(f.session, { ...attempt, hostInstanceId: 'obsolete-host' }, error, BINDING_NOW);
      expect(f.query('SELECT reason FROM runs WHERE id=?', f.runId)).toEqual({ reason: 'verification_not_assembled' });
    } finally { f.close(); }
  });
  it('retains typed closeout failures without exposing arbitrary error text', () => {
    expect(taskVerificationFailureReason(new GitCommitProcessError('git_timeout', true))).toBe('task_commit_git_timeout');
    expect(taskVerificationFailureReason(new WorkspaceInspectionError('scan_timeout'))).toBe('workspace_inspection_scan_timeout');
    expect(taskVerificationFailureReason(new PublicError('resource_busy', 'test', undefined, { details: { reason: 'git_metadata_queue_timeout' } }))).toBe('git_metadata_queue_timeout');
    expect(taskVerificationFailureReason(new StorageError('conflict', 'test', 'private text', { details: { reason: 'source_changed' } }))).toBe('source_changed');
    expect(taskVerificationFailureReason(new Error('private text'))).toBe('verification_infrastructure_error');
  });
  it('excludes every Feature-only check and selects only the current Task checks', () => {
    const check = { kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
      environmentRef: null, timeout: 1000, required: true };
    const policy = { featureChecksByFeature: { f1: ['f1-unit'], f2: ['f2-unit'] },
      checkDefinitions: [
        { ...check, checkKey: 't1', scope: 'task', requirementRefs: ['task1'] },
        { ...check, checkKey: 't2', scope: 'task', requirementRefs: ['task2'] },
        { ...check, checkKey: 'f1-unit', scope: 'module', requirementRefs: [] },
        { ...check, checkKey: 'f2-unit', scope: 'module', requirementRefs: [] },
      ], fullFallback: { checkRefs: ['t1', 't2', 'f1-unit', 'f2-unit'] } };
    expect(selectFrozenTaskChecks(policy, 'task2').map(x => x.checkKey)).toEqual(['t2']);
    expect(() => selectFrozenTaskChecks(policy, 'missing')).toThrow(expect.objectContaining({ details: { reason: 'task_check_policy_missing' } }));
  });
  it('fails before model launch when the project has no local verification policy', () => {
    expect(() => selectFrozenTaskChecks(undefined)).toThrow(expect.objectContaining({
      details: { reason: 'task_check_policy_missing' },
    }));
  });

  it('does not select project-wide checks for a Task', () => {
    const check = { kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
      environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
    const selected = selectFrozenTaskChecks({ fullFallback: { checkRefs: ['local', 'full'] }, checkDefinitions: [
      { ...check, checkKey: 'local', scope: 'task' },
      { ...check, checkKey: 'full', scope: 'project' },
    ] });
    expect(selected.map(entry => entry.checkKey)).toEqual(['local']);
  });
  it('coalesces duplicate completion notifications and does not replay terminal Attempts', async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let status = 'verifying';
    const execute = vi.fn(async () => { await barrier; status = 'succeeded'; });
    const consumer = createWorkTaskVerificationConsumer({
      read: () => ({ projectId: 'p', id: 'a', status } as AttemptRecord), execute,
    });
    const first = consumer.execute('p', 'a');
    const second = consumer.execute('p', 'a');
    expect(second).toBe(first);
    release();
    await first;
    await consumer.execute('p', 'a');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-project identities without executing checks', async () => {
    const execute = vi.fn();
    const consumer = createWorkTaskVerificationConsumer({
      read: () => ({ projectId: 'other', id: 'a', status: 'verifying' } as AttemptRecord), execute,
    });
    await expect(consumer.execute('p', 'a')).rejects.toMatchObject({ kind: 'ownership' });
    expect(execute).not.toHaveBeenCalled();
  });
});
