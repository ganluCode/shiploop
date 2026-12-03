import { expect, it } from 'vitest';
import { createStructuredLogger, projectLogFields, summarizeLogTokens } from '../../../packages/core/src/application/structured-log.ts';
import { LOG_LEVELS } from '../../../packages/core/src/ports/structured-log.ts';
import type { LogFields, LogContext, StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';
import type { UsageDiagnosticObservation, UsageMeasurement } from '../../../packages/core/src/ports/usage-diagnostics.ts';
import type { DebugRecord } from '../../../packages/core/src/ports/execution-debug.ts';
import { debugError, debugScopeFrom } from '../../../packages/core/src/application/execution-debug.ts';

it('[case:context] snapshots child bindings and applies child then per-record overrides without inventing identities', () => {
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } },
    clock: () => new Date('2026-11-27T12:00:00.000Z') });
  const bindings = { projectId: 'project-one', phaseId: 'phase-one', batchId: 'batch-one', stage: 'runtime' };
  const parent = logger.child(bindings);
  const child = parent.child({ stage: 'verification', taskId: 'task-one' });
  bindings.projectId = 'changed';
  child.log('info', 'task.checked', { stage: 'delivery', status: 'passed', durationMs: 12 });
  parent.log('debug', 'task.waiting');
  logger.log('warn', 'host.waiting');
  expect(records[0]).toEqual({ schemaVersion: 1, time: '2026-11-27T12:00:00.000Z', level: 'info', event: 'task.checked',
    projectId: 'project-one', phaseId: 'phase-one', batchId: 'batch-one', taskId: 'task-one',
    stage: 'delivery', status: 'passed', durationMs: 12 });
  expect(records[1]).toMatchObject({ stage: 'runtime', projectId: 'project-one' });
  expect(records[1]).not.toHaveProperty('taskId');
  expect(records[2]).not.toHaveProperty('projectId');
  expect(records[2]).not.toHaveProperty('phaseId');
});

function capture() {
  const records: StructuredLogRecord[] = [], drops: string[] = [];
  const logger = createStructuredLogger({ sink: { write: r => { records.push(r); } }, onDrop: code => { drops.push(code); } });
  return { logger, records, drops };
}

it('[case:fields] validates every context field, ignores unknown keys and invalid types, and keeps valid inheritance', () => {
  const { logger, records } = capture();
  const context: Required<LogContext> = { projectId: 'project', phaseId: 'phase', batchId: 'batch', runId: 'run',
    featureId: 'feature', taskId: 'task', attemptId: 'attempt', sessionId: 'session', operationId: 'operation',
    commandId: 'command', featureCode: 'P09-1', taskCode: 'F-001', provider: 'zai-coding-cn', model: 'provider/model-v1',
    stage: 'execution', status: 'completed', errorCode: 'ECONNRESET', durationMs: 0.5, phase: 'decision',
    hostInstanceId: 'host', sourceRevision: 'revision', spanId: 'span', parentSpanId: 'parent',
    traceId: 'a'.repeat(32), otelSpanId: 'b'.repeat(16), invocationId: 'invocation', requestId: 'request', eventId: 'event', verificationBatchId: 'verification', gitOperationId: 'git-operation' };
  const child = logger.child(context);
  child.log('info', 'runtime.result', { prompt: 'PRIVATE_PROMPT', sequence: 7 } as LogFields);
  expect(records[0]).toMatchObject({ ...context, sequence: 7 });
  expect(records[0]).not.toHaveProperty('prompt');
  for (const key of Object.keys(context)) {
    for (const invalid of [null, {}, [], true, NaN, Infinity, -1, '']) {
      child.log('info', 'runtime.result', { [key]: invalid });
      expect(records.at(-1)?.[key as keyof LogContext]).toEqual(context[key as keyof LogContext]);
    }
  }
  for (const level of LOG_LEVELS) logger.log(level, 'runtime.request');
  expect(records.slice(-6).map(r => r.level)).toEqual(LOG_LEVELS);
  expect(records.every(r => r.schemaVersion === 1 && !Number.isNaN(Date.parse(r.time)))).toBe(true);
  const before = records.length;
  logger.log('oops' as 'info', 'runtime.request');
  logger.log('info', 'arbitrary prompt with spaces');
  expect(records).toHaveLength(before);
});

it('[case:legacy] preserves requirement phaseId, diagnostic phase, stage and old version-one records', () => {
  const legacy: DebugRecord = { schemaVersion: 1, time: '2026-11-27T12:00:00.000Z', event: 'runtime.request',
    phase: 'end', hostInstanceId: 'host', sourceRevision: 'revision', sequence: 1 };
  const extended: DebugRecord = { ...legacy, phaseId: 'requirement-phase', stage: 'verification',
    level: 'info', provider: 'provider', model: 'model', status: 'passed', errorCode: 'NONE' };
  const { logger, records } = capture();
  logger.log('debug', legacy.event, legacy);
  logger.log('info', extended.event, extended);
  expect(records[0]).toMatchObject({ phase: 'end', sequence: 1 });
  expect(records[0]).not.toHaveProperty('phaseId');
  expect(records[1]).toMatchObject({ phase: 'end', phaseId: 'requirement-phase', stage: 'verification' });
  expect(debugScopeFrom(extended)).toMatchObject({ phaseId: 'requirement-phase' });
});

it('[case:safe-summary] projects nested summaries and Error causes without bodies, messages, stacks or credentials', () => {
  const { logger, records } = capture();
  const secret = 'PRIVATE_BODY_OR_CREDENTIAL';
  const error = Object.assign(new Error(secret), { code: 'REQUEST_FAILED', cause: Object.assign(new Error(secret), { code: 'ECONNRESET', apiKey: secret }) });
  const raw = { prompt: secret, output: secret, code: secret, password: secret,
    status: 'completed', result: { status: 'partial', body: secret, checks: [{ passed: 2, request: secret, codeBody: secret }] },
    results: [{ status: 'passed', token: secret, error }], reasonCodes: ['budget_exhausted'],
    authorization: 'Bearer sk-secret', environment: { apiKey: secret } };
  logger.child({ projectId: 'project', prompt: secret, apiKey: secret } as LogContext).log('error', 'runtime.failed', {
    facts: raw, error, requestBody: secret, modelOutput: secret,
  } as LogFields);
  expect(records[0]?.facts).toEqual({ status: 'completed', result: { status: 'partial', checks: [{ passed: 2 }] },
    results: [{ status: 'passed', error: { code: 'REQUEST_FAILED', cause: { code: 'ECONNRESET' } } }], reasonCodes: ['budget_exhausted'] });
  expect(records[0]?.error).toEqual({ code: 'REQUEST_FAILED', cause: { code: 'ECONNRESET' } });
  expect(JSON.stringify(records)).not.toMatch(/PRIVATE_BODY_OR_CREDENTIAL|sk-secret|message|stack|authorization|prompt|codeBody/);
  expect(Object.isFrozen(records[0]?.facts)).toBe(true);
  expect(Object.isFrozen((records[0]?.facts?.result as { checks: unknown[] }).checks)).toBe(true);
  raw.status = 'failed';
  expect(records[0]?.facts?.status).toBe('completed');
});

const measurement = (value: number | null, coverage: UsageMeasurement['coverage'] = 'reported'): UsageMeasurement =>
  ({ value, coverage, accounting: 'cumulative', normalization: 'deduplicated', sourceRefs: ['private-ref'] });

it('[case:tokens] mirrors raw dimensions and coverage without summing, zero-filling or copying evidence payloads', () => {
  const usage: Pick<UsageDiagnosticObservation, 'measurements' | 'coverage' | 'accounting'> = {
    measurements: { input: measurement(100), output: measurement(20), cacheRead: measurement(80),
      cacheWrite: measurement(null, 'unknown'), reasoning: measurement(10, 'partial'), providerTotal: measurement(120) },
    coverage: 'partial', accounting: 'cumulative',
  };
  const tokens = summarizeLogTokens(usage);
  expect(tokens?.input.value).toBe(100);
  expect(tokens?.providerTotal.value).toBe(120);
  expect(tokens?.cacheWrite).toEqual({ value: null, coverage: 'unknown', accounting: 'cumulative', normalization: 'deduplicated' });
  expect(tokens?.reasoning.coverage).toBe('partial');
  expect(tokens?.coverage).toBe('partial');
  expect(tokens?.accounting).toBe('cumulative');
  expect(JSON.stringify(tokens)).not.toMatch(/sourceRefs|private-ref|totalTokens/);
  const missing = summarizeLogTokens({} as typeof usage);
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'providerTotal'] as const) {
    expect(missing?.[field]).toEqual({ value: null, coverage: 'unknown', accounting: 'unknown', normalization: 'unknown' });
  }
  const { logger, records } = capture();
  logger.log('info', 'runtime.usage', { tokens: tokens! });
  expect(records[0]?.tokens).toEqual(tokens);
  expect(Object.isFrozen(records[0]?.tokens?.input)).toBe(true);
  expect(usage.measurements.input.value).toBe(100);
  expect(summarizeLogTokens({ ...usage, measurements: { ...usage.measurements, input: measurement(-1) } })).toBeNull();
});

it('[case:hostile] drops unsafe traversals atomically without invoking getters or serialization hooks', () => {
  const circular: Record<string, unknown> = {}; circular.result = circular;
  const cycleError = new Error('DO_NOT_PRINT'); Object.assign(cycleError, { cause: cycleError });
  let calls = 0;
  const getter = Object.defineProperty({}, 'status', { enumerable: true, get() { calls++; throw new Error('DO_NOT_PRINT'); } });
  const arrayGetter = Object.defineProperty([{}], '0', { get() { calls++; throw new Error('DO_NOT_PRINT'); } });
  const serializable = { toJSON() { calls++; throw new Error('DO_NOT_PRINT'); } };
  let deep: unknown = { status: 'passed' };
  for (let i = 0; i < 8; i++) deep = { result: deep };
  const hostile: LogFields[] = [
    { facts: circular }, { error: cycleError }, { facts: getter }, { facts: { results: arrayGetter } },
    { facts: serializable }, { facts: { result: serializable } }, { facts: deep },
    { facts: { results: Array(33).fill({}) } }, { facts: { status: 'x'.repeat(257) } },
    { facts: Object.fromEntries(Array.from({ length: 97 }, (_, i) => [`key${i}`, i])) },
    { error: Object.defineProperty(new Error('DO_NOT_PRINT'), 'cause', { get() { calls++; throw new Error('DO_NOT_PRINT'); } }) },
    { facts: new Proxy({}, { ownKeys() { throw new Error('DO_NOT_PRINT'); } }) },
    { tokens: Object.assign({}, { input: getter }) as LogFields['tokens'] },
    Object.defineProperty({}, 'projectId', { get() { calls++; throw new Error('DO_NOT_PRINT'); } }),
  ];
  for (const fields of hostile) {
    const { logger, records, drops } = capture();
    expect(() => logger.log('info', 'runtime.result', fields)).not.toThrow();
    expect(records).toEqual([]);
    expect(drops).toEqual(['log_projection_failed']);
    expect(JSON.stringify(drops)).not.toContain('DO_NOT_PRINT');
  }
  const { logger, records, drops } = capture();
  logger.child(getter).child({ taskId: 'task' }).log('info', 'runtime.result');
  expect(records).toEqual([]);
  expect(drops).toEqual(['log_projection_failed']);
  expect(calls).toBe(0);
});

it('[case:invalid-values] strips sensitive strings, inherited fields and unsupported metadata, and rejects invalid Token counts', () => {
  const { logger, records, drops } = capture();
  const fields = Object.assign(Object.create({ projectId: 'inherited-project' }), {
    status: 'Bearer sk-private', provider: 'https://user:password@example.test', model: 'sk-private',
    durationMs: -1, sequence: Infinity, facts: { status: null, passed: true, count: -2, enabled: false,
      statusCode: 200, result: { status: 'done', unknown: 'PRIVATE' }, results: ['PRIVATE', 4, null] },
    error: Object.assign(new Error('secret_without_spaces'), { stack: 'PRIVATE_STACK' }),
  });
  logger.log('info', 'runtime.result', fields);
  expect(records[0]).not.toHaveProperty('projectId');
  for (const key of ['status', 'provider', 'model', 'durationMs', 'sequence']) expect(records[0]).not.toHaveProperty(key);
  expect(records[0]?.facts).toEqual({ enabled: false, statusCode: 200, result: { status: 'done' }, results: [] });
  expect(records[0]?.error).toEqual({});
  expect(drops).toEqual([]);
  for (const value of [-1, Infinity, NaN, '1', true]) {
    logger.log('info', 'runtime.usage', { tokens: { input: { value } } } as unknown as LogFields);
  }
  expect(records).toHaveLength(1);
  expect(drops).toHaveLength(5);
});

it('[case:bounds] rejects cyclic arrays, excessive total size and excessive traversal while ignoring unknown payloads', () => {
  const array: unknown[] = []; array.push(array);
  const large = { results: Array.from({ length: 32 }, () => ({ projectId: 'p'.repeat(256), runId: 'r'.repeat(256), taskId: 't'.repeat(256) })) };
  const many = { results: Array.from({ length: 32 }, () => ({ checks: Array.from({ length: 32 }, () => ({ passed: 1 })) })) };
  for (const input of [{ facts: { results: array } }, { facts: large }, { facts: many }]) {
    expect(projectLogFields(input)).toEqual({ ok: false, code: 'log_projection_failed' });
  }
  const opaque: Record<string, unknown> = { prompt: 'PRIVATE'.repeat(10000) }; opaque.self = opaque;
  expect(projectLogFields({ projectId: 'project', payload: opaque })).toEqual({ ok: true, fields: { projectId: 'project' } });
});

it('[case:async-write] contains asynchronous sink rejection and protects the timestamp contract from overridden serializers', async () => {
  const drops: string[] = [], records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: async () => { throw new Error('PRIVATE'); } }, onDrop: code => { drops.push(code); } });
  logger.log('error', 'runtime.failed');
  await Promise.resolve();
  expect(drops).toEqual(['log_write_failed']);
  const clock = new Date('2026-11-27T12:00:00.000Z');
  clock.toISOString = () => 'PRIVATE_TIMESTAMP';
  createStructuredLogger({ sink: { write: r => { records.push(r); } }, clock: () => clock }).log('info', 'runtime.result');
  expect(records[0]?.time).toBe('2026-11-27T12:00:00.000Z');
});

it('[case:debug-compatibility] retains legacy diagnostic facts and native error names within the bounded unified projection', () => {
  const error = Object.assign(new TypeError('PRIVATE_MESSAGE'), { code: 'SQLITE_CONSTRAINT_UNIQUE',
    reason: 'write_failed', details: { executionVersion: 2, stopConfirmed: true },
    cause: Object.assign(new Error('PRIVATE_CAUSE'), { code: 'ENOSPC' }) });
  const legacy = { facts: { revision: 3, reason: 'retry_wait', counters: { attemptsCreated: 2 },
    results: [{ allowed: false, reason: 'budget_exhausted' }], prompt: 'PRIVATE_PROMPT' }, error: debugError(error) };
  const projected = projectLogFields(legacy, true);
  expect(projected).toMatchObject({ ok: true, fields: { facts: { revision: 3, reason: 'retry_wait',
    counters: { attemptsCreated: 2 }, results: [{ allowed: false, reason: 'budget_exhausted' }] },
    error: { name: 'TypeError', code: 'SQLITE_CONSTRAINT_UNIQUE', reason: 'write_failed', executionVersion: 2,
      stopConfirmed: true, cause: { name: 'Error', code: 'ENOSPC' } } } });
  expect(JSON.stringify(projected)).not.toContain('PRIVATE');
  if (projected.ok) {
    expect(Object.isFrozen(projected.fields.error)).toBe(true);
    expect(Object.isFrozen(projected.fields.facts?.counters)).toBe(true);
  }
  let calls = 0;
  const getter = Object.defineProperty({}, 'reason', { get() { calls++; return 'PRIVATE'; } });
  const cyclic: Record<string, unknown> = {}; cyclic.cause = cyclic;
  const large = { results: Array.from({ length: 32 }, () => ({ runId: 'x'.repeat(256), taskId: 'y'.repeat(256), revision: 1 })) };
  for (const input of [{ facts: getter }, { error: cyclic }, { facts: large }, { facts: { results: Array(33).fill({}) } }]) {
    expect(projectLogFields(input, true)).toEqual({ ok: false, code: 'log_projection_failed' });
  }
  expect(calls).toBe(0);
});

it('[case:failures] contains sink, clock and drop callback errors without printing their messages', () => {
  const drops: string[] = [];
  const logger = createStructuredLogger({ sink: { write() { throw new Error('PRIVATE_SINK_MESSAGE'); } },
    onDrop(code) { drops.push(code); throw new Error('PRIVATE_DROP_MESSAGE'); } });
  expect(() => logger.log('info', 'runtime.result')).not.toThrow();
  expect(drops).toEqual(['log_write_failed']);
  const invalidClock = createStructuredLogger({ sink: { write() { throw new Error('never called'); } },
    clock: () => new Date(NaN), onDrop: code => { drops.push(code); } });
  expect(() => invalidClock.log('info', 'runtime.result')).not.toThrow();
  expect(drops).toEqual(['log_write_failed', 'log_projection_failed']);
});
