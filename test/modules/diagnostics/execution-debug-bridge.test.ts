import { mkdir, readFile, readdir, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, it } from 'vitest';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { debugEvent, debugSpan, withDebugScope } from '../../../packages/core/src/application/execution-debug.ts';
import { createPinoStructuredLogger } from '../../../packages/core/src/adapters/logging/pino-structured-log.ts';
import { createProgressLogWriter } from '../../../packages/core/src/adapters/fs/execution-progress-log.ts';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it('[case:pino-envelope] bridges debug events through Pino while retaining legacy facts and safe known context', async () => {
  const sandbox = createTempSandbox('shiploop-debug-bridge-');
  const log = createExecutionDebug({ dataRoot: sandbox.path, hostInstanceId: 'host-one', sourceRevision: 'revision-one' });
  try {
    await log.configure({ enabled: true });
    log.run({ projectId: 'project', batchId: 'batch', runId: 'run', taskId: 'task', featureCode: 'P09-1', taskCode: 'F-003' },
      () => debugEvent('runtime.result', { revision: 3, reason: 'retry_wait', provider: 'provider', model: 'model',
        stage: 'execution', status: 'waiting', prompt: 'PRIVATE_PROMPT', token: 'PRIVATE_TOKEN' }));
    await log.flush();
    const raw = JSON.parse((await readFile(join(sandbox.path, 'logs/debug/batch.jsonl'), 'utf8')).trim());
    expect(raw).toMatchObject({ schemaVersion: 1, severity: 'debug', level: 'debug', event: 'runtime.result', phase: 'decision',
      hostInstanceId: 'host-one', sourceRevision: 'revision-one', provider: 'provider', model: 'model', stage: 'execution', status: 'waiting',
      featureCode: 'P09-1', taskCode: 'F-003', facts: { revision: 3, reason: 'retry_wait' } });
    expect(raw.sequence).toBeGreaterThan(0);
    expect(JSON.stringify(raw)).not.toContain('PRIVATE');
    expect((await log.read({ batchId: 'batch' })).records).toEqual([raw]);
  } finally { await log.close(); sandbox.cleanup(); }
});

it('[case:switch] keeps debug off without files, persists project filtering and leaves normal/progress logging enabled', async () => {
  const sandbox = createTempSandbox('shiploop-debug-switch-');
  const log = createExecutionDebug({ dataRoot: sandbox.path });
  const normalLines: string[] = [];
  const normal = createPinoStructuredLogger({ destination: new Writable({ write(chunk: Buffer, _encoding, done) {
    normalLines.push(chunk.toString()); done();
  } }) });
  try {
    log.run({}, () => debugEvent('debug.disabled'));
    await log.flush();
    expect(await readdir(sandbox.path)).toEqual([]);
    await log.configure({ enabled: false });
    expect(await readdir(sandbox.path)).toEqual(['host']);
    createProgressLogWriter(sandbox.path).appendBatch('batch', 'normal progress');
    normal.logger.log('info', 'host.working');
    await normal.flush();
    expect(normalLines).toHaveLength(1);
    expect(await readFile(join(sandbox.path, 'logs/batches/batch.log'), 'utf8')).toBe('normal progress\n');
    await expect(stat(join(sandbox.path, 'logs/debug'))).rejects.toMatchObject({ code: 'ENOENT' });
    await log.configure({ enabled: true, projectId: 'allowed' });
    const reopened = createExecutionDebug({ dataRoot: sandbox.path });
    try { expect(reopened.status()).toMatchObject({ enabled: true, projectId: 'allowed' }); }
    finally { await reopened.close(); }
    log.run({ projectId: 'other', batchId: 'other' }, () => debugEvent('debug.filtered'));
    log.run({ projectId: 'allowed', batchId: 'batch' }, () => debugEvent('debug.allowed'));
    await log.configure({ enabled: false });
    const before = await readFile(join(sandbox.path, 'logs/debug/batch.jsonl'), 'utf8');
    log.run({ projectId: 'allowed', batchId: 'batch' }, () => debugSpan('debug.disabled', () => 42));
    await log.flush();
    expect(await readFile(join(sandbox.path, 'logs/debug/batch.jsonl'), 'utf8')).toBe(before);
    expect(await readdir(join(sandbox.path, 'logs/debug'))).not.toContain('other.jsonl');
    const disabled = createExecutionDebug({ dataRoot: sandbox.path });
    try { expect(disabled.status().enabled).toBe(false); } finally { await disabled.close(); }
  } finally { await log.close(); await normal.close(); sandbox.cleanup(); }
});

it('[case:interleaving] preserves original Promises, nested spans and Run/Task contexts across controlled interleaving', async () => {
  const sandbox = createTempSandbox('shiploop-debug-context-');
  const log = createExecutionDebug({ dataRoot: sandbox.path });
  const enteredA = barrier(), enteredB = barrier(), finishA = barrier(), finishB = barrier();
  const businessError = Object.assign(new Error('PRIVATE_FAILURE'), { code: 'TOOL_FAILED' });
  try {
    await log.configure({ enabled: true });
    const service = log.instrument('port', Object.freeze({
      execute: (work: () => Promise<void>) => work(), read: () => 7,
      fail: () => { throw businessError; },
    }));
    expect(service.read()).toBe(7);
    expect(() => service.fail()).toThrow(businessError);
    let originalA!: Promise<void>, originalB!: Promise<void>;
    const runA = log.run({ batchId: 'batch', runId: 'run-a', taskId: 'task-a', provider: 'provider-a' }, () => service.execute(() => {
      originalA = (async () => {
        enteredA.release(); await enteredB.promise;
        withDebugScope({ taskId: 'task-a-child' }, () => debugSpan('task.child', () => debugEvent('tool.a.child')));
        await finishA.promise;
        debugEvent('tool.a.restored');
      })();
      return originalA;
    }));
    const runB = log.run({ batchId: 'batch', runId: 'run-b', taskId: 'task-b', provider: 'provider-b' }, () => service.execute(() => {
      originalB = (async () => { enteredB.release(); await enteredA.promise; await finishB.promise; debugEvent('tool.b'); })();
      return originalB;
    }));
    expect(runA).toBe(originalA); expect(runB).toBe(originalB);
    await Promise.all([enteredA.promise, enteredB.promise]);
    expect(log.status().active.filter(r => r.event === 'port.execute').map(r => r.runId).sort()).toEqual(['run-a', 'run-b']);
    finishB.release(); await runB;
    expect(log.status().active.filter(r => r.event === 'port.execute').map(r => r.runId)).toEqual(['run-a']);
    finishA.release(); await runA;
    await log.flush();
    const records = (await log.read({ batchId: 'batch' })).records;
    const parentA = records.find(r => r.event === 'port.execute' && r.phase === 'start' && r.runId === 'run-a')!;
    const parentB = records.find(r => r.event === 'port.execute' && r.phase === 'start' && r.runId === 'run-b')!;
    expect(parentA).toMatchObject({ stage: 'port', provider: 'provider-a' });
    expect(parentB).toMatchObject({ stage: 'port', provider: 'provider-b' });
    const child = records.find(r => r.event === 'task.child' && r.phase === 'start')!;
    expect(child).toMatchObject({ runId: 'run-a', taskId: 'task-a-child', parentSpanId: parentA.spanId });
    expect(records.find(r => r.event === 'tool.a.child')).toMatchObject({ runId: 'run-a', taskId: 'task-a-child', provider: 'provider-a', parentSpanId: child.spanId });
    expect(records.find(r => r.event === 'tool.a.restored')).toMatchObject({ runId: 'run-a', taskId: 'task-a', parentSpanId: parentA.spanId });
    expect(records.find(r => r.event === 'tool.b')).toMatchObject({ runId: 'run-b', taskId: 'task-b', provider: 'provider-b', parentSpanId: parentB.spanId });
    expect(log.status().active).toEqual([]);
    const rejected = Promise.reject(businessError);
    const observed = log.run({ batchId: 'batch' }, () => debugSpan('tool.reject', () => rejected));
    expect(observed).toBe(rejected);
    await expect(observed).rejects.toBe(businessError);
    await log.flush();
    expect((await log.read({ batchId: 'batch' })).records.at(-1)).toMatchObject({ phase: 'error', level: 'error', error: { code: 'TOOL_FAILED' } });
  } finally { finishA.release(); finishB.release(); await log.close(); sandbox.cleanup(); }
});

it('[case:wait-isolation] suppresses repeated waits per Task and retains their repeat count on the next decision', async () => {
  const sandbox = createTempSandbox('shiploop-debug-waits-');
  const log = createExecutionDebug({ dataRoot: sandbox.path });
  try {
    await log.configure({ enabled: true });
    for (const taskId of ['task-a', 'task-b']) log.run({ batchId: 'batch', runId: 'run', taskId }, () => {
      debugEvent('scheduler.wait', { reason: 'dependency_wait' });
      debugEvent('scheduler.wait', { reason: 'dependency_wait' });
      debugEvent('scheduler.wait', { reason: 'dependency_wait' });
      debugEvent('scheduler.wait', { reason: 'resource_wait' });
    });
    const records = (await log.read({ batchId: 'batch' })).records;
    expect(records.map(r => [r.taskId, r.facts])).toEqual([
      ['task-a', { reason: 'dependency_wait' }], ['task-a', { reason: 'resource_wait', repeatCount: 2 }],
      ['task-b', { reason: 'dependency_wait' }], ['task-b', { reason: 'resource_wait', repeatCount: 2 }],
    ]);
  } finally { await log.close(); sandbox.cleanup(); }
});

it('[case:mixed-pages] pages legacy and new rotated files after malformed lines and a crash tail without using mtime as a cursor', async () => {
  const sandbox = createTempSandbox('shiploop-debug-pages-');
  const log = createExecutionDebug({ dataRoot: sandbox.path, maxFileBytes: 900, maxFiles: 20 });
  const root = join(sandbox.path, 'logs/debug');
  try {
    await log.configure({ enabled: true }); await log.flush();
    const legacy = (sequence: number) => JSON.stringify({ schemaVersion: 1, time: '2020-01-01T00:00:00.000Z', sequence,
      event: 'legacy.result', phase: 'end', batchId: 'batch', runId: 'run', hostInstanceId: 'old-host', sourceRevision: 'old-revision',
      featureCode: 'P09-1', taskCode: 'F-003', facts: { revision: sequence } });
    await writeFile(join(root, 'batch.jsonl.2'), 'broken\nnull\n' + legacy(1) + '\n');
    await writeFile(join(root, 'batch.jsonl.1'), legacy(2) + '\n');
    await writeFile(join(root, 'batch.jsonl'), '{"schemaVersion":1,"interrupted":');
    for (let revision = 3; revision <= 10; revision++) log.run({ batchId: 'batch', runId: 'run' }, () => debugEvent('runtime.result', { revision }));
    await log.flush();
    const names = (await readdir(root)).filter(name => name.startsWith('batch.'));
    expect(names.length).toBeGreaterThan(3);
    for (const name of names) await utimes(join(root, name), new Date(0), new Date(0));
    const revisions: unknown[] = [], sequences: number[] = [];
    let after = 0;
    for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
      const page = await log.read({ batchId: 'batch', after, limit: 2 });
      expect(page.oldestSequence).toBe(1);
      revisions.push(...page.records.map(r => r.facts?.revision)); sequences.push(...page.records.map(r => r.sequence));
      if (after === 0) {
        expect(page.records[0]).toMatchObject({ hostInstanceId: 'old-host', sourceRevision: 'old-revision', featureCode: 'P09-1', taskCode: 'F-003' });
        expect(page.records[0]).not.toHaveProperty('level');
      }
      expect(page.cursor).toBeGreaterThan(after); after = page.cursor;
      if (!page.truncated) break;
    }
    expect(revisions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(new Set(sequences).size).toBe(10);
    expect((await log.read({ batchId: 'batch', after })).records).toEqual([]);
  } finally { await log.close(); sandbox.cleanup(); }
});

it('[case:limits] enforces file bytes/count, owner permissions, retention and total storage limits on actual files', async () => {
  const sandbox = createTempSandbox('shiploop-debug-limits-');
  const root = join(sandbox.path, 'logs/debug');
  const log = createExecutionDebug({ dataRoot: sandbox.path, maxFileBytes: 900, maxFiles: 2, maxTotalBytes: 2200, retentionDays: 1 });
  try {
    await log.configure({ enabled: true }); await log.flush();
    await writeFile(join(root, 'expired.jsonl'), 'expired\n');
    await utimes(join(root, 'expired.jsonl'), new Date(0), new Date(0));
    await writeFile(join(root, 'large.jsonl'), 'x'.repeat(2000));
    await utimes(join(root, 'large.jsonl'), new Date(Date.now() - 10000), new Date(Date.now() - 10000));
    for (let revision = 0; revision < 20; revision++) log.run({ batchId: 'batch' }, () => debugEvent('runtime.result', { revision }));
    await log.flush();
    const names = await readdir(root);
    expect(names).not.toContain('expired.jsonl'); expect(names).not.toContain('large.jsonl');
    expect(names.filter(name => name.startsWith('batch.'))).toHaveLength(2);
    const stats = await Promise.all(names.map(name => stat(join(root, name))));
    expect(stats.every(info => info.size <= 900 && (info.mode & 0o777) === 0o600)).toBe(true);
    expect(stats.reduce((sum, info) => sum + info.size, 0)).toBeLessThanOrEqual(2200);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(sandbox.path, 'host/debug.json'))).mode & 0o777).toBe(0o600);
    const page = await log.read({ batchId: 'batch' });
    const revisions = page.records.map(r => r.facts!.revision as number);
    expect(revisions.at(-1)).toBe(19);
    expect(revisions).toEqual(Array.from({ length: revisions.length }, (_, i) => 20 - revisions.length + i));
  } finally { await log.close(); sandbox.cleanup(); }
});

it('[case:write-failure] rejects directory/file/rotation symlinks, counts failures and allows later safe writes', async () => {
  const sandbox = createTempSandbox('shiploop-debug-failure-');
  const log = createExecutionDebug({ dataRoot: sandbox.path, maxFiles: 2, maxFileBytes: 900 });
  try {
    await log.configure({ enabled: true }); await log.flush();
    const root = join(sandbox.path, 'logs/debug'), protectedFile = join(sandbox.path, 'protected');
    await writeFile(protectedFile, 'unchanged');
    await symlink(protectedFile, join(root, 'unsafe.jsonl'));
    const error = new Error('PRIVATE_BUSINESS');
    expect(log.run({ batchId: 'unsafe' }, () => debugSpan('tool.safe', () => 42))).toBe(42);
    let caught: unknown;
    try { log.run({ batchId: 'unsafe' }, () => debugSpan('tool.fail', () => { throw error; })); }
    catch (value) { caught = value; }
    expect(caught).toBe(error);
    await log.flush(); expect(log.status().writeFailures).toBeGreaterThan(0);
    await expect(log.read({ batchId: 'unsafe' })).rejects.toThrow('debug_file_invalid');
    await unlink(join(root, 'unsafe.jsonl'));
    await writeFile(join(root, 'batch.jsonl'), 'x'.repeat(890));
    await symlink(protectedFile, join(root, 'batch.jsonl.1'));
    const failures = log.status().writeFailures;
    log.run({ batchId: 'batch' }, () => debugEvent('tool.result'));
    await log.flush(); expect(log.status().writeFailures).toBeGreaterThan(failures);
    await unlink(join(root, 'batch.jsonl.1'));
    log.run({ batchId: 'batch' }, () => debugEvent('tool.recovered'));
    expect((await log.read({ batchId: 'batch' })).records.at(-1)?.event).toBe('tool.recovered');
    expect(await readFile(protectedFile, 'utf8')).toBe('unchanged');
    await expect(log.read({ batchId: '../escape' })).rejects.toThrow('debug_read_invalid');
    await mkdir(join(sandbox.path, 'outside'));
    await mkdir(join(sandbox.path, 'second'));
    await symlink(join(sandbox.path, 'outside'), join(sandbox.path, 'second/logs'));
    const second = createExecutionDebug({ dataRoot: join(sandbox.path, 'second') });
    try {
      await second.configure({ enabled: true }); await second.flush();
      expect(second.status().writeFailures).toBeGreaterThan(0);
      expect(await readdir(join(sandbox.path, 'outside'))).toEqual([]);
    } finally { await second.close(); }
  } finally { await log.close(); sandbox.cleanup(); }
});

it('[case:hostile-debug] does not execute payload accessors or serializers and preserves business results on projection failures', async () => {
  const sandbox = createTempSandbox('shiploop-debug-hostile-');
  const log = createExecutionDebug({ dataRoot: sandbox.path });
  let calls = 0;
  const getter = Object.defineProperty({}, 'status', { enumerable: true, get() { calls++; return 'PRIVATE_GETTER'; } });
  const arrayGetter = Object.defineProperty([{}], '0', { get() { calls++; return { status: 'PRIVATE_ARRAY' }; } });
  const errorGetter = Object.defineProperty(new Error('PRIVATE_MESSAGE'), 'code', { get() { calls++; return 'PRIVATE_ERROR'; } });
  try {
    await log.configure({ enabled: true });
    log.run({ batchId: 'batch' }, () => {
      debugEvent('tool.getter', getter);
      debugEvent('tool.array', { results: arrayGetter });
      debugEvent('tool.error', undefined, 'error', errorGetter);
      debugEvent('tool.serializer', { status: 'finished', toJSON() { calls++; return 'PRIVATE_JSON'; } });
      debugEvent('tool.credential', { provider: 'sk-PRIVATE_KEY', model: 'model' });
    });
    const hostile = new Proxy({}, { ownKeys() { throw new Error('PRIVATE_PROXY'); } });
    const wrapped = log.instrument('port', { execute: (_input: object) => 42 });
    expect(() => wrapped.execute(hostile)).not.toThrow();
    expect(wrapped.execute(hostile)).toBe(42);
    const revoked = Proxy.revocable({}, {}); revoked.revoke();
    expect(wrapped.execute({ results: [revoked.proxy] })).toBe(42);
    expect(calls).toBe(0);
    const page = await log.read({ batchId: 'batch' });
    expect(JSON.stringify(page)).not.toContain('PRIVATE');
    const before = log.status().dropped;
    expect(log.run({ batchId: 'batch' }, () => debugSpan('tool.large', () => 42, {
      results: Array.from({ length: 32 }, () => ({ runId: 'r'.repeat(256), taskId: 't'.repeat(256), revision: 1 })),
    }))).toBe(42);
    expect(log.status().dropped).toBeGreaterThan(before);
    expect(log.status().lastError).toBe('log_projection_failed');
  } finally { await log.close(); sandbox.cleanup(); }
});
