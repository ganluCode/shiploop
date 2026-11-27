import { expect, it } from 'vitest';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';

it.each([false,true])('default Core verifies and commits stopped Runtime work after a long queue=%s', async (longQueue) => {
  const check = { checkKey: 'local', scope: 'task' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', "require('node:assert').equal(require('node:fs').readFileSync('README.md','utf8'),'verified work\\n');console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}));"],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };
  const startedAt=longQueue?BINDING_NOW+5000:BINDING_NOW;
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    ...(longQueue?{runTimeLimitMs:1000,batchDeadlineUtcMs:BINDING_NOW+3600000}:{}),
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
    deliveryPolicy: { commitMode: 'task_and_feature', gitIdentity: { name: 'Verified User', email: 'verified@example.test', confirmed: true } },
  });
  const core = await openCoreApplication({ dataRoot: fixture.box.dataRoot, nowUtcMs: () => startedAt,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [
        { op: 'write_file', path: 'README.md', content: 'verified work\n' },
        { op: 'tool_command', name: 'probe' },
        { op: 'message', role: 'assistant', text: 'done' },
      ] } }),
  });
  try {
    await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    const scan = await core.workExecution.scan();
    expect(scan.runs[0]?.claimed, JSON.stringify(scan)).toBe(true);
    await expect.poll(() => ({
      task: fixture.session.database.prepare("SELECT status FROM tasks WHERE id='t-1'").get(),
      runs: fixture.session.database.prepare('SELECT status,reason FROM runs').all(),
      attempts: fixture.session.database.prepare('SELECT status,error_kind FROM attempts').all(),
      checks: fixture.session.database.prepare('SELECT status,output_tail FROM check_results').all(),
    }), { timeout: 60000 }).toMatchObject({ task: { status: 'passed' } }).catch(error => {
      throw new Error(JSON.stringify({
        runs: fixture.session.database.prepare('SELECT status,reason FROM runs').all(),
        attempts: fixture.session.database.prepare('SELECT status,error_kind FROM attempts').all(),
        checks: fixture.session.database.prepare('SELECT status,output_tail FROM check_results').all(),
      }), { cause: error });
    });
    expect(fixture.session.database.prepare("SELECT status FROM verification_batches WHERE operation='TaskVerification.local'").get()).toEqual({ status: 'passed' });
    expect(fixture.session.database.prepare('SELECT started_at FROM runs WHERE id=?').get(fixture.runId)).toEqual({started_at:startedAt});
    expect(fixture.session.database.prepare("SELECT status FROM git_operations WHERE operation_type='task_commit'").get()).toMatchObject({ status: 'succeeded' });
    expect(fixture.session.database.prepare('SELECT count(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
    await core.executionDebug.flush();
    let page = await core.executionDebug.read({ runId: fixture.runId, limit: 200 });
    const records = [...page.records];
    for (let i = 0; page.truncated && i < 20; i++) {
      page = await core.executionDebug.read({ runId: fixture.runId, after: page.cursor, limit: 200 });
      records.push(...page.records);
    }
    const events = records.map(row => row.event);
    expect(events).toEqual(expect.arrayContaining(['task.dag', 'runtime.result', 'verification.complete', 'git.command', 'state.event']));
    expect(records.every(row => row.runId === fixture.runId && row.projectId === fixture.projectId)).toBe(true);
    expect(core.executionDebug.status().dropped).toBe(0);
  } finally { await core.workExecution.close(); await core.close(); fixture.close(); }
}, 90000);
