import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assessResilience, type ResilienceResult } from '../../helpers/p09-2/resilience-evidence.ts';
import { assertSuccessfulWork } from '../../helpers/p09-1/logging-assertions.ts';
import type { BusinessSnapshot } from '../../helpers/p09-1/logging-fixture.ts';
import { sentinels } from '../../helpers/p09-1/scenario-config.ts';
import type { ResilienceId } from '../../helpers/p09-2/resilience-plan.ts';

/** Synthetic captures test the offline judge only; never presented as Phase execution. */
function fixture(scenario: ResilienceId = 'fault-none') {
  const root = mkdtempSync(join(tmpdir(), 'p09-resilience-evidence-'));
  const commit = 'a'.repeat(40);
  const owner = { projectId: 'p', featureId: 'f', runId: 'r', taskId: 'resilience-task', attemptId: 'a', sessionId: 's', executionVersion: 1 };
  const snapshot: BusinessSnapshot = {
    tasks: [{ id: owner.taskId, feature_id: 'f', status: 'passed' }], runs: [{ id: 'r', project_id: 'p', feature_id: 'f', status: 'succeeded' }],
    attempts: [{ id: 'a', project_id: 'p', feature_id: 'f', run_id: 'r', task_id: owner.taskId, session_id: 's', execution_version: 1,
      status: 'succeeded', usage_summary: JSON.stringify({ inputTokens: 11, outputTokens: 3 }) }],
    sessions: [{ id: 's', status: 'stopped', recording_watermark: 5 }], leases: [], slots: [], workspaces: [],
    gitOperations: [{ run_id: 'r', operation_type: 'task_commit', status: 'succeeded', actual_commit: commit, expected_head: 'b'.repeat(40) }],
    repositories: [{ path: 'f', head: commit, tree: 'c'.repeat(40), status: '', commits: 1,
      resultDigest: createHash('sha256').update(sentinels.code + '\n').digest('hex') }],
  };
  const durable = { events: [{ id: 'source', sequence: 2, run_id: 'r', attempt_id: 'a' }], budgets: [{ status: 'succeeded', attempts_created: 1, runtime_starts: 1, no_progress_runs: 0 }], pushes: [] };
  const node = { ...owner, eventId: 'logical', sequence: 2, sourceId: 'source', streamId: 'stream' };
  const { executionVersion, ...context } = owner;
  const log = { ...context, eventId: 'logical', sequence: 2, facts: { result: { observationSourceKind: 'state_event', observationSourceEventId: 'source', observationStreamId: 'stream' } } };
  const values: Record<string, unknown> = {
    sqlite: [{ label: 'runtime-ready', snapshot, durable }, { label: 'before-close', snapshot, durable }],
    git: ['runtime-ready', 'before-close'].map(label => ({ label, repositories: snapshot.repositories, remoteRefs: [], operations: snapshot.gitOperations, pushes: [] })),
    process: { processTrees: [{ stopped: true, snapshot: { rootPid: 21, scanConfirmed: true, identities: [{ pid: 21, alive: false }] } }],
      processes: [{ type: 'child.ready', fields: { pid: 21 } }, { type: 'child.exit', fields: { pid: 21 } }],
      exits: [{ label: 'host', exit: { code: 0, signal: null } }] },
    observations: { owners: [owner], nodes: [{ ...context, eventId: node.eventId, sequence: node.sequence, sourceId: node.sourceId, streamId: node.streamId }],
      files: [{ name: 'batches/batch.jsonl', text: JSON.stringify(log) + '\n' }] },
    assertions: { business: { baseline: null, summary: { business: assertSuccessfulWork(snapshot, 'r', owner.taskId),
      budget: [{ status: 'succeeded', attempts: 1, starts: 1, noProgress: 0 }] } } },
  };
  if (scenario === 'concurrency-independent-tasks') {
    const ids = [owner.taskId, `${owner.taskId}-independent`, `${owner.taskId}-dependent`];
    const scopes = ids.map((taskId, index) => ({ ...context, taskId, attemptId: `a${index}`, sessionId: `s${index}` }));
    const dependencies = ids.slice(0, 2).map(depends_on_id => ({ project_id: 'p', feature_id: 'f', task_id: ids[2], depends_on_id }));
    const stage = (index: number, label: string) => {
      const final = index === ids.length;
      const value = structuredClone(snapshot);
      value.tasks = ids.map((id, i) => ({ id, project_id: 'p', feature_id: 'f', status: i < index ? 'passed' : i === index ? 'running' : 'pending' }));
      value.runs[0].status = final ? 'succeeded' : 'running';
      value.attempts = scopes.slice(0, final ? ids.length : index + 1).map((scope, i) => ({
        ...snapshot.attempts[0], id: scope.attemptId, task_id: scope.taskId, session_id: scope.sessionId,
        status: i < index ? 'succeeded' : 'preparing',
      }));
      value.sessions = scopes.slice(0, final ? ids.length : index + 1).map((scope, i) => ({
        id: scope.sessionId, status: i < index ? 'stopped' : 'active', recording_watermark: i < index ? 5 : 0,
      }));
      value.gitOperations = scopes.slice(0, index).map(scope => ({ ...snapshot.gitOperations[0], attempt_id: scope.attemptId }));
      return { label, snapshot: { ...value, taskDependencies: dependencies }, durable: { ...durable,
        budgets: [{ ...durable.budgets[0], attempts_created: value.attempts.length, runtime_starts: value.attempts.length }] } };
    };
    const samples = [stage(0, 'runtime-ready'), stage(1, `ready-${ids[1]}`), stage(2, `ready-${ids[2]}`), stage(3, 'before-close')];
    const trace = scopes.flatMap(scope => [
      { phase: 'ready', scope }, { phase: 'released', scope }, { phase: 'stopped', scope, confirmed: true },
    ]);
    values.sqlite = samples;
    values.git = samples.map(c => ({ label: c.label, repositories: c.snapshot.repositories, remoteRefs: [], operations: c.snapshot.gitOperations, pushes: [] }));
    values.assertions = {};
    values.observations = { owners: scopes.map(scope => ({ ...scope, executionVersion: 1 })),
      nodes: [{ ...scopes[0], eventId: node.eventId, sequence: node.sequence, sourceId: node.sourceId, streamId: node.streamId }],
      files: [{ name: 'batches/batch.jsonl', text: JSON.stringify({ ...log, ...scopes[0] }) + '\n' }],
      inspected: { starts: scopes, runtimeTrace: trace, runtimeGates: [] } };
    durable.events[0].attempt_id = 'a0';
  }
  const result: ResilienceResult = { commit, scenario, sourceDirty: false, outcome: 'passed', cleanup: {
    exitObserved: true, processesStopped: true, resourcesRemoved: true, failures: [],
  }, artifacts: Object.entries(values).map(([observation, value]) => {
    const path = `${observation}.json`, body = JSON.stringify({ schemaVersion: 1, commit, scenario, observation, value });
    writeFileSync(join(root, path), body); return { observation, path, sha256: createHash('sha256').update(body).digest('hex') };
  }) };
  const mutate = (kind: string, fn: (value: any) => void) => {
    const artifact = result.artifacts.find(a => a.observation === kind)!;
    const envelope = JSON.parse(readFileSync(join(root, artifact.path), 'utf8')); fn(envelope.value);
    const body = JSON.stringify(envelope); writeFileSync(join(root, artifact.path), body);
    // Recomputing a hash cannot repair contradictory business/process/source facts.
    (artifact as { sha256: string }).sha256 = createHash('sha256').update(body).digest('hex');
    return envelope.value;
  };
  return { root, result, mutate, close: () => rmSync(root, { recursive: true, force: true }) };
}

it('[case:stored-proof] binds actual log source, SQLite, Git, budget and observed exits across distinct artifacts', () => {
  const f = fixture();
  try { expect(assessResilience(f.result, f.root)).toBe('complete'); }
  finally { f.close(); }
});

for (const [kind, corrupt] of [
  ['sqlite', (v: any) => { v[1].snapshot.attempts[0].run_id = 'new-run'; }],
  ['git', (v: any) => { v[1].repositories[0].head = 'd'.repeat(40); }],
  ['process', (v: any) => { v.processes = v.processes.slice(0, 1); }],
  ['observations', (v: any) => { v.nodes[0].eventId = 'new-logical-id'; }],
  ['assertions', (v: any) => { v.business.summary.budget[0].starts = 0; }],
] as const) {
  it(`[case:reject-${kind}] rejects rehashed contradictory ${kind} captures`, () => {
    const f = fixture();
    try { f.mutate(kind, corrupt); expect(assessResilience(f.result, f.root)).toBe('inconclusive'); }
    finally { f.close(); }
  });
}

it('[case:serial-dag-proof] accepts one Run with serial independent Tasks and a successor waiting for both passed prerequisites', () => {
  const f = fixture('concurrency-independent-tasks');
  try { expect(assessResilience(f.result, f.root)).toBe('complete'); }
  finally { f.close(); }
});

for (const [id, kind, corrupt] of [
  ['overlap', 'observations', (v: any) => { [v.inspected.runtimeTrace[2], v.inspected.runtimeTrace[3]] = [v.inspected.runtimeTrace[3], v.inspected.runtimeTrace[2]]; }],
  ['release-missing', 'observations', (v: any) => { v.inspected.runtimeTrace.splice(1, 1); }],
  ['stop-unconfirmed', 'observations', (v: any) => { v.inspected.runtimeTrace[2].confirmed = false; }],
  ['cross-run', 'observations', (v: any) => { v.inspected.runtimeTrace[3].scope.runId = 'other'; }],
  ['early-claim', 'sqlite', (v: any) => { v[0].snapshot.attempts.push(v[1].snapshot.attempts[1]); }],
  ['prerequisite-pending', 'sqlite', (v: any) => { v[2].snapshot.tasks[1].status = 'pending'; }],
  ['missing-edge', 'sqlite', (v: any) => { v.forEach((s: any) => s.snapshot.taskDependencies.pop()); }],
  ['missing-ready', 'sqlite', (v: any) => { v.splice(1, 1); }],
  ['final-not-passed', 'sqlite', (v: any) => { v[3].snapshot.tasks[2].status = 'running'; }],
  ['gate-not-released', 'observations', (v: any) => { v.inspected.runtimeGates.push('a2'); }],
  ['duplicate-start', 'observations', (v: any) => { v.inspected.starts.push(v.inspected.starts[0]); }],
  ['commit-missing', 'sqlite', (v: any) => { v[3].snapshot.gitOperations.pop(); }],
  ['session-missing', 'sqlite', (v: any) => { v[3].snapshot.sessions.pop(); }],
  ['version-drift', 'sqlite', (v: any) => { v[1].snapshot.attempts[0].execution_version += 1; }],
  ['budget-mismatch', 'sqlite', (v: any) => { v[3].durable.budgets[0].runtime_starts += 1; }],
] as const) {
  it(`[case:serial-reject-${id}] rejects incomplete or contradictory serial/DAG evidence: ${id}`, () => {
    const f = fixture('concurrency-independent-tasks');
    try {
      const mutated = f.mutate(kind, corrupt);
      if (kind === 'sqlite') f.mutate('git', v => {
        // Keep the independent Git copy consistent, so rejection must come from
        // the serial/DAG facts rather than an incidental capture-count mismatch.
        v.splice(0, v.length, ...mutated.map((s: any) => ({ label: s.label, repositories: s.snapshot.repositories,
          remoteRefs: s.snapshot.remoteRefs ?? [], operations: s.snapshot.gitOperations, pushes: s.durable.pushes })));
      });
      expect(assessResilience(f.result, f.root)).toBe('inconclusive');
    } finally { f.close(); }
  });
}

it('[case:missing-file] missing artifacts, dirty identities and resource cleanup gaps cannot pass', () => {
  const f = fixture();
  try {
    expect(assessResilience({ ...f.result, artifacts: f.result.artifacts.slice(1) }, f.root)).toBe('inconclusive');
    expect(assessResilience({ ...f.result, commit: 'wrong' }, f.root)).toBe('inconclusive');
    expect(assessResilience({ ...f.result, cleanup: { exitObserved: true, processesStopped: true, resourcesRemoved: false, failures: [] } }, f.root)).toBe('inconclusive');
    rmSync(join(f.root, 'sqlite.json'));
    expect(assessResilience(f.result, f.root)).toBe('inconclusive');
  } finally { f.close(); }
});
