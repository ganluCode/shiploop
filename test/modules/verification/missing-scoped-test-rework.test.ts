import { rebindTestRuntimeEntry } from '../../helpers/rebind-runtime-entry.ts';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import type { WorkRuntimeContext } from '../../../packages/core/src/adapters/work-execution.ts';
import { validateRuntimeExecutionResult } from '../../../packages/core/src/ports/runtime-execution.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { openFakeCoreApplication } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';

const runner = fileURLToPath(new URL('../../../packages/core/src/adapters/process/scoped-check.ts', import.meta.url));
const target = 'test/modules/p09/f11/t010.test.ts';

it('a real missing scoped test is a bounded code rework in the same workspace, not an infrastructure pause', async () => {
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'missing-local', scope: 'task', kind: 'command',
      argv: [process.execPath, runner, 'missing-local', target], cwdRef: null, environmentRef: null,
      timeout: 5000, required: true, requirementRefs: [] }],
      fullFallback: { checkRefs: ['missing-local'] }, featureChecks: ['missing-local'] },
  });
  const core = await openFakeCoreApplication({ dataRoot: fixture.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    fake: { providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [
        { op: 'write_file', path: 'marker.txt', content: 'preserved initial implementation\n' },
        { op: 'tool_command', name: 'probe' }, { op: 'message', role: 'assistant', text: 'runtime complete; checks decide delivery' },
      ] },
    },
  });
  const db = fixture.session.database;
  try {
    await core.workExecution.scan();
    await expect.poll(() => db.prepare("SELECT status FROM attempts ORDER BY rowid LIMIT 1").get(),
      { timeout: 30000 }).toMatchObject({ status: 'failed' });
    const first = db.prepare('SELECT id,error_kind,code_ref FROM attempts ORDER BY rowid LIMIT 1').get() as { id: string; error_kind: string; code_ref: string };
    expect(first.error_kind).toBe('code_failure');
    const scene = JSON.parse(readFileSync(join(fixture.box.dataRoot, 'projects', fixture.projectId, 'artifacts', first.code_ref, 'content'), 'utf8'));
    expect(scene.assessment).toMatchObject({ stage: 'verification', outcome: 'code_failure',
      failures: { 'missing-local': 'required_test_missing' } });
    expect(db.prepare('SELECT status,output_tail FROM check_results ORDER BY rowid LIMIT 1').get()).toMatchObject({
      status: 'failed', output_tail: expect.stringContaining('Missing confirmed test target: ' + target),
    });
    await core.workExecution.scan();
    await expect.poll(() => db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get(),
      { timeout: 30000 }).toMatchObject({ n: 2 });
    const second = db.prepare('SELECT input_snapshot FROM attempts ORDER BY rowid LIMIT 1 OFFSET 1').get() as { input_snapshot: string };
    expect(JSON.parse(second.input_snapshot).rework).toMatchObject({ previousAttemptId: first.id });
    expect(db.prepare('SELECT code_attempts_used FROM tasks WHERE id=?').get('t-1')).toMatchObject({ code_attempts_used: 2 });
    const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
    expect(readFileSync(join(workspace.canonical_path, 'marker.txt'), 'utf8')).toBe('preserved initial implementation\n');
    expect(db.prepare('SELECT COUNT(*) AS n FROM managed_workspaces').get()).toEqual({ n: 1 });
  } finally { await core.workExecution.close(); await core.close(); fixture.close(); }
}, 90000);


it('stops unchanged deterministic rework after the second failed verification without a third Runtime start', async () => {
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'missing-local', scope: 'task', kind: 'command',
      argv: [process.execPath, runner, 'missing-local', target], cwdRef: null, environmentRef: null,
      timeout: 5000, required: true, requirementRefs: [] }],
      fullFallback: { checkRefs: ['missing-local'] }, featureChecks: ['missing-local'] },
  });
  const core = await openFakeCoreApplication({ dataRoot: fixture.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    fake: { providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [{ op: 'tool_command', name: 'probe' },
        { op: 'message', role: 'assistant', text: 'blocked; no code change' }] },
    },
  });
  const db = fixture.session.database;
  try {
    await core.workExecution.scan();
    await expect.poll(() => db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE status='failed'").get(),
      { timeout: 30000 }).toMatchObject({ n: 1 });
    await core.workExecution.scan();
    await expect.poll(() => db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE status='failed'").get(),
      { timeout: 30000 }).toMatchObject({ n: 2 });
    expect(db.prepare('SELECT status,reason FROM runs ORDER BY rowid LIMIT 1').get())
      .toMatchObject({ status: 'paused', reason: 'rework_no_progress' });
    await core.workExecution.scan();
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual({ n: 2 });
    expect(db.prepare('SELECT code_attempts_used,status FROM tasks WHERE id=?').get('t-1'))
      .toMatchObject({ code_attempts_used: 2, status: 'failed' });
  } finally { await core.workExecution.close(); await core.close(); fixture.close(); }
}, 90000);

it('preserves consumption and independent verification but pauses a structured blocked declaration before any rework', async () => {
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'missing-local', scope: 'task', kind: 'command',
      argv: [process.execPath, runner, 'missing-local', target], cwdRef: null, environmentRef: null,
      timeout: 5000, required: true, requirementRefs: [] }],
      fullFallback: { checkRefs: ['missing-local'] }, featureChecks: ['missing-local'] },
  });
  const options = { dataRoot: fixture.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    fake: { providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1, steps: [{ op: 'tool_command', name: 'probe' },
        { op: 'message', role: 'assistant', text: 'blocked; no code change' }] },
    },
  };
  const factory = createFakeWorkRuntimeFactory(options.fake as Parameters<typeof createFakeWorkRuntimeFactory>[0]);
  const { fake: _fake, ...coreOptions } = options;
  const core = await openCoreApplication({ ...coreOptions, workRuntimeFactory: (context: WorkRuntimeContext) => {
    const assembly = factory(context);
    return { ...assembly, entries: assembly.entries.map(entry => (rebindTestRuntimeEntry({ ...entry, adapter: { ...entry.adapter,
      async start(request: Parameters<typeof entry.adapter.start>[0]) {
        const handle = await entry.adapter.start(request);
        return { ...handle, result: handle.result.then(result => ({ ...validateRuntimeExecutionResult(result),
          workOutcome: { status: 'blocked' as const, reason: 'native_installation_missing', dependencies: ['codex'] } })) };
      } } }))) };
  } });
  const db = fixture.session.database;
  try {
    await core.workExecution.scan();
    await expect.poll(() => db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE status='failed'").get(),
      { timeout: 30000 }).toMatchObject({ n: 1 });
    expect(db.prepare('SELECT status,reason FROM runs ORDER BY rowid LIMIT 1').get())
      .toMatchObject({ status: 'paused', reason: 'work_blocked' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM check_results').get()).toEqual({ n: 1 });
    await core.workExecution.scan();
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT code_attempts_used,status FROM tasks WHERE id=?').get('t-1'))
      .toMatchObject({ code_attempts_used: 1, status: 'failed' });
  } finally { await core.workExecution.close(); await core.close(); fixture.close(); }
}, 90000);
