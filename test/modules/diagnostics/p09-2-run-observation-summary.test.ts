import { expect, it } from 'vitest';
import { summarizeRunObservations } from '../../../packages/core/src/application/run-observation-summary.ts';
import { projectRunObservation, runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { decodeProgressObservation, readRunProgress } from '../../../packages/core/src/adapters/fs/run-progress-query.ts';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { readRunObservationSnapshot } from '../../../packages/core/src/adapters/sqlite/run-observation-snapshot.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

function event(node: 'task.claimed' | 'session.started' | 'session.finished', id: string, seq: number, taskId: string, attemptId: string) {
  const result = projectRunObservation({ schemaVersion: 1, node, occurredAt: '2026-01-01T00:00:00.000Z',
    source: { kind: 'state_event', streamId: 'root', eventId: id, sequence: seq }, runId: 'run', taskId, attemptId,
    status: node === 'session.started' ? 'running' : 'succeeded' });
  if (!result.ok) throw Error(result.code);
  return result.event;
}

it('keeps DAG branches, deduplicates replay and does not let an old attempt override the snapshot', () => {
  const old = event('session.finished', 'old', 99, 'a', 'old');
  const active = event('session.started', 'new', 2, 'a', 'new');
  const other = event('task.claimed', 'other', 1, 'b', 'b1');
  const snapshot = { status: 'running', tasks: [
    { taskId: 'a', status: 'running', attemptId: 'new', dependsOn: [] },
    { taskId: 'b', status: 'pending', attemptId: 'b1', dependsOn: ['a'] },
  ] };
  const first = summarizeRunObservations('run', [old, active, other, active], snapshot, []);
  expect(first).toEqual(summarizeRunObservations('run', [active, other, old], snapshot, []));
  expect(first.state).toBe('running');
  expect(first.nodes).toHaveLength(3);
  expect(first.branches.find(b => b.taskId === 'a')).toMatchObject({ attemptId: 'new', active: ['session.started'] });
  expect(first.branches.find(b => b.taskId === 'b')?.dependsOn).toEqual(['a']);
  expect(first.completeness).toBe('partial');
});


it('round trips the validated source identity through normal structured logging', () => {
  const input = event('session.finished', 'event', 12, 'a', 'attempt');
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const fields = runObservationLogFields(input)!;
  logger.log('info', 'execution.progress.session_finished', { ...fields, facts: { ...(fields.facts as object), prompt: 'secret-body' } });
  expect(decodeProgressObservation(records[0])).toEqual(input);
  expect(JSON.stringify(records)).not.toContain('secret-body');
  expect(decodeProgressObservation({ ...records[0], eventId: 'forged' })).toBeUndefined();
});

it('round trips independently ordered Git, verification, notification and Host sources', () => {
  const samples = [
    { node: 'run.started', status: 'running', confirmation: 'execution_entered', source: { kind: 'host_hook', hostInstanceId: 'host', sequence: 1 } },
    { node: 'verification.finished', status: 'succeeded', source: { kind: 'verification_batch', streamId: 'root', operationId: 'verify', sequence: 2 } },
    { node: 'git.commit.completed', status: 'succeeded', source: { kind: 'git_operation', streamId: 'root', operationId: 'git', sequence: 3 } },
    { node: 'notification.delivered', status: 'succeeded', confirmation: 'delivery_confirmed', source: { kind: 'notification_delivery', streamId: 'root', operationId: 'delivery', attempt: 2, sequence: 4, eventId: 'origin', channelId: 'channel', claimGeneration: 1 } },
  ];
  for (const sample of samples) {
    const projected = projectRunObservation({ schemaVersion: 1, occurredAt: '2026-01-01T00:00:00.000Z', runId: 'run', ...sample });
    expect(projected.ok).toBe(true);
    if (!projected.ok) continue;
    const records: StructuredLogRecord[] = [];
    const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
    logger.log('info', `execution.progress.${sample.node.replace(/\./g, '_')}`, runObservationLogFields(projected.event)!);
    expect(decodeProgressObservation(records[0])).toEqual(projected.event);
  }
});

it('reads only the requested Run, marks old records and partial tails, and works while debug is disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p09-query-'));
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const input = event('session.finished', 'source', 12, 'a', 'attempt');
  logger.log('info', 'execution.progress.session_finished', { ...runObservationLogFields(input), batchId: 'batch' });
  const good = records[0]!;
  await mkdir(join(root, 'logs', 'batches'), { recursive: true });
  await writeFile(join(root, 'logs', 'batches', 'batch.jsonl'), [JSON.stringify(good), JSON.stringify({ ...good, runId: 'other' }),
    JSON.stringify({ schemaVersion: 1, event: good.event, runId: 'run', message: 'secret-body' }), '{"partial":'].join('\n'));
  const debug = createExecutionDebug({ dataRoot: root, runObservations: runId => readRunProgress(root, runId, 'batch', { status: 'running', tasks: [] }) });
  try {
    expect(debug.status().enabled).toBe(false);
    const page = await debug.read({ runId: 'run' });
    expect(page.records).toEqual([]);
    expect(page.observation?.nodes).toHaveLength(1);
    expect(page.observation?.gaps).toEqual(expect.arrayContaining(['partial_tail', 'legacy_or_invalid_observation']));
    expect(JSON.stringify(page)).not.toContain('secret-body');
  } finally { await debug.close(); await rm(root, { recursive: true, force: true }); }
});

it('routes a Run-bound preflight through normal progress without a debug switch or business writes', () => {
  const sql: string[] = [], records: StructuredLogRecord[] = [];
  const session = { database: { prepare(query: string) {
    sql.push(query);
    if (!query.startsWith('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs')) throw Error('unavailable');
    return { get: () => ({ id: 'run', project_id: 'project', feature_id: 'feature', batch_id: 'batch', status: 'running', reason: null }) };
  } } } as any;
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const progress = createExecutionProgressLog({ session, dataRoot: '/unused', logger, textEnabled: false });
  const event = projectRunObservation({ schemaVersion: 1, node: 'execution.preflight.completed', status: 'succeeded',
    occurredAt: '2026-01-01T00:00:00.000Z', source: { kind: 'host_hook', hostInstanceId: 'host', sequence: 1 },
    runId: 'run', projectId: 'project', featureId: 'feature' });
  if (!event.ok) throw Error(event.code);
  try {
    expect(progress.observe(event.event)).toBe(true);
    expect(decodeProgressObservation(records[0])).toMatchObject({ node: 'execution.preflight.completed', runId: 'run', batchId: 'batch' });
    expect(sql.every(query => /^SELECT\b/i.test(query))).toBe(true);
  } finally { progress.close(); }
});

it('reads a scoped snapshot using only SELECT statements and keeps Task dependencies', () => {
  const queries: string[] = [];
  const session = { database: { prepare(sql: string) {
    queries.push(sql);
    return { get: () => ({ project_id: 'project', feature_id: 'feature', batch_id: 'batch', status: 'paused', reason: 'approval' }),
      all: (...args: string[]) => sql.includes('FROM tasks t')
        ? (expect(args).toEqual(['run', 'project', 'feature']), [{ id: 'a', status: 'running', attempt_id: 'a2' }, { id: 'b', status: 'pending', attempt_id: null }])
        : (expect(args).toEqual(['project', 'feature']), [{ task_id: 'b', depends_on_id: 'a' }]) };
  } } } as any;
  const result = readRunObservationSnapshot(session, 'run');
  expect(result).toMatchObject({ batchId: 'batch', snapshot: { status: 'waiting_human', tasks: [
    { taskId: 'a', attemptId: 'a2' }, { taskId: 'b', dependsOn: ['a'] },
  ] } });
  expect(queries).toHaveLength(3);
  expect(queries.every(sql => /^SELECT\b/i.test(sql))).toBe(true);
});

it('pages distinct observations using a stable cursor without ordering incomparable sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p09-pages-'));
  try {
    await mkdir(join(root, 'logs', 'batches'), { recursive: true });
    const rows: StructuredLogRecord[] = [];
    const logger = createStructuredLogger({ sink: { write: row => { rows.push(row); } } });
    for (let i = 0; i < 105; i++) {
      const sample = event('task.claimed', `id-${i}`, i, `task-${i}`, `attempt-${i}`);
      logger.log('info', 'execution.progress.task_claimed', { ...runObservationLogFields(sample), batchId: 'batch' });
    }
    await writeFile(join(root, 'logs', 'batches', 'batch.jsonl'), rows.reverse().map(row => JSON.stringify(row)).join('\n') + '\n');
    const first = await readRunProgress(root, 'run', 'batch', undefined);
    const second = await readRunProgress(root, 'run', 'batch', undefined, first.observationCursor!);
    expect(first.observationTruncated).toBe(true);
    expect(second.observationTruncated).toBe(false);
    expect(new Set([...first.nodes, ...second.nodes].map(node => node.eventId)).size).toBe(105);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('does not compare sequence numbers across unrelated sources or manufacture execution from queued state', () => {
  const specs = [
    { node: 'verification.finished', source: { kind: 'verification_batch', streamId: 'root', operationId: 'verify', sequence: 100 } },
    { node: 'git.commit.completed', source: { kind: 'git_operation', streamId: 'root', operationId: 'git', sequence: 1 } },
  ];
  const observations = specs.map(spec => {
    const p = projectRunObservation({ schemaVersion: 1, occurredAt: '2026-01-01T00:00:00.000Z', status: 'succeeded',
      runId: 'run', taskId: 'a', attemptId: 'attempt', ...spec });
    if (!p.ok) throw Error(p.code);
    return p.event;
  });
  const result = summarizeRunObservations('run', observations, { status: 'queued', tasks: [{ taskId: 'a', status: 'pending', attemptId: 'attempt', dependsOn: [] }] }, []);
  expect(result.state).toBe('unknown');
  expect(result.branches[0]?.lastSucceeded).toEqual(['git.commit.completed', 'verification.finished']);
});

it('treats missing terminal evidence and conflicting durable state as diagnostic gaps', () => {
  const result = summarizeRunObservations('run', [], { status: 'completed', tasks: [] }, []);
  expect(result.state).toBe('completed');
  expect(result.source).toBe('business_snapshot');
  expect(result.gaps).toContain('terminal_observation_missing');
  expect(result.completeness).toBe('partial');
  expect(summarizeRunObservations('run', [], undefined, []).state).toBe('unknown');
});
