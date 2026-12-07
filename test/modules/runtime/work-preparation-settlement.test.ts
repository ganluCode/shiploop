import { expect, it, vi } from 'vitest';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { StorageError } from '../../../packages/core/src/ports/errors.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import type { WorkResourceIdentity } from '../../../packages/core/src/ports/work-resources.ts';
import { BINDING_NOW, openBindingFixture } from '../../helpers/p03-6/input-binding-fixture.ts';

it.each(['failed', 'pause-requested', 'uncertain'] as const)(
  'settles only confirmed unstarted coding preparation (%s)', async scenario => {
  const f = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'local', scope: 'task', kind: 'command',
      argv: [process.execPath, '-e', 'process.exit(0)'], cwdRef: null, environmentRef: null,
      timeout: 5000, required: true, requirementRefs: [] }],
      fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
  });
  const core = await openCoreApplication({ dataRoot: f.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake',
      providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({
      providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      script: { schemaVersion: 1, steps: [{ op: 'message', role: 'assistant', text: 'done' }] },
    }),
  });
  const prepare = core.workspacePreparation.prepare.bind(core.workspacePreparation);
  vi.spyOn(core.workspacePreparation, 'prepare').mockImplementation(async input => {
    await prepare(input);
    if (scenario === 'uncertain') {
      const { identity } = input as { identity: WorkResourceIdentity };
      f.session.transactWrite('test.reserveLaunch', () => f.createResources().beginLaunchInTransaction(identity));
    } else if (scenario === 'pause-requested') {
      f.session.database.prepare("UPDATE runs SET status='pausing',pause_requested_at=?,revision=revision+1 WHERE id=?")
        .run(BINDING_NOW, f.runId);
    }
    throw new StorageError('conflict', 'WorkRuntime.start', 'Preparation failed after workspace completion', {
      details: { reason: 'deadline_exhausted' },
    });
  });
  try {
    const scan = await core.workExecution.scan();
    expect(f.query('SELECT count(*) AS n FROM attempts'), JSON.stringify(scan)).toEqual({ n: 1 });
    if (scenario === 'uncertain') {
      expect(f.query('SELECT status FROM attempts'), JSON.stringify(f.session.database.prepare('SELECT id,status,attempt_id FROM workspace_operations').all()))
        .toEqual({ status: 'preparing' });
      expect(f.query('SELECT count(*) AS n FROM workspace_leases')).toEqual({ n: 3 });
      core.workExecution.enterQuiesce();
      expect(await core.workExecution.awaitQuiesce(0)).toMatchObject({ confirmed: false });
      return;
    }
    expect(f.query('SELECT status, execution_stage, invocation_id, session_id, error_kind FROM attempts'))
      .toMatchObject({ status: 'failed', execution_stage: 'preflight', invocation_id: null,
        session_id: null, error_kind: 'configuration' });
    expect(f.query('SELECT status, reason FROM runs WHERE id=?', f.runId))
      .toEqual({ status: 'paused', reason: scenario === 'pause-requested' ? 'user_pause' : 'preparation_failed' });
    expect(f.query('SELECT count(*) AS n FROM workspace_leases')).toEqual({ n: 0 });
    expect(f.query('SELECT count(*) AS n FROM runtime_start_reservations')).toEqual({ n: 0 });
    expect(f.query('SELECT classification FROM task_attempt_reservations')).toEqual({ classification: 'infrastructure' });
    const row = f.query('SELECT diagnostic_ref FROM attempts') as { diagnostic_ref: string };
    const evidence = await f.verifier.readVerifiedContent(f.projectId, row.diagnostic_ref);
    expect(JSON.parse(Buffer.from(evidence.content).toString())).toMatchObject({ reason: 'deadline_exhausted' });
    const run = f.query('SELECT revision FROM runs WHERE id=?', f.runId) as { revision: number };
    expect(await core.executionResume.prepareExecutionResume(f.projectId,
      { runId: f.runId, batchId: null }, run.revision)).toMatchObject({ kind: 'ready', resumeScope: 'coding' });
    core.workExecution.enterQuiesce();
    expect(await core.workExecution.awaitQuiesce(100)).toEqual({ confirmed: true, pending: [] });
  } finally {
    vi.restoreAllMocks();
    await core.workExecution.close();
    if (core.workExecution.isClosed()) await core.close();
    f.close();
  }
}, 30_000);
