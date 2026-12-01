import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createExecutionProgressLog } from '../../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import type { SqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.ts';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.ts';
import type { RunObservationEvent, RunObservationInput } from '../../../../packages/core/src/ports/run-observation.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';
import { openCoreApplication } from '../../../../packages/core/src/adapters/composition.ts';
import { createRunTraceObserver } from '../../../../packages/core/src/index.ts';
import type { RunTraceAttemptResult, RunTraceLimits, RunTraceSink } from '../../../../packages/core/src/index.ts';
import { createRunTraceSink } from '../../../../packages/host/src/runtime/index.ts';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

function fixture(limits: Partial<RunTraceLimits> = {}) {
  let now = 2000;
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const observer = createRunTraceObserver({ sink: createRunTraceSink(provider.getTracer('run-test')),
    nowUtcMs: () => now, limits });
  return { observer, exporter, provider, advance: (ms: number) => { now += ms; }, spans: () => exporter.getFinishedSpans() };
}
const runStart = (extra: Partial<RunObservationInput> = {}) => event('run.started', { status: 'running', confirmation: 'execution_entered', ...extra });
const claim = (attemptId = 'attempt', extra: Partial<RunObservationInput> = {}) => event('task.claimed', { status: 'succeeded', taskId: 'task', attemptId, ...extra });
function result(attemptId = 'attempt', extra: Partial<RunTraceAttemptResult> = {}): RunTraceAttemptResult {
  const n = ++sequence;
  return { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId, status: 'succeeded',
    occurredAt: new Date(1500 + n).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: `result-${n}`, sequence: n }, ...extra };
}

it('starts only confirmed execution and preserves Run -> Task/Attempt identity and true terminal ownership', async () => {
  const f = fixture();
  try {
    const root = runStart({ phaseId: 'phase' }); const task = claim();
    f.observer.observe(root); f.observer.observe(task);
    const rootContext = f.observer.context(root), taskContext = f.observer.context(task);
    expect(rootContext?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(taskContext?.traceId).toBe(rootContext?.traceId);
    expect(taskContext?.spanId).not.toBe(rootContext?.spanId);
    f.observer.observe(event('session.finished', { taskId: 'task', attemptId: 'attempt', sessionId: 'session', status: 'succeeded' }));
    expect(f.spans()).toHaveLength(0);
    f.observer.finishAttempt(result());
    expect(f.spans()).toHaveLength(1);
    expect(f.spans()[0].parentSpanContext?.spanId).toBe(rootContext?.spanId);
    expect(f.spans()[0].attributes.status).toBe('succeeded');
    expect(f.observer.diagnostics().active).toBe(1);
    f.observer.observe(event('run.finished', { status: 'failed' }));
    expect(f.spans()).toHaveLength(2);
    expect(f.spans()[1].attributes.status).toBe('failed');
    expect(f.spans()[1].attributes.phaseId).toBe('phase');
    expect(f.spans()[1].status.code).toBe(2);
    expect(f.spans()[1].parentSpanContext).toBeUndefined();
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('deduplicates event replay, alternate start sources, reordered finish/start, new attempts and new runs', async () => {
  const f = fixture();
  try {
    const root = runStart(), a = claim(), done = result();
    for (let i = 0; i < 3; i++) { f.observer.observe(root); f.observer.observe(a); }
    f.observer.observe(runStart()); // Different Host/source observation of the same logical start.
    f.observer.finishAttempt(done); f.observer.finishAttempt(done); f.observer.observe(claim());
    expect(f.spans()).toHaveLength(1);
    const current = claim('new-attempt'); f.observer.observe(current);
    const context = f.observer.context(current);
    f.observer.finishAttempt(result('attempt', { status: 'failed' }));
    expect(f.observer.context(current)).toEqual(context);
    f.observer.finishAttempt(result('new-attempt'));
    f.observer.finishAttempt(result('out-of-order'));
    f.observer.observe(claim('out-of-order'));
    expect(f.spans().filter(s => s.name === 'shiploop.task_attempt')).toHaveLength(2);
    expect(f.observer.diagnostics().gaps).toBeGreaterThan(0);
    f.observer.observe(runStart({ runId: 'new-run' }));
    expect(f.observer.context({ projectId: 'project', runId: 'new-run' })?.traceId).not.toBe(f.observer.context(root)?.traceId);
    f.observer.observe(event('run.finished', { status: 'succeeded' }));
    f.observer.observe(root); f.observer.observe(event('run.finished', { status: 'succeeded' }));
    expect(f.spans().filter(s => s.name === 'shiploop.run')).toHaveLength(1);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('keeps preflight independent, refuses missing ownership and never synthesizes a missing Run start', async () => {
  const f = fixture();
  try {
    f.observer.observe(event('execution.preflight.completed', { runId: undefined, status: 'succeeded' }));
    expect(f.spans()).toHaveLength(1);
    expect(f.spans()[0].name).toBe('shiploop.preflight');
    expect(f.spans()[0].parentSpanContext).toBeUndefined();
    f.observer.observe(claim());
    expect(f.observer.context({ projectId: 'project', runId: 'run' })).toBeUndefined();
    expect(f.observer.context(claim())).toBeUndefined();
    f.observer.observe(event('run.finished', { status: 'succeeded' }));
    f.observer.observe(runStart());
    expect(f.spans().filter(s => s.name === 'shiploop.run')).toHaveLength(0);
    expect(f.observer.diagnostics().active).toBe(0);
    expect(f.observer.diagnostics().gaps).toBeGreaterThan(0);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('retains pause context, creates explicit recovery fragments and closes unfinished spans as interrupted/partial', async () => {
  const f = fixture();
  try {
    const root = runStart(); f.observer.observe(root); f.observer.observe(claim());
    const before = f.observer.context(root);
    f.observer.observe(event('run.pause.requested', { status: 'running' }));
    f.observer.observe(event('run.paused', { status: 'paused' }));
    f.observer.observe(event('run.resumed', { status: 'running' }));
    expect(f.observer.context(root)).toEqual(before);
    expect(f.spans()).toHaveLength(0);
    f.observer.observe(event('run.resumed', { runId: 'recovered', status: 'running' }));
    expect(f.observer.context({ projectId: 'project', runId: 'recovered' })?.traceId).not.toBe(before?.traceId);
    f.observer.close(); f.observer.close();
    expect(f.spans()).toHaveLength(3);
    expect(f.spans().every(s => s.attributes.status === 'interrupted' && s.attributes.partial === true && s.status.code !== 1)).toBe(true);
    expect(f.spans().find(s => s.attributes.runId === 'recovered')?.attributes.recovery_fragment).toBe(true);
    expect(f.spans().find(s => s.attributes.runId === 'run' && s.name === 'shiploop.run')?.events.map(e => e.name)).toEqual(['run.pause.requested', 'run.paused', 'run.resumed']);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('bounds active spans, ended parent contexts, dedup records and lifetimes with a controlled clock', async () => {
  const f = fixture({ maxActive: 2, maxEnded: 2, maxDedup: 4, activeTtlMs: 100, endedTtlMs: 50, dedupTtlMs: 100 });
  try {
    const root = runStart(); f.observer.observe(root);
    f.observer.observe(claim()); f.observer.observe(claim('overflow'));
    expect(f.observer.diagnostics().active).toBeLessThanOrEqual(2);
    f.observer.observe(event('run.finished', { status: 'succeeded' }));
    expect(f.observer.context(root)).toBeDefined(); // Explicit late-stage correlation, even after root end.
    expect(f.spans().find(s => s.name === 'shiploop.task_attempt')?.attributes).toMatchObject({ status: 'interrupted', partial: true });
    f.advance(51);
    expect(f.observer.context(root)).toBeUndefined();
    for (let i = 0; i < 20; i++) f.observer.observe(runStart({ runId: `bounded-${i}` }));
    const d = f.observer.diagnostics();
    expect(d.active).toBeLessThanOrEqual(2); expect(d.ended).toBeLessThanOrEqual(2); expect(d.dedup).toBeLessThanOrEqual(4);
    f.advance(101); f.observer.diagnostics();
    expect(f.observer.diagnostics().active).toBe(0);
    expect(f.observer.diagnostics().ended).toBeLessThanOrEqual(2);
    f.observer.observe(root); // Evicted replay cannot resurrect a complete historical root.
    expect(f.observer.context(root)).toBeUndefined();
    expect(f.observer.diagnostics().gaps).toBeGreaterThan(0);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('isolates async tasks, projects and concurrent runs with ready/release barriers and restores the outer context', async () => {
  const f = fixture();
  const ids = [claim('one'), claim('two'), claim('one', { projectId: 'other-project' }), claim('one', { runId: 'other-run' })];
  let release!: () => void, ready!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const allReady = new Promise<void>(resolve => { ready = resolve; });
  let arrived = 0;
  try {
    f.observer.observe(runStart()); f.observer.observe(runStart({ projectId: 'other-project' })); f.observer.observe(runStart({ runId: 'other-run' }));
    for (const id of ids) f.observer.observe(id);
    const work = ids.map(id => f.observer.withContext(id, async () => {
      const context = f.observer.currentContext(); expect(context).toBeDefined();
      if (++arrived === ids.length) ready();
      await released;
      expect(f.observer.currentContext()).toEqual(context);
      expect(f.observer.currentContext()).toEqual(f.observer.context(id));
      return context!;
    }));
    await Promise.race([allReady, Promise.all(work)]); expect(f.observer.currentContext()).toBeUndefined(); release();
    const contexts = await Promise.all(work);
    expect(new Set(contexts.map(c => c.spanId)).size).toBe(4);
    expect(new Set(contexts.map(c => c.traceId)).size).toBe(3);
    const error = new Error('original');
    await expect(f.observer.withContext(ids[0], async () => { throw error; })).rejects.toBe(error);
    expect(f.observer.currentContext()).toBeUndefined();
    const mismatch = { ...ids[0], featureId: 'wrong-feature' };
    expect(f.observer.context(mismatch)).toBeUndefined();
  } finally { release?.(); f.observer.close(); await f.provider.shutdown(); }
});

it('isolates start/context/event/end sink exceptions and async rejections from wrapped results and original errors', async () => {
  for (const failure of ['start', 'context', 'event', 'end', 'event_async', 'end_async'] as const) {
    const error = new Error('original-business-error');
    const sink: RunTraceSink = { start() {
      if (failure === 'start') throw Error('sink');
      return { context() { if (failure === 'context') throw Error('sink'); return { traceId: '1'.repeat(32), spanId: '2'.repeat(16), sampled: false }; },
        event() { if (failure === 'event') throw Error('sink'); if (failure === 'event_async') return Promise.reject(Error('sink')); },
        end() { if (failure === 'end') throw Error('sink'); if (failure === 'end_async') return Promise.reject(Error('sink')); } };
    } };
    const observer = createRunTraceObserver({ sink });
    observer.observe(runStart({ occurredAt: new Date().toISOString() }));
    expect(observer.withContext({ projectId: 'project', runId: 'run' }, () => 42)).toBe(42);
    observer.observe(event('run.paused', { status: 'paused', occurredAt: new Date().toISOString() }));
    await expect(observer.withContext({ projectId: 'project', runId: 'run' }, async () => { throw error; })).rejects.toBe(error);
    observer.close(); await Promise.resolve(); await Promise.resolve();
    expect(observer.diagnostics().failures).toBeGreaterThan(0);
  }
});

let sequence = 0;
function event(node: RunObservationInput['node'], extra: Partial<RunObservationInput> = {}): RunObservationEvent {
  const n = ++sequence;
  const result = projectRunObservation({ schemaVersion: 1, node, occurredAt: new Date(1000 + n).toISOString(),
    projectId: 'project', featureId: 'feature', runId: 'run', status: 'unknown',
    source: { kind: 'state_event', streamId: 'stream', eventId: `event-${n}`, sequence: n }, ...extra });
  if (!result.ok) throw Error(result.code);
  return result.event;
}

it('collects queued, real entry, committed Attempt and actual Run termination through the real progress collector', async () => {
  const box = createTempSandbox('run-trace-collector-');
  const db = new Database(':memory:');
  const f = fixture();
  db.exec(`CREATE TABLE state_events(sequence INTEGER,id TEXT,project_id TEXT,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,
      run_id TEXT,attempt_id TEXT,execution_stage TEXT,payload TEXT,occurred_at INTEGER);
    CREATE TABLE projects(id TEXT,display_name TEXT); CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT);
    CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,title TEXT,kind TEXT,status TEXT);
    CREATE TABLE entity_display_codes(project_id TEXT,entity_kind TEXT,entity_id TEXT,code TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,reason TEXT,created_at INTEGER,batch_id TEXT,started_at INTEGER);
    CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT,status TEXT,execution_stage TEXT,session_id TEXT,created_at INTEGER,feature_id TEXT,ended_at INTEGER);
    CREATE TABLE sessions(id TEXT,status TEXT,started_at INTEGER,recording_watermark INTEGER,project_id TEXT,attempt_id TEXT);
    CREATE TABLE session_messages(session_id TEXT,sequence INTEGER,kind TEXT,recorded_at INTEGER);
    CREATE TABLE workspace_leases(owner_id TEXT,state TEXT);
    INSERT INTO projects VALUES ('project','Example'); INSERT INTO phases VALUES ('phase','project','Phase');
    INSERT INTO features VALUES ('feature','project','phase','Feature');
    INSERT INTO tasks VALUES ('task','project','feature','Task','coding','running');
    INSERT INTO runs VALUES ('run','project','feature','queued',NULL,900,'batch',NULL);
    INSERT INTO attempts VALUES ('attempt','project','run','task','preparing','runtime','session',1000,'feature',NULL);
    INSERT INTO sessions VALUES ('session','reserved',NULL,0,'project','attempt');`);
  const options = { session: { database: db } as SqliteStorageSession, dataRoot: box.path, nowUtcMs: () => 2000,
    structuredEnabled: false, textEnabled: false, onObservation: f.observer.observe, onAttemptResult: f.observer.finishAttempt };
  const progress = createExecutionProgressLog(options);
  const append = (seq: number, type: string, aggregate: string, id: string, at: number, payload: object) => {
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(seq, `state-${seq}`, 'project', type, aggregate, id,
      'run', aggregate === 'run' ? null : 'attempt', 'runtime', JSON.stringify(payload), at);
  };
  try {
    progress.tick();
    append(1, 'execution.run.dispatched', 'run', 'run', 900, { dispatched: true }); progress.tick();
    expect(f.observer.diagnostics().active).toBe(0);
    append(2, 'task.claimed', 'task', 'task', 1000, { claimed: true }); progress.tick();
    expect(f.spans()).toHaveLength(0);
    db.exec("UPDATE runs SET status='running',started_at=1100; UPDATE sessions SET status='started',started_at=1100; UPDATE attempts SET status='executing'");
    append(3, 'work.session.updated', 'session', 'session', 1100, { status: 'started' }); progress.tick();
    const attemptContext = f.observer.context({ projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt' });
    const runContext = f.observer.context({ projectId: 'project', runId: 'run' });
    const sessionContext = f.observer.context({ projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' });
    expect(attemptContext).toBeDefined();
    expect(runContext).toBeDefined();
    expect(sessionContext).toBeDefined();
    expect(sessionContext?.traceId).toBe(runContext?.traceId);
    db.exec("UPDATE attempts SET status='succeeded',ended_at=1300; UPDATE tasks SET status='passed'");
    append(4, 'task.terminal', 'task', 'task', 1300, { status: 'passed', resultCategory: 'passed', attemptId: 'attempt', runId: 'run', resultRef: null });
    progress.tick(); progress.tick();
    expect(f.spans()).toHaveLength(1);
    expect(f.spans()[0].name).toBe('shiploop.task_attempt');
    expect(f.spans()[0].spanContext().spanId).toBe(attemptContext?.spanId);
    expect(f.spans()[0].parentSpanContext?.spanId).toBe(runContext?.spanId);
    expect(f.spans()[0].attributes).toMatchObject({ attemptId: 'attempt', status: 'succeeded' });
    // No Session finish fact was recorded: Attempt success must not imply Session success.
    expect(f.observer.diagnostics().active).toBe(2);
    expect(f.spans().filter(s => s.name === 'shiploop.run' || s.name === 'shiploop.session')).toHaveLength(0);
    db.exec("UPDATE runs SET status='failed'");
    append(5, 'execution.run.ended', 'run', 'run', 1400, { status: 'failed' }); progress.tick();
    expect(f.spans()).toHaveLength(3);
    const sessionSpan = f.spans().find(s => s.name === 'shiploop.session');
    expect(sessionSpan?.spanContext().spanId).toBe(sessionContext?.spanId);
    expect(sessionSpan?.parentSpanContext?.spanId).toBe(attemptContext?.spanId);
    expect(sessionSpan?.attributes).toMatchObject({ sessionId: 'session', status: 'interrupted', partial: true });
    expect(sessionSpan?.status.code).not.toBe(1);
    const runSpan = f.spans().find(s => s.name === 'shiploop.run');
    expect(runSpan?.spanContext().spanId).toBe(runContext?.spanId);
    expect(runSpan?.attributes.status).toBe('failed');
    expect(runSpan?.status.code).toBe(2);
    expect(f.observer.diagnostics().active).toBe(0);
  } finally { progress.close(); f.observer.close(); await f.provider.shutdown(); db.close(); box.cleanup(); }
});

it('registers the sink in real Core composition and interrupts active spans on Core close', async () => {
  const box = createTempSandbox('run-trace-core-'); const f = fixture();
  const app = await openCoreApplication({ dataRoot: box.path, capabilityCatalog: { resolve: () => undefined },
    runTraceSink: createRunTraceSink(f.provider.getTracer('core-test')) });
  try {
    app.runTrace.observe(runStart()); app.runTrace.observe(claim());
    app.close();
    expect(f.spans()).toHaveLength(2);
    expect(f.spans().every(s => s.attributes.status === 'interrupted' && s.attributes.partial === true)).toBe(true);
  } finally { app.close(); f.observer.close(); await f.provider.shutdown(); box.cleanup(); }
});

it('records explicit executor entry for finalization-only Runs and keeps the retry Run distinct from historical Attempts', async () => {
  const box = createTempSandbox('run-trace-final-entry-'); const db = new Database(':memory:'); const f = fixture();
  db.exec(`CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,batch_id TEXT,status TEXT,reason TEXT);
    INSERT INTO runs VALUES ('final-one','project','feature','batch','queued',NULL),('final-two','project','feature','batch','queued',NULL);`);
  const progress = createExecutionProgressLog({ session: { database: db } as SqliteStorageSession, dataRoot: box.path,
    structuredEnabled: false, textEnabled: false, nowUtcMs: () => 2000, onObservation: f.observer.observe });
  try {
    // Merely reading or creating the queued Run is not an execution start.
    expect(f.observer.diagnostics().active).toBe(0);
    const enter: unknown = Reflect.get(progress, 'enterRun'); expect(enter).toBeTypeOf('function');
    if (typeof enter !== 'function') throw Error('executor entry registration missing');
    expect(enter({ projectId: 'wrong-project', runId: 'final-one' })).toBe(false);
    db.exec('BEGIN'); expect(enter({ projectId: 'project', runId: 'final-one' })).toBe(false); db.exec('ROLLBACK');
    expect(enter({ projectId: 'project', runId: 'final-one' })).toBe(true);
    const first = f.observer.context({ projectId: 'project', runId: 'final-one' }); expect(first).toBeDefined();
    f.observer.observe(event('run.finished', { runId: 'final-one', status: 'failed', occurredAt: new Date(2001).toISOString() }));
    expect(enter({ projectId: 'project', runId: 'final-two' })).toBe(true);
    const second = f.observer.context({ projectId: 'project', runId: 'final-two' });
    expect(second?.traceId).not.toBe(first?.traceId);
    expect(f.observer.context({ projectId: 'project', runId: 'final-two', taskId: 'task', attemptId: 'historical-attempt' })).toBeUndefined();
    // Late stages may explicitly use the still-retained first Run context.
    const lateSink = createRunTraceSink(f.provider.getTracer('late-stage'));
    const span = lateSink.start({ name: 'shiploop.closeout', at: 2002, attributes: {}, parent: first }); span.end(2003, { status: 'failed' });
    expect(f.spans()[1].parentSpanContext?.spanId).toBe(first?.spanId);
    expect(db.prepare('SELECT status FROM runs').all()).toEqual([{ status: 'queued' }, { status: 'queued' }]);
  } finally { progress.close(); f.observer.close(); await f.provider.shutdown(); db.close(); box.cleanup(); }
});

it('drops preflight replay after dedup eviction with a retained gap instead of exporting a duplicate point', async () => {
  const f = fixture({ maxDedup: 2 });
  try {
    const preflight = event('execution.preflight.completed', { runId: undefined, status: 'succeeded' });
    f.observer.observe(preflight);
    for (let n = 0; n < 8; n++) f.observer.observe(runStart({ runId: `pressure-${n}` }));
    f.observer.observe(preflight);
    expect(f.spans().filter(s => s.name === 'shiploop.preflight')).toHaveLength(1);
    expect(f.observer.diagnostics().gaps).toBeGreaterThan(0);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('restores the same business Run after observer restart as a partial fragment with a fresh trace', async () => {
  const f = fixture();
  const root = runStart(); f.observer.observe(root); const original = f.observer.context(root);
  f.observer.close();
  const restarted = createRunTraceObserver({ sink: createRunTraceSink(f.provider.getTracer('restarted')) });
  try {
    const resumed = event('run.resumed', { status: 'running' }); restarted.observe(resumed);
    expect(restarted.context(resumed)?.traceId).not.toBe(original?.traceId);
    restarted.close();
    expect(f.spans()).toHaveLength(2);
    expect(f.spans()[1].attributes).toMatchObject({ runId: 'run', recovery_fragment: true, partial: true, status: 'interrupted' });
  } finally { restarted.close(); await f.provider.shutdown(); }
});

it('keeps disabled observation empty and preserves unsampled SDK identities without exporting spans', async () => {
  const disabled = createRunTraceObserver();
  disabled.observe(runStart()); disabled.observe(claim()); disabled.finishAttempt(result());
  expect(disabled.withContext({ projectId: 'project', runId: 'run' }, () => 42)).toBe(42);
  expect(disabled.diagnostics()).toMatchObject({ active: 0, ended: 0, dedup: 0 }); disabled.close();
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ sampler: { shouldSample: () => ({ decision: 0 }), toString: () => 'never' },
    spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const observer = createRunTraceObserver({ sink: createRunTraceSink(provider.getTracer('unsampled')) });
  try {
    const root = runStart({ phaseId: 'phase' }); observer.observe(root); observer.observe(claim());
    expect(observer.context(root)?.sampled).toBe(false);
    expect(observer.context(claim())?.traceId).toBe(observer.context(root)?.traceId);
    observer.finishAttempt(result()); observer.close();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  } finally { observer.close(); await provider.shutdown(); }
});

it('holds an early committed claim until real Run entry arrives, without manufacturing a root', async () => {
  const f = fixture();
  try {
    const task = claim(); f.observer.observe(task);
    expect(f.observer.context(task)).toBeUndefined();
    const root = runStart(); f.observer.observe(root);
    expect(f.observer.context(task)?.traceId).toBe(f.observer.context(root)?.traceId);
    expect(f.observer.context(task)).toBeDefined();
    f.observer.finishAttempt(result());
    expect(f.spans()).toHaveLength(1);
  } finally { f.observer.close(); await f.provider.shutdown(); }
});

it('feeds the real committed progress entry to an independent observer, including when log outputs are disabled', () => {
  const box = createTempSandbox('run-trace-progress-');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,batch_id TEXT,status TEXT,reason TEXT);
    INSERT INTO runs VALUES ('run','project','feature','batch','running',NULL);`);
  const observed: RunObservationEvent[] = [];
  const options = { session: { database: db } as SqliteStorageSession, dataRoot: box.path,
    structuredEnabled: false, textEnabled: false, onObservation: (value: RunObservationEvent) => { observed.push(value); } };
  const progress = createExecutionProgressLog(options);
  try {
    const started = event('run.started', { status: 'running', confirmation: 'execution_entered' });
    expect(progress.observe(started)).toBe(true);
    progress.observe(started);
    expect(observed).toEqual([started]);
  } finally { progress.close(); db.close(); box.cleanup(); }
});
