/** Trusted Work composition. No adapter discovery, module loading, environment or SDK. */
import { createHash, randomUUID } from 'node:crypto';
import { loadBuiltinPromptTemplates } from './fs/prompt-templates.js';
import { createPlanningDocumentSearch } from './fs/planning-document-search.js';
import type { CoreApplication } from './composition.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createSqliteSchedulerStore } from './sqlite/scheduler-store.js';
import { createSqliteFeatureDagStore } from './sqlite/feature-dag-store.js';
import { closeSucceededPlanningBatchInTransaction } from './sqlite/planning-batch-settlement.js';
import { createSqliteTaskDagStore } from './sqlite/task-dag-store.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteWorkSessionStore } from './sqlite/work-session-store.js';
import { createSqliteAttemptLifecycleStore } from './sqlite/attempt-lifecycle-store.js';
import { createSqliteWorkResourceAccess } from './sqlite/work-resources.js';
import { createSqliteWorkspaceAccess } from './sqlite/workspace.js';
import { PlanningSnapshotWorkspaceError } from './fs/planning-snapshot-workspace.js';
import type { PlanningSnapshotWorktreePreparer } from './fs/planning-snapshot-workspace.js';
import { CommandProcessError } from '../ports/command-process.js';
import { createSqliteWorkspaceRetentionStore } from './sqlite/workspace-retention.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createRuntimeInferencePreflight, resolveRuntimeInferencePreflightPolicy } from '../application/runtime-inference-preflight.js';
import type { WorkInferencePreflightAssembly } from '../ports/runtime-inference-preflight.js';
import { decideRuntimeFallback, validateRuntimeFallbackPlan, type RuntimeFallbackPlanV1 } from '../application/runtime-fallback.js';
import { classifyRuntimeExecutionResult } from '../ports/runtime-failure.js';
import type { RuntimeFallbackCapabilityEvidence } from '../ports/runtime-fallback-switch.js';
import type { RuntimeStrategyV1 } from '../ports/settings-schema.js';
import type { TaskClaimReceipt } from '../ports/task-claim.js';
import { createSqliteRuntimeFallbackSwitchService } from './sqlite/runtime-fallback-switch.js';
import { stableStringify } from '../ports/feature-plan.js';
import { validateRuntimeStrategy } from '../ports/settings-schema.js';
import { createWorkScheduler } from '../application/work-scheduler.js';
import { createPlanningDispatchPrepareService } from '../application/planning-dispatch.js';
import type { MaintenanceWriteGate } from '../ports/data-maintenance.js';
import { createSqlitePlanningClaimStore } from './sqlite/planning-claim-store.js';
import { createSqlitePlanningContextStore } from './sqlite/planning-context-store.js';
import { createPlanningPreparationJournal } from './sqlite/planning-preparation-journal.js';
import { transactSqliteConsistentRead } from './sqlite/state-store.js';
import { evaluateTaskDag } from '../application/task-dag.js';
import { createFeatureDagService } from '../application/feature-dag.js';
import { validateTaskExecutionConfig } from '../application/task-strategy-selection.js';
import { resolveTaskRuntimeStrategy, resolveTaskConfigurationSnapshot } from '../application/task-runtime-strategy.js';
import { DEFAULT_TOOL_TIME_LIMIT_MS, DEFAULT_WORK_TIME_LIMIT_MS, resolveExecutionDeadlines, runElapsedMs } from '../ports/execution-time-limits.js';
import { WORK_TIMEOUT_MS_MIN } from '../ports/settings-schema.js';
import { createRuntimeExecutionService } from '../application/runtime-execution.js';
import { createExecutionService, type ExecutionService } from '../application/execution-service.js';
import { createExecutionInputBindingService } from '../application/execution-input-binding.js';
import { createArtifactPublisher } from '../application/artifact-publish.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { createWorkEvidenceRecorder, type RecordingMode } from '../application/work-evidence-recorder.js';
import { createWorkRecordingPublisher } from '../application/work-recording-publish.js';
import {
  DEFAULT_WORK_RECORDING_BOUND_POLICY,
  validateWorkRecordingBoundPolicy,
} from '../ports/work-recording-policy.js';
import { createSqliteWorkRecordingStore } from './sqlite/work-recording-store.js';
import { createRuntimeSettlementService } from '../application/runtime-settlement.js';
import { createPlanningResultValidator } from './sqlite/planning-result-validation.js';
import { createWorkspaceRetentionService } from '../application/workspace-retention.js';
import { createExecutionWorkspaceRetainer } from '../application/execution-workspace-retention.js';
import { createStaticRuntimeRegistry, type RuntimeRegistryEntry } from '../ports/runtime-registry.js';
import type { RuntimeAdapter, RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { HarnessAdapter } from '../ports/harness-runtime.js';
import { observeWithin } from '../application/execution-supervision.js';
import { createExecutionDrain } from '../application/execution-drain.js';
import { StorageError } from '../ports/errors.js';
import type { BoundExecutionInputReader } from '../ports/execution-input-binding.js';
import { TRUSTED_PROJECT_PERMISSIONS_READER, type ExecutionConfigurationSnapshot } from '../ports/execution-input-prepare.js';
import { validateRuntimeRecoveryDecision } from '../ports/runtime-recovery.js';
import type { CommandProcessIdentity } from '../ports/command-process.js';
import type { WorkResourceIdentity } from '../ports/work-resources.js';
import { PublicError } from '../ports/commands.js';
import { createLocalOwnerPrincipal } from '../ports/authorization.js';
import type { ProjectResourceSelection } from '../ports/project-resources.js';
import { isFinalizationOnlyRun, type FinalizationExecutionPort } from '../ports/finalization-execution.js';
import type { FinalizationCompletionPort } from '../ports/finalization-completion.js';
import type { createWorkStartupRecovery } from '../application/work-startup-recovery.js';
import { createSqliteRunDispatchSettlement } from './sqlite/dispatch-settlement.js';
import { isPlanningAttemptSnapshot } from '../ports/attempt-store.js';
import { computePlanningStrategyCopyDigest } from '../ports/planning-input-prepare.js';
import { deriveRunDispatchDisplay } from '../ports/execution-dispatch.js';
import type { DispatchAttemptFence, DispatchSettlementResult } from '../ports/dispatch-settlement.js';
import type { ExecutionRunStatus } from '../ports/execution-store.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';
import { createWorkToolChannel } from '../application/work-tool-channel.js';
import type { WorkToolBridge } from '../application/work-tool-channel.js';
import type { WorkAccessBinding } from '../ports/work-access.js';
import { mergeEffectiveSettings, type EffectiveSettings } from '../application/effective-settings.js';
import { publishRuntimeDocumentContext } from './runtime-document-context.js';
import { selectFrozenTaskChecks, recordTaskVerificationFailure } from './work-task-verification.js';
import { inspectInputPrerequisites } from './fs/input-prerequisites.js';
import { validateConfirmedTaskVerificationPolicy } from '../ports/task-verification-policy.js';

export interface WorkRuntimeContext {
  readonly capabilityCatalog: import('../ports/runtime-capabilities.js').RuntimeCapabilityCatalog;
  readonly workspaceRoots: Readonly<Record<string, string>>;
  readonly reader: (request: RuntimeExecutionRequest) => BoundExecutionInputReader | undefined;
  readonly commitCommandIdentity: (identity: CommandProcessIdentity, request: RuntimeExecutionRequest) => Promise<{ launchId: string }>;
  /** Frozen project resource selection for a new Work Attempt; no live config is exposed to Runtime. */
  readonly projectResourceSelection?: (projectId: string) => ProjectResourceSelection;
  /** Invocation-scoped planning-only grant. No general owner client reaches the Runner. */
  readonly bindPlanningTool?: (request: RuntimeExecutionRequest) => WorkToolBridge;
  readonly loadSelectedSkills?: (projectId: string) => ReturnType<CoreApplication['projectResourceService']['loadSelectedSkills']>;
  readonly effectiveSettings?: (projectId: string) => EffectiveSettings;
  /** Attempt-bound policy values; credentials still require the independent startup gate. */
  readonly executionConfiguration?: (request: RuntimeExecutionRequest) => ExecutionConfigurationSnapshot | undefined;
  readonly nowUtcMs?: () => number;
  /** Publish additional invocation-time document evidence without changing approved Task inputs. */
  readonly publishDocumentContext?: (request: RuntimeExecutionRequest, content: Uint8Array) => Promise<RuntimeExecutionRequest['inputManifest']>;
}
/** Approved Task-local routing, supplied by trusted assembly; authorization is checked on every switch. */
export interface WorkFailureRoutingAssembly {
  select(context: { projectId: string; runId: string; taskId: string; strategy: RuntimeStrategyV1;
    routing?: Pick<import('../ports/settings-schema.js').ConfiguredRuntimeStrategy, 'fallbacks' | 'fallbackPolicy'> }): {
    readonly plan: RuntimeFallbackPlanV1;
    readonly policyVersion: string;
    readonly capabilityEvidence: RuntimeFallbackCapabilityEvidence;
  } | undefined;
  authorize(context: { projectId: string; runId: string; taskId: string; source: string; strategy: RuntimeStrategyV1 }): Promise<boolean>;
}

/** Trusted static v2 or explicitly bridged v1 entries. Never serialized in settings or commands.
 * assembleWorkExecution validates these entries and supplies the same RuntimeExecutionService
 * to ExecutionService, Recorder and Core settlement; no vendor-specific execution branch. */
export type WorkRuntimeFactory<TAdapter extends RuntimeAdapter | HarnessAdapter = RuntimeAdapter | HarnessAdapter> = (context: WorkRuntimeContext) => {
  readonly entries: readonly RuntimeRegistryEntry<TAdapter>[];
  readonly eventIdentityPrefix: (request: RuntimeExecutionRequest) => string;
  readonly prepareRequest?: (request: RuntimeExecutionRequest) => Promise<RuntimeExecutionRequest>;
  readonly inferencePreflight?: WorkInferencePreflightAssembly;
  readonly failureRouting?: WorkFailureRoutingAssembly;
};

/**
 * Build deterministic required-input items for a Task. A single requirements
 * document keeps the legacy purpose; additional documents need distinct
 * purposes because the input capture contract treats purpose as unique.
 */
export function buildRequirementInputItems(artifactIds: readonly string[]) {
  return [...new Set(artifactIds)].map((artifactId, index) => ({
    purpose: index === 0 ? 'requirements' : `requirements-${index + 1}`,
    source: { kind: 'artifact' as const, artifactId },
  }));
}

export function resolveWorkSessionLimit(configuredSessionLimit?: number): number {
  return configuredSessionLimit ?? DEFAULT_WORK_TIME_LIMIT_MS;
}

export function assembleWorkExecution(options: {
  readonly integration?: { ensure(projectId:string,runId:string): Promise<void>; consumeRepairForRun?(projectId:string,runId:string):Promise<boolean>; scan?():Promise<void>; enterQuiesce?():{accepted:number}; awaitQuiesce?(budgetMs:number):Promise<{confirmed:boolean;pending:readonly string[]}>; recover?():Promise<void>; activeCount?():number };
  readonly session: SqliteStorageSession;
  readonly application: Pick<CoreApplication, 'dataRoot' | 'artifactStore' | 'artifactFileStore' | 'stateStore' |
    'configurationService' | 'projectResourceService' | 'workWorkspaceAuthority' | 'taskClaims' | 'workspacePreparation' | 'executionInputPrepare' | 'planningInputPrepare'> & {
      readonly maintenanceGate?: MaintenanceWriteGate;
      readonly runtimeRecovery?: CoreApplication['runtimeRecovery'];
      readonly runtimeRecoveryCatalog?: CoreApplication['runtimeRecoveryCatalog'];
      readonly workRecoveryContinuation?: CoreApplication['workRecoveryContinuation'];
    };
  readonly capabilityCatalog: import('../ports/runtime-capabilities.js').RuntimeCapabilityCatalog;
  readonly runtimeFactory?: WorkRuntimeFactory;
  readonly recordingMode?: RecordingMode;
  /** P07-4：业务终态事件提交后唤醒独立通知补扫；通知失败不得影响执行结算。 */
  readonly notificationWake?: () => void;
  /** Actual finalization executor entry after committed scheduler admission; observation only. */
  readonly onRunEntered?: (ref: { projectId: string; runId: string }) => unknown;
  /** Wake Batch integration only after Feature closeout and dispatch settlement. */
  readonly deliveryWake?: () => void;
  readonly taskVerificationFactory?: (identity: { ownerId: string; hostInstanceId: string }) => {
    execute(projectId: string, attemptId: string): Promise<void>;
    close(): Promise<void>;
  };
  readonly nowUtcMs?: () => number;
  readonly shutdownSafeProbe?: (identity: import('../ports/work-resources.js').WorkResourceIdentity) => Promise<boolean>;
  readonly startupRecovery: ReturnType<typeof createWorkStartupRecovery>;
  /** P03-9 / F-011：finalization-only Run 在编码认领前分流到受信重验执行。 */
  readonly finalizationExecution?: FinalizationExecutionPort;
  /** P03-9 / F-012：重验 handoff 后继续最终审批/提交/完成（不启动 Runtime）。 */
  readonly finalizationCompletion?: FinalizationCompletionPort;
  readonly finalizationFactory?: (identity: { ownerId: string; hostInstanceId: string }) => {
    execution: FinalizationExecutionPort; completion: FinalizationCompletionPort; close(): Promise<void>;
  };
  /**
   * P05-1 / F-005：planning 回执消费者（回执已提交后调用；Runtime 启动属于
   * 事务外后续，由 F-007 接线真实执行）。未装配时调度器保留 planning_consumer
   * capability gap，不准备规划输入也不认领。
   */
  readonly planningExecution?: {
    consumePlanningClaim(receipt: import('../ports/task-claim.js').TaskClaimReceipt,
      ref: { readonly projectId: string; readonly runId: string }): Promise<void>;
  };
  /** F-012：受信返工现场读取（同 Feature 受管 worktree 的当前身份；无工作区时
   * 返回 null）。由 composition 用受界检查器实现；缺省时不接返工认领。 */
  readonly readReworkScene?: (projectId: string, featureId: string) => Promise<{
    readonly worktreeId: string; readonly headCommit: string; readonly codeDigest: string;
  } | null>;
  /**
   * DAG / F-002：规划快照工作区准备器（detached worktree 于受控 planning 目录；
   * 不建编码分支/不写 managed_workspaces）。planning 消费者必需——未装配时
   * planning 认领结构化失败（planning_workspace_preparer_not_assembled），
   * 不回退到 Feature 编码工作区准备。
   */
  readonly planningWorkspacePreparer?: PlanningSnapshotWorktreePreparer;
  /** F-006：派发归属/槽位心跳续租周期（毫秒）；0 关闭周期续租（测试可显式调用）。 */
  readonly heartbeatIntervalMs?: number;
  /** Internal default composition, sharing this Host's dispatch identity. */
  readonly featureCloseoutFactory?: (identity: { ownerId: string; hostInstanceId: string }) => ReturnType<typeof assembleFeatureCloseout>;
}) {
  const { session, application: app } = options;
  const now = options.nowUtcMs ?? Date.now;
  const owner = randomUUID(), hostInstanceId = randomUUID();
  /* DAG / F-002：planning 专用快照工作区准备器（缺省 fail-closed 包装——
   * 未装配时 planning 认领消费结构化失败，绝不回退 Feature 编码工作区准备）。 */
  const planningWorkspacePreparer: PlanningSnapshotWorktreePreparer = options.planningWorkspacePreparer ?? {
    async ensure() {
      throw new PlanningSnapshotWorkspaceError('planning_workspace_preparer_not_assembled', '规划快照工作区准备器未装配');
    },
  };
  const attempts = createSqliteAttemptAccess(session);
  const verification = createSqliteVerificationStore(session, options.nowUtcMs === undefined ? {} : { nowUtcMs: options.nowUtcMs });
  const dag = createSqliteTaskDagStore(session);
  const featureDag = createFeatureDagService({ store: createSqliteFeatureDagStore(session) });
  const store = createSqliteSchedulerStore(session, { nowUtcMs: now });
  const sessions = createSqliteWorkSessionStore(session, { nowUtcMs: now });
  /* P07-2 / F-001：启动前校验统一有界记录策略（recorder/发布/制品预算及其关系）；
   * 违约立即终止装配，不允许带病启动。默认值与既往装配常量逐项一致。 */
  const recordingPolicy = validateWorkRecordingBoundPolicy(DEFAULT_WORK_RECORDING_BOUND_POLICY);
  const publisher = createArtifactPublisher({ artifacts: app.artifactStore, files: app.artifactFileStore,
    limits: recordingPolicy.artifactPublication });
  const verifier = createArtifactVerifier({ artifacts: app.artifactStore, files: app.artifactFileStore,
    limits: { maxReadBytes: 16_000_000 } });
  const workspaceRoots = { 'managed-work': app.dataRoot };
  const readers = new Map<string, BoundExecutionInputReader>();
  const planningDocuments = new Map<string, string>();
  let execution: ExecutionService;
  const resources = createSqliteWorkResourceAccess(session, { workspaceAuthority: app.workWorkspaceAuthority,
    stopVerifier: { inspect: token => execution.stopVerifier.inspect(token) }, nowUtcMs: now });
  // P04-9 / F-006：Run 级派发归属与槽位的收尾/续租（短事务、完整身份 CAS）。
  const dispatchSettlement = createSqliteRunDispatchSettlement(session, { nowUtcMs: now });
  // P05-1 / F-007：planning 生命周期结算（executing/preparation_failed/runtime_settled）。
  const planningLifecycle = createSqliteAttemptLifecycleStore(session, { workspaceAuthority: app.workWorkspaceAuthority, nowUtcMs: now });
  const dispatches = new Map<string, { readonly projectId: string; readonly runId: string;
    readonly claimId: string; readonly claimVersion: number; readonly slotId: string;
    readonly attempt: DispatchAttemptFence }>();
  const settlementNotes = new Map<string, { readonly decision: string; readonly reason: string | null;
    readonly atUtcMs: number }>();
  const runKey = (projectId: string, runId: string) => `${projectId}\u0000${runId}`;
  const runtimeCompletions = new Map<string, string>();
  function runtimeSettlementPending(projectId: string, runId: string): boolean {
    for (const [attemptId, key] of runtimeCompletions) {
      if (key !== runKey(projectId, runId)) continue;
      const attempt = attempts.getAttempt(projectId, attemptId);
      if (!['preparing', 'executing', 'verifying'].includes(attempt.status)) return true;
    }
    return false;
  }
  const DISPATCH_LEASE_MS = 180_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

  function settlementReasonOf(error: unknown): string {
    return error instanceof StorageError && typeof error.details?.reason === 'string'
      ? error.details.reason : 'settlement_failed';
  }

  /**
   * 结算一个 Run 的派发归属与槽位。只读事实 + 短写事务；失败保留当前占槽并
   * 记下可解释原因，绝不因调用方结果 Promise 结束而“假定”可以回收。
   * `attempt` 为关联 Attempt 围栏：迟到结果只能命中旧代次并被拒绝。
   */
  function settleRun(projectId: string, runId: string, attempt?: DispatchAttemptFence): DispatchSettlementResult | null {
    // A terminal row precedes async stop/retention/fallback completion. That
    // temporary workspace quarantine is not an unknown, abandoned consumer.
    if (runtimeSettlementPending(projectId, runId)) {
      settlementNotes.set(runKey(projectId, runId), { decision: 'retained', reason: 'runtime_settlement_pending', atUtcMs: now() });
      return null;
    }
    let facts: ReturnType<typeof dispatchSettlement.read>;
    try {
      facts = dispatchSettlement.read({ projectId, runId });
    } catch (error) {
      settlementNotes.set(runKey(projectId, runId), { decision: 'failed', reason: settlementReasonOf(error), atUtcMs: now() });
      return null;
    }
    const claim = facts.claim;
    if (claim === null) {
      // 无派发归属也是可解释事实：排队中的暂停/取消尚未产生消费者。
      settlementNotes.set(runKey(projectId, runId), { decision: 'absent', reason: null, atUtcMs: now() });
      return null;
    }
    try {
      const result = session.transactWrite('WorkExecution.settleRun', () => {
        const settled = dispatchSettlement.settleInTransaction({
          projectId, runId,
          expected: { claimId: claim.id, claimVersion: claim.claimVersion,
            ownerId: claim.ownerId, hostInstanceId: claim.hostInstanceId },
          ...(attempt === undefined ? {} : { attempt }),
        });
        if (settled.decision === 'released' || settled.decision === 'replayed') {
          const run = session.database.prepare<[string, string], { batch_id: string; purpose: string }>(
            'SELECT batch_id, purpose FROM runs WHERE project_id = ? AND id = ?',
          ).get(projectId, runId);
          if (run?.purpose === 'plan') closeSucceededPlanningBatchInTransaction(session, projectId, run.batch_id, now());
        }
        return settled;
      });
      settlementNotes.set(runKey(projectId, runId), { decision: result.decision, reason: result.reason, atUtcMs: now() });
      return result;
    } catch (error) {
      settlementNotes.set(runKey(projectId, runId), { decision: 'failed', reason: settlementReasonOf(error), atUtcMs: now() });
      return null;
    }
  }

  function scheduleHeartbeat(): void {
    if (heartbeatTimer !== null || heartbeatIntervalMs <= 0 || closed) return;
    const timer = setTimeout(() => {
      heartbeatTimer = null;
      if (closed) return;
      void heartbeat().catch(() => undefined).finally(() => { scheduleHeartbeat(); });
    }, heartbeatIntervalMs);
    heartbeatTimer = timer;
    const unref = (timer as { unref?: () => void }).unref;
    if (typeof unref === 'function') unref.call(timer);
  }

  /** 活动执行期间的派发/槽位续租：每次均重核认领身份与关联 Attempt 围栏。 */
  async function heartbeat(): Promise<{ renewed: number; unchanged: number; quarantined: number; failed: number }> {
    const outcome = { renewed: 0, unchanged: 0, quarantined: 0, failed: 0 };
    for (const [attemptId, entry] of [...dispatches]) {
      try {
        if (runtimeSettlementPending(entry.projectId, entry.runId)) { outcome.unchanged += 1; continue; }
        const settled = settleRun(entry.projectId, entry.runId, entry.attempt);
        if (settled?.decision === 'released' || settled?.decision === 'absent') {
          dispatches.delete(attemptId);
          continue;
        }
        const result = session.transactWrite('WorkExecution.renewDispatch', () => {
          const renewed = dispatchSettlement.renewInTransaction({
          projectId: entry.projectId, runId: entry.runId,
          expected: { claimId: entry.claimId, claimVersion: entry.claimVersion,
            ownerId: entry.attempt.ownerId, hostInstanceId: entry.attempt.hostInstanceId },
          attempt: entry.attempt, leaseUntilUtcMs: now() + DISPATCH_LEASE_MS,
          });
          if (renewed.decision !== 'renewed' && renewed.decision !== 'unchanged') return renewed;
          const current = attempts.getAttempt(entry.projectId, attemptId);
          if (['preparing', 'executing', 'verifying'].includes(current.status)) {
            const identity = { projectId: entry.projectId, attemptId, owner: entry.attempt.ownerId,
              hostInstanceId: entry.attempt.hostInstanceId, executionVersion: entry.attempt.executionVersion };
            const held = resources.read(identity);
            if (held.leases.length) {
              const occupancy = resources.renewInTransaction(identity, Math.max(now() + DISPATCH_LEASE_MS,
                ...held.leases.map(lease => lease.leaseUntilUtcMs)));
              if (occupancy.leases.some(lease => lease.state !== 'held')) {
                return { ...renewed, decision: 'quarantined' as const, reason: 'claim_quarantined' as const };
              }
            }
          }
          return renewed;
        });
        if (result.decision === 'renewed') outcome.renewed += 1;
        else if (result.decision === 'unchanged') outcome.unchanged += 1;
        else {
          outcome.quarantined += 1;
          dispatches.delete(attemptId);
          settlementNotes.set(runKey(entry.projectId, entry.runId),
            { decision: 'quarantined', reason: result.reason, atUtcMs: now() });
        }
      } catch (error) {
        outcome.failed += 1;
        const reason = settlementReasonOf(error);
        // 旧代次/旧 Attempt 不再续租：保留当前归属，停止重复尝试。
        if (reason === 'stale_dispatch_identity') dispatches.delete(attemptId);
        settlementNotes.set(runKey(entry.projectId, entry.runId), { decision: 'renew_failed', reason, atUtcMs: now() });
      }
    }
    return outcome;
  }
  const runtimeAssembly = options.runtimeFactory?.({ capabilityCatalog: options.capabilityCatalog, workspaceRoots, reader: request => readers.get(request.invocationId),
    nowUtcMs: now,
    async publishDocumentContext(request, content) {
      const ref = await publishRuntimeDocumentContext(publisher, request, content);
      if (request.prompt.kind === 'planning-prompt') planningDocuments.set(request.invocationId, ref.artifactId);
      return ref;
    },
    projectResourceSelection: projectId => app.projectResourceService.snapshotForAttempt(createLocalOwnerPrincipal(), projectId),
    loadSelectedSkills: projectId => app.projectResourceService.loadSelectedSkills(createLocalOwnerPrincipal(), projectId),
    executionConfiguration(request) {
      if (request.identity.purpose !== 'work' || !('taskId' in request.identity)) return undefined;
      const attempt = attempts.getAttempt(request.projectId, request.identity.attemptId);
      if (attempt.taskId !== request.identity.taskId || attempt.executionVersion !== request.executionVersion
        || attempt.invocationId !== request.invocationId) {
        throw new StorageError('conflict', 'WorkRuntime.configuration', 'Frozen execution identity mismatch');
      }
      if (isPlanningAttemptSnapshot(attempt.inputSnapshot)) return undefined;
      return attempt.inputSnapshot.configuration === undefined ? undefined : structuredClone(attempt.inputSnapshot.configuration);
    },
    effectiveSettings(projectId) {
      return createSqliteAtomicCommandStore(session).transact('WorkRuntime.settings', tx => {
        const global = tx.getGlobalSettingsOrNull(), project = tx.getProjectSettingsOrNull(projectId);
        return mergeEffectiveSettings({ global: global && { scopeRevision: global.revision, payload: global.payload },
          project: project && { scopeRevision: project.revision, payload: project.payload } });
      });
    },
    bindPlanningTool(request) {
      if (request.identity.purpose !== 'work' || request.prompt.kind !== 'planning-prompt' || !readers.has(request.invocationId)) {
        throw new PublicError('forbidden', 'planning.candidate.submit');
      }
      const identity = request.identity;
      const principal = createLocalOwnerPrincipal();
      const issuedAt = now();
      let bindingReason = 'planning_binding_not_current';
      const binding = (requireExecuting = true): WorkAccessBinding | null => {
        const current = attempts.getAttempt(request.projectId, identity.attemptId);
        if (!isPlanningAttemptSnapshot(current.inputSnapshot)) { bindingReason = 'planning_snapshot_missing'; return null; }
        if (requireExecuting ? current.status !== 'executing' : !['preparing', 'executing'].includes(current.status)) {
          bindingReason = 'planning_attempt_not_executing'; return null;
        }
        if (current.projectId !== request.projectId || current.featureId !== request.featureId
          || current.taskId !== identity.taskId || current.runId !== identity.runId
          || current.invocationId !== request.invocationId || current.executionVersion !== request.executionVersion
          || current.owner !== request.owner.principalId || current.hostInstanceId !== request.owner.hostInstanceId) {
          bindingReason = 'planning_identity_changed'; return null;
        }
        const held = resources.read({ projectId: request.projectId, attemptId: identity.attemptId,
          owner: current.owner, hostInstanceId: current.hostInstanceId, executionVersion: current.executionVersion });
        if (!held.leases.length || held.leases.some(lease => lease.state !== 'held' || lease.leaseUntilUtcMs <= now())) {
          bindingReason = 'planning_lease_not_current'; return null;
        }
        return { principal, projectId: request.projectId, hostInstanceId: current.hostInstanceId,
          identity, invocationId: request.invocationId, executionVersion: current.executionVersion,
          nowUtcMs: now(), strategy: request.strategy };
      };
      const initial = binding(false);
      if (!initial) throw new PublicError('forbidden', 'planning.candidate.submit');
      const search = readers.get(request.invocationId)?.list().some(ref => ref.locator.startsWith('managed-documents/contexts/'))
        ? createPlanningDocumentSearch(app.dataRoot, request.projectId, request.featureId) : undefined;
      const channel = createWorkToolChannel({ atomicStore: createSqliteAtomicCommandStore(session, { nowUtcMs: now }), attempts, dag,
        verifier,
        candidates: { async validateCandidates() { throw new PublicError('forbidden', 'planning.candidate.submit'); } },
        currentBinding: () => binding(),
        candidateContext() { throw new PublicError('forbidden', 'planning.candidate.submit'); },
        planning: { publisher, invocationDocuments: () => planningDocuments.get(request.invocationId), opened: search?.opened },
      });
      const declaration = { schemaVersion: 1, runtime: request.strategy.runtime, provider: request.strategy.provider, model: request.strategy.model,
        context: { grantId: randomUUID(), principalId: principal.principalId, projectId: request.projectId,
          hostInstanceId: initial.hostInstanceId, identity, invocationId: request.invocationId,
          executionVersion: request.executionVersion, issuedAtUtcMs: issuedAt, expiresAtUtcMs: issuedAt + request.limits.timeoutMs,
          operations: ['planning.candidate.submit'] },
        authentication: { kind: 'environment', sourceRef: randomUUID(), pluginId: null, environmentRefs: [] }, resources: [] };
      // Runner launch precedes the durable started event. Issue the actual grant
      // only when the first tool request sees a currently executing Attempt.
      let activeBridge: WorkToolBridge | undefined;
      let revoked = false;
      return {
        revoke() { revoked = true; activeBridge?.revoke(); },
        async documents(input: unknown) {
          if (!search || revoked || !binding()) throw new PublicError('forbidden', 'work.tools.invoke');
          const result = await search.request(input);
          if (revoked || !binding()) throw new PublicError('forbidden', 'work.tools.invoke');
          return result;
        },
        async invoke(input) {
          if (revoked) throw new PublicError('forbidden', 'planning.candidate.submit');
          if (!activeBridge) {
            const live = binding();
            if (!live) throw new PublicError('forbidden', 'planning.candidate.submit', undefined, { details: { reason: bindingReason } });
            activeBridge = channel.bind(declaration, live);
          }
          return activeBridge.invoke(input);
        },
      };
    },
    async commitCommandIdentity(processIdentity, request) {
      if (request.identity.purpose !== 'work') throw new TypeError('Work identity required');
      const work = request.identity;
      const confirmation = session.transactWrite('WorkRuntime.confirmCommandIdentity', () => resources.confirmLaunchInTransaction({
        projectId: request.projectId, attemptId: work.attemptId, owner: request.owner.principalId,
        hostInstanceId: request.owner.hostInstanceId, executionVersion: request.executionVersion,
      }, processIdentity));
      if (!confirmation.authorized) throw new PublicError('conflict', 'execution.start');
      return { launchId: processIdentity.launchId };
    } });
  const registry = createStaticRuntimeRegistry(runtimeAssembly?.entries ?? [], options.capabilityCatalog);
  type Route = NonNullable<ReturnType<WorkFailureRoutingAssembly['select']>>;
  const preparedRoutes = new Map<string, Route>();
  const routes = new Map<string, Route>();
  let consumeFallbackClaim: (claim: TaskClaimReceipt) => Promise<void>;
  const fallbackSwitch = createSqliteRuntimeFallbackSwitchService(session, {
    workspaceAuthority: app.workWorkspaceAuthority, stopVerifier: resourcesStopVerifier(), nowUtcMs: now,
  });
  const probeAssembly = runtimeAssembly?.inferencePreflight;
  const probePolicy = resolveRuntimeInferencePreflightPolicy(probeAssembly?.policy);
  const probeCancellation = new AbortController();
  const probes = new Map<string, ReturnType<typeof createRuntimeInferencePreflight>>();
  async function checkInference(projectId: string, runId: string, taskId: string, config: unknown) {
    if (!probePolicy.enabled) return;
    const strategy = validateRuntimeStrategy(config, { operation: 'WorkRuntime.inferencePreflight' }, 'strategy');
    const selection = probeAssembly!.select({ projectId, runId, taskId, strategy });
    if (stableStringify(selection.strategy) !== stableStringify(strategy)) {
      throw new StorageError('conflict', 'WorkRuntime.prepare', 'Probe strategy differs from frozen Task strategy', {
        details: { reason: 'inference_preflight_strategy_mismatch' },
      });
    }
    let probe = probes.get(projectId);
    if (!probe) {
      probe = createRuntimeInferencePreflight({ ...probeAssembly!, policy: probePolicy, nowUtcMs: now, promptTemplates: loadBuiltinPromptTemplates(),
        async audit(record) {
          const body = Buffer.from(JSON.stringify(record));
          await publisher.publishArtifact({ projectId, kind: 'inference_preflight', mediaType: 'application/json',
            expectedHash: createHash('sha256').update(body).digest('hex'),
            locator: `inference-preflight/${record.probeId}/${randomUUID()}.json`, content: [body] });
        },
      });
      if (probes.size >= 256) probes.delete(probes.keys().next().value!);
      probes.set(projectId, probe);
    }
    const decision = await probe.check(selection, probeCancellation.signal);
    if (!decision.dispatchAllowed) throw new StorageError('conflict', 'WorkRuntime.prepare', 'Inference preflight blocked dispatch', {
      details: { reason: `inference_preflight_${decision.reason}` },
    });
  }
  const inputBinding = createExecutionInputBindingService({ artifacts: app.artifactStore, verifier, attempts, resources,
    workspaceAuthority: app.workWorkspaceAuthority, workspaceRoots, publisher, nowMs: now,
    ...(app.runtimeRecoveryCatalog === undefined ? {} : { recoveryCatalog: app.runtimeRecoveryCatalog }),
    ...(app.runtimeRecovery === undefined ? {} : { recovery: app.runtimeRecovery }) });
  const retention = createWorkspaceRetentionService({
    stopVerifier: resourcesStopVerifier(),
    store: createSqliteWorkspaceRetentionStore(session, { resources, workspaceAuthority: app.workWorkspaceAuthority, nowUtcMs: now }),
    async publishEvidence(projectId, operationId, evidence) {
      const body = Buffer.from(JSON.stringify(evidence));
      return (await publisher.publishArtifact({ projectId, kind: 'workspace_evidence', mediaType: 'application/json',
        expectedHash: createHash('sha256').update(body).digest('hex'), locator: `evidence/${operationId}.json`, content: [body] })).artifact.id;
    },
  });
  const executionWorkspaceRetainer = createExecutionWorkspaceRetainer({ workspaces: createSqliteWorkspaceAccess(session, { resources, nowUtcMs: now }), retention });
  /**
   * DAG / F-002：planning 占用释放（无 managed workspace 行的专用路径）。
   * 纪律与 Workspace.retain 相同：受信停止证据（execution.stopVerifier——同一
   * 监督上下文的停止确认或未启动证明）核验通过才释放三组租约；证据过期/无法
   * 核验时隔离不释放。发布 planning 专属证据制品绑定释放决策；幂等重入对已
   * 释放（零租约）直接返回。不修改任何 Feature 编码工作区状态。
   */
  async function retainPlanningOccupancy(input: import('../application/execution-supervision.js').ExecutionRetentionInput): Promise<void> {
    const snapshot = resources.read(input.identity);
    if (snapshot.leases.length === 0) return;
    const stopToken = await resourcesStopVerifier().verify(snapshot);
    const digest = createHash('sha256').update(JSON.stringify([
      'planning-occupancy-retention', input.identity.projectId, input.identity.attemptId, input.identity.executionVersion,
    ])).digest('hex');
    const operationId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const body = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'planning-occupancy-retention', operationId,
      identity: input.identity, runId: input.runId, taskId: input.taskId, featureId: input.featureId,
      reason: input.reason, evidenceRefs: [input.evidenceRef], stop: stopToken === null ? 'unknown' : 'confirmed' }));
    await publisher.publishArtifact({ projectId: input.identity.projectId, kind: 'workspace_evidence', mediaType: 'application/json',
      expectedHash: createHash('sha256').update(body).digest('hex'), locator: `evidence/${operationId}.json`, content: [body] });
    session.transactWrite('WorkExecution.planningRetain', () => {
      const fresh = resources.read(input.identity);
      if (fresh.leases.length === 0) return;
      if (stopToken === null) resources.quarantineInTransaction(input.identity);
      else resources.releaseStoppedInTransaction(input.identity, stopToken);
    });
  }
  execution = createExecutionService({ runStopModel: true, atomic: createSqliteAtomicCommandStore(session, { nowUtcMs: now }), resources, sessions, attempts, dag,
    inputBinding: { async bind(input) { const bound = await inputBinding.bind(input); readers.set(bound.request.invocationId, bound.reader); return bound; } },
    runtime: createRuntimeExecutionService({ configuration: options.capabilityCatalog, registry }),
    settlement: createRuntimeSettlementService({ publisher, attempts, dag, sessions,
      validatePlanningResult: createPlanningResultValidator(session, verifier, now),
      lifecycle: createSqliteAttemptLifecycleStore(session, { workspaceAuthority: app.workWorkspaceAuthority, nowUtcMs: now }) }),
    recorder: createWorkEvidenceRecorder({ publisher, verifier, sessions, recordingMode: options.recordingMode,
      effectiveLimits: { version: 1, recorder: recordingPolicy.recorder, publish: recordingPolicy.publish },
      recording: { store: createSqliteWorkRecordingStore(session, { nowUtcMs: now, maintenanceGate: app.maintenanceGate }), nowUtcMs: now,
        publisher: createWorkRecordingPublisher({ artifacts: publisher, limits: recordingPolicy.publish }) },
      limits: recordingPolicy.recorder }),
    ...(options.shutdownSafeProbe === undefined ? {} : { shutdownSafeProbe: options.shutdownSafeProbe }),
    eventIdentityPrefix: runtimeAssembly?.eventIdentityPrefix ?? (() => 'unregistered.'),
    ...(runtimeAssembly?.prepareRequest === undefined ? {} : { prepareRuntimeRequest: runtimeAssembly.prepareRequest }),
    nowUtcMs: now,
    supervision: { stopWaitMs: 2_000, drainWaitMs: 2_000, closeWaitMs: 5_000,
      /* DAG / F-002：planning Attempt 无 managed workspace 行——编码工作区保留
       * 路径对其 fail-closed（managed_workspace_missing）。planning 走专用占用
       * 释放：同一受信停止证据核验后原子的释放/隔离三组租约，不触碰任何
       * Feature 编码工作区事实。 */
      retain: async (input) => {
        const attempt = attempts.getAttempt(input.identity.projectId, input.identity.attemptId);
        if (attempt.runId !== input.runId || attempt.taskId !== input.taskId) {
          throw new StorageError('conflict', 'WorkExecution.retain', 'Attempt scope mismatch');
        }
        if (isPlanningAttemptSnapshot(attempt.inputSnapshot)) {
          await retainPlanningOccupancy(input);
          return;
        }
        await executionWorkspaceRetainer(input);
      },
      async routeFailure(input) {
        const work = input.request.identity;
        if (work.purpose !== 'work') return false;
        const route = routes.get(work.attemptId);
        routes.delete(work.attemptId);
        if (!route || quiescing || input.control && input.control.reason !== 'runtime_failed'
          || input.result.status !== 'fulfilled' || input.result.value.terminal !== 'failed'
          || input.recording?.status !== 'fulfilled' || input.recording.value.status !== 'complete') return false;
        const identity = { projectId: input.request.projectId, attemptId: work.attemptId,
          owner: input.request.owner.principalId, hostInstanceId: input.request.owner.hostInstanceId,
          executionVersion: input.request.executionVersion };
        const previous = attempts.getAttempt(identity.projectId, work.attemptId);
        const failure = classifyRuntimeExecutionResult(input.result.value, {
          errorChain: [{ source: 'sdk', code: input.result.value.reason === 'temporary_server_failure' ? 'server_error' : input.result.value.reason ?? 'unknown',
            message: (input.result.value.reason ?? 'unknown').replace(/_/g, ' ') }],
        });
        if (failure.category === null) return false;
        const pause = (reason = 'all_candidates_unavailable') => {
          const view = dag.readTaskDagView(identity.projectId, work.runId);
          if (view.facts.find(fact => fact.taskId === work.taskId)?.executionVersion !== identity.executionVersion
            || view.run.pauseRequestedAtUtcMs !== null || view.batch.pauseRequestedAtUtcMs !== null) return;
          if (view.run.status === 'running') {
            fallbackSwitch.stop({ pause: { projectId: identity.projectId, targetKind: 'run', targetId: work.runId,
              expectedRevision: view.run.revision }, reason: 'all_candidates_unavailable' });
          } else if (view.run.status !== 'paused' || view.run.reason !== 'runtime_failed') return;
          store.recordRunReason(identity.projectId, work.runId, reason);
        };
        try {
          const authorization: Record<string, 'authorized' | 'denied'> = {};
          for (const candidate of route.plan.fallbacks) {
            authorization[candidate.source] = await observeWithin(runtimeAssembly!.failureRouting!.authorize({
              projectId: identity.projectId, runId: work.runId, taskId: work.taskId,
              source: candidate.source, strategy: candidate.strategy }), 2_000) === true ? 'authorized' : 'denied';
          }
          const decision = decideRuntimeFallback({ plan: route.plan, failure: { category: failure.category, reason: failure.reason },
            previousFailures: previous.inputSnapshot.runtimeFallback?.previousFailures ?? [], sameAttemptRetryExhausted: true,
            nowUtcMs: now(), capabilities: options.capabilityCatalog, registry, authorization });
          if (decision.mode === 'stop') { pause(decision.stopReason); return false; }
          await checkInference(identity.projectId, work.runId, work.taskId, decision.strategySnapshot);
          if (quiescing || await observeWithin(runtimeAssembly!.failureRouting!.authorize({ projectId: identity.projectId, runId: work.runId,
            taskId: work.taskId, source: decision.strategySource, strategy: decision.strategySnapshot }), 2_000) !== true) { pause('fallback_not_authorized'); return false; }
          const stopEvidence = await execution.stopVerifier.verify(resources.read(identity));
          if (stopEvidence === null) { pause(); return false; }
          const binding = await app.stateStore.getRepositoryBinding(identity.projectId);
          /* DAG / F-002：planning 换模续跑同样定位 planning 专用工作区
           * （不绑定 Feature 编码 worktree 资源键）。 */
          const workspace = input.request.prompt.kind === 'planning-prompt'
            ? await app.workWorkspaceAuthority.locatePlanningWorkspace(binding, input.request.featureId)
            : await app.workWorkspaceAuthority.verifyPreparation(binding, input.request.featureId);
          const view = dag.readTaskDagView(identity.projectId, work.runId);
          if (quiescing) { pause(); return false; }
          const switched = fallbackSwitch.switch({ switchKey: randomUUID(), projectId: identity.projectId,
            runId: work.runId, taskId: work.taskId, oldAttempt: { attemptId: work.attemptId, owner: identity.owner,
              hostInstanceId: identity.hostInstanceId, executionVersion: identity.executionVersion },
            newOwner: owner, newHostInstanceId: hostInstanceId, workspace, stopEvidence, authorized: true, decision: { mode: 'switch', triggerCategory: decision.triggerCategory,
              previousFailures: decision.previousFailures, strategySource: decision.strategySource, strategySnapshot: decision.strategySnapshot },
            leaseUntilUtcMs: Math.min(now() + 60_000, previous.leaseUntilUtcMs, view.batch.deadlineAtUtcMs),
            policyVersion: route.policyVersion, capabilityEvidence: route.capabilityEvidence, inputSnapshot: previous.inputSnapshot });
          const index = route.plan.fallbacks.findIndex(candidate => candidate.source === decision.strategySource);
          routes.set(switched.receipt.attempt.id, { ...route, plan: { ...route.plan,
            preferred: route.plan.fallbacks[index]!, fallbacks: route.plan.fallbacks.slice(index + 1) } });
          // The transaction has transferred ownership. Startup failure belongs to the new Attempt.
          void consumeFallbackClaim(switched.receipt).catch(() => undefined);
          return true;
        } catch (error) {
          const candidate = error instanceof StorageError && typeof error.details?.reason === 'string' ? error.details.reason : '';
          const reason = /^[a-z][a-z0-9_]{0,95}$/.test(candidate) ? candidate : 'fallback_routing_failed';
          pause(reason);
          return false;
        }
      } },
  });
  const active = new Set<string>();
  const verifying = new Set<string>();
  const cancelRequested = new Set<string>();
  const planningPreparation = new Map<string, Promise<void>>();
  const pending = () => [...new Set([...active, ...(
    session.database.prepare(`SELECT DISTINCT l.owner_id FROM workspace_leases l
      JOIN attempts a ON a.id = l.owner_id
      LEFT JOIN sessions s ON s.id = a.session_id
      WHERE a.host_instance_id = ? AND (s.status IS NULL OR s.status <> 'stopped' OR s.result_ref IS NULL)`)
      .all(hostInstanceId) as { owner_id: string }[]
  ).map(row => row.owner_id)])];
  async function reconcileCompletedActivities(budgetMs = 1000): Promise<void> {
    if (!options.shutdownSafeProbe) return;
    const deadline = performance.now() + budgetMs;
    const completedIdentity = (attemptId: string): WorkResourceIdentity | null => {
      if (runtimeCompletions.has(attemptId) || verifying.has(attemptId)) return null;
      const row = session.database.prepare(`SELECT a.project_id,a.owner_id,a.host_instance_id,a.execution_version FROM attempts a
        JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
        JOIN sessions s ON s.project_id=a.project_id AND s.id=a.session_id AND s.attempt_id=a.id
        WHERE a.id=? AND a.status IN ('succeeded','failed') AND t.status='passed'
          AND t.execution_version=a.execution_version AND s.status='stopped' AND s.result_ref IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id AND l.owner_id=a.id)`)
        .get(attemptId) as { project_id: string; owner_id: string; host_instance_id: string; execution_version: number } | undefined;
      return row ? { projectId: row.project_id, attemptId, owner: row.owner_id,
        hostInstanceId: row.host_instance_id, executionVersion: row.execution_version } : null;
    };
    // Recovery-only closeout may finish after the original consumer retained its
    // active entry. Reobserve stopped writers; never infer safety from status alone.
    for (const attemptId of [...active]) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      try {
        const identity = completedIdentity(attemptId);
        if (!identity) continue;
        const context = execution.get(identity.projectId, attemptId);
        const completion = context?.completion && await observeWithin(context.completion, remaining);
        if (!completion?.persisted || !completion.stopConfirmed) continue;
        const safe = await observeWithin(options.shutdownSafeProbe(identity), Math.max(0, deadline - performance.now()));
        if (safe === true && stableStringify(completedIdentity(attemptId)) === stableStringify(identity)) active.delete(attemptId);
      } catch { /* An inconclusive probe preserves the original activity and occupancy. */ }
    }
  }
  let quiescing = false, closed = false;
  // 仅收尾 Run 不创建编码 Attempt，但不得绕过单槽/项目 Work 门控：读取既有
  // 持久占用事实（只读、短查询），忙时由调度器保留可查询阻塞原因。
  function finalizationAdmission(projectId: string): string | null {
    const activeSlot = session.database.prepare(
      "SELECT id FROM execution_slot_claims WHERE project_id = ? AND state IN ('held', 'quarantined') AND lease_until > ? LIMIT 1",
    ).get(projectId, now());
    if (activeSlot !== undefined) return 'execution_slot_unavailable';
    const executionGate = session.database.prepare(
      "SELECT id FROM workspace_leases WHERE project_id = ? AND resource_key = 'global:execution' AND state IN ('held', 'quarantined') LIMIT 1",
    ).get(projectId);
    if (executionGate !== undefined) return 'project_execution_gate_busy';
    return null;
  }
  // P05-1 / F-005：planning 消费端口（准备/认领真实实现；消费者由装配注入，
  // 未注入时调度器保留 planning_consumer capability gap，不认领不占槽）。
  const planningClaims = createSqlitePlanningClaimStore(session, {
    maintenanceGate: app.maintenanceGate,
    workspaceAuthority: app.workWorkspaceAuthority,
    assertCanClaim() {
      // Planning claims use an isolated snapshot workspace. Their own claim
      // transaction checks held/quarantined resources; unrelated historical
      // coding recovery must not prevent a planner from being dispatched.
    },
    ...(options.nowUtcMs === undefined ? {} : { nowUtcMs: options.nowUtcMs }),
  });
  const planningViews = createSqlitePlanningContextStore(session, options.nowUtcMs === undefined ? {} : { nowUtcMs: options.nowUtcMs });
  const planningDispatchPrepare = createPlanningDispatchPrepareService({
    views: planningViews,
    planningInputs: app.planningInputPrepare,
    workspaceAuthority: app.workWorkspaceAuthority,
    repositoryBindings: { getRepositoryBinding: projectId => app.stateStore.getRepositoryBinding(projectId) },
    batchDeadline: {
      readDeadlineUtcMs: (projectId, runId) => transactSqliteConsistentRead(session, 'PlanningDispatch.deadline', () => {
        const row = session.database.prepare<[string, string], { deadline_at: number | null }>(
          'SELECT b.deadline_at FROM runs r JOIN execution_batches b ON b.project_id = r.project_id AND b.id = r.batch_id WHERE r.project_id = ? AND r.id = ?',
        ).get(projectId, runId);
        return row?.deadline_at ?? null;
      }),
    },
    taskFacts: {
      readTaskFacts: (projectId, taskId) => transactSqliteConsistentRead(session, 'PlanningDispatch.taskFacts', () => {
        const row = session.database.prepare<[string], { project_id: string; revision: number; execution_version: number }>(
          'SELECT project_id, revision, execution_version FROM tasks WHERE id = ?',
        ).get(taskId);
        if (row === undefined || row.project_id !== projectId) return null;
        return { revision: row.revision, executionVersion: row.execution_version };
      }),
    },
    owner,
    hostInstanceId,
    ...(options.nowUtcMs === undefined ? {} : { nowMs: options.nowUtcMs }),
  });
  /**
   * P05-1 / F-007 planning 认领回执消费者：以冻结 planner 策略与 F-004 规划输入
   * 发起一次标准 Work（ExecutionService/受监督 Runner/Session/Recorder/启动预检
   * 全链复用；Runtime identity 保持 work）。会话开始后推进 Attempt → executing、
   * Run/Batch → running（受限工具通道准入依赖这些事实）；完成/失败经 supervision
   * 结算（候选已发布且停止/记录/终态满足才成功），再由既有派发收尾释放占用。
   * 重复唤醒不重复调用 Runtime（已启动或已结算的 Attempt 直接返回）。
   */
  async function consumePlanningExecutionClaim(receipt: import('../ports/task-claim.js').TaskClaimReceipt,
    ref: { readonly projectId: string; readonly runId: string }): Promise<void> {
    const attempt = receipt.attempt;
    // 幂等：重复唤醒/丢失唤醒补扫对已启动（beginLaunch 已授权）或已结算的
    // planning Attempt 不再启动 Runtime（claimKey 重放由调度器/认领存储承担）。
    const current = attempts.getAttempt(attempt.projectId, attempt.id);
    if (attempt.projectId !== ref.projectId || attempt.runId !== ref.runId
      || !isPlanningAttemptSnapshot(current.inputSnapshot)
      || current.status !== 'preparing' || current.executionStage !== 'preflight' || current.invocationId !== null) {
      dispatches.delete(attempt.id);
      return;
    }
    const identity = { projectId: attempt.projectId, attemptId: attempt.id, owner: attempt.owner,
      hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    const fence: DispatchAttemptFence = { attemptId: attempt.id, executionVersion: attempt.executionVersion,
      ownerId: attempt.owner, hostInstanceId: attempt.hostInstanceId };
    if (receipt.dispatch !== undefined) {
      dispatches.set(attempt.id, { projectId: attempt.projectId, runId: attempt.runId,
        claimId: receipt.dispatch.claimId, claimVersion: receipt.dispatch.claimVersion, slotId: receipt.dispatch.slotId,
        attempt: fence });
      scheduleHeartbeat();
    }
    active.add(attempt.id);
    runtimeCompletions.set(attempt.id, runKey(attempt.projectId, attempt.runId));
    let finishPreparation!: () => void;
    planningPreparation.set(attempt.id, new Promise<void>(resolve => { finishPreparation = resolve; }));
    try {
      /* 冻结 planner 策略（planning Task executionConfig 副本）+ 行级事实/摘要重核。 */
      const taskRow = session.database.prepare<[string], { kind: string; status: string; execution_version: number;
        execution_config: string; config_source: string; config_source_key: string | null }>(
        'SELECT kind, status, execution_version, execution_config, config_source, config_source_key FROM tasks WHERE id = ?',
      ).get(attempt.taskId);
      if (taskRow === undefined || taskRow.kind !== 'planning' || taskRow.status !== 'running'
        || taskRow.execution_version !== attempt.executionVersion) {
        throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Planning Task drift rejected the launch', {
          details: { reason: 'planning_identity_mismatch' },
        });
      }
      const configJson = JSON.parse(taskRow.execution_config) as Record<string, unknown>;
      const config = validateTaskExecutionConfig(configJson, 'PlanningRuntime.prepare');
      if (computePlanningStrategyCopyDigest({ executionConfig: configJson,
        configSource: taskRow.config_source, configSourceKey: taskRow.config_source_key })
        !== current.inputSnapshot.digests.strategyCopyDigest) {
        throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Frozen planner strategy copy drifted', {
          details: { reason: 'strategy_copy_changed' },
        });
      }
      if (!registry.resolve(config.runtime)) {
        throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Runtime adapter is not installed', {
          details: { reason: 'runtime_not_found' },
        });
      }
      const { schemaVersion: _schema, maxCodeAttempts: _attempts, workTimeoutMs: _work, toolTimeoutMs: _tool,
        fallbacks: _fallbacks, fallbackPolicy: _policy, ...strategy } = config;

      /* 工作区（DAG / F-002）：planning 不创建、也不复用 Feature 编码 worktree。
       * 代码快照 = 规划输入冻结基线的 detached worktree（受控 planning 目录，
       * 无编码分支、无 managed_workspaces 行；认领租约绑定 planning 专用
       * workspace 资源键）。已存在的旧规划工作区留给 F-003 迁移入口，不在此
       * 复用；准备失败结构化结算 preparation_failed，不回退编码工作区。 */
      const planningBaseline = current.inputSnapshot.codeBaseline;
      if (planningBaseline === undefined) {
        throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Planning snapshot has no frozen code baseline', {
          details: { reason: 'planning_code_baseline_missing' },
        });
      }
      const binding = await app.stateStore.getRepositoryBinding(attempt.projectId);
      let planningCanonicalPath: string;
      const preparation = createPlanningPreparationJournal(session, attempt, now);
      preparation.begin();
      try {
        planningCanonicalPath = (await planningWorkspacePreparer.ensure({
          binding, featureId: attempt.featureId, headCommit: planningBaseline.headCommit,
          recordProcess: preparation.process, recordStop: preparation.stop,
          admit: () => {
            const freshAttempt = attempts.getAttempt(attempt.projectId, attempt.id);
            if (freshAttempt.executionVersion !== attempt.executionVersion || freshAttempt.status !== 'preparing') {
              throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Planning attempt fenced during workspace preparation', {
                details: { reason: 'planning_identity_mismatch' },
              });
            }
          },
        })).canonicalPath;
      } catch (error) {
        const reason = error instanceof PlanningSnapshotWorkspaceError ? error.reason
          : error instanceof CommandProcessError ? error.reason : 'planning_workspace_unavailable';
        throw new StorageError('conflict', 'PlanningRuntime.prepare', 'Planning snapshot workspace preparation failed', {
          details: { reason },
          ...(error instanceof Error ? { cause: error } : {}),
        });
      } finally { preparation.finish(); }
      const authority = app.workWorkspaceAuthority;
      const workspace = await (authority.verifyPlanning?.(binding, planningCanonicalPath)
        ?? authority.verify(binding, planningCanonicalPath));
      const view = dag.readTaskDagView(attempt.projectId, attempt.runId);
      const nowMs = now();
      const batchDeadline = Math.min(view.batch.deadlineAtUtcMs, view.batch.budgetSnapshot.batch.deadlineUtcMs);
      // The dispatch lease is a renewable ownership claim, not the Planner's
      // Session deadline. Capping the first Runtime request by leaseUntil made
      // every planning Session expire after the default 60-second lease even
      // when executionLimits.workTimeoutMs was configured higher.
      const sessionLimit = config.workTimeoutMs ?? DEFAULT_WORK_TIME_LIMIT_MS;
      const deadlines = resolveExecutionDeadlines({
        nowUtcMs: nowMs,
        sessionTimeLimitMs: Math.max(1, sessionLimit),
        toolTimeLimitMs: config.toolTimeoutMs ?? DEFAULT_TOOL_TIME_LIMIT_MS,
        runStartedAtUtcMs: view.run.startedAtUtcMs,
        runElapsedMs: runElapsedMs(view.run, nowMs),
        runTimeLimitMs: view.run.runTimeLimitMs,
        batchDeadlineUtcMs: batchDeadline,
      });
      if (deadlines.expired || deadlines.remainingMs < WORK_TIMEOUT_MS_MIN) {
        throw new StorageError('conflict', 'PlanningRuntime.start', 'Execution deadline has already been reached', {
          details: { reason: deadlines.expiredLayers.includes('run') || deadlines.remainingMs <= 0
            ? 'run_time_exhausted' : 'deadline_exhausted' },
        });
      }

      /* 发起一次 Work：Runtime identity 保持 work；认证/资源预检随工厂
       * prepareRequest（prepareAccess）复用，不引入 Durable 或托管 Chat。
       * P05-1 / F-010：同一未完成 planning Task 的会话策略——首次 Attempt 显式
       * 新会话；重启核对后的 resume Attempt 默认 auto（conversation）：无受信
       * 原生归档来源或能力未验证时由输入绑定按授权政策降级新会话并记录原因
       * （绑定证据 recovery 记录）；required 只能经恢复来源显式给出，能力不足
       * 时在绑定层明确拒绝启动（不降级）。新进程启动由既有预算记账，活进程
       * 重连不重复计启动；原生续聊不等于检查点工具可重放。 */
      const priorAttempts = attempts.listTaskAttempts(attempt.projectId, attempt.taskId)
        .filter(entry => entry.id !== attempt.id);
      const planningRecovery = priorAttempts.length === 0
        ? { mode: 'new' as const }
        : { mode: 'auto' as const, kind: 'conversation' as const };
      if (cancelRequested.delete(attempt.id)) {
        // Workspace preparation has returned, including stop confirmation for its Git commands.
        // This owner still holds the preflight claim and has not called execution.start.
        const body = Buffer.from(JSON.stringify({ ...identity, runtimeStarted: false }));
        const evidence = await publisher.publishArtifact({
          projectId: attempt.projectId, kind: 'planning-preflight-cancel', mediaType: 'application/json',
          expectedHash: createHash('sha256').update(body).digest('hex'),
          locator: `planning/stop/${attempt.id}/${attempt.executionVersion}.json`,
          content: [body],
        });
        createSqliteAtomicCommandStore(session).transact('PlanningRuntime.cancelBeforeLaunch', tx => {
          planningLifecycle.applyPreparationFailureInTransaction(tx, { ...identity, taskId: attempt.taskId,
            runId: attempt.runId, notificationId: `planning-preflight-cancel-${attempt.id}`,
            kind: 'preparation_failed', errorKind: 'workspace', evidenceRef: evidence.artifact.id }, 'unstarted');
        });
        runtimeCompletions.delete(attempt.id);
        dispatches.delete(attempt.id);
        active.delete(attempt.id);
        return;
      }
      const started = await execution.start({
        claim: receipt, workspace,
        sessionId: receipt.launch?.sessionId ?? randomUUID(),
        ...(receipt.launch === undefined ? {} : { invocationId: receipt.launch.invocationId, parentSessionId: receipt.launch.parentSessionId }),
        strategy,
        permissions: { ...TRUSTED_PROJECT_PERMISSIONS_READER({ projectId: attempt.projectId, featureId: attempt.featureId, taskId: attempt.taskId }), isolation: 'trusted_project' },
        limits: {
          timeoutMs: Math.max(1, deadlines.remainingMs),
          toolTimeoutMs: Math.max(1, Math.min(deadlines.toolTimeoutMs ?? DEFAULT_TOOL_TIME_LIMIT_MS, deadlines.remainingMs)),
          maxEvents: 10_000,
          maxOutputBytes: 8_000_000,
        },
        recovery: planningRecovery, cwdRoot: 'managed-work',
      });

      /* 会话已开始：Attempt → executing、Run/Batch queued → running（受限工具
       * 通道按这些事实准入；短会话可能已先结算，届时跳过推进不伪造状态）。 */
      const afterStart = attempts.getAttempt(attempt.projectId, attempt.id);
      if (afterStart.status === 'preparing' && afterStart.executionStage === 'runtime') {
        try {
          planningLifecycle.apply({ ...identity, taskId: attempt.taskId, runId: attempt.runId,
            notificationId: `planning-execution-started-${attempt.id}`, kind: 'executing' });
        } catch (error) {
          const settled = attempts.getAttempt(attempt.projectId, attempt.id);
          if (settled.status === 'preparing') throw error;
        }
      }
      if (cancelRequested.delete(attempt.id)) void execution.cancel(identity).catch(() => undefined);
      void started.context.completion!.then(result => {
        runtimeCompletions.delete(attempt.id);
        if (result.shutdownSafe === true || (result.stopConfirmed && result.persisted && result.error === null)) active.delete(attempt.id);
        readers.delete(started.context.request.invocationId);
        planningDocuments.delete(started.context.request.invocationId);
        dispatches.delete(attempt.id);
        // 完成/失败/取消共用同一结算入口：释放与否由持久事实决定。
        settleRun(attempt.projectId, attempt.runId, fence);
        // 终态事件已提交后立即提示通知运行时；wake 只是内存优化，周期补扫仍是兜底。
        try { options.notificationWake?.(); } catch { /* 通知唤醒不改变业务结算结果。 */ }
      }, () => { runtimeCompletions.delete(attempt.id); settleRun(attempt.projectId, attempt.runId, fence); });
    } catch (error) {
      runtimeCompletions.delete(attempt.id);
      cancelRequested.delete(attempt.id);
      dispatches.delete(attempt.id);
      active.delete(attempt.id);
      // 启动不确定性保留可查询原因（与编码 consumeClaim 同一纪律；失败结算
      // 已由 ExecutionService 的 rejectLaunch/settlement 路径承担）。
      store.recordRunReason(attempt.projectId, attempt.runId, 'not_ready');
      throw error;
    } finally {
      planningPreparation.delete(attempt.id);
      finishPreparation();
    }
  }

  const featureCloseout = options.featureCloseoutFactory?.({ ownerId: owner, hostInstanceId });
  const taskVerification = options.taskVerificationFactory?.({ ownerId: owner, hostInstanceId });
  const finalization = options.finalizationFactory?.({ ownerId: owner, hostInstanceId });
  const finalizationExecution = options.finalizationExecution ?? finalization?.execution;
  const finalizationCompletion = options.finalizationCompletion ?? finalization?.completion;
  // Only unrelated workspace reconciliation can coexist with isolated planning.
  const scanBlocked = () => options.startupRecovery.blocked()
    && options.startupRecovery.state().reason !== 'workspace_reconciliation_required';
  const scheduler = createWorkScheduler({ store, featureDag, shouldScheduleRun: run =>
      !quiescing && !scanBlocked() && (!options.startupRecovery.blocked() || run.purpose === 'plan'),
    dag: { evaluate: (projectId, runId) => evaluateTaskDag(dag.readTaskDagView(projectId, runId), now()) },
    ...(options.integration?.consumeRepairForRun === undefined ? {} : { integrationRepair: { consume: (ref: {projectId:string;runId:string}) => options.integration!.consumeRepairForRun!(ref.projectId,ref.runId) } }),
    ...(featureCloseout === undefined ? {} : { onHandoff: async (handoff: { projectId: string; runId: string }) => {
      const result = await featureCloseout.execute(handoff);
      settleRun(handoff.projectId, handoff.runId);
      try { options.deliveryWake?.(); } catch { /* Durable Batch scan compensates a lost wakeup. */ }
      try { options.notificationWake?.(); } catch { /* notification is not business settlement */ }
      return result;
    } }),
    claims: app.taskClaims,
    admission: { check: ref => {
      const run = session.database.prepare('SELECT purpose FROM runs WHERE project_id=? AND id=?').get(ref.projectId, ref.runId) as { purpose: string } | undefined;
      return run?.purpose === 'plan' ? null : finalizationAdmission(ref.projectId);
    } },
    beforeRun: async ref => { settleRun(ref.projectId, ref.runId); await options.integration?.ensure(ref.projectId,ref.runId); },
    ...(finalizationExecution === undefined ? {} : {
      finalization: {
        async execute(handoff: { readonly projectId: string; readonly runId: string }) {
          try {
            const observed = options.onRunEntered?.(handoff);
            if (observed && typeof (observed as PromiseLike<unknown>).then === 'function') void Promise.resolve(observed).catch(() => {});
          } catch { /* Observation cannot change finalization invocation or its outcome. */ }
          const result = await finalizationExecution!.execute({ projectId: handoff.projectId, runId: handoff.runId });
          return {
            recordHandoff: result.status === 'verification_passed'
              || result.status === 'verification_failed'
              || result.status === 'invalidated',
          };
        },
      },
    }),
    ...(finalizationCompletion === undefined ? {} : {
      finalizationCompletion: {
        async execute(handoff: { readonly projectId: string; readonly runId: string }) {
          const result = await finalizationCompletion!.execute({ projectId: handoff.projectId, runId: handoff.runId });
          settleRun(handoff.projectId, handoff.runId);
          try { options.deliveryWake?.(); } catch { /* Durable Batch scan compensates a lost wakeup. */ }
          return result;
        },
      },
    }),
    // P05-1 / F-005：planning Run 按 purpose 路由（准备/重核在事务外，认领自有
    // 短事务，消费只在回执提交后）。F-007：优先使用受信注入的消费者；否则在
    // 装配了 Runtime 工厂时接入内部真实执行（复用标准 ExecutionService 链路）；
    // 两者皆缺时保留 planning_consumer capability gap，不认领不占槽。
    ...(options.planningExecution === undefined && options.runtimeFactory === undefined ? {} : {
      planning: {
        isRunning: (ref: { readonly projectId: string; readonly runId: string }) =>
          planningViews.readPlanningInputPreparationView(ref.projectId, ref.runId)?.planningTask.status === 'running',
        prepare: async (ref: { readonly projectId: string; readonly runId: string }) =>
          planningDispatchPrepare.preparePlanningClaim(ref),
        claims: planningClaims,
        consume: async (receipt: import('../ports/task-claim.js').TaskClaimReceipt,
          ref: { readonly projectId: string; readonly runId: string }) =>
          (options.planningExecution !== undefined
            ? options.planningExecution.consumePlanningClaim(receipt, ref)
            : consumePlanningExecutionClaim(receipt, ref)),
      },
    }),
    async prepareClaim({ candidate, taskId }) {
      if (isFinalizationOnlyRun(candidate.run)) {
        throw new PublicError('conflict', 'execution.start', undefined, { details: { reason: 'finalization_only_run' } });
      }
      if (quiescing || options.startupRecovery.blocked()) throw new PublicError('resource_busy', 'execution.start');
      const projectId = candidate.run.projectId;
      await options.integration?.ensure(projectId,candidate.run.id);
      const view = dag.readTaskDagView(projectId, candidate.run.id);
      const task = view.plan.tasks.find(task => task.id === taskId)!;
      const boundaryStrategy = resolveTaskRuntimeStrategy(task, view.settings, view.plan.feature);
      const boundaryConfiguration = resolveTaskConfigurationSnapshot(task, view.settings, view.plan.feature, boundaryStrategy);
      const config = validateTaskExecutionConfig(boundaryStrategy.executionConfig, 'WorkRuntime.prepare');
      if (options.taskVerificationFactory) {
        const settings = mergeEffectiveSettings({ global: view.settings.global, project: view.settings.project });
        selectFrozenTaskChecks(settings.policies.verification?.value, taskId, task.featureId);
      }
      // Check adapter availability before any claim, workspace process or debit.
      if (!registry.resolve(config.runtime)) throw new StorageError('conflict', 'WorkRuntime.prepare', 'Runtime adapter is not installed', { details: { reason: 'runtime_not_found' } });
      const { schemaVersion: _schema, maxCodeAttempts: _attempts, workTimeoutMs: _work, toolTimeoutMs: _tool,
        harness: _harness, fallbacks, fallbackPolicy, ...probeStrategy } = config;
      const selectedRoute = runtimeAssembly?.failureRouting?.select({ projectId, runId: candidate.run.id, taskId,
        strategy: probeStrategy, routing: { fallbacks, fallbackPolicy } });
      const frozenRoute = selectedRoute === undefined ? undefined : { ...structuredClone(selectedRoute),
        plan: validateRuntimeFallbackPlan(selectedRoute.plan) };
      if (frozenRoute && (frozenRoute.plan.fallbacks.length > 32
        || stableStringify(frozenRoute.plan.preferred.strategy) !== stableStringify(probeStrategy))) {
        throw new StorageError('conflict', 'WorkRuntime.prepare', 'Fallback plan differs from frozen Task strategy');
      }
      await checkInference(projectId, candidate.run.id, taskId, probeStrategy);
      const refs = [...view.plan.feature.sourceRefs, ...task.requirementsRefs];
      // F-012：同 Task 已有历史 Attempt 时构造返工输入（F-011 契约）：关联当前
      // 预生成的新 Attempt、直接上一终态 Attempt、同一 worktree 已核对现场身份
      // 与必需失败证据引用；仍按受预算的获准新代码 Attempt 记账，人工阻塞仍由
      // DAG/认领拒绝，不伪造恢复能力。
      const prior = [...attempts.listTaskAttempts(projectId, taskId)].sort((left, right) => left.number - right.number);
      let attemptId: string | undefined;
      let rework: import('../ports/context-build.js').ContextReworkInput | undefined;
      if (prior.length > 0) {
        const previous = prior[prior.length - 1]!;
        const reservation = session.database.prepare<[string, string, string], { classification: string }>(
          'SELECT classification FROM task_attempt_reservations WHERE project_id = ? AND task_id = ? AND attempt_key = ?',
        ).get(projectId, taskId, previous.id);
        const previousWasCode = reservation === undefined || reservation === null || reservation.classification === 'code';
        if (['preparing', 'executing', 'verifying'].includes(previous.status)) {
          throw new StorageError('conflict', 'WorkRuntime.prepare', 'Previous Attempt is not terminal', { details: { reason: 'previous_attempt_active' } });
        }
        if (!previousWasCode) {
          // Infrastructure failures are retried with the original frozen input;
          // they do not claim a code rework and must not consume a code attempt.
        } else if (options.readReworkScene === undefined) {
          throw new StorageError('conflict', 'WorkRuntime.prepare', 'Rework scene reader is not assembled', { details: { reason: 'rework_scene_not_assembled' } });
        } else {
          const scene = await options.readReworkScene(projectId, task.featureId);
          if (scene === null) throw new StorageError('conflict', 'WorkRuntime.prepare', 'Rework workspace is missing', { details: { reason: 'rework_workspace_missing' } });
          attemptId = randomUUID();
          const evidenceIds = new Set<string>();
          if (previous.diagnosticRef !== null) evidenceIds.add(previous.diagnosticRef);
          if (previous.codeRef && verification.listAttemptVerificationBatches(projectId, previous.id)
            .some(batch => batch.status === 'failed' && Array.isArray(batch.environmentSummary.designFailures)))
            evidenceIds.add(previous.codeRef);
          for (const batch of verification.listAttemptVerificationBatches(projectId, previous.id)) {
            for (const check of verification.listCheckResults(projectId, batch.id)) {
              if (check.outputArtifactId !== null) evidenceIds.add(check.outputArtifactId);
            }
          }
          if (evidenceIds.size > 16) throw new StorageError('conflict', 'WorkRuntime.prepare', 'Failure evidence exceeds the rework limit', { details: { reason: 'failure_evidence_limit' } });
          if (evidenceIds.size === 0) throw new StorageError('conflict', 'WorkRuntime.prepare', 'Previous Attempt has no failure evidence', { details: { reason: 'failure_evidence_missing' } });
          const failureEvidenceRefs = await Promise.all([...evidenceIds].map(async artifactId => {
            const record = await app.artifactStore.getArtifact(projectId, artifactId);
            if (record.status !== 'ready' || record.contentHash === null || record.sizeBytes === null) {
              throw new StorageError('conflict', 'WorkRuntime.prepare', 'Failure evidence is not a ready artifact', { details: { reason: 'failure_evidence_not_ready' } });
            }
            return { projectId, artifactId: record.id, kind: record.kind, purpose: 'failure-evidence',
              version: record.version, contentHash: record.contentHash, sizeBytes: record.sizeBytes,
              locator: record.locator, mediaType: record.mediaType, origin: { kind: 'artifact' as const } };
          }));
          rework = { attemptId, previousAttemptId: previous.id, previousTaskId: taskId, scene,
            failureEvidenceRefs,
            recovery: { selection: { mode: 'new' }, decision: validateRuntimeRecoveryDecision({ mode: 'new', reasons: ['explicit_new'] }) } };
        }
      }
      const inputSnapshot = await app.executionInputPrepare.prepareExecutionInput(projectId, { featureId: task.featureId, taskId,
        items: buildRequirementInputItems(refs.map(ref => ref.artifactId)),
        ...(rework === undefined ? {} : { rework }) });
      if (stableStringify(inputSnapshot.selectedStrategy) !== stableStringify(probeStrategy)
        || inputSnapshot.configuration?.digest !== boundaryConfiguration.digest) {
        throw new StorageError('conflict','WorkRuntime.prepare','Model configuration changed during preparation',
          {details:{reason:'task_strategy_changed'}});
      }
      const binding = await app.stateStore.getRepositoryBinding(projectId);
      const workspace = await app.workWorkspaceAuthority.verifyPreparation(binding, task.featureId);
      const fact = view.facts.find(fact => fact.taskId === taskId)!;
      const claimKey = randomUUID();
      if (frozenRoute) preparedRoutes.set(claimKey, frozenRoute);
      const launch = { sessionId: randomUUID(), invocationId: randomUUID(),
        parentSessionId: prior.length > 0 && prior[prior.length - 1]!.sessionId !== null
          ? prior[prior.length - 1]!.sessionId : null };
      return { claimKey, projectId, runId: candidate.run.id, taskId, owner, hostInstanceId,
        expectedRevision: task.revision, executionVersion: fact.executionVersion,
        workspace, leaseUntilUtcMs: Math.min(now() + DISPATCH_LEASE_MS, view.batch.deadlineAtUtcMs), inputSnapshot,
        launch,
        ...(attemptId === undefined ? {} : { attemptId }) };
    },
    consumeClaim: consumeFallbackClaim = async claim => {
      const attempt = claim.attempt;
      const route = preparedRoutes.get(claim.claimKey);
      preparedRoutes.delete(claim.claimKey);
      if (route) routes.set(attempt.id, route);
      const identity = { projectId: attempt.projectId, attemptId: attempt.id, owner: attempt.owner,
        hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
      active.add(attempt.id);
      runtimeCompletions.set(attempt.id, runKey(attempt.projectId, attempt.runId));
      const fence: DispatchAttemptFence = { attemptId: attempt.id, executionVersion: attempt.executionVersion,
        ownerId: attempt.owner, hostInstanceId: attempt.hostInstanceId };
      if (claim.dispatch !== undefined) {
        // 登记派发归属用于心跳续租；续租时重核认领身份与本次 Attempt 围栏。
        dispatches.set(attempt.id, { projectId: attempt.projectId, runId: attempt.runId,
          claimId: claim.dispatch.claimId, claimVersion: claim.dispatch.claimVersion, slotId: claim.dispatch.slotId,
          attempt: fence });
        scheduleHeartbeat();
      }
      try {
        // F-012：同一 Feature 已存在受管 worktree 时复用其工作区身份（新准备操作
        // 仍用随机 operationId；journal 现场检查点按工作区的 preparationOperationId
        // 读取，Preparer 据此走复用分支并核对 directoryIdentity/expectedHead）。
        // 不凭路径或分支推断复用许可，全部经 begin/Preparer 的既有把关。
        const managed = createSqliteWorkspaceAccess(session, { resources, nowUtcMs: now })
          .readWorkspace(attempt.projectId, attempt.featureId);
        const prepared = await app.workspacePreparation.prepare({ identity, runId: attempt.runId, taskId: attempt.taskId,
          claimKey: claim.claimKey, operationId: randomUUID(), workspaceId: managed?.id ?? randomUUID() });
        if (prepared.operation.status !== 'succeeded' || prepared.workspace.status !== 'ready') throw new Error('workspace_not_ready');
        const binding = await app.stateStore.getRepositoryBinding(attempt.projectId);
        const workspace = await app.workWorkspaceAuthority.verify(binding, prepared.workspace.canonicalPath);
        const view = dag.readTaskDagView(attempt.projectId, attempt.runId);
        const task = view.plan.tasks.find(task => task.id === attempt.taskId)!;
        const frozenBody = JSON.parse(Buffer.from((await verifier.readVerifiedContent(attempt.projectId,
          attempt.inputSnapshot.group.snapshot.artifactId)).content).toString('utf8'));
        const prerequisites = validateConfirmedTaskVerificationPolicy(frozenBody.checkPolicy?.copy ?? {}, { operation: 'WorkRuntime.inputs' })
          .inputPrerequisitesByTask?.[attempt.taskId] ?? [];
        // Check the prepared workspace so missing inputs use the same durable pause for every Task.
        const inputIssues = await inspectInputPrerequisites(workspace.canonicalPath, prerequisites);
        if (inputIssues.length) {
          const body = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'execution-input-blocked',
            projectId: attempt.projectId, taskId: attempt.taskId, attemptId: attempt.id, issues: inputIssues }));
          const evidence = await publisher.publishArtifact({ projectId: attempt.projectId, kind: 'execution_input_blocked',
            mediaType: 'application/json', expectedHash: createHash('sha256').update(body).digest('hex'),
            locator: `attempts/${attempt.id}/input-blocked.json`, content: [body] });
          createSqliteAtomicCommandStore(session).transact('WorkRuntime.blockInputs', tx => {
            const result = planningLifecycle.applyPreparationFailureInTransaction(tx, { ...identity,
              taskId: attempt.taskId, runId: attempt.runId, notificationId: `input-blocked-${attempt.id}`,
              kind: 'preparation_failed', errorKind: 'input', evidenceRef: evidence.artifact.id }, 'unstarted');
            if (result.disposition !== 'applied' || !result.stopConfirmed) throw new StorageError('conflict', 'WorkRuntime.inputs', 'Unstarted identity changed');
            session.database.prepare("UPDATE tasks SET status='pending',revision=revision+1,updated_at=? WHERE project_id=? AND id=? AND execution_version=? AND status='failed'")
              .run(now(), attempt.projectId, attempt.taskId, attempt.executionVersion);
            const run = tx.getExecutionRun(attempt.projectId, attempt.runId);
            session.database.prepare("UPDATE runs SET status='paused',reason=?,revision=revision+1,updated_at=? WHERE project_id=? AND id=? AND revision=?")
              .run(inputIssues[0]!.reason, now(), attempt.projectId, attempt.runId, run.revision);
            tx.appendExecutionEvent({ projectId: attempt.projectId, eventType: 'execution.run.paused', aggregateType: 'run',
              aggregateId: attempt.runId, aggregateRevision: run.revision + 1, payload: { paused: true } });
          });
          runtimeCompletions.delete(attempt.id); active.delete(attempt.id); routes.delete(attempt.id);
          settleRun(attempt.projectId, attempt.runId, fence);
          try { options.notificationWake?.(); } catch { /* State is already durable. */ }
          return;
        }
        const config = validateTaskExecutionConfig(frozenBody.task?.executionConfig, 'WorkRuntime.start');
        const {
          schemaVersion: _,
          maxCodeAttempts: __,
          workTimeoutMs: configuredSessionLimit,
          toolTimeoutMs: configuredToolLimit,
          fallbacks: _fallbacks,
          fallbackPolicy: _fallbackPolicy,
          harness: _harness,
          ...preferredStrategy
        } = config;
        const strategy = attempt.inputSnapshot.runtimeFallback?.strategy ?? preferredStrategy;
        const nowMs = now();
        const batchDeadline = Math.min(view.batch.deadlineAtUtcMs, view.batch.budgetSnapshot.batch.deadlineUtcMs);
        // The dispatch lease is renewed by the scheduler heartbeat and is not
        // the Session deadline. The Session keeps its configured limit while
        // resource ownership is checked and renewed independently.
        const sessionLimit = resolveWorkSessionLimit(configuredSessionLimit);
        const deadlines = resolveExecutionDeadlines({
          nowUtcMs: nowMs,
          sessionTimeLimitMs: Math.max(1, sessionLimit),
          toolTimeLimitMs: configuredToolLimit ?? DEFAULT_TOOL_TIME_LIMIT_MS,
          runStartedAtUtcMs: view.run.startedAtUtcMs,
          runElapsedMs: runElapsedMs(view.run, nowMs),
          runTimeLimitMs: view.run.runTimeLimitMs,
          batchDeadlineUtcMs: batchDeadline,
        });
        // 已到期不启动新的 Runtime/工具/检查；保持既有 Run/Batch 状态供恢复诊断。
        if (deadlines.expired || deadlines.remainingMs < WORK_TIMEOUT_MS_MIN) {
          throw new StorageError('conflict', 'WorkRuntime.start', 'Execution deadline has already been reached', {
            details: { reason: deadlines.expiredLayers.includes('run') || deadlines.remainingMs <= 0
              ? 'run_time_exhausted' : 'deadline_exhausted' },
          });
        }
        const started = await execution.start({ claim, workspace, sessionId: claim.launch?.sessionId ?? randomUUID(),
          ...(claim.launch === undefined ? {} : { invocationId: claim.launch.invocationId, parentSessionId: claim.launch.parentSessionId }), strategy,
          permissions: { ...TRUSTED_PROJECT_PERMISSIONS_READER({ projectId: attempt.projectId, featureId: attempt.featureId, taskId: attempt.taskId }), isolation: 'trusted_project' },
          limits: {
            timeoutMs: Math.max(1, deadlines.remainingMs),
            toolTimeoutMs: Math.max(1, Math.min(deadlines.toolTimeoutMs ?? DEFAULT_TOOL_TIME_LIMIT_MS, deadlines.remainingMs)),
            maxEvents: 10_000,
            maxOutputBytes: 8_000_000,
          },
          recovery: attempt.inputSnapshot.recovery?.selection ?? { mode: 'new' }, cwdRoot: 'managed-work' });
        if (cancelRequested.delete(attempt.id)) void execution.cancel(identity).catch(() => undefined);
        void started.context.completion!.then(async result => {
          runtimeCompletions.delete(attempt.id);
          // The accepted Task remains active through verification and controlled commit.
          let shutdownSafe = result.shutdownSafe === true
            || (result.stopConfirmed && result.persisted && result.error === null);
          readers.delete(started.context.request.invocationId);
          routes.delete(attempt.id);
          if (result.stopConfirmed && result.persisted && result.error === null
            && attempts.getAttempt(attempt.projectId, attempt.id).status === 'verifying') {
            verifying.add(attempt.id);
            try { await taskVerification?.execute(attempt.projectId, attempt.id); }
            catch (error) {
              // Runtime stop cannot prove that a failed Verifier/commit writer stopped.
              shutdownSafe = false;
              recordTaskVerificationFailure(session, attempt, error, now());
            } finally { verifying.delete(attempt.id); }
          }
          // Verification and code rework still own the Run after Runtime completion.
          // Keep renewing until durable settlement confirms release.
          // 完成/失败/取消共用同一结算入口：是否释放由持久事实（活动 Attempt、
          // 停止/保留的占用、Run 状态）决定，不由结果 Promise 结束本身决定。
          settleRun(attempt.projectId, attempt.runId, fence);
          if (shutdownSafe) active.delete(attempt.id);
          if (!quiescing) scheduler.wake(attempt.projectId, attempt.runId);
          try { options.notificationWake?.(); } catch { /* notifications do not change settlement */ }
        }, () => { runtimeCompletions.delete(attempt.id); settleRun(attempt.projectId, attempt.runId, fence); });
      } catch (error) {
        runtimeCompletions.delete(attempt.id);
        cancelRequested.delete(attempt.id);
        dispatches.delete(attempt.id);
        let settled = attempts.getAttempt(attempt.projectId, attempt.id);
        // A completed preparation with no launch cannot leave a phantom writer
        // blocking both resume and Host shutdown. Uncertain filesystem writers
        // and committed launch identities still require independent recovery.
        const preparationPending = session.database.prepare(`SELECT id FROM workspace_operations
          WHERE project_id=? AND attempt_id=? AND status<>'succeeded' LIMIT 1`)
          .get(attempt.projectId, attempt.id);
        if (settled.status === 'preparing' && settled.executionStage === 'preflight'
          && settled.invocationId === null && settled.sessionId === null && settled.startedAtUtcMs === null
          && preparationPending === undefined && resources.read(identity).leases.every(lease => lease.processIdentity === null)) {
          const rawReason = error instanceof StorageError ? error.details?.reason : undefined;
          const reason = typeof rawReason === 'string' && /^[a-z][a-z0-9_]{0,95}$/.test(rawReason)
            ? rawReason : 'work_preparation_failed';
          const body = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'work-preparation-failed',
            projectId: attempt.projectId, runId: attempt.runId, taskId: attempt.taskId,
            attemptId: attempt.id, executionVersion: attempt.executionVersion, reason }));
          const evidence = await publisher.publishArtifact({ projectId: attempt.projectId,
            kind: 'execution_preparation_failed', mediaType: 'application/json',
            expectedHash: createHash('sha256').update(body).digest('hex'),
            locator: `attempts/${attempt.id}/preparation-failed.json`, content: [body] });
          createSqliteAtomicCommandStore(session).transact('WorkRuntime.failPreparation', tx => {
            if (session.database.prepare(`SELECT id FROM workspace_operations
              WHERE project_id=? AND attempt_id=? AND status<>'succeeded' LIMIT 1`).get(attempt.projectId, attempt.id)) {
              throw new StorageError('conflict', 'WorkRuntime.failPreparation', 'Preparation writer is unresolved');
            }
            planningLifecycle.applyPreparationFailureInTransaction(tx, { ...identity,
              taskId: attempt.taskId, runId: attempt.runId, notificationId: `preparation-failed-${attempt.id}`,
              kind: 'preparation_failed', errorKind: 'configuration', evidenceRef: evidence.artifact.id }, 'unstarted');
          });
          settled = attempts.getAttempt(attempt.projectId, attempt.id);
        }
        if (settled.status === 'failed' && settled.executionStage === 'preflight'
          && settled.invocationId === null && resources.read(identity).leases.length === 0) {
          active.delete(attempt.id);
          routes.delete(attempt.id);
          settleRun(attempt.projectId, attempt.runId, fence);
          try { options.notificationWake?.(); } catch { /* Settlement is already durable. */ }
          return;
        }
        // Preparation/launch uncertainty must keep this Host occupied.
        store.recordRunReason(attempt.projectId, attempt.runId, 'not_ready');
        throw error;
      }
    },
  });
  /**
   * 有界收尾扫描：终态/暂停/中断且已无活动 Attempt 的 Run 即使不在调度候选页
   * （例如取消后不再活跃）也必须由持久派发事实被发现，否则占槽会永久泄漏。
   * 不做进程/网络 I/O，只走短事务结算。
   */
  function settleClaimedRuns(): void {
    const rows = session.database.prepare(
      `SELECT c.project_id AS project_id, c.run_id AS run_id FROM run_dispatch_claims c
        JOIN runs r ON r.project_id = c.project_id AND r.id = c.run_id
        WHERE c.state IN ('held', 'quarantined')
          AND r.status IN ('succeeded', 'failed', 'cancelled', 'paused', 'interrupted')
          AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id = c.project_id AND a.run_id = c.run_id
            AND a.status IN ('preparing', 'executing', 'verifying'))
        ORDER BY c.updated_at, c.rowid LIMIT 64`,
    ).all() as { project_id: string; run_id: string }[];
    for (const row of rows) settleRun(row.project_id, row.run_id);
  }
  const scan = () => {
    if (scanBlocked()) return Promise.resolve({ closed, pages: 0, bounded: true, runs: [] });
    if (!options.startupRecovery.blocked()) settleClaimedRuns();
    return scheduler.scan();
  };
  const drain = createExecutionDrain({
    enter() { quiescing = true; return scheduler.close(); },
    pending,
  });
  return {
    scan,
    enterRecovery: () => options.startupRecovery.enter(),
    recover: async () => { await options.integration?.recover?.(); return options.startupRecovery.recover(); },
    recoveryState: () => options.startupRecovery.state(),
    start() {
      if (!options.runtimeFactory || scanBlocked()) return;
      if (options.startupRecovery.blocked()) scheduler.startPlanning();
      else scheduler.start();
    },
    signalRunDispatched(input: { projectId: string; runId: string }) {
      if (quiescing || scanBlocked()) return;
      const purpose = (session.database.prepare('SELECT purpose FROM runs WHERE project_id=? AND id=?').get(input.projectId, input.runId) as { purpose?: string } | undefined)?.purpose;
      if (options.startupRecovery.blocked() && purpose !== 'plan') return;
      if (!options.runtimeFactory) { store.recordRunReason(input.projectId, input.runId, 'runtime_not_found'); return; }
      scheduler.wake(input.projectId, input.runId);
    },
    assertCancel(projectId: string, attemptId: string): WorkResourceIdentity {
      const attempt = attempts.getAttempt(projectId, attemptId);
      if (attempt.owner !== owner || attempt.hostInstanceId !== hostInstanceId) {
        throw new PublicError('unsupported', 'execution.attempt.cancel');
      }
      if (!['preparing', 'executing'].includes(attempt.status)) throw new PublicError('conflict', 'execution.attempt.cancel');
      if (!active.has(attemptId)) throw new PublicError('unsupported', 'execution.attempt.cancel');
      return { projectId, attemptId, owner: attempt.owner, hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    },
    async cancel(identity: WorkResourceIdentity) {
      const preparing = planningPreparation.get(identity.attemptId);
      if (preparing && !execution.get(identity.projectId, identity.attemptId)) {
        cancelRequested.add(identity.attemptId);
        await preparing;
        if (!execution.get(identity.projectId, identity.attemptId)) return null;
      }
      if (!execution.get(identity.projectId, identity.attemptId)) { cancelRequested.add(identity.attemptId); return null; }
      const completion = await execution.cancel(identity);
      // 取消停止后同样走持久事实结算：停止未确认/现场仍保留时保留或隔离占槽。
      const attempt = attempts.getAttempt(identity.projectId, identity.attemptId);
      settleRun(identity.projectId, attempt.runId, { attemptId: attempt.id, executionVersion: attempt.executionVersion,
        ownerId: attempt.owner, hostInstanceId: attempt.hostInstanceId });
      return completion;
    },
    settleDispatch(projectId: string, runId: string) { return settleRun(projectId, runId); },
    heartbeat,
    dispatchState(projectId: string, runId: string) {
      const facts = dispatchSettlement.read({ projectId, runId });
      const display = deriveRunDispatchDisplay({ runStatus: facts.runStatus as ExecutionRunStatus,
        claim: facts.claim, slot: facts.slot, activeAttempt: facts.activeAttempt,
        slotCapacityAvailable: facts.slotCapacityAvailable, nowUtcMs: now() });
      return { ...display, runStatus: facts.runStatus, pauseRequested: facts.pauseRequested,
        claimId: facts.claim?.id ?? null, claimVersion: facts.claim?.claimVersion ?? null,
        claimState: facts.claim?.state ?? null, claimReason: facts.claim?.reason ?? null,
        slotId: facts.slot?.id ?? null, slotState: facts.slot?.state ?? null,
        slotLeaseUntilUtcMs: facts.slot?.leaseUntilUtcMs ?? null,
        activeAttemptCount: facts.activeAttemptCount, retainedLeaseCount: facts.retainedLeaseCount,
        settlement: settlementNotes.get(runKey(projectId, runId)) ?? null };
    },
    activeAttemptIds() { return pending(); },
    reconcileCompletedActivities,
    enterQuiesce() {
      const entry = drain.enterQuiesce();
      const integration = options.integration?.enterQuiesce?.();
      return { accepted: entry.accepted + (integration?.accepted ?? 0) };
    },
    async awaitQuiesce(budgetMs: number) {
      if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new TypeError('Invalid execution drain budget');
      const started = performance.now();
      drain.enterQuiesce();
      await reconcileCompletedActivities(budgetMs);
      // Keep Runtime, Verifier and heartbeat alive until the accepted Task drains.
      const remaining = Math.max(0, budgetMs - (performance.now() - started));
      const [result, integration] = await Promise.all([drain.awaitQuiesce(remaining),
        options.integration?.awaitQuiesce?.(remaining) ?? Promise.resolve({ confirmed: true, pending: [] as readonly string[] })]);
      return { confirmed: result.confirmed && integration.confirmed, pending: [...result.pending, ...integration.pending] };
    },
    async close() {
      quiescing = true;
      probeCancellation.abort();
      if (heartbeatTimer !== null) { clearTimeout(heartbeatTimer); heartbeatTimer = null; }
      await featureCloseout?.close();
      await taskVerification?.close();
      await finalization?.close();
      await scheduler.close();
      const result = await execution.close();
      const pendingAttemptIds = [...new Set([...pending(), ...result.pendingAttemptIds])].filter(attemptId => {
        const attempt = session.database.prepare('SELECT project_id FROM attempts WHERE id=?').get(attemptId) as { project_id: string } | undefined;
        return !attempt || !execution.isShutdownSafe(attempt.project_id, attemptId);
      });
      const integration = options.integration?.awaitQuiesce ? await options.integration.awaitQuiesce(1000) : {confirmed:true};
      closed = result.closed && pendingAttemptIds.length === 0 && integration.confirmed;
      return { closed, pendingAttemptIds };
    },
    isClosed() { return closed; },
  };
  function resourcesStopVerifier(): import('../ports/work-resources.js').WorkResourceStopVerifier {
    return { verify: snapshot => execution.stopVerifier.verify(snapshot), inspect: token => execution.stopVerifier.inspect(token) };
  }
}
export type WorkExecution = ReturnType<typeof assembleWorkExecution>;
