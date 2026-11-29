import { mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { debugEvent, debugSpan, withDebugScope, debugError, debugFacts } from '../../../packages/core/src/application/execution-debug.ts';

it('retains Git retry and notification health facts in the debug projection', () => {
  const facts = { causeReason: 'dns_failed', retryAttempts: 2, retryLimit: 5,
    retryStoppedBy: 'git_budget_exhausted', remainingBudgetMs: 100,
    blockedSequence: 32, consecutiveFailures: 3 };
  expect(debugFacts({ ...facts, credential: 'private' })).toEqual(facts);
});

it('is off by default, hot switches, persists outside SQLite and isolates concurrent Run contexts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shiploop-debug-'));
  const log = createExecutionDebug({ dataRoot: root, hostInstanceId: 'host-one', sourceRevision: 'revision-one' });
  log.run({ projectId: 'project-one', batchId: 'batch-one', runId: 'disabled' }, () => debugEvent('runtime.start'));
  expect((await readdir(root))).toEqual([]);
  await log.configure({ enabled: true, projectId: 'project-one' });
  await Promise.all(['run-one', 'run-two'].map(runId => log.run({ projectId: 'project-one', batchId: 'batch-one', runId },
    () => debugSpan('runtime.request', async () => {
      await new Promise(resolve => setTimeout(resolve, runId === 'run-one' ? 5 : 1));
      withDebugScope({ taskId: `task-${runId}` }, () => debugEvent('runtime.tool', { status: 'finished', prompt: 'NEVER_STORE', auth: 'SECRET' }));
    }))));
  log.run({ projectId: 'other', batchId: 'other' }, () => debugEvent('runtime.start'));
  await log.flush();
  const page = await log.read({ batchId: 'batch-one' });
  expect(page.records.filter(r => r.event === 'runtime.tool').map(r => [r.runId, r.taskId]).sort()).toEqual([
    ['run-one', 'task-run-one'], ['run-two', 'task-run-two'],
  ]);
  expect(JSON.stringify(page)).not.toMatch(/NEVER_STORE|SECRET|disabled/);
  expect(page.records).toHaveLength(6);
  expect(page.records[0]).toMatchObject({ hostInstanceId: 'host-one', sourceRevision: 'revision-one' });
  await log.configure({ enabled: false });
  log.run({ projectId: 'project-one', batchId: 'batch-one' }, () => debugEvent('runtime.start'));
  await log.flush();
  expect((await log.read({ batchId: 'batch-one' })).records).toHaveLength(6);
  const reopened = createExecutionDebug({ dataRoot: root });
  expect(reopened.status().enabled).toBe(false);
  await log.close(); await reopened.close();
});

it('preserves sync return and original errors, emits safe cause chains and never consumes a rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shiploop-debug-'));
  const log = createExecutionDebug({ dataRoot: root });
  await log.configure({ enabled: true });
  const cause = Object.assign(new Error('secret raw message'), { code: 'ECONNRESET' });
  const error = Object.assign(new Error('private payload'), { reason: 'push_failed', cause });
  expect(log.run({}, () => debugSpan('gate.sync', () => 42))).toBe(42);
  await expect(log.run({ batchId: 'batch' }, () => debugSpan('git.push', async () => { throw error; }))).rejects.toBe(error);
  await log.flush();
  const records = (await log.read({ batchId: 'batch' })).records;
  expect(records[1]).toMatchObject({ event: 'git.push', phase: 'error', error: { reason: 'push_failed', cause: { code: 'ECONNRESET' } } });
  expect(JSON.stringify(records)).not.toMatch(/secret raw|private payload/);
  await log.close();
});

it('bounds rotation, rejects path traversal and symlinks, and reports write failure without failing work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shiploop-debug-'));
  const log = createExecutionDebug({ dataRoot: root, maxFileBytes: 1024, maxFiles: 2, maxTotalBytes: 4096 });
  await log.configure({ enabled: true });
  for (let i = 0; i < 30; i++) log.run({ batchId: 'batch' }, () => debugEvent('gate.result', { revision: i }));
  await log.flush();
  expect((await readdir(join(root, 'logs/debug'))).filter(x => x.startsWith('batch.')).length).toBeLessThanOrEqual(2);
  await expect(log.read({ batchId: '../outside' })).rejects.toThrow();
  const target = join(root, 'protected'); await writeFile(target, 'unchanged');
  await symlink(target, join(root, 'logs/debug/unsafe.jsonl'));
  expect(log.run({ batchId: 'unsafe' }, () => debugSpan('gate.safe', () => 42))).toBe(42);
  await log.flush();
  expect(log.status().writeFailures).toBeGreaterThan(0);
  expect(await readFile(target, 'utf8')).toBe('unchanged');
  await log.close();
});

it('retains exact SQLite constraint identifiers without retaining arbitrary exception messages', () => {
  expect(debugError(Object.assign(new Error('UNIQUE constraint failed: planning_contexts.project_id, planning_contexts.feature_id'),
    { code: 'SQLITE_CONSTRAINT_UNIQUE' }))).toMatchObject({ constraint: 'unique', columns: ['planning_contexts.project_id', 'planning_contexts.feature_id'] });
  expect(JSON.stringify(debugError(new Error('Bearer PRIVATE_CREDENTIAL')))).not.toContain('PRIVATE_CREDENTIAL');
});

it('preserves frozen service results, bounds queued records and exposes a hung span', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shiploop-debug-'));
  const log = createExecutionDebug({ dataRoot: root });
  await log.configure({ enabled: true });
  const wrapped = log.instrument('port', Object.freeze({ read: () => 7 }));
  expect(wrapped.read()).toBe(7);
  let release!: () => void;
  const pending = log.run({ runId: 'waiting' }, () => debugSpan('external.wait', () => new Promise<void>(resolve => { release = resolve; })));
  expect(log.status().active).toEqual(expect.arrayContaining([expect.objectContaining({ runId: 'waiting', event: 'external.wait' })]));
  for (let revision = 0; revision < 1400; revision++) log.run({}, () => debugEvent('gate.changed', { revision }));
  expect(log.status().queued).toBeLessThanOrEqual(1024);
  expect(log.status().dropped).toBeGreaterThan(0);
  release(); await pending; await log.flush();
  expect(log.status().active).toEqual([]);
  await log.close();
});

it('paginates without gaps or duplicates and does not scan unrelated Batch files for a Run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shiploop-debug-'));
  const log = createExecutionDebug({ dataRoot: root, enrich: scope => scope.runId === 'run-one' ? { ...scope, batchId: 'batch-one' } : scope });
  await log.configure({ enabled: true });
  for (let revision = 0; revision < 19; revision++) log.run({ batchId: 'batch-one', runId: 'run-one' }, () => debugEvent('gate.changed', { revision }));
  log.run({ batchId: 'batch-other' }, () => debugEvent('other.result'));
  await log.flush();
  const records: number[] = []; let cursor = 0, truncated = true;
  while (truncated) {
    const page = await log.read({ runId: 'run-one', limit: 3, after: cursor });
    records.push(...page.records.map(row => row.facts!.revision as number));
    cursor = page.cursor; truncated = page.truncated;
  }
  expect(records).toEqual(Array.from({ length: 19 }, (_, i) => i));
  await log.close();
});


it('records only ShipLoop code locations from generic errors', () => {
  const error = new Error('secret payload');
  error.stack = 'Error: secret payload\n    at fail (file:///private/secret/packages/core/dist/adapters/work-execution.js:12:34)\n    at /private/secret/user-input.js:56:78';
  expect(debugError(error)).toMatchObject({ source: ['work-execution.js:12:34'] });
  expect(JSON.stringify(debugError(error))).not.toMatch(/secret|private|user-input/);
  const hostile = { name: 'Error', get stack() { throw new Error('do not read'); } };
  expect(() => debugError(hostile)).not.toThrow();
});
