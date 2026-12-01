import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertUnknownStop } from '../../../helpers/harness-faults/scenarios.ts';
import * as recoveryPlan from '../../../helpers/harness-integration/recovery-plan.ts';
import { decideRuntimeFallback } from '../../../../packages/core/src/application/runtime-fallback.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { INTEGRATION_SCENARIOS, validateEvidence } from '../../../helpers/harness-integration/scenarios.ts';
import { classifyRuntimeFailure } from '../../../../packages/core/src/ports/runtime-failure.ts';
import { createRuntimeRequestRetryController } from '../../../../packages/core/src/application/runtime-request-retry.ts';
import { decideRuntimeRecovery } from '../../../../packages/core/src/ports/runtime-recovery.ts';

const recoveryIds = ['before-tool-write', 'after-write-unconfirmed', 'stream-interrupted', 'host-restart-window',
  'graceful-stop', 'timeout-stop', 'duplicate-cancel', 'runner-exit-child-alive', 'stop-probe-failed', 'process-identity-unknown',
  'late-attempt-success', 'duplicate-events-usage', 'duplicate-resume', 'pause-resume', 'explicit-rework'];

describe('F-009 Task local: recovery coverage and existing policy decisions', () => {
  it('groups faults without inventing a new error taxonomy', () => {
    expect(recoveryPlan).toHaveProperty('RECOVERY_FAULT_GROUPS', [
      { group: 'manual', categories: ['authentication', 'unknown'], errorKinds: ['authentication', 'permission'], action: 'pause-for-authorized-intervention' },
      { group: 'retryable', categories: ['transient_connection', 'transient_server', 'tool_failure'], action: 'bounded-retry-only-if-safe' },
      { group: 'budget', reasons: ['budget_exhausted', 'deadline_exhausted'], action: 'pause-with-cumulative-budget' },
      { group: 'stop-unknown', reasons: ['stop_unconfirmed'], action: 'retain-occupancy-and-block-successor' },
      { group: 'unrecoverable', categories: ['configuration', 'protocol', 'unknown'], action: 'stop-with-history' },
    ]);
  });

  it('uses only an authorized finite fallback and never releases occupancy by choosing it', () => {
    const strategy = { runtime: 'codex_cli', provider: 'offline', model: 'primary' };
    const plan = { schemaVersion: 1, preferred: { strategy, source: 'task.primary', approved: true },
      fallbacks: [{ strategy: { ...strategy, model: 'backup' }, source: 'task.backup', approved: true }],
      policy: { switchOn: ['transient_connection'] } };
    const input = { plan, failure: { category: 'transient_connection', reason: 'connection_interrupted' }, nowUtcMs: 100,
      capabilities: createStaticRuntimeCapabilityCatalog([{ runtimeId: strategy.runtime, providers: [{ providerId: strategy.provider, models: ['primary', 'backup'] }] }]),
      sameAttemptRetryExhausted: true };
    expect(decideRuntimeFallback(input)).toMatchObject({ mode: 'switch', nextExecution: 'new_attempt', attemptCreated: false, occupancyReleased: false });
    expect(decideRuntimeFallback({ ...input, sameAttemptRetryExhausted: false })).toMatchObject({ mode: 'stop', stopReason: 'same_attempt_retry_not_exhausted' });
    expect(decideRuntimeFallback({ ...input, failure: { category: 'authentication', reason: 'authentication_failed' } }))
      .toMatchObject({ mode: 'stop', stopReason: 'category_not_switchable' });
    expect(decideRuntimeFallback({ ...input, authorization: { 'task.backup': 'denied' } }))
      .toMatchObject({ mode: 'stop', stopReason: 'all_candidates_unavailable' });
    expect(decideRuntimeFallback({ ...input, plan: { ...plan, fallbacks: [] } }))
      .toMatchObject({ mode: 'stop', stopReason: 'no_candidate' });
  });

  it('registers every side-effect, stop and fencing window as required Phase work', () => {
    const scenarios = INTEGRATION_SCENARIOS.filter(s => s.group === 'recovery');
    expect(scenarios.map(s => s.id)).toEqual(recoveryIds.map(id => `recovery-${id}`));
    expect(new Set(scenarios.map(s => s.id)).size).toBe(recoveryIds.length);
    for (const scenario of scenarios) {
      expect(scenario.status).toBe('not_run');
      expect(existsSync(scenario.entry), scenario.entry).toBe(true);
      expect(scenario.facts).toEqual(expect.arrayContaining(['files', 'sqlite', 'budget', 'leases', 'process', 'history', 'git', 'barriers']));
      expect(scenario).toMatchObject({ required: true, dataRoot: 'temporary-only', sqliteAccess: 'read-only',
        nodes: [22, 24, 26], runtimes: ['codex_cli', 'claude_code'],
        releasePolicy: 'independent-identity-and-stop-proof', preserve: ['cumulative-budget', 'failed-attempt-chain', 'passed-tasks', 'verified-side-effects'] });
      expect('barriers' in scenario && scenario.barriers.length).toBeGreaterThan(0);
      expect('assertions' in scenario && scenario.assertions.length).toBeGreaterThan(1);
      if ('regressions' in scenario) {
        expect(scenario.regressions.length).toBeGreaterThan(0);
        for (const file of scenario.regressions) expect(existsSync(file), file).toBe(true);
      } else throw new Error('missing regression mapping');
    }
  });

  it('does not accept an Adapter completed event as Phase file/SQLite/process evidence', () => {
    const identity = { sha: 'a'.repeat(40), node: 'v22.19.0', adapter: 'codex_cli', inputDigest: 'b'.repeat(64),
      configDigest: 'c'.repeat(64), scenario: 'recovery-after-write-unconfirmed', runId: 'local-fixture' };
    expect(() => validateEvidence({ identity, status: 'not_run', facts: [] }, identity, () => Buffer.from('completed')))
      .toThrow('scenario_not_passed');
    expect(() => validateEvidence({ identity, status: 'passed', facts: [] }, identity, () => Buffer.from('completed')))
      .toThrow('scenario_fact_missing_or_changed:files');
    expect(INTEGRATION_SCENARIOS.find(s => s.id === identity.scenario)?.status).toBe('not_run');
  });

  it('retains unknown occupancy and rejects successor admission or budget reset even after Adapter completion', () => {
    const facts = { confirmed: false, writerBefore: 10, writerAfter: 12, leases: ['quarantined'],
      attemptsBefore: 2, attemptsAfter: 2, startsBefore: 2, startsAfter: 2 };
    expect(() => assertUnknownStop(facts)).not.toThrow();
    expect(() => assertUnknownStop({ ...facts, leases: [] })).toThrow('quarantine_missing');
    expect(() => assertUnknownStop({ ...facts, startsAfter: 3 })).toThrow('successor_or_budget_changed');
    expect(() => assertUnknownStop({ ...facts, startsAfter: 0 })).toThrow('successor_or_budget_changed');
  });

  it.each([
    [{ http: { status: 401 } }, 'authentication', 'authentication'],
    [{ existingRuntimeError: { kind: 'permission' as const, reason: 'command_denied' } }, 'unknown', 'permission'],
    [{ errorChain: [{ source: 'transport', code: 'ECONNRESET' }] }, 'transient_connection', 'provider'],
    [{ http: { status: 503 } }, 'transient_server', 'provider'],
    [{ exitCode: 7, lastStage: 'tool' }, 'tool_failure', 'process'],
    [{ http: { status: 429 } }, 'quota_blocked', 'rate_limited'],
    [{ protocolIssue: 'invalid_json' }, 'protocol', 'protocol'],
    [{ terminal: 'vendor_future_terminal' }, 'unknown', null],
  ] as const)('preserves the existing category and error kind: %j', (facts, category, kind) => {
    expect(classifyRuntimeFailure({ terminal: 'failed', terminalObserved: true, ...facts })).toMatchObject({ category, settlementKind: kind });
  });

  it.each(['authentication', 'configuration', 'quota_blocked', 'protocol', 'unknown', 'tool_failure', 'cancelled'] as const)(
    'does not retry %s or switch models implicitly', async category => {
      let calls = 0;
      const controller = retryController();
      expect(await controller.execute(async () => { calls++; return { value: 'failed', failure: { category } }; })).toBe('failed');
      expect(calls).toBe(1);
      expect(controller.counters()).toMatchObject({ runtimeStarts: 1, retryCount: 0, cumulativeFailures: 1 });
    });

  it.each(['transient_connection', 'transient_server'] as const)('bounds %s retries and retains cumulative failures after success', async category => {
    let calls = 0;
    const controller = retryController();
    await controller.execute(async () => ++calls < 3 ? { value: 'failed', failure: { category } } : { value: 'complete' });
    expect(calls).toBe(3);
    expect(controller.counters()).toMatchObject({ retryCount: 2, cumulativeFailures: 2, runtimeStarts: 1 });
    await controller.execute(async () => { calls++; return { value: 'failed', failure: { category } }; });
    expect(calls).toBe(4);
    expect(controller.counters()).toMatchObject({ retryCount: 2, cumulativeFailures: 3 });
  });

  it('does not replay a timeout with uncertain tool side effects', async () => {
    let calls = 0;
    await retryController().execute(async () => { calls++; return { value: 'partial', failure: { category: 'timeout', sideEffect: 'uncertain' } }; });
    expect(calls).toBe(1);
  });

  it('rejects an exhausted deadline before starting a request', async () => {
    let calls = 0;
    await expect(retryController(100).execute(async () => { calls++; return { value: 'complete' }; }))
      .rejects.toMatchObject({ kind: 'timeout', reason: 'deadline_reached' });
    expect(calls).toBe(0);
  });

  it('keeps auto without a source new; required native recovery cannot silently downgrade', () => {
    const request = { schemaVersion: 1, projectId: 'project', sessionId: 'session-new', executionVersion: 2,
      identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt-new' }, invocationId: 'invocation',
      strategy: { runtime: 'codex_cli', provider: 'offline', model: 'approved' }, recovery: { mode: 'auto', kind: 'conversation' } };
    expect(decideRuntimeRecovery(request, undefined)).toEqual({ mode: 'new', reasons: ['source:missing'] });
    const source = { schemaVersion: 1, purpose: 'work', kind: 'conversation', sourceProjectId: 'project',
      sourceSessionId: 'session-old', sourceTaskId: 'task', sourceAttemptId: 'attempt-old', runtime: 'codex_cli',
      provider: 'offline', model: 'approved', providerSessionId: 'native', nativeArchiveRef: 'archive', nativeFormat: 'jsonl',
      nativeFormatVersion: '1', sourceDigest: 'a'.repeat(64) };
    expect(decideRuntimeRecovery({ ...request, recovery: { mode: 'required', kind: 'conversation', source } }, undefined))
      .toEqual({ mode: 'rejected', reasons: ['capabilities:unverified'] });
  });
});

function retryController(deadlineUtcMs = 1000) {
  return createRuntimeRequestRetryController({ policy: { maxRetries: 2, maxTotalRetries: 2, baseBackoffMs: 0, maxBackoffMs: 0 },
    deadlineUtcMs, nowUtcMs: () => 100, runnerAlive: () => true, wait: async () => {} });
}
