import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type PhaseStatus = 'not_run' | 'inconclusive' | 'passed' | 'failed';
type FaultId = 'collector-unlistened' | 'otlp-error' | 'otlp-slow' | 'connection-disconnect' | 'queue-saturation';
type CloseId = 'default-off' | 'explicit-off' | 'sdk-init-failure';

interface ScenarioPlan {
  readonly id: string;
  readonly group: 'fault' | 'close' | 'shutdown' | 'performance';
  readonly required: true;
  readonly live: true;
  readonly status: 'not_run';
  readonly usesExternalService: false;
}

interface ShutdownBudget {
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly quiesceTimeoutMs: number;
  readonly maxQueueSize: number;
  readonly maxExportBatchSize: number;
}

interface PhaseEvidence {
  readonly scenario: string;
  readonly status: PhaseStatus;
  readonly commit?: string;
  readonly inputDigest?: string;
  readonly runtime?: string;
  readonly business?: {
    readonly taskResultUnchanged: boolean;
    readonly runResultUnchanged: boolean;
    readonly verificationReceiptUnchanged: boolean;
    readonly budgetUnchanged: boolean;
    readonly lockRetained: boolean;
    readonly gitSideEffectUnchanged: boolean;
    readonly notificationReceiptUnchanged: boolean;
  };
  readonly diagnostics?: { readonly exportFailureDiagnosed: boolean; readonly fakeBusinessSuccess: boolean };
  readonly cleanup?: {
    readonly flushBounded: boolean;
    readonly processExited: boolean;
    readonly connectionClosed: boolean;
    readonly timersClosed: boolean;
    readonly workspaceRetained: boolean;
    readonly ownedResourcesOnly: boolean;
    readonly stopConfirmed: boolean;
  };
  readonly samples?: { readonly wallClockMs: number; readonly cpuTimeMs: number; readonly exporterWaitMs: number; readonly sampleCount: number };
}

const budgets: ShutdownBudget = {
  exportTimeoutMs: 1_000,
  shutdownTimeoutMs: 2_000,
  quiesceTimeoutMs: 5_000,
  maxQueueSize: 1_024,
  maxExportBatchSize: 64,
};

const faultScenarios: readonly ScenarioPlan[] = [
  { id: 'collector-unlistened', group: 'fault', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'otlp-error', group: 'fault', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'otlp-slow', group: 'fault', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'connection-disconnect', group: 'fault', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'queue-saturation', group: 'fault', required: true, live: true, status: 'not_run', usesExternalService: false },
];
const closeScenarios: readonly ScenarioPlan[] = [
  { id: 'default-off', group: 'close', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'explicit-off', group: 'close', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'sdk-init-failure', group: 'close', required: true, live: true, status: 'not_run', usesExternalService: false },
];
const shutdownScenarios: readonly ScenarioPlan[] = [
  { id: 'exporter-stuck', group: 'shutdown', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'shutdown-error', group: 'shutdown', required: true, live: true, status: 'not_run', usesExternalService: false },
];
const performanceScenarios: readonly ScenarioPlan[] = [
  { id: 'performance-off', group: 'performance', required: true, live: true, status: 'not_run', usesExternalService: false },
  { id: 'performance-on', group: 'performance', required: true, live: true, status: 'not_run', usesExternalService: false },
];
const allScenarios = [...faultScenarios, ...closeScenarios, ...shutdownScenarios, ...performanceScenarios];

function assessEvidence(evidence: PhaseEvidence | null, expected: { scenario: string; commit: string; inputDigest: string; runtime: string }): PhaseStatus {
  if (evidence === null || evidence.status === 'not_run') return 'not_run';
  if (evidence.status === 'failed') return 'failed';
  if (evidence.status !== 'passed' || evidence.scenario !== expected.scenario || evidence.commit !== expected.commit
    || evidence.inputDigest !== expected.inputDigest || evidence.runtime !== expected.runtime) return 'inconclusive';
  if (evidence.business === undefined || evidence.diagnostics === undefined) return 'inconclusive';
  const business = Object.values(evidence.business).every(value => value === true);
  if (!business || evidence.diagnostics.exportFailureDiagnosed !== true || evidence.diagnostics.fakeBusinessSuccess !== false) return 'inconclusive';
  if (evidence.cleanup !== undefined && evidence.cleanup.stopConfirmed && (!evidence.cleanup.flushBounded || !evidence.cleanup.processExited
    || !evidence.cleanup.connectionClosed || !evidence.cleanup.timersClosed || !evidence.cleanup.ownedResourcesOnly
    || evidence.cleanup.workspaceRetained)) return 'inconclusive';
  if (evidence.samples !== undefined && (!Number.isFinite(evidence.samples.wallClockMs) || !Number.isFinite(evidence.samples.cpuTimeMs)
    || !Number.isFinite(evidence.samples.exporterWaitMs) || evidence.samples.sampleCount < 2)) return 'inconclusive';
  return 'passed';
}

describe('T011 Collector/exporter 故障与关闭 Phase 资产（局部契约）', () => {
  it('[case:fault-plan] enumerates every required local Collector fault without claiming live execution', () => {
    expect(faultScenarios.map(scenario => scenario.id)).toEqual([
      'collector-unlistened', 'otlp-error', 'otlp-slow', 'connection-disconnect', 'queue-saturation',
    ] satisfies FaultId[]);
    expect(faultScenarios.every(scenario => scenario.group === 'fault' && scenario.required && scenario.live
      && !scenario.usesExternalService && scenario.status === 'not_run')).toBe(true);
    expect(budgets.maxQueueSize).toBeGreaterThan(0);
    expect(budgets.maxExportBatchSize).toBeLessThanOrEqual(budgets.maxQueueSize);
    expect(budgets.exportTimeoutMs).toBeLessThanOrEqual(budgets.shutdownTimeoutMs);
  });

  it('[case:close-plan] separates OTel close cases from the required Recorder blocking negative', () => {
    expect(closeScenarios.map(scenario => scenario.id)).toEqual(['default-off', 'explicit-off', 'sdk-init-failure'] satisfies CloseId[]);
    expect(closeScenarios.every(scenario => scenario.group === 'close' && scenario.status === 'not_run')).toBe(true);
    const recorderFailure = { id: 'required-recorder-failure', requiredRecorder: true, blocksBusiness: true, otelBestEffort: false };
    expect(recorderFailure).toMatchObject({ requiredRecorder: true, blocksBusiness: true, otelBestEffort: false });
    expect(recorderFailure.otelBestEffort).not.toBe(recorderFailure.requiredRecorder);
  });

  it('[case:shutdown-cleanup] requires bounded flush and evidence before removing owned resources', () => {
    expect(shutdownScenarios.map(scenario => scenario.id)).toEqual(['exporter-stuck', 'shutdown-error']);
    expect(budgets.quiesceTimeoutMs).toBeGreaterThan(budgets.shutdownTimeoutMs);
    const uncertainStop: PhaseEvidence = {
      scenario: 'exporter-stuck', status: 'passed', commit: 'a'.repeat(40), inputDigest: 'b'.repeat(64), runtime: 'node-22',
      business: { taskResultUnchanged: true, runResultUnchanged: true, verificationReceiptUnchanged: true, budgetUnchanged: true,
        lockRetained: true, gitSideEffectUnchanged: true, notificationReceiptUnchanged: true },
      diagnostics: { exportFailureDiagnosed: true, fakeBusinessSuccess: false },
      cleanup: { flushBounded: true, processExited: false, connectionClosed: false, timersClosed: false,
        workspaceRetained: true, ownedResourcesOnly: true, stopConfirmed: false },
    };
    expect(assessEvidence(uncertainStop, { scenario: uncertainStop.scenario, commit: uncertainStop.commit!, inputDigest: uncertainStop.inputDigest!, runtime: uncertainStop.runtime! })).toBe('passed');
    const unsafeCleanup = { ...uncertainStop, cleanup: { ...uncertainStop.cleanup!, stopConfirmed: true, workspaceRetained: true } };
    expect(assessEvidence(unsafeCleanup, { scenario: unsafeCleanup.scenario, commit: unsafeCleanup.commit!, inputDigest: unsafeCleanup.inputDigest!, runtime: unsafeCleanup.runtime! })).toBe('inconclusive');
  });

  it('[case:evidence-gate] rejects missing, unbound, incomplete and fake-success Phase evidence', () => {
    const expected = { scenario: 'otlp-error', commit: 'a'.repeat(40), inputDigest: 'b'.repeat(64), runtime: 'node-22' };
    expect(assessEvidence(null, expected)).toBe('not_run');
    expect(assessEvidence({ scenario: expected.scenario, status: 'not_run' }, expected)).toBe('not_run');
    expect(assessEvidence({ scenario: expected.scenario, status: 'passed' }, expected)).toBe('inconclusive');
    expect(assessEvidence({ scenario: expected.scenario, status: 'passed', commit: 'c'.repeat(40), inputDigest: expected.inputDigest, runtime: expected.runtime }, expected)).toBe('inconclusive');
    expect(assessEvidence({ scenario: expected.scenario, status: 'passed', commit: expected.commit, inputDigest: expected.inputDigest, runtime: expected.runtime,
      business: { taskResultUnchanged: true, runResultUnchanged: true, verificationReceiptUnchanged: true, budgetUnchanged: true, lockRetained: true, gitSideEffectUnchanged: true, notificationReceiptUnchanged: true },
      diagnostics: { exportFailureDiagnosed: false, fakeBusinessSuccess: true } }, expected)).toBe('inconclusive');
  });

  it('[case:performance-plan] requires paired same-input samples and never treats one fast run as no-impact proof', () => {
    expect(performanceScenarios.map(scenario => scenario.id)).toEqual(['performance-off', 'performance-on']);
    expect(performanceScenarios.every(scenario => scenario.group === 'performance' && scenario.status === 'not_run')).toBe(true);
    const off: PhaseEvidence = { scenario: 'performance-off', status: 'passed', samples: { wallClockMs: 10, cpuTimeMs: 5, exporterWaitMs: 0, sampleCount: 2 } };
    const on: PhaseEvidence = { scenario: 'performance-on', status: 'passed', samples: { wallClockMs: 11, cpuTimeMs: 6, exporterWaitMs: 1, sampleCount: 2 } };
    expect(off.samples?.sampleCount).toBeGreaterThan(1);
    expect(on.samples?.sampleCount).toBe(off.samples?.sampleCount);
    expect(assessEvidence({ ...off, scenario: 'performance-on', commit: 'a'.repeat(40), inputDigest: 'b'.repeat(64), runtime: 'node-22' },
      { scenario: 'performance-on', commit: 'a'.repeat(40), inputDigest: 'b'.repeat(64), runtime: 'node-22' })).toBe('inconclusive');
  });

  it('[case:index-separation] registers only this local unit test; live Phase execution remains outside Task scope', () => {
    const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-3/tasks/F-011.json', 'utf8')) as { task_id: string; projects: Array<{ tests: Array<{ file: string; level: string; all: boolean }> }> };
    expect(local.task_id).toBe('F-011');
    expect(local.projects[0]?.tests).toEqual([{ file: 'test/modules/p09/f03/t011.test.ts', all: true, level: 'unit' }]);
    expect(allScenarios.every(scenario => scenario.live && scenario.status === 'not_run')).toBe(true);
  });
});
