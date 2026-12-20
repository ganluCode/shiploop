import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openF007Fixture, F007_NOW_BASE, type F007Fixture } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';
import { createPiWorkRuntimeFactory } from '../../../packages/host/src/runtime/pi-work-runtime.ts';

const fixtures: F007Fixture[] = [];

it.each(['clean', 'changed_snapshot', 'corrupt_settlement'] as const)('checks unreleased Planner recovery without erasing failed recording: %s', async mode => {
  const f = await openF007Fixture({ prefix: 'planning-unreleased-', skipSeedWorkspace: true, attemptBudget: 3,
    workRuntimeFactory: createPiWorkRuntimeFactory({
      providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'],
      argv: [process.execPath, 'unreleased-planner.js'], cwd: process.cwd(), environment: {},
      process: { async start() { throw new Error('configuration failed before process start'); } },
    }),
  });
  fixtures.push(f);
  await f.core.workExecution.scan();
  await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status).toBe('paused');
  const before = f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches');
  const recording = f.query('SELECT result_ref,recording_gaps FROM sessions');
  expect(f.query('SELECT count(*) AS n FROM workspace_leases')).toEqual({ n: 3 });
  if (mode === 'changed_snapshot') writeFileSync(join(f.planningWorkspacePath, 'unexpected.txt'), 'preserve');
  if (mode === 'corrupt_settlement') appendFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', recording.result_ref as string, 'content'), 'corrupt');
  const recovered = await f.core.workExecution.recover();
  if (mode !== 'clean') {
    expect(recovered.status).toBe('blocked');
    expect(f.query('SELECT count(*) AS n FROM workspace_leases')).toEqual({ n: 3 });
    expect(f.query('SELECT result_ref,recording_gaps FROM sessions')).toEqual(recording);
    return;
  }
  const diagnostic = f.query('SELECT diagnostic_ref FROM attempts WHERE task_id=?', f.planningTaskId).diagnostic_ref as string;
  expect(recovered, diagnostic ? readFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', diagnostic, 'content'), 'utf8') : 'missing diagnostic')
    .toEqual({ status: 'complete', reason: null });
  expect(f.query('SELECT count(*) AS n FROM workspace_leases')).toEqual({ n: 0 });
  expect(f.query('SELECT result_ref,recording_gaps FROM sessions')).toEqual(recording);
  expect(f.query('SELECT status FROM tasks WHERE id=?', f.planningTaskId)).toEqual({ status: 'pending' });
  expect(f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches')).toEqual(before);
  const restarted = await f.box.openApplication({ workStartupRecoveryRequired: true });
  try { expect(await restarted.workExecution.recover()).toEqual({ status: 'complete', reason: null }); }
  finally { await restarted.workExecution.close(); restarted.close(); }
}, 30000);

it.each([true, false])('does not let a verified stopped old Planner Attempt block a newer successful Run on restart (stop ref: %s)', async hasStopRef => {
  const f = await failedPlanner();
  expect(await f.core.workExecution.recover()).toEqual({ status: 'complete', reason: null });
  let old = f.query('SELECT * FROM attempts WHERE task_id=?', f.planningTaskId);
  if (!hasStopRef) {
    // Seed an independent legacy Attempt; never rewrite set-once stopped facts.
    const session = f.query('SELECT * FROM sessions WHERE attempt_id=?', old.id);
    const claim = f.query('SELECT * FROM task_claim_receipts WHERE attempt_id=?', old.id);
    const event = f.query("SELECT * FROM state_events WHERE attempt_id=? AND json_extract(payload,'$.phase') IN ('recorded','reprobed') ORDER BY sequence DESC LIMIT 1", old.id);
    const attemptId = randomUUID();
    const sessionId = randomUUID();
    const receipt = JSON.parse(claim.receipt as string);
    receipt.attempt.id = attemptId;
    receipt.claimKey = randomUUID();
    const payload = JSON.parse(event.payload as string);
    payload.attemptId = attemptId;
    delete payload.stopEvidenceRef;
    payload.processIdentity = { launchId: randomUUID(), pid: 12345, processGroupId: 12345,
      startTime: new Date(F007_NOW_BASE).toISOString() };
    old = { ...old, id: attemptId, session_id: sessionId, invocation_id: randomUUID(), number: Number(old.number) + 1 };
    f.session.transactWrite('test.legacy-ended-history', () => {
      const rows = {
        attempts: old,
        sessions: { ...session, id: sessionId, attempt_id: attemptId, status: 'ended', stopped_at: null },
        task_claim_receipts: { ...claim, id: receipt.claimKey, attempt_id: attemptId, receipt: JSON.stringify(receipt) },
        state_events: { ...event, id: randomUUID(), sequence: Number(f.query('SELECT MAX(sequence) AS n FROM state_events').n) + 1,
          attempt_id: attemptId, payload: JSON.stringify(payload) },
      };
      for (const [table, row] of Object.entries(rows)) {
        const keys = Object.keys(row);
        f.session.database.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
      }
    });
  }
  const store = createSqliteWorkStartupRecoveryStore(f.session);
  expect(store.planningCompletionFinalized!(old.id as string)).toBe(false);
  f.session.transactWrite('test.newer-success', () => {
    const next = { ...old, id: randomUUID(), session_id: null, invocation_id: randomUUID(), number: Number(old.number) + 1, status: 'succeeded', execution_version: Number(old.execution_version) + 2 };
    const keys = Object.keys(next);
    f.session.database.prepare(`INSERT INTO attempts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(next));
    f.session.database.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(f.planningRunId);
  });
  expect(store.planningCompletionFinalized!(old.id as string)).toBe(true);
}, 30000);

it('does not treat a successful Run as proof of an unreconciled old Planner stop', async () => {
  const f = await failedPlanner();
  const old = f.query('SELECT * FROM attempts WHERE task_id=?', f.planningTaskId);
  f.session.transactWrite('test.unverified-terminal-run', () => {
    const next = { ...old, id: randomUUID(), session_id: null, invocation_id: randomUUID(), number: Number(old.number) + 1, status: 'succeeded', execution_version: Number(old.execution_version) + 2 };
    const keys = Object.keys(next);
    f.session.database.prepare(`INSERT INTO attempts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(next));
    f.session.database.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(f.planningRunId);
  });
  expect(createSqliteWorkStartupRecoveryStore(f.session).planningCompletionFinalized!(old.id as string)).toBe(false);
}, 30000);
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });

async function failedPlanner() {
  const f = await openF007Fixture({ prefix: 'planning-stopped-', skipSeedWorkspace: true, attemptBudget: 3,
    steps: [{ op: 'await_gate', name: 'submit' }, { op: 'fail', reason: 'provider_rejected' }] });
  fixtures.push(f);
  await f.core.workExecution.scan();
  await f.waitForExecutingState();
  f.gate.release();
  const deadline = Date.now() + 10000;
  while (f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status !== 'paused') {
    if (Date.now() > deadline) throw new Error('failed Planner did not pause');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  // Match production Pi: its confirmed Runtime stop has already released workspace leases.
  f.session.transactWrite('test.pi-resource-release', () => {
    f.session.database.prepare('DELETE FROM workspace_leases WHERE owner_id IN (SELECT id FROM attempts WHERE task_id=?)').run(f.planningTaskId);
  });
  return f;
}

it('recovers a stopped failed Planner using its detached snapshot and preserves all execution counters', async () => {
  const f = await failedPlanner();
  const before = f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches');
  expect(f.query('SELECT count(*) AS n FROM managed_workspaces')).toEqual({ n: 0 });
  const starts = f.runtimeStarts();
  const recovered = await f.core.workExecution.recover();
  const diagnostic = f.query('SELECT diagnostic_ref FROM attempts WHERE task_id=?', f.planningTaskId);
  expect(recovered, JSON.stringify(diagnostic)).toEqual({ status: 'complete', reason: null });
  expect(f.query('SELECT status FROM runs WHERE id=?', f.planningRunId)).toEqual({ status: 'paused' });
  expect(f.query('SELECT status FROM attempts WHERE task_id=?', f.planningTaskId)).toEqual({ status: 'interrupted' });
  expect(f.query('SELECT status FROM tasks WHERE id=?', f.planningTaskId)).toEqual({ status: 'pending' });
  expect(f.query("SELECT count(*) AS n FROM run_dispatch_claims WHERE state<>'released'")).toEqual({ n: 0 });
  expect(f.query('SELECT runs_created,attempts_created,runtime_starts FROM execution_batches')).toEqual(before);
  expect(await f.core.workExecution.recover()).toEqual({ status: 'complete', reason: null });
  expect(f.runtimeStarts()).toBe(starts);
  const restarted = await f.box.openApplication({ workStartupRecoveryRequired: true });
  try { expect(await restarted.workExecution.recover()).toEqual({ status: 'complete', reason: null }); }
  finally { await restarted.workExecution.close(); restarted.close(); }
  const owner = f.box.localOwner();
  const recovery = await f.core.queryService.getRunRecovery(owner, { projectId: f.projectId, runId: f.planningRunId });
  expect(recovery.startup.nextSteps).toContainEqual({ action: 'execution.resume', executable: true, blockedBy: [] });
  const revision = f.query('SELECT revision FROM runs WHERE id=?', f.planningRunId).revision;
  const commandId = randomUUID();
  const command = { schemaVersion: 5, commandId, issuedAt: new Date(F007_NOW_BASE).toISOString(),
    operation: 'execution.resume', scope: { kind: 'project', projectId: f.projectId },
    expectedRevision: revision, payload: { runId: f.planningRunId, batchId: null } };
  const receipt = await f.core.commandService.submit(owner, command);
  expect(receipt.status).toBe('completed');
  expect(await f.core.commandService.submit(owner, command)).toEqual({ ...receipt, replayed: true });
  expect(f.runtimeStarts()).toBe(starts);
}, 30000);

it('retains isolation when the planning snapshot has local changes', async () => {
  const f = await failedPlanner();
  writeFileSync(join(f.planningWorkspacePath, 'unexpected.txt'), 'retain this file');
  expect((await f.core.workExecution.recover()).status).toBe('blocked');
  expect(f.query("SELECT count(*) AS n FROM run_dispatch_claims WHERE state='quarantined'")).toEqual({ n: 1 });
  const ref = f.query('SELECT diagnostic_ref FROM attempts WHERE task_id=?', f.planningTaskId).diagnostic_ref as string;
  const evidence = JSON.parse(readFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', ref, 'content'), 'utf8'));
  expect(evidence.gaps).toContain('planning_snapshot_changed');
  expect(readFileSync(join(f.planningWorkspacePath, 'unexpected.txt'), 'utf8')).toBe('retain this file');
}, 30000);

it('does not advertise resume for an isolated Planner dispatch even when workspace leases were released', async () => {
  const f = await failedPlanner();
  const artifact = f.query('SELECT result_ref FROM sessions WHERE attempt_id IN (SELECT id FROM attempts WHERE task_id=?)', f.planningTaskId).result_ref as string;
  appendFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', artifact, 'content'), 'corrupt');
  await f.core.workExecution.recover();
  const control = await f.core.queryService.getRunControl(f.box.localOwner(), { projectId: f.projectId, runId: f.planningRunId });
  expect(control.nextActions).not.toContain('resume');
}, 30000);
