/**
 * F-007 幂等同步命令服务；F-008 起接入 project.register 纵向切片；
 * F-009 起接入 settings.global/project create/update 配置命令纵向切片。
 * 可信 principal 只由装配传入；结构/授权/时效拒绝不持久化。
 * 业务拒绝在任何写入之前作决定，写后异常只能回滚，不能吞成 rejected。
 *
 * F-009 配置命令复用 P01 全部既有规则（insert-only 首建、expectedRevision CAS、
 * consistency.globalRevision 一致性前置条件、能力目录复检）：能力复检与
 * 一致性视图（全局当前配置快照）在写事务之外完成（仅新命令），推导出的
 * globalRevision 随写入在同一事务内核对（stale_dependency 固化 rejected）；
 * 创建成功同事务写 settings.*_created 创建事件（仅命令路径，契约 §15.3），
 * 更新复用 P01 既有 *_updated 写入，不重复。
 */
import type { MaintenanceWriteGate, MaintenanceWriteKind } from '../ports/data-maintenance.js';
import { submitPhaseMutation } from './phase-lifecycle.js';
import type { ProjectProfileDetectionService, PreparedProfileDetection } from './project-profile-detection.js';
import { submitFeaturePhaseMove } from './feature-phase.js';
import { submitFeatureDagUpdate } from './feature-dag-update.js';
import { createHash, randomBytes } from 'node:crypto';
import { debugEvent } from './execution-debug.js';
import { createFeatureDeliveryCommandHandler, type FeatureDeliveryDependencies } from './feature-delivery-commands.js';
import {
  assertTrustedPrincipal,
  authorizeCommand,
  authorizeCommandReplay,
  mapProjectLookupError,
  requireProjectVisible,
} from '../ports/authorization.js';
import type { TrustedPrincipal } from '../ports/authorization.js';
import type { AtomicCommandStore, CommandTransaction } from '../ports/atomic-commands.js';
import { validateBaselineCancelPayload } from '../ports/baseline.js';
import type { BaselineOperationRecord } from '../ports/baseline-store.js';
import type { BaselineService } from './baseline-service.js';
import {
  PublicError,
  RECEIPT_RESULT_MAX_BYTES,
  createCompletedReceipt,
  createRejectedReceipt,
  evaluateCommandTiming,
  mapStorageError,
  mapToPublicError,
  validateCommandEnvelope,
} from '../ports/commands.js';
import type { CommandReceipt, ValidatedCommandEnvelope } from '../ports/commands.js';
import {
  computeCommandRequestDigest,
  createResultRef,
  decideCommandReplay,
  registrationProjectIdOf,
} from '../ports/command-receipts.js';
import { isStorageError } from '../ports/errors.js';
import { PHASE_CREATED_EVENT_TYPE } from '../ports/plan-store.js';
import type { PhaseRecord } from '../ports/plan-store.js';
import {
  toPublicPhaseRecord,
  toPublicProjectRecord,
  toPublicRepositoryBindingRecord,
  toPublicSettingsState,
} from '../ports/queries.js';
import type { RepositoryInspector } from '../ports/repository-inspector.js';
import { validateStrategyCapabilities } from '../ports/runtime-capabilities.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { GLOBAL_SETTINGS_ID } from '../ports/state-store.js';
import type {
  GlobalSettingsRecord,
  ProjectSettingsRecord,
  SettingsWriteConsistency,
} from '../ports/state-store.js';
import { validateMergedProjectSettingsWrite } from './configuration-service.js';
import { submitExecutionPause } from './execution-pause.js';
import { submitExecutionCancel } from './execution-cancel.js';
import { submitExecutionStopManual } from './execution-stop-manual.js';
import { signalExecutionResumeAfterCommit } from './execution-resume.js';
import type { ExecutionResumePort } from '../ports/execution-resume.js';
import { FINALIZATION_RETRY_OPERATION } from '../ports/finalization-retry.js';
import type {
  FinalizationRetryExecutionPort,
  PreparedFinalizationRetry,
} from '../ports/finalization-retry.js';
import { signalFinalizationRetryAfterCommit } from './finalization-retry-execution.js';
import { submitTaskApprovalBlock, TASK_APPROVAL_BLOCK_OPERATION } from './task-approval-block.js';
import { submitTaskApprovalDecision, TASK_APPROVAL_DECISION_OPERATIONS } from './task-approval-decision.js';
import { submitTaskVerificationContinue, validateTaskVerificationContinue, TASK_VERIFICATION_CONTINUE_OPERATION, type TaskVerificationContinueDeps } from './task-verification-continue.js';
import { FEATURE_PLAN_DECIDE_OPERATION, submitFeaturePlanDecide } from './feature-plan-decide.js';
import { PLANNING_CANDIDATE_DECIDE_OPERATION, submitPlanningCandidateDecision } from './planning-candidate-decision.js';
import type { PlanningCandidateDecisionPort, PreparedPlanningCandidateDecision } from './planning-candidate-decision.js';
import { FEATURE_PLAN_IMPORT_OPERATION, submitFeaturePlanImport } from './feature-plan-import.js';
import {
  FEATURE_PLAN_REVISE_OPERATION,
  submitFeaturePlanRevise,
} from './feature-plan-revise.js';
import type { FeaturePlanReviseGuards } from './feature-plan-revise.js';
import { PLAN_LABELS_UPDATE_OPERATION, submitPlanLabelsUpdate } from './plan-labels-update.js';
import {
  EXECUTION_INPUT_PREPARE_OPERATION,
  submitExecutionInputPrepare,
} from './execution-input-prepare.js';
import type { ExecutionInputPreparePort } from './execution-input-prepare.js';
import type { PreparedExecutionInputGroup } from '../ports/execution-input-prepare.js';
import { EXECUTION_PREVIEW_OPERATION } from '../ports/execution-preview.js';
import type { ExecutionPreviewPort } from './execution-preview.js';
import type { ExecutionPreviewResult } from '../ports/execution-preview.js';
import { EXECUTION_START_OPERATION } from '../ports/execution-start.js';
import { PLANNING_START_OPERATION } from '../ports/planning-start.js';
import { PLANNING_MIGRATION_CONFIRM_OPERATION, PLANNING_MIGRATION_PREVIEW_OPERATION } from '../ports/planning-migration.js';
import type { PlanningMigrationConfirmPayload, PlanningMigrationPreview } from '../ports/planning-migration.js';
import type { PlanningStartPort, PreparedPlanningStart } from '../ports/planning-start.js';
import { signalPlanningRunDispatchAfterCommit } from './planning-start.js';
import {
  computeWorkspaceDiscardRequestDigest,
  toWorkspaceDiscardStoreInput,
  validateWorkspaceDiscardConfirmInput,
  WORKSPACE_DISCARD_OPERATION,
  WORKSPACE_DISCARD_PREVIEW_OPERATION,
} from '../ports/workspace-discard.js';
import type {
  WorkspaceDiscardPreview,
} from '../ports/workspace-discard.js';
import type { ProjectDeleteCommandHandler } from '../ports/project-delete.js';
import type { RetentionCleanupCommandHandler } from './retention-cleanup-command.js';
import { PROJECT_DELETE_PREVIEW_OPERATION } from '../ports/project-delete-preview.js';
import type { ProjectDeletePreviewPage } from '../ports/project-delete-preview.js';
import type { ProjectDeletePreviewService } from './project-delete-preview.js';
import type { WorkspaceDiscardService } from './workspace-discard.js';
import type {
  ExecutionDispatchSignalPort,
  ExecutionStartPort,
  PreparedExecutionStart,
} from '../ports/execution-start.js';
import { signalRunDispatchAfterCommit } from './execution-start.js';
import {
  EXECUTION_BUDGET_REVISE_OPERATION,
  submitExecutionBudgetRevise,
} from './execution-budget-revise.js';
import {
  TASK_STRATEGY_UPDATE_OPERATION,
  submitTaskStrategyUpdate,
} from './task-strategy-update.js';
import type { TaskStrategyEditGuards } from './task-strategy-update.js';
import {
  TASK_STRATEGY_REAPPLICATION_OPERATION,
  submitTaskStrategyReapplication,
} from './task-strategy-reapply.js';
import type { ProjectProfileService } from './project-profile-service.js';
import type { ProjectLifecycleCommandHandler } from '../ports/project-lifecycle.js';
import {
  isProjectArchiveEnvelope,
  isProjectRestoreEnvelope,
} from '../ports/project-lifecycle.js';
import {
  DATA_BACKUP_CREATE_OPERATION,
  DATA_BACKUP_VERIFY_OPERATION,
} from '../ports/data-backup.js';
import type { DataBackupCommandPort } from '../ports/data-backup.js';
import type { ProjectResourceService } from './project-resource-service.js';
import type { ProjectResourceStore } from '../ports/project-resource-store.js';
import type { ProjectResourceCandidate } from '../ports/project-resources.js';

import { createBatchDeliveryCommandHandler, type BatchDeliveryDependencies } from './batch-delivery-commands.js';
export interface DeliveryActivity {
  enterQuiesce(): { readonly accepted: number };
  awaitQuiesce(budgetMs: number): Promise<{ readonly confirmed: boolean; readonly pending: readonly string[] }>;
}

export interface CommandService {
  readonly deliveryActivity?: DeliveryActivity;
  readonly batchDeliveryAvailable?: boolean;
  submit(principal: unknown, envelope: unknown): Promise<CommandReceipt>;
}
/**
 * P02-3 / F-014：baseline.cancel 的取消执行端口（进程停止核验在事务外完成）。
 * 生产装配注入 BaselineExecutionService.cancel（组合根内晚绑定，避免与
 * CommandService 的构造环）；返回取消后的操作记录，回执在同一事务内持久化。
 */
export interface BaselineCancelPort {
  cancel(
    principal: TrustedPrincipal,
    projectId: string,
    operationId: string,
  ): Promise<BaselineOperationRecord>;
}
export interface CommandServiceOptions {
  /** Validation is synchronous in the receipt transaction; stop runs after commit. */
  readonly executionCancel?: {
    assertCancel(projectId: string, attemptId: string): import('../ports/work-resources.js').WorkResourceIdentity;
    cancel(identity: import('../ports/work-resources.js').WorkResourceIdentity): Promise<unknown>;
  };
  /**
   * P03-9 / F-003：Run/Batch 取消提交后的停止控制（事务外、best-effort）。
   * 不传时保持 F-002 的意图/持久 operation 语义，不冒充已停止。
   */
  readonly executionStopControl?: import('../ports/execution-stop.js').ExecutionStopControlPort;
  /** P07-3：维护占用资格在各自提交事务内重核。 */
  readonly maintenanceGate?: MaintenanceWriteGate;
  readonly atomicStore: AtomicCommandStore;
  /** P06-1：Profile confirm/modify/reject uses Core-owned authorization and version CAS. */
  readonly projectProfileService?: ProjectProfileService;
  readonly projectProfileDetection?: ProjectProfileDetectionService;

  readonly repositoryInspector?: RepositoryInspector;
  /** F-009：配置命令的能力目录复检（可信装配注入；不传则配置命令 unsupported）。 */
  readonly capabilityCatalog?: RuntimeCapabilityCatalog;
  /** P02-3 / F-008：基线预览/授权用例（不传则基线命令 unsupported）。 */
  readonly baselineService?: BaselineService;
  /** P02-3 / F-014：baseline.cancel 的取消执行端口（不传则取消命令 unsupported）。 */
  readonly baselineCancel?: BaselineCancelPort;
  /**
   * P03-1 / F-008：实质计划修订守卫（受控测试装配注入活动执行输入探测；
   * 缺省为生产「无执行实体表」边界宣告，见 feature-plan-revise）。
   */
  readonly featurePlanReviseGuards?: FeaturePlanReviseGuards;
  /**
   * P03-2 / F-001：Task 策略编辑守卫（受控测试装配注入 Task 活动执行输入
   * 探测；缺省为生产「无执行实体表」边界宣告，见 task-strategy-update）。
   */
  readonly taskStrategyEditGuards?: TaskStrategyEditGuards;
  /**
   * P03-2 / F-006：执行输入制品组准备端口（事务外采集/组装/发布 + 同步权限
   * 读取；不传则命令 unsupported，不冒充能力）。装配者：composition 根；
   * 受控测试可直接注入窄端口实现。
   */
  readonly executionInputPrepare?: ExecutionInputPreparePort;
  /**
   * P03-3 / F-004：单 Feature 执行 prepare 预览端口（只读预览：事务外完成全部
   * I/O 与身份计算，命令短写事务内只持久化 completed 回执；不传则命令
   * unsupported，不冒充能力）。装配者：composition 根；受控测试可直接注入。
   */
  readonly executionPreview?: ExecutionPreviewPort;
  /**
   * P03-3 / F-005：显式执行启动端口（事务外有界输入核验与预览重算 + 短写事务
   * 内重核与原子提交；不传则命令 unsupported，不冒充能力）。装配者：
   * composition 根；受控测试可直接注入。
   */
  readonly executionStart?: ExecutionStartPort;
  /**
   * P05-1 / F-003：一次性规划启动端口（事务外请求/预算校验 + 短写事务内重核
   * 与原子提交 Batch/Run/planning Task/上下文/派发意图/事件/accepted v7 回执；
   * 不传则命令 unsupported，不冒充能力）。装配者：composition 根。
   */
  readonly planningStart?: PlanningStartPort;
  readonly preparePlanningMigrationPreview?: (principal: TrustedPrincipal, projectId: string, featureId: string) => Promise<PlanningMigrationPreview>;
  readonly preparePlanningMigrationConfirm?: (input: PlanningMigrationConfirmPayload & { readonly projectId: string; readonly expectedFeatureRevision: number }) => Promise<object | undefined>;
  readonly preparePlanningRetirement?: (input: import('../ports/planning-retire.js').PlanningRetireInput) => Promise<object | undefined>;
  readonly afterPlanningRetirement?: () => Promise<void>;
  readonly hasManagedPrd?: (projectId: string, featureId: string) => boolean;
  readonly verifyManagedApproval?: (projectId: string, featureId: string, planDigest: string) => Promise<void>;
  readonly prepareManagedPlanning?: (principal: TrustedPrincipal, projectId: string,
    request: import('../ports/planning-candidates.js').ValidatedPlanningRequest) => Promise<import('../ports/planning-candidates.js').ValidatedPlanningRequest>;
  readonly prepareFeatureDocuments?: (principal: TrustedPrincipal, projectId: string,
    sources: readonly import('../ports/managed-documents.js').ManagedDocumentSource[]) => Promise<void>;
  readonly refreshFeatureDocuments?: (principal: TrustedPrincipal, projectId: string, featureId: string, plan: unknown) => Promise<unknown>;
  /** P05-1 / F-008：候选 Artifact 正文的事务外核验与候选应用。 */
  readonly planningCandidateDecision?: PlanningCandidateDecisionPort;
  /**
   * P03-9 / F-008：显式工作流 resume 端口（事务外重新授权/现场核验 + 短写事务内
   * 重核解除暂停；不传则命令 unsupported，不冒充能力）。
   */
  readonly executionResume?: ExecutionResumePort;
  /**
   * P03-9 / F-010：finalization-only 重试端口（F-009 资格/范围 + 父 Batch 重开
   * 与 Run 名额扣减；事务外准备、短写事务内原子提交；不传则命令 unsupported）。
   */
  readonly finalizationRetry?: FinalizationRetryExecutionPort;
  /**
   * P03-3 / F-005：派发唤醒窄端口（仅写事务成功提交且非重放的新 Work accepted
   * 后 best-effort 调用；失败吞掉，持久 queued Run 是权威；不传则 Run 保留
   * queued + scheduler_not_assembled 可查询原因）。
   */
  readonly executionDispatchSignal?: ExecutionDispatchSignalPort;
  /**
   * P03-5 / F-011：人工丢弃预览/确认服务端口（不传则两个丢弃命令
   * unsupported，不冒充能力）。预览走通用命令事务（事务外只读检查与证据
   * 发布，事务内只持久化 completed 回执）；确认不经通用回执事务——存储在
   * begin 事务内以真实主体+commandId 持久化幂等锚点回执（请求摘要 =
   * computeWorkspaceDiscardRequestDigest），命令层重放预检同源比对。
   */
  readonly workspaceDiscard?: WorkspaceDiscardService;
  readonly workspaceCleanup?: (input:{projectId:string;featureId:string;workspaceId:string;expectedWorkspaceRevision:number})=>Promise<Readonly<Record<string,unknown>>>;
  /**
   * P07-3 / F-009：项目删除只读预览服务（不传则 project.delete.preview
   * unsupported，不冒充能力）。预览事务外只读清点，事务内仅持久化 completed
   * 回执（零业务状态/文件变更；与 workspace.discard.preview 同一纪律）。
   */
  readonly projectDelete?: ProjectDeleteCommandHandler;
  readonly projectDeletePreview?: ProjectDeletePreviewService;
  /**
   * F-012：人工批准后的授权显式验证继续依赖（同库只读 Attempt/批次访问 +
   * 生命周期内事务提交；不传则命令 unsupported，不冒充能力）。装配者：
   * composition 根；受控测试可直接注入窄端口实现。
   */
  readonly taskVerificationContinue?: TaskVerificationContinueDeps;
  readonly featureDelivery?: FeatureDeliveryDependencies;
  readonly integrationResolution?: (input: import('../ports/commands.js').ValidatedIntegrationStartPayload & {
    readonly projectId: string; readonly expectedRevision: number; readonly commandId: string;
  }) => Promise<Readonly<Record<string, unknown>>>;
  readonly batchDelivery?: BatchDeliveryDependencies;
  /** P06-3 / F-005：资源命令事务外候选核验 + 同事务配置 CAS。 */
  readonly projectResources?: {
    readonly service: ProjectResourceService;
    readonly store: ProjectResourceStore;
  };
  /** P07-3 / F-008：项目软归档/显式恢复命令句柄（缺省时两命令 unsupported，不冒充能力）。 */
  readonly projectLifecycle?: ProjectLifecycleCommandHandler;
  /**
   * P07-3 / F-014：备份创建/核验命令端口（缺省时两命令 unsupported，不冒充
   * 能力）。装配者：composition 根；实际导出编排由 dataBackupExecution
   * （Host 分流 data.backup.create）在回执事务提交后驱动。
   */
  readonly dataBackup?: DataBackupCommandPort;
  /**
   * P07-3 / F-015：保留清理显式执行命令句柄（缺省时 unsupported，不冒充
   * 能力）；文件副作用在命令回执事务外，由 F-013 清理服务自身维护互斥。
   */
  readonly retentionCleanupCommand?: RetentionCleanupCommandHandler;
  readonly nowUtcMs?: () => number;
}

function maintenanceWriteKind(operation: string): MaintenanceWriteKind | null {
  if (operation === PLANNING_START_OPERATION || operation === 'planning.retire') return 'planning';
  if (operation === 'baseline.run' || operation === 'baseline.cancel') return 'baseline';
  if (operation === EXECUTION_START_OPERATION || operation === 'execution.resume' || operation === FINALIZATION_RETRY_OPERATION) return 'work';
  if (operation === 'feature.verification.continue' || operation === 'git.operation.start' || operation === 'git.operation.reconcile') return operation.startsWith('git.') ? 'git' : 'verification';
  if (operation.startsWith('settings.') || operation === 'project.metadata.update' || operation === 'project.register' || operation === 'project.repository.rebind') return 'configuration';
  if (operation === WORKSPACE_DISCARD_OPERATION || operation === WORKSPACE_DISCARD_PREVIEW_OPERATION) return 'cleanup';
  if (operation === 'project.resource.import' || operation === 'project.resource.enable' || operation === 'project.resource.disable' || operation === 'project.resource.revoke') return 'configuration';
  // P07-3 / F-008：项目生命周期状态写入与项目元数据同一维护类别。
  if (operation === 'project.archive' || operation === 'project.restore') return 'configuration';
  // P07-3 / F-015：保留清理与项目删除同一清理维护类别（存储内另有备份互斥）。
  if (operation === 'retention.cleanup.execute') return 'cleanup';
  return null;
}

function checkMaintenanceWrite(gate: MaintenanceWriteGate | undefined, operation: string): void {
  const kind = maintenanceWriteKind(operation);
  if (kind !== null) gate?.assertCanWrite(kind);
}

function checkTiming(envelope: ValidatedCommandEnvelope, now: number): void {
  const verdict = evaluateCommandTiming(envelope, now);
  if (verdict.kind === 'expired') {
    throw new PublicError('command_expired', envelope.operation, undefined, {
      details: { reason: 'command_expired' },
    });
  }
  if (verdict.kind === 'clock_skew') {
    throw new PublicError('invalid_input', envelope.operation, undefined, {
      details: { field: 'issuedAt', reason: 'clock_skew' },
    });
  }
}

function replay(
  principal: TrustedPrincipal,
  existing: CommandReceipt | undefined,
  digest: string,
  operation: string,
): CommandReceipt | undefined {
  if (existing !== undefined) {
    // 原回执操作的能力/归属重核先于摘要比较；不泄漏旧命令信息。
    authorizeCommandReplay(principal, existing, registrationProjectIdOf(existing, operation), operation);
  }
  const decision = decideCommandReplay(existing, digest, operation);
  return decision.kind === 'replay' ? decision.receipt : undefined;
}

interface ReceiptIdentity {
  readonly principalId: string;
  readonly commandId: string;
  readonly operation: ValidatedCommandEnvelope['operation'];
  readonly scope: ValidatedCommandEnvelope['scope'];
  readonly requestDigest: string;
  readonly issuedAt: string;
  readonly completedAt: string;
}

/** F-009：配置命令在写事务之外准备的写入计划（一致性前置条件由事务内重核）。 */
interface SettingsWritePlan {
  readonly consistency?: SettingsWriteConsistency;
}

type SettingsCommandEnvelope = Extract<ValidatedCommandEnvelope, { operation: `settings.${string}` }>;

function isSettingsEnvelope(envelope: ValidatedCommandEnvelope): envelope is SettingsCommandEnvelope {
  return envelope.operation.startsWith('settings.');
}

// 公开记录形状（ISO UTC 时间）：与 F-010 查询响应共用 ports/queries.ts 的同一组
// 转换函数，不另立第二套序列化规则。

export function createCommandService(options: CommandServiceOptions): CommandService {
  const store = options.atomicStore;
  const integrationCommands = new Map<string, { digest: string; promise: Promise<CommandReceipt> }>();
  const repositoryInspector = options.repositoryInspector;
  const projectProfileService = options.projectProfileService;
  const maintenanceGate = options.maintenanceGate;

  const capabilityCatalog = options.capabilityCatalog;
  const baselineService = options.baselineService;
  const baselineCancel = options.baselineCancel;
  const featurePlanReviseGuards = options.featurePlanReviseGuards;
  const taskStrategyEditGuards = options.taskStrategyEditGuards;
  const executionInputPrepare = options.executionInputPrepare;
  const executionPreview = options.executionPreview;
  const executionStart = options.executionStart;
  const planningStart = options.planningStart;
  const planningCandidateDecision = options.planningCandidateDecision;
  const executionResume = options.executionResume;
  const finalizationRetry = options.finalizationRetry;
  const executionDispatchSignal = options.executionDispatchSignal;
  const executionStopControl = options.executionStopControl;
  const workspaceDiscard = options.workspaceDiscard;
  const projectDeletePreview = options.projectDeletePreview;
  const projectResources = options.projectResources;
  const projectLifecycle = options.projectLifecycle;
  const dataBackup = options.dataBackup;
  const taskVerificationContinue = options.taskVerificationContinue;
  const nowUtcMs = options.nowUtcMs ?? Date.now;
  const delivery = options.featureDelivery === undefined ? undefined : createFeatureDeliveryCommandHandler({
    atomicStore: store, dependencies: options.featureDelivery, maintenanceGate, nowUtcMs,
  });

  const batchDelivery = options.batchDelivery === undefined ? undefined : createBatchDeliveryCommandHandler({
    atomicStore: store, dependencies: options.batchDelivery, maintenanceGate, nowUtcMs,
  });
  const activities = [delivery?.activity, batchDelivery?.activity].filter((activity): activity is DeliveryActivity => activity !== undefined);
  const deliveryActivity: DeliveryActivity | undefined = activities.length === 0 ? undefined : {
    enterQuiesce() { return { accepted: activities.reduce((sum, activity) => sum + activity.enterQuiesce().accepted, 0) }; },
    async awaitQuiesce(budgetMs) {
      const results = await Promise.all(activities.map(activity => activity.awaitQuiesce(budgetMs)));
      return { confirmed: results.every(result => result.confirmed), pending: results.flatMap(result => result.pending) };
    },
  };

  /** 既有项目元数据 CAS：业务 + metadata_updated 事件 + 回执同一事务（F-007）。 */
  function submitMetadataUpdate(
    principal: TrustedPrincipal,
    envelope: Extract<ValidatedCommandEnvelope, { operation: 'project.metadata.update' }>,
    digest: string,
    transaction: CommandTransaction,
    now: number,
  ): CommandReceipt {
    let project;
    try {
      project = transaction.getProject(envelope.scope.projectId);
    } catch (error) {
      mapProjectLookupError(error, envelope.operation);
    }
    const identity: ReceiptIdentity = {
      principalId: principal.principalId,
      commandId: envelope.commandId,
      operation: envelope.operation,
      scope: envelope.scope,
      requestDigest: digest,
      issuedAt: envelope.issuedAt,
      completedAt: new Date(now).toISOString(),
    };
    if (project.revision !== envelope.expectedRevision) {
      // CAS 失败在任何业务写入之前固化稳定 rejected。
      const receipt = createRejectedReceipt({
        ...identity,
        error: new PublicError('conflict', envelope.operation, undefined, {
          details: {
            expectedRevision: envelope.expectedRevision,
            actualRevision: project.revision,
            entityType: 'project',
          },
        }),
      });
      transaction.saveReceipt(receipt);
      return receipt;
    }
    const updated = transaction.updateProjectMetadata(envelope.scope.projectId, {
      ...envelope.payload,
      expectedRevision: envelope.expectedRevision,
    });
    const receipt = createCompletedReceipt({
      ...identity,
      resultRef: createResultRef(randomBytes(32)),
      result: { project: toPublicProjectRecord(updated) },
    });
    transaction.saveReceipt(receipt);
    return receipt;
  }

  function submitRepositoryRebind(
    principal: TrustedPrincipal,
    envelope: Extract<ValidatedCommandEnvelope, { operation: 'project.repository.rebind' }>,
    digest: string,
    transaction: CommandTransaction,
    now: number,
  ): CommandReceipt {
    const identity: ReceiptIdentity = { principalId: principal.principalId, commandId: envelope.commandId,
      operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
      completedAt: new Date(now).toISOString() };
    try {
      const result = transaction.rebindRepository(envelope.scope.projectId, {
        expectedRevision: envelope.expectedRevision,
        expectedBindingRevision: envelope.payload.expectedBindingRevision,
        expectedBindingId: envelope.payload.expectedBindingId,
        canonicalPath: envelope.payload.canonicalPath,
        gitCommonDir: envelope.payload.gitCommonDir,
        repoIdentity: envelope.payload.repoIdentity,
      });
      const receipt = createCompletedReceipt({ ...identity, resultRef: createResultRef(randomBytes(32)), result: {
        project: toPublicProjectRecord(result.project), previousBinding: toPublicRepositoryBindingRecord(result.previousBinding),
        binding: toPublicRepositoryBindingRecord(result.binding), snapshots: result.snapshots,
      } });
      transaction.saveReceipt(receipt);
      return receipt;
    } catch (error) {
      if (!isStorageError(error, 'conflict') && !isStorageError(error, 'not_found')) throw error;
      const receipt = createRejectedReceipt({ ...identity, error: mapStorageError(error as import('../ports/errors.js').StorageError, { operation: envelope.operation }) });
      transaction.saveReceipt(receipt);
      return receipt;
    }
  }


  function submitRegister(
    principal: TrustedPrincipal,
    envelope: Extract<ValidatedCommandEnvelope, { operation: 'project.register' }>,
    digest: string,
    binding: { canonicalPath: string; gitCommonDir: string | null; repoIdentity: string },
    transaction: CommandTransaction,
    now: number,
  ): CommandReceipt {
    const outcome = transaction.registerProject(
      {
        displayName: envelope.payload.displayName,
        description: envelope.payload.description,
        labels: envelope.payload.labels,
      },
      binding,
    );
    if (outcome.status === 'already_exists') {
      // canonicalPath 命中不可见项目：授权失败不积回执，整组回滚、不泄漏存在性。
      requireProjectVisible(principal, outcome.project.id, envelope.operation);
    }
    const receipt = createCompletedReceipt({
      principalId: principal.principalId,
      commandId: envelope.commandId,
      operation: envelope.operation,
      scope: envelope.scope,
      requestDigest: digest,
      issuedAt: envelope.issuedAt,
      completedAt: new Date(now).toISOString(),
      resultRef: createResultRef(randomBytes(32)),
      result: {
        status: outcome.status,
        project: toPublicProjectRecord(outcome.project),
        binding: toPublicRepositoryBindingRecord(outcome.binding),
      },
    });
    transaction.saveReceipt(receipt);
    return receipt;
  }

  /**
   * P03-1 / F-004：Phase 创建——父级项目把关 + open Phase + phase.created 脱敏
   * 事件 + completed 回执同一事务；重复业务 ID 在任何写入之前固化 rejected
   * （settings 首建 already_exists 同一纪律），不覆盖既有 Phase、不写事件。
   * 不执行仓库脚本、不创建执行实体；批准/执行结果不能经请求输入。
   */
  function submitPhaseCreate(
    principal: TrustedPrincipal,
    envelope: Extract<ValidatedCommandEnvelope, { operation: 'phase.create' }>,
    digest: string,
    transaction: CommandTransaction,
    now: number,
  ): CommandReceipt {
    // 父级项目把关：不存在折算为与不可见相同的 forbidden，不泄漏存在性。
    try {
      transaction.getProject(envelope.scope.projectId);
    } catch (error) {
      mapProjectLookupError(error, envelope.operation);
    }
    const identity: ReceiptIdentity = {
      principalId: principal.principalId,
      commandId: envelope.commandId,
      operation: envelope.operation,
      scope: envelope.scope,
      requestDigest: digest,
      issuedAt: envelope.issuedAt,
      completedAt: new Date(now).toISOString(),
    };
    let phase: PhaseRecord;
    try {
      phase = transaction.insertPhase({
        ...(envelope.payload.id !== null ? { id: envelope.payload.id } : {}),
        projectId: envelope.scope.projectId,
        title: envelope.payload.title,
        description: envelope.payload.description,
        labels: envelope.payload.labels,
      });
    } catch (error) {
      // 重复业务 ID：插入原语在任何 SQL 写入之前决定（存在性检查/唯一兜底），
      // 按既有公开错误映射固化 rejected；写后异常不属于本分支，只回滚不吞成 rejected。
      if (isStorageError(error, 'conflict')) {
        const receipt = createRejectedReceipt({
          ...identity,
          error: mapStorageError(error, { operation: envelope.operation }),
        });
        transaction.saveReceipt(receipt);
        return receipt;
      }
      throw error;
    }
    transaction.appendPlanEvent({
      projectId: envelope.scope.projectId,
      eventType: PHASE_CREATED_EVENT_TYPE,
      aggregateType: 'phase',
      aggregateId: phase.id,
      aggregateRevision: phase.revision,
      payload: { created: true },
    });
    const receipt = createCompletedReceipt({
      ...identity,
      resultRef: createResultRef(randomBytes(32)),
      // 结果只携带提交时固化的 Phase 事实；不声称批准、可执行或执行结果。
      result: { phase: toPublicPhaseRecord(phase) },
    });
    transaction.saveReceipt(receipt);
    return receipt;
  }

  /**
   * F-009：配置命令的事务外写入计划——能力兼容复检与一致性视图（全局当前配置
   * 快照）都在写事务之外完成（仅新命令；重放已在权威事务内返回原回执）。
   * 全局有效配置即全局 payload 自身，直接复检；项目覆盖以「全局快照 + 新
   * payload」合并有效配置后按当前目录复检（继承条目随当前目录复检，P01
   * ConfigurationService 同一纯函数），快照 revision 作为 consistency
   * 前置条件随写入，由同一写事务内核对（stale_dependency 固化 rejected）。
   */
  function prepareSettingsWrite(envelope: SettingsCommandEnvelope): SettingsWritePlan {
    const catalog = capabilityCatalog;
    if (catalog === undefined) throw new TypeError('配置命令缺少可信能力目录装配');
    if (envelope.scope.kind === 'global') {
      validateStrategyCapabilities(envelope.payload, catalog, {
        operation: envelope.operation,
        entity: { type: 'global_settings', id: GLOBAL_SETTINGS_ID },
      });
      return {};
    }
    const snapshot = store.getGlobalSettingsOrNull();
    validateMergedProjectSettingsWrite(
      envelope.operation,
      envelope.scope.projectId,
      envelope.payload,
      envelope.expectedRevision === null ? 1 : envelope.expectedRevision + 1,
      snapshot === null ? null : { revision: snapshot.revision, payload: snapshot.payload },
      catalog,
    );
    return { consistency: { globalRevision: snapshot === null ? null : snapshot.revision } };
  }

  /**
   * F-009：配置写入 + settings.*_created（仅命令路径首建）/ 既有 *_updated 事件 +
   * 回执同一事务。already_exists/CAS 不匹配/stale_dependency 在任何业务写入之前
   * 固化稳定 rejected；更新目标缺失按 not_found 抛出（不积回执，与 F-007 项目
   * 缺失同一边界）；项目存在性缺失折算为与不可见相同的 forbidden，不泄漏存在性。
   */
  function submitSettingsCommand(
    principal: TrustedPrincipal,
    envelope: SettingsCommandEnvelope,
    digest: string,
    plan: SettingsWritePlan,
    transaction: CommandTransaction,
    now: number,
  ): CommandReceipt {
    const identity: ReceiptIdentity = {
      principalId: principal.principalId,
      commandId: envelope.commandId,
      operation: envelope.operation,
      scope: envelope.scope,
      requestDigest: digest,
      issuedAt: envelope.issuedAt,
      completedAt: new Date(now).toISOString(),
    };
    const entityType = envelope.scope.kind === 'global' ? 'global_settings' : 'project_settings';
    const rejected = (error: PublicError): CommandReceipt => {
      const receipt = createRejectedReceipt({ ...identity, error });
      transaction.saveReceipt(receipt);
      return receipt;
    };
    const conflict = (details: Record<string, unknown>): CommandReceipt =>
      rejected(new PublicError('conflict', envelope.operation, undefined, { details }));
    const completed = (record: GlobalSettingsRecord | ProjectSettingsRecord): CommandReceipt => {
      const current = toPublicSettingsState(envelope.scope, record);
      const serialized = JSON.stringify(current);
      // Settings may contain many confirmed checks. Keep the immutable receipt
      // bounded; the full current payload remains available via settings.get.
      const result = Buffer.byteLength(serialized, 'utf8') <= RECEIPT_RESULT_MAX_BYTES - 100 ? {
        ...current,
        ...(record.payload.objectOverrides === undefined ? {} : {
          payloadDigest: createHash('sha256').update(JSON.stringify(current.payload)).digest('hex'),
        }),
      } : {
        scope: current.scope, schemaVersion: current.schemaVersion, revision: current.revision,
        payloadOmitted: true, payloadDigest: createHash('sha256').update(JSON.stringify(current.payload)).digest('hex'),
      };
      const receipt = createCompletedReceipt({
        ...identity,
        resultRef: createResultRef(randomBytes(32)),
        // 结果只携带提交时固化的当前值事实；不声称 Task 重放/策略可执行/模型已登录。
        result,
      });
      transaction.saveReceipt(receipt);
      return receipt;
    };
    /** 项目配置写入的目标项目把关：缺失/不可见统一 forbidden（不泄漏存在性）。 */
    const requireVisibleProject = (projectId: string): void => {
      try {
        transaction.getProject(projectId);
      } catch (error) {
        mapProjectLookupError(error, envelope.operation);
      }
    };
    /** 一致性前置条件在同一事务内重核；不一致固化 rejected，不提交基于旧全局值的配置。 */
    const staleDependency = (): CommandReceipt | undefined => {
      const actual = transaction.getGlobalSettingsOrNull()?.revision ?? null;
      if (actual === plan.consistency?.globalRevision) return undefined;
      return conflict({ reason: 'stale_dependency', entityType });
    };

    const validateObjects = (): void => {
      if (envelope.scope.kind !== 'project') return;
      const projectId = envelope.scope.projectId;
      for (const kind of ['phase', 'feature', 'task'] as const) {
        const overrides = envelope.payload.objectOverrides;
        const ids = [...Object.keys(overrides?.[kind] ?? {}), ...(overrides?.remove?.[kind] ?? [])];
        for (const id of ids) {
          if (kind === 'phase') transaction.getPhase(projectId, id);
          else {
            const featureId = kind === 'task' ? transaction.getTask(projectId, id).featureId : id;
            const feature = transaction.getFeaturePlan(projectId, featureId).feature;
            if (feature.phaseId !== null) transaction.getPhase(projectId, feature.phaseId);
          }
        }
      }
    };
    switch (envelope.operation) {
      case 'settings.global.create': {
        if (transaction.getGlobalSettingsOrNull() !== null) {
          return conflict({ reason: 'already_exists', entityType });
        }
        return completed(transaction.createGlobalSettings({ payload: envelope.payload }));
      }
      case 'settings.global.update': {
        const current = transaction.getGlobalSettingsOrNull();
        if (current === null) {
          throw new PublicError('not_found', envelope.operation, undefined, {
            details: { entityType },
          });
        }
        if (current.revision !== envelope.expectedRevision) {
          return conflict({
            expectedRevision: envelope.expectedRevision,
            actualRevision: current.revision,
            entityType,
          });
        }
        return completed(
          transaction.updateGlobalSettings({
            expectedRevision: envelope.expectedRevision,
            payload: envelope.payload,
          }),
        );
      }
      case 'settings.project.create': {
        requireVisibleProject(envelope.scope.projectId);
        if (transaction.getProjectSettingsOrNull(envelope.scope.projectId) !== null) {
          return conflict({ reason: 'already_exists', entityType });
        }
        const stale = staleDependency();
        if (stale !== undefined) return stale;
        validateObjects();
        return completed(
          transaction.createProjectSettings(envelope.scope.projectId, {
            payload: envelope.payload,
            consistency: plan.consistency,
          }),
        );
      }
      case 'settings.project.update': {
        requireVisibleProject(envelope.scope.projectId);
        const current = transaction.getProjectSettingsOrNull(envelope.scope.projectId);
        if (current === null) {
          throw new PublicError('not_found', envelope.operation, undefined, {
            details: { entityType },
          });
        }
        if (current.revision !== envelope.expectedRevision) {
          return conflict({
            expectedRevision: envelope.expectedRevision,
            actualRevision: current.revision,
            entityType,
          });
        }
        const stale = staleDependency();
        if (stale !== undefined) return stale;
        validateObjects();
        return completed(
          transaction.updateProjectSettings(envelope.scope.projectId, {
            expectedRevision: envelope.expectedRevision,
            payload: envelope.payload,
            consistency: plan.consistency,
          }),
        );
      }
    }
  }

  return {
    deliveryActivity,
    batchDeliveryAvailable: batchDelivery !== undefined,
    async submit(principal: unknown, input: unknown): Promise<CommandReceipt> {
      // 非法可信装配为编程错误，不折算客户端错误。
      assertTrustedPrincipal(principal);
      let operation = 'commands.submit';
      let continuationReplay: { commandId: string; digest: string } | undefined;
      try {
        const envelope = validateCommandEnvelope(input);
        operation = envelope.operation;
        debugEvent('entry.command', { operation, commandId: envelope.commandId, ...envelope.scope,
          result: envelope.payload });
        authorizeCommand(principal, envelope);
        if(envelope.operation==='workspace.cleanup'){
          const payload=envelope.payload as {featureId:string;workspaceId:string;expectedWorkspaceRevision:number};
          const digest=createHash('sha256').update(JSON.stringify([envelope.operation,envelope.scope.projectId,
            payload.featureId,payload.workspaceId,payload.expectedWorkspaceRevision])).digest('hex');
          const key=`${principal.principalId}:${envelope.commandId}`;
          const pending=integrationCommands.get(key);
          if(pending){
            if(pending.digest!==digest)throw new PublicError('conflict',operation,undefined,{details:{reason:'command_reused'}});
            return {...await pending.promise,replayed:true};
          }
          const work=(async()=>{
            const prior=store.transact(operation,tx=>replay(principal,tx.findReceipt(principal.principalId,envelope.commandId),digest,operation));
            if(prior)return prior;
            checkTiming(envelope,nowUtcMs());maintenanceGate?.assertCanWrite('git');
            if(!options.workspaceCleanup)throw new PublicError('unsupported',operation);
            store.transact(operation,tx=>tx.getProject(envelope.scope.projectId));
            const result=await options.workspaceCleanup({...payload,projectId:envelope.scope.projectId});
            return store.transact(operation,tx=>{
              const previous=replay(principal,tx.findReceipt(principal.principalId,envelope.commandId),digest,operation);
              if(previous)return previous;
              const receipt=createCompletedReceipt({principalId:principal.principalId,commandId:envelope.commandId,
                operation:envelope.operation,scope:envelope.scope,requestDigest:digest,issuedAt:envelope.issuedAt,
                completedAt:new Date(nowUtcMs()).toISOString(),resultRef:createResultRef(randomBytes(32)),result});
              tx.saveReceipt(receipt);return receipt;
            });
          })();
          integrationCommands.set(key,{digest,promise:work});
          try{return await work;}finally{integrationCommands.delete(key);}
        }
        if (envelope.operation === 'git.operation.start' && envelope.payload.resolution !== undefined) {
          const digest = computeCommandRequestDigest(envelope);
          const key = `${principal.principalId}:${envelope.commandId}`;
          const pending = integrationCommands.get(key);
          if (pending) {
            if (pending.digest !== digest) throw new PublicError('conflict', operation, undefined, { details: { reason: 'idempotency_key_reuse' } });
            return { ...await pending.promise, replayed: true };
          }
          const work = (async () => {
          const previous = store.transact(operation, tx => replay(principal, tx.findReceipt(principal.principalId, envelope.commandId), digest, operation));
          if (previous) return previous;
          checkTiming(envelope, nowUtcMs());
          maintenanceGate?.assertCanWrite('git');
          if (!options.integrationResolution) throw new PublicError('unsupported', operation);
          const result = await options.integrationResolution({ ...envelope.payload, projectId: envelope.scope.projectId, expectedRevision: envelope.expectedRevision, commandId: envelope.commandId });
          return store.transact(operation, tx => {
            const prior = replay(principal, tx.findReceipt(principal.principalId, envelope.commandId), digest, operation);
            if (prior) return prior;
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(nowUtcMs()).toISOString(), resultRef: createResultRef(randomBytes(32)), result });
            tx.saveReceipt(receipt);
            return receipt;
          });
          })();
          integrationCommands.set(key, { digest, promise: work });
          try { return await work; } finally { integrationCommands.delete(key); }
        }
        if (envelope.operation === 'execution.batch.finalize' || envelope.operation === 'phase.delivery.approve' || envelope.operation === 'execution.batch.repair.authorize') {
          const digest = computeCommandRequestDigest(envelope);
          if (batchDelivery === undefined) {
            const receipt = store.transact(operation, tx => replay(principal, tx.findReceipt(principal.principalId, envelope.commandId), digest, operation));
            if (receipt) return receipt;
            checkTiming(envelope, nowUtcMs());
            throw new PublicError('unsupported', operation);
          }
          return await batchDelivery.submit(principal, envelope, digest);
        }
        if (envelope.operation === 'feature.verification.continue' || envelope.operation === 'git.operation.start' || envelope.operation === 'git.operation.reconcile') {
          const digest = computeCommandRequestDigest(envelope);
          if (delivery === undefined) {
            const receipt = store.transact(operation, transaction =>
              replay(principal, transaction.findReceipt(principal.principalId, envelope.commandId), digest, operation));
            if (receipt) return receipt;
            checkTiming(envelope, nowUtcMs());
            throw new PublicError('unsupported', operation);
          }
          return await delivery.submit(principal, envelope, digest);
        }
        if (envelope.operation === 'project.delete.confirm') {
          if (!options.projectDelete) throw new PublicError('unsupported', operation);
          return await options.projectDelete.submit(principal, envelope, computeCommandRequestDigest(envelope));
        }
        // P07-3 / F-015：保留清理显式执行（政策来自全局当前配置；未装配端口
        // 时 unsupported，重放仍可取回既有 completed/rejected 回执）。
        if (envelope.operation === 'retention.cleanup.execute') {
          const digest = computeCommandRequestDigest(envelope);
          if (options.retentionCleanupCommand === undefined) {
            const receipt = store.transact(operation, transaction =>
              replay(principal, transaction.findReceipt(principal.principalId, envelope.commandId), digest, operation));
            if (receipt) return receipt;
            checkTiming(envelope, nowUtcMs());
            throw new PublicError('unsupported', operation);
          }
          return await options.retentionCleanupCommand.submit(principal, envelope, digest);
        }
        if (envelope.operation === 'project.archive' || envelope.operation === 'project.restore') {
          const digest = computeCommandRequestDigest(envelope);
          if (projectLifecycle === undefined) {
            const receipt = store.transact(operation, transaction =>
              replay(principal, transaction.findReceipt(principal.principalId, envelope.commandId), digest, operation));
            if (receipt) return receipt;
            checkTiming(envelope, nowUtcMs());
            throw new PublicError('unsupported', operation);
          }
          if (isProjectArchiveEnvelope(envelope)) {
            return await projectLifecycle.submitArchive(principal, envelope, digest);
          }
          if (isProjectRestoreEnvelope(envelope)) {
            return await projectLifecycle.submitRestore(principal, envelope, digest);
          }
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'project.register' && repositoryInspector === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P07-3 / F-014：备份命令端口缺席时 unsupported（不冒装备份能力；
        // 重放仍可取回既有 accepted/completed 回执，与项目生命周期同一纪律）。
        if ((envelope.operation === DATA_BACKUP_CREATE_OPERATION || envelope.operation === DATA_BACKUP_VERIFY_OPERATION)
          && dataBackup === undefined) {
          const digest = computeCommandRequestDigest(envelope);
          const receipt = store.transact(operation, transaction =>
            replay(principal, transaction.findReceipt(principal.principalId, envelope.commandId), digest, operation));
          if (receipt) return receipt;
          checkTiming(envelope, nowUtcMs());
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'project.profile.detect' && options.projectProfileDetection === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'project.profile.confirm' || envelope.operation === 'project.profile.modify' || envelope.operation === 'project.profile.reject') {
          if (projectProfileService === undefined) throw new PublicError('unsupported', operation);
        }

        if (isSettingsEnvelope(envelope) && capabilityCatalog === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P03-2 / F-001：Task 策略编辑的能力兼容校验复用可信目录；目录未装配
        // 时命令 unsupported（与配置命令同一纪律，不冒充能力）。
        if (envelope.operation === TASK_STRATEGY_UPDATE_OPERATION && capabilityCatalog === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === TASK_STRATEGY_REAPPLICATION_OPERATION && capabilityCatalog === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P02-3 / F-014：baseline.cancel 已随取消/停止核验（F-010/F-012）进入白名单；
        // 取消执行端口缺席时仍 unsupported（不冒充能力）。
        if (
          (envelope.operation === 'baseline.preview' || envelope.operation === 'baseline.run') &&
          baselineService === undefined
        ) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'execution.attempt.cancel' && options.executionCancel === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'baseline.cancel' && baselineCancel === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P03-2 / F-006：执行输入准备端口缺席时 unsupported（与基线命令同一纪律；
        // 不冒充准备能力）。
        if (envelope.operation === EXECUTION_INPUT_PREPARE_OPERATION && executionInputPrepare === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P03-3 / F-004：执行预览端口缺席时 unsupported（与基线/准备命令同一纪律；
        // 不冒充预览能力）。
        if (envelope.operation === EXECUTION_PREVIEW_OPERATION && executionPreview === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P03-3 / F-005：执行启动端口缺席时 unsupported（不冒充启动能力；
        // 命令面能力位与预览共享授权面，端口装配是真实支持边界）。
        if (envelope.operation === EXECUTION_START_OPERATION && executionStart === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P05-1 / F-003：规划启动端口缺席时 unsupported（同一纪律，不冒充能力）。
        if (envelope.operation === PLANNING_START_OPERATION && planningStart === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === PLANNING_CANDIDATE_DECIDE_OPERATION && planningCandidateDecision === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'execution.resume' && executionResume === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === FINALIZATION_RETRY_OPERATION && finalizationRetry === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P07-3 / F-009：删除预览服务缺席时 unsupported（不冒充能力；能力位与
        // 确认共享授权面，端口装配是真实支持边界）。
        if (envelope.operation === PROJECT_DELETE_PREVIEW_OPERATION && projectDeletePreview === undefined) {
          throw new PublicError('unsupported', operation);
        }
        // P03-5 / F-011：人工丢弃预览/确认服务端口缺席时 unsupported（不冒充
        // 能力；命令面能力位与预览/确认共享授权面，端口装配是真实支持边界）。
        if (
          (envelope.operation === WORKSPACE_DISCARD_OPERATION ||
            envelope.operation === WORKSPACE_DISCARD_PREVIEW_OPERATION) &&
          workspaceDiscard === undefined
        ) {
          throw new PublicError('unsupported', operation);
        }
        // F-012：显式验证继续依赖缺席时 unsupported（不冒充继续能力）。
        if (envelope.operation === TASK_VERIFICATION_CONTINUE_OPERATION && taskVerificationContinue === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if ((envelope.operation === PLANNING_MIGRATION_PREVIEW_OPERATION || envelope.operation === PLANNING_MIGRATION_CONFIRM_OPERATION)
          && options.preparePlanningMigrationPreview === undefined && options.preparePlanningMigrationConfirm === undefined) {
          throw new PublicError('unsupported', operation);
        }
        if (envelope.operation === 'project.resource.import' || envelope.operation === 'project.resource.enable'
          || envelope.operation === 'project.resource.disable' || envelope.operation === 'project.resource.revoke') {
          if (projectResources === undefined) throw new PublicError('unsupported', operation);
        }
        // P07-3 / F-014：备份创建/核验命令（data.backup.restore 不经 HTTP 执行：
        // 实际发布只在独立受锁维护入口，保持 catch-all unsupported）。
        if (
          envelope.operation !== 'project.metadata.update' &&
          envelope.operation !== 'project.profile.detect' &&
          envelope.operation !== 'project.profile.confirm' &&
          envelope.operation !== 'project.profile.modify' &&
          envelope.operation !== 'project.profile.reject' &&
          envelope.operation !== 'project.register' &&
          envelope.operation !== 'project.repository.rebind' &&
          envelope.operation !== 'baseline.preview' &&
          envelope.operation !== 'baseline.run' &&
          envelope.operation !== 'execution.attempt.cancel' &&
          envelope.operation !== 'execution.stop.manual' &&
          envelope.operation !== 'execution.pause' &&
          envelope.operation !== 'execution.cancel' &&
          envelope.operation !== 'execution.resume' &&
          envelope.operation !== FINALIZATION_RETRY_OPERATION &&
          envelope.operation !== 'baseline.cancel' &&
          envelope.operation !== 'phase.create' &&
          envelope.operation !== 'phase.metadata.update' &&
          envelope.operation !== 'phase.close' &&
          envelope.operation !== 'phase.reopen' &&
          envelope.operation !== 'phase.archive' &&
          envelope.operation !== 'feature.phase.move' &&
          envelope.operation !== 'feature.dag.update' &&
          envelope.operation !== FEATURE_PLAN_IMPORT_OPERATION &&
          envelope.operation !== PLAN_LABELS_UPDATE_OPERATION &&
          envelope.operation !== FEATURE_PLAN_REVISE_OPERATION &&
          envelope.operation !== TASK_STRATEGY_UPDATE_OPERATION &&
          envelope.operation !== TASK_STRATEGY_REAPPLICATION_OPERATION &&
          envelope.operation !== FEATURE_PLAN_DECIDE_OPERATION &&
          envelope.operation !== TASK_APPROVAL_BLOCK_OPERATION &&
          !TASK_APPROVAL_DECISION_OPERATIONS.includes(envelope.operation as (typeof TASK_APPROVAL_DECISION_OPERATIONS)[number]) &&
          envelope.operation !== EXECUTION_INPUT_PREPARE_OPERATION &&
          envelope.operation !== EXECUTION_PREVIEW_OPERATION &&
          envelope.operation !== EXECUTION_START_OPERATION &&
          envelope.operation !== PLANNING_START_OPERATION &&
          envelope.operation !== 'planning.retire' &&
          envelope.operation !== PLANNING_MIGRATION_PREVIEW_OPERATION &&
          envelope.operation !== PLANNING_MIGRATION_CONFIRM_OPERATION &&
          envelope.operation !== 'planning.candidate.decide' &&
          envelope.operation !== EXECUTION_BUDGET_REVISE_OPERATION &&
          envelope.operation !== WORKSPACE_DISCARD_OPERATION &&
          envelope.operation !== WORKSPACE_DISCARD_PREVIEW_OPERATION &&
          envelope.operation !== PROJECT_DELETE_PREVIEW_OPERATION &&
          envelope.operation !== TASK_VERIFICATION_CONTINUE_OPERATION &&
          envelope.operation !== 'project.resource.import' &&
          envelope.operation !== 'project.resource.enable' &&
          envelope.operation !== 'project.resource.disable' &&
          envelope.operation !== 'project.resource.revoke' &&
          envelope.operation !== DATA_BACKUP_CREATE_OPERATION &&
          envelope.operation !== DATA_BACKUP_VERIFY_OPERATION &&
          !isSettingsEnvelope(envelope)
        ) {
          throw new PublicError('unsupported', operation);
        }
        const digest = computeCommandRequestDigest(envelope);
        if (envelope.operation === TASK_VERIFICATION_CONTINUE_OPERATION) {
          continuationReplay = { commandId: envelope.commandId, digest };
        }
        const existing = store.findReceipt(principal.principalId, envelope.commandId);
        // 预读只决定新命令的事务外时效拒绝；重放仍必须进入权威写事务重读。
        if (existing === undefined) {
          checkTiming(envelope, nowUtcMs());
        } else if (envelope.operation !== WORKSPACE_DISCARD_OPERATION) {
          // P03-5 / F-011：丢弃确认的用户回执由 F-010 存储以丢弃请求摘要锚定，
          // 不经通用回执事务；其重放预检走专属通道（见下方 confirm 分支）。
          replay(principal, existing, digest, operation);
        }

        let continuationStopEvidence: unknown;
        let planningMigrationPreviewResult: PlanningMigrationPreview | undefined;
        if (envelope.operation === PLANNING_MIGRATION_PREVIEW_OPERATION && existing === undefined) {
          const payload = envelope.payload as Record<string, unknown>;
          if (Object.keys(payload).some(key => key !== 'featureId') || typeof payload.featureId !== 'string') {
            throw new PublicError('invalid_input', operation, undefined, { details: { field: 'payload', reason: 'unknown_keys' } });
          }
          if (options.preparePlanningMigrationPreview === undefined) throw new PublicError('unsupported', operation);
          planningMigrationPreviewResult = await options.preparePlanningMigrationPreview(principal, envelope.scope.projectId, payload.featureId);
        }
        let planningRetirementEvidence = envelope.operation === 'planning.retire' && existing === undefined
          ? await options.preparePlanningRetirement?.({...envelope.payload,projectId:envelope.scope.projectId,
            expectedFeatureRevision:envelope.expectedRevision}) : undefined;
        if (envelope.operation === PLANNING_MIGRATION_CONFIRM_OPERATION && existing === undefined) {
          if (options.preparePlanningMigrationConfirm === undefined) throw new PublicError('unsupported', operation);
          await options.preparePlanningMigrationConfirm({
            ...(envelope.payload as PlanningMigrationConfirmPayload), projectId: envelope.scope.projectId,
            expectedFeatureRevision: envelope.expectedRevision,
          });
          const payload = envelope.payload as PlanningMigrationConfirmPayload;
          planningRetirementEvidence = await options.preparePlanningRetirement?.({
            projectId: envelope.scope.projectId, featureId: payload.featureId, contextId: payload.contextId,
            candidateId: payload.candidateId, runId: payload.runId, workspaceRevision: payload.workspaceRevision,
            expectedFeatureRevision: envelope.expectedRevision,
          });
        }
        if (envelope.operation === TASK_VERIFICATION_CONTINUE_OPERATION && existing === undefined) {
          if (typeof taskVerificationContinue?.verifyCurrentEvidence !== 'function') {
            throw new PublicError('unsupported', operation);
          }
          options.atomicStore.transact('task.verification.continue.preflight', tx =>
            validateTaskVerificationContinue(envelope, tx, taskVerificationContinue!));
          continuationStopEvidence = await taskVerificationContinue.verifyCurrentEvidence(envelope);
        }

        let profileMutationResult: import('../ports/project-profile-store.js').PersistedProjectProfile | undefined;
        let preparedProfile: PreparedProfileDetection | undefined;
        if (envelope.operation === 'project.profile.detect' && existing === undefined) {
          preparedProfile = await options.projectProfileDetection!.prepare(principal, envelope.scope.projectId);
        }
        let projectResourceCandidate: ProjectResourceCandidate | undefined;
        if (existing === undefined && projectResources !== undefined
          && (envelope.operation === 'project.resource.import' || envelope.operation === 'project.resource.enable'
            || envelope.operation === 'project.resource.disable' || envelope.operation === 'project.resource.revoke')) {
          const projectId = envelope.scope.projectId;
          if (envelope.operation === 'project.resource.import') {
            projectResourceCandidate = await projectResources.service.prepareImportCandidate(
              principal, projectId, envelope.expectedRevision, envelope.payload,
            );
          } else if (envelope.operation === 'project.resource.enable') {
            projectResourceCandidate = await projectResources.service.prepareEnable(
              principal, projectId, envelope.expectedRevision, (envelope.payload as { readonly resourceId: string }).resourceId,
            );
          } else {
            projectResources.service.assertWriteAccess(principal, projectId);
          }
        }
        if ((envelope.operation === 'project.profile.confirm' || envelope.operation === 'project.profile.modify' || envelope.operation === 'project.profile.reject') && existing === undefined) {
          const action = envelope.operation === 'project.profile.confirm' ? 'confirm' : envelope.operation === 'project.profile.modify' ? 'modify' : 'reject';
          profileMutationResult = projectProfileService![action](principal, {
            projectId: envelope.scope.projectId,
            expectedRevision: envelope.expectedRevision,
            ...(envelope.payload.profile === undefined ? {} : { profile: envelope.payload.profile }),
          });
        }

        // F-008：只读仓库检查（Git/文件系统）在写事务之外，仅对新命令执行；
        // 检查错误经 mapToPublicError 折算为受控公开错误，零业务副作用。
        let binding:
          | { canonicalPath: string; gitCommonDir: string | null; repoIdentity: string }
          | undefined;
        if (envelope.operation === 'project.register' && existing === undefined) {
          const inspection = await repositoryInspector!.inspect(envelope.payload.repositoryPath);
          binding = {
            canonicalPath: inspection.canonicalPath,
            gitCommonDir: inspection.gitCommonDir,
            repoIdentity: inspection.repoIdentity,
          };
        }

        // F-009：配置命令的能力兼容复检与一致性视图（全局快照）在写事务之外、
        // 仅对新命令执行；推导出的 consistency.globalRevision 随写入在同一事务内核对。
        let settingsPlan: SettingsWritePlan | undefined;
        if (isSettingsEnvelope(envelope) && existing === undefined) {
          settingsPlan = prepareSettingsWrite(envelope);
        }

        // P02-3 / F-008：基线命令的只读 I/O（Git/工作区/绑定读取/stale 原料）
        // 全部在写事务之外、仅对新命令执行；事务内只做摘要核对与原子写入。
        let baselinePreview: unknown;
        let baselinePrepared: import('./baseline-service.js').BaselineRunPrepared | undefined;
        if (envelope.operation === 'baseline.preview' && existing === undefined) {
          baselinePreview = await baselineService!.previewBaseline(
            principal,
            envelope.scope.projectId,
            envelope.payload,
          );
        }
        if (envelope.operation === 'baseline.run' && existing === undefined) {
          baselinePrepared = await baselineService!.prepareBaselineRun(
            principal,
            envelope.scope.projectId,
            envelope.payload,
          );
        }

        // P02-3 / F-014：baseline.cancel 的进程停止核验在写事务之外、仅对新命令
        // 执行（等待确认停止可能耗时）；取消结果随后在同一事务内核对重放并持久化
        // completed 回执。取消执行自身的拒绝（resource_busy 等）不写回执，与
        // baseline.run 提交冲突同一纪律。
        let baselineCanceled: BaselineOperationRecord | undefined;
        if (envelope.operation === 'baseline.cancel' && existing === undefined) {
          const payload = validateBaselineCancelPayload(envelope.payload);
          baselineCanceled = await baselineCancel!.cancel(
            principal,
            envelope.scope.projectId,
            payload.operationId,
          );
        }

        // P03-2 / F-006：执行输入准备的视图捕获/采集/组装/发布/正文复验全部在
        // 写事务之外、仅对新命令执行（外部 I/O 不在写事务内等待）；最终身份
        // 重核、脱敏事件与回执在同一短写事务内原子提交。
        let executionInputPrepared: PreparedExecutionInputGroup | undefined;
        if (envelope.operation === EXECUTION_INPUT_PREPARE_OPERATION && existing === undefined) {
          executionInputPrepared = await executionInputPrepare!.prepareExecutionInput(
            envelope.scope.projectId,
            envelope.payload,
          );
        }

        // P03-3 / F-004：执行预览为只读预览（授权与纯校验先于仓库/制品 I/O；
        // 不创建执行实体、不扣预算、不写业务事件）；事务外完成全部计算，
        // 命令短写事务内只持久化 completed 回执（与 baseline.preview 同一纪律）。
        let executionPreviewResult: ExecutionPreviewResult | undefined;
        if (envelope.operation === EXECUTION_PREVIEW_OPERATION && existing === undefined) {
          executionPreviewResult = await executionPreview!.previewExecution(
            envelope.scope.projectId,
            envelope.payload,
          );
        }

        // P03-3 / F-005：显式执行启动的事务外准备（预算深校验 + 范围形态 +
        // 只读预览重算；全部仓库/制品 I/O 在写事务之外、仅对新命令执行）；
        // 短写事务内重核前置条件并原子提交 Batch/Run/事件/回执。
        let executionStartPrepared: PreparedExecutionStart | undefined;
        if (envelope.operation === EXECUTION_START_OPERATION && existing === undefined) {
          executionStartPrepared = await executionStart!.prepareExecutionStart(
            envelope.scope.projectId,
            envelope.payload,
          );
        }

        // P05-1 / F-003：一次性规划启动的事务外准备（请求/预算纯校验；无仓库/
        // 模型 I/O，仅对新命令执行）；短写事务内重核并原子提交 Batch/Run/
        // planning Task/上下文/派发意图/事件/回执。
        let planningStartPrepared: PreparedPlanningStart | undefined;
        if (envelope.operation === FEATURE_PLAN_DECIDE_OPERATION && existing === undefined
          && envelope.payload.decision === 'approve' && options.hasManagedPrd?.(envelope.scope.projectId, envelope.payload.featureId)) {
          if (!options.verifyManagedApproval) throw new PublicError('unsupported', FEATURE_PLAN_DECIDE_OPERATION);
          await options.verifyManagedApproval(envelope.scope.projectId, envelope.payload.featureId, envelope.payload.planDigest);
        }
        let refreshedFeaturePlan: unknown;
        if (envelope.operation === FEATURE_PLAN_REVISE_OPERATION && existing === undefined && envelope.payload.managedDocuments) {
          if (!options.refreshFeatureDocuments) throw new PublicError('unsupported', FEATURE_PLAN_REVISE_OPERATION);
          store.transact('feature.plan.revise.documents.guard', tx => {
            const feature = tx.getFeaturePlan(envelope.scope.projectId, envelope.payload.featureId).feature;
            if (feature.status !== 'draft' || feature.revision !== envelope.expectedRevision
              || featurePlanReviseGuards?.activeExecutionInputs({ projectId: envelope.scope.projectId, featureId: feature.id }).active) {
              throw new PublicError('conflict', FEATURE_PLAN_REVISE_OPERATION);
            }
          });
          refreshedFeaturePlan = await options.refreshFeatureDocuments(principal, envelope.scope.projectId, envelope.payload.featureId, envelope.payload.plan);
        }
        if (envelope.operation === FEATURE_PLAN_IMPORT_OPERATION && existing === undefined && envelope.payload.documents) {
          if (!options.prepareFeatureDocuments) throw new PublicError('unsupported', FEATURE_PLAN_IMPORT_OPERATION);
          await options.prepareFeatureDocuments(principal, envelope.scope.projectId, envelope.payload.documents);
        }
        if (envelope.operation === PLANNING_START_OPERATION && existing === undefined) {
          const managed = envelope.payload.managedDocuments || options.hasManagedPrd?.(envelope.scope.projectId, envelope.payload.request.featureId);
          const payload = managed ? { ...envelope.payload, managedDocuments: true as const,
            request: options.prepareManagedPlanning
              ? await options.prepareManagedPlanning(principal, envelope.scope.projectId, envelope.payload.request)
              : (() => { throw new PublicError('unsupported', PLANNING_START_OPERATION); })() } : envelope.payload;
          planningStartPrepared = await planningStart!.preparePlanningStart(
            envelope.scope.projectId,
            payload,
          );
        }

        let planningCandidatePrepared: PreparedPlanningCandidateDecision | undefined;
        if (envelope.operation === PLANNING_CANDIDATE_DECIDE_OPERATION && existing === undefined) {
          planningCandidatePrepared = await planningCandidateDecision!.prepare(
            envelope.scope.projectId,
            envelope.payload.candidateId,
            envelope.payload.candidateDigest,
          );
        }

        // P07-3 / F-014：备份命令的事务外准备（目标引用解析/占用预检/只读包核验，
        // 仅对新命令执行）；事务内只持久化回执（accepted/completed）。
        let dataBackupCreatePrepared: import('../ports/data-backup.js').PreparedDataBackupCreate | undefined;
        let dataBackupVerifyPrepared: import('../ports/data-backup.js').PreparedDataBackupVerify | undefined;
        if (envelope.operation === DATA_BACKUP_CREATE_OPERATION && existing === undefined) {
          dataBackupCreatePrepared = await dataBackup!.prepareCreate(principal, envelope.payload as Readonly<Record<string, unknown>>);
        }
        if (envelope.operation === DATA_BACKUP_VERIFY_OPERATION && existing === undefined) {
          dataBackupVerifyPrepared = await dataBackup!.prepareVerify(principal, envelope.payload as Readonly<Record<string, unknown>>);
        }

        // 写事务之外），事务内只重核身份并解除暂停。
        let executionResumePrepared: import('../ports/execution-resume.js').PreparedExecutionResume | undefined;
        if (envelope.operation === 'execution.resume' && existing === undefined) {
          executionResumePrepared = await executionResume!.prepareExecutionResume(
            envelope.scope.projectId,
            envelope.payload,
            envelope.expectedRevision,
          );
        }
        // P03-9 / F-010：retryFinal 先复用 F-009 只读资格/scope，再核验父 Batch
        // 可继续性与预算；全部证据判定失败都只返回 rejected，不创建 Run。
        let finalizationRetryPrepared: PreparedFinalizationRetry | undefined;
        if (envelope.operation === FINALIZATION_RETRY_OPERATION && existing === undefined) {
          finalizationRetryPrepared = await finalizationRetry!.prepareExecutionRetryFinal(
            envelope.scope.projectId,
            envelope.payload,
          );
        }

        // P07-3 / F-009：项目删除只读预览——事务外完成清点/现场检查/摘要计算
        // （零业务写入）；事务内只持久化 completed 回执（与 workspace.discard.preview
        // 同一纪律）。payload 深校验（projectId+cursor）已在信封层完成。
        let projectDeletePreviewResult: ProjectDeletePreviewPage | undefined;
        if (envelope.operation === PROJECT_DELETE_PREVIEW_OPERATION && existing === undefined) {
          const payload = envelope.payload as { projectId: string; cursor?: string };
          projectDeletePreviewResult = await projectDeletePreview!.preview({
            principal,
            projectId: payload.projectId,
            ...(payload.cursor === undefined ? {} : { cursor: payload.cursor }),
          });
        }

        // P03-5 / F-011：人工丢弃预览为只读检查 + 不可变证据发布（事务外、
        // 仅对新命令执行）；命令短写事务内只持久化 completed 回执（与
        // execution.preview 同一纪律）。payload 深校验（featureId）在服务内。
        let workspaceDiscardPreviewResult: WorkspaceDiscardPreview | undefined;
        if (envelope.operation === WORKSPACE_DISCARD_PREVIEW_OPERATION && existing === undefined) {
          const payloadKeys = Object.keys(envelope.payload as Record<string, unknown>);
          if (payloadKeys.some(key => key !== 'featureId')) {
            throw new PublicError('invalid_input', operation, undefined, {
              details: { field: 'payload', reason: 'unknown_keys' },
            });
          }
          workspaceDiscardPreviewResult = await workspaceDiscard!.preview({
            principal,
            projectId: envelope.scope.projectId,
            featureId: (envelope.payload as Record<string, unknown>).featureId,
          });
        }

        // P03-5 / F-011：人工丢弃确认不经通用回执事务——F-010 存储在 begin
        // 事务内以真实主体+commandId 持久化幂等锚点回执（请求摘要为丢弃输入
        // 摘要）；命令层负责重放预检（能力/归属重核 + 同源摘要比对）与时效。
        if (envelope.operation === WORKSPACE_DISCARD_OPERATION) {
          const confirmInput = validateWorkspaceDiscardConfirmInput({
            ...(envelope.payload as Record<string, unknown>),
            principal,
            commandId: envelope.commandId,
            projectId: envelope.scope.projectId,
          });
          const storeInput = toWorkspaceDiscardStoreInput(confirmInput);
          if (existing !== undefined) {
            authorizeCommandReplay(principal, existing, registrationProjectIdOf(existing, operation), operation);
            if (existing.requestDigest !== computeWorkspaceDiscardRequestDigest(storeInput)) {
              throw new PublicError('conflict', operation, undefined, {
                details: { reason: 'command_reused' },
              });
            }
            // 意图回执不代表操作终态：交回服务恢复 pending，终态由 store.begin 幂等返回。
          }
          await workspaceDiscard!.confirm(confirmInput);
          const persisted = store.findReceipt(principal.principalId, envelope.commandId);
          if (persisted === undefined) {
            throw new TypeError('丢弃确认已提交但用户回执不可读（存储装配错误）');
          }
          return existing === undefined ? persisted : { ...persisted, replayed: true };
        }

        let cancelIdentity: import('../ports/work-resources.js').WorkResourceIdentity | undefined;
        let stopRequest: import('../ports/execution-stop.js').ExecutionStopRequest | undefined;
        let manualProbeRequest: import('../ports/execution-stop.js').ExecutionStopRequest | undefined;
        const receipt = store.transact(operation, transaction => {
          authorizeCommand(principal, envelope);
          const original = replay(
            principal,
            transaction.findReceipt(principal.principalId, envelope.commandId),
            digest,
            operation,
          );
          if (original !== undefined) return original;
          checkMaintenanceWrite(maintenanceGate, envelope.operation);
          const now = nowUtcMs();
          checkTiming(envelope, now);
          if (projectResources !== undefined && (envelope.operation === 'project.resource.import'
            || envelope.operation === 'project.resource.enable' || envelope.operation === 'project.resource.disable'
            || envelope.operation === 'project.resource.revoke')) {
            const identity: ReceiptIdentity = {
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
            };
            try {
              const projectId = envelope.scope.projectId;
              const configuration = envelope.operation === 'project.resource.import'
                ? projectResources.store.importCandidateInTransaction(projectId, envelope.expectedRevision, projectResourceCandidate!)
                : envelope.operation === 'project.resource.enable'
                  ? projectResources.store.setEnabledInTransaction(projectId, envelope.expectedRevision, (envelope.payload as { readonly resourceId: string }).resourceId, true)
                  : envelope.operation === 'project.resource.disable'
                    ? projectResources.store.setEnabledInTransaction(projectId, envelope.expectedRevision, (envelope.payload as { readonly resourceId: string }).resourceId, false)
                    : projectResources.store.revokeInTransaction(projectId, envelope.expectedRevision, (envelope.payload as { readonly resourceId: string }).resourceId);
              const receipt = createCompletedReceipt({
                ...identity,
                resultRef: createResultRef(randomBytes(32)),
                // Configuration acceptance is deliberately separate from Runtime loading/execution.
                result: {
                  configuration,
                  resourceLoaded: false,
                  runtimeExecuted: false,
                  appliesTo: 'new_attempts_only',
                },
              });
              transaction.saveReceipt(receipt);
              return receipt;
            } catch (error) {
              if (!(isStorageError(error) || error instanceof PublicError)) throw error;
              const receipt = createRejectedReceipt({ ...identity, error: mapToPublicError(error, { operation }) });
              transaction.saveReceipt(receipt);
              return receipt;
            }
          }
          if (envelope.operation === 'project.profile.confirm' || envelope.operation === 'project.profile.modify' || envelope.operation === 'project.profile.reject') {
            if (profileMutationResult === undefined) throw new TypeError('Profile 命令缺少事务外变更结果');
            const receipt = createCompletedReceipt({
              principalId: principal.principalId, commandId: envelope.commandId, operation: envelope.operation,
              scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)),
              result: { profile: profileMutationResult.profile, profileDigest: profileMutationResult.profileDigest },
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'project.profile.detect') {
            if (!preparedProfile) throw new TypeError('Profile detection preparation missing');
            const saved = options.projectProfileDetection!.commit(principal, preparedProfile);
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)),
              result: { profile: saved.profile, profileDigest: saved.profileDigest } });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'project.register') {
            // 新注册命令必定已在事务外完成仓库检查（重放已在上面返回）。
            if (binding === undefined) throw new TypeError('注册命令缺少事务外仓库检查结果');
            return submitRegister(principal, envelope, digest, binding, transaction, now);
          }
          if (envelope.operation === 'execution.attempt.cancel') {
            cancelIdentity = options.executionCancel!.assertCancel(envelope.scope.projectId, envelope.payload.attemptId);
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)),
              result: { attemptId: envelope.payload.attemptId, cancellationRequested: true } });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'execution.pause') {
            // P03-9 / F-001：目标归属/revision CAS/暂停意图/状态/事件/回执同一短事务。
            return submitExecutionPause(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
            );
          }
          if (envelope.operation === 'execution.resume') {
            if (executionResumePrepared === undefined) throw new TypeError('resume 缺少事务外准备结果');
            return executionResume!.submitExecutionResume(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              envelope,
              transaction,
              executionResumePrepared,
            );
          }
          if (envelope.operation === FINALIZATION_RETRY_OPERATION) {
            if (finalizationRetryPrepared === undefined) {
              throw new TypeError('retryFinal 缺少事务外准备结果');
            }
            return finalizationRetry!.submitExecutionRetryFinal(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              envelope,
              transaction,
              finalizationRetryPrepared,
            );
          }
          if (envelope.operation === 'execution.stop.manual') {
            const receipt = submitExecutionStopManual(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
            );
            if (envelope.payload.action === 'retry_probe' && receipt.status === 'completed' &&
                'result' in receipt && executionStopControl !== undefined) {
              const result = receipt.result as Record<string, unknown>;
              if (typeof result.operationId === 'string') {
                manualProbeRequest = {
                  projectId: envelope.scope.projectId,
                  stopOperationId: result.operationId,
                };
              }
            }
            return receipt;
          }
          if (envelope.operation === 'execution.cancel') {
            // P03-9 / F-002：取消意图/持久停止 operation/状态/事件/回执同一短事务。
            const receipt = submitExecutionCancel(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
            );
            // No-process cancellation also needs durable proof. The stop controller
            // ignores confirmed terminal operations and retains uncertain evidence.
            if (receipt.status === 'completed' && 'result' in receipt && executionStopControl !== undefined) {
              const result = receipt.result as Record<string, unknown>;
              if ((result.stopStatus === 'stopping' || result.stopStatus === 'stopped') && typeof result.stopOperationId === 'string') {
                stopRequest = { projectId: envelope.scope.projectId, stopOperationId: result.stopOperationId };
              }
            }
            return receipt;
          }
          if (envelope.operation === 'baseline.preview') {
            // 只读预览：事务外已完成全部 I/O；事务内只持久化 completed 回执。
            if (baselinePreview === undefined) {
              throw new TypeError('基线预览缺少事务外准备结果');
            }
            const receipt = createCompletedReceipt({
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
              resultRef: createResultRef(randomBytes(32)),
              result: baselinePreview,
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'baseline.run') {
            // 授权提交：stale 核对 + 授权/操作/种子/占用/事件/回执同一事务。
            if (baselinePrepared === undefined) {
              throw new TypeError('基线运行缺少事务外准备结果');
            }
            return baselineService!.submitBaselineRun(
              transaction,
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              baselinePrepared,
            );
          }
          if (envelope.operation === 'baseline.cancel') {
            // 取消已在新命令路径完成并确认停止；事务内只重核重放并持久化回执。
            if (baselineCanceled === undefined) {
              throw new TypeError('基线取消缺少事务外执行结果');
            }
            const receipt = createCompletedReceipt({
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
              resultRef: createResultRef(randomBytes(32)),
              result: {
                operationId: baselineCanceled.id,
                status: baselineCanceled.status,
                ...(baselineCanceled.reasonCode !== null
                  ? { reasonCode: baselineCanceled.reasonCode }
                  : {}),
              },
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'phase.create') {
            // P03-1 / F-004：Phase 创建无事务外 I/O；项目把关/业务/事件/回执同一事务。
            return submitPhaseCreate(principal, envelope, digest, transaction, now);
          }
          if (envelope.operation === 'phase.metadata.update' || envelope.operation === 'phase.close'
            || envelope.operation === 'phase.reopen' || envelope.operation === 'phase.archive') {
            return submitPhaseMutation(principal.principalId, envelope, digest, transaction, now);
          }
          if (envelope.operation === 'feature.phase.move') {
            return submitFeaturePhaseMove(principal.principalId, envelope, digest, transaction, now);
          }
          if (envelope.operation === 'feature.dag.update') {
            return submitFeatureDagUpdate(principal.principalId, envelope, digest, transaction, now);
          }
          if (envelope.operation === FEATURE_PLAN_IMPORT_OPERATION) {
            // P03-1 / F-005：计划导入无事务外 I/O（引用仅索引级身份重核）；
            // 归属/CAS/引用/配置重核与 Feature/Task/边/事件/回执同一事务。
            return submitFeaturePlanImport(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
            );
          }
          if (envelope.operation === PLAN_LABELS_UPDATE_OPERATION) {
            // P03-1 / F-007：纯标签 CAS 编辑无事务外 I/O；项目把关/归属/标签 CAS
            // 更新/脱敏事件/回执同一事务。
            return submitPlanLabelsUpdate(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
            );
          }
          if (envelope.operation === FEATURE_PLAN_REVISE_OPERATION) {
            // P03-1 / F-008：实质计划修订无事务外 I/O；项目把关/草稿可编辑性/
            // 活动执行输入保护/聚合 CAS/引用与策略重核/整体替换/脱敏事件/
            // 回执同一事务。
            return submitFeaturePlanRevise(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              refreshedFeaturePlan === undefined ? envelope : { ...envelope, payload: { ...envelope.payload, plan: refreshedFeaturePlan } },
              transaction,
              featurePlanReviseGuards,
            );
          }
          if (envelope.operation === TASK_STRATEGY_UPDATE_OPERATION) {
            // P03-2 / F-001：Task 策略副本 CAS 编辑无事务外 I/O；项目把关/
            // 活动执行输入保护/Task CAS/策略语义与能力兼容重核/副本替换/
            // 脱敏事件/回执同一事务。
            return submitTaskStrategyUpdate(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              {
                capabilityCatalog: capabilityCatalog!,
                ...(taskStrategyEditGuards !== undefined ? { guards: taskStrategyEditGuards } : {}),
              },
            );
          }
          if (envelope.operation === TASK_STRATEGY_REAPPLICATION_OPERATION) {
            return submitTaskStrategyReapplication(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              {
                capabilityCatalog: capabilityCatalog!,
                ...(taskStrategyEditGuards !== undefined ? { guards: taskStrategyEditGuards } : {}),
              },
            );
          }
          if (envelope.operation === TASK_APPROVAL_BLOCK_OPERATION) {
            return submitTaskApprovalBlock({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString() }, envelope, transaction);
          }
          if (envelope.operation === 'task.approval.approve' || envelope.operation === 'task.approval.reject' || envelope.operation === 'task.approval.unblock') {
            return submitTaskApprovalDecision({ principalId: principal.principalId, capabilities: principal.capabilities, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString() }, envelope, transaction);
          }
          if (envelope.operation === TASK_VERIFICATION_CONTINUE_OPERATION) {
            // 现场和证据 I/O 已在事务外完成；此处重核身份、批准与 CAS。
            return submitTaskVerificationContinue({ principalId: principal.principalId, capabilities: principal.capabilities,
              commandId: envelope.commandId, operation: envelope.operation, scope: envelope.scope,
              requestDigest: digest, issuedAt: envelope.issuedAt, completedAt: new Date(now).toISOString() },
              envelope, transaction, taskVerificationContinue!, continuationStopEvidence ?? undefined);
          }
          if (envelope.operation === PLANNING_CANDIDATE_DECIDE_OPERATION) {
            if (planningCandidatePrepared === undefined) {
              throw new TypeError('候选决策缺少事务外候选核验结果');
            }
            return submitPlanningCandidateDecision(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              planningCandidatePrepared,
              now,
            );
          }
          if (envelope.operation === FEATURE_PLAN_DECIDE_OPERATION) {
            // P03-2 / F-002：计划批准/拒绝决策无事务外 I/O（无 Runtime/Git/检查
            // 进程）；项目把关/摘要绑定/空任务/重复决策/聚合 CAS 重核、决策
            // 记录、plan_status 更新、脱敏事件与回执同一短写事务。
            return submitFeaturePlanDecide(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              now,
            );
          }
          if (envelope.operation === EXECUTION_INPUT_PREPARE_OPERATION) {
            // P03-2 / F-006：执行输入准备的事务外 I/O（视图捕获/采集/组装/发布/
            // 正文复验）已在上面完成；本事务内只做身份重核、脱敏事件与回执的
            // 原子提交（外部 I/O 不在写事务内等待）。
            if (executionInputPrepared === undefined) {
              throw new TypeError('执行输入准备缺少事务外准备结果');
            }
            return submitExecutionInputPrepare(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              executionInputPrepared,
              executionInputPrepare!,
            );
          }
          if (envelope.operation === EXECUTION_PREVIEW_OPERATION) {
            // 只读预览：事务外已完成全部 I/O 与身份计算；事务内只持久化
            // completed 回执（零执行实体、零预算变更、零业务事件）。
            if (executionPreviewResult === undefined) {
              throw new TypeError('执行预览缺少事务外准备结果');
            }
            const receipt = createCompletedReceipt({
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
              resultRef: createResultRef(randomBytes(32)),
              result: executionPreviewResult,
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === EXECUTION_START_OPERATION) {
            // P03-3 / F-005：显式执行启动——事务外准备（预览重算/仓库 I/O）已在
            // 上面完成；本事务内重核全部前置条件并原子提交 Batch/Run/初始预算
            // 修订行/脱敏事件与 Work accepted v6 回执（任一失败整组回滚）。
            if (executionStartPrepared === undefined) {
              throw new TypeError('执行启动缺少事务外准备结果');
            }
            return executionStart!.submitExecutionStart(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              envelope,
              transaction,
              executionStartPrepared,
              { schedulerAssembled: executionDispatchSignal !== undefined },
            );
          }
          if (envelope.operation === PLANNING_MIGRATION_CONFIRM_OPERATION) {
            try { transaction.getProject(envelope.scope.projectId); }
            catch (error) { mapProjectLookupError(error, envelope.operation); }
            const payload = envelope.payload as PlanningMigrationConfirmPayload;
            const retired = transaction.retireFailedPlanning({ projectId: envelope.scope.projectId,
              featureId: payload.featureId, contextId: payload.contextId, candidateId: payload.candidateId,
              runId: payload.runId, workspaceRevision: payload.workspaceRevision,
              expectedFeatureRevision: envelope.expectedRevision }, planningRetirementEvidence);
            const result = {
              schemaVersion: 1 as const, migrated: true as const, targetRole: payload.targetRole,
              sourceRole: 'legacy_planner' as const, featureId: payload.featureId, contextId: payload.contextId,
              runId: payload.runId, workspaceId: payload.workspaceId, identities: {
                featureId: payload.featureId, contextId: payload.contextId, candidateId: payload.candidateId,
                runId: payload.runId, workspaceId: payload.workspaceId,
              }, planningRetired: retired.status === 'cancelled', featurePassed: false as const,
              taskPassed: false as const, budgetReset: false as const, runtimeStarted: false as const,
            };
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)), result });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === PLANNING_MIGRATION_PREVIEW_OPERATION) {
            if (planningMigrationPreviewResult === undefined) throw new TypeError('规划迁移预览缺少事务外准备结果');
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)), result: planningMigrationPreviewResult });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === 'planning.retire') {
            try { transaction.getProject(envelope.scope.projectId); }
            catch (error) { mapProjectLookupError(error, envelope.operation); }
            const result = transaction.retireFailedPlanning({ ...envelope.payload,
              projectId: envelope.scope.projectId, expectedFeatureRevision: envelope.expectedRevision },planningRetirementEvidence);
            const run = transaction.getExecutionRun(envelope.scope.projectId, envelope.payload.runId);
            if (run.status === 'paused') {
              transaction.settleExecutionRunOutcome({ projectId: envelope.scope.projectId, batchId: run.batchId,
                runId: run.id, runRevision: run.revision, resultKey: 'planning:' + run.id, outcome: 'failed',
                reason: run.reason ?? 'planning_retired' });
            }
            const receipt = createCompletedReceipt({ principalId: principal.principalId, commandId: envelope.commandId,
              operation: envelope.operation, scope: envelope.scope, requestDigest: digest, issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(), resultRef: createResultRef(randomBytes(32)), result });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === PLANNING_START_OPERATION) {
            // P05-1 / F-003：一次性规划启动——事务外请求/预算校验已完成；本事务
            // 内重核全部前置条件并原子提交单 Feature Batch/purpose=plan Run/
            // planning Task/上下文/初始预算行/派发意图/事件与 accepted v7 回执
            // （任一失败整组回滚）。
            if (planningStartPrepared === undefined) {
              throw new TypeError('规划启动缺少事务外准备结果');
            }
            return planningStart!.submitPlanningStart(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              envelope,
              transaction,
              planningStartPrepared,
              { schedulerAssembled: executionDispatchSignal !== undefined },
            );
          }
          if (envelope.operation === EXECUTION_BUDGET_REVISE_OPERATION) {
            // P03-3 / F-009：批次预算显式修订——无事务外 I/O；项目把关/预算深
            // 校验/CAS/单调判定/原子写入（当前预算+不可变修订行）/脱敏事件与
            // completed 回执同一短写事务（任一失败整组回滚；仅增额不自动
            // 启动或恢复 Run）。
            return submitExecutionBudgetRevise(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: envelope.operation,
                scope: envelope.scope,
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
                completedAt: new Date(now).toISOString(),
              },
              envelope,
              transaction,
              now,
            );
          }
          if (envelope.operation === PROJECT_DELETE_PREVIEW_OPERATION) {
            // P07-3 / F-009：只读预览——事务外已完成清点与摘要计算；事务内只
            // 持久化 completed 回执（零业务状态变更、零事件、零预算）。
            if (projectDeletePreviewResult === undefined) {
              throw new TypeError('删除预览缺少事务外准备结果');
            }
            const receipt = createCompletedReceipt({
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
              resultRef: createResultRef(randomBytes(32)),
              result: projectDeletePreviewResult,
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === WORKSPACE_DISCARD_PREVIEW_OPERATION) {
            // P03-5 / F-011：只读预览——事务外已完成检查与证据发布；事务内只
            // 持久化 completed 回执（零工作区变更、零事件、零预算）。
            if (workspaceDiscardPreviewResult === undefined) {
              throw new TypeError('丢弃预览缺少事务外准备结果');
            }
            const receipt = createCompletedReceipt({
              principalId: principal.principalId,
              commandId: envelope.commandId,
              operation: envelope.operation,
              scope: envelope.scope,
              requestDigest: digest,
              issuedAt: envelope.issuedAt,
              completedAt: new Date(now).toISOString(),
              resultRef: createResultRef(randomBytes(32)),
              result: workspaceDiscardPreviewResult,
            });
            transaction.saveReceipt(receipt);
            return receipt;
          }
          if (envelope.operation === DATA_BACKUP_CREATE_OPERATION) {
            // P07-3 / F-014：备份创建——事务外已完成目标引用/占用预检；事务内
            // 只持久化 accepted 回执（稳定 operationId）。实际导出由 Host 分流
            // 的执行编排在事务提交后运行（重放返回原回执，不重复导出）。
            if (dataBackupCreatePrepared === undefined) {
              throw new TypeError('备份创建缺少事务外准备结果');
            }
            return dataBackup!.submitCreate(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: DATA_BACKUP_CREATE_OPERATION,
                scope: envelope.scope as { kind: 'global' },
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              dataBackupCreatePrepared,
              transaction,
              now,
            );
          }
          if (envelope.operation === DATA_BACKUP_VERIFY_OPERATION) {
            // P07-3 / F-014：备份核验——只读命令；事务外已完成包核验，事务内只
            // 持久化 completed 回执（报告如实携带核验状态，不折算失败）。
            if (dataBackupVerifyPrepared === undefined) {
              throw new TypeError('备份核验缺少事务外准备结果');
            }
            return dataBackup!.submitVerify(
              {
                principalId: principal.principalId,
                commandId: envelope.commandId,
                operation: DATA_BACKUP_VERIFY_OPERATION,
                scope: envelope.scope as { kind: 'global' },
                requestDigest: digest,
                issuedAt: envelope.issuedAt,
              },
              dataBackupVerifyPrepared,
              transaction,
              now,
            );
          }
          if (envelope.operation === 'project.repository.rebind') {
            return submitRepositoryRebind(principal, envelope, digest, transaction, now);
          }
          if (isSettingsEnvelope(envelope)) {
            // 新配置命令必定已在事务外完成能力复检与一致性视图（重放已在上面返回）。
            if (settingsPlan === undefined) throw new TypeError('配置命令缺少事务外写入计划');
            return submitSettingsCommand(principal, envelope, digest, settingsPlan, transaction, now);
          }
          return submitMetadataUpdate(principal, envelope as Extract<ValidatedCommandEnvelope, { operation: 'project.metadata.update' }>, digest, transaction, now);
        });
        // P03-3 / F-005：提交后唤醒——仅写事务成功提交且非重放的新 Work accepted
        // 时经窄端口 best-effort 发信号（事务失败在上方抛出，不会到达这里；
        // 唤醒失败吞掉，持久 queued Run 是权威，不重复创建 Run）。
        if (envelope.operation === EXECUTION_START_OPERATION) {
          signalRunDispatchAfterCommit(
            executionDispatchSignal,
            receipt,
            envelope.payload.featureIds[0] ?? '',
          );
        }
        // P05-1 / F-003：规划启动提交后 best-effort 唤醒（仅新回执；重放不重复
        // 通知；持久 queued Run 仍是权威）。
        if (envelope.operation === PLANNING_START_OPERATION) {
          signalPlanningRunDispatchAfterCommit(
            executionDispatchSignal,
            receipt,
            envelope.payload.request.featureId,
          );
        }
        if ((envelope.operation === 'planning.retire' || envelope.operation === PLANNING_MIGRATION_CONFIRM_OPERATION) && receipt.status==='completed') {
          await options.afterPlanningRetirement?.();
        }
        // P03-9 / F-008：显式 resume 提交后只对新回执发出调度唤醒；approval 缺失
        // 步骤不唤醒调度器，replay 也不重复唤醒。
        if (envelope.operation === 'execution.resume') {
          signalExecutionResumeAfterCommit(executionDispatchSignal, receipt);
        }
        // P03-9 / F-010：新 finalization Run 提交后 best-effort 唤醒调度；replay
        // 不重复通知，持久 queued Run 仍是权威。
        if (envelope.operation === FINALIZATION_RETRY_OPERATION) {
          signalFinalizationRetryAfterCommit(executionDispatchSignal, receipt);
        }
        // Persist the authorization/receipt before touching the Runtime. Replays never
        // resubmit cancellation, even if the HTTP response was lost.
        if (cancelIdentity) void options.executionCancel!.cancel(cancelIdentity).catch(() => undefined);
        if (manualProbeRequest) void executionStopControl!.stop(manualProbeRequest).catch(() => undefined);
        // P03-9 / F-003：停止控制在回执提交后运行；失败不回滚已持久化的取消意图。
        if (stopRequest) void executionStopControl!.stop(stopRequest).catch(() => undefined);
        return receipt;
      } catch (error) {
        // A transport retry can finish its Git preflight after the original
        debugEvent('entry.command.failure', { operation }, 'error', error);
        // request commits. The durable receipt wins over that stale CAS error.
        if (continuationReplay !== undefined) {
          const original = replay(principal, store.findReceipt(principal.principalId, continuationReplay.commandId),
            continuationReplay.digest, operation);
          if (original !== undefined) return original;
        }
        throw mapToPublicError(error, { operation });
      }
    },
  };
}
