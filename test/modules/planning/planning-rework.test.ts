import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createFakeRuntimeGate, createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { openF007Fixture } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { createSqlitePlanningContextStore } from '../../../packages/core/src/adapters/sqlite/planning-context-store.ts';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import { createSqliteAttemptLifecycleStore } from '../../../packages/core/src/adapters/sqlite/attempt-lifecycle-store.ts';
import { createWorkWorkspaceAuthority } from '../../../packages/core/src/adapters/fs/work-workspace.ts';
import { F007_NOW_BASE } from '../../helpers/planning/p05-1-f007-fixture.ts';

async function fixture(maxCodeAttempts = 3, attemptBudget = 3, uncertainStop = false) {
  const gates = Array.from({ length: attemptBudget }, () => createFakeRuntimeGate());
  let index = 0;
  const f = await openF007Fixture({ prefix: 'planner-rework-', skipSeedWorkspace: true, attemptBudget,
    executionLimits: { maxCodeAttempts },
    plannerRoute: { runtime: 'fake', provider: 'test-provider', model: 'fake-model' },
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([
      { runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] },
    ]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      gates: { submit: { released: false, wait: () => gates[index++]!.wait() } },
      script: { schemaVersion: 1, steps: [
        { op: 'message', role: 'assistant', text: 'planning' }, { op: 'await_gate', name: 'submit' },
        { op: 'message', role: 'assistant', text: 'done' },
      ], ...(uncertainStop ? { lifecycle: { stopped: { unconfirmed: true } } } : {}) },
    }),
  });
  return { f, gates, async close() { for (const gate of gates) gate.release(); await f.close(); } };
}

it('reworks rejected verification in the same Run with frozen feedback, then publishes a valid candidate', async () => {
  const box = await fixture(); const { f, gates } = box;
  try {
    await f.core.workExecution.scan(); await f.waitForExecutingState();
    const candidate = JSON.parse(f.candidateBody());
    candidate.taskVerification = [
      { taskId: 'p-1', checkRefs: [], intent: { kind: 'static_review', criteria: ['Review contracts'] } },
      { taskId: 'p-2', checkRefs: ['unit-core'], intent: { kind: 'reuse' } },
    ];
    expect(await f.submitCandidate(JSON.stringify(candidate))).toMatchObject({ status: 'rejected' });
    gates[0]!.release();
    await expect.poll(() => f.query('SELECT status FROM tasks WHERE id=?', f.planningTaskId).status,
      { timeout: 15000 }).toBe('pending');
    expect(f.query('SELECT status,reason FROM runs WHERE id=?', f.planningRunId)).toMatchObject({ status: 'running', reason: 'planning_rework_pending' });
    await expect.poll(() => f.query('SELECT count(*) AS n FROM workspace_leases').n, { timeout: 15000 }).toBe(0);
    const reopened = openSqliteStorageSession({ path: f.session.path });
    try {
      expect(createSqlitePlanningContextStore(reopened).readPlanningInputPreparationView(f.projectId, f.planningRunId)?.rework)
        .toMatchObject({ reason: 'task_static_review_required' });
    } finally { reopened.close(); }
    const first = f.query('SELECT * FROM attempts WHERE number=1');
    const evidence = JSON.parse(readFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', String(first.diagnostic_ref), 'content'), 'utf8'));
    const lifecycle = createSqliteAttemptLifecycleStore(f.session, {
      workspaceAuthority: createWorkWorkspaceAuthority({ authorizedRoots: [f.box.dataRoot] }), nowUtcMs: () => F007_NOW_BASE + 10000 });
    expect(lifecycle.apply({ projectId: f.projectId, runId: f.planningRunId, taskId: f.planningTaskId,
      attemptId: first.id, owner: first.owner_id, hostInstanceId: first.host_instance_id, executionVersion: first.execution_version,
      kind: 'runtime_settled', notificationId: 'runtime-settlement', evidenceRef: first.diagnostic_ref,
      runtime: { sessionId: first.session_id, invocationId: first.invocation_id, result: evidence.execution.result,
        failure: evidence.execution.failure, recording: { mode: 'required', complete: true,
          manifestRef: evidence.recording.manifestRef, gaps: [] }, stopped: evidence.stop.evidence } }).disposition).toBe('replayed');
    expect(f.query('SELECT code_attempts_used FROM tasks WHERE id=?', f.planningTaskId).code_attempts_used).toBe(1);
    await f.core.workExecution.scan(); await f.waitForExecutingState();
    expect(f.query('SELECT count(*) AS n FROM runs').n).toBe(1);
    const snapshot = JSON.parse(String(f.query('SELECT input_snapshot FROM attempts WHERE number=2').input_snapshot));
    const prompt = readFileSync(join(f.box.dataRoot, 'projects', f.projectId, 'artifacts', snapshot.group.prompt.artifactId, 'content'), 'utf8');
    expect(prompt).toContain('task_static_review_required');
    expect(prompt).toContain('taskVerification.p-1');
    expect(await f.submitCandidate(f.candidateBody())).toMatchObject({ status: 'completed' });
    gates[1]!.release();
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status,
      { timeout: 15000 }).toBe('succeeded');
    expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toMatchObject({ attempts_created: 2, runtime_starts: 2 });
    expect(f.query('SELECT plan_status FROM features WHERE id=?', f.featureId).plan_status).toBe('draft');
    expect(f.query("SELECT count(*) AS n FROM attempts WHERE status='failed'").n).toBe(1);
    expect(f.query("SELECT count(*) AS n FROM state_events WHERE event_type='execution.task.terminal' AND json_extract(payload,'$.status')='failed'").n).toBe(0);
  } finally { await box.close(); }
}, 60000);

it('pauses configuration failures without consuming content attempts or creating rework', async () => {
  const box = await fixture(); const { f, gates } = box;
  try {
    await f.core.workExecution.scan(); await f.waitForExecutingState();
    const candidate = JSON.parse(f.candidateBody());
    candidate.taskVerification[0] = { taskId: 'p-1', checkRefs: [],
      intent: { kind: 'new_test', targets: ['test/new.test.ts'], criteria: ['Checks the planned behavior'] } };
    candidate.taskVerification[1].intent = { kind: 'reuse' };
    expect(await f.submitCandidate(JSON.stringify(candidate))).toMatchObject({ status: 'rejected',
      error: { details: { reason: 'planning_test_runner_not_configured' } } });
    gates[0]!.release();
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status,
      { timeout: 15000 }).toBe('paused');
    expect(f.query('SELECT reason FROM runs WHERE id=?', f.planningRunId).reason).toBe('planning_test_runner_not_configured');
    expect(f.query('SELECT code_attempts_used FROM tasks WHERE id=?', f.planningTaskId).code_attempts_used).toBe(0);
    await f.core.workExecution.scan();
    expect(f.runtimeStarts()).toBe(1);
  } finally { await box.close(); }
}, 60000);

it('does not overwrite a pause intent while validating a completed planning attempt', async () => {
  const box = await fixture(); const { f, gates } = box;
  try {
    await f.core.workExecution.scan(); await f.waitForExecutingState();
    f.session.transactWrite('test.pause', () => f.session.database.prepare(
      "UPDATE runs SET status='pausing',pause_requested_at=?,revision=revision+1 WHERE id=?").run(F007_NOW_BASE, f.planningRunId));
    gates[0]!.release();
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status,
      { timeout: 15000 }).toBe('paused');
    expect(f.query('SELECT reason FROM runs WHERE id=?', f.planningRunId).reason).toBe('user_pause');
    await f.core.workExecution.scan(); expect(f.runtimeStarts()).toBe(1);
  } finally { await box.close(); }
}, 60000);

it('revalidates a published candidate at completion and preserves it when policy changes', async () => {
  const box = await fixture(); const { f, gates } = box;
  try {
    await f.core.workExecution.scan(); await f.waitForExecutingState();
    expect(await f.submitCandidate(f.candidateBody())).toMatchObject({ status: 'completed' });
    const before = f.query('SELECT candidate_artifact_id,candidate_digest FROM planning_contexts');
    f.session.transactWrite('test.policyChange', () => {
      const settings = JSON.parse(String(f.query('SELECT payload FROM project_settings WHERE project_id=?', f.projectId).payload));
      settings.policies.verification.checkDefinitions[0].required = false;
      f.session.database.prepare('UPDATE project_settings SET payload=?,revision=revision+1 WHERE project_id=?')
        .run(JSON.stringify(settings), f.projectId);
    });
    gates[0]!.release();
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status,
      { timeout: 15000 }).toBe('paused');
    expect(f.query('SELECT candidate_artifact_id,candidate_digest FROM planning_contexts')).toEqual(before);
    expect(f.query('SELECT code_attempts_used FROM tasks WHERE id=?', f.planningTaskId).code_attempts_used).toBe(0);
    await f.core.workExecution.scan(); expect(f.runtimeStarts()).toBe(1);
  } finally { await box.close(); }
}, 60000);

it.each([
  { max: 2, budget: 3, expected: 2, reason: 'planning_attempts_exhausted' },
  { max: 3, budget: 1, expected: 1, reason: 'budget_exhausted' },
])('pauses at the configured bound without resetting usage: $reason', async ({ max, budget, expected, reason }) => {
  const box = await fixture(max, budget); const { f, gates } = box;
  try {
    for (let i = 0; i < expected; i++) {
      await f.core.workExecution.scan(); await f.waitForExecutingState(); gates[i]!.release();
      await expect.poll(() => f.query('SELECT count(*) AS n FROM attempts WHERE ended_at IS NOT NULL').n,
        { timeout: 15000 }).toBe(i + 1);
      await expect.poll(() => f.query('SELECT count(*) AS n FROM workspace_leases').n, { timeout: 15000 }).toBe(0);
    }
    expect(f.query('SELECT status,reason FROM runs WHERE id=?', f.planningRunId)).toMatchObject({ status: 'paused', reason });
    await f.core.workExecution.scan(); await f.core.workExecution.scan();
    expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toMatchObject({ attempts_created: expected, runtime_starts: expected });
    expect(f.query('SELECT code_attempts_used FROM tasks WHERE id=?', f.planningTaskId).code_attempts_used).toBe(expected);
  } finally { await box.close(); }
}, 60000);

it('never automatically reworks when the Runtime stop is unconfirmed', async () => {
  const box = await fixture(3, 3, true); const { f, gates } = box;
  try {
    await f.core.workExecution.scan(); await f.waitForExecutingState(); gates[0]!.release();
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', f.planningRunId).status,
      { timeout: 15000 }).toBe('paused');
    await f.core.workExecution.scan();
    expect(f.query('SELECT attempts_created FROM execution_batches').attempts_created).toBe(1);
    expect(f.query("SELECT count(*) AS n FROM workspace_leases WHERE state='quarantined'").n).toBeGreaterThan(0);
  } finally { await box.close(); }
}, 60000);
