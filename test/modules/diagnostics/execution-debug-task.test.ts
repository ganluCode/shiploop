import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { debugEvent } from '../../../packages/core/src/application/execution-debug.ts';
import { parseDebugArgs } from '../../../packages/cli/src/debug.ts';

it('paginates task history across controlled batch files in sequence order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'debug-task-'));
  const log = createExecutionDebug({ dataRoot: root, taskBatches: task => task === 'task-a' ? ['batch-a', 'batch-b'] : [],
    enrich: scope => scope.runId === 'run-a' ? { ...scope, batchId: 'batch-a' } : scope });
  try {
    await log.configure({ enabled: true });
    for (const [batchId, runId, taskId, revision] of [
      ['batch-b', 'run-b', 'task-a', 1], ['batch-a', 'run-a', 'task-a', 2],
      ['batch-b', 'run-b', 'task-a', 3], ['batch-a', 'run-a', 'task-other', 4],
    ] as const) log.run({ batchId, runId, taskId }, () => debugEvent('task.progress', { revision }));
    await log.flush();
    await symlink('/missing', join(root, 'logs/debug/unrelated.jsonl'));
    await writeFile(join(root, 'logs/debug/batch-a.jsonl.1'), JSON.stringify({ schemaVersion: 1, sequence: 1, event: 'legacy' }) + '\n');
    const first = await log.read({ taskId: 'task-a', limit: 1 });
    const second = await log.read({ taskId: 'task-a', after: first.cursor, limit: 2 });
    expect([...first.records, ...second.records].map(row => row.facts?.revision)).toEqual([1, 2, 3]);
    expect(first.truncated).toBe(true);
    expect((await log.read({ taskId: 'task-a', runId: 'run-a' })).records.map(row => row.facts?.revision)).toEqual([2]);
    expect((await log.read({ taskId: 'task-a', batchId: 'batch-b' })).records.map(row => row.facts?.revision)).toEqual([1, 3]);
    expect((await log.read({ taskId: 'missing' })).records).toEqual([]);
    for (const input of [{ taskId: '../x' }, { taskId: 'task-a', after: -1 }, { taskId: 'task-a', limit: 201 }, { taskId: 'task-a', unexpected: true }]) {
      await expect(log.read(input)).rejects.toThrow('debug_read_invalid');
    }
  } finally { await log.close(); await rm(root, { recursive: true, force: true }); }
});

it('accepts task selectors with run or batch and rejects invalid task flags', () => {
  expect(parseDebugArgs(['debug', 'logs', '--task', 'task-a', '--run', 'run-a']).taskId).toBe('task-a');
  expect(parseDebugArgs(['debug', 'logs', '--task', 'task-a', '--batch', 'batch-a']).batchId).toBe('batch-a');
  for (const args of [['debug','logs','--task','../bad'], ['debug','logs','--task','a','--task','b'], ['debug','status','--task','a']]) {
    expect(() => parseDebugArgs(args)).toThrow();
  }
});
