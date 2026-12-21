import { readReportTraceUsage, type TraceUsageReader } from '../application/run-trace-usage.js';
/**
 * P01-3 / F-012 Core 装配公共入口（adapters 层组合根：把 SQLite/文件适配器接到
 * ports，并装配 application 用例；契约区不反向依赖本模块）。
 *
 * 设计依据：docs/phases/p01/p01-3-application-contract.md §7.4（组合根与公共入口）与
 * docs/phases/p01/p01-3-handoff.md §3（P01-3 需在 Core 内确定受控装配入口，例如明确的子路径
 * 导出，并保持 domain/application/ports/公共入口不反向依赖 adapters）；本模块经
 * `shiploop-core` 包清单的 `./assembly` 子路径导出，是 Node/Host 侧取得已装配
 * 端口与应用服务的唯一受控入口。
 *
 * 不变量：
 * - import 本模块无副作用：不打开数据库、不读文件系统、不读 os.homedir()、
 *   不加载凭据；只有调用 openCoreApplication 才接触受控数据根；
 * - 装配前完成全部选项运行时校验（含能力目录形态）：非法选项在任何 I/O 之前
 *   fail-closed（StorageError kind='validation'）；
 * - 数据根只由「显式 dataRoot」或「注入的 macOS 用户目录（默认 os.homedir()）」
 *   二选一解析；只创建数据根本身（mode 0700），不隐式创建项目/Run/Session 目录，
 *   不迁移源仓库；
 * - 打开状态库后先执行版本化迁移，再装配 StateStore/ArtifactStore/PathService；
 *   PathService 的项目存在性核验端口绑定到同一 StateStore（受权定位 fail-closed）；
 * - 返回面只含窄端口与用例接口（不暴露 SqliteStorageSession、better-sqlite3、
 *   Drizzle、Pi SDK 或 HTTP 类型）；close() 关闭状态库会话且幂等；
 * - Runtime 仅由可信函数显式注入；默认注册表为空，配置合法不代表可运行。
 *   使用 Runtime 时须先 await workExecution.close() 核验停止，再 close() 状态库。
 */
import { assembleWorkExecution, type WorkRuntimeFactory, type WorkExecution } from './work-execution.js';
import { loadBuiltinPromptTemplates } from './fs/prompt-templates.js';
import { preparePlanningPreReleaseRecovery } from './planning-pre-release-recovery.js';
export { createPinoStructuredLogger } from './logging/pino-structured-log.js';
export { createOperationalLogging } from './logging/operational-logging.js';
import { createOperationalLogging } from './logging/operational-logging.js';
import { LOG_LEVELS } from '../ports/structured-log.js';
import type { LogLevel, StructuredLogger } from '../ports/structured-log.js';
export type { PinoLogStatus } from './logging/pino-structured-log.js';
export { loadBuiltinPromptTemplates } from './fs/prompt-templates.js';
import { createWorkStartupRecovery } from '../application/work-startup-recovery.js';
import { createPlanningStartupRecovery } from '../application/planning-recovery.js';
import { createPlanningStoppedRecovery } from './planning-stopped-recovery.js';
import { createWorkRecoveryResumptionService } from '../application/work-recovery-resumption.js';
import { coordinateRecoveryOperation } from '../application/recovery-coordinator.js';
import { createTaskPushRecovery } from './task-push-recovery.js';
import { createTaskCommitRecovery } from './task-commit-recovery.js';
import { createTaskVerificationRecovery } from './task-verification-recovery.js';
import { createFeatureCloseoutRecovery } from './feature-closeout-recovery.js';
import { PublicError } from '../ports/commands.js';
import { createSqliteWorkStartupRecoveryStore } from './sqlite/work-startup-recovery.js';
import { createSqlitePlanningRecoveryStore } from './sqlite/planning-recovery.js';
import { createSqliteWorkRecoveryReconciliationStore } from './sqlite/work-recovery-reconciliation.js';
import { createWorkRecoveryReconciler } from '../application/work-recovery-reconciliation.js';
import { createWorkRecoveryContinuationService } from '../application/work-recovery-continuation.js';
import type { WorkRecoveryContinuationService } from '../application/work-recovery-continuation.js';
import { createRecoveryGitReader } from './fs/recovery-git-reader.js';
import { selectTrustedGitAdapters } from './fs/git-adapter-selection.js';
import type { GitImplementation } from './fs/git-adapter-selection.js';
export type { WorkRuntimeFactory, WorkRuntimeContext, WorkFailureRoutingAssembly } from './work-execution.js';
export type { ManagedDocuments } from './sqlite/managed-documents.js';
import { existsSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createConfigurationService } from '../application/configuration-service.js';
import { createProjectResourceService } from '../application/project-resource-service.js';
import { createLocalProjectResourceSources } from './fs/project-resource-sources.js';
import type { ProjectResourceService, ProjectResourceCandidateSources } from '../application/project-resource-service.js';
import { createLocalProjectResourceCandidateSourceReader } from './fs/project-resource-candidates.js';
import type { ConfigurationService } from '../application/configuration-service.js';
import { createCommandReceiptsService } from '../application/command-receipts-service.js';
import type { CommandReceiptsService } from '../application/command-receipts-service.js';
import { createRetentionEvaluationService } from '../application/retention-evaluation.js';
import { createRetentionCleanupService } from '../application/evidence-retention.js';
import type { RetentionEvaluationService } from '../application/retention-evaluation.js';
import type { RetentionCleanupService } from '../application/evidence-retention.js';
import {
  createBackupCatalogReader,
  createDiskUsageObserver,
  createManagedAreaScanner,
} from './fs/disk-observation.js';
import { createSqliteRetentionCleanupStore } from './sqlite/evidence-retention.js';
import { createCommandService } from '../application/command-service.js';
import { createExecutionDebug } from './fs/execution-debug.js';
import { debugSpan } from '../application/execution-debug.js';
import type { ExecutionDebug } from '../ports/execution-debug.js';
import { notificationIdentity } from './sqlite/notification-identity.js';
import { createProjectLifecycleCommandHandler } from '../application/project-lifecycle.js';
import type { ProjectLifecycleCommandHandler as ProjectLifecycleHandler } from '../ports/project-lifecycle.js';
import type { ProjectDeletePreviewService } from '../application/project-delete-preview.js';
import { createExecutionStopControl } from '../application/execution-stop-control.js';
import { createVerificationStopControl } from '../application/verification-stop-control.js';
import type { VerificationStopControl } from '../ports/verification-stop.js';
import type { ExecutionStopControlPort } from '../ports/execution-stop.js';
import { activateDataRestore, inspectDataRestoreState } from './fs/data-restore.js';
import { createBackupPackageFactsReader, createDataBackupOperationJournal } from './fs/backup-operation-journal.js';
import {
  createDataBackupCommandPort,
  createDataBackupExecutionService,
  createDataBackupQueryService,
} from '../application/data-backup.js';
import { createMaintenanceWriteGate } from '../ports/data-maintenance.js';
import type { MaintenanceWriteGate } from '../ports/data-maintenance.js';
export { createDataRestoreService } from './fs/data-restore.js';
// P07-3 / F-014：离线备份包只读核验（owner 维护入口；与受信装配同一实现）。
export { createBackupPackageVerificationService } from './fs/backup-verification.js';
export type { DataRestoreService, RestoreBoundary, RestorePreview, RestoreReceipt } from './fs/data-restore.js';
import type { RuntimeFallbackSwitchService } from '../ports/runtime-fallback-switch.js';
import type { BatchDeliveryFactory } from '../application/batch-delivery-commands.js';
export type { BatchDeliveryFactory, BatchDeliveryDependencies } from '../application/batch-delivery-commands.js';
import type { FeatureDeliveryFactory } from '../application/feature-delivery-commands.js';
export type { FeatureDeliveryFactory, FeatureDeliveryDependencies } from '../application/feature-delivery-commands.js';
import { verifyStoredVerificationOutputs } from '../application/verification-output-evidence.js';
import { assertVerificationReuseIdentity, validateTaskVerificationContinue } from '../application/task-verification-continue.js';
import type { CommandService } from '../application/command-service.js';
import { createBaselineExecutionService } from '../application/baseline-execution.js';
import type { BaselineExecutionService } from '../application/baseline-execution.js';
import { createBaselineQueryService } from '../application/baseline-query-service.js';
import type { BaselineQueryService } from '../application/baseline-query-service.js';
import { createBaselineComparisonService } from '../application/baseline-comparison-service.js';
import type { BaselineComparisonService } from '../application/baseline-comparison-service.js';
import { createBaselineService } from '../application/baseline-service.js';
import type { BaselineService } from '../application/baseline-service.js';
import { createOnboardingService } from '../application/onboarding-service.js';
import type { OnboardingService } from '../application/onboarding-service.js';
import { createProjectProfileService } from '../application/project-profile-service.js';
import { createProjectProfileDetectionService } from '../application/project-profile-detection.js';
import { createProjectProfileInspector } from './fs/project-profile-inspector.js';
import type { ProjectProfileService } from '../application/project-profile-service.js';
import { createRepositoryMoveService } from '../application/repository-move-service.js';
import type { RepositoryMoveService } from '../application/repository-move-service.js';
import { createProjectService } from '../application/project-service.js';
import type { ProjectService } from '../application/project-service.js';
import { createSqliteBatchDeliveryQueryStore } from './sqlite/batch-delivery-query-store.js';
import { createSqliteNotificationDeliveryStore } from './sqlite/notification-delivery-store.js';
import { createExecutionProgressLog } from './sqlite/execution-progress.js';
import { createSqliteFeatureWorkspaceCleanup, readWorkspaceCleanupPolicy } from './sqlite/feature-workspace-cleanup.js';
import {createWorkspaceCleanupJournal} from './sqlite/workspace-cleanup-journal.js';
import { createWorkspaceOutputArchiver } from './fs/workspace-output-archive.js';
import { createWorkspaceCleanupRuntime } from '../application/workspace-cleanup-runtime.js';
import { createPlanningWorkspaceCleanup } from './sqlite/planning-workspace-cleanup.js';
import { createBatchFinalizationRuntime } from '../application/batch-finalization-runtime.js';
import { assembleBatchDelivery } from './batch-delivery.js';
import { createNotificationDeliveryService } from '../application/notification-delivery.js';
import type { NotificationDeliveryService } from '../application/notification-delivery.js';
import { createNotificationProjectionService } from '../application/notification-projection.js';
import type { NotificationProjectionService } from '../application/notification-projection.js';
import { createNotificationRuntime } from '../application/notification-runtime.js';
import type { NotificationRuntime } from '../application/notification-runtime.js';
import type { NotificationDeliveryStore, NotificationChannel } from '../ports/notification-delivery.js';
import { createQueryService } from '../application/query-service.js';
import type { QueryService } from '../application/query-service.js';
import { createKnowledgeQueryService } from '../application/knowledge-query-service.js';
import type { KnowledgeQueryService } from '../application/knowledge-query-service.js';
import { createMemoryService } from '../application/memory-service.js';
import type { MemoryService } from '../application/memory-service.js';
import { createMemoryQueryService } from '../application/memory-query-service.js';
import type { MemoryQueryService } from '../application/memory-query-service.js';
import { createSqliteMemoryStore } from './sqlite/memory-store.js';
import { createPlanningQueryService } from '../application/planning-query.js';
import type { PlanningQueryService } from '../application/planning-query.js';
import { createExecutionInputService } from '../application/execution-input.js';
import { createExecutionKnowledgeReader } from '../application/execution-knowledge.js';
import { createContextBuilder } from '../application/context-build.js';
import type { ContextBudget } from '../application/context-build.js';
import { createArtifactPublisher } from '../application/artifact-publish.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { createWorkToolChannel } from '../application/work-tool-channel.js';
import { createPlanningCandidateDecisionPort } from '../application/planning-candidate-decision.js';
import { PLANNING_CANDIDATE_SUBMIT_MAX_BODY_BYTES } from '../ports/planning-candidates.js';
import type { WorkToolChannelDeps } from '../application/work-tool-channel.js';
import { createVerificationCandidateValidator } from '../application/verification-candidates.js';
import { createTestTargetResolver } from './fs/verification-target-resolver.js';
import { createWorkWorkspaceAuthority } from './fs/work-workspace.js';
import { createSqliteWorkResourceAccess } from './sqlite/work-resources.js';
import { createSqliteRuntimeFallbackSwitchService } from './sqlite/runtime-fallback-switch.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteAttemptLifecycleStore } from './sqlite/attempt-lifecycle-store.js';
import { createSqliteTaskCommitter } from './sqlite/task-commit.js';
import { createTerminalWorkspaceRecovery } from './sqlite/terminal-workspace-recovery.js';
import { createSqliteTaskClaimStore } from './sqlite/task-claim-store.js';
import { createSqliteWorkspacePreparationStore, recoverUncreatedWorkspacePreparations } from './sqlite/workspace-preparation.js';
import { recoverRetainedWorkspacePreparations, recoverCreatedWorkspacePreparations } from './sqlite/retained-preparation-recovery.js';
import { verifyPreparationDirectoryIdentity } from './fs/preparation-directory-identity.js';
import { createSqliteWorkspaceRetentionStore } from './sqlite/workspace-retention.js';
import { createSqliteWorkspaceCleanerStore } from './sqlite/workspace-cleaner.js';
import { createSqliteWorkspaceDiscardStore } from './sqlite/workspace-discard.js';
import { createSqliteWorkspaceDiscardPreviewStore } from './sqlite/workspace-discard.js';
import { createSqlitePlanningMigrationService } from './sqlite/planning-migration.js';
import { createSqliteWorkspaceAccess } from './sqlite/workspace.js';
import { createWorkResourceStopVerifier } from '../application/work-resource-stop.js';
import { createTaskVerificationCompletionService } from '../application/task-verification-completion.js';
import { assembleWorkTaskVerification } from './work-task-verification.js';
import type { TaskVerificationCompletionService } from '../application/task-verification-completion.js';
import { createWorkspacePreparationService } from '../application/workspace-preparation.js';
import { createWorkspaceRetentionService } from '../application/workspace-retention.js';
import { createWorkspaceCleanerService } from '../application/workspace-cleaner.js';
import { createWorkspaceDiscardService } from '../application/workspace-discard.js';
import type { WorkspaceDiscardService } from '../application/workspace-discard.js';
import type { PreparationWorkspaceAuthority } from '../ports/workspace-preparation.js';
import type { WorkspacePreparationInput } from '../ports/workspace-preparation.js';
import { validateWorkspaceRetentionInput } from '../ports/workspace-retention.js';
import { validateWorkspaceCleanerInput } from '../ports/workspace-cleaner.js';
import {
  validateWorkspaceDiscardConfirmInput,
  validateWorkspaceDiscardPreviewInput,
} from '../ports/workspace-discard.js';
import type { WorkResourceAccess } from '../ports/work-resources.js';
import type { TaskClaimStore } from '../ports/task-claim.js';
import type { CommandProcessIdentity } from '../ports/command-process.js';
import type { WorkspaceOperationCommit } from '../ports/workspace.js';
import {
  DEFAULT_EXECUTION_INPUT_CONTEXT_BUDGET,
  DEFAULT_EXECUTION_INPUT_PREPARE_LIMITS,
  createExecutionInputPrepareService,
} from '../application/execution-input-prepare.js';
import type { ExecutionInputPreparePort } from '../application/execution-input-prepare.js';
import { TRUSTED_PROJECT_PERMISSIONS_READER } from '../ports/execution-input-prepare.js';
import { createExecutionPreviewService } from '../application/execution-preview.js';
import { createExecutionPreflight } from './execution-preflight.js';
import { observeExecutionPreflight } from '../application/execution-preflight-observation.js';
import { readRunProgress } from './fs/run-progress-query.js';
import { readRunObservationSnapshot } from './sqlite/run-observation-snapshot.js';
import { createRunTraceObserver } from '../application/run-trace.js';
import type { RunTraceSink, RunTraceObserver } from '../ports/run-trace.js';
import { runObservationLogFields } from '../application/run-observation.js';
import { createLocalOwnerPrincipal } from '../ports/authorization.js';
import type { ExecutionPreviewPort } from '../application/execution-preview.js';
import { createExecutionStartService } from '../application/execution-start.js';
import type { ExecutionStartPort } from '../ports/execution-start.js';
import { createPlanningStartService } from '../application/planning-start.js';
import type { PlanningStartPort } from '../ports/planning-start.js';
import { createPlanningInputPrepareService } from '../application/planning-input-prepare.js';
import type { PlanningInputPreparePort } from '../application/planning-input-prepare.js';
import { DEFAULT_PLANNING_INPUT_PREPARE_LIMITS } from '../application/planning-input-prepare.js';
import { createSqlitePlanningContextStore } from './sqlite/planning-context-store.js';
import { readApprovedPlanningCodeBaseline } from './sqlite/planning-baseline.js';
import { createExecutionResumeService } from '../application/execution-resume.js';
import type { ExecutionResumePort } from '../ports/execution-resume.js';
import { createFinalizationRetryPlanner } from '../application/finalization-retry.js';
import { createFinalizationRetryExecutionService } from '../application/finalization-retry-execution.js';
import type { FinalizationRetryExecutionPort } from '../ports/finalization-retry.js';
import type { FinalizationExecutionPort } from '../ports/finalization-execution.js';
import type { FinalizationCompletionPort } from '../ports/finalization-completion.js';
import { createSqliteExecutionResumeFactsReader } from './sqlite/execution-resume.js';
import { createSqliteTaskDagStore } from './sqlite/task-dag-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { BackupPackageService } from '../ports/backup-package.js';
import type { BackupPackageVerificationService } from '../ports/backup-verification.js';
import type { BaselineEnvironmentDirectory } from '../ports/baseline.js';
import type { CommandReceiptStore } from '../ports/command-receipts.js';
import { StorageError } from '../ports/errors.js';
import { PathResolutionError, computeDataRootIdentity, deriveDefaultDataRoot } from '../ports/path-service.js';
import type { PathService } from '../ports/path-service.js';
import type { RepositoryInspector } from '../ports/repository-inspector.js';
import type { GitPublicMetadataLock } from '../ports/git-public-metadata-lock.js';
import { createRuntimeRecoveryService } from '../application/runtime-recovery.js';
import type { RuntimeRecoveryService } from '../application/runtime-recovery.js';
import { createStaticRuntimeRecoveryCatalog } from '../ports/runtime-recovery-catalog.js';
import type { RuntimeRecoveryCatalog } from '../ports/runtime-recovery-catalog.js';
import type { RuntimeRecoveryCapabilities } from '../ports/runtime-recovery.js';
import type { RuntimeRecoverySourceReader } from '../ports/runtime-recovery-source.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import type { RepositoryBindingRecord, StateStore } from '../ports/state-store.js';
import {
  isPlainObject,
  rejectUnknownKeys,
  requirePlainObject,
  validateStableId,
  validationError,
} from '../ports/validation.js';
import type { ValidationContext } from '../ports/validation.js';
import { createArtifactFileStore } from './fs/artifact-files.js';
import { createBaselinePartialOutputReader } from './fs/baseline-partial-output.js';
import { createBaselineRepositoryGuard } from './fs/baseline-repository-guard.js';
import { createGitPublicMetadataLock } from './fs/git-public-metadata-lock.js';
import { createQueuedGitPublicMetadataLock } from './fs/git-metadata-queue.js';
import { createCommandProcessFactory, observeCommandProcessStopped } from './process/command-process.js';
import type { CommandProcessBackend } from './process/command-process.js';
import { createProbeProcessAdapter } from './process/probe-process.js';
import { assembleFeatureCloseout } from './feature-closeout.js';
import { assembleFinalization, recoverStoppedFinalizationResources } from './finalization.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import { createPathService } from './fs/path-service.js';
import { createRepositoryInspector } from './fs/repository-inspector.js';
import { loadRepositoryIdentityAliases, readApprovedRepositoryIdentity, readStableRepositoryIdentity, withPlannerRepositoryIdentity } from './fs/repository-identity.js';
import type { RepositoryInspectorOptions } from './fs/repository-inspector.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createSqliteArtifactStore } from './sqlite/artifact-store.js';
import { createBackupPackageService } from './sqlite/backup-package.js';
import { createBackupPackageVerificationService } from './fs/backup-verification.js';
import { createSqliteBaselineStore } from './sqlite/baseline-store.js';
import type { BaselineStore } from '../ports/baseline-store.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import type { VerificationStore } from '../ports/verification-store.js';
import { createSqliteCommandReceiptStore } from './sqlite/command-receipts.js';
import { openUpgradedSqliteStorage } from './sqlite/startup-upgrade.js';
import { createSqliteQueryStore } from './sqlite/query-store.js';
import { createSqlitePlanAccess } from './sqlite/plan-store.js';
import { createSqliteStateStore } from './sqlite/state-store.js';
import { createSqliteProjectLifecycleAccess } from './sqlite/project-lifecycle.js';
import { createSqliteProjectDeleteInventory } from './sqlite/project-delete-inventory.js';
import { createProjectDeletePreviewService } from '../application/project-delete-preview.js';
import { createProjectDeleteExecutor } from '../application/project-delete-executor.js';
import { createProjectDeleteFiles } from './fs/project-delete-files.js';
import type { ProjectDeleteExecutor } from '../ports/project-delete-executor.js';
import type { ProjectDeleteStore } from '../ports/project-delete.js';
import { createProjectDeleteCommandHandler } from '../application/project-delete.js';
import { createProjectDeleteQueryService } from '../application/project-delete-query.js';
import type { ProjectDeleteQueryService } from '../ports/project-delete-query.js';
import { createRetentionCleanupCommandHandler } from '../application/retention-cleanup-command.js';
import type { RetentionCleanupCommandHandler } from '../application/retention-cleanup-command.js';
import { createSqliteProjectDeleteStore } from './sqlite/project-delete.js';
import { createSqliteMaintenanceWriteGate } from './sqlite/data-maintenance.js';
import { createSqliteProjectResourceStore } from './sqlite/project-resource-store.js';
import { createSqliteProjectProfileStore } from './sqlite/project-profile-store.js';
import { createSqliteDocumentStore } from './sqlite/document-store.js';
import { createDocumentService } from '../application/document-service.js';
import type { DocumentService } from '../application/document-service.js';
import { createManagedDocuments, type ManagedDocuments } from './sqlite/managed-documents.js';
import { bindDesignCriteria } from '../application/design-bindings.js';
import { checkFrozenDependencies } from '../application/managed-document-dependencies.js';
import { mergeEffectiveSettings } from '../application/effective-settings.js';
import { localTaskChecks } from '../ports/task-verification-policy.js';
import { validatePlanningRequest } from '../ports/planning-candidates.js';
import { createInputSourceFileReader } from './fs/input-source-files.js';
import { createSqliteIntegrationPlanStore } from './sqlite/integration-plan-store.js';
import { createIntegrationPlanGenerationService } from '../application/integration-plan-generation.js';
import type { IntegrationPlanGenerationService } from '../application/integration-plan-generation.js';
import { validateIntegrationPlanFacts } from './integration-assembly.js';
import type { IntegrationPlanFacts } from './integration-assembly.js';
import { createGitAgentRepairService, type GitAgentRepairService } from '../application/git-agent-repair.js';
import { createSqliteGitAgentRepairStore } from './sqlite/git-agent-repair-store.js';
import { createSqliteGitAgentRepairQueryStore } from './sqlite/git-agent-repair-query-store.js';
import { createIntegrationPlanControlService } from '../application/integration-plan-control.js';
import type { IntegrationPlanControlService } from '../application/integration-plan-control.js';
import { assembleDagIntegration } from './dag-integration.js';
import type { ProductionGitAgentRuntimeFactory } from '../ports/git-agent-production.js';
export type { ProductionGitAgentRuntimeFactory, ProductionGitAgentAuthority } from '../ports/git-agent-production.js';
import { createIntegrationPlanScheduler } from '../application/integration-plan-scheduler.js';
import type { IntegrationPlanScheduler } from '../application/integration-plan-scheduler.js';
import type { AtomicCommandStore } from '../ports/atomic-commands.js';
import type { IntegrationPlanAccess } from '../ports/integration-plan-store.js';
import { createExecutionBaselineAuthority } from '../application/execution-baseline-authority.js';
import { readRetainedIntegrationTarget } from './sqlite/retained-integration-target.js';
import type { ExecutionBaselineAuthority } from '../application/execution-baseline-authority.js';

// F-009 standalone process adapter; baseline execution orchestration is not assembled yet.
export { createCommandProcessAdapter, createCommandProcessFactory } from './process/command-process.js';
export type { CommandProcessBackend, TrustedCommandProcessFactory } from './process/command-process.js';
export { createHarnessProcessLauncher, createProcessBackedHarness } from './process/harness-process.js';
export type { HarnessProcessOptions, HarnessProcessLaunch, HarnessProcessLauncher, HarnessProcess } from './process/harness-process.js';
export {
  createLocalProjectResourceCandidateSourceReader,
  createProjectResourceCandidateSourceReader,
} from './fs/project-resource-candidates.js';

const OPERATION = 'CoreApplication.open';

/** 装配选项（边界为 unknown，经运行时校验；非法选项在任何 I/O 之前拒绝）。 */
export interface CoreApplicationOptions {
  /** Trusted static selection only; never read from settings, payloads or environment. */
  readonly gitImplementation?: GitImplementation;
  /** Trusted minimum operational severity; defaults to info. */
  readonly logLevel?: LogLevel;
  /** Trusted optional instance sink; absence leaves tracing disabled. */
  readonly runTraceSink?: RunTraceSink;
  readonly debugHostInstanceId?: string;
  readonly debugSourceRevision?: string;
  /** Host sets this under the writer lock, before any trusted adapter factory runs. */
  readonly workStartupRecoveryRequired?: boolean;
  /** Trusted command backend selection; never sourced from task/model input. */
  readonly commandProcessBackend?: CommandProcessBackend;
  /** P07-3：可信维护占用资格；检查发生在各写事务内。 */
  readonly maintenanceGate?: MaintenanceWriteGate;
  /** Trusted static adapter assembly; never a settings/argv/env field. */
  readonly workRuntimeFactory?: WorkRuntimeFactory;
  /** Trusted custom verifier assembly. null is for externally driven test harnesses;
   * production Hosts omit this and always use the built-in automatic consumer. */
  readonly workTaskVerificationFactory?: Parameters<typeof assembleWorkExecution>[0]['taskVerificationFactory'] | null;
  /** Static Host dependency; supplying it does not authorize any repair or model call. */
  readonly gitAgentRuntimeFactory?: ProductionGitAgentRuntimeFactory;
  /** Explicit trusted recording policy; omitted means required. Never supplied by Work tools. */
  readonly workRecordingMode?: 'required' | 'best_effort';
  /** Trusted delivery adapters; absent until explicitly assembled. */
  readonly batchDeliveryFactory?: BatchDeliveryFactory;
  readonly featureDeliveryFactory?: FeatureDeliveryFactory;
  /** Trusted integration facts; absent means plan generation remains unavailable. */
  readonly integrationPlanFactory?: (deps: {
    readonly atomicStore: AtomicCommandStore;
    readonly planStore: IntegrationPlanAccess;
  }) => IntegrationPlanFacts;
  /** P03-9 / F-011：受信 finalization-only Run 重验执行（未装配时调度保留 capability gap）。 */
  readonly finalizationExecution?: FinalizationExecutionPort;
  /** P03-9 / F-012：重验后最终审批/提交/完成消费者（不启动 Runtime）。 */
  readonly finalizationCompletion?: FinalizationCompletionPort;
  /**
   * P05-1 / F-007：planning 认领回执消费者受信覆盖（回执已在独立短事务提交后
   * 调用）。缺省时组合根在装配了 Runtime 工厂的情况下接入内部真实执行（复用
   * 标准 ExecutionService/受监督 Runner/Session/Recorder）；两者皆缺时调度器
   * 保留 planning_consumer capability gap，planning Run 保持 queued 且可查询原因。
   */
  readonly planningExecution?: {
    consumePlanningClaim(receipt: import('../ports/task-claim.js').TaskClaimReceipt,
      ref: { readonly projectId: string; readonly runId: string }): Promise<void>;
  };
  /** 显式授权数据根（绝对路径）；与 userHomeDir 二选一。 */
  readonly dataRoot?: string;
  /** 注入的 macOS 用户目录；用于解析默认根，与 dataRoot 二选一。 */
  readonly userHomeDir?: string;
  /** 可信装配注入的只读能力目录（F-008）；空目录 fail-closed。 */
  readonly capabilityCatalog: RuntimeCapabilityCatalog;
  readonly executionReadiness?: import('../ports/execution-preflight.js').ExecutionReadinessProbe;
  /** Optional trusted recovery evidence; no Runtime implementation is installed. */
  readonly runtimeRecoveryDescriptors?: readonly RuntimeRecoveryCapabilities[];
  /** Optional internal authority/source lookup; absence refuses source recovery. */
  readonly runtimeRecoverySources?: RuntimeRecoverySourceReader;
  /** UTC 毫秒时钟（默认 Date.now）；测试注入以获得确定性时间。 */
  readonly nowUtcMs?: () => number;
  /** 仓库检查端口；未提供时按 repositoryInspectorOptions 装配真实 Git 实现。 */
  readonly repositoryInspector?: RepositoryInspector;
  /** 真实 Git 检查适配器选项（仅在未提供 repositoryInspector 时生效）。 */
  readonly repositoryInspectorOptions?: RepositoryInspectorOptions;
  /**
   * P02-3 / F-008：环境允许列表目录（§6.4 可信装配注入；仅变量名，无值）。
   * 缺席时使用空目录（fail-closed：任何 environmentRef 都是未获准引用）。
   */
  readonly baselineEnvironmentDirectory?: BaselineEnvironmentDirectory;
  /**
   * P03-2 / F-006：执行输入采集的获准源文件根白名单（rootId → 授权根绝对
   * 路径；可信装配注入，缺省空名单——任何 file 来源都是未获准引用
   * unknown_root，制品来源不受影响）。预算面使用 Core 冻结缺省
   * （DEFAULT_EXECUTION_INPUT_PREPARE_LIMITS + F-004/F-005 限制契约）。
   */
  readonly inputSourceRoots?: Readonly<Record<string, string>>;
  /** Trusted project-scoped source directory; absent means no candidate may be imported. */
  readonly projectResourceSources?: ProjectResourceCandidateSources;
  /** P07-4 / F-008：受信通知渠道装配（缺省 local-results；仅静态受信注入）。 */
  readonly notificationChannels?: readonly NotificationChannel[];
  /** 状态库单次 busy 等待预算（毫秒）；默认沿用适配器有限预算。 */
  readonly busyTimeoutMs?: number;
  /** 状态库 busy 重试次数（含首次）；默认沿用适配器有限预算。 */
  readonly busyRetryAttempts?: number;
}

/**
 * 已装配的 Core 应用：窄端口 + 应用用例。不包含状态库会话/驱动句柄；
 * 生命周期由 close() 管理，重复调用安全。
 */
export interface CoreApplication {
  /** Trusted live authority only; same SQLite session for authorization, fences and receipts. */
  createWorkToolChannel(authority: Pick<WorkToolChannelDeps, 'currentBinding' | 'candidateContext'>): ReturnType<typeof createWorkToolChannel>;
  readonly workExecution: WorkExecution;
  readonly executionProgress: ReturnType<typeof createExecutionProgressLog>;
  readonly runTrace: RunTraceObserver;
  readonly logger: StructuredLogger;
  closeDiagnostics(): Promise<boolean>;
  readonly workspaceCleanupRuntime: ReturnType<typeof createWorkspaceCleanupRuntime>;
  readonly batchFinalizationRuntime: ReturnType<typeof createBatchFinalizationRuntime>;
  readonly batchDeliveryRuntime: ReturnType<typeof assembleBatchDelivery>;
  /** 已 realpath 固定的授权数据根。 */
  readonly dataRoot: string;
  /** Restored roots require current external facts before any execution. */
  readonly dataRestoreIsolation?: boolean;
  readonly pathService: PathService;
  readonly stateStore: StateStore;
  readonly artifactStore: ArtifactStore;
  readonly artifactFileStore: ArtifactFileStore;
  readonly backupPackageService: BackupPackageService;
  readonly backupPackageVerificationService: BackupPackageVerificationService;
  /** P07-3 / F-014：备份创建执行编排（accepted 后驱动导出；Host 分流 data.backup.create）。 */
  readonly dataBackupExecution: import('../ports/data-backup.js').DataBackupExecutionPort;
  /** P07-3 / F-014：备份包/操作只读查询（backups.get / backup.operations.get）。 */
  readonly dataBackupQueryService: import('../ports/data-backup.js').DataBackupQueryService;
  readonly repositoryInspector: RepositoryInspector;
  /** F-003：跨数据根、跨 Host 共用的 Git common-dir 短操作锁。 */
  readonly gitPublicMetadataLock: GitPublicMetadataLock;
  readonly projectService: ProjectService;
  readonly configurationService: ConfigurationService;
  /** P06-3：项目获准 Skills/MCP 资源配置的 CAS 与授权服务。 */
  readonly projectResourceService: ProjectResourceService;
  /** P07-3：当前维护占用门控；只读查询不受其阻塞。 */
  readonly maintenanceGate?: MaintenanceWriteGate;
  /** P02-2 / F-006：持久命令回执窄端口与授权回执/结果读取服务。 */
  readonly commandReceiptStore: CommandReceiptStore;
  /** P07-3 / F-008：项目软归档/显式恢复命令句柄与收尾只读快照。 */
  readonly projectLifecycle: ProjectLifecycleHandler;
  /** P07-3 / F-010：可信内部删除执行/续核端口，不直接暴露给客户端。 */
  readonly projectDeleteStore: ProjectDeleteStore;
  readonly projectDeleteExecutor: ProjectDeleteExecutor;
  /** P07-3 / F-015：删除操作受控只读查询（最小事实；仅原始主体）。 */
  readonly projectDeleteQueryService: ProjectDeleteQueryService;
  /** P07-3 / F-015：保留清理显式执行命令句柄（经 commandService 公开）。 */
  readonly retentionCleanupCommand: RetentionCleanupCommandHandler;
  /** P07-3 / F-009：项目删除只读预览服务（命令面 project.delete.preview 同一能力）。 */
  readonly projectDeletePreview: ProjectDeletePreviewService;
  /** F-007：幂等原子命令（当前仅 metadata CAS；注册/配置后续接入）。 */
  readonly commandService: CommandService;
  readonly executionDebug: ExecutionDebug;
  /**
   * P03-2 / F-006：执行输入制品组准备端口（事务外准备 + 同步权限读取；
   * 命令面经 commandService 的 execution.input.prepare 接线同一能力）。
   */
  readonly executionInputPrepare: ExecutionInputPreparePort;
  /**
   * P03-3 / F-004：单 Feature 执行 prepare 预览端口（只读预览：固定单成员
   * 范围/完整输入身份 previewDigest/no_work 与阻塞原因；命令面经
   * commandService 的 execution.preview 接线同一能力）。
   */
  readonly executionPreview: ExecutionPreviewPort;
  /**
   * P03-3 / F-005：显式执行启动端口（事务外准备 + 短写事务内重核与原子提交；
   * 命令面经 commandService 的 execution.start 接线同一能力；提交后唤醒与
   * Scheduler/Runtime 装配属后续任务——本阶段 Run 保留 queued +
   * scheduler_not_assembled 可查询原因，runtime_starts 恒为 0）。
   */
  readonly runtimeRecovery: RuntimeRecoveryService;
  /** Trusted capability evidence catalog used by Work input binding decisions. */
  readonly runtimeRecoveryCatalog: RuntimeRecoveryCatalog;
  /** F-003：同 Task continuation 的不可变规划服务；只发布记录，不创建 Attempt/Runtime。 */
  readonly workRecoveryContinuation: WorkRecoveryContinuationService;
  readonly executionStart: ExecutionStartPort;
  /** P05-1 / F-003：一次性规划启动（事务外请求/预算校验 + 事务内原子提交；不启动模型）。 */
  readonly planningStart: PlanningStartPort;
  /**
   * P05-1 / F-004：规划输入准备（事务外视图捕获/采集/组装/发布 + 启动前
   * 事务外重核；无业务计划也能生成完整规划输入；供 planning Run 派发/
   * 认领（F-005+）消费，不创建执行实体、不启动 Runtime）。
   */
  readonly planningInputPrepare: PlanningInputPreparePort;
  /** P03-9 / F-008：显式工作流 resume（重新授权/现场核验/解除暂停；不启动 Runtime）。 */
  readonly executionResume: ExecutionResumePort;
  /** P03-9 / F-010：finalization-only retryFinal（新建受限 Run，不启动 Runtime）。 */
  readonly finalizationRetry: FinalizationRetryExecutionPort;
  readonly commandReceiptsService: CommandReceiptsService;
  /** P07-4 / F-007：本地通知认领/发送驱动；渠道调用在事务外，失败不改业务结果。 */
  readonly notificationDeliveryStore: NotificationDeliveryStore;
  readonly notificationDelivery: NotificationDeliveryService;
  /** P07-4 / F-006：持久事件 → delivery 有界幂等投影服务。 */
  readonly notificationProjection: NotificationProjectionService;
  /**
   * P07-4 / F-008：默认通知运行时（投影 + 认领/发送 + 周期补扫）。装配后不自动
   * 启动（无副作用）；Host 在锁/Schema/恢复核对后 start，并纳入 quiesce/teardown。
   */
  readonly notificationRuntime: NotificationRuntime;
  readonly queryService: QueryService;
  /** P06-2：受信项目内文档登记/版本追加/受控读取服务。 */
  readonly documentService: DocumentService;
  readonly managedDocuments: ManagedDocuments;
  /** F-003：项目隔离的有界文档关键词/身份检索与受控正文读取。 */
  readonly knowledgeQueryService: KnowledgeQueryService;
  /** F-004：受控候选写入、显式 accepted/revoked CAS 与项目内记忆检索。 */
  readonly memoryService: MemoryService;
  readonly memoryQueryService: MemoryQueryService;
  /** P05-6: generation is exposed only with trusted Batch/delivery facts. */
  readonly integrationPlanGeneration?: IntegrationPlanGenerationService;
  /** P05-6: control and successor gating use the authoritative plan store. */
  readonly integrationPlanControl: IntegrationPlanControlService;
  /** P05-6：Feature 交付事件后的低延迟重评估与 SQLite 有界补偿扫描。 */
  readonly integrationPlanScheduler?: IntegrationPlanScheduler;
  readonly dagIntegration: ReturnType<typeof assembleDagIntegration>;
  readonly gitAgentRepair: GitAgentRepairService;
  /**
   * P05-1 / F-011：规划上下文/候选只读授权查询（planning.contexts.list /
   * planning.context.get / planning.candidate.get；零写入、零事件、零恢复，
   * 候选正文经受管 Artifact 完整性核验读取）。
   */
  readonly planningQueryService: PlanningQueryService;
  /** P02-3 / F-004：静态 inspect 与注册/健康分离的 overview 用例（§7.2/§7.3）。 */
  readonly onboardingService: OnboardingService;
  /** P06-1：项目画像确认/版本化/CAS/模块匹配应用服务。 */
  readonly projectProfileService: ProjectProfileService;
  /** P06-5：存量仓库移动预览与确认；确认由 Host 转为既有命令事务。 */
  readonly repositoryMoveService: RepositoryMoveService;
  /**
   * P07-3 / F-012：保留评估只读服务（retention.evaluation.get）：受控数据根
   * 磁盘阈值/保留候选量观测；零写入、零清理，未知观测显式呈现。
   */
  readonly retentionEvaluationService: RetentionEvaluationService;
  /** P07-3 / F-013：受引用保护的有界证据清理与备份轮换。 */
  readonly retentionCleanupService: RetentionCleanupService;
  /** P02-3 / F-007：基线窄存储读取端口（迁移 v4 四表；写经原子命令事务）。 */
  readonly baselineStore: BaselineStore;
  /** P03-7 / F-005：Task Node 检查批次与逐项结果窄存储。 */
  readonly verificationStore: VerificationStore;
  /** P03-9 / F-003：Verifier 停止登记（可信验证装配按 Run/Batch/Attempt/operation 使用）。 */
  readonly verificationStops: VerificationStopControl;
  /** P03-9 / F-003：取消提交后的停止控制（Runtime/Verifier 共用同一有界停止端口）。 */
  readonly executionStopControl: ExecutionStopControlPort;
  /** P03-7 / F-012：受信 Task 验证收尾入口（只读重建机器观察、代码现场引用与
   * 预算结算的既有放行/返工状态机；不运行检查、不启动 Runtime）。 */
  readonly taskVerificationCompletion: TaskVerificationCompletionService;
  /** P02-3 / F-008：基线预览与明确授权用例（§6；经 commandService 提交）。 */
  readonly baselineService: BaselineService;
  /** F-012: explicit execution entry; Host routing is wired in F-014. */
  readonly baselineExecutionService: BaselineExecutionService;
  /** F-007：历史/当前基线逐项只读诊断比较，不改变验收或基线事实。 */
  readonly baselineComparisonService: BaselineComparisonService;
  /** P02-3 / F-014：baselines.list / baselines.get / artifacts.get 只读查询（§7.4-§7.6）。 */
  readonly baselineQueryService: BaselineQueryService;
  /** P03-5 / F-011：工作区资源门禁（P03-4 durable 工作资源 + 可信停止核验）。 */
  readonly workResources: WorkResourceAccess;
  /** P03-5 / F-011：workspace 授权权标颁发（授权根=数据根 + 登记绑定规范源路径）。 */
  readonly workWorkspaceAuthority: PreparationWorkspaceAuthority;
  /** P03-5 / F-011：Task 认领窄端口（P03-4 认领契约；调度消费者装配属后续任务）。 */
  readonly taskClaims: TaskClaimStore;
  /** P04-3：停止核验后的备用 Runtime 原子切换（创建新 Attempt，不伪装代码返工）。 */
  readonly runtimeFallbackSwitch: RuntimeFallbackSwitchService;
  /** P03-5 / F-011：workspace 准备服务（F-005/F-006；按调用构造受界检查器/预备器）。 */
  readonly workspacePreparation: {
    prepare(raw: unknown): Promise<WorkspaceOperationCommit>;
  };
  /** P03-5 / F-011：失败现场保留服务（F-007；无文件系统变更，可信停止核验接线）。 */
  readonly workspaceRetention: {
    retain(raw: unknown): Promise<WorkspaceOperationCommit>;
  };
  /** P03-5 / F-011：受控清理执行（F-009；按调用构造受界检查器/清理器）。 */
  readonly workspaceCleaner: {
    clean(raw: unknown): Promise<WorkspaceOperationCommit>;
  };
  /** P03-5 / F-011：人工丢弃预览/确认（F-010；命令面经 commandService 接线同一能力）。 */
  readonly workspaceDiscard: WorkspaceDiscardService;
  /** 关闭状态库会话并释放文件句柄；幂等。 */
  close(): void;
}

const ALLOWED_OPTION_KEYS = [
  'gitImplementation',
  'debugHostInstanceId', 'debugSourceRevision', 'logLevel', 'runTraceSink',
  'workStartupRecoveryRequired',
  'commandProcessBackend',
  'maintenanceGate',
  'workRuntimeFactory',
  'workTaskVerificationFactory',
  'gitAgentRuntimeFactory',
  'workRecordingMode',
  'batchDeliveryFactory',
  'featureDeliveryFactory',
  'integrationPlanFactory',
  'finalizationExecution',
  'finalizationCompletion',
  'planningExecution',
  'dataRoot',
  'userHomeDir',
  'capabilityCatalog',
  'executionReadiness',
  'runtimeRecoveryDescriptors',
  'runtimeRecoverySources',
  'nowUtcMs',
  'repositoryInspector',
  'repositoryInspectorOptions',
  'baselineEnvironmentDirectory',
  'inputSourceRoots',
  'projectResourceSources',
  'notificationChannels',
  'busyTimeoutMs',
  'busyRetryAttempts',
] as const;

function requireCapabilityCatalog(
  value: unknown,
  context: ValidationContext,
): RuntimeCapabilityCatalog {
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof (value as { resolve?: unknown }).resolve !== 'function'
  ) {
    throw validationError(
      context,
      'capabilityCatalog',
      '必须提供 RuntimeCapabilityCatalog 端口实现（可信装配注入的只读能力目录）',
    );
  }
  return value as RuntimeCapabilityCatalog;
}

function requireAbsoluteRoot(value: unknown, context: ValidationContext, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError(context, field, '必须是非空绝对路径字符串');
  }
  if (value.includes('\0')) {
    throw validationError(context, field, '不允许包含 NUL 字节');
  }
  if (!isAbsolute(value)) {
    throw validationError(context, field, '必须是 POSIX 绝对路径');
  }
  return value;
}

/** 解析候选数据根（不做任何 I/O）：显式根或由注入用户目录推导的默认根。 */
function resolveRootCandidate(options: Record<string, unknown>, context: ValidationContext): string {
  const dataRoot = options.dataRoot;
  const userHomeDir = options.userHomeDir;
  if (dataRoot !== undefined && userHomeDir !== undefined) {
    throw validationError(context, 'dataRoot', 'dataRoot 与 userHomeDir 只能提供其一（根来源歧义）');
  }
  if (dataRoot !== undefined) {
    return requireAbsoluteRoot(dataRoot, context, 'dataRoot');
  }
  const home =
    userHomeDir === undefined ? homedir() : requireAbsoluteRoot(userHomeDir, context, 'userHomeDir');
  return deriveDefaultDataRoot(home, OPERATION);
}

/** 只创建数据根本身（mode 0700）；不创建任何项目/Run/Session 目录。 */
function ensureDataRootDirectory(root: string): void {
  if (existsSync(root)) {
    return;
  }
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new PathResolutionError('io', OPERATION, `${OPERATION}: 无法创建数据根目录`, {
      details: { reason: 'data_root_create_failed' },
      cause: error,
    });
  }
}

/**
 * 打开并装配 Core 应用：
 * 1. 选项运行时校验（能力目录/根来源）→ 2. 解析并创建数据根 →
 * 3. 打开状态库并执行版本化迁移 → 4. 装配 StateStore/ArtifactStore/PathService/
 * ProjectService/ConfigurationService → 5. 返回生命周期 facade。
 *
 * 任一步失败都关闭已打开的状态库会话（不遗留半开句柄），并原样抛出结构化错误。
 */
export async function openCoreApplication(options: unknown): Promise<CoreApplication> {
  const context: ValidationContext = { operation: OPERATION };
  const object = requirePlainObject(options, context, 'options');
  rejectUnknownKeys(object, ALLOWED_OPTION_KEYS, context, 'options');
  const gitAdapters = selectTrustedGitAdapters(object.gitImplementation);
  if (object.workStartupRecoveryRequired !== undefined && typeof object.workStartupRecoveryRequired !== 'boolean') {
    throw validationError(context, 'workStartupRecoveryRequired', 'Expected boolean');
  }
  if (object.commandProcessBackend !== undefined && object.commandProcessBackend !== 'native' && object.commandProcessBackend !== 'execa') {
    throw validationError(context, 'commandProcessBackend', 'native_or_execa');
  }
  const createProcessPort = createCommandProcessFactory(object.commandProcessBackend as CommandProcessBackend | undefined);
  const capabilityCatalog = requireCapabilityCatalog(object.capabilityCatalog, context);
  if (object.executionReadiness !== undefined && typeof object.executionReadiness !== 'function') {
    throw validationError(context, 'executionReadiness', 'Expected trusted offline inspection function');
  }
  if (object.maintenanceGate !== undefined) {
    const gate = object.maintenanceGate as Partial<MaintenanceWriteGate>;
    if (gate === null || typeof gate !== 'object' || typeof gate.read !== 'function'
      || typeof gate.acquire !== 'function' || typeof gate.release !== 'function' || typeof gate.assertCanWrite !== 'function') {
      throw validationError(context, 'maintenanceGate', '可信维护门控端口不完整');
    }
  }
  if (object.workRecordingMode !== undefined && object.workRecordingMode !== 'required' && object.workRecordingMode !== 'best_effort') {
    throw validationError(context, 'workRecordingMode', 'required_or_best_effort');
  }
  if (object.workRuntimeFactory !== undefined && typeof object.workRuntimeFactory !== 'function') {
    throw validationError(context, 'workRuntimeFactory', 'trusted_factory_required');
  }
  if (object.gitAgentRuntimeFactory !== undefined && typeof object.gitAgentRuntimeFactory !== 'function') {
    throw validationError(context, 'gitAgentRuntimeFactory', 'trusted_factory_required');
  }
  if (object.batchDeliveryFactory !== undefined && typeof object.batchDeliveryFactory !== 'function') {
    throw validationError(context, 'batchDeliveryFactory', 'trusted_factory_required');
  }
  if (object.featureDeliveryFactory !== undefined && typeof object.featureDeliveryFactory !== 'function') {
    throw validationError(context, 'featureDeliveryFactory', 'trusted_factory_required');
  }
  if (object.workTaskVerificationFactory !== undefined && object.workTaskVerificationFactory !== null
    && typeof object.workTaskVerificationFactory !== 'function') {
    throw validationError(context, 'workTaskVerificationFactory', 'trusted_factory_required');
  }
  if (object.integrationPlanFactory !== undefined && typeof object.integrationPlanFactory !== 'function') {
    throw validationError(context, 'integrationPlanFactory', 'trusted_factory_required');
  }
  if (object.finalizationExecution !== undefined && (
    object.finalizationExecution === null || typeof object.finalizationExecution !== 'object'
    || typeof (object.finalizationExecution as FinalizationExecutionPort).execute !== 'function'
  )) {
    throw validationError(context, 'finalizationExecution', 'trusted_execution_port_required');
  }
  if (object.finalizationCompletion !== undefined && (
    object.finalizationCompletion === null || typeof object.finalizationCompletion !== 'object'
    || typeof (object.finalizationCompletion as FinalizationCompletionPort).execute !== 'function'
  )) {
    throw validationError(context, 'finalizationCompletion', 'trusted_execution_port_required');
  }
  const recoveryCatalog = createStaticRuntimeRecoveryCatalog(object.runtimeRecoveryDescriptors ?? [], capabilityCatalog);
  if (object.runtimeRecoverySources !== undefined && (
    object.runtimeRecoverySources === null || typeof object.runtimeRecoverySources !== 'object' ||
    typeof (object.runtimeRecoverySources as RuntimeRecoverySourceReader).readCurrent !== 'function' ||
    typeof (object.runtimeRecoverySources as RuntimeRecoverySourceReader).readSource !== 'function'
  )) {
    throw validationError(context, 'runtimeRecoverySources', 'source_reader_required');
  }

  if (object.nowUtcMs !== undefined && typeof object.nowUtcMs !== 'function') {
    throw validationError(context, 'nowUtcMs', '必须是返回 UTC 毫秒的函数');
  }
  if (object.repositoryInspector !== undefined && !isPlainObject(object.repositoryInspector)) {
    throw validationError(context, 'repositoryInspector', '必须是 RepositoryInspector 端口实现');
  }
  if (
    object.repositoryInspector !== undefined &&
    typeof (object.repositoryInspector as { inspect?: unknown }).inspect !== 'function'
  ) {
    throw validationError(context, 'repositoryInspector', '必须提供 inspect(unknown) 方法');
  }
  if (object.repositoryInspectorOptions !== undefined && !isPlainObject(object.repositoryInspectorOptions)) {
    throw validationError(context, 'repositoryInspectorOptions', '必须是对象');
  }
  if (
    object.baselineEnvironmentDirectory !== undefined &&
    (object.baselineEnvironmentDirectory === null ||
      typeof object.baselineEnvironmentDirectory !== 'object' ||
      typeof (object.baselineEnvironmentDirectory as { resolveEnvironmentRef?: unknown })
        .resolveEnvironmentRef !== 'function')
  ) {
    throw validationError(
      context,
      'baselineEnvironmentDirectory',
      '必须提供 resolveEnvironmentRef 方法的环境允许列表目录',
    );
  }

  if (object.projectResourceSources !== undefined && (
    object.projectResourceSources === null || typeof object.projectResourceSources !== 'object'
    || typeof (object.projectResourceSources as ProjectResourceCandidateSources).getSource !== 'function'
  )) throw validationError(context, 'projectResourceSources', 'Trusted project source directory required');
  if (object.notificationChannels !== undefined) {
    const channels = object.notificationChannels as unknown;
    if (!Array.isArray(channels) || channels.length === 0
      || channels.some(channel => channel === null || typeof channel !== 'object'
        || typeof (channel as NotificationChannel).channelId !== 'string'
        || typeof (channel as NotificationChannel).send !== 'function')) {
      throw validationError(context, 'notificationChannels', 'trusted_notification_channels_required');
    }
  }

  for (const name of ['debugHostInstanceId', 'debugSourceRevision'] as const) {
    if (object[name] !== undefined && (typeof object[name] !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(object[name] as string))) {
      throw validationError(context, name, 'trusted_debug_identity_required');
    }
  }
  if (object.logLevel !== undefined && !LOG_LEVELS.includes(object.logLevel as LogLevel)) {
    throw validationError(context, 'logLevel', 'log_level_invalid');
  }
  const rootCandidate = resolveRootCandidate(object, context);
  ensureDataRootDirectory(rootCandidate);

  const basePathService = createPathService({ dataRoot: rootCandidate });
  const dataRestoreIsolation = inspectDataRestoreState(basePathService.dataRoot()).isolated;
  activateDataRestore(basePathService.dataRoot());

  const session = await openUpgradedSqliteStorage({
    dataRoot: basePathService.dataRoot(),
    path: basePathService.databaseFilePath(),
    ...(object.busyTimeoutMs !== undefined ? { busyTimeoutMs: object.busyTimeoutMs as number } : {}),
    ...(object.busyRetryAttempts !== undefined
      ? { busyRetryAttempts: object.busyRetryAttempts as number }
      : {}),
  });

  const operationalLogging = createOperationalLogging({ level: object.logLevel as LogLevel | undefined });
  const logger = operationalLogging.logger.child({ stage: 'core', ...(object.debugHostInstanceId ? { hostInstanceId: object.debugHostInstanceId as string } : {}) });
  let traceUsageReader: TraceUsageReader | undefined;
  const runTrace = createRunTraceObserver({ readUsage: (ids, scope) => traceUsageReader?.(ids, scope) ?? Promise.resolve(undefined), sink: object.runTraceSink as RunTraceSink | undefined,
    nowUtcMs: object.nowUtcMs as (() => number) | undefined });
  let openedDebug: ExecutionDebug | undefined;
  try {
    const debugIdentities = new Map<string, import('../ports/execution-debug.js').DebugScope>();
    const executionDebug = createExecutionDebug({ dataRoot: basePathService.dataRoot(),
      hostInstanceId: object.debugHostInstanceId as string | undefined,
      sourceRevision: object.debugSourceRevision as string | undefined,
      async runObservations(runId, after) {
        const current = readRunObservationSnapshot(session, runId);
        return readRunProgress(basePathService.dataRoot(), runId, current?.batchId, current?.snapshot, after);
      },
      taskBatches(taskId) {
        const rows = session.database.prepare(`SELECT r.batch_id FROM tasks t
          JOIN attempts a ON a.project_id=t.project_id AND a.task_id=t.id
          JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
          WHERE t.id=? AND r.batch_id IS NOT NULL LIMIT 4097`).all(taskId) as { batch_id: string }[];
        if (rows.length > 4096) throw new Error('debug_identity_limit');
        return [...new Set(rows.map(row => row.batch_id))];
      },
      enrich(scope) {
        let resolved = scope;
        if (scope.runId) {
          let run = debugIdentities.get(scope.runId);
          if (!run) {
            const row = session.database.prepare('SELECT project_id,batch_id,feature_id FROM runs WHERE id=?').get(scope.runId) as
              { project_id: string; batch_id: string; feature_id: string } | undefined;
            if (row) { run = { projectId: row.project_id, batchId: row.batch_id, featureId: row.feature_id }; debugIdentities.set(scope.runId, run); }
          }
          resolved = { ...run, ...scope };
        }
        if (resolved.projectId && resolved.featureId) {
          const identity = notificationIdentity(session.database, resolved.projectId, { ...resolved });
          resolved = { ...resolved, ...(typeof identity?.featureCode === 'string' ? { featureCode: identity.featureCode } : {}),
            ...(typeof identity?.taskCode === 'string' ? { taskCode: identity.taskCode } : {}) };
        }
        if (debugIdentities.size > 512) debugIdentities.delete(debugIdentities.keys().next().value!);
        return resolved;
      } });
    openedDebug = executionDebug;
    const transactWrite = session.transactWrite.bind(session);
    session.transactWrite = (operation, work) => debugSpan('sqlite.transaction', () => transactWrite(operation, work), { operation });
    const maintenanceGate = dataRestoreIsolation
      ? createMaintenanceWriteGate({ state: 'blocked', operation: 'restore', blockedReason: 'restored_data_requires_current_facts' })
      : (object.maintenanceGate as MaintenanceWriteGate | undefined) ?? createSqliteMaintenanceWriteGate(session);
    const nowUtcMs = object.nowUtcMs as (() => number) | undefined;
    const stateStore = createSqliteStateStore(
      session,
      nowUtcMs === undefined ? {} : { nowUtcMs },
    );
    const artifactStore = createSqliteArtifactStore(
      session,
      nowUtcMs === undefined ? {} : { nowUtcMs },
    );
    const artifactFileStore = createArtifactFileStore({ dataRoot: basePathService.dataRoot() });
    const backupPackageService = createBackupPackageService({
      session,
      dataRoot: basePathService.dataRoot(),
      backupRoot: join(basePathService.dataRoot(), 'backups'),
      files: artifactFileStore,
      maintenanceGate,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const backupPackageVerificationService = createBackupPackageVerificationService({
      dataRoot: basePathService.dataRoot(),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    // P07-3 / F-014：备份操作日志（受管 backups/operations/）与备份包持久事实
    // 读取；命令/查询/执行编排共用同一事实源，不引入第二套状态。
    const backupOperationJournal = createDataBackupOperationJournal({
      backupRoot: join(basePathService.dataRoot(), 'backups'),
    });
    const backupPackageFacts = createBackupPackageFactsReader({
      backupRoot: join(basePathService.dataRoot(), 'backups'),
    });
    const dataBackupCommands = createDataBackupCommandPort({
      backupRoot: join(basePathService.dataRoot(), 'backups'),
      verification: backupPackageVerificationService,
      facts: backupPackageFacts,
      ...(maintenanceGate === undefined ? {} : { maintenanceGate }),
    });
    const runtimeRecovery = createRuntimeRecoveryService({
      configuration: capabilityCatalog,
      capabilities: recoveryCatalog,
      sources: object.runtimeRecoverySources as RuntimeRecoverySourceReader | undefined,
      artifacts: artifactStore,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore,
        limits: { maxReadBytes: 16_000_000 } }),
    });
    // P03-5 / F-001：查询门面提前装配，PathService 的 Feature 归属核验与
    // QueryService 共用同一 PlanStore 读取面（createSqliteQueryStore）。
    const queryStore = createSqliteQueryStore(session);
    const notificationDeliveryStore = createSqliteNotificationDeliveryStore({
      session,
      maintenanceGate,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const notificationDelivery = executionDebug.instrument('notification', createNotificationDeliveryService({
      store: notificationDeliveryStore,
      ...(object.notificationChannels === undefined ? {} : { channels: object.notificationChannels as readonly NotificationChannel[] }),
    }));
    // P07-4 / F-008：默认通知运行时（未启动；Host 在恢复核对后 start）。
    // 维护门控作为轮次预检查；写事务内的权威拒绝由存储适配器承担。
    const notificationProjection = executionDebug.instrument('notification', createNotificationProjectionService({ store: notificationDeliveryStore }));
    const notificationRuntime = executionDebug.instrument('notification', createNotificationRuntime({
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      projection: notificationProjection,
      delivery: notificationDelivery,
      ...(maintenanceGate === undefined ? {} : { maintenanceGate }),
    }));
    const executionProgress = createExecutionProgressLog({ session, dataRoot: basePathService.dataRoot(),
      ...(object.runTraceSink ? { onObservation: runTrace.observe, onAttemptResult: runTrace.finishAttempt } : {}),
      mirrorLogger: logger.child({ stage: 'execution' }),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      onError: () => { logger.log('warn', 'execution.progress.unavailable', { errorCode: 'execution_progress_log_unavailable' }); },
      onGap: (code, source) => { logger.log('warn', 'execution.progress.gap', { ...source, errorCode: code }); },
    });
    const documentStore = createSqliteDocumentStore(session, nowUtcMs === undefined ? {} : { nowUtcMs });
    const documentService = createDocumentService({
      documents: documentStore,
      artifacts: artifactStore,
      publisher: createArtifactPublisher({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxSizeBytes: 16_000_000, timeoutMs: 60_000 },
      }),
      verifier: createArtifactVerifier({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxReadBytes: 16_000_000 },
      }),
      sources: createInputSourceFileReader({
        roots: { ...(object.inputSourceRoots as Record<string, string> | undefined) },
      }),
    });
    const managedDocuments = createManagedDocuments({ session, dataRoot: basePathService.dataRoot(), documents: documentService, maintenanceGate,
      repositoryRoot: async projectId => (await stateStore.getRepositoryBinding(projectId)).canonicalPath,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 2097152 } }),
      publisher: createArtifactPublisher({ artifacts: artifactStore, files: artifactFileStore,
        limits: { maxSizeBytes: 2097152, timeoutMs: 30000 } }) });
    const knowledgeQueryService = createKnowledgeQueryService({
      documents: documentStore,
      documentQuery: queryStore,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
    });
    const memoryStore = createSqliteMemoryStore(session, nowUtcMs === undefined ? {} : { nowUtcMs });
    const memoryQueryService = createMemoryQueryService({
      memories: memoryStore,
      memoryQuery: queryStore,
      artifacts: artifactStore,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
    });
    const memoryService = createMemoryService({
      memories: memoryStore,
      artifacts: artifactStore,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
    });
    const pathService = basePathService
      .withProjectLookup(stateStore)
      .withFeatureLookup(queryStore);
    const observedRepositoryInspector =
      object.repositoryInspector === undefined
        ? createRepositoryInspector(
            object.repositoryInspectorOptions as RepositoryInspectorOptions | undefined,
          )
        : (object.repositoryInspector as unknown as RepositoryInspector);
    const bindings: RepositoryBindingRecord[] = [];
    if (object.repositoryInspector === undefined) {
      let cursor: string | null = null;
      do {
        const page = await stateStore.listProjects({ status: 'all', ...(cursor === null ? {} : { cursor }) });
        for (const project of page.records) {
          if (project.repositoryBindingId !== null) bindings.push(await stateStore.getRepositoryBinding(project.id));
        }
        cursor = page.nextCursor;
      } while (cursor !== null);
    }
    const identityAliases = loadRepositoryIdentityAliases(basePathService.dataRoot(), bindings);
    const repositoryInspector: RepositoryInspector = {
      async inspect(path) {
        const observed = await observedRepositoryInspector.inspect(path);
        const identity = identityAliases.get(observed.repoIdentity);
        return identity === undefined ? observed : { ...observed, repoIdentity: identity };
      },
    };
    const plannerInspector = (binding: RepositoryBindingRecord) => withPlannerRepositoryIdentity(
      repositoryInspector, binding, value => readApprovedRepositoryIdentity(basePathService.dataRoot(), value),
    );
    const projectService = createProjectService({ stateStore, repositoryInspector });
    const configurationService = createConfigurationService({ stateStore, capabilityCatalog });
    // P07-3 / F-012：保留评估只读观测（真实 statfs/受管扫描/备份清单）。
    const retentionEvaluationService = createRetentionEvaluationService({
      configurationService,
      evidence: { evaluate: input => retentionCleanupService.evaluate(input) },
      disk: createDiskUsageObserver({ dataRoot: basePathService.dataRoot() }),
      managedScan: createManagedAreaScanner({ dataRoot: basePathService.dataRoot() }),
      backups: createBackupCatalogReader({
        backupRoot: join(basePathService.dataRoot(), 'backups'),
      }),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const retentionCleanupService = createRetentionCleanupService({
      store: createSqliteRetentionCleanupStore({
        session,
        dataRoot: basePathService.dataRoot(),
        backupRoot: join(basePathService.dataRoot(), 'backups'),
        maintenanceGate,
        disk: createDiskUsageObserver({ dataRoot: basePathService.dataRoot() }),
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      }),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const projectResourceStore = createSqliteProjectResourceStore(
      session,
      nowUtcMs === undefined ? {} : { nowUtcMs },
    );
    const projectResourceService = createProjectResourceService({
      store: projectResourceStore,
      sources: (object.projectResourceSources as ProjectResourceCandidateSources | undefined)
        ?? createLocalProjectResourceSources(basePathService.dataRoot()),
      sourceReader: createLocalProjectResourceCandidateSourceReader(),
    });
    const commandReceiptStore = createSqliteCommandReceiptStore(
      session,
      nowUtcMs === undefined ? {} : { nowUtcMs },
    );
    const commandReceiptsService = createCommandReceiptsService({
      receiptStore: commandReceiptStore,
    });

    // P02-3 / F-008：基线预览与明确授权用例（§6：规范 cwd、最小环境引用与
    // 代码身份绑定不可变检查输入；环境目录缺席 = 空目录 fail-closed）。
    const baselineEnvironmentDirectory: BaselineEnvironmentDirectory =
      object.baselineEnvironmentDirectory === undefined
        ? { resolveEnvironmentRef: () => null }
        : (object.baselineEnvironmentDirectory as BaselineEnvironmentDirectory);
    const baselineWorkspaceReader = createBaselineWorkspaceReader();
    const baselineService = createBaselineService({
      repositoryInspector,
      workspaceReader: baselineWorkspaceReader,
      environmentDirectory: baselineEnvironmentDirectory,
      stateStore,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });

    const atomicStore = createSqliteAtomicCommandStore(session, nowUtcMs === undefined ? {} : { nowUtcMs }, { runPause: true, runStop: true });
    const verificationStore = createSqliteVerificationStore(session, nowUtcMs === undefined ? {} : { nowUtcMs });
    // P03-2 / F-006：执行输入准备服务（视图捕获 + 事务外采集/组装/发布 +
    // 正文复验；命令服务在同一装配内接线，最终重核/事件/回执在命令短写事务内）。
    // 获准源文件根白名单由可信装配注入（缺省空名单 fail-closed）；预算面使用
    // Core 冻结缺省（F-004 采集限制/F-005 组装预算/发布与复验限制同一契约）。
    const projectProfileStore = createSqliteProjectProfileStore(
      session,
      nowUtcMs === undefined ? {} : { nowUtcMs },
    );
    const projectProfileService = createProjectProfileService({
      store: projectProfileStore,
      projectLookup: {
        projectExists: projectId => session.database.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get(projectId) !== undefined,
      },
    });
    const projectProfileDetection = createProjectProfileDetectionService({
      store: projectProfileStore,
      inspector: createProjectProfileInspector(),
      getBinding: projectId => stateStore.getRepositoryBinding(projectId),
      bindingIsCurrent: binding => {
        const row = session.database.prepare(`SELECT b.* FROM repository_bindings b
          JOIN projects p ON p.repository_binding_id = b.id AND p.id = b.project_id
          WHERE b.project_id = ?`).get(binding.projectId) as Record<string, unknown> | undefined;
        return row !== undefined && row.id === binding.id && row.canonical_path === binding.canonicalPath
          && row.revision === binding.revision && row.binding_revision === binding.bindingRevision
          && row.repo_identity === binding.repoIdentity;
      },
    });
    const executionInputPrepare: ExecutionInputPreparePort = createExecutionInputPrepareService({
      views: createSqlitePlanAccess(session, { ...(nowUtcMs === undefined ? {} : { nowUtcMs }), profileStore: projectProfileStore }),
      inputs: createExecutionInputService({
        artifacts: artifactStore,
        publisher: createArtifactPublisher({
          artifacts: artifactStore,
          files: artifactFileStore,
          limits: { maxSizeBytes: 16_000_000, timeoutMs: 60_000 },
        }),
        verifier: createArtifactVerifier({
          artifacts: artifactStore,
          files: artifactFileStore,
          limits: { maxReadBytes: 16_000_000 },
        }),
        sources: createInputSourceFileReader({
          roots: { ...(object.inputSourceRoots as Record<string, string> | undefined) },
        }),
        limits: {
          maxItems: 64,
          maxItemBytes: 4_000_000,
          maxTotalBytes: 16_000_000,
          captureTimeoutMs: 60_000,
          readTimeoutMs: 60_000,
        },
        ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
      }),
      builder: createContextBuilder({
        promptTemplates: loadBuiltinPromptTemplates(),
        budget: DEFAULT_EXECUTION_INPUT_CONTEXT_BUDGET,
      }),
      publisher: createArtifactPublisher({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxSizeBytes: 2_000_000, timeoutMs: 60_000 },
      }),
      verifier: createArtifactVerifier({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxReadBytes: 2_000_000 },
      }),
      permissions: TRUSTED_PROJECT_PERMISSIONS_READER,
      knowledge: createExecutionKnowledgeReader({
        documents: documentStore,
        documentQuery: queryStore,
        memoryQuery: queryStore,
        verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
      }),
      limits: DEFAULT_EXECUTION_INPUT_PREPARE_LIMITS,
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    });
    // P02-3 / F-014：baseline.cancel 的取消执行端口晚绑定到 baselineExecutionService
    // （构造环：execution 依赖 commandService.submit 做授权提交；闭包只在命令执行
    // 时解引用，装配完成后才可达）。
    let baselineExecutionServiceRef: BaselineExecutionService | undefined;
    const integrationPlanStore = createSqliteIntegrationPlanStore(session, nowUtcMs === undefined ? {} : { nowUtcMs });
    const approvedPlanningBaselineForFeature = (projectId: string, featureId: string) => {
      try {
        return readApprovedPlanningCodeBaseline(session, projectId, featureId);
      } catch (error) {
        if (error instanceof StorageError && error.kind === 'not_found') return null;
        throw error;
      }
    };
    const executionBaselineAuthority: ExecutionBaselineAuthority = createExecutionBaselineAuthority({
      approvedPlanningBaseline: approvedPlanningBaselineForFeature,
    });
    let dagIntegration: ReturnType<typeof assembleDagIntegration> | undefined;
    // P03-3 / F-004：单 Feature 执行 prepare 预览服务（只读预览：一致读视图 +
    // 受控仓库检查；授权与纯校验先于仓库/制品 I/O；不创建执行实体、不扣预算；
    // 权限面沿用 P03-2 生产缺省空集边界宣告，运行时授权面随后续阶段引入时
    // 替换为真实权威读取并保持同一重核契约）。
    const executionPreflight = typeof object.executionReadiness === 'function'
      ? observeExecutionPreflight(createExecutionPreflight({ session, profileStore: projectProfileStore,
        documentChanges: managedDocuments.changes,
        inspect: object.executionReadiness as NonNullable<CoreApplicationOptions['executionReadiness']>,
        readInput: async (projectId, artifactId) => (await createArtifactVerifier({ artifacts: artifactStore,
          files: artifactFileStore, limits: {maxReadBytes:4_000_000,maxReadMs:5000} }).readVerifiedContent(projectId, artifactId)).content,
        inspectResources: projectId => projectResourceService.loadSelectedSkills(createLocalOwnerPrincipal(), projectId),
      }), { hostInstanceId: randomUUID(), ...(nowUtcMs === undefined ? {} : { now: nowUtcMs }),
        emit: event => {
          if (event.runId && executionProgress.observe(event)) return;
          runTrace.observe(event);
          const fields = runObservationLogFields(event);
          if (fields) return logger.log('info', 'execution.progress.execution_preflight_completed', fields);
        },
      }) : undefined;
    const executionPreview: ExecutionPreviewPort = executionDebug.instrument('entry', createExecutionPreviewService({
      retainedIntegrationTarget: input => readRetainedIntegrationTarget(session, input),
      ...(executionPreflight ? { preflight: executionPreflight } : {}),
      integrationCapabilities: () => dagIntegration!.capabilities(),
      views: createSqlitePlanAccess(session, { ...(nowUtcMs === undefined ? {} : { nowUtcMs }), profileStore: projectProfileStore }),
      inspector: repositoryInspector,
      workspace: createBaselineWorkspaceReader(),
      baseline(input) {
        return executionBaselineAuthority.resolve({
          ...input,
          integrationPlans: integrationPlanStore.listIntegrationPlansByPhase(input.projectId, input.phaseId),
        });
      },
      permissions: TRUSTED_PROJECT_PERMISSIONS_READER,
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    // P03-3 / F-005：显式执行启动服务（ExecutionController：事务外预算/范围/
    // 预览重算 + 短写事务内重核与原子提交 Batch/Run/事件/回执；提交后唤醒与
    // Scheduler/Runtime 装配属后续任务——不装配唤醒端口，Run 保留 queued +
    // scheduler_not_assembled 可查询原因，不伪造已启动）。
    const executionStart: ExecutionStartPort = executionDebug.instrument('entry', createExecutionStartService({
      assertCanDispatch() {
        if (startupRecovery.blocked()) throw new PublicError('resource_busy', 'execution.start', undefined,
          { details: { reason: 'startup_recovery' } });
      },
      integrationBaseline(projectId, featureId) {
        const row=session.database.prepare('SELECT phase_id FROM features WHERE project_id=? AND id=?').get(projectId,featureId) as {phase_id:string}|undefined;
        if(!row)throw new PublicError('not_found','execution.start');
        const dependencies=session.database.prepare('SELECT depends_on_id FROM feature_dependencies WHERE project_id=? AND feature_id=? ORDER BY depends_on_id')
          .all(projectId,featureId) as {depends_on_id:string}[];
        if(!dependencies.length)return null;
        return executionBaselineAuthority.resolve({projectId,featureId,phaseId:row.phase_id,dependencyFeatureIds:dependencies.map(edge=>edge.depends_on_id),
          currentHeadCommit:null,integrationPlans:integrationPlanStore.listIntegrationPlansByPhase(projectId,row.phase_id)});
      },
      preview: executionPreview,
      permissions: TRUSTED_PROJECT_PERMISSIONS_READER,
      /* DAG / F-002：当前获准计划由规划批准应用时，编码基线固定为该次规划
       * 冻结的代码快照（不跟随源仓库后来移动的 HEAD）；存在但不可核验时
       * 结构化阻塞，不静默回退。 */
      approvedPlanningBaseline(projectId, featureId) {
        try {
          return readApprovedPlanningCodeBaseline(session, projectId, featureId);
        } catch (error) {
          if (error instanceof StorageError) {
            throw new PublicError(error.kind === 'not_found' ? 'not_found' : 'conflict', 'execution.start', undefined, {
              details: { reason: 'planning_baseline_unverifiable', ...(error.details?.reason ? { baselineReason: error.details.reason } : {}) },
              ...(error.details === undefined ? {} : { cause: error }),
            });
          }
          throw error;
        }
      },
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    // P05-1 / F-003：一次性规划启动服务（ExecutionController 同一纪律：事务外
    // 请求/预算纯校验 + 短写事务内重核与原子提交；不装配模型调用，accepted
    // 不代表规划完成）。
    const planningStart: PlanningStartPort = executionDebug.instrument('planning', createPlanningStartService({
      assertCanDispatch() {
        if (startupRecovery.blocked() && startupRecovery.state().reason !== 'workspace_reconciliation_required')
          throw new PublicError('resource_busy', 'planning.start', undefined, { details: { reason: startupRecovery.state().reason } });
        /* Planner uses an isolated snapshot workspace. Historical interrupted
         * coding Attempts may keep execution recovery blocked, but planning is
         * admitted when the planning claim's own held/quarantined resource
         * checks pass. Execution/resume keeps the stricter recovery gate. */
      },
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    // P03-5 / F-011：workspace 栈装配（docs/phases/p03/p03-5-workspace-host-integration-contract.md §2）。
    // 授权根=数据根 + 登记绑定规范源路径（后者由 work-workspace authority 在每次
    // 核验时 realpath + repoIdentity/gitCommonDir 复核）；worktree 目标恒在数据根内。
    const workWorkspaceAuthority = createWorkWorkspaceAuthority({
      authorizedRoots: [basePathService.dataRoot()],
      inspector: repositoryInspector,
      preparationPaths: pathService,
      planningInspectorForBinding: plannerInspector,
    });
    const workspaceCommandProcess = executionDebug.instrument('process', createProcessPort());
    const probeProcesses = createProbeProcessAdapter({ dataRoot: basePathService.dataRoot(), processes: workspaceCommandProcess });
    const confirmProbeIdentity = async (identity: CommandProcessIdentity) => ({ launchId: identity.launchId });
    if (typeof workspaceCommandProcess.recoverStop !== 'function') {
      throw new StorageError('corrupt', OPERATION, 'recoverStop 未装配（生产进程适配器必须提供整组缺席证明）');
    }
    const recoverWorkspaceStop = workspaceCommandProcess.recoverStop;
    const verifyWorkspaceStop = (identity: CommandProcessIdentity) =>
      recoverWorkspaceStop(identity);
    const workspaceStopVerifier = executionDebug.instrument('stop', createWorkResourceStopVerifier({
      process: workspaceCommandProcess,
      observeStopped: observeCommandProcessStopped,
      // 真实可信停止证据是整组缺席证明（recoverStop）；无额外外部收尾步骤。
      finalize: async () => true,
    }));
    const workResources = executionDebug.instrument('resources', createSqliteWorkResourceAccess(session, {
      workspaceAuthority: workWorkspaceAuthority,
      stopVerifier: workspaceStopVerifier,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    }));
    const runtimeFallbackSwitch = createSqliteRuntimeFallbackSwitchService(session, {
      workspaceAuthority: workWorkspaceAuthority,
      stopVerifier: workspaceStopVerifier,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const workspacePublisher = createArtifactPublisher({
      artifacts: artifactStore,
      files: artifactFileStore,
      limits: { maxSizeBytes: 4 * 1024 * 1024, timeoutMs: 30_000 },
    });
    /** workspace_evidence 证据发布：绝不在 SQLite 事务内调用（装配不变量断言）。 */
    const publishWorkspaceEvidence = async (
      projectId: string,
      operationId: string,
      evidence: Readonly<Record<string, unknown>>,
    ): Promise<string> => {
      if (session.database.inTransaction) {
        throw new TypeError('workspace 证据发布不得在 SQLite 事务内（装配不变量）');
      }
      const body = Buffer.from(JSON.stringify(evidence));
      const published = await workspacePublisher.publishArtifact({
        projectId,
        kind: 'workspace_evidence',
        mediaType: 'application/json',
        expectedHash: createHash('sha256').update(body).digest('hex'),
        locator: `evidence/${operationId}.json`,
        content: [body],
      });
      return published.artifact.id;
    };
    /** 进程身份确认：先持久提交身份证据（evidence/<launchId>.json）再放行变更性 argv。 */
    const confirmWorkspaceProcessIdentity = (projectId: string) =>
      async (identity: CommandProcessIdentity): Promise<CommandProcessIdentity> => {
        await publishWorkspaceEvidence(projectId, identity.launchId, {
          schemaVersion: 1,
          processIdentity: identity,
        });
        return identity;
      };
    const workspaceGitLock = createQueuedGitPublicMetadataLock();
    const recoveryInspectorForCall = async (projectId: string) => {
      const binding = await stateStore.getRepositoryBinding(projectId);
      return gitAdapters.createWorkspaceInspector({
        authorizedRoots: [basePathService.dataRoot(), binding.canonicalPath],
        processes: probeProcesses,
        confirmProcessIdentity: confirmProbeIdentity,
      });
    };
    const recoverySnapshots = createSqliteWorkRecoveryReconciliationStore(session, { resources: workResources, nowUtcMs });
    const codingReconciler = createWorkRecoveryReconciler({
      store: recoverySnapshots,
      inspect: async (projectId, baseline) => (await recoveryInspectorForCall(projectId)).inspect(baseline),
      git: createRecoveryGitReader({
        driverFor: () => gitAdapters.createGitCommitDriver({
          processes: probeProcesses,
          confirmProcessIdentity: confirmProbeIdentity,
        }),
      }),
      artifacts: createArtifactVerifier({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxReadBytes: 4 * 1024 * 1024 },
      }),
      stopVerifier: workspaceStopVerifier,
      publishEvidence: (projectId, evidence) => publishWorkspaceEvidence(projectId, randomUUID(), { ...evidence }),
      lock: workspaceGitLock,
      nowUtcMs,
    });
    const startupReconciler = createPlanningStoppedRecovery({ session, fallback: codingReconciler, snapshots: recoverySnapshots,
      artifacts: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 4 * 1024 * 1024 } }),
      paths: pathService, inspector: repositoryInspector, inspectorForBinding: plannerInspector, resources: workResources, stopVerifier: workspaceStopVerifier,
      binding: projectId => stateStore.getRepositoryBinding(projectId),
      publish: (projectId, evidence) => publishWorkspaceEvidence(projectId, randomUUID(), evidence), nowUtcMs });
    const startupRecovery = executionDebug.instrument('startup', createWorkStartupRecovery({
      async recoverUncreatedWorkspaces() {
        await recoverCreatedWorkspacePreparations(session, {
          resources: workResources, workspaceAuthority: workWorkspaceAuthority, gitLock: workspaceGitLock,
          inspectorFor: recoveryInspectorForCall, observeStopped: observeCommandProcessStopped,
          verifyDirectory: verifyPreparationDirectoryIdentity, publishEvidence: publishWorkspaceEvidence, nowUtcMs,
        });
        await recoverRetainedWorkspacePreparations(session, {
          resources: workResources, workspaceAuthority: workWorkspaceAuthority, gitLock: workspaceGitLock,
          inspectorFor: recoveryInspectorForCall, observeStopped: observeCommandProcessStopped,
          verifyDirectory: verifyPreparationDirectoryIdentity, publishEvidence: publishWorkspaceEvidence, nowUtcMs,
        });
        await recoverUncreatedWorkspacePreparations(session, {
          resources: workResources, workspaceAuthority: workWorkspaceAuthority,
          inspectorFor: recoveryInspectorForCall, publishEvidence: publishWorkspaceEvidence, nowUtcMs,
        });
      },
      async recoverAuxiliaryWriters() {
        const rows = session.database.prepare(`SELECT project_id,run_id,ordinal,process_identity FROM feature_repair_attempts
          WHERE status IN ('reserved','running','uncertain') LIMIT 129`).all() as
          { project_id: string; run_id: string; ordinal: number; process_identity: string | null }[];
        if (rows.length > 128) throw new Error('feature_repair_recovery_limit');
        for (const row of rows) {
          if (row.process_identity !== null) {
            const stopped = await workspaceCommandProcess.recoverStop!(JSON.parse(row.process_identity));
            if (!stopped.confirmed) throw new Error('feature_repair_stop_unconfirmed');
          }
          session.transactWrite('FeatureRepair.recover', () => {
            session.database.prepare(`UPDATE feature_repair_attempts SET status='interrupted',stop_confirmed=1
              WHERE project_id=? AND run_id=? AND ordinal=?`).run(row.project_id, row.run_id, row.ordinal);
          });
        }
        await recoverStoppedFinalizationResources({ session, resources: workResources, artifacts: artifactStore,
          files: artifactFileStore, publisher: workspacePublisher, inspectorFor: workspaceInspectorForCall,
          recoverTerminalWorkspace: createTerminalWorkspaceRecovery({ session, resources: workResources,
            artifacts: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16000000 } }),
            processes: { ...workspaceCommandProcess, recoverStop: observeCommandProcessStopped }, inspectorFor: workspaceInspectorForCall,
            retain: input => workspaceRetentionService.retain(input), publishEvidence: publishWorkspaceEvidence, nowUtcMs }),
          processes: { ...workspaceCommandProcess, recoverStop: observeCommandProcessStopped }, nowUtcMs });
      },
      isolatedRestore: dataRestoreIsolation,
      store: createSqliteWorkStartupRecoveryStore(session, { nowUtcMs }),
      process: workspaceCommandProcess,
      stoppedProcess: { recoverStop: observeCommandProcessStopped },
      nowUtcMs,
      publishEvidence: (projectId, evidence) => publishWorkspaceEvidence(projectId, randomUUID(), { ...evidence }),
      reconcile: evidence => startupReconciler.reconcile(evidence),
      /* P05-1 / F-010：规划窗口恢复（fence 后、通用逐个核对前；受信制品核验
       * + 幂等补完；证据不足保留 blocked/interrupted 与诊断）。 */
      planning: createPlanningStartupRecovery({
        store: createSqlitePlanningRecoveryStore(session, { nowUtcMs }),
        verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore,
          limits: { maxReadBytes: 2 * 1024 * 1024 } }),
        ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
      }),
    }));
    if (object.workStartupRecoveryRequired === true || dataRestoreIsolation) startupRecovery.enter();
    /* P07-1 / F-008：显式 resume 前的受信补回执结算：复用启动恢复核对器与
     * 持久观察；全部积压解决后重评恢复门控并恢复周期调度（幂等）。 */
    let resumeRecoveryCompletionHook: () => void = () => undefined;
    let recoverTaskPush: (projectId: string, runId: string, expectedRevision: number) => Promise<boolean> = async () => false;
    let recoverTaskCommit: typeof recoverTaskPush = async () => false;
    let recoverTaskVerification: typeof recoverTaskPush = async () => false;
    let recoverFeatureCloseout: typeof recoverTaskPush = async () => false;
    let recoverRunBacklog: typeof recoverTaskPush = async () => false;
    const workRecoveryResumption = executionDebug.instrument('recovery', createWorkRecoveryResumptionService({
      startupRecovery,
      sources: createSqliteWorkStartupRecoveryStore(session, {
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      }),
      reconciler: startupReconciler,
      onRecoveryComplete: () => resumeRecoveryCompletionHook(),
    }));
    const taskClaims = createSqliteTaskClaimStore(session, {
      maintenanceGate,
      assertCanClaim() {
        if (startupRecovery.blocked()) throw new StorageError('conflict', 'TaskClaim.claimTask',
          'Work startup recovery is incomplete', { details: { reason: 'startup_recovery' } });
      },
      workspaceAuthority: workWorkspaceAuthority,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const workspacePreparationStore = createSqliteWorkspacePreparationStore(session, {
      resources: workResources,
      workspaceAuthority: workWorkspaceAuthority,
      integrationBaselineGate(input) {
        executionBaselineAuthority.assertPreparation(input);
      },
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const workspaceRetentionStore = createSqliteWorkspaceRetentionStore(session, {
      resources: workResources,
      workspaceAuthority: workWorkspaceAuthority,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const workspaceCleanerStore = createSqliteWorkspaceCleanerStore(session, {
      resources: workResources,
      authorize: projectId => maintenanceGate.read().state === 'idle'
        && (session.database.prepare('SELECT status FROM projects WHERE id=?').get(projectId) as {status:string}|undefined)?.status === 'active'
        && readWorkspaceCleanupPolicy(session,projectId)?.enabled === true,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const workspaceDiscardStore = createSqliteWorkspaceDiscardStore(session, {
      resources: workResources,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    /** 按调用构造受界检查器：数据根 + 该次调用项目登记绑定的规范源路径。 */
    const workspaceInspectorForCall = async (projectId: string) => {
      const binding = await stateStore.getRepositoryBinding(projectId);
      const inspector = gitAdapters.createWorkspaceInspector({
        authorizedRoots: [basePathService.dataRoot(), binding.canonicalPath],
        processes: probeProcesses,
        confirmProcessIdentity: confirmProbeIdentity,
      });
      // 恢复、收尾和工作区回收也必须沿用规划阶段的仓库身份迁移门禁。
      // 旧绑定可能仍保存设备相关身份，但只有已验证的 remount 证据才能
      // 将当前稳定实体身份映射回历史绑定；未知替换仍返回不匹配身份。
      const approved = binding.gitCommonDir === null
        ? null
        : readApprovedRepositoryIdentity(basePathService.dataRoot(), binding);
      const before = binding.gitCommonDir !== null && typeof approved === 'string'
        ? readStableRepositoryIdentity(binding.gitCommonDir) : null;
      return {
        ...inspector,
        async inspect(baseline: unknown) {
          const inspected = await inspector.inspect(baseline);
          if (binding.gitCommonDir === null || approved === null || inspected.repository.gitCommonDir !== binding.gitCommonDir) {
            return inspected;
          }
          const after = readStableRepositoryIdentity(binding.gitCommonDir);
          return before === approved && after === approved
            ? { ...inspected, repository: { ...inspected.repository, repoIdentity: binding.repoIdentity } }
            : { ...inspected, repository: { ...inspected.repository, repoIdentity: '' } };
        },
      };
    };
    // P03-9 / F-008：显式 resume 的重新授权与现场核验。facts 读取在同一只读事务
    // 内取目标 Run/Batch、工作区与占用；inspector 按项目登记绑定构造受界检查器。
    // 生产装配注入启动恢复门控，恢复未完成时提交事务内拒绝解除暂停。
    const executionResume: ExecutionResumePort = executionDebug.instrument('resume', createExecutionResumeService({
      ...(executionPreflight ? { preflight: executionPreflight } : {}),
      facts: createSqliteExecutionResumeFactsReader(session, {
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      }),
      dag: createSqliteTaskDagStore(session),
      attempts: createSqliteAttemptAccess(session),
      permissions: TRUSTED_PROJECT_PERMISSIONS_READER,
      async inspectorFor(projectId: string) {
        return workspaceInspectorForCall(projectId);
      },
      assertCanResume({ recoveryOnly }) {
        // Explicit resume revalidates the target Run's own Attempt, leases,
        // workspace and authorization in execution-resume. A stale global
        // startup-recovery flag must not block an already reconciled Run;
        // it remains a gate for automatic dispatch and new claims.
        void recoveryOnly;
      },
      recoveryResumption: { async settleReceiptBacklog(input) {
        // Prefer finishing the original verification/commit over generic occupancy
        // settlement, which can return a stopped Task to pending for a new Attempt.
        if (input.targetKind === 'run' && input.expectedRevision !== undefined) {
          if (await recoverRunBacklog(input.projectId, input.targetId, input.expectedRevision)) {
            await workExecution.reconcileCompletedActivities();
            if (startupRecovery.blocked()) await startupRecovery.retry();
            return { settled: true };
          }
        }
        if (input.recoveryOnly === true) {
          const settled = (await startupRecovery.recoverFailedVerification?.(input))?.settled ?? false;
          if (settled) {
            await workExecution.reconcileCompletedActivities();
            return { settled: true };
          }
        }
        return workRecoveryResumption.settleReceiptBacklog(input);
      } },
      verifyPlanningWorkspace: startupReconciler.verifyWorkspace,
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    // P03-9 / F-010：retryFinal 先复用 F-009 只读资格/范围（真实证据按文件
    // 完整性核验），再在命令短事务内重开可继续父 Batch、扣减 Run 名额并
    // 创建 finalization-only Run。生产装配不在事务外启动 Runtime/Attempt。
    const finalizationRetryPlanner = executionDebug.instrument('retryFinal', createFinalizationRetryPlanner({
      facts: createSqliteExecutionResumeFactsReader(session, {
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      }),
      dag: createSqliteTaskDagStore(session),
      taskEvidence: queryStore,
      featureDelivery: queryStore,
      artifacts: createArtifactVerifier({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxReadBytes: 16_000_000 },
      }),
      async inspectorFor(projectId: string) {
        return workspaceInspectorForCall(projectId);
      },
    }));
    const finalizationRetry: FinalizationRetryExecutionPort = executionDebug.instrument('retryFinal', createFinalizationRetryExecutionService({
      planner: finalizationRetryPlanner,
      recoverWorkspace: async request => {
        const recovered = await createTerminalWorkspaceRecovery({ session, resources: workResources,
          artifacts: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
          processes: workspaceCommandProcess, inspectorFor: workspaceInspectorForCall,
          retain: input => workspaceRetentionService.retain(input), publishEvidence: publishWorkspaceEvidence, nowUtcMs,
        })(request);
        if (recovered) {
          if (startupRecovery.blocked()) await startupRecovery.retry();
          workExecution.start();
        }
        return recovered;
      },
      facts: createSqliteExecutionResumeFactsReader(session, {
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      }),
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    const workspacePreparation = {
      async prepare(raw: unknown): Promise<WorkspaceOperationCommit> {
        // 服务入口立即复核完整输入；此处只最小提取 projectId 以装配受界检查器。
        const input = raw as WorkspacePreparationInput;
        const projectId = validateStableId(
          (input?.identity as { projectId?: unknown } | undefined)?.projectId,
          { operation: 'Workspace.prepare' },
          'identity.projectId',
        );
        const inspector = await workspaceInspectorForCall(projectId);
        const confirm = confirmWorkspaceProcessIdentity(projectId);
        return createWorkspacePreparationService({
          store: workspacePreparationStore,
          authority: workWorkspaceAuthority,
          resources: workResources,
          gitLock: workspaceGitLock,
          preparer: gitAdapters.createFeatureWorktreePreparer({ inspector, confirmProcessIdentity: confirm }),
          verifyPreparationStop: verifyWorkspaceStop,
          publishEvidence: publishWorkspaceEvidence,
        }).prepare(input);
      },
    };
    /* DAG / F-002：规划快照工作区准备器（detached worktree；只读 repository
     * inspector 核对；受监督 Git；不建编码分支/不写 managed_workspaces）。 */
    const planningSnapshotWorkspace = {
      async ensure(raw: unknown) {
        const input = raw as { binding?: { projectId?: unknown }; featureId?: unknown; headCommit?: unknown };
        const projectId = validateStableId(
          (input?.binding as { projectId?: unknown } | undefined)?.projectId,
          { operation: 'PlanningWorkspace.ensure' },
          'binding.projectId',
        );
        return gitAdapters.createPlanningSnapshotWorktreePreparer({
          inspector: plannerInspector(await stateStore.getRepositoryBinding(projectId)),
          paths: pathService,
          confirmProcessIdentity: confirmWorkspaceProcessIdentity(projectId),
        }).ensure(raw as Parameters<ReturnType<typeof gitAdapters.createPlanningSnapshotWorktreePreparer>['ensure']>[0]);
      },
    };
    const workspaceRetentionService = executionDebug.instrument('cleanup', createWorkspaceRetentionService({
      store: workspaceRetentionStore,
      stopVerifier: workspaceStopVerifier,
      publishEvidence: publishWorkspaceEvidence,
    }));
    const workspaceRetention = {
      retain(raw: unknown): Promise<WorkspaceOperationCommit> {
        return workspaceRetentionService.retain(validateWorkspaceRetentionInput(raw));
      },
    };
    const workspaceCleaner = {
      async clean(raw: unknown): Promise<WorkspaceOperationCommit> {
        const input = validateWorkspaceCleanerInput(raw);
        const inspector = await workspaceInspectorForCall(input.identity.projectId);
        return createWorkspaceCleanerService({
          store: workspaceCleanerStore,
          gitLock: workspaceGitLock,
          cleaner: gitAdapters.createFeatureWorktreeCleaner({
            inspector,
            confirmProcessIdentity: confirmWorkspaceProcessIdentity(input.identity.projectId),
          }),
          verifyCleanupStop: verifyWorkspaceStop,
          publishEvidence: publishWorkspaceEvidence,
        }).clean(input);
      },
    };
    const featureWorkspaceCleanup = createSqliteFeatureWorkspaceCleanup({session,
      journal:createWorkspaceCleanupJournal(session,nowUtcMs),
      confirmPush:async(_projectId,baseline,push,assertCurrent)=>{
        const remoteProbes=createProbeProcessAdapter({dataRoot:basePathService.dataRoot(),processes:workspaceCommandProcess,allowRemoteRead:true});
        const driver=gitAdapters.createGitCommitDriver({processes:remoteProbes,confirmProcessIdentity:confirmProbeIdentity}).open(baseline,assertCurrent);
        return await driver.remoteIdentity!(push.remote)===push.remote_digest
          && await driver.remoteHead!(push.remote,push.branch)===push.commit_sha;
      },
      preserveOutputs:(projectId,featureId,baseline,headCommit,assertCurrent)=>
        createWorkspaceOutputArchiver({dataRoot:basePathService.dataRoot()}).preserve({
          projectId,featureId,workspacePath:baseline.canonicalPath,headCommit,
        },assertCurrent),
      policy: async projectId => readWorkspaceCleanupPolicy(session,projectId),
      workspace: (projectId,featureId) => createSqliteWorkspaceAccess(session,{resources:workResources}).readWorkspace(projectId,featureId),
      inspector: workspaceInspectorForCall, publishEvidence: publishWorkspaceEvidence,
      clean: input => workspaceCleaner.clean(input), nowUtcMs,
    });
    const workspaceCleanupRuntime = executionDebug.instrument('cleanup', createWorkspaceCleanupRuntime({
      sweepPlanning: async canContinue => {
        await createPlanningWorkspaceCleanup({session,dataRoot:basePathService.dataRoot(),processes:workspaceCommandProcess,
          lock:workspaceGitLock,binding:projectId=>stateStore.getRepositoryBinding(projectId),inspector:()=>repositoryInspector,nowUtcMs:nowUtcMs??Date.now,
          canContinue:()=>canContinue()&&!dataRestoreIsolation&&maintenanceGate.read().state==='idle'}).sweep();
      },
      list: () => dataRestoreIsolation || maintenanceGate.read().state !== 'idle' ? [] : featureWorkspaceCleanup.list(),
      clean: (projectId,featureId,target) => featureWorkspaceCleanup.cleanFeature(projectId,featureId,target),
    }));
    const workspaceDiscardPreviewStore = createSqliteWorkspaceDiscardPreviewStore(session, {
      resources: workResources,
    });
    const workspaceDiscard: WorkspaceDiscardService = {
      async preview(raw: unknown) {
        const input = validateWorkspaceDiscardPreviewInput(raw);
        const inspector = await workspaceInspectorForCall(input.projectId);
        return createWorkspaceDiscardService({
          previewStore: workspaceDiscardPreviewStore,
          store: workspaceDiscardStore,
          inspector,
          gitLock: workspaceGitLock,
          discarder: gitAdapters.createFeatureWorktreeDiscarder({
            inspector,
            confirmProcessIdentity: confirmWorkspaceProcessIdentity(input.projectId),
          }),
          verifyDiscardStop: verifyWorkspaceStop,
          publishEvidence: publishWorkspaceEvidence,
          ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
        }).preview(input);
      },
      async confirm(raw: unknown) {
        const input = validateWorkspaceDiscardConfirmInput(raw);
        const inspector = await workspaceInspectorForCall(input.projectId);
        return createWorkspaceDiscardService({
          previewStore: workspaceDiscardPreviewStore,
          store: workspaceDiscardStore,
          inspector,
          gitLock: workspaceGitLock,
          discarder: gitAdapters.createFeatureWorktreeDiscarder({
            inspector,
            confirmProcessIdentity: confirmWorkspaceProcessIdentity(input.projectId),
          }),
          verifyDiscardStop: verifyWorkspaceStop,
          publishEvidence: publishWorkspaceEvidence,
          ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
        }).confirm(input);
      },
    };
    // F-012：受信现场读取——有 Feature 受管 worktree 时复用其当前身份；首次
    // Planner 尚无 worktree 时，使用已注册源仓库的只读 HEAD/工作树摘要作为
    // 规划基线。规划输入只携带身份和摘要，后续 Runtime 仍经 Workspace
    // Preparation 创建/核验受管 worktree；绝不把源仓库作为编码 cwd。
    const readReworkScene = async (projectId: string, featureId: string) => {
      const managed = createSqliteWorkspaceAccess(session, { resources: workResources,
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }) })
        .readWorkspace(projectId, featureId);
      if (managed === null || managed.gitCommonDir === null) return null;
      const inspector = await workspaceInspectorForCall(projectId);
      const inspection = await inspector.inspect({
        repositoryBindingId: managed.repositoryBindingId,
        repositoryBindingRevision: managed.repositoryBindingRevision,
        repoIdentity: managed.repoIdentity,
        canonicalPath: managed.canonicalPath,
        gitCommonDir: managed.gitCommonDir,
        branch: managed.branch,
        baseCommit: managed.baseCommit,
      });
      return { worktreeId: managed.id, headCommit: inspection.repository.headCommit, codeDigest: inspection.codeDigest };
    };
    // P05-1 / F-004：规划输入准备服务（复用输入采集/Artifact 发布/复验/权限面
    // 与受管工作区现场读取；代码基线 = 既有 readReworkScene 同一受管 worktree
    // 现场身份，只读，不改变开发仓库分支/worktree）。全程写事务外；供
    // planning Run 派发/认领（F-005+）在提交或启动前调用。
    const planningInputPrepare: PlanningInputPreparePort = createPlanningInputPrepareService({
      promptTemplates: loadBuiltinPromptTemplates(),
      views: createSqlitePlanningContextStore(session, nowUtcMs === undefined ? {} : { nowUtcMs }),
      inputs: createExecutionInputService({
        artifacts: artifactStore,
        publisher: createArtifactPublisher({
          artifacts: artifactStore,
          files: artifactFileStore,
          limits: { maxSizeBytes: 16_000_000, timeoutMs: 60_000 },
        }),
        verifier: createArtifactVerifier({
          artifacts: artifactStore,
          files: artifactFileStore,
          limits: { maxReadBytes: 16_000_000 },
        }),
        sources: createInputSourceFileReader({
          roots: { ...(object.inputSourceRoots as Record<string, string> | undefined) },
        }),
        limits: {
          maxItems: 64,
          maxItemBytes: 4_000_000,
          maxTotalBytes: 16_000_000,
          captureTimeoutMs: 60_000,
          readTimeoutMs: 60_000,
        },
        ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
      }),
      artifacts: artifactStore,
      publisher: createArtifactPublisher({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxSizeBytes: 2_000_000, timeoutMs: 60_000 },
      }),
      verifier: createArtifactVerifier({
        artifacts: artifactStore,
        files: artifactFileStore,
        limits: { maxReadBytes: 2_000_000 },
      }),
      permissions: TRUSTED_PROJECT_PERMISSIONS_READER,
      readCodeBaseline: async input => {
        // Planner 的代码基线固定取项目绑定源仓库的只读快照。首次规划时
        // worktree 尚不存在；调度前后 worktree 的创建不应改变规划输入摘要。
        // DAG / F-002：快照身份携带仓库绑定（id/revision/repoIdentity）并纳入
        // codeBaselineDigest——绑定重登记/并发计数漂移在启动前重核 fail-closed。
        const binding = await stateStore.getRepositoryBinding(input.projectId);
        const inspection = await plannerInspector(binding).inspect(binding.canonicalPath);
        if (inspection.repoIdentity !== binding.repoIdentity || inspection.gitCommonDir !== binding.gitCommonDir
          || inspection.canonicalPath !== binding.canonicalPath) {
          throw new PublicError('conflict', 'planning.baseline', undefined,
            { details: { reason: 'repository_binding_changed' } });
        }
        if (inspection.headCommit === null || inspection.workingTreeDigest === undefined) return null;
        return { worktreeId: binding.id, headCommit: inspection.headCommit, codeDigest: inspection.workingTreeDigest,
          repositoryBindingId: binding.id, repositoryBindingRevision: binding.bindingRevision, repoIdentity: binding.repoIdentity };
      },
      limits: DEFAULT_PLANNING_INPUT_PREPARE_LIMITS,
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    });
    const workRecoveryContinuation = createWorkRecoveryContinuationService({
      attempts: createSqliteAttemptAccess(session), artifacts: artifactStore,
      verifier: createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore, limits: { maxReadBytes: 16_000_000 } }),
      publisher: createArtifactPublisher({ artifacts: artifactStore, files: artifactFileStore,
        limits: { maxSizeBytes: 2_000_000, timeoutMs: 60_000 } }),
      recoveryCatalog: recoveryCatalog, ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    });
    const verificationStops = createVerificationStopControl();
    // Closeout observes settled historical processes; only explicit stop control may signal them.
    const closeoutProcesses = { ...workspaceCommandProcess, recoverStop: observeCommandProcessStopped };
    recoverFeatureCloseout = createFeatureCloseoutRecovery({ session, resources: workResources,
      artifacts: artifactStore, files: artifactFileStore, publisher: workspacePublisher,
      processes: closeoutProcesses, inspectorFor: workspaceInspectorForCall, nowUtcMs }).recover;
    let batchFinalizationRuntime: ReturnType<typeof createBatchFinalizationRuntime> | undefined;
    const workExecution = executionDebug.instrument('dispatch', assembleWorkExecution({ session,
      shutdownSafeProbe: async identity => {
        const snapshot = workResources.readForRecovery(identity);
        if (snapshot.leases.length === 0) {
          // A recovered, passed Task has already settled the whole resource group.
          // Reobserve its retained verifier processes without minting a release token.
          const passed = session.database.prepare(`SELECT a.id FROM attempts a
            JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
            JOIN sessions s ON s.project_id=a.project_id AND s.id=a.session_id AND s.attempt_id=a.id
            WHERE a.project_id=? AND a.id=? AND a.status IN ('succeeded','failed')
              AND t.status='passed' AND t.execution_version=a.execution_version AND s.status='stopped'
              AND s.result_ref IS NOT NULL`).get(identity.projectId, identity.attemptId);
          if (!passed) return false;
          const stopped = await Promise.all((snapshot.verificationProcesses ?? []).map(process => observeCommandProcessStopped(process)));
          return stopped.every(result => result.confirmed === true)
            && isDeepStrictEqual(snapshot, workResources.readForRecovery(identity));
        }
        const token = await workspaceStopVerifier.verify(snapshot, 'observe');
        return token !== null && isDeepStrictEqual(workspaceStopVerifier.inspect(token), workResources.readForRecovery(identity));
      },
      finalizationFactory: identity => assembleFinalization({ ...identity, session, resources: workResources,
        planner: finalizationRetryPlanner, artifacts: artifactStore, files: artifactFileStore, publisher: workspacePublisher,
        processes: closeoutProcesses, inspectorFor: workspaceInspectorForCall,
        driverFor: (projectId, signal, observeStop) => gitAdapters.createGitCommitDriver({ signal, observeStop,
          confirmProcessIdentity: confirmWorkspaceProcessIdentity(projectId) }),
        lock: workspaceGitLock, stopControl: verificationStops, nowUtcMs,
        confirmProcessIdentity: async (projectId, process) => { await confirmWorkspaceProcessIdentity(projectId)(process); },
      }),
      ...(object.workTaskVerificationFactory === null ? {} : {
      taskVerificationFactory: (object.workTaskVerificationFactory as CoreApplicationOptions['workTaskVerificationFactory'])
        ?? (identity => assembleWorkTaskVerification({ ...identity, session, resources: workResources,
        artifacts: artifactStore, files: artifactFileStore, publisher: workspacePublisher,
        processes: workspaceCommandProcess, inspectorFor: workspaceInspectorForCall,
        driverFor: (projectId, signal, observeStop) => gitAdapters.createGitCommitDriver({ signal, observeStop,
          confirmProcessIdentity: confirmWorkspaceProcessIdentity(projectId) }),
        lock: workspaceGitLock, stopControl: verificationStops, nowUtcMs,
        completion: () => taskVerificationCompletion,
        confirmProcessIdentity: async (projectId, process) => { await confirmWorkspaceProcessIdentity(projectId)(process); },
      })), }),
      integration: {
        ensure: (projectId, runId) => dagIntegration!.ensure(projectId,runId),
        consumeRepairForRun: (projectId, runId) => dagIntegration!.consumeRepairForRun(projectId,runId),
        recover: () => dagIntegration!.recover(),
        enterQuiesce: () => dagIntegration!.enterQuiesce(),
        awaitQuiesce: budgetMs => dagIntegration!.awaitQuiesce(budgetMs),
        activeCount: () => dagIntegration!.activeCount(),
      },
      planningWorkspacePreparer: planningSnapshotWorkspace,
      featureCloseoutFactory: identity => assembleFeatureCloseout({ ...identity, session, resources: workResources,
        artifacts: artifactStore, files: artifactFileStore, publisher: workspacePublisher,
        processes: closeoutProcesses, inspectorFor: workspaceInspectorForCall,
        driverFor: (projectId, signal, observeStop) => gitAdapters.createGitCommitDriver({ signal, observeStop,
          confirmProcessIdentity: confirmWorkspaceProcessIdentity(projectId) }),
        lock: workspaceGitLock, stopControl: verificationStops, nowUtcMs,
        confirmProcessIdentity: async (projectId, process) => { await confirmWorkspaceProcessIdentity(projectId)(process); },
        ...(dataRestoreIsolation || object.workRuntimeFactory === undefined ? {} : { repair: {
          runtimeFactory: object.workRuntimeFactory as WorkRuntimeFactory, capabilityCatalog,
          dataRoot: basePathService.dataRoot(), projectResources: projectResourceService } }),
      }),
      application: { dataRoot: basePathService.dataRoot(), artifactStore, artifactFileStore, stateStore,
        maintenanceGate,
        configurationService, projectResourceService, workWorkspaceAuthority, taskClaims, workspacePreparation, executionInputPrepare,
        planningInputPrepare, runtimeRecovery, runtimeRecoveryCatalog: recoveryCatalog, workRecoveryContinuation },
      capabilityCatalog, runtimeFactory: dataRestoreIsolation ? undefined : object.workRuntimeFactory as WorkRuntimeFactory | undefined,
      notificationWake: () => notificationRuntime.wake(), deliveryWake: () => batchFinalizationRuntime?.wake(),
      recordingMode: object.workRecordingMode as CoreApplicationOptions['workRecordingMode'], nowUtcMs, readReworkScene, startupRecovery,
      onRunEntered: executionProgress.enterRun,
      ...(object.finalizationExecution === undefined ? {} : {
        finalizationExecution: object.finalizationExecution as FinalizationExecutionPort,
      }),
      ...(object.finalizationCompletion === undefined ? {} : {
        finalizationCompletion: object.finalizationCompletion as FinalizationCompletionPort,
      }),
      ...(object.planningExecution === undefined ? {} : {
        planningExecution: object.planningExecution as NonNullable<Parameters<typeof assembleWorkExecution>[0]['planningExecution']>,
      }) }));
    /* P07-1 / F-008：受信补回执后恢复状态重评为 complete 时，恢复周期调度
     * （start 幂等；startup 时被 blocked 跳过的定时器在此补启）。 */
    dagIntegration = assembleDagIntegration({gitAdapters,session,dataRoot:basePathService.dataRoot(),artifacts:artifactStore,files:artifactFileStore,
      capabilityCatalog,
      runtimeFactory: dataRestoreIsolation ? undefined : object.gitAgentRuntimeFactory as ProductionGitAgentRuntimeFactory | undefined,
      publisher:workspacePublisher,processes:workspaceCommandProcess,lock:workspaceGitLock,nowUtcMs,
      assertCanDispatch() {
        if(dataRestoreIsolation || startupRecovery.blocked()) throw new PublicError('resource_busy','execution.start',undefined,{details:{reason:'startup_recovery'}});
      },
      wake:()=>{notificationRuntime.wake();},
    });
    resumeRecoveryCompletionHook = () => { workExecution.start(); };
    // P03-9 / F-003：Verifier 停止登记与取消提交后的停止控制。Runtime 停止复用
    // WorkExecution.cancel 的既有受监督命令路径；Verifier 使用同一 CommandProcess
    // AbortSignal 停止路径。证据经既有 Artifact 发布，不写供应商私有存储。
    const executionStopControl = createExecutionStopControl({
      runStopModel: true,
      atomic: atomicStore,
      attempts: createSqliteAttemptAccess(session),
      resources: workResources,
      stopRuntime: identity => workExecution.cancel(identity),
      verifiers: verificationStops,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
      async publishEvidence(projectId, operationId, evidence) {
        const body = Buffer.from(JSON.stringify(evidence));
        const published = await workspacePublisher.publishArtifact({
          projectId, kind: 'execution_stop_evidence', mediaType: 'application/json',
          expectedHash: createHash('sha256').update(body).digest('hex'),
          locator: `stops/${operationId}.json`, content: [body],
        });
        return published.artifact.id;
      },
    });
    // F-012：验证收尾/显式继续共用的生命周期窄存取（同一受信身份与事务面）。
    const attemptLifecycle = createSqliteAttemptLifecycleStore(session, {
      workspaceAuthority: workWorkspaceAuthority,
      stopVerifier: workspaceStopVerifier,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const commitTask = createSqliteTaskCommitter({ session, resources: workResources, stopVerifier: workspaceStopVerifier,
      publisher: workspacePublisher, files: artifactFileStore, stopControl: verificationStops,
      inspectorFor: workspaceInspectorForCall,
      driverFor: (projectId, signal, observeStop) => gitAdapters.createGitCommitDriver({ signal, observeStop,
        confirmProcessIdentity: confirmWorkspaceProcessIdentity(projectId) }),
      lock: workspaceGitLock, ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }) });
    const taskVerificationCompletion = executionDebug.instrument('verification', createTaskVerificationCompletionService({
      attempts: createSqliteAttemptAccess(session),
      resources: workResources,
      stopVerifier: workspaceStopVerifier,
      verification: verificationStore,
      lifecycle: attemptLifecycle,
      publisher: workspacePublisher,
      commitTask: input => commitTask({ ...input, codeDigest: input.observation.afterIdentity.codeDigest,
        expectedHead: input.observation.afterIdentity.headCommit,
        ...(input.assertDeliveryCurrent ? { assertCurrent: tx => input.assertDeliveryCurrent!(tx) } : {}) }),
      verifyEvidence: (projectId, batchId) => verifyStoredVerificationOutputs({ verification: verificationStore,
        artifacts: artifactStore, files: artifactFileStore }, projectId, batchId),
      ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }));
    recoverTaskPush = createTaskPushRecovery({ session, artifacts: artifactStore, files: artifactFileStore,
      resources: workResources, stopVerifier: workspaceStopVerifier, inspectorFor: workspaceInspectorForCall,
      processes: workspaceCommandProcess, stopControl: verificationStops,
      confirmProcessIdentity: (projectId, process) => confirmWorkspaceProcessIdentity(projectId)(process),
      completion: () => taskVerificationCompletion, ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }).recover;
    recoverTaskCommit = createTaskCommitRecovery({ session, artifacts: artifactStore, files: artifactFileStore,
      resources: workResources, stopVerifier: workspaceStopVerifier, inspectorFor: workspaceInspectorForCall,
      processes: workspaceCommandProcess, stopControl: verificationStops,
      confirmProcessIdentity: (projectId, process) => confirmWorkspaceProcessIdentity(projectId)(process),
      completion: () => taskVerificationCompletion, ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }).recover;
    recoverTaskVerification = createTaskVerificationRecovery({ session, artifacts: artifactStore, files: artifactFileStore,
      resources: workResources, stopVerifier: workspaceStopVerifier, inspectorFor: workspaceInspectorForCall,
      processes: workspaceCommandProcess, stopControl: verificationStops,
      confirmProcessIdentity: (projectId, process) => confirmWorkspaceProcessIdentity(projectId)(process),
      completion: () => taskVerificationCompletion, ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }),
    }).recover;
    recoverRunBacklog = async (projectId, runId, expectedRevision) => {
      const candidates: readonly [string, typeof recoverTaskPush][] = [
        ['feature_closeout', recoverFeatureCloseout],
        ['task_push', recoverTaskPush],
        ['task_commit', recoverTaskCommit],
        ['task_verification', recoverTaskVerification],
      ];
      for (const [kind, recover] of candidates) {
        const recovered = await coordinateRecoveryOperation(
          { operation: 'execution.resume', projectId, runId, expectedRevision, recoveryKind: kind },
          () => recover(projectId, runId, expectedRevision),
        );
        if (recovered) return true;
      }
      return false;
    };
    const batchDeliveryRuntime = executionDebug.instrument('batch', assembleBatchDelivery({ gitAdapters, session, dataRoot: basePathService.dataRoot(),
      capabilityCatalog,
      runtimeFactory: dataRestoreIsolation ? undefined : object.gitAgentRuntimeFactory as ProductionGitAgentRuntimeFactory | undefined,
      artifacts: artifactStore, files: artifactFileStore, publisher: workspacePublisher,
      processes: workspaceCommandProcess, lock: workspaceGitLock, nowUtcMs,
      assertCanDispatch() {
        maintenanceGate.assertCanWrite('git');
        if(dataRestoreIsolation || startupRecovery.blocked()) throw new PublicError('resource_busy','execution.batch.finalize',undefined,{details:{reason:'startup_recovery'}});
      } }));
    const batchDelivery = object.batchDeliveryFactory === undefined ? batchDeliveryRuntime
      : (object.batchDeliveryFactory as BatchDeliveryFactory)({ atomicStore });
    if (object.batchDeliveryFactory !== undefined && batchDelivery === undefined) throw validationError(context, 'batchDeliveryFactory', 'delivery_adapters_required');
    let integrationPlanScheduler: IntegrationPlanScheduler | undefined;
    const featureDelivery = (object.featureDeliveryFactory as FeatureDeliveryFactory | undefined)?.({
      atomicStore,
      afterFinalization(record) {
        batchFinalizationRuntime?.wake();
        if (record.outcome === 'completed' && record.deliveryStatus === 'succeeded') workspaceCleanupRuntime.wake();
        const scheduler = integrationPlanScheduler;
        if (scheduler === undefined) return;
        void scheduler.onFeatureFinalized({
          projectId: record.feature.projectId,
          featureId: record.feature.id,
          batchId: record.batch.id,
          outcome: record.outcome,
          deliveryStatus: record.deliveryStatus,
        }).catch(() => { /* SQLite compensation scan remains authoritative after a lost wakeup */ });
      },
    });
    if (object.featureDeliveryFactory !== undefined && featureDelivery === undefined) {
      throw validationError(context, 'featureDeliveryFactory', 'delivery_adapters_required');
    }
    const integrationPlanFacts = (object.integrationPlanFactory as CoreApplicationOptions['integrationPlanFactory'] | undefined)?.({
      atomicStore,
      planStore: integrationPlanStore,
    });
    if (object.integrationPlanFactory !== undefined) validateIntegrationPlanFacts(integrationPlanFacts);
    const gitAgentRepair = createGitAgentRepairService({ atomic: atomicStore,
      store: createSqliteGitAgentRepairStore(session, nowUtcMs === undefined ? {} : { nowUtcMs }) });
    const integrationPlanControl = createIntegrationPlanControlService({ atomic: atomicStore, plans: integrationPlanStore });
    const integrationPlanGeneration = integrationPlanFacts === undefined ? undefined : createIntegrationPlanGenerationService({
      atomic: atomicStore,
      plans: integrationPlanStore,
      batches: integrationPlanFacts.batches,
      predecessors: integrationPlanFacts.predecessors,
    });
    if (integrationPlanGeneration !== undefined && integrationPlanFacts?.scheduler !== undefined) {
      integrationPlanScheduler = createIntegrationPlanScheduler({
        generation: integrationPlanGeneration,
        candidates: integrationPlanFacts.scheduler.candidates,
        dispatch: integrationPlanFacts.scheduler.dispatch,
      });
    }
    // P07-3 / F-008：项目软归档/显式恢复命令句柄（收尾只读快照来自同一 SQLite 会话；
    // 等待预算默认值见端口常量，Host/CLI 可后续按需装配更小预算）。
    const projectLifecycleCloseouts = createSqliteProjectLifecycleAccess(session);
    const projectLifecycle = createProjectLifecycleCommandHandler({
      atomicStore,
      maintenanceGate,
      readCloseout: projectLifecycleCloseouts.readProjectArchiveCloseout,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    // P07-3 / F-009：项目删除只读预览（SQLite 一致读清点 + 受界工作区检查器 +
    // 备份保留清点；预览零业务写入，未装配服务时命令 unsupported）。
    const projectDeletePreview = createProjectDeletePreviewService({
      inventory: createSqliteProjectDeleteInventory({
        session,
        files: artifactFileStore,
        backupRoot: join(basePathService.dataRoot(), 'backups'),
      }),
      inspectorFor: async projectId => workspaceInspectorForCall(projectId),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const projectDeleteStore = createSqliteProjectDeleteStore(session, { nowUtcMs, maintenanceGate });
    const planningMigration = createSqlitePlanningMigrationService({ session,
      inspectorFor: workspaceInspectorForCall,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const projectDeleteExecutor = createProjectDeleteExecutor({
      store: projectDeleteStore,
      files: createProjectDeleteFiles({ dataRoot: basePathService.dataRoot() }),
      gitLock: workspaceGitLock,
      bindingFor: projectId => stateStore.getRepositoryBinding(projectId),
      async cleanerFor(projectId, confirm) {
        const binding = await stateStore.getRepositoryBinding(projectId);
        const inspector = gitAdapters.createWorkspaceInspector({ authorizedRoots: [basePathService.dataRoot(), binding.canonicalPath],
          confirmProcessIdentity: confirm });
        return gitAdapters.createFeatureWorktreeCleaner({ inspector, confirmProcessIdentity: confirm });
      },
      verifyProcessStop: verifyWorkspaceStop,
    });
    const projectDelete = createProjectDeleteCommandHandler({ store: projectDeleteStore, preview: projectDeletePreview, nowUtcMs });
    const projectDeleteQueryService = createProjectDeleteQueryService({ store: projectDeleteStore });
    const retentionCleanupCommand = createRetentionCleanupCommandHandler({
      cleanup: retentionCleanupService,
      settings: configurationService,
      atomicStore,
      nowUtcMs,
    });
    const commandService = executionDebug.instrument('command', createCommandService({
      projectDelete,
      retentionCleanupCommand,
      maintenanceGate,
      atomicStore,
      projectLifecycle,
      projectDeletePreview,
      dataBackup: dataBackupCommands,
      batchDelivery,
      featureDelivery,
      integrationResolution: input => dagIntegration!.resolveConflicts(input),
      repositoryInspector,
      projectProfileService,
      projectResources: { service: projectResourceService, store: projectResourceStore },
      projectProfileDetection,
      // F-009：配置命令的能力目录复检复用同一可信装配目录。
      capabilityCatalog,
      baselineService,
      executionInputPrepare,
      executionPreview,
      executionStart,
      planningStart,
      preparePlanningMigrationPreview: (principal, projectId, featureId) => planningMigration.preview(principal, projectId, featureId),
      preparePlanningMigrationConfirm: input => planningMigration.confirm(input),
      preparePlanningRetirement: input => dataRestoreIsolation ? Promise.resolve(undefined) : preparePlanningPreReleaseRecovery({session,input,dataRoot:basePathService.dataRoot(),
        inspect:async(projectId,baseline)=>(await workspaceInspectorForCall(projectId)).inspect(baseline),publish:publishWorkspaceEvidence}),
      afterPlanningRetirement:async()=>{await startupRecovery.retry();workExecution.start();},
      hasManagedPrd: (projectId, featureId) => Boolean(session.database.prepare(
        "SELECT 1 FROM feature_document_sources WHERE project_id=? AND feature_id=? AND role='prd'").get(projectId, featureId)),
      async verifyManagedApproval(projectId, featureId, planDigest) {
        const view = atomicStore.transact('ManagedDocuments.approve', tx => {
          const { feature, tasks } = tx.getFeaturePlan(projectId, featureId);
          if (feature.planDigest !== planDigest || !tasks.length) return;
          const refs = feature.sourceRefs.filter(ref => tx.getArtifactInputRef(projectId, ref.artifactId)
            .locator.startsWith('managed-documents/contexts/' + featureId + '/'));
          const global = tx.getGlobalSettingsOrNull(), project = tx.getProjectSettingsOrNull(projectId);
          const policy = mergeEffectiveSettings({ global: global && { scopeRevision: global.revision, payload: global.payload },
            project: project && { scopeRevision: project.revision, payload: project.payload } }).policies.verification?.value;
          const checks = Object.fromEntries(tasks.map(task => [task.id, localTaskChecks(policy ?? {}, task.id, featureId)
            .filter(check => check.required).map(check => check.checkKey)]));
          return { tasks, refs, checks };
        });
        if (!view) return;
        const { tasks, refs, checks } = view;
        if (refs.length !== 1) throw new PublicError('conflict', 'feature.plan.decide', undefined,
          { details: { reason: 'managed_document_context_missing' } });
        const artifact = await createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore,
          limits: { maxReadBytes: 2097152 } }).readVerifiedContent(projectId, refs[0]!.artifactId);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(artifact.content);
        const data = JSON.parse(text);
        if (data.featureId !== featureId || data.source !== 'managed-project-documents' || refs[0]!.contentHash !== artifact.contentHash)
          throw new PublicError('conflict', 'feature.plan.decide', undefined, { details: { reason: 'managed_document_context_invalid' } });
        await checkFrozenDependencies(text);
        bindDesignCriteria(data.documents.filter((doc: { required: boolean }) => doc.required), tasks, checks);
      },
      prepareFeatureDocuments: (principal, projectId, sources) => managedDocuments.checkSources(principal, projectId, sources),
      async refreshFeatureDocuments(principal, projectId, featureId, plan) {
        const captured = await managedDocuments.capture(principal, projectId, featureId);
        const input = plan as { feature: Record<string, unknown>; tasks: Record<string, unknown>[] };
        if (!input || !input.feature || !Array.isArray(input.tasks)) throw new Error('invalid_feature_plan');
        return { ...input, feature: { ...input.feature, sourceRefs: captured.requirementRefs },
          tasks: input.tasks.map(task => ({ ...task, requirementsRefs: captured.requirementRefs })) };
      },
      async prepareManagedPlanning(principal, projectId, request) {
        const captured = await managedDocuments.capture(principal, projectId, request.featureId);
        const { inputDigest: _inputDigest, ...basis } = request;
        return validatePlanningRequest({ ...basis, requirementRefs: [...request.requirementRefs, ...captured.requirementRefs] });
      },
      planningCandidateDecision: createPlanningCandidateDecisionPort({
        atomicStore,
        verifier: createArtifactVerifier({
          artifacts: artifactStore,
          files: artifactFileStore,
          limits: { maxReadBytes: PLANNING_CANDIDATE_SUBMIT_MAX_BODY_BYTES },
        }),
      }),
      executionResume,
      finalizationRetry,
      executionDispatchSignal: workExecution,
      executionCancel: workExecution,
      executionStopControl,
      workspaceDiscard,
      workspaceCleanup:async input=>({featureId:input.featureId,workspaceId:input.workspaceId,
        ...await workspaceCleanupRuntime.cleanOne(input.projectId,input.featureId,input)}),
      taskVerificationContinue: {
        async verifyCurrentEvidence(envelope) {
          const projectId = envelope.scope.projectId;
          const payload = envelope.payload;
          const attempt = createSqliteAttemptAccess(session).getAttempt(projectId, payload.attemptId);
          const batch = verificationStore.getVerificationBatch(projectId, payload.verificationBatchId);
          const stale = () => new StorageError('conflict', 'task.verification.continue',
            'Verification evidence requires a fresh check', { details: { reason: 'verification_evidence_stale' } });
          if (attempt.taskId !== payload.taskId || batch.taskId !== payload.taskId
            || batch.attemptId !== attempt.id || batch.featureId !== attempt.featureId
            || batch.codeDigest !== payload.codeDigest || batch.status !== 'passed'
            || batch.checkSnapshot.some(check => check.environmentRef !== null)) throw stale();
          // Environment identity is checked here; the Task committer verifies the
          // original code/HEAD artifact and current bytes (also after a lost receipt).
          assertVerificationReuseIdentity(batch, batch.codeDigest);
          const verifier = createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore,
            limits: { maxReadBytes: 16_000_000 } });
          await verifyStoredVerificationOutputs({ verification: verificationStore, artifacts: artifactStore,
            files: artifactFileStore }, projectId, batch.id);
          const checks = verificationStore.listCheckResults(projectId, batch.id);
          if (checks.length === 0 || checks.some(check => check.status !== 'passed')) throw stale();
          const ids = new Set<string>();
          if (attempt.codeRef === null || attempt.diagnosticRef === null) throw stale();
          ids.add(attempt.codeRef);
          ids.add(attempt.diagnosticRef);
          for (const id of ids) {
            const record = await artifactStore.getArtifact(projectId, id);
            if (record.status !== 'ready') throw stale();
            if ((await verifier.verifyArtifact(projectId, id)).kind !== 'verified_ready') throw stale();
          }
          const codeFile = await artifactFileStore.openFinalRead({ projectId, artifactId: attempt.codeRef });
          const chunks: Buffer[] = [];
          let codeSize = 0;
          for await (const chunk of codeFile.stream) {
            codeSize += chunk.length;
            if (codeSize > 65_536) throw stale();
            chunks.push(Buffer.from(chunk));
          }
          const codeIdentity = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { headCommit: string; codeDigest: string };
          if (codeIdentity.codeDigest !== batch.codeDigest) throw stale();
          await commitTask({ identity: { projectId, attemptId: attempt.id, owner: attempt.owner,
            hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion },
            taskId: attempt.taskId, runId: attempt.runId, verificationBatchId: batch.id, codeDigest: batch.codeDigest,
            expectedHead: codeIdentity.headCommit, retryFailed: true,
            assertCurrent: tx => { validateTaskVerificationContinue(envelope, tx, {
              attempts: createSqliteAttemptAccess(session), verification: verificationStore }); } });
          return workspaceStopVerifier.verify(workResources.read({ projectId, attemptId: attempt.id,
            owner: attempt.owner, hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion }));
        },
        attempts: createSqliteAttemptAccess(session),
        verification: verificationStore,
        lifecycle: attemptLifecycle,
      },
      baselineCancel: {
        cancel: (principal, projectId, operationId) => {
          if (baselineExecutionServiceRef === undefined) {
            throw new StorageError('corrupt', OPERATION, 'baseline.cancel 端口在装配完成前被调用');
          }
          return baselineExecutionServiceRef.cancel(principal, projectId, operationId);
        },
      },
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    }));
    batchFinalizationRuntime = createBatchFinalizationRuntime({
      list: () => object.batchDeliveryFactory === undefined && !dataRestoreIsolation && !startupRecovery.blocked()
        ? batchDeliveryRuntime.listAutomatic() : [],
      async submit(projectId,batchId,recoveryCommandId) {
        if (recoveryCommandId !== undefined) {
          return batchDeliveryRuntime.recoverRecordedVerification(projectId, batchId, recoveryCommandId);
        }
        const batch = atomicStore.transact('BatchDelivery.automaticSnapshot',tx=>tx.getExecutionBatch(projectId,batchId));
        const seed = createHash('sha256').update(`batch-closeout:${projectId}:${batchId}:${batch.revision}`).digest('hex');
        const commandId = `${seed.slice(0,8)}-${seed.slice(8,12)}-4${seed.slice(13,16)}-a${seed.slice(17,20)}-${seed.slice(20,32)}`;
        const principal=createLocalOwnerPrincipal();
        const previous=atomicStore.transact('BatchDelivery.automaticReplay',tx=>tx.findReceipt(principal.principalId,commandId));
        return commandService.submit(principal, { schemaVersion: 5,commandId,
          issuedAt: previous?.issuedAt ?? new Date((nowUtcMs ?? Date.now)()).toISOString(), operation:'execution.batch.finalize',
          scope:{kind:'project',projectId},expectedRevision:batch.revision,payload:{phaseId:batch.phaseId,batchId} });
      },
    });
    // F-010：授权查询/快照/事件读取窄端口装配；游标绑定的数据根身份由
    // realpath 固定的数据根派生（与 Host 握手身份同一算法，不来自请求数据）。
    // queryStore 已在 PathService 装配处创建（P03-5 / F-001 共用同一读取面）。
    const queryService = createQueryService({
      ...(executionPreflight ? { executionPreflight } : {}),
      projectReads: queryStore,
      snapshots: queryStore,
      eventReads: queryStore,
      planReads: queryStore,
      labelReads: queryStore,
      executionBudgetReads: queryStore,
      scheduleReads: queryStore,
      workspaceReads: queryStore,
      workSessionReads: queryStore,
      taskEvidenceReads: queryStore,
      gitOperationReads: queryStore,
      gitAgentRepairReads: createSqliteGitAgentRepairQueryStore(session),      featureReportReads: queryStore,
      featureDeliveryReads: queryStore,
      batchDeliveryReads: createSqliteBatchDeliveryQueryStore(session, { nowUtcMs }),
      resultDiagnosticsReads: queryStore,
      notificationReads: queryStore,
      integrationPlanReads: queryStore,
      deliveryDisplayReads: queryStore,
      executionControlReads: queryStore,
      artifacts: artifactStore,
      artifactFiles: artifactFileStore,
      capabilityCatalog,
      stateStore,
      configurationService,
      dataRootIdentity: computeDataRootIdentity(basePathService.dataRoot()),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });

    traceUsageReader = async (ids, scope) => {
      const report = await queryService.getFeatureReport(createLocalOwnerPrincipal(), { projectId: ids.projectId, featureId: ids.featureId });
      return readReportTraceUsage(report, ids, scope);
    };

    // P05-1 / F-011：规划上下文/候选只读授权查询（复用同一 queryStore 窄端口
    // 与既有预算/制品设施；候选正文与 F-006 提交入口同一完整性界）。
    const planningQueryService = createPlanningQueryService({
      planningReads: queryStore,
      executionBudgetReads: queryStore,
      artifacts: artifactStore,
      artifactFiles: artifactFileStore,
      dataRootIdentity: computeDataRootIdentity(basePathService.dataRoot()),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });

    // P02-3 / F-004：静态 inspect 与 overview 用例。绑定查找复用同一查询门面；
    // F-007 起基线健康读接入迁移 v4 的真实窄端口（空库 = 尚无检查 →
    // not_run/no_baseline，不以注册成功或配置存在冒充健康通过）。
    const baselineStore = createSqliteBaselineStore(
      session,
      {
        ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
        environmentDirectory: baselineEnvironmentDirectory,
      },
    );
    const onboardingService = createOnboardingService({
      repositoryInspector,
      stateStore,
      configurationService,
      bindingReads: queryStore,
      baselineReads: baselineStore,
      workspaceReader: baselineWorkspaceReader,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });

    const gitPublicMetadataLock = createQueuedGitPublicMetadataLock();
    const baselineExecutionService = createBaselineExecutionService({
      commands: commandService, atomicStore, baselines: baselineStore, state: stateStore,
      inspector: repositoryInspector, workspace: baselineWorkspaceReader,
      processes: workspaceCommandProcess, artifacts: artifactStore, files: artifactFileStore,
      repositoryGuard: createBaselineRepositoryGuard({ lock: gitPublicMetadataLock }),
      recoverPartialOutput: createBaselinePartialOutputReader(basePathService.dataRoot()),
      environmentDirectory: baselineEnvironmentDirectory,
      resolveEnvironment: names => Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    baselineExecutionServiceRef = baselineExecutionService;

    // P07-3 / F-014：备份执行编排（accepted 回执提交后驱动实际导出；完成事实
    // 持久化到备份包目录与操作日志）与备份只读查询（backups.get /
    // backup.operations.get；能力位复用 data.backup）。
    const dataBackupExecution = createDataBackupExecutionService({
      commands: commandService,
      packages: backupPackageService,
      journal: backupOperationJournal,
      ...(nowUtcMs === undefined ? {} : { nowUtcMs }),
    });
    const dataBackupQueryService = createDataBackupQueryService({
      facts: backupPackageFacts,
      journal: backupOperationJournal,
    });

    // P02-3 / F-014：基线查询服务（baselines.list/baselines.get/artifacts.get，
    // §7.4-§7.6）；读取面复用同一 baselineStore/artifacts/files，完整性核验读取
    // 由查询服务内部的有界 verifier 承担。
    const baselineQueryService = createBaselineQueryService({
      baselines: baselineStore,
      artifacts: artifactStore,
      files: artifactFileStore,
    });

    const baselineComparisonService = createBaselineComparisonService({
      baselines: baselineStore,
      getBaseline: baselineQueryService.getBaseline,
    });

    const repositoryMoveService = createRepositoryMoveService({ stateStore, repositoryInspector: observedRepositoryInspector });

    const application: CoreApplication = {
      createWorkToolChannel(authority) {
        const attempts = createSqliteAttemptAccess(session);
        const verifier = createArtifactVerifier({ artifacts: artifactStore, files: artifactFileStore,
          limits: { maxReadBytes: 16_000_000 } });
        return createWorkToolChannel({ ...authority, atomicStore, attempts, dag: createSqliteTaskDagStore(session), verifier,
          candidates: createVerificationCandidateValidator({ attempts, verifier, resolver: createTestTargetResolver() }),
          // P05-1 / F-006：规划候选受管发布（受控暂存 → ready；正文上限与通道入口一致）。
          planning: { publisher: createArtifactPublisher({ artifacts: artifactStore, files: artifactFileStore,
            limits: { maxSizeBytes: PLANNING_CANDIDATE_SUBMIT_MAX_BODY_BYTES, timeoutMs: 60_000 },
            ...(nowUtcMs === undefined ? {} : { nowMs: nowUtcMs }) }) } });
      },
      workExecution,
      dataRoot: basePathService.dataRoot(),
      dataRestoreIsolation,
      pathService,
      stateStore,
      artifactStore,
      artifactFileStore,
      backupPackageService,
      backupPackageVerificationService,
      dataBackupExecution,
      dataBackupQueryService,
      repositoryInspector,
      gitPublicMetadataLock,
      projectService,
      configurationService,
      retentionEvaluationService,
      retentionCleanupService,
      projectResourceService,
      maintenanceGate,
      commandReceiptStore,
      commandReceiptsService,
      commandService,
      executionDebug,
      projectLifecycle,
      projectDeleteStore,
      projectDeleteExecutor,
      projectDeleteQueryService,
      retentionCleanupCommand,
      projectDeletePreview,
      integrationPlanGeneration,
      integrationPlanScheduler,
      integrationPlanControl,
      dagIntegration,
      gitAgentRepair,
      executionInputPrepare,
      executionPreview,
      executionStart,
      planningStart,
      planningInputPrepare,
      executionResume,
      finalizationRetry,
      runtimeRecovery,
      runtimeRecoveryCatalog: recoveryCatalog,
      workRecoveryContinuation,
      documentService,
      managedDocuments,
      queryService,
      notificationDeliveryStore,
      notificationDelivery,
      notificationProjection,
      notificationRuntime,
      executionProgress,
      runTrace,
      logger,
      closeDiagnostics: () => operationalLogging.close().catch(() => false),
      workspaceCleanupRuntime,
      batchFinalizationRuntime,
      batchDeliveryRuntime,
      knowledgeQueryService,
      memoryService,
      memoryQueryService,
      planningQueryService,
      onboardingService,
      projectProfileService,
      repositoryMoveService,
      baselineStore,
      verificationStore,
      verificationStops,
      executionStopControl,
      taskVerificationCompletion,
      baselineService,
      baselineExecutionService,
      baselineQueryService,
      baselineComparisonService,
      workResources,
      runtimeFallbackSwitch,
      workWorkspaceAuthority,
      taskClaims,
      workspacePreparation,
      workspaceRetention,
      workspaceCleaner,
      workspaceDiscard,
      close(): void {
        if (!session.isOpen()) return;
        if (!dataRestoreIsolation && object.workRuntimeFactory !== undefined && !workExecution.isClosed()) throw new StorageError('conflict', 'CoreApplication.close', 'Work 执行须先完成关闭核验');
        if (baselineExecutionService.activeOperationIds().length > 0) throw new StorageError('conflict', 'CoreApplication.close', '基线执行尚未收尾');
        // P07-4 / F-008：确认通知服务不再写入（无在途轮次）后才关闭状态库；
        // 在途未收尾时 conflict 拒绝，保留现场，不吞掉未确认失败。
        if (dagIntegration!.activeCount()>0) throw new StorageError('conflict','CoreApplication.close','集成执行尚未确认停止');
        workspaceCleanupRuntime.close();
        batchFinalizationRuntime!.close();
        if(batchDeliveryRuntime.activeCount()>0) throw new StorageError('conflict','CoreApplication.close','Batch 集成尚未确认停止');
        notificationRuntime.close();
        executionProgress.close();
        runTrace.close();
        void executionDebug.close();
        void operationalLogging.close().catch(() => false);
        session.close();
      },
    };
    return application;
  } catch (error) {
    runTrace.close();
    try { await openedDebug?.close(); } catch { /* auxiliary cleanup */ }
    await operationalLogging.close().catch(() => false);
    try {
      session.close();
    } catch {
      // 关闭失败不掩盖原始错误。
    }
    if (error instanceof Error) {
      throw error;
    }
    throw new StorageError('corrupt', OPERATION, `${OPERATION}: 装配失败`, { cause: error });
  }
}
