/**
 * P03-6 / F-008：已提交认领到 Runtime 启动的最小编排。
 *
 * 这层只拥有顺序与授权边界：所有 workspace/input 读取在 SQLite 事务外完成；
 * 短事务只负责 beginLaunch、预算账本和 reserved Session。Runtime adapter 在
 * 事务提交后才被调用，因此拒绝或预算冲突不会产生进程/文件副作用。
 */
import { observeRunShutdown } from '../ports/run-verification-poc/stop-adapter.js';
import type { TaskClaimReceipt } from '../ports/task-claim.js';
import {
  EXECUTION_INPUT_BINDING_SCHEMA_VERSION,
  type ExecutionInputBindingInput,
  validateExecutionInputBindingInput,
} from '../ports/execution-input-binding.js';
import type { ExecutionInputBindingService } from './execution-input-binding.js';
import type { RuntimeExecutionService, RuntimeSession } from './runtime-execution.js';
import type { WorkResourceAccess, WorkResourceIdentity } from '../ports/work-resources.js';
import type { AtomicCommandStore } from '../ports/atomic-commands.js';
import type { WorkSessionRecord, WorkSessionStore } from '../ports/work-session.js';
import type { RuntimeExecutionLimits, RuntimeExecutionRequest, RuntimeStopEvidence, RuntimeExecutionResult } from '../ports/runtime-execution.js';
import { RuntimeError, isRuntimeError, validateRuntimeExecutionRequest } from '../ports/runtime-execution.js';
import { StorageError } from '../ports/errors.js';
import { isPlanningAttemptSnapshot } from '../ports/attempt-store.js';
import { validateStableId } from '../ports/validation.js';
import type { TaskDagStore } from '../ports/task-dag.js';
import type { AttemptStore } from '../ports/attempt-store.js';
import { evaluateTaskDag } from './task-dag.js';
import { computeExecutionPermissionsDigest, TRUSTED_PROJECT_PERMISSIONS_READER, type ExecutionPermissionsReader } from '../ports/execution-input-prepare.js';
import { computePlanningPermissionsDigest } from '../ports/planning-input-prepare.js';
import { WorkEvidenceRecordingError, type WorkEvidenceRecorder, type WorkEvidenceRecordingOutcome } from './work-evidence-recorder.js';
import type { RuntimeSettlementService } from './runtime-settlement.js';
import type { RuntimeRecoverySelection } from '../ports/runtime-recovery.js';
import type { RuntimeStrategyV1 } from '../ports/settings-schema.js';
import { runtimeStartReservationKey } from './runtime-start-reservation.js';
import { isDeepStrictEqual } from 'node:util';
import { superviseExecution, observeWithin, type ExecutionCompletion, type ExecutionSupervisionOptions, type ExecutionStopReason } from './execution-supervision.js';
import { resolveExecutionDeadlines, runElapsedMs } from '../ports/execution-time-limits.js';
import type { WorkResourceStopVerifier, WorkResourceSnapshot } from '../ports/work-resources.js';
export type { ExecutionCompletion, ExecutionSupervisionOptions, ExecutionRetentionInput } from './execution-supervision.js';

export interface ExecutionServiceInput {
  readonly claim: TaskClaimReceipt;
  readonly workspace: unknown;
  readonly sessionId: string;
  /** F-003：可选的准备阶段冻结身份；缺省保持历史调用方的 gate 生成语义。 */
  readonly invocationId?: string;
  readonly parentSessionId?: string | null;
  readonly strategy: RuntimeStrategyV1;
  readonly permissions: { readonly grants: readonly string[]; readonly isolation: string };
  readonly limits: RuntimeExecutionLimits;
  readonly recovery: RuntimeRecoverySelection;
  readonly workAccess?: import('../ports/runtime-execution.js').RuntimeWorkAccessSnapshot;
  readonly cwdRoot: string;
}

export interface ExecutionServiceResult {
  readonly session: WorkSessionRecord;
  readonly runtime: RuntimeSession;
  readonly invocationId: string;
  /** Events are owned by evidence recording; observe these promises instead. */
  readonly context: ExecutionContext;
}

export interface ExecutionContext {
  readonly request: RuntimeExecutionRequest;
  readonly runtime: RuntimeSession;
  readonly controller: AbortController;
  readonly result: Promise<PromiseSettledResult<RuntimeExecutionResult>>;
  readonly stopped: Promise<PromiseSettledResult<RuntimeStopEvidence>>;
  readonly recording: Promise<PromiseSettledResult<WorkEvidenceRecordingOutcome>>;
  readonly completion?: Promise<ExecutionCompletion>;
}

export interface ExecutionServiceDeps {
  readonly atomic: AtomicCommandStore;
  readonly resources: WorkResourceAccess;
  readonly sessions: WorkSessionStore;
  readonly inputBinding: ExecutionInputBindingService;
  readonly runtime: RuntimeExecutionService;
  readonly dag: TaskDagStore;
  readonly attempts: Pick<AttemptStore, 'getAttempt'>;
  readonly recorder: WorkEvidenceRecorder;
  /** Trusted assembly; startup errors use the same fenced settlement as execution results. */
  readonly settlement?: RuntimeSettlementService;
  /** F-010 trusted lifecycle policy; mandatory when assembling a managed Work runner. */
  readonly supervision?: ExecutionSupervisionOptions;
  /** Re-observe an ended Attempt's external resources during Host shutdown. */
  readonly runStopModel?: boolean;
  readonly shutdownSafeProbe?: (identity: WorkResourceIdentity) => Promise<boolean>;
  /** Trusted event identity rule supplied by the adapter assembly. */
  readonly eventIdentityPrefix: (request: RuntimeExecutionRequest) => string;
  /** Trusted Host access assembly runs after Core input binding and before runtime admission. */
  readonly prepareRuntimeRequest?: (request: RuntimeExecutionRequest) => Promise<RuntimeExecutionRequest>;
  readonly permissions?: ExecutionPermissionsReader;
  readonly nowUtcMs?: () => number;
}

export interface ExecutionService {
  start(input: unknown): Promise<ExecutionServiceResult>;
  get(projectId: string, attemptId: string): ExecutionContext | undefined;
  /** Only discard an observed, settled context; never releases resource leases. */
  forget(projectId: string, attemptId: string): boolean;
  cancel(identity: WorkResourceIdentity): Promise<ExecutionCompletion | null>;
  close(): Promise<{ readonly closed: boolean; readonly pendingAttemptIds: readonly string[] }>;
  /** Shutdown-only observation; never authorizes resource release or forgetting. */
  isShutdownSafe(projectId: string, attemptId: string): boolean;
  /** In-memory evidence authority: never accepts serialized confirmed booleans. */
  readonly stopVerifier: WorkResourceStopVerifier;
}

function identity(claim: TaskClaimReceipt): WorkResourceIdentity {
  const attempt = claim.attempt;
  return {
    projectId: attempt.projectId,
    attemptId: attempt.id,
    owner: attempt.owner,
    hostInstanceId: attempt.hostInstanceId,
    executionVersion: attempt.executionVersion,
  };
}

function bindingInput(input: ExecutionServiceInput, invocationId: string): ExecutionInputBindingInput {
  return {
    schemaVersion: EXECUTION_INPUT_BINDING_SCHEMA_VERSION,
    claim: input.claim,
    workspace: input.workspace,
    sessionId: input.sessionId,
    invocationId,
    strategy: input.strategy,
    permissions: input.permissions,
    limits: input.limits,
    recovery: input.recovery,
    ...(input.workAccess === undefined ? {} : { workAccess: input.workAccess }),
    cwdRoot: input.cwdRoot,
  };
}

export function createExecutionService(deps: ExecutionServiceDeps): ExecutionService {
  if (deps === null || typeof deps !== 'object') throw new TypeError('ExecutionService dependencies are required');
  for (const name of ['atomic', 'resources', 'sessions', 'inputBinding', 'runtime', 'dag', 'attempts', 'recorder', 'eventIdentityPrefix'] as const) {
    if (deps[name] === undefined || deps[name] === null) throw new TypeError(`ExecutionService dependency ${name} is required`);
  }
  if (deps.supervision) {
    if (!deps.settlement?.rejectLaunch || typeof deps.supervision.retain !== 'function') throw new TypeError('Supervision requires settlement and workspace retention');
    for (const name of ['stopWaitMs', 'drainWaitMs', 'closeWaitMs'] as const) {
      const value = deps.supervision[name];
      if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) throw new TypeError(`Invalid supervision ${name}`);
    }
  }
  let closing = false;
  const uncertainStarts = new Set<string>();
  const launching = new Set<Promise<ExecutionServiceResult>>();
  const unstarted = new Map<string, { identity: WorkResourceIdentity; invocationId: string; safe: boolean }>();
  const stopTokens = new WeakMap<object, WorkResourceSnapshot>();
  const contexts = new Map<string, { context: ExecutionContext; settled: boolean; safe: boolean; shutdownSafe: boolean; stop?: (reason: ExecutionStopReason) => void }>();
  const key = (projectId: string, attemptId: string) => JSON.stringify([projectId, attemptId]);
  const stopVerifier: WorkResourceStopVerifier = {
    async verify(snapshot) {
      const frozen = structuredClone(snapshot);
      if (frozen.leases.length !== 3) return null;
      const id = key(frozen.identity.projectId, frozen.identity.attemptId);
      const proof = unstarted.get(id);
      let confirmed = proof !== undefined && proof.invocationId === frozen.invocationId && isDeepStrictEqual(proof.identity, frozen.identity)
        && frozen.processIdentity === null && frozen.leases.every(lease => lease.processIdentity === null);
      if (!confirmed) {
        const context = contexts.get(id)?.context;
        if (!context || context.request.invocationId !== frozen.invocationId
          || !matches(context.request, frozen.identity)) return null;
        const stopped = await observeWithin(context.stopped, deps.supervision?.stopWaitMs ?? 1_000);
        confirmed = stopped?.status === 'fulfilled' && stopped.value.confirmed;
      }
      if (!confirmed) return null;
      const token = Object.freeze({});
      stopTokens.set(token, frozen);
      return token;
    },
    inspect(token) {
      const snapshot = token !== null && typeof token === 'object' ? stopTokens.get(token) : undefined;
      if (!snapshot) throw new StorageError('validation', 'Execution.stopVerifier', 'Unverified stop evidence');
      return structuredClone(snapshot);
    },
  };
  return {
    start(value) {
      if (closing) return Promise.reject(new RuntimeError('process', 'execution_service_closing'));
      const promise = start(value);
      launching.add(promise);
      void promise.then(() => launching.delete(promise), () => launching.delete(promise));
      return promise;
    },
    stopVerifier,
    async cancel(identity) {
      const entry = contexts.get(key(identity.projectId, identity.attemptId));
      if (!entry || !matches(entry.context.request, identity)) return null;
      if (!entry.stop) throw new RuntimeError('configuration', 'execution_supervision_not_assembled');
      entry.stop('user_cancelled');
      return entry.context.completion!;
    },
    async close() {
      closing = true;
      if (deps.runStopModel) {
        for (const entry of contexts.values()) {
          if (entry.safe || entry.shutdownSafe) continue;
          const request = entry.context.request;
          if (request.identity.purpose !== 'work') continue;
          const run = deps.dag.readTaskDagView(request.projectId, request.identity.runId).run;
          // cancelled needs durable stop proof to project stopped. Shutdown itself does
          // not provide it; delegate this ended Run to the unchanged drain/recovery path.
          if (run.status !== 'cancelled') observeRunShutdown({ phase: 'persisted', run }, (deps.nowUtcMs ?? Date.now)());
        }
      }
      const waitMs = deps.supervision?.closeWaitMs ?? 1_000;
      // Mark closing before observing launches; newly returned handles stop on admission.
      for (const entry of contexts.values()) entry.stop?.('service_close');
      await observeWithin(Promise.all([...launching].map(p => settled(p))).then(async () => {
        for (const entry of contexts.values()) entry.stop?.('service_close');
        await Promise.all([...contexts.values()].map(entry => entry.context.completion ?? Promise.all([entry.context.result, entry.context.stopped, entry.context.recording])));
      }), waitMs);
      if (deps.shutdownSafeProbe !== undefined) {
        for (const entry of contexts.values()) {
          if (entry.safe || entry.shutdownSafe) continue;
          const request = entry.context.request, work = request.identity;
          if (work.purpose !== 'work') continue;
          try {
            const complete = await observeWithin(entry.context.completion ?? Promise.resolve(undefined), 1);
            const drained = await observeWithin(Promise.all([entry.context.result, entry.context.recording]), 1);
            if (complete?.persisted !== true || drained === undefined) continue;
            const recording = drained[1];
            if (recording.status !== 'fulfilled' && !(recording.reason instanceof WorkEvidenceRecordingError
              && recording.reason.cleanupStatus === 'confirmed')) continue;
            const identity = { projectId: request.projectId, attemptId: work.attemptId,
              owner: request.owner.principalId, hostInstanceId: request.owner.hostInstanceId,
              executionVersion: request.executionVersion };
            if (await observeWithin(deps.shutdownSafeProbe(identity), waitMs) === true) entry.shutdownSafe = true;
          } catch { /* retain occupancy when the fresh observation is inconclusive */ }
        }
      }
      const pendingAttemptIds = [...contexts.values()].filter(entry => !entry.safe && !entry.shutdownSafe).map(entry => entry.context.request.identity.purpose === 'work' ? entry.context.request.identity.attemptId : 'unknown');
      pendingAttemptIds.push(...[...unstarted.values()].filter(entry => !entry.safe).map(entry => entry.identity.attemptId));
      pendingAttemptIds.push(...uncertainStarts);
      return { closed: launching.size === 0 && pendingAttemptIds.length === 0, pendingAttemptIds };
    },
    get(projectId, attemptId) { return contexts.get(key(projectId, attemptId))?.context; },
    isShutdownSafe(projectId, attemptId) { return contexts.get(key(projectId, attemptId))?.shutdownSafe === true; },
    forget(projectId, attemptId) {
      const id = key(projectId, attemptId);
      if (!(deps.supervision ? contexts.get(id)?.safe : contexts.get(id)?.settled)) return false;
      unstarted.delete(id);
      return contexts.delete(id);
    },
  };

  async function start(value: unknown): Promise<ExecutionServiceResult> {
    // Validate the complete binding shape before changing the durable launch gate.
    const input = validateServiceInput(value);
    const workIdentity = identity(input.claim);
    const invocationId = deps.atomic.transact('execution.begin-launch', () => {
      const result = deps.resources.beginLaunchInTransaction({ ...workIdentity,
        ...(input.invocationId === undefined ? {} : { invocationId: input.invocationId }) });
      if (!result.authorized || result.invocationId === null) {
        throw new StorageError('conflict', 'ExecutionService.start', 'Launch authorization denied');
      }
      return result.invocationId;
    });

    unstarted.set(key(workIdentity.projectId, workIdentity.attemptId), { identity: workIdentity, invocationId, safe: false });
    let bound: Awaited<ReturnType<ExecutionInputBindingService['bind']>>;
    let adapterVersion: string;
    let eventIdentityPrefix: string;
    try {
      // Binding may inspect workspace, artifacts and the filesystem. It is deliberately
      // after beginLaunch but outside the write transaction.
      bound = await deps.inputBinding.bind(bindingInput(input, invocationId));
      if (deps.prepareRuntimeRequest !== undefined) {
        bound = { ...bound, request: validateRuntimeExecutionRequest(await deps.prepareRuntimeRequest(bound.request)) };
      }
      adapterVersion = deps.runtime.prepare(bound.request).adapterVersion;
      eventIdentityPrefix = deps.eventIdentityPrefix(bound.request);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(eventIdentityPrefix)) {
        throw new RuntimeError('configuration', 'invalid_event_identity_prefix');
      }
    } catch (error) {
      // beginLaunch is durable. Once binding has observed the authorized invocation,
      // quarantine the lease group on a pre-start failure; do not debit the Runtime
      // start budget or pretend the authorization never existed.
      quarantineUnstarted(workIdentity);
      await finalizeUnstarted(input, error);
      throw error;
    }

    let reservedSession: WorkSessionRecord;
    try {
      reservedSession = deps.atomic.transact('execution.reserve-runtime-start', (transaction) => {
        if (closing) throw new RuntimeError('process', 'execution_service_closing');
        assertAuthorized(input, invocationId);
        for (const ref of [...Object.values(input.claim.attempt.inputSnapshot.group), ...input.claim.attempt.inputSnapshot.requiredInputs]) {
          const current = transaction.getArtifactInputRef(workIdentity.projectId, ref.artifactId);
          if (current.version !== ref.version || current.contentHash !== ref.contentHash || current.sizeBytes !== ref.sizeBytes
            || current.locator !== ref.locator) {
            throw new RuntimeError('protocol', 'input_identity_changed');
          }
        }
        transaction.reserveRuntimeStart({
          projectId: input.claim.attempt.projectId,
          batchId: input.claim.batchId,
          runId: input.claim.attempt.runId,
          startKey: runtimeStartReservationKey(input.claim.attempt.id, input.claim.attempt.executionVersion),
        });
        const created = deps.sessions.createWorkSessionInTransaction(transaction, {
          ...workIdentity,
          sessionId: input.sessionId,
          purpose: 'work',
          runtime: input.strategy.runtime,
          adapterVersion,
          ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
        });
        return created.session;
      });
    } catch (error) {
      quarantineUnstarted(workIdentity);
      await finalizeUnstarted(input, error);
      throw error;
    }

    const launchedAt = (deps.nowUtcMs ?? Date.now)();
    const view = deps.dag.readTaskDagView(workIdentity.projectId, input.claim.attempt.runId);
    const batchDeadline = Math.min(view.batch.deadlineAtUtcMs, view.batch.budgetSnapshot.batch.deadlineUtcMs);
    const deadlines = resolveExecutionDeadlines({
      nowUtcMs: launchedAt,
      sessionTimeLimitMs: bound.request.limits.timeoutMs,
      toolTimeLimitMs: bound.request.limits.toolTimeoutMs ?? null,
      runStartedAtUtcMs: view.run.startedAtUtcMs,
      runElapsedMs: runElapsedMs(view.run, launchedAt),
      runTimeLimitMs: view.run.runTimeLimitMs,
      batchDeadlineUtcMs: batchDeadline,
    });
    let runtime: RuntimeSession;
    try {
      const launchNow = (deps.nowUtcMs ?? Date.now)();
      if (!Number.isSafeInteger(launchNow) || launchNow < 1) throw new TypeError('Invalid execution clock');
      if (launchNow >= deadlines.effectiveDeadlineUtcMs) {
        await finalizeUnstarted(input, new RuntimeError('timeout', 'deadline_exhausted'));
        throw new RuntimeError('timeout', 'deadline_exhausted');
      }
      unstarted.delete(key(workIdentity.projectId, workIdentity.attemptId));
      uncertainStarts.add(workIdentity.attemptId);
      runtime = await deps.runtime.start(bound.request);
      uncertainStarts.delete(workIdentity.attemptId);
      if (deps.supervision) {
        const handle = runtime;
        let cancel: ReturnType<RuntimeSession['cancel']> | undefined;
        runtime = { ...handle, get nativeSession() { return handle.nativeSession; },
          cancel: () => cancel ??= Promise.resolve().then(() => handle.cancel()) };
      }
    } catch (error) {
      if (isRuntimeError(error) && error.kind === 'timeout' && error.reason === 'deadline_exhausted') throw error;
      const preSpawnRejected = isRuntimeError(error)
        && error.kind === 'configuration' && error.reason === 'runner_invalid_input';
      if (preSpawnRejected) {
        uncertainStarts.delete(workIdentity.attemptId);
        unstarted.set(key(workIdentity.projectId, workIdentity.attemptId), {
          identity: workIdentity, invocationId, safe: false,
        });
        await finalizeUnstarted(input, error);
        throw error;
      }
      if (deps.settlement) {
        try {
          await deps.settlement.settle({ request: bound.request, result: { status: 'rejected', reason: error }, recording: null, stopped: null,
            ...(deps.supervision ? { control: { reason: 'runtime_failed' as const, cancel: 'unobserved' as const } } : {}) });
        } catch {
          // A failed evidence/DB commit cannot replace the original Runtime error or free the lease.
          quarantineUnstarted(workIdentity);
        }
        throw isRuntimeError(error) ? error : new RuntimeError('process', 'adapter_start_failed', { cause: error });
      }
      // The start budget remains consumed by design. Session is ended after the
      // adapter call, while the launch gate remains durable for diagnosis/recovery.
      try {
        deps.sessions.applyWorkSessionProgress({
          ...workIdentity,
          sessionId: reservedSession.id,
          expectedRevision: reservedSession.revision,
          kind: 'ended',
          executionStage: 'runtime',
          runtimeStatus: 'error',
          recordingComplete: false,
          ...(isRuntimeError(error) ? { errorCode: error.reason } : {}),
          recordingGaps: [`runtime_start_failed:${isRuntimeError(error) ? error.kind : 'process'}`],
        });
      } catch {
        // Preserve the original adapter error; recovery can inspect the reserved row.
      }
      throw isRuntimeError(error) ? error : new RuntimeError('process', 'adapter_start_failed', { cause: error });
    }

    // Attach independent result/stop observers before any further persistence. A
    // failed progress write must not lose the live handle or leave rejections unobserved.
    const controller = new AbortController();
    const result = settled(runtime.result);
    const stopped = settled(runtime.stopped);
    let started: ReturnType<WorkSessionStore['applyWorkSessionProgress']>;
    let recording: ExecutionContext['recording'];
    let recordingFailureRequested = false;
    let recordingStop: (() => void) | undefined;
    const recordingHandle: RuntimeSession = { ...runtime, get nativeSession() { return runtime.nativeSession; }, cancel: () => {
      if (!controller.signal.aborted) { recordingFailureRequested = true; recordingStop?.(); }
      return runtime.cancel();
    } };
    try {
      started = deps.sessions.applyWorkSessionProgress({
        ...workIdentity, sessionId: reservedSession.id,
        expectedRevision: reservedSession.revision, kind: 'started', executionStage: 'runtime',
      });
      // Install supervision (including its execution deadline) before collection
      // starts, so the Recorder's equal budget cannot precede the outer one.
      recording = settled(Promise.resolve().then(() => deps.recorder.record({ request: bound.request,
        handle: recordingHandle, eventIdentityPrefix, signal: controller.signal })));
    } catch (error) {
      // Keep the handle and stop observation even when post-start persistence fails.
      recording = Promise.resolve({ status: 'rejected', reason: error });
      retain();
      void runtime.cancel().catch(() => undefined);
      throw error;
    }
    const context = retain();
    return { session: started.session, runtime, invocationId, context };

    function retain(): ExecutionContext {
      const context: ExecutionContext = { request: bound.request, runtime, controller, result, stopped, recording };
      const entry: { context: ExecutionContext; settled: boolean; safe: boolean; shutdownSafe: boolean; stop?: (reason: ExecutionStopReason) => void } = { context, settled: false, safe: false, shutdownSafe: false };
      contexts.set(key(workIdentity.projectId, workIdentity.attemptId), entry);
      if (deps.supervision && deps.settlement) {
        const now = (deps.nowUtcMs ?? Date.now)();
        const supervision = superviseExecution({ request: bound.request, runtime, controller, result, stopped, recording,
          options: deps.supervision, settlement: deps.settlement,
          quarantine: () => quarantineUnstarted(workIdentity),
          evidenceRef: () => deps.sessions.getWorkSession(workIdentity.projectId, bound.request.sessionId)?.resultRef ?? null,
          timeoutMs: Math.max(1, deadlines.effectiveDeadlineUtcMs - now),
          timeoutReason: deadlines.effectiveLayer === 'session' ? 'runtime_timeout' : 'parent_deadline',
          timeoutLayer: deadlines.effectiveLayer,
          timeoutLimitMs: deadlines.effectiveLayer === 'session'
            ? bound.request.limits.timeoutMs
            : Math.max(1, deadlines.effectiveDeadlineUtcMs - launchedAt),
          deadlineUtcMs: deadlines.effectiveDeadlineUtcMs,
          nowUtcMs: deps.nowUtcMs ?? Date.now });
        Object.assign(context, { completion: supervision.completion });
        entry.stop = supervision.stop;
        recordingStop = () => supervision.stop('recording_failed');
        if (recordingFailureRequested) recordingStop();
        void supervision.completion.then(outcome => {
          entry.safe = entry.settled && outcome.stopConfirmed && outcome.persisted && outcome.error === null;
          entry.shutdownSafe = outcome.shutdownSafe === true;
        });
        if (closing) supervision.stop('service_close');
      }
      void recording.then(outcome => {
        if (outcome.status === 'rejected') void runtime.cancel().catch(() => undefined);
      });
      void Promise.all([result, stopped, recording]).then(([, stop]) => {
        entry.settled = stop.status === 'fulfilled' && stop.value.confirmed;
        if (!deps.supervision) entry.safe = entry.settled;
        else void context.completion!.then(outcome => { entry.safe = entry.settled && outcome.stopConfirmed && outcome.persisted && outcome.error === null; });
      });
      return context;
    }
  }

  async function finalizeUnstarted(input: ExecutionServiceInput, error: unknown): Promise<void> {
    if (!deps.supervision || !deps.settlement?.rejectLaunch) return;
    const workIdentity = identity(input.claim);
    try {
      const { receipt, evidenceRef } = await deps.settlement.rejectLaunch({ identity: workIdentity,
        taskId: input.claim.attempt.taskId, runId: input.claim.attempt.runId, error });
      if (!receipt.resultSaved || !['applied', 'replayed'].includes(receipt.disposition)) return;
      await deps.supervision.retain({ identity: workIdentity, taskId: input.claim.attempt.taskId,
        runId: input.claim.attempt.runId, featureId: input.claim.attempt.featureId, reason: 'execution_error', evidenceRef });
      const proof = unstarted.get(key(workIdentity.projectId, workIdentity.attemptId));
      if (proof) proof.safe = true;
    } catch { quarantineUnstarted(workIdentity); }
  }

  function quarantineUnstarted(workIdentity: WorkResourceIdentity): void {
    try {
      deps.atomic.transact('execution.quarantine-unstarted', () => {
        deps.resources.quarantineInTransaction(workIdentity);
      });
    } catch { /* Preserve the original failure; existing leases remain occupied. */ }
  }
  function assertAuthorized(input: ExecutionServiceInput, invocationId: string): void {
    const attempt = input.claim.attempt;
    const now = (deps.nowUtcMs ?? Date.now)();
    const deny = (reason: string): never => { throw new StorageError('conflict', 'ExecutionService.start', 'Runtime launch rejected', { details: { reason } }); };
    if (!Number.isSafeInteger(now) || now < 1) throw new TypeError('Invalid execution clock');
    const view = deps.dag.readTaskDagView(attempt.projectId, attempt.runId);
    // P05-1 / F-007：planning Attempt 不在编码 DAG（计划成员仅 coding）：准入按
    // Run purpose 与 planning Task 行级事实重核；预算/截止/占用检查共用。
    const planning = isPlanningAttemptSnapshot(attempt.inputSnapshot);
    if (planning) {
      if (view.run.purpose !== 'plan') deny('run_purpose_mismatch');
      if (view.run.pauseRequestedAtUtcMs !== null || !['queued', 'running'].includes(view.run.status)) deny('run_control_blocked');
      if (view.batch.pauseRequestedAtUtcMs !== null || !['queued', 'running'].includes(view.batch.status)) deny('batch_control_blocked');
      if (view.plan.tasks.some(task => task.id === attempt.taskId)) deny('task_outside_scope');
    } else {
      const eligibility = evaluateTaskDag(view, now);
      // The claimed Attempt already owns global/project/workspace occupancy and its
      // Task is running. Reuse all DAG input, policy, approval and dependency checks.
      if (eligibility.reason !== 'resource_busy' || eligibility.tasks.find(task => task.taskId === attempt.taskId)?.reason !== 'resource_busy') {
        deny(eligibility.reason);
      }
    }
    if (view.batch.id !== input.claim.batchId || view.run.projectId !== attempt.projectId) deny('claim_identity_mismatch');
    const fact = view.facts.find(task => task.taskId === attempt.taskId);
    const current = deps.attempts.getAttempt(attempt.projectId, attempt.id);
    if (!current || current.status !== 'preparing' || current.executionStage !== 'runtime'
      || current.invocationId !== invocationId || current.inputDigest !== attempt.inputDigest
      || current.owner !== attempt.owner || current.hostInstanceId !== attempt.hostInstanceId
      || current.executionVersion !== attempt.executionVersion || (!planning && fact?.executionVersion !== attempt.executionVersion)
      || current.leaseUntilUtcMs <= now) deny('stale_execution_identity');
    deps.resources.assertLaunchInTransaction(identity(input.claim));
    const resources = deps.resources.read(identity(input.claim));
    if (resources.invocationId !== invocationId || resources.leases.length !== 3
      || resources.leases.some(lease => lease.state !== 'held' || lease.leaseUntilUtcMs <= now)) deny('launch_not_held');
    const face = (deps.permissions ?? TRUSTED_PROJECT_PERMISSIONS_READER)({ projectId: attempt.projectId, featureId: attempt.featureId, taskId: attempt.taskId });
    const permissionsDigest = planning
      ? computePlanningPermissionsDigest(face.grants)
      : computeExecutionPermissionsDigest(face.grants);
    if (permissionsDigest !== attempt.inputSnapshot.digests.permissionsDigest) deny('permissions_changed');
    if ((runElapsedMs(view.run, now) ?? 0) >= view.run.runTimeLimitMs) deny('run_time_exhausted');
    const limits = view.batch.budgetSnapshot.batch;
    if (now >= view.batch.deadlineAtUtcMs || now >= limits.deadlineUtcMs) deny('deadline_exhausted');
    if (input.limits.toolTimeoutMs !== undefined && input.limits.toolTimeoutMs > input.limits.timeoutMs) {
      deny('tool_limit_exceeds_session');
    }
    if (view.batch.noProgressRuns >= limits.maxNoProgressRuns || limits.maxCostTotal !== undefined || limits.maxTokenTotal !== undefined) deny('budget_exhausted');
  }
}

function matches(request: RuntimeExecutionRequest, identity: WorkResourceIdentity): boolean {
  return request.identity.purpose === 'work' && request.projectId === identity.projectId
    && request.identity.attemptId === identity.attemptId && request.owner.principalId === identity.owner
    && request.owner.hostInstanceId === identity.hostInstanceId && request.executionVersion === identity.executionVersion;
}

function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));
}

function validateServiceInput(value: unknown): ExecutionServiceInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('ExecutionService input must be an object');
  }
  const raw = value as Record<string, unknown>;
  const candidate = {
    schemaVersion: EXECUTION_INPUT_BINDING_SCHEMA_VERSION,
    claim: raw.claim,
    workspace: raw.workspace,
    sessionId: raw.sessionId,
    invocationId: raw.invocationId === undefined
      ? '00000000-0000-4000-8000-000000000000' : raw.invocationId,
    strategy: raw.strategy,
    permissions: raw.permissions,
    limits: raw.limits,
    recovery: raw.recovery,
    cwdRoot: raw.cwdRoot,
  };
  // This validates all caller-controlled policy/input fields. invocationId is replaced
  // only because it is generated by beginLaunch and cannot be caller supplied.
  const checked = validateExecutionInputBindingInput(candidate);
  return {
    claim: checked.claim,
    workspace: checked.workspace,
    sessionId: checked.sessionId,
    invocationId: raw.invocationId === undefined ? undefined : checked.invocationId,
    parentSessionId: raw.parentSessionId === undefined || raw.parentSessionId === null
      ? null : validateStableId(raw.parentSessionId, { operation: 'ExecutionService.validate' }, 'parentSessionId'),
    strategy: checked.strategy,
    permissions: checked.permissions,
    limits: checked.limits,
    recovery: checked.recovery,
    cwdRoot: checked.cwdRoot,
  };
}
