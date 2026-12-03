import { describe, expect, it, vi } from 'vitest';
import { createWorkScheduler } from '../../../../packages/core/src/application/work-scheduler.ts';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { createRuntimeSettlementService } from '../../../../packages/core/src/application/runtime-settlement.ts';
import type { AttemptRecord } from '../../../../packages/core/src/ports/attempt-store.ts';
import type { TaskDagView } from '../../../../packages/core/src/ports/task-dag.ts';
import { validateAttemptNotification } from '../../../../packages/core/src/ports/attempt-lifecycle.ts';
import { createBatchFinalizationRuntime } from '../../../../packages/core/src/application/batch-finalization-runtime.ts';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { evaluateFeatureDag } from '../../../../packages/core/src/ports/feature-dag.ts';
import { deriveFeatureDispatchResourceSet } from '../../../../packages/core/src/ports/feature-resources.ts';
import { createIntegrationExecutionPlan, computeCoveredInputDigest } from '../../../../packages/core/src/ports/integration-execution-plan.ts';
import type { IntegrationExecutionPlanInput } from '../../../../packages/core/src/ports/integration-execution-plan.ts';
import type { RunRecord, ExecutionBatchRecord } from '../../../../packages/core/src/ports/execution-store.ts';
import type { SchedulerStore, WorkSchedulerOptions } from '../../../../packages/core/src/ports/work-scheduler.ts';
import type { TaskClaimReceipt } from '../../../../packages/core/src/ports/task-claim.ts';
import type { HarnessCapabilities, HarnessPreparedExecution } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { RuntimeExecutionRequest, RuntimeExecutionResult } from '../../../../packages/core/src/ports/runtime-execution.ts';

const NOW = 1_900_000_000_000;
const digest = (s: string) => s.repeat(64);
const sha = (s: string) => s.repeat(40);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function run(id: string): RunRecord {
  return { id, featureId: id, projectId: 'project', batchId: 'batch', purpose: 'execute',
    revision: 1, createdAtUtcMs: NOW, updatedAtUtcMs: NOW, labels: [], inputSnapshot: {}, configSnapshot: {},
    status: 'queued', scopeDigest: digest('a'), workKey: id, dispatchOrdinal: 1, maxAttemptsPerRun: 1,
    runTimeLimitMs: 60_000, attemptsCreated: 0, reason: null, startedAtUtcMs: null, endedAtUtcMs: null,
    pauseRequestedAtUtcMs: null };
}
function schedulerFixture(ids = ['a'], extra: Partial<WorkSchedulerOptions> = {}) {
  const runs = ids.map(run);
  const reasons = vi.fn();
  const prepare = vi.fn(async ({ candidate, taskId }: Parameters<NonNullable<WorkSchedulerOptions['prepareClaim']>>[0]) =>
    ({ projectId: candidate.run.projectId, runId: candidate.run.id, taskId }));
  const claim = vi.fn((_input: unknown) => ({ replayed: false, receipt: { attempt: { id: 'attempt' } } as TaskClaimReceipt }));
  const consume = vi.fn(async () => {});
  const store: SchedulerStore = {
    listActiveRuns: () => ({ runs: runs.map(r => ({ projectId: r.projectId, runId: r.id })), hasMore: false }),
    listBatchCandidates: () => ({ candidates: [], hasMore: false, nextCursor: null }),
    readRun: (_project, id) => runs.find(r => r.id === id)!,
    recordRunReason: reasons, isFinalVerificationHandoffClaimed: () => false, recordFinalVerificationHandoff: () => true,
  };
  const options: WorkSchedulerOptions = { store,
    dag: { evaluate: (projectId, runId) => ({ projectId: String(projectId), runId: String(runId),
      featureId: String(runId), reason: 'ready', diagnostic: null, readyTaskIds: ['first', 'second'], tasks: [], handoff: null }) },
    prepareClaim: prepare, claims: { claimTask: claim }, consumeClaim: consume, ...extra };
  return { scheduler: createWorkScheduler(options), options, prepare, claim, consume, reasons, runs };
}

// No SQLite, real Git, Host or model here. F-013 retains the real A/B/C barrier scenarios.
describe('mixed Feature dispatch through the existing Controller', () => {
  it('does not prepare a new execution after quiesce while integration is pending', async () => {
    const entered = deferred(), release = deferred();
    const beforeRun = vi.fn(async () => { entered.resolve(); await release.promise; });
    const f = schedulerFixture(['a', 'b', 'c'], { beforeRun });
    const scan = f.scheduler.scan();
    await entered.promise;
    const closing = f.scheduler.close();
    release.resolve();
    await scan;
    await closing;
    expect(beforeRun).toHaveBeenCalledTimes(1);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
  });

  it.each([undefined, 2])('uses approved capacity %s and claims only the first ready Task per Feature', async capacity => {
    let active = 0, maximum = 0;
    const f = schedulerFixture(['a', 'b', 'c'], {
      ...(capacity === undefined ? {} : { featureConcurrency: () => capacity }),
      prepareClaim: async ({ candidate, taskId }) => {
        active++; maximum = Math.max(maximum, active);
        await Promise.resolve();
        active--;
        return { projectId: candidate.run.projectId, runId: candidate.run.id, taskId };
      },
    });
    try {
      expect((await f.scheduler.scan()).runs.filter(r => r.claimed)).toHaveLength(3);
      expect(maximum).toBe(capacity ?? 1);
      expect(f.claim.mock.calls).toHaveLength(3);
      expect(f.claim.mock.calls.map(([input]) => input)).toEqual(['a', 'b', 'c'].map(runId =>
        ({ projectId: 'project', runId, taskId: 'first' })));
      expect(f.consume.mock.calls).toHaveLength(3);
    } finally { await f.scheduler.close(); }
  });

  it('coalesces scans and wakes and does not consume a replayed claim', async () => {
    const release = deferred(), entered = deferred();
    const f = schedulerFixture(['a'], { beforeRun: async () => { entered.resolve(); await release.promise; } });
    f.claim.mockReturnValue({ replayed: true, receipt: { attempt: { id: 'historical' } } as TaskClaimReceipt });
    const first = f.scheduler.scan();
    await entered.promise;
    expect(f.scheduler.scan()).toBe(first);
    f.scheduler.wake('project', 'a'); f.scheduler.wake('project', 'a');
    release.resolve();
    await first;
    await f.scheduler.close();
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.claim.mock.results.every(r => r.value.replayed)).toBe(true);
  });

  it('does not start Runtime when atomic resource admission rejects the claim', async () => {
    const f = schedulerFixture();
    f.claim.mockImplementation(() => { throw { reason: 'resource_busy' }; });
    try {
      expect((await f.scheduler.scan()).runs[0]).toMatchObject({ claimed: false, diagnostic: 'resource_busy' });
      expect(f.consume).not.toHaveBeenCalled();
    } finally { await f.scheduler.close(); }
  });

  it.each(['merge_conflict', 'combined_verification_failed', 'input_sha_drift', 'owner_fenced'])(
    'retains an integration rejection %s without claiming or invoking repair', async reason => {
      const repair = vi.fn();
      const f = schedulerFixture(['c'], { beforeRun: async () => { throw { reason }; }, gitAgentRepair: { consume: repair } });
      try {
        expect((await f.scheduler.scan()).runs[0]).toMatchObject({ reason: 'scheduler_exception', diagnostic: reason, claimed: false });
        expect(f.prepare).not.toHaveBeenCalled(); expect(f.claim).not.toHaveBeenCalled();
        expect(f.consume).not.toHaveBeenCalled(); expect(repair).not.toHaveBeenCalled();
      } finally { await f.scheduler.close(); }
    });
});

function request(runtime: string, featureId: string): RuntimeExecutionRequest {
  const ref = (purpose: string) => ({ projectId: 'project', artifactId: `${featureId}-${purpose}`, kind: 'execution-input',
    purpose, version: 1, contentHash: digest('a'), sizeBytes: 1, locator: `${featureId}/${purpose}`,
    mediaType: 'application/json', origin: { kind: 'artifact' as const } });
  return { schemaVersion: 1, projectId: 'project', featureId, sessionId: `${featureId}-session`, executionVersion: 1,
    owner: { principalId: `${featureId}-owner`, hostInstanceId: 'host' }, invocationId: `${featureId}-invocation`,
    identity: { purpose: 'work', runId: featureId, taskId: `${featureId}-task`, attemptId: `${featureId}-attempt` },
    strategy: { runtime, provider: 'provider', model: `${runtime}-model` }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: featureId, relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } };
}

it.each([1, 2])('routes mixed Runtime requests through the same result and stop contract at capacity %s', async capacity => {
  const ids = ['pi', 'codex', 'claude-cli'];
  const configuration = createStaticRuntimeCapabilityCatalog(ids.map(runtimeId => ({ runtimeId,
    providers: [{ providerId: 'provider', models: [`${runtimeId}-model`] }] })));
  const starts: RuntimeExecutionRequest[] = [];
  const sends: string[] = [];
  const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported',
    usage: 'unverified', permissions: {}, isolation: { trusted_project: 'supported' },
    recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
  const stopped = { schemaVersion: 1 as const, confirmed: true, checkedAtUtc: new Date(NOW).toISOString(), detail: null };
  const result: RuntimeExecutionResult = { schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0,
    signal: null, durationMs: 1, usage: null, lastEventSequence: 0 };
  const registry = createStaticRuntimeRegistry(ids.map(runtimeId => ({
    descriptor: { schemaVersion: 1, runtimeId, contractVersion: 2, adapterVersion: 'test',
      providers: [{ providerId: 'provider', models: [`${runtimeId}-model`] }], permissionGrants: [], isolationModes: ['trusted_project'] },
    capabilities,
    adapter: {
      async prepare(input: RuntimeExecutionRequest) { return { request: input, capabilities }; },
      async start(prepared: HarnessPreparedExecution) {
        starts.push(prepared.request);
        let resolveResult!: (value: RuntimeExecutionResult) => void;
        const completion = new Promise<RuntimeExecutionResult>(resolve => { resolveResult = resolve; });
        return { events: { async *[Symbol.asyncIterator]() {} }, result: completion,
          stopped: Promise.resolve(stopped), stop: async () => stopped, usage: async () => null,
          send: async () => { sends.push(prepared.request.invocationId); resolveResult(result); return { accepted: true, reason: null }; },
          cancel: async () => ({ accepted: false, reason: 'already_stopped' }) };
      },
    },
  })), configuration);
  const runtime = createRuntimeExecutionService({ registry, configuration });
  const deliveries: { featureId: string; terminal: string; stopped: boolean }[] = [];
  const f = schedulerFixture(['a', 'b', 'c'], { featureConcurrency: () => capacity,
    consumeClaim: async (_receipt, { candidate }) => {
      const index = ['a', 'b', 'c'].indexOf(candidate.run.featureId);
      const selected = request(ids[index]!, candidate.run.featureId);
      const input = { ...selected, strategy: { ...selected.strategy } };
      const session = await runtime.start(input);
      input.strategy.model = 'later-setting';
      const [outcome, stopped] = await Promise.all([session.result, session.stopped]);
      deliveries.push({ featureId: input.featureId, terminal: outcome.terminal, stopped: stopped.confirmed });
    } });
  try {
    await f.scheduler.scan();
    expect(starts.map(r => r.strategy.runtime)).toEqual(ids);
    expect(starts.map(r => r.strategy.model)).toEqual(ids.map(id => `${id}-model`));
    expect(sends).toEqual(['a-invocation', 'b-invocation', 'c-invocation']);
    expect(new Set(starts.map(r => r.cwd.root)).size).toBe(3);
    expect(new Set(starts.map(r => r.owner.principalId)).size).toBe(3);
    expect(deliveries).toEqual(['a', 'b', 'c'].map(featureId => ({ featureId, terminal: 'completed', stopped: true })));
    expect(() => runtime.prepare(request('missing', 'd'))).toThrow();
    expect(starts).toHaveLength(3);
  } finally { await f.scheduler.close(); }
});

it.each(['pi', 'codex', 'claude-cli'])('keeps a late %s owner result on the original fence without publishing new delivery evidence', async runtime => {
  const input = request(runtime, 'a');
  const publishArtifact = vi.fn(async () => { throw new Error('stale result must not publish'); });
  const apply = vi.fn((raw: unknown) => {
    const notification = validateAttemptNotification(raw);
    return { disposition: 'ignored' as const, attemptId: notification.attemptId, status: null,
      reason: 'owner_fenced', waitingFor: null, runtimeCompleted: false, resultSaved: false,
      stopConfirmed: false, eventId: null };
  });
  // Only the consumed read fields are supplied by these port substitutes.
  const current = { owner: 'new-owner', hostInstanceId: 'host', executionVersion: 2,
    taskId: 'a-task', runId: 'a', invocationId: 'new-invocation', status: 'executing',
    inputSnapshot: {}, diagnosticRef: 'old-diagnostic' } as AttemptRecord;
  const settlement = createRuntimeSettlementService({
    lifecycle: { apply, submitVerification: () => { throw new Error('no verification for late owner'); } },
    publisher: { publishArtifact }, attempts: { getAttempt: () => current },
    dag: { readTaskDagView: () => ({ facts: [{ taskId: 'a-task', executionVersion: 2 }] } as unknown as TaskDagView) },
  });
  expect(await settlement.settle({ request: input, recording: null,
    result: { status: 'fulfilled', value: { schemaVersion: 1, terminal: 'completed', reason: null,
      exitCode: 0, signal: null, durationMs: 1, usage: null, lastEventSequence: 0 } },
    stopped: { status: 'fulfilled', value: { schemaVersion: 1, confirmed: true, checkedAtUtc: new Date(NOW).toISOString(), detail: null } },
  })).toMatchObject({ disposition: 'ignored', resultSaved: false, stopConfirmed: false });
  expect(publishArtifact).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ owner: 'a-owner', executionVersion: 1,
    evidenceRef: 'old-diagnostic', runtime: expect.objectContaining({ invocationId: 'a-invocation' }) }));
  expect(current).toMatchObject({ owner: 'new-owner', executionVersion: 2, status: 'executing' });
});

function planInput(): IntegrationExecutionPlanInput {
  const approvedInputs = ['a', 'b'].map(s => ({ inputId: `input-${s}`, digest: digest(s) }));
  return { projectId: 'project', phaseId: 'phase', batchId: 'batch', runId: 'c', successorFeatureId: 'c',
    target: { baseCommit: sha('0'), repoIdentity: 'repo', canonicalPath: '/repo', gitCommonDir: '/repo/.git' },
    approvedInputs, mergeOrder: ['a', 'b'], verificationScope: ['combined'], integrationResult: null,
    predecessors: ['b', 'a'].map(s => ({ projectId: 'project', phaseId: 'phase', batchId: 'batch', runId: 'c',
      featureId: s, dependencyPassed: true, coveredInputIds: [`input-${s}`],
      delivery: { commitSha: sha(s), repoIdentity: 'repo', evidenceId: `delivery-${s}`, evidenceDigest: digest(s),
        inputDigest: computeCoveredInputDigest(approvedInputs.filter(i => i.inputId === `input-${s}`)) } })) };
}

it('preserves fixed merge order and SHA binding and requires combined evidence', () => {
  const input = planInput(), plan = createIntegrationExecutionPlan(input);
  expect(plan.status).toBe('dependency_passed');
  expect(plan.predecessors.map(p => p.delivery!.commitSha)).toEqual([sha('a'), sha('b')]);
  expect(createIntegrationExecutionPlan({ ...input, predecessors: [...input.predecessors].reverse() })).toEqual(plan);
  const changed = { ...structuredClone(input), predecessors: input.predecessors.map(p => p.featureId === 'a' ? { ...p, delivery: { ...p.delivery!, commitSha: sha('c') } } : p) };
  expect(createIntegrationExecutionPlan(changed).inputDigest).not.toBe(plan.inputDigest);
  const result = { commitSha: sha('c'), treeSha: sha('d'), inputDigest: plan.inputDigest,
    verificationEvidence: { evidenceId: 'combined-result', evidenceDigest: digest('e') } };
  expect(createIntegrationExecutionPlan({ ...input, integrationResult: result }).status).toBe('integration_passed');
  expect(() => createIntegrationExecutionPlan({ ...input, integrationResult: { ...result, verificationEvidence: null } })).toThrow();
  expect(() => createIntegrationExecutionPlan({ ...changed, integrationResult: result })).toThrow();
});

it.each(['pending', 'blocked', 'stale', 'drift', 'passed'] as const)(
  'only releases C after business predecessors and combined integration are passed (%s)', async status => {
    const graph = () => evaluateFeatureDag({ projectId: 'project', phaseId: 'phase',
      features: ['a', 'b', 'c'].map(id => ({ id, projectId: 'project', phaseId: 'phase', status: id === 'c' ? 'approved' : 'completed' })),
      existingEdges: ['a', 'b'].map(dependsOnId => ({ featureId: 'c', dependsOnId,
        integrationEvidence: { integrationId: 'combined', commitSha: sha('c'), status } })) });
    const batch = { phaseId: 'phase', configSnapshot: {} } as ExecutionBatchRecord;
    const f = schedulerFixture(['c'], { featureDag: { evaluate: graph } });
    const scheduler = createWorkScheduler({ ...f.options, store: { ...f.options.store, readBatch: () => batch } });
    try {
      await scheduler.scan();
      expect(f.consume).toHaveBeenCalledTimes(status === 'passed' ? 1 : 0);
      expect(graph().features.filter(p => p.id !== 'c').every(p => p.status === 'completed')).toBe(true);
    } finally { await scheduler.close(); await f.scheduler.close(); }
  });

it('uses Feature worktree resources and rejects resources outside the fixed Batch', () => {
  const resources = (featureId: string) => deriveFeatureDispatchResourceSet({ projectId: 'project', featureId, purpose: 'code',
    batch: { scopeSnapshot: { featureIds: ['a', 'b'] }, configSnapshot: { resources: [{ kind: 'contract', key: 'contract:public-api' }] } } });
  const a = resources('a'), b = resources('b');
  expect(a.resources.some(r => r.key.endsWith('worktree:a'))).toBe(true);
  expect(b.resources.some(r => r.key.endsWith('worktree:b'))).toBe(true);
  expect(a.resources.filter(r => r.kind === 'contract')).toEqual(b.resources.filter(r => r.kind === 'contract'));
  expect(() => resources('c')).toThrow();
  expect(a.resources.some(r => r.kind.includes('git'))).toBe(false);
});

it('keeps leaf delivery on existing Batch finalization and coalesces duplicate scans', async () => {
  const release = deferred(), entered = deferred();
  const submit = vi.fn(async () => { entered.resolve(); await release.promise; });
  const runtime = createBatchFinalizationRuntime({ list: () => [{ projectId: 'project', batchId: 'batch' }], submit });
  const first = runtime.scan();
  await entered.promise;
  expect(runtime.scan()).toBe(first);
  release.resolve(); await first;
  expect(submit).toHaveBeenCalledExactlyOnceWith('project', 'batch');
  runtime.close();
});
