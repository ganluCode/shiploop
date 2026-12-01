/** Explicit Phase assets: imports allocate no resources and never call a model. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectToHost } from '../../../packages/host/src/index.ts';
import type { DebugPage, DebugScope } from '../../../packages/core/src/ports/execution-debug.ts';
import type { RunObservationEvent } from '../../../packages/core/src/ports/run-observation.ts';
import { openLoggingFixture } from '../p09-1/logging-fixture.ts';
import { sentinels } from '../p09-1/scenario-config.ts';
import { git } from '../git-repo.ts';
import { assertScenarioFacts, type ScenarioFacts } from './run-scenario-assertions.ts';
import { assessStoredRunScenario, type RunScenarioId, type ScenarioEvidence } from './scenario-evidence.ts';
import { validateRunScenario, runScenarioTaskIds } from './run-scenario-config.ts';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const safe = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const sentinel of Object.values(sentinels)) assert.ok(!text.includes(sentinel), 'private body escaped into query or logs');
};
async function until(label: string, condition: () => boolean | Promise<boolean>, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await condition()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error(`run_scenario_timeout:${label}`);
}
async function queryNodes(read: (after?: string) => Promise<DebugPage>, runId: string) {
  const nodes: RunObservationEvent[] = [], pages: DebugPage[] = [];
  let after: string | undefined;
  for (let n = 0; n < 50; n++) {
    const page = await read(after); safe(page); pages.push(page);
    const view = page.observation;
    assert.ok(view && view.runId === runId && view.kind === 'diagnostic_interpretation');
    assert.equal(view.completeness, 'partial'); assert.equal(view.source, 'business_snapshot');
    nodes.push(...view.nodes);
    if (!view.observationTruncated) {
      assert.equal(new Set(nodes.map(node => node.eventId)).size, nodes.length, 'duplicate observation page');
      return { nodes, pages };
    }
    assert.ok(view.observationCursor && view.observationCursor !== after, 'observation cursor stalled');
    after = view.observationCursor;
  }
  throw new Error('observation_pagination_budget');
}

export interface RunScenarioHooks {
  readonly traceCollectorUrl?: string;
  readonly onStarting?: (debug: boolean, directory: string) => void;
  readonly onCollected?: (facts: ScenarioFacts, debug: boolean, directory: string,
    files: readonly { name: string; text: string }[], inspected: unknown) => void | Promise<void>;
}
async function oneScenario(scenario: RunScenarioId, debug: boolean, directory: string, commit: string, hooks: RunScenarioHooks = {}) {
  mkdirSync(directory, { recursive: true });
  validateRunScenario(scenario);
  hooks.onStarting?.(debug, directory);
  const f = await openLoggingFixture({ group: 'normal-query', fault: 'none', evidenceDir: directory, debug, runScenario: scenario, ...(hooks.traceCollectorUrl ? { traceCollectorUrl: hooks.traceCollectorUrl } : {}) });
  let client: Awaited<ReturnType<typeof connectToHost>> | undefined;
  let result: ScenarioEvidence['outcome'] = 'fail';
  let facts: ScenarioFacts | undefined;
  const evidence: ScenarioEvidence = { commit, scenario, debug, outcome: 'not_run', sourceDirty: false,
    cleanup: { processesStopped: false, resourcesRemoved: false, exitObserved: false }, artifacts: [] };
  const save = (observation: string, value: unknown) => {
    safe(value);
    const body = JSON.stringify({ schemaVersion: 1, commit, scenario, debug, runId: facts?.runId ?? null, observation, value }, null, 2) + '\n';
    const path = `${observation}.json`; writeFileSync(join(directory, path), body);
    return { observation, path, sha256: createHash('sha256').update(body).digest('hex') };
  };
  try {
    const baseHead = git(['rev-parse', 'HEAD'], f.repo).trim();
    const authorized = await f.authorize(runScenarioTaskIds[0]);
    if (scenario !== 'preflight-rejected') {
      const atFirst = f.snapshot('first-runtime');
      assert.equal(atFirst.attempts.filter(a => a.task_id === runScenarioTaskIds[1]).length, 0);
      if (scenario === 'manual-gate') await f.blockCurrentTask(runScenarioTaskIds[0]);
      await f.control('release-runtime');
      if (!['verification-failed', 'manual-gate'].includes(scenario)) {
        const second = await f.nextRuntime(runScenarioTaskIds[1]);
        assert.equal((second.identity as { runId: string }).runId, f.ids().runId);
        const atSecond = f.snapshot('second-runtime');
        assert.equal(atSecond.tasks.find(t => t.id === runScenarioTaskIds[0])?.status, 'passed');
        assert.equal(atSecond.attempts.filter(a => a.task_id === runScenarioTaskIds[1]).length, 1);
        await f.control('release-runtime'); await f.waitSettled();
      } else if (scenario === 'verification-failed') await f.waitSettled();
      else await until('manual-verification-receipt', async () => {
        await f.control('progress-flush');
        return f.runFacts().verification.some(v => v.run_id === f.ids().runId && v.status === 'passed')
          && f.snapshot('manual-wait').runs.some(r => r.id === f.ids().runId && r.status === 'paused' && r.reason === 'approval');
      });
    }
    if (!['preflight-rejected', 'verification-failed', 'manual-gate'].includes(scenario)) {
      await until('feature-closeout', () => f.runFacts().closeouts.some(c => c.run_id === f.ids().runId && c.status === 'completed'));
    }
    // Notification sends, receipts and log projection are independent asynchronous stages.
    await until('local-notifications', () => {
      const durable = f.runFacts();
      const subscribed = durable.events.filter(event => ['task.terminal', 'task.action_required', 'execution.run.ended',
        'execution.run.paused', 'feature.finalized', 'feature.finalization_blocked'].includes(String(event.event_type)));
      return durable.notifications.every(row => row.status === 'delivered')
        && subscribed.every(event => durable.notifications.some(row => row.event_id === event.id && row.status === 'delivered'))
        && (scenario === 'preflight-rejected' || durable.notifications.length > 0);
    });
    await f.control('quiesce'); await f.control('progress-flush');
    const ids = f.ids(), runId = ids.runId || null;
    const snapshot = f.snapshot('settled');
    const workspace = snapshot.workspaces.find(row => row.feature_id === ids.featureId);
    const path = workspace ? String(workspace.canonical_path) : f.repo;
    const branch = workspace ? String(workspace.branch) : git(['branch', '--show-current'], f.repo).trim();
    let hostQuery: Awaited<ReturnType<typeof queryNodes>> = { nodes: [], pages: [] };
    let cliQuery: Awaited<ReturnType<typeof queryNodes>> = { nodes: [], pages: [] };
    client = await connectToHost({ canonicalRoot: f.dataRoot });
    if (runId) {
      // Wait for the same saved output, not a second execution; a missing receipt remains failure.
      await until('terminal-observation', async () => {
        hostQuery = await queryNodes(after => client!.debugLogs({ runId, limit: 100, ...(after ? { observationAfter: after } : {}) }), runId);
        const wanted = scenario === 'manual-gate' ? 'verification.finished' : 'run.finished';
        return hostQuery.nodes.some(n => n.node === wanted && (scenario !== 'manual-gate' || n.status === 'waiting_manual'));
      });
      const before = f.snapshot('before-query');
      const durableBefore = f.runFacts();
      cliQuery = await queryNodes(after => f.cli<DebugPage>(['debug', 'logs', '--run', runId, '--limit', '100',
        ...(after ? ['--observation-after', after] : [])]), runId);
      const repeated = await queryNodes(after => client!.debugLogs({ runId, limit: 100, ...(after ? { observationAfter: after } : {}) }), runId);
      assert.deepEqual(repeated.nodes, hostQuery.nodes); assert.deepEqual(cliQuery.nodes, hostQuery.nodes);
      assert.deepEqual(f.snapshot('after-query'), before, 'query changed business state or Git');
      assert.deepEqual(f.runFacts(), durableBefore, 'query wrote durable facts');
      const view = hostQuery.pages[0].observation!;
      for (const id of runScenarioTaskIds) {
        const branchView = view.branches.find(b => b.taskId === id);
        assert.ok(branchView); assert.equal(branchView.status, before.tasks.find(t => t.id === id)?.status);
        assert.deepEqual(branchView.dependsOn, id === runScenarioTaskIds[1] ? [runScenarioTaskIds[0]] : []);
      }
      if (!debug) assert.ok([...hostQuery.pages, ...cliQuery.pages].every(page => page.records.length === 0));
    } else {
      assert.notEqual(authorized.preview.status, 'ready');
      // No Run existed: inspect exact Feature/project operational evidence, never invent a runId.
      const before = f.snapshot('before-preflight-query');
      safe(await client.debugStatus()); safe(await f.cli(['debug', 'status']));
      assert.deepEqual(f.snapshot('after-preflight-query'), before);
    }
    const inspected = await f.control<{ deliveries: { deliveryId: string; attempt: number }[];
      stops: { scope: DebugScope; confirmed: boolean }[]; starts: unknown[] }>('inspect');
    assert.ok(inspected.stops.every(stop => stop.confirmed));
    for (const attempt of snapshot.attempts.filter(a => a.run_id === runId)) {
      assert.ok(inspected.stops.some(stop => stop.confirmed && stop.scope.attemptId === attempt.id && stop.scope.runId === runId));
    }
    const durable = f.runFacts();
    await client.close(); client = undefined;
    await f.stopHost();
    const files = f.inspectLogs('run-scenario-closed');
    const preflight = files.filter(file => file.name.startsWith('operational/')).flatMap(file =>
      file.text.split('\n').filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line) as ScenarioFacts['preflight'][number]]; } catch { return []; }
      }))
      .filter(row => row.event === 'execution.progress.execution_preflight_completed');
    facts = { commit, scenario, projectId: ids.projectId, featureId: ids.featureId, runId,
      snapshot, durable, nodes: hostQuery.nodes, preflight, deliveries: inspected.deliveries,
      git: { baseHead, head: git(['rev-parse', 'HEAD'], path).trim(), status: git(['status', '--porcelain'], path),
        remoteRef: f.remoteRef(branch), commits: git(['rev-list', 'HEAD'], path).trim().split('\n') } };
    assertScenarioFacts(facts, commit, scenario);
    await hooks.onCollected?.(facts, debug, directory, files, inspected);
    assert.equal(git(['rev-parse', 'HEAD'], source).trim(), commit, 'tested commit changed');
    assert.equal(git(['status', '--porcelain'], source).trim(), '', 'tested source changed');
    const artifacts = [save('sqlite', { snapshot: facts.snapshot, durable: facts.durable }), save('git', facts.git),
      save('host', { facts, query: hostQuery, inspected, files }), save('cli', cliQuery)];
    evidence.artifacts = artifacts; result = 'passed';
  } catch (error) {
    // Keep raw failure diagnostics in the test log; stored result uses controlled codes only.
    result = error instanceof Error && error.message.includes('timeout') ? 'timeout' : 'fail';
    throw error;
  } finally {
    try { await client?.close(); } finally {
      try {
        await f.dispose(result);
        const cleanup = JSON.parse(readFileSync(join(directory, 'cleanup.json'), 'utf8'));
        evidence.cleanup = cleanup.cleanup;
      } catch (error) {
        result = 'fail';
        throw error;
      } finally {
        evidence.outcome = result;
        if (result === 'passed' && assessStoredRunScenario(evidence, { commit, scenario, debug }, directory) !== 'complete') {
          evidence.outcome = 'fail';
        }
        writeFileSync(join(directory, 'scenario-result.json'), JSON.stringify(evidence, null, 2) + '\n');
      }
    }
  }
  assert.equal(evidence.outcome, 'passed', 'stored_evidence_incomplete');
}

/** All debug variants own fresh repositories, DBs, Host children and evidence directories. */
export async function runRunScenario(scenario: RunScenarioId, directory: string, hooks: RunScenarioHooks = {}) {
  const definition = validateRunScenario(scenario);
  const commit = git(['rev-parse', 'HEAD'], source).trim();
  assert.equal(git(['status', '--porcelain'], source).trim(), '', 'Phase evidence requires a clean tested commit');
  mkdirSync(directory, { recursive: true });
  const cases = definition.debugModes.map(debug => ({ debug, result: 'not_run' }));
  try {
    for (const item of cases) {
      item.result = 'fail';
      await oneScenario(scenario, item.debug, join(directory, item.debug ? 'debug-on' : 'debug-off'), commit, hooks);
      item.result = 'passed';
    }
  } finally {
    writeFileSync(join(directory, 'result.json'), JSON.stringify({ commit, scenario, cases, phaseAccepted: false, paidModelCalls: 0 }, null, 2) + '\n');
  }
}
