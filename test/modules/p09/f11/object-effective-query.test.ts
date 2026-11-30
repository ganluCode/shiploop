import { execFileSync } from 'node:child_process';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { createCommandsTestFixture, type CommandsTestFixture } from '../../../helpers/p02-2/index.ts';
import { connectToHost, startHost, type HostClient } from '../../../../packages/host/src/index.ts';
import { runAppCli } from '../../../../packages/cli/src/app-execute.ts';
import type { RunningHost } from '../../../../packages/host/src/runtime/index.ts';
let fixture: CommandsTestFixture | undefined;
let host: RunningHost | undefined;
let client: HostClient | undefined;
beforeAll(() => { execFileSync(process.execPath, ['scripts/build-host-lock.ts'], { timeout: 60000 }); });
afterEach(async () => { client?.close(); await host?.close(); fixture?.cleanup(); });
it('queries object inheritance through the real Host, validates ownership, and preserves current project queries', async () => {
  fixture = createCommandsTestFixture({ prefix: 'shiploop-object-query-' });
  host = await startHost({ dataRoot: fixture.dataRoot, capabilityCatalog: fixture.capabilityCatalog, env: {} });
  client = await connectToHost({ canonicalRoot: fixture.dataRoot });
  const registration = await client.submitCommand({ operation: 'project.register', scope: { kind: 'registration' },
    payload: { repositoryPath: fixture.repoDirA, displayName: 'Object query', description: null, labels: [] } });
  expect(registration.status).toBe('completed');
  const p = (registration as any).result.project.id;
  expect((await client.submitCommand({ operation: 'settings.global.create', scope: { kind: 'global' },
    payload: { schemaVersion: 2, strategies: { defaultStrategy: { runtime: 'pi', provider: 'anthropic', model: 'claude-sonnet' } } } })).status).toBe('completed');
  expect((await client.createPhase({ projectId: p, id: 'phase-query', title: 'phase', description: null, labels: [] })).status).toBe('completed');
  expect((await client.importFeaturePlan({ projectId: p, phaseId: 'phase-query', expectedRevision: 1,
    plan: { schemaVersion: 1, feature: { title: 'feature', description: null, labels: [], sourceRefs: [] },
      tasks: [{ id: 'task-query', title: 'task', complexity: 'low', acceptance: { criteria: ['ok'] } }] } })).status).toBe('completed');
  const task = (await client.getTask('task-query')).task;
  const featureId = task.featureId;
  const route = { runtime: 'pi', provider: 'anthropic', model: 'claude-sonnet' };
  const created = await client.submitCommand({ operation: 'settings.project.create', scope: { kind: 'project', projectId: p },
    payload: { schemaVersion: 2, strategies: { defaultStrategy: route }, objectOverrides: {
      phase: { 'phase-query': { harness: { runtime: 'pi', locale: 'en-US' } } },
      task: { 'task-query': { strategies: { defaultStrategy: route }, harness: { runtime: 'pi', locale: 'zh-CN' } } },
    } } });
  expect(created.status).toBe('completed');
  const current = await client.getEffectiveSettings(p);
  expect(current.strategies.defaultStrategy?.strategy.model).toBe('claude-sonnet');
  const selected = await client.getEffectiveSettings(p, { taskId: 'task-query' });
  expect(selected.target).toEqual({ projectId: p, phaseId: 'phase-query', featureId, taskId: 'task-query' });
  expect(selected.harness?.value.locale).toBe('zh-CN');
  for (const json of [false, true]) {
    let stdout = '', stderr = '';
    const result = await runAppCli({ args: ['config', 'effective', '--project', p, '--task', task.id,
      '--data-root', fixture.dataRoot, ...(json ? ['--json'] : [])], env: {},
      io: { stdout: text => { stdout += text; }, stderr: text => { stderr += text; } } });
    expect(result.exitCode).toBe(0); expect(stderr).toBe('');
    if (json) expect(JSON.parse(stdout)).toMatchObject({ ok: true, result: { target: { taskId: task.id } } });
    else { expect(stdout).toContain('runtime=pi provider=anthropic model=claude-sonnet'); expect(stdout).toContain('source=task:task-query'); }
  }
  expect(selected.strategies.defaultStrategy?.source).toMatchObject({ scopeType: 'task', scopeId: 'task-query' });
  expect((await client.getEffectiveSettings(p, { featureId })).harness?.value.locale).toBe('en-US');
  expect((await client.getEffectiveSettings(p, { phaseId: 'phase-query' })).harness?.source).toMatchObject({ scopeType: 'phase', scopeId: 'phase-query' });
  expect((await client.updateTaskStrategy({ projectId: p, taskId: task.id, expectedRevision: task.revision, executionConfig: { ...task.executionConfig, maxCodeAttempts: 6 } })).status).toBe('completed');
  const edited = await client.getEffectiveSettings(p, { taskId: task.id });
  expect(edited.explicitTaskStrategy).toMatchObject({ strategy: { runtime: 'pi', model: 'claude-sonnet' }, source: { scopeType: 'task', scopeId: task.id, scopeRevision: task.revision + 1 } });
  await expect(client.getEffectiveSettings(p, { taskId: 'missing' })).rejects.toThrow();
  await expect(client.getEffectiveSettings(p, { taskId: 'task-query', phaseId: 'phase-query' })).rejects.toThrow();
  const other = await client.submitCommand({ operation: 'project.register', scope: { kind: 'registration' },
    payload: { repositoryPath: fixture.repoDirB, displayName: 'other', description: null, labels: [] } });
  expect(other.status).toBe('completed');
  await expect(client.getEffectiveSettings((other as any).result.project.id, { taskId: 'task-query' })).rejects.toThrow();
});
