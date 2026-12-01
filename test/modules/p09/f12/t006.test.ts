import { createHash } from 'node:crypto';
import { evaluateResumeBudget } from '../../../../packages/core/src/application/execution-resume.ts';
import type { ExecutionBatchRecord, RunRecord } from '../../../../packages/core/src/ports/execution-store.ts';
import { createWorkStartupRecovery } from '../../../../packages/core/src/application/work-startup-recovery.ts';
import type { WorkStartupRecoveryOptions, WorkStartupRecoveryTarget } from '../../../../packages/core/src/ports/work-startup-recovery.ts';
import { createRuntimeSettlementService } from '../../../../packages/core/src/application/runtime-settlement.ts';
import { createWorkEvidenceRecorder } from '../../../../packages/core/src/application/work-evidence-recorder.ts';
import type { WorkSessionStore } from '../../../../packages/core/src/ports/work-session.ts';
import { piRequest } from '../../../helpers/p04-1/pi-adapter-fixture.ts';
import type { TaskDagStore } from '../../../../packages/core/src/ports/task-dag.ts';
import { normalizeUsageObservations, aggregateUsage } from '../../../../packages/core/src/application/usage-normalization.ts';
import type { UsageDiagnosticIdentity } from '../../../../packages/core/src/ports/usage-diagnostics.ts';
import { describe, expect, it, vi } from 'vitest';
import { createWorkRecoveryContinuationService } from '../../../../packages/core/src/application/work-recovery-continuation.ts';
import { stableStringify } from '../../../../packages/core/src/ports/feature-plan.ts';
import type {
  WorkRecoveryContinuationRequest,
} from '../../../../packages/core/src/ports/work-recovery-continuation.ts';
import type { AttemptRecord, WorkspaceLeaseRecord } from '../../../../packages/core/src/ports/attempt-store.ts';
import type { ArtifactRecord } from '../../../../packages/core/src/ports/artifact-store.ts';
import type { ExecutionInputRef } from '../../../../packages/core/src/ports/execution-input.ts';
import type { RuntimeRecoveryCapabilities, RuntimeRecoveryReference } from '../../../../packages/core/src/ports/runtime-recovery.ts';

const projectId = 'proj-1';
const featureId = 'feat-1';
const taskId = 'task-1';
const runId = 'run-1';
const archiveBody = '{"native":"synthetic history"}';
const archiveHash = sha256(archiveBody);
const codeDigest = 'c'.repeat(64);
const headCommit = 'b'.repeat(40);
const nowMs = 1_950_000_000_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface Harness {
  readonly service: ReturnType<typeof createWorkRecoveryContinuationService>;
  readonly serviceWith: (descriptor: RuntimeRecoveryCapabilities) => ReturnType<typeof createWorkRecoveryContinuationService>;
  readonly store: MemoryArtifacts;
  readonly current: ExecutionInputRef;
  readonly candidate: AttemptRecord;
  readonly source: RuntimeRecoveryReference;
  readonly reconciliation: ExecutionInputRef;
  readonly publishCount: () => number;
  readonly request: (overrides?: Record<string, unknown>) => WorkRecoveryContinuationRequest;
  readonly setAttempts: (attempts: readonly AttemptRecord[]) => void;
  readonly setLeases: (leases: readonly WorkspaceLeaseRecord[]) => void;
  readonly setCurrentBody: (body: Record<string, unknown>) => void;
  readonly setReconciliationBody: (body: Record<string, unknown>) => void;
  readonly snapshotBody: (overrides?: Record<string, unknown>) => Record<string, unknown>;
}

class MemoryArtifacts {
  readonly records = new Map<string, ArtifactRecord>();
  readonly contents = new Map<string, Buffer>();
  private next = 1;

  add(kind: string, body: string, locator: string, purpose = kind): ExecutionInputRef {
    const content = Buffer.from(body, 'utf8');
    const id = `artifact-${this.next++}`;
    const record: ArtifactRecord = {
      id, projectId, kind, mediaType: 'application/json', status: 'ready',
      expectedHash: sha256(body), contentHash: sha256(body), sizeBytes: content.byteLength,
      locator, version: 1, failureReason: null, revision: 1,
      createdAtUtcMs: 1, updatedAtUtcMs: 1,
    };
    this.records.set(id, record);
    this.contents.set(id, content);
    return {
      projectId, artifactId: id, kind, purpose,
      version: 1, contentHash: sha256(body), sizeBytes: content.byteLength,
      locator, mediaType: 'application/json', origin: { kind: 'artifact' },
    };
  }

  async getArtifact(requestedProjectId: string, artifactId: string): Promise<ArtifactRecord> {
    const record = this.records.get(artifactId);
    if (record === undefined || record.projectId !== requestedProjectId) throw new Error('artifact_not_found');
    return record;
  }

  async readVerifiedContent(requestedProjectId: string, artifactId: string) {
    const record = await this.getArtifact(requestedProjectId, artifactId);
    const content = this.contents.get(artifactId)!;
    return {
      projectId: requestedProjectId, artifactId, contentHash: sha256(content.toString('utf8')),
      sizeBytes: content.byteLength, locator: record.locator,
      relativePath: record.locator, content: new Uint8Array(content),
    };
  }

  corrupt(artifactId: string, body: string): void {
    this.contents.set(artifactId, Buffer.from(body, 'utf8'));
  }

  replace(ref: ExecutionInputRef, body: string): void {
    const content = Buffer.from(body, 'utf8');
    const previous = this.records.get(ref.artifactId)!;
    this.records.set(ref.artifactId, {
      ...previous, contentHash: sha256(body), sizeBytes: content.byteLength, expectedHash: sha256(body),
    });
    this.contents.set(ref.artifactId, content);
  }
}

function baseSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 3,
    projectId,
    featureId,
    taskId,
    task: {
      title: 'same task',
      description: 'resume this task',
      acceptance: { criteria: ['criterion one', 'criterion two'] },
      requirementsRefs: [{ artifactId: 'req-1', contentHash: sha256('req-1') }],
      dependencies: [{ taskId: 'task-0', evidenceRefs: [{ artifactId: 'dep-1' }] }],
      executionConfig: {
        schemaVersion: 2, runtime: 'fake', provider: 'provider-a', model: 'model-a',
        maxCodeAttempts: 3, workTimeoutMs: 60_000,
      },
      configSource: 'project_default',
      configSourceKey: 'default',
    },
    meta: { labels: [] },
    checkPolicy: { digest: sha256('check-policy') },
    permissions: { grants: ['repo.read', 'repo.write'] },
    requiredInputs: [],
    historyIndex: null,
    rework: null,
    ...overrides,
  };
}

function candidateSnapshot(body = baseSnapshot()): Record<string, unknown> {
  return body;
}

function makeHarness(): Harness {
  const store = new MemoryArtifacts();
  const currentBody = JSON.parse(stableStringify(baseSnapshot())) as Record<string, unknown>;
  (currentBody.task as Record<string, unknown>).executionConfig = {
    schemaVersion: 2, runtime: 'fake', provider: 'provider-a', model: 'model-a', maxCodeAttempts: 3, workTimeoutMs: 60_000,
  };
  (currentBody as { requiredInputs: unknown[] }).requiredInputs = [{
    projectId, artifactId: 'spec-artifact', kind: 'execution-input', purpose: 'spec',
    version: 1, contentHash: sha256('spec'), sizeBytes: 4, locator: 'inputs/spec',
    mediaType: 'text/plain', origin: { kind: 'artifact' },
  }];
  let current = store.add('execution-snapshot', stableStringify(currentBody),
    'inputs/task-1/snapshot', 'snapshot');
  const archive = store.add('native-archive', archiveBody, 'native/archive.json');
  let reconciliation = store.add('work-recovery-reconciliation',
    stableStringify(reconciliationBody(archive)), 'recovery/reconciliation.json');
  const candidateBody = JSON.parse(stableStringify(currentBody)) as Record<string, unknown>;
  const candidateSnapshotRef = store.add('execution-snapshot', stableStringify(candidateBody), 'inputs/task-1/snapshot-old');
  const candidate: AttemptRecord = {
    id: 'attempt-old', createdAtUtcMs: 1, updatedAtUtcMs: 2, revision: 1,
    projectId, featureId, runId, taskId, number: 1,
    owner: 'owner-1', hostInstanceId: 'host-1', executionVersion: 1, leaseUntilUtcMs: 10,
    status: 'interrupted', executionStage: 'runtime',
    inputSnapshot: {
      projectId, featureId, taskId, schemaVersion: 3,
      group: {
        snapshot: { artifactId: candidateSnapshotRef.artifactId, version: 1,
          contentHash: candidateSnapshotRef.contentHash, sizeBytes: candidateSnapshotRef.sizeBytes,
          locator: candidateSnapshotRef.locator, mediaType: candidateSnapshotRef.mediaType },
        manifest: { artifactId: 'ignored-manifest', version: 1, contentHash: '0'.repeat(64), sizeBytes: 1,
          locator: 'ignored', mediaType: 'application/json' },
        prompt: { artifactId: 'ignored-prompt', version: 1, contentHash: '0'.repeat(64), sizeBytes: 1,
          locator: 'ignored', mediaType: 'text/plain' },
      },
      requiredInputs: [],
      digests: { snapshotDigest: candidateSnapshotRef.contentHash, manifestDigest: '1'.repeat(64),
        promptDigest: '2'.repeat(64), strategyCopyDigest: '3'.repeat(64), permissionsDigest: '4'.repeat(64) },
      approval: { planDigest: '5'.repeat(64), checkPolicyDigest: '6'.repeat(64), decisionId: null, featureRevision: 1 },
      taskRevision: 1, promptBytes: 10, tokenEstimate: { value: 3, kind: 'estimation', method: 'utf8-bytes/4' },
      preparedAtUtcMs: 1,
    },
    inputDigest: candidateSnapshotRef.contentHash, inputRef: candidateSnapshotRef.artifactId,
    sessionId: 'session-old', invocationId: 'invocation-old', codeRef: 'code-artifact',
    errorKind: 'runtime_error', diagnosticRef: 'diagnostic-artifact',
    startedAtUtcMs: 1, endedAtUtcMs: 100, durationMs: 99, exitCode: null, usageSummary: null,
  };
  let attempts: readonly AttemptRecord[] = [candidate];
  let leases: readonly WorkspaceLeaseRecord[] = [];
  let publishCount = 0;
  const publishImpl = async (input: unknown) => {
    publishCount += 1;
    const value = input as { projectId: string; kind: string; mediaType: string; expectedHash: string;
      locator: string; content: readonly Uint8Array[] };
    const body = Buffer.concat(value.content.map((part) => Buffer.from(part))).toString('utf8');
    const ref = store.add(value.kind, body, value.locator);
    return { artifact: store.records.get(ref.artifactId)!, finalRelativePath: ref.locator };
  };
  const serviceWith = (descriptor: RuntimeRecoveryCapabilities) => createWorkRecoveryContinuationService({
    attempts: {
      listTaskAttempts: () => attempts,
      listWorkspaceLeases: () => leases,
    },
    artifacts: store,
    verifier: store,
    publisher: { publishArtifact: publishImpl },
    recoveryCatalog: {
      resolve: (runtimeId) => runtimeId === 'fake' ? descriptor : undefined,
    },
    nowMs: () => nowMs,
  });
  const service = serviceWith(capabilities('verified'));
  const source: RuntimeRecoveryReference = {
    schemaVersion: 1, purpose: 'work', kind: 'conversation',
    sourceProjectId: projectId, sourceSessionId: 'session-old',
    sourceTaskId: taskId, sourceAttemptId: 'attempt-old',
    runtime: 'fake', provider: 'provider-a', model: 'model-a',
    providerSessionId: 'native-session-1', nativeArchiveRef: archive.artifactId,
    nativeFormat: 'synthetic-json', nativeFormatVersion: '1', sourceDigest: archiveHash,
  };
  return {
    service, serviceWith, store, current, candidate, source, reconciliation,
    publishCount: () => publishCount,
    request(overrides = {}) {
      return {
        schemaVersion: 1, projectId, featureId, taskId,
        next: {
          attemptId: 'attempt-new', sessionId: 'session-new',
          invocationId: 'invocation-new', executionVersion: 2,
        },
        selection: { mode: 'auto', kind: 'conversation', source: structuredClone(source) },
        strategy: { runtime: 'fake', provider: 'provider-a', model: 'model-a' },
        taskRevision: 1,
        currentInputSnapshot: current,
        reconciliationEvidence: reconciliation,
        workspace: {
          workspaceId: 'ws-1', repositoryIdentity: 'repo-1', branch: 'main',
          headCommit, codeDigest,
        },
        ...overrides,
      } as WorkRecoveryContinuationRequest;
    },
    setAttempts(value) { attempts = value; },
    setLeases(value) { leases = value; },
    setCurrentBody(body) {
      current = store.add('execution-snapshot', stableStringify(body),
        'inputs/task-1/snapshot', 'snapshot');
    },
    setReconciliationBody(body) {
      reconciliation = store.add('work-recovery-reconciliation', stableStringify(body),
        'recovery/reconciliation.json');
    },
    snapshotBody: baseSnapshot,
  };
}

function reconciliationBody(archive: ExecutionInputRef, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, kind: 'work-recovery-reconciliation',
    projectId, featureId, runId, taskId, attemptId: 'attempt-old',
    owner: 'owner-1', hostInstanceId: 'host-1', executionVersion: 1,
    status: 'reconciled', gaps: [], startupGaps: [],
    workspace: {
      id: 'ws-1', status: 'retained', canonicalPath: '/workspace', repoIdentity: 'repo-1',
      branch: 'main', baseCommit: 'a'.repeat(40), headCommit, codeDigest,
      registrationDigest: 'd'.repeat(64), trackedCount: 1, untrackedCount: 0, ignoredCount: 0,
      retainedTrackedCount: 1, retainedUntrackedCount: 0, locks: [],
    },
    recording: { sessionId: 'session-old', status: 'stopped', watermark: 7, gaps: [], artifactsChecked: 3 },
    native: {
      sessionStorageKind: 'json', sessionFormatVersion: '1',
      sourceArchiveRef: archive.artifactId, sourceDigest: archiveHash,
      sourceVerified: true, singleWriter: 'confirmed_stopped', opened: false,
    },
    gitOperations: [], taskPassed: false, newAttemptCreated: false, observedAtUtcMs: 1,
    ...overrides,
  };
}

function capabilities(status: 'verified' | 'unsupported' = 'verified'): RuntimeRecoveryCapabilities {
  const evidence = status === 'verified'
    ? { status, evidenceRef: 'capability-evidence', limits: [] }
    : { status, limits: [] };
  return {
    schemaVersion: 1, runtimeId: 'fake', adapterVersion: '1.0.0', sdkVersion: null,
    nativeFormats: [{ format: 'synthetic-json', versions: ['1'] }], limits: [],
    capabilities: {
      nativeHistory: evidence, conversationResume: evidence, executionRecovery: evidence,
      modelSwitchOnResume: evidence, nativeFork: evidence,
    },
  };
}


// In-memory source/state views only. Real Host/Git/SQLite recovery remains F-015 Phase coverage.
describe('F-006 Harness recovery source and history', () => {
  it.each(['auto', 'required'] as const)('selects verified same-task native recovery for %s with distinct Core identities', async mode => {
    const h = makeHarness(); const before = structuredClone(h.candidate);
    const result = await h.service.plan(h.request({ selection: { mode, kind: 'conversation', source: h.source } }));
    expect(result.record.decision).toEqual({ mode: 'resume', kind: 'conversation', reasons: [] });
    expect(result.record).toMatchObject({ nextAttemptId: 'attempt-new', sourceAttemptId: 'attempt-old', sourceSessionId: 'session-old',
      source: { providerSessionId: 'native-session-1' }, handoff: { previousStatus: 'interrupted', previousErrorKind: 'runtime_error' } });
    expect(h.candidate).toEqual(before);
    expect(result.evidenceRef.artifactId).not.toBe(h.current.artifactId);
    expect(JSON.parse(h.store.contents.get(result.evidenceRef.artifactId)!.toString())).toEqual(result.record);
  });
  it('records auto downgrade reasons and refuses required when native capabilities are unsupported', async () => {
    const h = makeHarness(); const service = h.serviceWith(capabilities('unsupported'));
    expect((await service.plan(h.request())).record.decision).toMatchObject({ mode: 'new', reasons: expect.arrayContaining(['nativeFork:unsupported']) });
    await expect(service.plan(h.request({ selection: { mode: 'required', kind: 'conversation', source: h.source } })))
      .rejects.toMatchObject({ reason: 'capability_unsupported' });
    expect(h.publishCount()).toBe(1);
  });
  it('explicit new preserves the failed source handoff without opening native history', async () => {
    const h = makeHarness(); const before = structuredClone([...h.store.contents]);
    const result = await h.service.plan(h.request({ selection: { mode: 'new' } }));
    expect(result.record.decision).toEqual({ mode: 'new', reasons: ['explicit_new'] });
    expect(result.record.handoff).toMatchObject({ previousAttemptId: 'attempt-old', previousDiagnosticRef: 'diagnostic-artifact' });
    for (const [id, bytes] of before) expect(h.store.contents.get(id)).toEqual(Buffer.from(bytes));
  });
  it('does not default to cross-Runtime native continuation', async () => {
    const h = makeHarness();
    await expect(h.service.plan(h.request({ selection: { mode: 'auto', kind: 'conversation', source: { ...h.source, runtime: 'other' } } })))
      .rejects.toBeDefined();
    expect(h.publishCount()).toBe(0);
  });
  it.each(['owner', 'hostInstanceId', 'executionVersion', 'runId'] as const)('rejects reconciliation from a different %s', async field => {
    const h = makeHarness(); const body = reconciliationBody({ artifactId: h.source.nativeArchiveRef } as ExecutionInputRef);
    h.setReconciliationBody({ ...body, [field]: field === 'executionVersion' ? 99 : 'different' });
    await expect(h.service.plan(h.request())).rejects.toMatchObject({ reason: 'reconciliation_unsafe' });
    expect(h.publishCount()).toBe(0);
  });
  it('rejects a recording Session unrelated to the source Attempt', async () => {
    const h = makeHarness(); const body = reconciliationBody({ artifactId: h.source.nativeArchiveRef } as ExecutionInputRef);
    h.setReconciliationBody({ ...body, recording: { ...body.recording, sessionId: 'another-session' } });
    await expect(h.service.plan(h.request())).rejects.toMatchObject({ reason: 'reconciliation_unsafe' });
    expect(h.publishCount()).toBe(0);
  });
  it.each(['auto', 'new', 'required'] as const)('rejects an active old writer even in %s mode', async mode => {
    const h = makeHarness(); h.setAttempts([{ ...h.candidate, status: 'executing' }]);
    await expect(h.service.plan(h.request({ selection: mode === 'new' ? { mode } : { mode, kind: 'conversation', source: h.source } })))
      .rejects.toMatchObject({ reason: 'previous_active' });
    expect(h.publishCount()).toBe(0);
  });
  it.each(['unknown-writer', 'open-tool', 'code-drift', 'passed-task', 'unknown-git'] as const)('refuses unsafe source facts: %s', async fault => {
    const h = makeHarness(); const body = reconciliationBody({ artifactId: h.source.nativeArchiveRef } as ExecutionInputRef);
    h.setReconciliationBody({ ...body, ...(fault === 'unknown-writer' ? { native: { ...body.native, singleWriter: 'unknown' } }
      : fault === 'open-tool' ? { recording: { ...body.recording, gaps: ['tool_not_closed'] } }
      : fault === 'code-drift' ? { workspace: { ...body.workspace, codeDigest: 'e'.repeat(64) } }
      : fault === 'passed-task' ? { taskPassed: true } : { gitOperations: [{ outcome: 'unknown' }] }) });
    await expect(h.service.plan(h.request())).rejects.toMatchObject({ reason: 'reconciliation_unsafe' });
    expect(h.publishCount()).toBe(0);
  });
  it('rejects corrupt native archive bytes', async () => {
    const h = makeHarness(); h.store.corrupt(h.source.nativeArchiveRef as string, 'corrupt');
    await expect(h.service.plan(h.request())).rejects.toMatchObject({ reason: 'source_invalid' });
    expect(h.publishCount()).toBe(0);
  });
  it('reads checkpoint bytes instead of trusting its ready index row', async () => {
    const h = makeHarness(); const checkpoint = h.store.add('native-checkpoint', '{"ok":true}', 'native/checkpoint');
    h.store.corrupt(checkpoint.artifactId, 'damaged');
    await expect(h.service.plan(h.request({ selection: { mode: 'required', kind: 'checkpoint',
      source: { ...h.source, kind: 'checkpoint', checkpointRef: checkpoint.artifactId } } })))
      .rejects.toMatchObject({ reason: 'source_invalid' });
    expect(h.publishCount()).toBe(0);
  });
  it('refuses to return a plan when authority changes while its immutable record is published', async () => {
    const h = makeHarness(); const add = h.store.add.bind(h.store);
    vi.spyOn(h.store, 'add').mockImplementation((kind, body, locator, purpose) => {
      const ref = add(kind, body, locator, purpose);
      if (kind === 'work-recovery-continuation') h.setAttempts([{ ...h.candidate, executionVersion: 2 }]);
      return ref;
    });
    await expect(h.service.plan(h.request())).rejects.toMatchObject({ reason: 'reconciliation_unsafe' });
    expect(h.publishCount()).toBe(1); // Immutable diagnostic remains; no executable plan is returned.
  });
  it.each(['active', 'new-attempt', 'lease'] as const)('rechecks %s after asynchronous source reads before publication', async race => {
    const h = makeHarness(); const original = h.store.readVerifiedContent.bind(h.store);
    vi.spyOn(h.store, 'readVerifiedContent').mockImplementation(async (project, id) => {
      const result = await original(project, id);
      if (id === h.source.nativeArchiveRef) {
        if (race === 'active') h.setAttempts([{ ...h.candidate, status: 'executing' }]);
        if (race === 'new-attempt') h.setAttempts([h.candidate, { ...h.candidate, id: 'concurrent', number: 2 }]);
        if (race === 'lease') h.setLeases([{ owner: h.candidate.id, state: 'quarantined' } as WorkspaceLeaseRecord]);
      }
      return result;
    });
    await expect(h.service.plan(h.request())).rejects.toBeDefined();
    expect(h.publishCount()).toBe(0);
  });
});

function stateView<T extends object>(fields: object): T {
  return new Proxy({} as T, { get: (_target, key) => {
    if (Object.hasOwn(fields, key)) return Reflect.get(fields, key);
    throw new Error('unexpected state view read: ' + String(key));
  } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
describe('F-006 startup admission and old writer isolation', () => {
  it.each([true, false])('fences first and stays blocked through stop and Git/recording reconciliation (stop=%s)', async confirmed => {
    const stop = deferred<{ confirmed: boolean }>();
    const reconcile = deferred<{ status: 'reconciled' | 'quarantined'; gaps: string[]; evidenceRef: null; alreadyReconciled: false }>();
    const order: string[] = [];
    const target: WorkStartupRecoveryTarget = { projectId, runId, attemptId: 'old', owner: 'owner', hostInstanceId: 'host',
      executionVersion: 1, executionStage: 'runtime', processIdentity: { launchId: 'launch', pid: 12, processGroupId: 12, startTime: 'birth' }, gaps: [] };
    const options: WorkStartupRecoveryOptions = { store: { fence: () => { order.push('fence'); return { targets: [target],
      limited: false, retained: true, reconcilable: [] }; }, readObservation: () => null,
      observed: () => {}, failed: () => { throw new Error('unexpected store failure'); } },
      process: { recoverStop: async () => { order.push('stop'); return stop.promise; } },
      publishEvidence: async () => 'evidence', reconcile: async evidence => {
        expect(evidence.stopConfirmed).toBe(confirmed); order.push('reconcile'); return reconcile.promise;
      } };
    const recovery = createWorkStartupRecovery(options); recovery.enter();
    const running = recovery.recover();
    expect(recovery.blocked()).toBe(true);
    await vi.waitFor(() => expect(order).toEqual(['fence', 'stop']));
    stop.resolve({ confirmed });
    await vi.waitFor(() => expect(order).toEqual(['fence', 'stop', 'reconcile']));
    expect(recovery.blocked()).toBe(true);
    reconcile.resolve({ status: confirmed ? 'reconciled' : 'quarantined', gaps: confirmed ? [] : ['stop_unconfirmed'], evidenceRef: null, alreadyReconciled: false });
    expect((await running).status).toBe(confirmed ? 'complete' : 'blocked');
    expect(recovery.blocked()).toBe(!confirmed);
  });
});

describe('F-006 late Runtime result and control receipt fencing', () => {
  it('refuses old event bodies before consuming the stream or advancing the new Session', async () => {
    const request = piRequest(); const readEvents = vi.fn(); const publish = vi.fn(); const progress = vi.fn();
    const fence = vi.fn(() => false); // Trusted state view reports this owner/version already revoked.
    const sessions = stateView<WorkSessionStore>({ getWorkSession: () => ({ attemptId: 'attempt-1', runtime: 'pi',
      status: 'started', recordingWatermark: null, revision: 1, adapterVersion: '1.0.0' }),
      checkWorkSessionFence: fence, applyWorkSessionProgress: progress });
    const recorder = createWorkEvidenceRecorder({ sessions, publisher: { publishArtifact: publish },
      verifier: { verifyArtifact: vi.fn() }, limits: { maxEventBodyBytes: 8192, chunkMaxEvents: 4,
        chunkMaxBytes: 262144, maxTotalEvents: 1000, maxTotalBytes: 4000000, reorderWindow: 1, tailWaitMs: 5 } });
    await expect(recorder.record({ request, eventIdentityPrefix: 'old.', handle: {
      events: { async *[Symbol.asyncIterator]() { readEvents(); yield { body: 'late-private-body' }; } },
      result: Promise.resolve({}), cancel: vi.fn(),
    } })).rejects.toMatchObject({ reason: 'stale_execution_identity' });
    expect(fence).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'attempt-1', executionVersion: 1,
      owner: request.owner.principalId, sessionId: request.sessionId }));
    expect(readEvents).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(progress).not.toHaveBeenCalled();
  });
  it.each(['owner', 'version', 'host', 'terminal'] as const)('sends %s stale completion only to the original diagnostic applicator', async stale => {
    const request = piRequest();
    const h = makeHarness();
    const old = { ...h.candidate, id: 'attempt-1', projectId: request.projectId, taskId: 'task-1', runId: 'run-1',
      owner: stale === 'owner' ? 'new-owner' : request.owner.principalId,
      hostInstanceId: stale === 'host' ? 'new-host' : request.owner.hostInstanceId,
      executionVersion: stale === 'version' ? 2 : 1, invocationId: request.invocationId,
      status: stale === 'terminal' ? 'interrupted' as const : 'executing' as const };
    const publish = vi.fn();
    const apply = vi.fn(() => ({ disposition: 'ignored' as const, attemptId: 'attempt-1', status: old.status,
      reason: 'stale_identity', waitingFor: null, runtimeCompleted: false, stopConfirmed: false, eventId: null, resultSaved: false }));
    const service = createRuntimeSettlementService({ attempts: { getAttempt: () => old },
      dag: stateView<TaskDagStore>({ readTaskDagView: () => ({ facts: [{ taskId: 'task-1', executionVersion: stale === 'version' ? 2 : 1 }] }) }),
      lifecycle: { apply, submitVerification: () => { throw new Error('stale completion must not verify'); } }, publisher: { publishArtifact: publish } });
    const before = structuredClone(old);
    const receipt = await service.settle({ request, result: { status: 'fulfilled', value: { schemaVersion: 1,
      terminal: 'completed', reason: null, exitCode: 0, signal: null, durationMs: 1, usage: null, lastEventSequence: 0 } },
      recording: null, stopped: { status: 'fulfilled', value: { schemaVersion: 1, confirmed: true, checkedAtUtc: '2026-01-01T00:00:00.000Z', detail: null } },
      control: { reason: 'user_cancelled', cancel: 'accepted' } });
    expect(receipt.disposition).toBe('ignored'); expect(publish).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'attempt-1', owner: request.owner.principalId,
      executionVersion: 1, evidenceRef: 'diagnostic-artifact' }));
    expect(old).toEqual(before);
  });
});

describe('F-006 resumed usage boundaries', () => {
  it('reuses the Run budget without resetting counters or deadlines and rejects exhaustion', () => {
    const batchFields = { id: 'batch', budgetSnapshot: { batch: { maxRuns: 1, maxTotalAttempts: 10, maxRuntimeStarts: 10,
      maxNoProgressRuns: 3, deadlineUtcMs: nowMs + 1000 } }, runsCreated: 1, attemptsCreated: 5, runtimeStarts: 5, noProgressRuns: 0 };
    const runFields = { id: runId, batchId: 'batch', attemptsCreated: 2, maxAttemptsPerRun: 5,
      runTimeLimitMs: 1000, startedAtUtcMs: nowMs - 100, activeTimeMs: 100, activeSinceUtcMs: nowMs };
    const batch = stateView<ExecutionBatchRecord>(batchFields); const run = stateView<RunRecord>(runFields);
    const before = structuredClone({ batchFields, runFields });
    expect(evaluateResumeBudget(batch, run, nowMs)).toBe(true);
    expect({ batchFields, runFields }).toEqual(before);
    expect(evaluateResumeBudget(batch, run, nowMs + 1000)).toBe(false);
    expect(evaluateResumeBudget(stateView<ExecutionBatchRecord>({ ...batchFields, attemptsCreated: 10 }), run, nowMs)).toBe(false);
    expect(evaluateResumeBudget(stateView<ExecutionBatchRecord>({ ...batchFields, runtimeStarts: 10 }), run, nowMs)).toBe(false);
    expect(evaluateResumeBudget(batch, stateView<RunRecord>({ ...runFields, attemptsCreated: 5 }), nowMs)).toBe(false);
  });
  const identity: UsageDiagnosticIdentity = { runtime: 'pi', provider: 'provider', model: 'model',
    attemptId: 'next', sessionId: 'next-session', invocationId: 'next-invocation', requestId: null, messageId: null,
    eventId: null, providerSessionId: 'native-shared', providerRequestId: null, recovery: 'resume' };
  it('counts only the current delta once and preserves unknown dimensions', () => {
    const usage = { basis: 'reported' as const, accounting: 'cumulative' as const, inputTokens: 107, outputTokens: null, costUsdMicros: null };
    const observation = { identity, usage, historicalBaseline: { inputTokens: 100, outputTokens: null, costUsdMicros: null } };
    const rows = normalizeUsageObservations([observation, observation]);
    expect(rows.map(row => row.counted)).toEqual([true, false]);
    expect(aggregateUsage(rows).totals).toMatchObject({ inputTokens: 7, outputTokens: null, costUsdMicros: null });
  });
  it('retains prior Attempt consumption with the same native Session and excludes unproven cumulative history', () => {
    const rows = normalizeUsageObservations([
      { identity: { ...identity, attemptId: 'old', invocationId: 'old-invocation', recovery: 'new' },
        usage: { basis: 'reported', coverage: 'reported', accounting: 'incremental', inputTokens: 100, outputTokens: null, costUsdMicros: null } },
      { identity, usage: { basis: 'reported', coverage: 'reported', accounting: 'incremental', inputTokens: 7, outputTokens: null, costUsdMicros: null } },
      { identity: { ...identity, eventId: 'unproven' }, usage: { basis: 'reported', accounting: 'cumulative', inputTokens: 107, outputTokens: null, costUsdMicros: null } },
    ]);
    expect(aggregateUsage(rows)).toMatchObject({ totals: { inputTokens: 107, outputTokens: null }, coverage: 'partial' });
    expect(rows[2]).toMatchObject({ counted: false, diagnostics: ['cumulative_without_recovery_baseline'] });
  });
});

