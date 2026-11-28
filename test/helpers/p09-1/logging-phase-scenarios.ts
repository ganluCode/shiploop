/** Manually invoked Phase assets. Importing this module never allocates resources. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { git } from '../git-repo.ts';
import { fileURLToPath } from 'node:url';
import { openLoggingFixture, type LoggingFixture } from './logging-fixture.ts';
import { assertSuccessfulWork, assertRecorderBlocked, assertSameBusiness } from './logging-assertions.ts';
import { type LoggingFault, type PhaseGroup } from './scenario-config.ts';
import { loggingFailureResult, MissingLoggingEvidenceError } from './evidence-result.ts';
import type { DebugPage, DebugScope } from '../../../packages/core/src/ports/execution-debug.ts';

type WorkFacts = ReturnType<typeof assertSuccessfulWork>;
async function oneWork(group: PhaseGroup, fault: LoggingFault, evidenceDir: string, options: { debug?: boolean; toggles?: boolean; persistence?: boolean; context?: boolean } = {}) {
  const f = await openLoggingFixture({ group, fault, evidenceDir, debug: options.debug });
  let outcome = 'fail';
  try {
    const first = await f.authorize('logging-a');
    const { scope, startArgs } = first;
    if (options.toggles) {
      const before = f.snapshot('before-toggle');
      const accepted = await f.cli(startArgs);
      await f.cli(['debug', 'off']);
      assert.deepEqual(f.snapshot('debug-off'), before);
      await f.cli(['debug', 'on']);
      assert.deepEqual(f.snapshot('debug-reenabled'), before);
      assert.deepEqual(await f.cli(startArgs), accepted, 'debug toggle changed idempotent execution receipt');
    }
    if (['rotation', 'close'].includes(fault)) await f.control('file-fault', { scope });
    await f.control('release-runtime');
    await f.waitSettled();
    const after = f.snapshot('after-work');
    if (fault === 'recorder-required') {
      assertRecorderBlocked(after, scope.runId!, scope.taskId!);
      const inspection = await f.control<{ faults: { boundary: string; observed: boolean }[]; stops: { scope: DebugScope; confirmed: boolean }[] }>('inspect');
      if (!inspection.faults.some(item => item.boundary === fault && item.observed)) throw new MissingLoggingEvidenceError('recorder_fault_trigger');
      if (!inspection.stops.some(stop => stop.scope.runId === scope.runId && stop.confirmed)) throw new MissingLoggingEvidenceError('runtime_stop');
      outcome = 'passed'; return null;
    }
    const facts = assertSuccessfulWork(after, scope.runId!, scope.taskId!);
    const attempt = after.attempts.find(row => row.run_id === scope.runId)!;
    await f.cli(['execution', 'session', String(attempt.id), '--project', f.ids().projectId]);
    if (options.debug !== false) {
      const byRun = await f.pages({ runId: scope.runId });
      const byBoth = await f.pages({ runId: scope.runId, taskId: scope.taskId });
      assert.ok(byRun.length > 0, 'real execution must produce queryable debug logs');
      assert.ok(byBoth.length > 0);
      assert.ok(byRun.every(row => row.runId === scope.runId));
      assert.ok(byBoth.every(row => row.runId === scope.runId && row.taskId === scope.taskId));
      assert.equal(new Set(byBoth.map(row => row.sequence)).size, byBoth.length, 'pagination duplicates');
      const taskOnly = await f.pages({ taskId: scope.taskId });
      assert.deepEqual(taskOnly.map(row => row.sequence), byBoth.map(row => row.sequence));
    } else {
      assert.deepEqual(await f.pages({ runId: scope.runId, taskId: scope.taskId }), []);
    }
    const inspected = await f.control<{ faults: { boundary: string; observed: boolean; code: string }[]; stops: { scope: DebugScope; confirmed: boolean }[] }>('inspect');
    if (!inspected.stops.some(stop => stop.scope.runId === scope.runId && stop.confirmed)) throw new MissingLoggingEvidenceError('runtime_stop');
    if (fault !== 'none' && !inspected.faults.some(item => item.boundary === fault && item.observed)) throw new MissingLoggingEvidenceError('log_fault_trigger');
    if (options.context) await contextScenario(f, scope);
    if (options.persistence) await persistenceScenario(f, scope);
    await f.stopHost();
    const files = f.inspectLogs('closed');
    assert.ok(files.some(file => file.name === `batches/${scope.batchId}.log` && file.text.includes(scope.runId!)), 'legacy Batch text retained');
    const batchJson = files.find(file => file.name === `batches/${scope.batchId}.jsonl`);
    if (!batchJson) throw new MissingLoggingEvidenceError('batch_jsonl');
    const json = batchJson.text.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(json.some(row => row.runId === scope.runId && row.taskId === scope.taskId && row.tokens?.input?.value === 11), 'usage log must come from actual Attempt');
    const hostLog = files.filter(file => file.name.startsWith('operational/')).map(file => file.text).join('');
    // A failed operational destination may discard subsequent diagnostics. The
    // actual fault receipt and independent business/log outputs remain required.
    if (fault !== 'write') assert.ok(hostLog.includes('fixture.safe'));
    assert.ok(!hostLog.includes('"event":"fixture.serialization"') && !hostLog.includes('"event":"fixture.redaction"'));
    outcome = 'passed'; return facts;
  } catch (error) {
    outcome = loggingFailureResult(error);
    throw error;
  } finally { await f.dispose(outcome); }
}

async function contextScenario(f: LoggingFixture, first: DebugScope) {
  // Work stays serial (default capacity 1). Only the two real, already authorized
  // Run/Task identities overlap at the diagnostic context boundary.
  const second = await f.authorize('logging-b');
  await f.control('release-runtime'); await f.waitSettled();
  assertSuccessfulWork(f.snapshot('second-work'), second.scope.runId!, second.scope.taskId!);
  const scopes = [first, second.scope];
  const result = await f.control<{ before: DebugPage[]; after: DebugPage[] }>('context', { scopes });
  for (let index = 0; index < scopes.length; index++) {
    const before = result.before[index].records.filter(row => row.event.startsWith('context.'));
    const after = result.after[index].records.filter(row => row.event.startsWith('context.'));
    assert.deepEqual(before.map(row => row.event), ['context.ready']);
    assert.deepEqual(after.map(row => row.event), ['context.ready', 'context.released']);
    assert.ok(after.every(row => row.runId === scopes[index].runId && row.taskId === scopes[index].taskId));
    const cli = await f.pages({ runId: scopes[index].runId, taskId: scopes[index].taskId });
    assert.deepEqual(cli.filter(row => row.event.startsWith('context.')), after);
  }
}

async function persistenceScenario(f: LoggingFixture, scope: DebugScope) {
  const before = f.snapshot('before-persistence');
  const result = await f.control<{ first: DebugPage; page: DebugPage }>('persistence', { scope });
  assert.deepEqual(result.first.records.map(row => row.event), ['legacy.record', 'persist.first'], 'partial line must not swallow valid new records');
  assert.ok(result.page.records.some(row => row.event === 'persist.record'));
  const files = f.inspectLogs('rotated');
  assert.ok(files.some(file => file.name === `debug/${scope.batchId}.jsonl.1`));
  assert.ok(files.filter(file => file.name.startsWith(`debug/${scope.batchId}.`)).length <= 3);
  const cliBefore = await f.pages({ runId: scope.runId, taskId: scope.taskId });
  assert.ok(cliBefore.length > 2, 'pagination actually spans more than one page');
  await f.cli(['debug', 'off']);
  assert.deepEqual(f.snapshot('off-before-restart'), before);
  await f.stopHost(); await f.startHost();
  const status = await f.cli<{ enabled: boolean }>(['debug', 'status']); assert.equal(status.enabled, false);
  const cliAfter = await f.pages({ runId: scope.runId, taskId: scope.taskId });
  assert.deepEqual(cliAfter, cliBefore, 'restart preserves filtered retained records');
  await f.cli(['debug', 'on']);
  const taskOnly = await f.pages({ taskId: scope.taskId });
  assert.deepEqual(taskOnly, cliBefore);
  assert.deepEqual(f.snapshot('after-restart'), before, 'debug/restart must not change SQLite/Git business facts');
}

/** Each invocation owns a distinct evidence directory; no previous failure is overwritten. */
export async function runLoggingPhaseGroup(group: PhaseGroup, evidenceDir: string) {
  mkdirSync(evidenceDir, { recursive: true });
  const source = fileURLToPath(new URL('../../../', import.meta.url));
  const commit = git(['rev-parse', 'HEAD'], source).trim();
  const sourceDirty = git(['status', '--porcelain'], source).trim().length > 0;
  let status: 'passed' | 'fail' | 'inconclusive' = 'fail';
  let failure: string | null = null;
  const names = group === 'fault-isolation' ? ['baseline', 'write', 'serialization', 'redaction', 'rotation', 'close', 'recorder-required']
    : group === 'normal-query' ? ['enabled', 'disabled', 'reenabled'] : [group === 'context-overlap' ? 'context' : 'restart'];
  const scenarios = names.map(name => ({ name, result: 'not_run' }));
  const run = async (name: string, fault: LoggingFault, options = {}, baseline?: WorkFacts) => {
    const scenario = scenarios.find(item => item.name === name)!;
    scenario.result = 'fail';
    try {
      const result = await oneWork(group, fault, join(evidenceDir, name), options);
      const cleanup = JSON.parse(readFileSync(join(evidenceDir, name, 'cleanup.json'), 'utf8'));
      assert.equal(cleanup.cleanup.processesStopped, true); assert.equal(cleanup.cleanup.exitObserved, true);
      assert.equal(cleanup.cleanup.resourcesRemoved, true);
      if (baseline) { assert.ok(result); assertSameBusiness(baseline, result); }
      scenario.result = 'passed'; return result;
    } catch (error) { scenario.result = loggingFailureResult(error); throw error; }
  };
  try {
    assert.equal(sourceDirty, false, 'Phase evidence requires a clean tested commit');
    if (group === 'fault-isolation') {
      const baseline = (await run('baseline', 'none'))!;
      for (const fault of ['write', 'serialization', 'redaction', 'rotation', 'close'] as const) {
        await run(fault, fault, {}, baseline);
      }
      await run('recorder-required', 'recorder-required');
    } else if (group === 'normal-query') {
      const enabled = (await run('enabled', 'none', { toggles: true }))!;
      await run('disabled', 'none', { debug: false }, enabled);
      await run('reenabled', 'none', {}, enabled);
    } else if (group === 'context-overlap') await run('context', 'none', { context: true });
    else if (group === 'restart-persistence') await run('restart', 'none', { persistence: true });
    else throw new Error('unknown_phase_group');
    status = 'passed';
  } catch (error) {
    status = loggingFailureResult(error);
    failure = error instanceof MissingLoggingEvidenceError ? 'missing_evidence'
      : error instanceof Error && /timeout/.test(error.message) ? 'timeout'
      : status === 'inconclusive' ? 'cleanup_or_stop_unconfirmed' : 'scenario_failed';
    throw error;
  } finally {
    writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({ schemaVersion: 1,
      identity: { commit, node: process.version, sourceDirty }, scenario: group, result: status, scenarios,
      usageSource: 'synthetic', paidModelCalls: 0, failure, phaseAccepted: false }, null, 2) + '\n');
  }
}
