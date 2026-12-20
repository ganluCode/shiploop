import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import { readPendingTaskVerification } from '../../../packages/core/src/adapters/sqlite/pending-task-verification.ts';
import { createSqliteVerificationStore } from '../../../packages/core/src/adapters/sqlite/verification-store.ts';

const fault = vi.hoisted(() => ({ enabled: true, checks: 0, stopUnknown: false, passiveProbes: 0,
  shutdownUnknown: false, testShutdown: false }));
vi.mock('../../../packages/core/src/adapters/work-execution.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/adapters/work-execution.ts')>();
  return { ...actual, assembleWorkExecution(input: Parameters<typeof actual.assembleWorkExecution>[0]) {
    return actual.assembleWorkExecution({ ...input, shutdownSafeProbe: async identity =>
      fault.shutdownUnknown ? false : await input.shutdownSafeProbe?.(identity) === true });
  } };
});
vi.mock('../../../packages/core/src/adapters/process/command-process.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/adapters/process/command-process.ts')>();
  return { ...actual, async observeCommandProcessStopped(...args: Parameters<typeof actual.observeCommandProcessStopped>) {
    fault.passiveProbes++;
    return fault.stopUnknown ? { confirmed: false } : actual.observeCommandProcessStopped(...args);
  } };
});
vi.mock('../../../packages/core/src/application/node-task-verification.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/application/node-task-verification.ts')>();
  return { ...actual, createNodeTaskVerificationExecutor(...args: Parameters<typeof actual.createNodeTaskVerificationExecutor>) {
    const executor = actual.createNodeTaskVerificationExecutor(...args);
    return { ...executor, async start(input: Parameters<typeof executor.start>[0]) {
      const result = await executor.start(input);
      fault.checks++;
      if (fault.testShutdown && fault.checks === 2) fault.shutdownUnknown = true;
      if (fault.enabled) throw new Error('interrupted after collecting checks');
      return result;
    } };
  } };
});

it.each(['online', 'restart', 'settled', 'settled-restart', 'settled-inconclusive', 'settled-source-changed',
  'settled-lease-skew', 'settled-recovery-error'])('resume recovers verification (%s)', async scenario => {
  const settled = scenario.startsWith('settled');
  const inconclusive = scenario === 'settled-inconclusive';
  const sourceChanged = scenario === 'settled-source-changed';
  fault.enabled = !settled; fault.checks = 0; fault.stopUnknown = false; fault.passiveProbes = 0;
  fault.shutdownUnknown = false; fault.testShutdown = scenario === 'online';
  const marker = join(process.env.TMPDIR ?? '/tmp', `shiploop-check-${randomUUID()}`);
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'local', scope: 'task', kind: 'command',
      argv: [process.execPath, '-e', `${settled ? `if (!require('node:fs').existsSync(${JSON.stringify(marker)})) process.exit(0);` : ''}console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}))`],
      cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] }],
      fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
    deliveryPolicy: { commitMode: 'task_and_feature',
      gitIdentity: { name: 'Verified User', email: 'verified@example.test', confirmed: true } },
  });
  let clockTick = 0;
  const options = { dataRoot: fixture.box.dataRoot,
    nowUtcMs: () => BINDING_NOW + (scenario === 'settled-lease-skew' ? clockTick++ : 0),
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1 as const, steps: [
        { op: 'write_file', path: 'README.md', content: 'verified work\n' },
        { op: 'tool_command', name: 'probe' }, { op: 'message', role: 'assistant', text: 'done' },
      ] } }),
  };
  let core = await openCoreApplication(options);
  const db = fixture.session.database;
  try {
    await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    await core.workExecution.scan();
    await expect.poll(() => db.prepare('SELECT status,reason FROM runs WHERE id=?').get(fixture.runId),
      { timeout: 60000 }).toMatchObject({ status: 'paused', reason: settled ? 'infrastructure_error' : 'verification_infrastructure_error' });
    if (settled && !inconclusive) writeFileSync(marker, 'ready');
    const starts = db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get();
    const attempts = db.prepare('SELECT id,execution_version FROM attempts').all();
    const history = db.prepare('SELECT id,status FROM verification_batches').all();
    const historicalAttempt = db.prepare('SELECT status,error_kind,diagnostic_ref,code_ref FROM attempts').get();
    const reservations = db.prepare('SELECT * FROM task_attempt_reservations').all();
    expect(history).toHaveLength(1);
    if (scenario === 'settled-lease-skew') {
      db.prepare(`UPDATE workspace_leases SET state='quarantined',
        lease_until=(SELECT a.lease_until-1 FROM attempts a WHERE a.id=workspace_leases.owner_id)`).run();
    }
    if (scenario === 'settled-recovery-error') {
      const store = createSqliteVerificationStore(fixture.session, { nowUtcMs: () => BINDING_NOW + 1 });
      const original = store.getVerificationBatch(fixture.projectId, (history[0] as { id: string }).id);
      const { id: _id, createdAtUtcMs: _created, updatedAtUtcMs: _updated,
        revision: _revision, status: _status, endedAtUtcMs: _ended, ...identity } = original;
      const batchId = randomUUID();
      const created = store.createVerificationBatch({ ...identity, batchId, operation: 'TaskVerification.settledRecovery' }).batch;
      store.finalizeVerificationBatch({ projectId: fixture.projectId, batchId,
        expectedRevision: created.revision, status: 'error', endedAtUtcMs: BINDING_NOW + 1 });
      expect(readPendingTaskVerification(fixture.session, fixture.projectId, fixture.runId)?.batchId).toBe(batchId);
    }
    if (scenario.endsWith('restart')) {
      await core.workExecution.close(); await core.close();
      core = await openCoreApplication({ ...options, workStartupRecoveryRequired: true });
      await core.workExecution.recover();
      await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    }
    fault.enabled = false;
    const run = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
    expect(readPendingTaskVerification(fixture.session, fixture.projectId, fixture.runId, run.revision), JSON.stringify({
      tasks: db.prepare('SELECT status,manual_block,execution_version FROM tasks').all(),
      batches: db.prepare('SELECT attempt_id,task_id,run_id,execution_version FROM verification_batches').all(),
    })).toBeDefined();
    if (scenario === 'online') {
      const rejected = async (revision = run.revision) => {
        expect(await core.executionResume.prepareExecutionResume(fixture.projectId,
          { runId: fixture.runId, batchId: null, recoveryOnly: true }, revision)).toMatchObject({ kind: 'not_resumable' });
        expect(fault.checks).toBe(1);
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
      };
      await rejected(run.revision + 1);
      const probes = fault.passiveProbes;
      fault.stopUnknown = true;
      try { await rejected(); } finally { fault.stopUnknown = false; }
      expect(fault.passiveProbes).toBeGreaterThan(probes);
      const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
      const path = join(workspace.canonical_path, 'README.md');
      const content = readFileSync(path);
      writeFileSync(path, 'source changed after runtime\n');
      try { await rejected(); } finally { writeFileSync(path, content); }
      db.prepare("UPDATE execution_batches SET status='paused'").run();
      try { await rejected(); } finally { db.prepare("UPDATE execution_batches SET status='queued'").run(); }
      db.prepare('UPDATE tasks SET manual_block=1').run();
      try { await rejected(); } finally { db.prepare('UPDATE tasks SET manual_block=0').run(); }
      db.prepare('UPDATE runs SET pause_requested_at=? WHERE id=?').run(BINDING_NOW, fixture.runId);
      try { await rejected(); } finally { db.prepare('UPDATE runs SET pause_requested_at=NULL WHERE id=?').run(fixture.runId); }
    }
    const command = { schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(BINDING_NOW).toISOString(),
      operation: 'execution.resume', scope: { kind: 'project', projectId: fixture.projectId }, expectedRevision: run.revision,
      payload: { runId: fixture.runId, batchId: null, recoveryOnly: true } };
    if (sourceChanged) {
      const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
      writeFileSync(join(workspace.canonical_path, 'README.md'), 'authorized repair after failed verifier\n');
    }
    if (inconclusive || sourceChanged) {
      // Observe resume settlement without a background scan racing to claim the next Attempt.
      await core.workExecution.close();
      const resumed = await core.commandService.submit(createLocalOwnerPrincipal(), {
        ...command, payload: { runId: fixture.runId, batchId: null },
      });
      await core.executionDebug.flush();
      let debug = await core.executionDebug.read({ runId: fixture.runId, limit: 200 });
      const events = [...debug.records];
      while (debug.truncated) {
        debug = await core.executionDebug.read({ runId: fixture.runId, after: debug.cursor, limit: 200 });
        events.push(...debug.records);
      }
      expect(resumed, JSON.stringify(events.filter(row => row.event.includes('recovery') || row.event.includes('backlog')).slice(-12))).toMatchObject({ status: 'completed' });
      expect(fault.checks).toBe(2);
      expect(db.prepare('SELECT status,error_kind,diagnostic_ref,code_ref FROM attempts').get()).toEqual(historicalAttempt);
      if (sourceChanged) expect(db.prepare('SELECT * FROM task_attempt_reservations').all()).toEqual(reservations);
      expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT status FROM tasks WHERE id='t-1'").get()).toEqual({ status: sourceChanged ? 'passed' : 'pending' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
      return;
    }
    const receipt = await core.commandService.submit(createLocalOwnerPrincipal(), command);
    await core.executionDebug.flush();
    let debug = await core.executionDebug.read({ runId: fixture.runId, limit: 200 });
    const records = [...debug.records];
    while (debug.truncated) {
      debug = await core.executionDebug.read({ runId: fixture.runId, after: debug.cursor, limit: 200 });
      records.push(...debug.records);
    }
    expect(receipt, JSON.stringify({ receipt, errors: records.filter(row => row.event === 'resume.recovery.failure'),
      attempts: db.prepare('SELECT status,execution_stage,exit_code,diagnostic_ref,code_ref FROM attempts').all(),
      sessions: db.prepare('SELECT status,result_ref FROM sessions').all(),
      parent: db.prepare('SELECT status,pause_requested_at FROM execution_batches').all() }))
      .toMatchObject({ status: 'completed', result: { recoveryOnly: true, resumed: false } });
    expect(db.prepare("SELECT status FROM tasks WHERE id='t-1'").get()).toEqual({ status: 'passed' });
    expect(fault.checks).toBe(2);
    expect(db.prepare('SELECT id,execution_version FROM attempts').all()).toEqual(attempts);
    if (settled) {
      expect(db.prepare('SELECT status,error_kind,diagnostic_ref,code_ref FROM attempts').get()).toEqual(historicalAttempt);
      if (sourceChanged) expect(db.prepare('SELECT * FROM task_attempt_reservations').all()).toEqual(reservations);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    expect(db.prepare("SELECT COUNT(*) AS n FROM git_operations WHERE operation_type='task_commit' AND status IN ('succeeded','no_change')").get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT id,status FROM verification_batches WHERE id=?').all((history[0] as { id: string }).id)).toEqual(history);
    expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
    expect(await core.commandService.submit(createLocalOwnerPrincipal(), command)).toMatchObject({ replayed: true });
    expect(fault.checks).toBe(2);
    if (scenario === 'online') {
      expect(core.workExecution.activeAttemptIds()).not.toEqual([]);
      expect(await core.workExecution.awaitQuiesce(100)).toMatchObject({ confirmed: false });
      fault.shutdownUnknown = false;
      expect(await core.workExecution.awaitQuiesce(1000)).toEqual({ confirmed: true, pending: [] });
      expect(core.workExecution.activeAttemptIds()).toEqual([]);
    }
    if (settled) {
      const current = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
      const resumed = await core.commandService.submit(createLocalOwnerPrincipal(), { ...command,
        commandId: randomUUID(), expectedRevision: current.revision, payload: { runId: fixture.runId, batchId: null } });
      expect(resumed, JSON.stringify(resumed)).toMatchObject({ status: 'completed' });
      await core.workExecution.scan();
      expect(db.prepare('SELECT status FROM features WHERE id=?').get(fixture.featureId)).toEqual({ status: 'completed' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    }
  } finally {
    if (settled) { try { unlinkSync(marker); } catch { /* Test may stop before creating the marker. */ } }
    await core.workExecution.close(); await core.close(); fixture.close();
  }
}, 90000);
