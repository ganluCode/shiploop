import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openBindingFixture, BINDING_NOW } from '../../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/process/command-process.ts';
import { createLocalOwnerPrincipal } from '../../../../packages/core/src/ports/authorization.ts';

it.each([false, true])('pauses before Runtime on a missing declared View (upstream task=%s)', async (upstream) => {
  const taskId = upstream ? 't-2' : 't-1';
  const runtimeStartsBefore = upstream ? 1 : 0;
  const f = await openBindingFixture({ confirmProjectProfile: true, secondTask: upstream, secondTaskDependsOnFirst: upstream,
    verificationPolicy: { inputPrerequisitesByTask: { [taskId]: ['src/page.tsx'] }, checkDefinitions: [{
      checkKey: 'local', scope: 'task', kind: 'command', required: true, cwdRef: null, environmentRef: null,
      timeout: 5000, requirementRefs: [], argv: [process.execPath, '-e',
        "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}))"],
    }], fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
    deliveryPolicy: { commitMode: 'task_and_feature', gitIdentity: { name: 'Test', email: 'test@example.test', confirmed: true } },
  });
  const core = await openCoreApplication({ dataRoot: f.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    executionReadiness: async () => [],
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter(), toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [{ op: 'write_file', path: 'README.md', content: 'ready\n' },
        { op: 'tool_command', name: 'probe' }, { op: 'message', role: 'assistant', text: 'done' }] } }),
  });
  const db = f.session.database;
  try {
    await core.executionDebug.configure({ enabled: true, projectId: f.projectId });
    const scan = await core.workExecution.scan();
    if (upstream) {
      await expect.poll(async () => {
        await core.workExecution.scan();
        return db.prepare('SELECT reason FROM runs WHERE id=?').get(f.runId);
      }, { timeout: 60000 }).toEqual({ reason: 'input_prerequisite_missing' });
    }
    await core.executionDebug.flush();
    let debug = await core.executionDebug.read({ runId: f.runId, limit: 200 });
    const records = [...debug.records];
    while (debug.truncated) {
      debug = await core.executionDebug.read({ runId: f.runId, after: debug.cursor, limit: 200 });
      records.push(...debug.records);
    }
    expect(db.prepare('SELECT status,reason FROM runs WHERE id=?').get(f.runId), JSON.stringify({ scan,
      attempts: db.prepare('SELECT status,execution_stage FROM attempts').all(), errors: records.filter(row => row.error) }))
      .toMatchObject({ status: 'paused', reason: 'input_prerequisite_missing' });
    expect(db.prepare('SELECT count(*) AS n FROM runtime_start_reservations').get()).toEqual({ n: runtimeStartsBefore });
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: runtimeStartsBefore });
    expect(db.prepare('SELECT status,code_attempts_used FROM tasks WHERE id=?').get(taskId))
      .toEqual({ status: 'pending', code_attempts_used: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
    const run = db.prepare('SELECT revision FROM runs WHERE id=?').get(f.runId) as { revision: number };
    expect(await core.executionResume.prepareExecutionResume(f.projectId, { runId: f.runId, batchId: null }, run.revision))
      .toMatchObject({ kind: 'not_resumable', reason: 'preflight_failed', blockers: expect.arrayContaining([
        expect.objectContaining({ stage: 'input', taskId, reason: 'input_prerequisite_missing', inputPath: 'src/page.tsx' }),
      ]) });
    const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
    mkdirSync(join(workspace.canonical_path, 'src'), { recursive: true });
    writeFileSync(join(workspace.canonical_path, 'src/page.tsx'), 'export const Page = 1;\n');
    const receipt = await core.commandService.submit(createLocalOwnerPrincipal(), { schemaVersion: 5,
      commandId: randomUUID(), operation: 'execution.resume', issuedAt: new Date(BINDING_NOW).toISOString(),
      scope: { kind: 'project', projectId: f.projectId }, expectedRevision: run.revision,
      payload: { runId: f.runId, batchId: null } });
    expect(receipt).toMatchObject({ status: 'completed' });
    if (upstream) {
      expect(db.prepare("SELECT status,code_attempts_used FROM tasks WHERE id='t-1'").get())
        .toEqual({ status: 'passed', code_attempts_used: 1 });
      return;
    }
    await core.workExecution.scan();
    await expect.poll(() => db.prepare("SELECT status FROM tasks WHERE id='t-1'").get(), { timeout: 60000 })
      .toEqual({ status: 'passed' });
    expect(db.prepare('SELECT count(*) AS n FROM runtime_start_reservations').get()).toEqual({ n: 1 });
  } finally { await core.workExecution.close(); if (!core.workExecution.activeAttemptIds().length) await core.close(); f.close(); }
}, 90000);
