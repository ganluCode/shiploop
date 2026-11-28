import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { projectRunObservation } from '../../../packages/core/src/application/run-observation.ts';
import type { RunObservationInput, RunObservationEvent } from '../../../packages/core/src/ports/run-observation.ts';
import { assertScenarioFacts, type ScenarioFacts } from '../../helpers/p09-2/run-scenario-assertions.ts';
import { assessStoredRunScenario, type RunScenarioId, type ScenarioEvidence } from '../../helpers/p09-2/scenario-evidence.ts';
import { runScenarioTaskIds } from '../../helpers/p09-2/run-scenario-config.ts';

const commit = 'c'.repeat(40), a = 'a'.repeat(40), b = 'b'.repeat(40);
function success(scenario: RunScenarioId = 'push-enabled'): ScenarioFacts {
  const noChange = scenario === 'no-change', push = scenario !== 'push-disabled';
  let sequence = 0;
  const nodes: RunObservationEvent[] = [];
  const add = (node: RunObservationInput['node'], fields: Partial<RunObservationInput> = {}) => {
    const n = ++sequence;
    const result = projectRunObservation({ schemaVersion: 1, node, projectId: 'p', featureId: 'f', runId: 'r',
      status: 'succeeded', occurredAt: new Date(1000 + n).toISOString(),
      source: { kind: 'state_event', streamId: 's', eventId: `e-${n}`, sequence: n }, ...fields });
    if (!result.ok) throw new Error(`invalid test node ${node}`);
    nodes.push(result.event);
  };
  add('run.started', { status: 'running', confirmation: 'execution_entered', source: { kind: 'host_hook', hostInstanceId: 'h', sequence: 1 } });
  for (const [index, taskId] of runScenarioTaskIds.entries()) {
    const context = { taskId, attemptId: `a-${index}`, sessionId: `s-${index}` };
    add('task.claimed', context);
    add('session.started', { ...context, status: 'running' }); add('session.finished', context);
    const verif = { ...context, source: { kind: 'verification_batch' as const, streamId: 's', operationId: `v-${index}`, sequence: 1 } };
    add('verification.started', { ...verif, status: 'running' }); add('verification.finished', { ...verif, source: { ...verif.source, sequence: 2 } });
    add('git.commit.completed', { ...context, commitSha: noChange || index === 0 ? a : b,
      source: { kind: 'git_operation', streamId: 's', operationId: `g-${index}`, sequence: 2 } });
    if (push) add('git.push.completed', { ...context, commitSha: noChange || index === 0 ? a : b,
      source: { kind: 'git_operation', streamId: 's', operationId: `g-${index}:push:receipt`, sequence: 2 } });
  }
  add('feature.closeout.completed', { source: { kind: 'feature_closeout', streamId: 's', operationId: 'r', sequence: 2 } });
  add('run.finished');
  add('notification.delivered', { confirmation: 'delivery_confirmed', source: { kind: 'notification_delivery', streamId: 's', operationId: 'd', eventId: 'notification-event', attempt: 1, sequence: 1 } });
  const tasks = runScenarioTaskIds.map(id => ({ id, feature_id: 'f', status: 'passed', manual_block: 0 }));
  const attempts = runScenarioTaskIds.map((task_id, i) => ({ id: `a-${i}`, run_id: 'r', task_id, session_id: `s-${i}`, status: 'succeeded' }));
  const sessions = attempts.map(row => ({ id: row.session_id, attempt_id: row.id, status: 'stopped', recording_watermark: 3 }));
  const gitOperations = attempts.map((row, i) => ({ id: `g-${i}`, run_id: 'r', attempt_id: row.id,
    operation_type: 'task_commit', status: noChange ? 'no_change' : 'succeeded', actual_commit: noChange || i === 0 ? a : b }));
  return { scenario, commit, projectId: 'p', featureId: 'f', runId: 'r', nodes, preflight: [],
    deliveries: [{ deliveryId: 'd', attempt: 1 }],
    snapshot: { tasks, runs: [{ id: 'r', feature_id: 'f', status: 'succeeded' }], attempts, sessions, leases: [], slots: [], workspaces: [], gitOperations, repositories: [] },
    git: { baseHead: noChange ? a : commit, head: noChange ? a : b, status: '', remoteRef: push ? noChange ? a : b : null, commits: [a, b, commit] },
    durable: { budgets: [], sessions, verification: attempts.map((row, i) => ({ id: `v-${i}`, run_id: 'r', attempt_id: row.id, task_id: row.task_id, status: 'passed' })),
      notifications: [{ id: 'd', project_id: 'p', event_id: 'notification-event', status: 'delivered', last_receipt: '{}' }], results: [{ delivery_id: 'd', attempt: 1, outcome: 'succeeded', receipt: '{}' }],
      pushes: push ? gitOperations.map(row => ({ operation_id: `${row.id}:push`, run_id: 'r', commit_sha: row.actual_commit, status: 'succeeded' })) : [],
      closeouts: [{ run_id: 'r', feature_id: 'f', status: 'completed' }], events: [
        ...nodes.flatMap(node => node.source.kind === 'state_event' ? [{ id: node.source.eventId, sequence: node.source.sequence }] : []),
        { id: 'notification-event', sequence: 100 },
      ] } };
}

it('accepts each normal policy only with two verified Tasks, exact Session/operation identities and real Git/receipt facts', () => {
  for (const id of ['push-enabled', 'push-disabled', 'no-change'] as const) expect(() => assertScenarioFacts(success(id), commit, id)).not.toThrow();
  const mutations: ((f: ScenarioFacts) => void)[] = [
    f => { f.snapshot.tasks[0].status = 'running'; }, f => { f.durable.sessions[0].attempt_id = 'other'; },
    f => { f.durable.verification = []; }, f => { f.durable.events = []; },
    f => { f.git.commits = []; }, f => { f.git.remoteRef = null; },
    f => { f.durable.closeouts = []; }, f => { f.durable.results = []; }, f => { f.deliveries = []; },
    f => { f.nodes = f.nodes.filter(n => n.node !== 'verification.started'); },
    f => { f.nodes = f.nodes.map(n => ({ ...n, runId: 'another-run' })); },
    f => { f.git.status = ' M result.txt'; }, f => { f.snapshot.gitOperations[1].actual_commit = commit; },
  ];
  for (const mutate of mutations) {
    const f = success(); mutate(f); expect(() => assertScenarioFacts(f, commit, f.scenario)).toThrow();
  }
});

it('requires actual refusal before Run creation and refuses imaginary downstream success', () => {
  const f = success(); f.scenario = 'preflight-rejected'; f.runId = null;
  f.snapshot.runs = []; f.snapshot.attempts = []; f.snapshot.sessions = []; f.snapshot.gitOperations = [];
  f.nodes = []; f.deliveries = []; f.durable.results = []; f.git.remoteRef = null; f.git.head = f.git.baseHead;
  f.preflight = [{ event: 'execution.progress.execution_preflight_completed', projectId: 'p', featureId: 'f', status: 'failed' }];
  expect(() => assertScenarioFacts(f, commit, f.scenario)).not.toThrow();
  f.preflight[0].runId = 'imagined'; expect(() => assertScenarioFacts(f, commit, f.scenario)).toThrow();
});

it('checks verification failure and manual wait without releasing the successor or inventing closeout', () => {
  for (const scenario of ['verification-failed', 'manual-gate'] as const) {
    const f = success(); f.scenario = scenario; f.git.remoteRef = null;
    f.snapshot.runs[0].status = scenario === 'manual-gate' ? 'paused' : 'failed';
    f.snapshot.runs[0].reason = scenario === 'manual-gate' ? 'approval' : 'max_attempts';
    f.snapshot.tasks[0].status = scenario === 'manual-gate' ? 'running' : 'failed';
    f.snapshot.tasks[0].manual_block = scenario === 'manual-gate' ? 1 : 0;
    f.snapshot.attempts = f.snapshot.attempts.slice(0, 1); f.snapshot.gitOperations = [];
    f.durable.verification = f.durable.verification.slice(0, 1);
    f.durable.verification[0].status = scenario === 'manual-gate' ? 'passed' : 'failed';
    f.nodes = f.nodes.filter(n => !['git.commit.completed', 'git.push.completed', 'feature.closeout.completed', 'notification.delivered', 'run.finished'].includes(n.node)
      && n.taskId !== runScenarioTaskIds[1]).map(n => n.node === 'verification.finished'
        ? { ...n, status: scenario === 'manual-gate' ? 'waiting_manual' : 'failed' } : n);
    expect(() => assertScenarioFacts(f, commit, scenario)).not.toThrow();
    f.snapshot.attempts.push({ ...f.snapshot.attempts[0], id: 'bad-successor', task_id: runScenarioTaskIds[1] });
    expect(() => assertScenarioFacts(f, commit, scenario)).toThrow();
  }
});

it('rejects hashed but contradictory stored business evidence and identity-mismatched captures', () => {
  const root = mkdtempSync(join(tmpdir(), 'run-stored-evidence-'));
  try {
    const facts = success();
    const write = (kind: string, value: unknown, changes: object = {}) => {
      const body = JSON.stringify({ schemaVersion: 1, commit, scenario: facts.scenario, debug: false, runId: 'r', observation: kind, value, ...changes });
      writeFileSync(join(root, `${kind}.json`), body);
      return { observation: kind, path: `${kind}.json`, sha256: createHash('sha256').update(body).digest('hex') };
    };
    const evidence: ScenarioEvidence = { commit, scenario: facts.scenario, debug: false, sourceDirty: false, outcome: 'passed',
      cleanup: { processesStopped: true, exitObserved: true, resourcesRemoved: true }, artifacts: [
        write('sqlite', { snapshot: facts.snapshot, durable: facts.durable }), write('git', facts.git),
        write('host', { facts, query: { nodes: facts.nodes } }), write('cli', { nodes: facts.nodes })] };
    const expected = { commit, scenario: facts.scenario, debug: false };
    expect(assessStoredRunScenario(evidence, expected, root)).toBe('complete');
    facts.durable.results = [];
    evidence.artifacts = evidence.artifacts.map(item => item.observation === 'host' ? write('host', { facts, query: { nodes: facts.nodes } }) : item);
    expect(assessStoredRunScenario(evidence, expected, root)).toBe('inconclusive');
    evidence.artifacts = evidence.artifacts.map(item => item.observation === 'git' ? write('git', facts.git, { commit: a }) : item);
    expect(assessStoredRunScenario(evidence, expected, root)).toBe('inconclusive');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
