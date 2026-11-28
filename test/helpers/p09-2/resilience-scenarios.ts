/** Explicit Phase assets; Task imports never allocate resources or invoke these scenarios. */
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLoggingFixture, type LoggingFixture, type BusinessSnapshot } from '../p09-1/logging-fixture.ts';
import { assertSuccessfulWork, assertRecorderBlocked } from '../p09-1/logging-assertions.ts';
import { git } from '../git-repo.ts';
import { resilienceScenarios, type ResilienceScenario } from './resilience-plan.ts';
import { assertCleanup, assertIsolation, assertReplay, decodeReplayNodes, assessResilience, type ResilienceResult, type Owner } from './resilience-evidence.ts';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const taskId = 'resilience-task';
const wait = async (label: string, check: () => boolean | Promise<boolean>, timeout = 30_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error(`resilience_timeout:${label}`);
};
function owners(snapshot: BusinessSnapshot): Owner[] {
  return snapshot.attempts.map(a => ({ projectId: String(a.project_id), featureId: String(a.feature_id), runId: String(a.run_id),
    taskId: String(a.task_id), attemptId: String(a.id), sessionId: a.session_id == null ? null : String(a.session_id),
    executionVersion: Number(a.execution_version) }));
}
function nodes(f: LoggingFixture) {
  const records = f.inspectLogs('node-capture').filter(file => file.name.startsWith('batches/') && file.name.endsWith('.jsonl'))
    .flatMap(file => file.text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>));
  return decodeReplayNodes(records);
}
function sideEffects(f: LoggingFixture) {
  const snapshot = f.snapshot('side-effects'), durable = f.runFacts();
  return { attempts: snapshot.attempts, git: snapshot.gitOperations, repositories: snapshot.repositories,
    verification: durable.verification, pushes: durable.pushes, remoteRefs: snapshot.remoteRefs ?? [], budgets: durable.budgets,
    starts: f.ledger('starts'), deliveries: f.ledger('deliveries') };
}
async function notificationsSettled(f: LoggingFixture) {
  await wait('notifications', () => {
    const d = f.runFacts();
    return d.notifications.length > 0 && d.notifications.every(n => ['delivered', 'exhausted'].includes(String(n.status)));
  });
}
function budgetShape(f: LoggingFixture) {
  return f.runFacts().budgets.map(b => ({ status: b.status, attempts: b.attempts_created, starts: b.runtime_starts, noProgress: b.no_progress_runs }));
}

/** A new repository, SQLite and Host process for every named boundary. */
async function one(scenario: ResilienceScenario, directory: string, commit: string, baseline?: unknown) {
  mkdirSync(directory, { recursive: true });
  const f = await openLoggingFixture({ group: 'fault-isolation', fault: scenario.boundary === 'recorder-required' ? 'recorder-required' : 'none',
    evidenceDir: directory, resilience: scenario.id });
  const result: ResilienceResult = { scenario: scenario.id, commit, sourceDirty: false, outcome: 'fail', cleanup: null, artifacts: [] };
  const captures: { label: string; snapshot: BusinessSnapshot; durable: ReturnType<LoggingFixture['runFacts']> }[] = [];
  const assertions: Record<string, unknown> = {};
  const capture = (label: string) => {
    const value = { label, snapshot: f.snapshot(label), durable: f.runFacts() }; captures.push(value); return value;
  };
  let summary: unknown, error: unknown;
  let observations: Record<string, unknown> = {};
  try {
    if (scenario.boundary === 'feature-runs' || scenario.boundary === 'feature-failure') {
      // Explicit approved capacity 2 is confined to this fresh fixture's configuration/authorization.
      const ready = await f.authorizeMany(['feature-left', 'feature-right']);
      const scopes = ready.map(r => r.identity as { attemptId: string; runId: string; featureId: string });
      assert.equal(new Set(scopes.map(s => s.runId)).size, 2);
      assert.equal(new Set(scopes.map(s => s.featureId)).size, 2);
      const overlap = capture('both-ready');
      assert.equal(overlap.snapshot.attempts.filter(a => scopes.some(s => s.attemptId === a.id)
        && ['preparing', 'executing'].includes(String(a.status))).length, 2);
      assert.equal(f.ledger('starts').length, 2, 'both Runtime gates reached before either release');
      // Pin the REAL shared common-dir lease and observe the contender before release.
      if (scenario.boundary === 'feature-runs') {
        await f.control('hold-git'); await f.control('release-runtime', { attemptId: scopes[0].attemptId });
        await f.waitMessage('git_held');
        await f.control('release-runtime', { attemptId: scopes[1].attemptId });
        await wait('second-git-contender', async () => {
          const i = await f.control<{ gitLocks: { operationId: string; phase: string }[] }>('inspect');
          const held = i.gitLocks.filter(x => x.phase === 'held');
          return i.gitLocks.filter(x => x.phase === 'waiting').some(w => !held.some(h => h.operationId === w.operationId));
        });
        assertions.gitContention = await f.control('inspect'); capture('shared-git-waiting');
        await f.control('release-git');
      } else await f.control('release-runtime');
      await wait('parallel-terminal', () => {
        const snapshot = f.snapshot('parallel-status');
        return snapshot.runs.length === 2 && snapshot.runs.every(r => ['succeeded', 'failed', 'paused'].includes(String(r.status)));
      });
      const done = capture('parallel-terminal');
      if (scenario.boundary === 'feature-runs') assert.equal(done.snapshot.tasks.filter(t => t.status === 'passed').length, 2);
      else {
        assert.equal(done.snapshot.tasks.find(t => t.id === 'feature-right')?.status, 'passed');
        assert.notEqual(done.snapshot.tasks.find(t => t.id === 'feature-left')?.status, 'passed');
        assert.equal(done.snapshot.runs.find(r => r.id === scopes[1].runId)?.status, 'succeeded');
        assertions.failureIsolation = done;
      }
      assertions.overlap = scopes;
    } else {
      if (scenario.boundary === 'finalization-only') f.failFinalizationCheck(true);
      if (scenario.boundary === 'git-receipt') f.injectGitReceiptFailure(true);
      const authorized = await f.authorize(taskId), first = authorized.scope;
      capture('runtime-ready');
      if (scenario.group === 'fault' || scenario.group === 'restart') await f.control('arm-boundary');
      if (scenario.boundary === 'pause-resume' || scenario.boundary === 'independent-tasks') await f.runControl('pause');
      await f.control('release-runtime');
      if (scenario.group === 'restart') {
        const boundary = await f.waitBoundary();
        const before = capture('crash-boundary');
        const beforeNodes = nodes(f);
        await f.crashHost();
        const effects = sideEffects(f);
        await f.startHost(true);
        await notificationsSettled(f);
        await f.control('progress-flush');
        const after = capture('restarted');
        const afterEffects = sideEffects(f);
        for (const key of ['attempts', 'git', 'repositories', 'verification', 'pushes', 'remoteRefs', 'budgets', 'starts'] as const) {
          assert.deepEqual(afterEffects[key], effects[key], `observation restart repeated:${key}`);
        }
        // Already persisted local sends must not be sent again under a new delivery attempt.
        const sends = f.ledger('deliveries');
        assert.equal(new Set(sends.map(s => `${s.deliveryId}:${s.attempt}`)).size, sends.length);
        const afterNodes = nodes(f);
        assertIsolation(afterNodes, owners(after.snapshot));
        const sameSources = beforeNodes.filter(n => afterNodes.filter(a => a.eventId === n.eventId).length > beforeNodes.filter(a => a.eventId === n.eventId).length);
        if (scenario.boundary === 'before-cursor') {
          assertReplay(sameSources, afterNodes);
          assert.ok(sameSources.some(n => n.eventId === boundary.eventId), 'checkpoint boundary logical node not replayed');
        }
        if (scenario.boundary === 'before-node') assert.ok(afterNodes.some(n => n.eventId === boundary.eventId), 'committed node not recovered');
        for (const delivered of before.durable.notifications.filter(n => n.status === 'delivered')) {
          assert.equal(sends.filter(s => s.deliveryId === delivered.id).length,
            effects.deliveries.filter(s => s.deliveryId === delivered.id).length, 'persisted delivery was resent');
        }
        assert.ok(afterNodes.length > 0, 'no persisted state-event observations after restart');
        assertions.restart = { boundary, beforeRunIds: before.snapshot.runs.map(r => r.id), afterRunIds: after.snapshot.runs.map(r => r.id),
          sameSourceReplay: sameSources, beforeNodes, afterNodes, effects, afterEffects };
      } else if (scenario.boundary === 'pause-resume' || scenario.boundary === 'independent-tasks') {
        await wait('paused', () => f.snapshot('pause-poll').runs.some(r => r.id === first.runId && r.status === 'paused'));
        const paused = capture('paused');
        if (scenario.boundary === 'independent-tasks') {
          assert.equal(paused.snapshot.attempts.length, 1, 'same Run preserves its supported serial claim boundary');
          assert.ok(paused.snapshot.tasks.filter(t => t.id !== taskId).every(t => t.status === 'pending'));
        }
        const starts = f.ledger('starts').length;
        await f.control('progress-flush'); await f.control('progress-flush');
        assert.equal(f.ledger('starts').length, starts, 'observation cannot resume a paused Run');
        await f.runControl('resume');
        if (scenario.boundary === 'independent-tasks') {
          for (const id of [`${taskId}-independent`, `${taskId}-dependent`]) {
            await f.nextRuntime(id); const at = capture(`ready-${id}`);
            if (id.endsWith('-dependent')) assert.equal(at.snapshot.tasks.filter(t => t.status === 'passed').length, 2);
            await f.control('release-runtime');
          }
        }
        await f.waitSettled(); assertions.pause = { before: paused, after: capture('resumed') };
        // This requirement is deliberately fail-closed until the owner resolves the spec/capability conflict.
        if (scenario.boundary === 'independent-tasks') assertions.contractBlocked = 'same_run_task_overlap_not_supported';
      } else if (['new-attempt', 'late-result'].includes(scenario.boundary)) {
        await wait('failed-attempt', () => f.snapshot('failure-poll').attempts.some(a => a.id === first.attemptId && ['failed', 'interrupted'].includes(String(a.status))));
        const failed = capture('failed-attempt');
        const run = failed.snapshot.runs.find(r => r.id === first.runId)!;
        if (run.status === 'paused') await f.runControl('resume');
        else if (['failed', 'cancelled'].includes(String(run.status))) await f.retryRun();
        const next = await f.nextRuntime(taskId); const nextScope = next.identity as { attemptId: string };
        assert.notEqual(nextScope.attemptId, first.attemptId);
        const replaced = capture('new-attempt-ready');
        const old = failed.snapshot.attempts.find(a => a.id === first.attemptId)!;
        const current = replaced.snapshot.attempts.find(a => a.id === nextScope.attemptId)!;
        assert.ok(Number(current.execution_version) > Number(old.execution_version));
        if (scenario.boundary === 'late-result') {
          const before = sideEffects(f);
          const late = await f.control<{ disposition: string; reason: string }>('stale-result', { notification: {
            projectId: old.project_id, attemptId: old.id, taskId: old.task_id, runId: old.run_id, owner: old.owner_id,
            hostInstanceId: old.host_instance_id, executionVersion: old.execution_version, notificationId: randomUUID(),
            kind: 'runtime_completed', exitCode: 0, evidenceRef: randomUUID(),
          } });
          assert.equal(late.disposition, 'ignored'); assert.equal(late.reason, 'stale_execution_identity');
          assert.deepEqual(sideEffects(f), before); assertions.late = { notificationOwner: old.id, late };
        }
        await f.control('release-runtime'); await f.waitSettled();
        assertions.replacement = { failed, replaced, final: capture('replacement-settled') };
      } else if (scenario.boundary === 'finalization-only') {
        await wait('finalization-failed', () => f.runFacts().closeouts.some(c => c.status === 'failed'));
        const failed = capture('finalization-failed'), before = sideEffects(f);
        assert.ok(failed.snapshot.tasks.every(t => t.status === 'passed'));
        f.failFinalizationCheck(false);
        const oldRun = failed.snapshot.runs.find(r => r.id === first.runId)!;
        await f.cli(['execution', 'retry-final', first.featureId!, '--project', first.projectId!,
          '--historical-run', first.runId!, '--work-key', String(oldRun.work_key)]);
        await wait('finalization-control-run', () => f.snapshot('finalization-poll').runs.some(r => r.id !== first.runId && r.status === 'succeeded'));
        const after = sideEffects(f);
        assert.deepEqual(after.starts, before.starts); assert.deepEqual(after.attempts, before.attempts);
        assertions.finalization = { failed, final: capture('finalization-retried'), before, after };
      } else if (scenario.boundary === 'git-receipt') {
        await wait('git-receipt-missing', () => f.snapshot('receipt-poll').gitOperations.some(g => g.status === 'pending'));
        await f.control('quiesce');
        const pending = capture('git-receipt-unknown');
        assert.ok(pending.snapshot.repositories.some(r => r.path !== 'source' && r.commits > 0), 'real Git side effect is required');
        assert.ok(pending.snapshot.tasks.some(t => t.status !== 'passed'), 'receipt loss cannot manufacture Task acceptance');
        assert.ok(pending.snapshot.leases.length > 0, 'unknown writer retains workspace occupancy');
        const before = sideEffects(f); await f.control('progress-flush'); await f.control('progress-flush');
        assert.deepEqual(sideEffects(f), before); assertions.gitReceipt = pending;
        f.injectGitReceiptFailure(false);
      } else {
        await f.waitSettled();
        const after = capture('settled');
        if (scenario.boundary === 'recorder-required') assertRecorderBlocked(after.snapshot, first.runId!, taskId);
        else {
          const business = assertSuccessfulWork(after.snapshot, first.runId!, taskId);
          summary = { business, budget: budgetShape(f) };
          assertions.business = { summary, baseline: baseline ?? null };
          if (baseline) assert.deepEqual(summary, baseline, 'log fault changed business state/budget/Git');
        }
      }
    }
    await notificationsSettled(f);
    await f.control('quiesce'); const diagnostics = await f.control('progress-flush');
    const inspected = await f.control<{ boundary?: { fired: boolean; receipts: unknown[] }; faults: { boundary: string; observed: boolean }[] }>('inspect');
    if (scenario.group === 'fault' && !['none', 'recorder-required'].includes(scenario.boundary)) {
      assert.ok(inspected.boundary?.fired && inspected.boundary.receipts.length, 'actual node fault receipt missing');
      const eventIds = new Set(f.inspectLogs('fault-missing-node').filter(file => file.name.startsWith('batches/') && file.name.endsWith('.jsonl'))
        .flatMap(file => file.text.split('\n').filter(Boolean).map(line => JSON.parse(line).eventId)));
      const missing = inspected.boundary.receipts.some(r => {
        const eventId = (r as { eventId?: string }).eventId;
        return eventId !== undefined && !eventIds.has(eventId);
      });
      assert.ok((diagnostics as { gaps?: string[] }).gaps?.length || missing, 'node loss must remain observable');
    }
    if (['recorder-required', 'notification-missing'].includes(scenario.boundary)) {
      assert.ok(inspected.faults.some(r => r.boundary === scenario.boundary && r.observed), 'required fault receipt missing');
    }
    const beforeRead = sideEffects(f); await f.control('progress-flush');
    const final = capture('before-close'), observed = nodes(f);
    assertIsolation(observed, owners(final.snapshot));
    assert.deepEqual(sideEffects(f), beforeRead, 'observation caused a business side effect');
    await f.stopHost();
    observations = { inspected, diagnostics, nodes: observed, owners: owners(final.snapshot), files: f.inspectLogs('closed') };
    assert.equal(git(['rev-parse', 'HEAD'], source).trim(), commit);
    assert.equal(git(['status', '--porcelain'], source).trim(), '');
    result.outcome = 'passed';
    if (assertions.contractBlocked) throw Error(String(assertions.contractBlocked));
  } catch (e) {
    result.outcome = e instanceof Error && /timeout/.test(e.message) ? 'timeout' : 'fail'; error = e;
  } finally {
    try { await f.dispose(result.outcome); }
    catch (e) { result.outcome = 'fail'; error = error ? new AggregateError([error, e], 'resilience_cleanup_failed') : e; }
    try {
      const cleanup = JSON.parse(readFileSync(join(directory, 'cleanup.json'), 'utf8'));
      result.cleanup = cleanup.cleanup; assertCleanup(result.cleanup);
      const payloads = { sqlite: captures, git: captures.map(c => ({ label: c.label, repositories: c.snapshot.repositories, remoteRefs: c.snapshot.remoteRefs ?? [], operations: c.snapshot.gitOperations, pushes: c.durable.pushes })),
        process: JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')), observations, assertions };
      result.artifacts = Object.entries(payloads).map(([observation, value]) => {
        const path = `capture-${observation}.json`, body = JSON.stringify({ schemaVersion: 1, commit, scenario: scenario.id, observation, value }, null, 2) + '\n';
        writeFileSync(join(directory, path), body); return { observation, path, sha256: createHash('sha256').update(body).digest('hex') };
      });
      if (result.outcome === 'passed' && assessResilience(result, directory) !== 'complete') throw Error('resilience_evidence_incomplete');
    } catch (e) { result.outcome = 'fail'; error ??= e; }
    writeFileSync(join(directory, 'scenario-result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  if (error) throw error;
  return summary;
}

export async function runResilienceCase(id: ResilienceScenario['id'], directory: string) {
  mkdirSync(directory, { recursive: true });
  const commit = git(['rev-parse', 'HEAD'], source).trim();
  assert.equal(git(['status', '--porcelain'], source).trim(), '', 'Phase requires a clean tested commit');
  const target = resilienceScenarios.find(s => s.id === id); assert.ok(target);
  const baselineScenario = resilienceScenarios.find(s => s.id === 'fault-none')!;
  const selected = target.group === 'fault' && !['none', 'recorder-required'].includes(target.boundary)
    ? [baselineScenario, target] : [target];
  const cases = selected.map(s => ({ scenario: s.id, result: 'not_run' }));
  let baseline: unknown;
  try {
    for (const item of cases) {
      item.result = 'fail';
      const scenario = resilienceScenarios.find(s => s.id === item.scenario)!;
      const summary = await one(scenario, join(directory, item.scenario), commit, baseline);
      if (scenario.boundary === 'none') baseline = summary;
      item.result = 'passed';
    }
  } finally {
    writeFileSync(join(directory, 'result.json'), JSON.stringify({ commit, scenario: id, cases, paidModelCalls: 0, phaseAccepted: false }, null, 2) + '\n');
  }
}
