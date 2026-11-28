import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyEvidenceArtifacts, type EvidenceArtifact } from '../p09-1/evidence-artifacts.ts';
import { sentinels } from '../p09-1/scenario-config.ts';
import { assertSuccessfulWork, assertRecorderBlocked } from '../p09-1/logging-assertions.ts';
import type { BusinessSnapshot } from '../p09-1/logging-fixture.ts';
import { validateResilienceScenario, type ResilienceId } from './resilience-plan.ts';

export interface Owner {
  projectId: string; featureId: string; runId: string; taskId: string; attemptId: string; sessionId: string | null; executionVersion: number;
}
export interface ReplayNode extends Pick<Owner, 'projectId' | 'featureId' | 'runId'> {
  taskId?: string; attemptId?: string; sessionId?: string | null;
  eventId: string; sourceId: string; streamId: string; sequence: number;
}
/** Consume the public detached log representation, including its frozen source fields. */
export function decodeReplayNodes(records: readonly Record<string, unknown>[]): ReplayNode[] {
  return records.flatMap(r => {
    const facts = r.facts as { result?: Record<string, unknown> } | undefined;
    const source = facts?.result;
    if (source?.observationSourceKind !== 'state_event') return [];
    assert.ok(typeof r.eventId === 'string' && r.eventId && typeof source.observationSourceEventId === 'string'
      && typeof source.observationStreamId === 'string' && source.observationStreamId);
    assert.ok(Number.isSafeInteger(r.sequence) && Number(r.sequence) > 0);
    for (const key of ['projectId', 'featureId', 'runId']) assert.ok(typeof r[key] === 'string' && r[key]);
    return [{ projectId: String(r.projectId), featureId: String(r.featureId), runId: String(r.runId),
      ...(typeof r.taskId === 'string' ? { taskId: r.taskId } : {}),
      ...(typeof r.attemptId === 'string' ? { attemptId: r.attemptId } : {}),
      ...(typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {}),
      eventId: String(r.eventId), sequence: Number(r.sequence), sourceId: String(source.observationSourceEventId), streamId: String(source.observationStreamId) }];
  });
}
export function assertIsolation(nodes: readonly ReplayNode[], owners: readonly Owner[]) {
  for (const n of nodes) {
    assert.ok(n.eventId && n.sourceId && n.streamId && Number.isSafeInteger(n.sequence) && n.sequence > 0);
    const matches = owners.filter(o => o.projectId === n.projectId && o.runId === n.runId
      && (n.attemptId === undefined || o.attemptId === n.attemptId));
    assert.ok(matches.length > 0, 'missing persisted owner');
    if (n.attemptId) assert.equal(matches.length, 1, 'ambiguous persisted Attempt');
    assert.ok(matches.some(owner => ['projectId', 'featureId', 'runId', 'taskId', 'attemptId', 'sessionId'].every(key =>
      n[key as keyof ReplayNode] === undefined || n[key as keyof ReplayNode] === owner[key as keyof Owner])), 'node owner mismatch');
    assert.ok(matches.every(o => Number.isSafeInteger(o.executionVersion) && o.executionVersion > 0));
  }
}
/** Compare only the SAME durable source. Host hooks have a different identity on restart. */
export function assertReplay(before: readonly ReplayNode[], after: readonly ReplayNode[]) {
  assert.ok(before.length > 0, 'no source selected for replay');
  for (const node of before) {
    const replay = after.filter(n => n.sourceId === node.sourceId && n.sequence === node.sequence);
    assert.ok(replay.length > 0, 'missing same-source replay');
    for (const copy of replay) assert.deepEqual(copy, node, 'replay changed logical identity or ownership');
  }
}
export function assertCleanup(cleanup: unknown) {
  assert.ok(cleanup && typeof cleanup === 'object');
  const c = cleanup as Record<string, unknown>;
  for (const key of ['processesStopped', 'exitObserved', 'resourcesRemoved']) assert.equal(c[key], true, `cleanup:${key}`);
  assert.deepEqual(c.failures, []);
}
export interface ProcessCapture {
  processTrees: { stopped: boolean; snapshot: { rootPid: number; scanConfirmed: boolean; identities: { pid: number; alive: boolean }[] } }[];
  processes: { type: string; fields: Record<string, unknown> }[];
  exits: { label: string; exit: { code: number | null; signal: string | null } }[];
}
export function assertProcessCapture(value: ProcessCapture) {
  assert.ok(value.processTrees.length > 0 && value.exits.length > 0);
  for (const tree of value.processTrees) {
    assert.equal(tree.stopped, true); assert.equal(tree.snapshot.scanConfirmed, true);
    assert.ok(tree.snapshot.identities.some(id => id.pid === tree.snapshot.rootPid));
    assert.ok(tree.snapshot.identities.every(id => id.alive === false));
  }
  const ready = value.processes.filter(e => e.type === 'child.ready');
  assert.ok(ready.length > 0, 'no Host readiness evidence');
  for (const event of ready) assert.ok(value.processes.some(e => e.type === 'child.exit' && e.fields.pid === event.fields.pid));
}
interface Capture { label: string; snapshot: BusinessSnapshot; durable: { events: Record<string, unknown>[]; budgets: Record<string, unknown>[] } }
interface RuntimeBarrierCapture {
  starts: Partial<Owner>[];
  runtimeGates: string[];
  runtimeTrace: { phase: 'ready' | 'released' | 'stopped'; scope: Partial<Owner>; confirmed?: boolean }[];
}
/** Same Run is deliberately serial: actual gates plus persisted DAG/claim facts are required. */
function assertSerialTasks(samples: Capture[], inspected: RuntimeBarrierCapture) {
  const ids = ['resilience-task', 'resilience-task-independent', 'resilience-task-dependent'];
  const finalCapture = samples.findLast(s => s.label === 'before-close')!;
  const final = finalCapture.snapshot;
  assert.equal(finalCapture.durable.budgets.length, 1);
  assert.equal(finalCapture.durable.budgets[0].attempts_created, ids.length);
  assert.equal(finalCapture.durable.budgets[0].runtime_starts, ids.length);
  assert.equal(final.runs.length, 1, 'serial Tasks must retain their original Run');
  const run = final.runs[0];
  assert.equal(run.status, 'succeeded');
  assert.equal(final.tasks.length, ids.length); assert.equal(final.attempts.length, ids.length);
  assert.equal(new Set(final.attempts.map(a => a.session_id)).size, ids.length);
  assert.equal(inspected.starts.length, ids.length); assert.deepEqual(inspected.runtimeGates, []);
  assert.equal(inspected.runtimeTrace.length, ids.length * 3, 'missing ready/release/stop boundary');
  const readySamples = ['runtime-ready', ...ids.slice(1).map(id => `ready-${id}`)].map(label => {
    const matching = samples.filter(s => s.label === label);
    assert.equal(matching.length, 1, `missing or ambiguous serial capture:${label}`); return matching[0].snapshot;
  });
  const expectedEdges = ids.slice(0, 2).map(depends_on_id => ({
    project_id: run.project_id, feature_id: run.feature_id, task_id: ids[2], depends_on_id,
  }));
  const seen = new Set<unknown>();
  for (const [index, id] of ids.entries()) {
    const attempt = final.attempts.find(a => a.task_id === id); assert.ok(attempt);
    assert.equal(attempt.status, 'succeeded'); assert.ok(!seen.has(attempt.id)); seen.add(attempt.id);
    assert.ok(Number.isSafeInteger(attempt.execution_version) && Number(attempt.execution_version) > 0);
    const scope = { projectId: attempt.project_id, featureId: attempt.feature_id, runId: attempt.run_id,
      taskId: attempt.task_id, attemptId: attempt.id, sessionId: attempt.session_id };
    assert.equal(attempt.project_id, run.project_id); assert.equal(attempt.feature_id, run.feature_id); assert.equal(attempt.run_id, run.id);
    for (const value of Object.values(scope)) assert.ok(typeof value === 'string' && value, 'missing persisted execution identity');
    const session = final.sessions.find(s => s.id === attempt.session_id); assert.ok(session);
    assert.equal(session.status, 'stopped'); assert.ok(Number(session.recording_watermark) > 0);
    // Compare only public identity fields; trace order comes from actual barrier callbacks,
    // never elapsed time or logger ordering.
    for (const observed of [inspected.starts[index], ...inspected.runtimeTrace.slice(index * 3, index * 3 + 3).map(e => e.scope)]) {
      for (const key of Object.keys(scope) as (keyof typeof scope)[]) assert.equal(observed[key], scope[key], `serial owner:${key}`);
    }
    assert.deepEqual(inspected.runtimeTrace.slice(index * 3, index * 3 + 3).map(e => e.phase), ['ready', 'released', 'stopped']);
    assert.equal(inspected.runtimeTrace[index * 3 + 2].confirmed, true, 'previous Runtime stop must be confirmed');
    const ready = readySamples[index];
    assert.equal(ready.runs.length, 1); assert.equal(ready.runs[0].id, run.id);
    assert.equal(ready.attempts.length, index + 1, 'successor claimed before predecessor passed');
    assert.equal(ready.attempts.filter(a => ['preparing', 'executing'].includes(String(a.status))).length, 1);
    for (const [i, taskId] of ids.entries()) {
      assert.equal(ready.tasks.find(t => t.id === taskId)?.status, i < index ? 'passed' : i === index ? 'running' : 'pending');
      const claimed = ready.attempts.filter(a => a.task_id === taskId);
      assert.equal(claimed.length, i <= index ? 1 : 0);
      if (claimed.length) {
        const persisted = final.attempts.find(a => a.task_id === taskId)!;
        for (const key of ['id', 'project_id', 'feature_id', 'run_id', 'task_id', 'session_id', 'execution_version']) {
          assert.equal(claimed[0][key], persisted[key], `serial persisted identity:${key}`);
        }
        if (i < index) assert.equal(claimed[0].status, 'succeeded');
        else assert.ok(['preparing', 'executing'].includes(String(claimed[0].status)));
      }
    }
    assert.equal(final.tasks.find(t => t.id === id)?.status, 'passed');
    assert.ok(final.gitOperations.some(g => g.attempt_id === attempt.id && g.run_id === run.id
      && g.operation_type === 'task_commit' && g.status === 'succeeded' && typeof g.actual_commit === 'string'), 'missing Task Git result');
  }
  for (const snapshot of [...readySamples, final]) {
    assert.deepEqual(snapshot.taskDependencies, expectedEdges, 'persisted DAG must retain both prerequisites');
  }
}
/** Re-evaluate saved facts: a rehashed label or copied JSON is insufficient. */
export function assertCaptureSet(values: Record<string, any>, scenarioId: ResilienceId) {
  const scenario = validateResilienceScenario(scenarioId), samples = values.sqlite as Capture[];
  assert.ok(Array.isArray(samples) && samples.length >= 2);
  assertProcessCapture(values.process);
  const final = samples.findLast(s => s.label === 'before-close'); assert.ok(final);
  assert.deepEqual(values.git, samples.map(c => ({ label: c.label, repositories: c.snapshot.repositories,
    remoteRefs: c.snapshot.remoteRefs ?? [], operations: c.snapshot.gitOperations, pushes: (c.durable as any).pushes })));
  const persistedOwners = final.snapshot.attempts.map(a => ({ projectId: String(a.project_id), featureId: String(a.feature_id), runId: String(a.run_id),
    taskId: String(a.task_id), attemptId: String(a.id), sessionId: a.session_id == null ? null : String(a.session_id), executionVersion: Number(a.execution_version) }));
  assert.deepEqual(values.observations.owners, persistedOwners);
  const observed = values.observations.nodes as ReplayNode[];
  assert.ok(Array.isArray(observed) && observed.length > 0, 'missing durable node observations');
  const storedRecords = values.observations.files.filter((file: any) => file.name.startsWith('batches/') && file.name.endsWith('.jsonl'))
    .flatMap((file: any) => file.text.split('\n').filter(Boolean).map((line: string) => JSON.parse(line)));
  assert.deepEqual(observed, decodeReplayNodes(storedRecords), 'node list does not match captured log bytes');
  assertIsolation(observed, persistedOwners);
  for (const node of observed) {
    const event: Record<string, unknown> | undefined = final.durable.events.find(e => e.id === node.sourceId && e.sequence === node.sequence);
    assert.ok(event, 'missing persisted source event/watermark');
    if (event.run_id) assert.equal(event.run_id, node.runId);
    if (event.attempt_id) assert.equal(event.attempt_id, node.attemptId);
  }
  const a = values.assertions;
  assert.ok(a && !a.contractBlocked, 'unresolved capability contract');
  if (scenario.group === 'fault') {
    const run = final.snapshot.runs[0]; assert.ok(run);
    if (scenario.boundary === 'recorder-required') assertRecorderBlocked(final.snapshot, String(run.id), 'resilience-task');
    else {
      const business = assertSuccessfulWork(final.snapshot, String(run.id), 'resilience-task');
      assert.deepEqual(a.business.summary.business, business);
      assert.deepEqual(a.business.summary.budget, final.durable.budgets.map(b => ({ status: b.status, attempts: b.attempts_created, starts: b.runtime_starts, noProgress: b.no_progress_runs })));
      if (scenario.boundary !== 'none') {
        assert.deepEqual(a.business.summary, a.business.baseline);
        assert.equal(values.observations.inspected.boundary.fired, true);
        assert.ok(values.observations.inspected.boundary.receipts.some((r: any) => r.boundary === scenario.boundary && r.observed));
        const eventIds = new Set(values.observations.files.filter((f: any) => f.name.startsWith('batches/') && f.name.endsWith('.jsonl'))
          .flatMap((f: any) => f.text.split('\n').filter(Boolean).map((line: string) => JSON.parse(line).eventId)));
        assert.ok(values.observations.diagnostics.gaps.length > 0
          || values.observations.inspected.boundary.receipts.some((r: any) => r.eventId && !eventIds.has(r.eventId)));
      }
    }
  } else if (scenario.group === 'restart') {
    assert.ok(a.restart && a.restart.boundary.boundary === scenario.boundary);
    assert.deepEqual(a.restart.beforeRunIds, a.restart.afterRunIds);
    const before = samples.find(s => s.label === 'crash-boundary'), after = samples.find(s => s.label === 'restarted');
    assert.ok(before && after);
    for (const [key, actual] of [['attempts', before.snapshot.attempts], ['git', before.snapshot.gitOperations], ['repositories', before.snapshot.repositories]] as const) {
      assert.deepEqual(a.restart.effects[key], actual);
      assert.deepEqual(a.restart.afterEffects[key], key === 'attempts' ? after.snapshot.attempts : key === 'git' ? after.snapshot.gitOperations : after.snapshot.repositories);
    }
    for (const key of ['attempts', 'git', 'repositories', 'verification', 'pushes', 'remoteRefs', 'budgets', 'starts']) assert.deepEqual(a.restart.effects[key], a.restart.afterEffects[key]);
    if (scenario.boundary === 'before-cursor') {
      assertReplay(a.restart.sameSourceReplay, a.restart.afterNodes);
      assert.ok(a.restart.sameSourceReplay.some((n: ReplayNode) => n.eventId === a.restart.boundary.eventId));
    }
    if (scenario.boundary === 'before-node') assert.ok(a.restart.afterNodes.some((n: ReplayNode) => n.eventId === a.restart.boundary.eventId));
    assert.ok(values.process.exits.some((e: any) => e.label === 'host-crash' && e.exit.signal === 'SIGKILL'));
  } else if (scenario.group === 'recovery') {
    if (scenario.boundary === 'pause-resume') assert.ok(a.pause && a.pause.before.snapshot.runs.some((r: any) => r.status === 'paused'));
    if (['new-attempt', 'late-result'].includes(scenario.boundary)) {
      assert.ok(a.replacement && final.snapshot.attempts.length >= 2);
      const versions = final.snapshot.attempts.map(attempt => Number(attempt.execution_version));
      assert.ok(Math.max(...versions) > Math.min(...versions));
      if (scenario.boundary === 'late-result') assert.equal(a.late?.late?.disposition, 'ignored');
    }
    if (scenario.boundary === 'finalization-only') {
      assert.ok(a.finalization); assert.deepEqual(a.finalization.before.starts, a.finalization.after.starts);
      assert.deepEqual(a.finalization.before.attempts, a.finalization.after.attempts);
    }
    if (scenario.boundary === 'git-receipt') {
      assert.ok(a.gitReceipt?.snapshot.gitOperations.some((g: any) => g.status === 'pending'));
      assert.ok(a.gitReceipt.snapshot.leases.length > 0);
    }
    if (scenario.boundary === 'notification-missing') assert.ok(values.observations.inspected.faults.some((f: any) => f.boundary === scenario.boundary && f.observed));
  } else if (scenario.boundary === 'independent-tasks') {
    assertSerialTasks(samples, values.observations.inspected);
  } else {
    assert.ok(a.overlap?.length === 2);
    const overlap = samples.find(s => s.label === 'both-ready'); assert.ok(overlap);
    assert.equal(new Set(a.overlap.map((o: any) => o.runId)).size, 2);
    assert.equal(new Set(a.overlap.map((o: any) => o.featureId)).size, 2);
    assert.equal(overlap.snapshot.attempts.filter(attempt => a.overlap.some((o: any) => o.attemptId === attempt.id)
      && ['preparing', 'executing'].includes(String(attempt.status))).length, 2);
    if (scenario.boundary === 'feature-failure') {
      assert.equal(final.snapshot.tasks.find(t => t.id === 'feature-right')?.status, 'passed');
      assert.notEqual(final.snapshot.tasks.find(t => t.id === 'feature-left')?.status, 'passed');
    } else assert.ok(a.gitContention?.gitLocks.length >= 2);
    const trace = values.observations.inspected.gitLocks as { operationId: string; phase: string }[];
    const held = new Set<string>();
    for (const event of trace) {
      if (event.phase === 'held') { assert.equal(held.size, 0, 'shared Git metadata lock overlapped'); held.add(event.operationId); }
      if (event.phase === 'released') assert.equal(held.delete(event.operationId), true);
    }
    assert.equal(held.size, 0);
  }
}

export interface ResilienceResult {
  scenario: ResilienceId; commit: string; sourceDirty: false; outcome: 'not_run' | 'passed' | 'fail' | 'timeout';
  cleanup: unknown; artifacts: readonly EvidenceArtifact[];
}
/** Every capture is required and identity-bound; integrity alone is never business acceptance. */
export function assessResilience(result: Partial<ResilienceResult> | null, root?: string): 'not_run' | 'fail' | 'inconclusive' | 'complete' {
  if (!result || result.outcome === 'not_run') return 'not_run';
  if (result.outcome === 'fail' || result.outcome === 'timeout') return 'fail';
  try {
    assert.equal(result.outcome, 'passed'); assert.equal(result.sourceDirty, false);
    assert.match(result.commit!, /^[a-f0-9]{40}$/); validateResilienceScenario(result.scenario!);
    assertCleanup(result.cleanup); assert.ok(root && result.artifacts);
    const required = ['sqlite', 'git', 'process', 'observations', 'assertions'];
    assert.deepEqual(verifyEvidenceArtifacts(root, required, result.artifacts, Object.values(sentinels)), []);
    assert.equal(new Set(result.artifacts.map(a => a.path)).size, required.length);
    const values: Record<string, unknown> = {};
    for (const a of result.artifacts) {
      const value = JSON.parse(readFileSync(join(root, a.path), 'utf8'));
      assert.equal(value.commit, result.commit); assert.equal(value.scenario, result.scenario);
      assert.equal(value.observation, a.observation); assert.equal(value.schemaVersion, 1);
      assert.ok(value.value && typeof value.value === 'object');
      values[a.observation] = value.value;
    }
    assertCaptureSet(values, result.scenario!);
    return 'complete';
  } catch { return 'inconclusive'; }
}
