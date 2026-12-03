/**
 * F-010 QueryService（application 层）：授权项目/配置查询、一致读视图快照
 * 水位与分页事件读取（docs/phases/p02/p02-2-commands-events-contract.md §4/§7/§8/§9.3）。
 *
 * 不变量：
 * - 只依赖 ports 窄接口（AuthorizedProjectReadStore / ConsistentSnapshotStore /
 *   StateEventReadStore / StateStore 只读子集 / ConfigurationService 查询切片）
 *   与 F-005 纯授权判定；不接触适配器、驱动、HTTP 或 Pi SDK；import 本模块
 *   无副作用，装配时不执行任何 I/O；
 * - 授权在 Core 应用层执行（不经 HTTP 也拒绝）：能力核验先于数据库读取；
 *   不可见项目与不存在项目对调用方统一 forbidden（mapProjectLookupError
 *   折算，不回显 projectId）；全局配置/全局事件独立授权（settings.global.read，
 *   项目能力不蕴含）；项目配置读 = project.read 或 settings.project.read；
 * - 可见范围谓词随端口下推 SQL（先收窄再分页/计数），事件行级可见过滤器
 *   （F-005 createEventVisibilityFilter）作为防御纵深复核：SQL 结果与谓词
 *   不一致是适配器编程错误（TypeError），绝不静默跳过；
 * - 快照内容（项目/绑定/当前配置/有效配置/水位）取自 ConsistentSnapshotStore
 *   的同一 SQLite 一致读视图：水位是该视图内的 MAX(state_events.sequence)，
 *   禁止多次独立读取后随手拼水位；有效配置（含全局来源 revision）由同一
 *   视图记录经 F-009 mergeEffectiveSettings 纯函数合并；
 * - 查询全部只读：不写 state_events、不创建任何行、不解析凭据引用、不执行
 *   脚本、不接受任意文件路径参数；无配置是明确结果（configured:false /
 *   not_found），损坏持久 JSON/未知版本为 corrupt_state，绝不降级成「已配置」；
 * - 事件读取：游标经 F-003 decodeEventCursor 绑定数据根身份与 scope（坏游标
 *   invalid_input(invalid_cursor)，绝不当从零读取；未来游标合法）；事件按
 *   sequence 升序有界分页（默认 100/上限 500），eventId 供客户端去重；持久
 *   行列经 mapStateEvents 白名单映射（损坏/未知类型显式 corrupt_state）；
 * - principal 形状非法属于可信装配编程错误（TypeError），不折算客户端错误；
 *   其余错误经 mapToPublicError 脱敏映射（不回显路径/payload 原文/堆栈）。
 */
import { createHash } from 'node:crypto';
import { validateEntityLabelFilter } from '../ports/entity-label-query.js';
import type { EntityLabelQueryReadStore, EntityLabelCountsResult, EntityLabelSelector, EntityLabelFilter, RunListResult } from '../ports/entity-label-query.js';
import {
  assertTrustedPrincipal,
  authorizeEventSubscription,
  authorizeGlobalSettingsRead,
  authorizeProjectLabelCounts,
  authorizeProjectRead,
  authorizeProjectSettingsRead,
  authorizeProjectsList,
  authorizeSnapshot,
  createEventVisibilityFilter,
  isProjectVisible,
  mapProjectLookupError,
  principalProjectVisibility,
  requireCapability,
  requireProjectVisible,
} from '../ports/authorization.js';
import {
  PublicError,
  WIRE_MESSAGE_SCHEMA_VERSION,
  isUuidV4,
  mapToPublicError,
} from '../ports/commands.js';
import {
  createEventCursorBinding,
  createEventWatermark,
  decodeEventCursor,
  encodeEventCursor,
  mapStateEvents,
  normalizeMaxEventSequence,
  validateEventPageLimit,
  validateEventScope,
} from '../ports/events.js';
import type {
  EventCursorBinding,
  PublicEventScope,
  PublicStateEvent,
} from '../ports/events.js';
import {
  createPlanListCursorBinding,
  decodePlanListCursor,
  deriveFeatureNotExecutableReasons,
  derivePhaseFeatureBlockers,
  encodePlanListCursor,
  PHASE_GRAPH_QUERY_OPERATION,
  PLAN_APPROVAL_QUERY_OPERATION,
  toPublicFeatureRecord,
  toPublicFeatureDependencyEdge,
  toPublicPhaseRecord,
  toPublicPlanApprovalRecord,
  toPublicProjectRecord,
  toPublicRepositoryBindingRecord,
  toPublicSettingsState,
  toPublicTaskDependencyEdge,
  toPublicTaskRecord,
  validatePlanListFilter,
} from '../ports/queries.js';
import type {
  AuthorizedProjectReadStore,
  ConsistentSnapshotStore,
  FeatureApprovalsResult,
  FeatureDetailResult,
  FeatureListResult,
  FeaturePlanValidationSummary,
  PlanListCursorBinding,
  PlanListScope,
  PlanListRequest,
  PlanQueryReadStore,
  ValidatedPlanListFilter,
  ProjectBindingResult,
  ProjectDetailResult,
  ProjectLabelCountsResult,
  ProjectListResult,
  PublicSettingsState,
  PhaseDetailResult,
  PhaseGraphResult,
  PhaseListResult,
  TaskDetailResult,
  TaskListResult,
} from '../ports/queries.js';
import type { StateEventReadStore } from '../ports/events.js';
import { evaluateFeatureDag } from '../ports/feature-dag.js';
import { featureDagEdgeEvidenceKey } from '../ports/feature-dag.js';
import type { FeatureDagEvaluation } from '../ports/feature-dag.js';
import { isStorageError } from '../ports/errors.js';
import type { SettingsScope } from '../ports/settings-schema.js';
import { validateProjectListFilter } from '../ports/state-store.js';
import type { StateStore } from '../ports/state-store.js';
import { validateStableId } from '../ports/validation.js';
import type { ValidationContext } from '../ports/validation.js';
import {
  requirePlainObject,
  rejectUnknownKeys,
} from '../ports/validation.js';
import type { ConfigurationService } from './configuration-service.js';
import type { ExportedSettings } from './configuration-service.js';
import { mergeEffectiveSettings } from './effective-settings.js';
import { queryObjectEffectiveSettings } from './object-effective-settings.js';
import type { EffectiveSettings } from './effective-settings.js';
import { evaluatePlanApprovalValidity } from '../ports/plan-approval-verification.js';
import { resolveCurrentCheckPolicyDigest } from './plan-approval-verification.js';
import { previewTaskStrategyReapplication } from './task-strategy-preview.js';
import type { TaskStrategyReapplicationPreview } from './task-strategy-preview.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';

import type { EventWatermark } from '../ports/events.js';
import {
  EXECUTION_BUDGET_GET_OPERATION,
  EXECUTION_BUDGET_REVISIONS_OPERATION,
  buildExecutionBudgetStatus,
  toPublicBatchBudgetRevisionRecord,
} from '../ports/execution-budget-query.js';
import type {
  BudgetRevisionListResult,
  ExecutionBudgetQueryReadStore,
  ExecutionBudgetStatusResult,
} from '../ports/execution-budget-query.js';
import {
  EXECUTION_ATTEMPT_DIAGNOSTICS_OPERATION,
  EXECUTION_ATTEMPTS_LIST_OPERATION,
  EXECUTION_DISPATCH_LIST_OPERATION,
  EXECUTION_RUN_SCHEDULE_OPERATION,
  decodeExecutionListKey,
  encodeExecutionListKey,
  toPublicAttemptDiagnosticRecord,
  toPublicAttemptRecord,
} from '../ports/execution-schedule-query.js';
import { deriveRunDispatchDisplay } from '../ports/execution-dispatch.js';
import type {
  AttemptDiagnosticsResult,
  AttemptListResult,
  DispatchQueueListResult,
  DispatchQueueViewRow,
  ExecutionScheduleQueryReadStore,
  PublicDispatchQueueRecord,
  DispatchQueueSelector,
  PublicScheduleTaskView,
  RunScheduleEvaluation,
  RunScheduleStatusResult,
} from '../ports/execution-schedule-query.js';
import {
  createWorkspaceListCursorBinding,
  decodeWorkspaceListCursor,
  encodeWorkspaceListCursor,
  toPublicWorkspaceOperationRecord,
  toPublicWorkspaceRecord,
  validateWorkspaceListFilter,
  type WorkspaceDetailResult,
  type WorkspaceListResult,
  type WorkspaceOperationDetailResult,
  type WorkspaceOperationListResult,
  type WorkspaceQueryReadStore,
} from '../ports/workspace-query.js';
import {
  EXECUTION_WORK_SESSION_EVIDENCE_OPERATION,
  EXECUTION_WORK_SESSION_GET_OPERATION,
  EXECUTION_WORK_SESSIONS_LIST_OPERATION,
  WORK_SESSION_EVIDENCE_MAX_READ_BYTES,
  WORK_SESSION_EVIDENCE_MAX_READ_MS,
  WORK_SESSION_SETTLEMENT_MAX_READ_BYTES,
  WORK_SESSION_SETTLEMENT_MAX_READ_MS,
  deriveWorkSessionQueryState,
  isWorkSessionEvidenceLocator,
  toPublicWorkSessionAttempt,
  toPublicWorkSessionEvidenceRef,
  toPublicWorkSessionRecord,
  toPublicWorkSessionResultEvidence,
  toPublicWorkSessionSummary,
  validateWorkSessionListSelector,
  validateWorkSessionResultEvidence,
  type PublicWorkSessionResultEvidence,
  type ResultEvidenceIssue,
  type WorkSessionDetailResult,
  type WorkSessionEvidenceContent,
  type WorkSessionListResult,
  type WorkSessionQueryReadStore,
  type WorkSessionResultEvidence,
} from '../ports/work-session-query.js';
import {
  GIT_OPERATIONS_LIST_OPERATION,
  GIT_OPERATION_GET_OPERATION,
  toPublicGitOperationRecord,
  validateGitOperationListSelector,
  type GitOperationDetailResult,
  type GitOperationListResult,
  type GitOperationQueryReadStore,
} from '../ports/git-operation-query.js';
import { buildFeatureExecutionReport, type FeatureExecutionReport } from './feature-execution-report.js';
import { FEATURE_REPORT_GET_OPERATION, type FeatureExecutionReportReadStore, type FeatureReportResultEvidence } from '../ports/feature-execution-report.js';
import {
  FEATURE_DELIVERY_GET_OPERATION,
  buildFeatureDeliveryDetailResult,
  type FeatureDeliveryDetailResult,
  type FeatureDeliveryQueryReadStore,
} from '../ports/feature-delivery-query.js';
import {
  EXECUTION_BATCH_DELIVERY_GET_OPERATION,
  buildBatchDeliveryResult,
  type BatchDeliveryQueryReadStore,
  type PublicBatchDeliveryResult,
} from '../ports/batch-delivery-query.js';
import {
  EXECUTION_RESULT_DIAGNOSTICS_LIST_OPERATION,
  RESULT_DIAGNOSTICS_INPUT_KEYS,
  resultDiagnosticsParentId,
  validateResultDiagnosticsSelector,
  type ResultDiagnosticsListResult,
  type ResultDiagnosticsQueryReadStore,
} from '../ports/result-diagnostics-query.js';
import { buildResultDiagnosticRecord, buildResultPageUsage } from './result-diagnostics.js';
import type { BuiltResultDiagnostic, ResultEvidenceResolution } from './result-diagnostics.js';
import type { PublicResultDiagnosticRecord } from '../ports/result-diagnostics-query.js';
import {
  NOTIFICATIONS_GET_OPERATION,
  NOTIFICATIONS_LIST_OPERATION,
  NOTIFICATION_LIST_INPUT_KEYS,
  toPublicNotificationDeliveryRecord,
  validateNotificationListSelector,
  type NotificationDeliveryDetailResult,
  type NotificationDeliveryListResult,
  type NotificationQueryReadStore,
} from '../ports/notification-query.js';

import {
  INTEGRATION_PLAN_GET_OPERATION,
  buildIntegrationPlanQueryResult,
  type IntegrationPlanQueryResult,
  type IntegrationPlanQueryReadStore,
} from '../ports/integration-plan-query.js';
import type { DeliveryDisplayContextReadStore } from '../ports/delivery-display-context.js';
import { gitAgentRepairCommitOperationId } from './git-agent-candidate-finalization.js';
import {
  GIT_REPAIRS_LIST_OPERATION,
  GIT_REPAIR_GET_OPERATION,
  toPublicGitAgentRepairRecord,
  type GitAgentRepairDetailResult,
  type GitAgentRepairListResult,
  type GitAgentRepairQueryReadStore,
} from '../ports/git-agent-repair-query.js';

import {
  EXECUTION_BATCH_CONTROL_GET_OPERATION,
  EXECUTION_RUN_CONTROL_GET_OPERATION,
  EXECUTION_RUN_RECOVERY_GET_OPERATION,
  EXECUTION_RESOURCE_LIST_OPERATION,
  buildBatchControlDetailResult,
  buildRunControlDetailResult,
  buildRunRecoveryDetailResult,
  toPublicExecutionResourceRecord,
  type BatchControlDetailResult,
  type ExecutionControlQueryReadStore,
  type RunControlDetailResult,
  type RunRecoveryDetailResult,
  type ResourceListResult,
} from '../ports/execution-control-query.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { ArtifactRecord } from '../ports/artifact-store.js';
import { createArtifactVerifier, isArtifactVerifyError } from './artifact-verify.js';
import { WORK_RECORDING_LIST_OPERATION, WORK_RECORDING_BODY_OPERATION, validateWorkRecordingTarget,
  publicWorkRecordingRow, publicWorkRecordingRef } from '../ports/work-recording-query.js';
import type { WorkRecordingPage, WorkRecordingBody, WorkRecordingRecordType } from '../ports/work-recording-query.js';
import type { AttemptRecord } from '../ports/attempt-store.js';
import { evaluateTaskDag } from './task-dag.js';
import {
  TASK_APPROVAL_ITEMS_LIST_OPERATION,
  TASK_REWORK_CHAIN_LIST_OPERATION,
  TASK_VERIFICATION_GET_OPERATION,
  buildReworkAttemptTotals,
  buildReworkCodeEligibility,
  deriveTaskMachineConclusion,
  toPublicReworkAttemptRecord,
  toPublicReworkRunView,
  toPublicTaskApprovalItemRecord,
  toPublicTaskEvidenceState,
  toPublicVerificationBatchRecord,
} from '../ports/task-evidence-query.js';
import type {
  PublicReworkSuccessorView,
  TaskApprovalItemListResult,
  TaskEvidenceQueryReadStore,
  TaskReworkChainListResult,
  TaskVerificationDetailResult,
} from '../ports/task-evidence-query.js';

/** 分页事件读取结果（Core 内部面；F-012 SSE 补读复用）。 */
export interface StateEventPage {
  readonly scope: PublicEventScope;
  readonly events: readonly PublicStateEvent[];
  /** 本页用满 limit 时为最后一事件之后的不透明续读游标；否则 null（页末明确）。 */
  readonly nextCursor: string | null;
  readonly limit: number;
}

/** F-012 SSE 建连恢复位置（§9.4）：授权后经游标或 Last-Event-ID 解析。 */
export interface EventResumePosition {
  readonly scope: PublicEventScope;
  /** 排他下界：从 sequence > afterSequence 的已提交事件开始补读。 */
  readonly afterSequence: number;
  /** 同一位置的不透明续读游标（绑定数据根与 scope，供客户端落盘恢复）。 */
  readonly resumeCursor: string;
}

/** F-012 SSE 轮询补读批次（Host 可信传输面自持位置，不来自客户端字段）。 */
export interface StateEventBatch {
  readonly scope: PublicEventScope;
  readonly events: readonly PublicStateEvent[];
  /** 本批最后一事件的 sequence；空批等于请求的 afterSequence（位置不后退）。 */
  readonly lastSequence: number;
  readonly limit: number;
}

interface SnapshotBase {
  readonly schemaVersion: typeof WIRE_MESSAGE_SCHEMA_VERSION;
  readonly watermark: EventWatermark;
  /** 快照装配时刻（ISO UTC；注入时钟）。 */
  readonly readAt: string;
}

/** §8 项目快照：项目 + 绑定（无则 null）+ 项目当前配置（无则 null）+ 有效配置 + 水位。 */
export interface ProjectSnapshotResult extends SnapshotBase {
  readonly scope: { readonly kind: 'project'; readonly projectId: string };
  readonly project: ReturnType<typeof toPublicProjectRecord>;
  readonly binding: ReturnType<typeof toPublicRepositoryBindingRecord> | null;
  readonly settings: PublicSettingsState | null;
  readonly effective: EffectiveSettings;
}

/** §8 全局快照：全局当前配置（无则 null）+ 水位。 */
export interface GlobalSnapshotResult extends SnapshotBase {
  readonly scope: { readonly kind: 'global' };
  readonly settings: PublicSettingsState | null;
}

export type SnapshotResult = ProjectSnapshotResult | GlobalSnapshotResult;

/**
 * 授权查询服务：项目/绑定/配置/快照/事件。principal 由可信装配显式传入
 * （生产固定 local-owner；受限主体仅测试装配），本服务绝不从请求数据取身份。
 */
export interface QueryService {
  readonly batchDeliveryAvailable?: boolean;
  /** projects.list：project.read + 可见谓词下推 + P01 标签/分页规则。 */
  listProjects(principal: unknown, filter?: unknown): Promise<ProjectListResult>;
  /** projects.labelCounts：与列表同一可见范围的项目层标签去重计数。 */
  countProjectLabels(principal: unknown): Promise<ProjectLabelCountsResult>;
  /** projects.get：项目 + 绑定一次授权组装（无绑定 binding:null）。 */
  getProject(principal: unknown, projectId: unknown): Promise<ProjectDetailResult>;
  /** projects.binding.get：无绑定 not_found（entityType repository_binding）。 */
  getRepositoryBinding(principal: unknown, projectId: unknown): Promise<ProjectBindingResult>;
  /** settings.global.get：settings.global.read 独立授权；缺失 not_found。 */
  getGlobalSettings(principal: unknown): Promise<PublicSettingsState>;
  /** settings.project.get：project.read 或 settings.project.read + 目标可见。 */
  getProjectSettings(principal: unknown, projectId: unknown): Promise<PublicSettingsState>;
  /** settings.project.effective：P01 有效配置合并与逐项来源；configured:false 明确未配置。 */
  getEffectiveSettings(principal: unknown, projectId: unknown, selector?: unknown): Promise<EffectiveSettings>;
  /** settings.global.export：P01 脱敏导出（引用原样、不解析）。 */
  exportGlobalSettings(principal: unknown): Promise<ExportedSettings>;
  /** settings.project.export：同上，项目 scope。 */
  exportProjectSettings(principal: unknown, projectId: unknown): Promise<ExportedSettings>;
  /** snapshot.get：同一 SQLite 一致读视图 + 事件水位（游标绑定数据根与 scope）。 */
  getSnapshot(principal: unknown, scope: unknown): Promise<SnapshotResult>;
  /**
   * 事件分页读取（F-012 SSE 补读复用）：events.read + 范围读能力授权；
   * 游标必填（缺失 cursor_required），非法/跨根/跨 scope 一律 invalid_cursor。
   */
  listEvents(principal: unknown, input: unknown): Promise<StateEventPage>;
  /**
   * F-012 SSE 建连恢复解析（§9.4）：events.read + 范围读能力授权先于任何
   * 读取；恢复位置按契约优先级 Last-Event-ID → cursor；两者皆缺
   * cursor_required；Last-Event-ID 在当前 scope 内解析不到（不存在或属于
   * 其他 scope，不区分）→ invalid_input(unknown_event_id)；非法游标
   * invalid_cursor，绝不当从零读取；未来游标合法（等待是订阅方策略）。
   */
  resolveEventResume(principal: unknown, input: unknown): Promise<EventResumePosition>;
  /**
   * F-012 SSE 轮询补读：Host 可信传输面自持的排他下界（绝非客户端字段）+
   * 有界分页；每次调用重新核验当前授权（能力/可见性撤销即拒绝）。
   */
  readEventBatch(principal: unknown, input: unknown): Promise<StateEventBatch>;
  /**
   * F-006 phases.get：按 Phase ID 查询（真实父级 projectId、标题/描述/标签/
   * revision）；能力 + 可见性先行，不可见与不存在统一 not_found。
   */
  getPhase(principal: unknown, phaseId: unknown): Promise<PhaseDetailResult>;
  /** F-006：Phase Feature DAG 一致读投影，图游标绑定项目、Phase 和数据根。 */
  getPhaseGraph(principal: unknown, input: unknown): Promise<PhaseGraphResult>;
  /**
   * F-006 features.get：Feature 详情（真实父级、planDigest/planStatus/不可执行
   * 原因）与完整同 Feature Task DAG（节点 + 依赖边）；内容取自同一一致读视图，
   * 不虚构 Run/Attempt 结果。
   */
  getFeature(principal: unknown, featureId: unknown): Promise<FeatureDetailResult>;
  /**
   * P03-2 / F-002 features.approvals：Feature 计划审批决策查询（当前决定 vs
   * 历史决定按 planDigest 绑定区分；feature.planStatus 为权威审批状态，拒绝
   * 后绝非 approved）。能力位复用 project.read；Host 传输接线属 F-007。
   */
  getFeatureApprovals(principal: unknown, featureId: unknown): Promise<FeatureApprovalsResult>;
  /** F-006 tasks.get：Task 详情（真实父级、验收/需求引用/策略副本及来源）。 */
  getTask(principal: unknown, taskId: unknown): Promise<TaskDetailResult>;
  /** P06-6 task.strategy.reapply.preview：默认策略重应用的授权只读预览。 */
  previewTaskStrategyReapplication(principal: unknown, input: unknown): Promise<TaskStrategyReapplicationPreview>;
  /**
   * P03-3 / F-010 execution.budget.get：执行预算只读查询（一致读视图：固定
   * 单 Feature 范围、Batch/Run 身份、各层上限、已用/剩余、绝对 deadline、
   * 无进展次数与阻塞原因）；能力位 project.read；跨项目/不存在目标统一
   * not_found（不泄漏存在性）；查询零写入、零事件、零唤醒。
   */
  getExecutionBudgetStatus(principal: unknown, input: unknown): Promise<ExecutionBudgetStatusResult>;
  /**
   * P03-3 / F-010 execution.budget.revisions：预算修订历史（复用计划分页的
   * 有界 limit/受控游标规则；游标绑定数据根 + 项目 + Batch，跨批次/跨项目
   * 重放 invalid_cursor；非法分页与跨项目目标拒绝且不泄漏存在性）。
   */
  listBatchBudgetRevisions(principal: unknown, input: unknown): Promise<BudgetRevisionListResult>;
  /**
   * P03-4 / F-007 execution.run.schedule：Run 调度原因与 Task 派生就绪视图
   * （同一 evaluateTaskDag 就绪规则从一致读视图派生；逐任务 blocked 原因、
   * 稳定候选顺序、最近 Attempt executionStage 与占用 held/quarantined 审计）。
   * 能力位 project.read；跨项目/不存在目标统一 not_found；查询零写入、
   * 零事件、零续租；ready/blocked 不落库为第二套可写 Task 状态。
   */
  getRunScheduleStatus(principal: unknown, input: unknown): Promise<RunScheduleStatusResult>;
  /**
   * P03-4 / F-007 execution.attempts.list：Task 的 Attempt 审计分页（关联
   * 身份/围栏身份/executionStage/已知退出与耗时原样保留，未知为 null；
   * 不含 inputSnapshot 正文；复用计划分页的有界 limit/受控游标规则，
   * 游标绑定数据根 + 项目 + Task，跨项目/跨 Task 重放 invalid_cursor）。
   */
  listExecutionAttempts(principal: unknown, input: unknown): Promise<AttemptListResult>;
  /**
   * P03-4 / F-007 execution.attempt.diagnostics：Attempt 迟到/越权通知诊断
   * 审计分页（只含同项目 Attempt 链接、摘要、固定原因与时间；复用同一
   * 分页/游标规范，游标绑定数据根 + 项目 + Attempt）。
   */
  listAttemptDiagnostics(principal: unknown, input: unknown): Promise<AttemptDiagnosticsResult>;
  /**
   * P04-9 / F-008 execution.dispatch.list：项目派发队列与执行槽位只读投影
   * （待派发/已认领/执行中/等待槽位/暂停/取消终态/恢复隔离等展示状态由
   * Run + 认领 + 槽位 + 活动 Attempt 派生，不落库；稳定键集分页；槽位摘要
   * 跨项目只给计数；查询零写入、零续租、零唤醒）。
   */
  listExecutionDispatchQueue(
    principal: unknown,
    input: unknown,
  ): Promise<DispatchQueueListResult>;
  /** P05-5 execution.resources.list：项目内 Feature 资源租约只读投影。 */
  listExecutionResources(principal: unknown, input: unknown): Promise<ResourceListResult>;
  /** P06-6：项目内持久 Run 元数据列表（标签、稳定身份和父级过滤）。 */
  listRuns(principal: unknown, input: unknown): Promise<RunListResult>;
  /** P06-6：指定实体层的可见标签计数；复用对应列表筛选语义。 */
  getLabelCounts(principal: unknown, input: unknown): Promise<EntityLabelCountsResult>;
  /** F-006 phases.list：项目内 Phase 层级列表（稳定排序、有限分页、受控游标）。 */
  listPhases(principal: unknown, input: unknown): Promise<PhaseListResult>;
  /** F-006 features.list：Phase 内 Feature 层级列表（游标绑定项目 + 父级）。 */
  listFeatures(principal: unknown, input: unknown): Promise<FeatureListResult>;
  /** F-006 tasks.list：Feature 内 Task 层级列表（游标绑定项目 + 父级）。 */
  listTasks(principal: unknown, input: unknown): Promise<TaskListResult>;
  /**
   * P03-5 / F-011 workspaces.list：项目（可选 Feature 过滤）工作区列表，
   * 稳定 id 排序、有界分页、wscur_v1_ 游标绑定数据根 + 项目 + Feature。
   */
  listWorkspaces(principal: unknown, input: unknown): Promise<WorkspaceListResult>;
  /** P03-5 / F-011 workspaces.get：按 Feature 的工作区详情（含准备/最新 operation）。 */
  getWorkspace(principal: unknown, input: unknown): Promise<WorkspaceDetailResult>;
  /** P03-5 / F-011 workspace.operations.list：项目（可选 Feature 过滤）操作审计分页。 */
  listWorkspaceOperations(principal: unknown, input: unknown): Promise<WorkspaceOperationListResult>;
  /** P03-5 / F-011 workspace.operations.get：按 operationId 的操作详情（含回执引用）。 */
  getWorkspaceOperation(principal: unknown, input: unknown): Promise<WorkspaceOperationDetailResult>;
  /** P04-5 public Work indexes; each bounded page uses one consistent read view. */
  listWorkRecording(principal: unknown, input: unknown): Promise<WorkRecordingPage>;
  /** Exact recording membership followed by bounded Artifact integrity verification. */
  readWorkRecordingBody(principal: unknown, input: unknown): Promise<WorkRecordingBody>;
  /**
   * P03-6 / F-011 execution.sessions.list：按 Run 或 Task 的顶层 Work Session
   * 分页（kind='work'，Chat 不混入；实际 runtime/executionStage/最后活动/结果
   * 引用/停止时间来自持久一致读视图；复用计划分页的有界 limit/受控游标规则，
   * 游标绑定数据根 + 项目 + 父级，跨项目/跨父级重放 invalid_cursor）。
   */
  listWorkSessions(principal: unknown, input: unknown): Promise<WorkSessionListResult>;
  /**
   * P03-6 / F-011 execution.session.get：按 Attempt 的 Session 详情（Session
   * 记录、executionStage、输入身份、最后活动、占用及证据引用索引 + 经完整性
   * 核验的结果证据投影；usage.basis 原样保留——synthetic 显式标记；执行完成
   * 等待验证与执行不确定分别展示；启动前拒绝场景 Session 为 null）。
   */
  getWorkSession(principal: unknown, input: unknown): Promise<WorkSessionDetailResult>;
  /**
   * P03-6 / F-011 execution.session.evidence.get：Session/Attempt 受控 locator
   * 前缀内 ready 诊断制品的授权正文读取（复用既有 ArtifactVerifier 的
   * hash/size 核验与错误映射；未知/跨项目/非成员/非 ready 统一 not_found
   * 防枚举；绝不接受任意文件路径；查询零写入、零续租）。
   */
  readWorkSessionEvidence(principal: unknown, input: unknown): Promise<WorkSessionEvidenceContent>;
  /**
   * P03-7 / F-013 execution.task.verification.get：Task 当前机器结论 +
   * 有界 VerificationBatch/CheckResult（选择/回退理由、代码身份、输出
   * Artifact/tail 引用）；机器 passed 不展示为有效 Task passed。
   */
  getTaskVerification(principal: unknown, input: unknown): Promise<TaskVerificationDetailResult>;
  /**
   * P03-7 / F-013 execution.task.approvals.list：独立人审事项分页（事项、
   * 责任主体、绑定摘要与决定；与机器证据分开，不混为一谈）。
   */
  listTaskApprovalItems(principal: unknown, input: unknown): Promise<TaskApprovalItemListResult>;
  /**
   * P03-7 / F-013 execution.task.rework-chain.list：有限返工链分页（历次
   * Attempt 与失败引用、代码资格已用/剩余、总预算阻止原因、Run 暂停原因与
   * 后继 blocked 原因；未知退出/耗时保持 null）。
   */
  listTaskReworkChain(principal: unknown, input: unknown): Promise<TaskReworkChainListResult>;
  /**
   * P03-8 / F-009 git.operations.list：同项目 Feature 或 Run 的 Git 意图/实际
   * 提交/操作回执分页（父级二选一；稳定 id 排序、有界分页、plcur_v1_ 游标
   * 绑定数据根 + 项目 + 父级，跨父级/跨项目重放 invalid_cursor）。
   */
  listGitOperations(principal: unknown, input: unknown): Promise<GitOperationListResult>;
  /**
   * P03-8 / F-009 git.operations.get：按 operationId 的完整意图 + 实际事实 +
   * 回执投影；跨项目/不存在统一 not_found；待核对/回执缺失不显示为成功。
   */
  getGitOperation(principal: unknown, input: unknown): Promise<GitOperationDetailResult>;
  /** P03-10 / F-004 features.report.get: complete cross-Run history with
   * independent delivery axes, verified evidence, unknown measurements and
   * snapshot identity. Requires project.read; never changes persistent facts. */
  getFeatureReport(principal: unknown, input: unknown): Promise<FeatureExecutionReport>;
  /**
   * P03-8 / F-010 features.delivery.get：Feature 分轴结果查询——全部必需
   * Task 当前有效结果与历史引用、独立 Feature VerificationBatch 及逐检查
   * 状态、最终审批/阻塞、Git operation 与 deliveryStatus；completed 不掩盖
   * 缺失证据或其他轴失败；五类关键场景为可区分结构化 outcome（失败阶段
   * 使用 executionStage，附身份/原因码/显式下一步，不暗示自动重跑编码）。
   * 能力位 project.read；跨项目/不存在统一 not_found；结果从持久一致读
   * 视图重建，查询零写入、零事件，重复读取不增加计数。
   */
  getFeatureDelivery(principal: unknown, input: unknown): Promise<FeatureDeliveryDetailResult>;
  /** P05-9 / F-001 fixed Batch delivery aggregation; read-only and bounded. */
  getBatchDelivery(principal: unknown, input: unknown): Promise<PublicBatchDeliveryResult>;
  /** P07-4 / F-001：按 Batch/Run/Attempt/Work Session 定位的结果诊断分页查询。 */
  listResultDiagnostics(principal: unknown, input: unknown): Promise<ResultDiagnosticsListResult>;
  /**
   * P07-4 / F-009 notifications.list：项目范围本地通知分页查询——实体
   * （Task/Run/Feature 至多一）/状态筛选、键集分页（游标绑定项目与筛选
   * 范围）；发送状态区分等待/发送中/待重试/已送达/停止重试。能力位
   * project.read；查询零写入、零认领、零重试，重复读取不增加计数。
   */
  listNotifications(principal: unknown, input: unknown): Promise<NotificationDeliveryListResult>;
  /**
   * P07-4 / F-009 notifications.get：按稳定 deliveryId 查询通知详情与
   * 本地执行审计（结果链 attempt 升序）。跨项目/不存在统一 not_found；
   * 摘要/回执/原因不泄漏凭据或数据根；查询零写入。
   */
  getNotificationDelivery(principal: unknown, input: unknown): Promise<NotificationDeliveryDetailResult>;
  /** P05-8 / F-006 GitAgent 修复授权/Attempt 只读投影。 */
  listGitAgentRepairs(principal: unknown, input: unknown): Promise<GitAgentRepairListResult>;
  getGitAgentRepair(principal: unknown, input: unknown): Promise<GitAgentRepairDetailResult>;
  /** P05-6 / F-005 integration plan fixed-input/status query; read-only and bounded. */
  getIntegrationPlan(principal: unknown, input: unknown): Promise<IntegrationPlanQueryResult>;
  /**
   * P03-9 / F-013 execution.run.control.get：Run 控制进度查询——持久状态与
   * 原因（pausing/cancelling/paused/interrupted 原样）、父 Batch 简报、关联
   * Attempt（未知退出/耗时/用量保持 null）、停止 operation 与停止/隔离证据
   * 引用、从持久事实派生的显式后续动作；不以日志推断完成。能力位
   * project.read；跨项目/不存在统一 not_found；查询零写入、零事件，重复
   * 读取不增加计数。
   */
  getRunControl(principal: unknown, input: unknown): Promise<RunControlDetailResult>;
  /**
   * P03-9 / F-013 execution.batch.control.get：Batch 控制进度查询（子 Run/
   * Attempt 有界扫描；runs/attempts 超限置 truncated；其余语义与
   * execution.run.control.get 相同）。
   */
  getBatchControl(principal: unknown, input: unknown): Promise<BatchControlDetailResult>;
  /**
   * P03-9 / F-013 execution.run.recovery.get：恢复与 retryFinal 诊断查询——
   * finalization-only Run 的受限 scope（来源/缺失步骤/零编码承诺）、Attempt
   * F-007 续接记录（请求模式 vs 实际决策、来源 Attempt/Session 引用）、父
   * Batch 累计预算与计数（用量未知恒 null），以及复用 P03-8 F-010 公共形状
   * 的 Task/最终检查/审批/提交分轴事实。能力位 project.read；跨项目/不存在
   * 统一 not_found；查询零写入、零事件，重复读取不增加计数。
   */
  getRunRecovery(principal: unknown, input: unknown): Promise<RunRecoveryDetailResult>;
}

export interface QueryServiceOptions {
  readonly executionPreflight?: import('../ports/execution-preflight.js').ExecutionPreflight;
  /** P06-6：四层标签计数与持久 Run 列表；未装配时拒绝新查询。 */
  readonly labelReads?: EntityLabelQueryReadStore;
  /** F-010 可见谓词下推的项目列表/计数窄读取端口。 */
  readonly projectReads: AuthorizedProjectReadStore;
  /** F-010 §8 一致读视图窄端口。 */
  readonly snapshots: ConsistentSnapshotStore;
  /** F-010 持久事件分页读取窄端口。 */
  readonly eventReads: StateEventReadStore;
  /** P01 StateStore 只读子集（项目/绑定详情读取）。 */
  readonly stateStore: Pick<StateStore, 'getProject' | 'getRepositoryBinding'>;
  /** P01 配置服务查询切片（当前值/有效配置/脱敏导出）。 */
  readonly configurationService: Pick<
    ConfigurationService,
    'getCurrentSettings' | 'getEffectiveSettings' | 'exportSettings'
  >;
  /** P03-1 / F-006 计划层级列表/详情一致读取窄端口。 */
  readonly planReads: PlanQueryReadStore & import('../ports/task-strategy-preview.js').TaskStrategyReapplicationReadStore;
  /** P03-3 / F-010 执行预算查询一致读取窄端口（只读）。 */
  readonly executionBudgetReads: ExecutionBudgetQueryReadStore;
  /** P03-4 / F-007 Run 调度/Attempt/占用审计查询一致读取窄端口（只读）。 */
  readonly scheduleReads: ExecutionScheduleQueryReadStore;
  /** P03-5 / F-011 工作区状态查询一致读取窄端口（只读；脱敏投影在端口层）。 */
  readonly workspaceReads: WorkspaceQueryReadStore;
  /** P03-6 / F-011 Work Session/证据查询一致读取窄端口（只读）。 */
  readonly workSessionReads: WorkSessionQueryReadStore;
  /** P03-7 / F-013 Task 证据/人审/返工链一致读取窄端口（只读）。 */
  readonly taskEvidenceReads: TaskEvidenceQueryReadStore;
  /** P03-8 / F-009 Git 操作查询一致读取窄端口（只读）。 */
  readonly gitOperationReads: GitOperationQueryReadStore;
  /** P03-10 / F-004 complete report read port; optional for older assemblies. */
  readonly featureReportReads?: FeatureExecutionReportReadStore;
  /** P03-8 / F-010 Feature 分轴结果查询一致读取窄端口（只读）。 */
  readonly featureDeliveryReads: FeatureDeliveryQueryReadStore;
  /** P05-9 / F-001 Batch 收尾聚合查询一致读取窄端口（只读）。 */
  readonly batchDeliveryReads?: BatchDeliveryQueryReadStore;
  /** P07-4 / F-001 结果诊断分页一致读取窄端口（只读）。 */
  readonly resultDiagnosticsReads?: ResultDiagnosticsQueryReadStore;
  /** P07-4 / F-009 通知与 delivery 发送状态一致读取窄端口（只读）。 */
  readonly notificationReads?: NotificationQueryReadStore;
  /** P05-8 / F-006 GitAgent 修复一致读投影（只读）。 */
  readonly gitAgentRepairReads?: GitAgentRepairQueryReadStore;
  /** P05-6 / F-005 集成计划一致读投影（只读，不执行 Git/Runtime）。 */
  readonly integrationPlanReads?: IntegrationPlanQueryReadStore;
  /**
   * F-013（P08 DAG）：交付展示上下文只读端口（稳定层级编码/名称/branchName）。
   * 未装配时 git.operations/git.repairs/integration.plan 查询不带展示字段，
   * 既有身份/状态/证据字段不受影响（明确缺省，不虚构编码）。
   */
  readonly deliveryDisplayReads?: DeliveryDisplayContextReadStore;
  /** P03-9 / F-013 Run/Batch 控制进度与恢复诊断一致读取窄端口（只读）。 */
  readonly executionControlReads: ExecutionControlQueryReadStore;
  /** P03-6 / F-011 证据制品索引（正文经完整性核验读取；只读用法）。 */
  readonly artifacts: ArtifactStore;
  /** P03-6 / F-011 证据制品文件（只读用法；不推导任意路径）。 */
  readonly artifactFiles: ArtifactFileStore;
  /** 数据根身份（64hex；可信装配由 realpath 数据根派生，绝不来自请求数据）。 */
  readonly dataRootIdentity: string;
  readonly capabilityCatalog?: RuntimeCapabilityCatalog;
  /** UTC 毫秒时钟（默认 Date.now）；测试注入以获得确定性 readAt。 */
  readonly nowUtcMs?: () => number;
}

const PROJECTS_LIST_OPERATION = 'projects.list';
const PROJECTS_LABEL_COUNTS_OPERATION = 'projects.labelCounts';
const PROJECTS_GET_OPERATION = 'projects.get';
const PROJECTS_BINDING_GET_OPERATION = 'projects.binding.get';
const SETTINGS_GLOBAL_GET_OPERATION = 'settings.global.get';
const SETTINGS_PROJECT_GET_OPERATION = 'settings.project.get';
const SETTINGS_PROJECT_EFFECTIVE_OPERATION = 'settings.project.effective';
const SETTINGS_GLOBAL_EXPORT_OPERATION = 'settings.global.export';
const SETTINGS_PROJECT_EXPORT_OPERATION = 'settings.project.export';
const SNAPSHOT_GET_OPERATION = 'snapshot.get';
const EVENTS_SUBSCRIBE_OPERATION_NAME = 'events.subscribe';
// P03-1 / F-006 计划查询操作身份（与 ports/queries.ts PLAN_QUERY_OPERATIONS 同源）。
const PHASES_LIST_OPERATION = 'phases.list';
const PHASES_GET_OPERATION = 'phases.get';
const PHASES_GRAPH_GET_OPERATION = PHASE_GRAPH_QUERY_OPERATION;
const FEATURES_LIST_OPERATION = 'features.list';
const FEATURES_GET_OPERATION = 'features.get';
const TASKS_LIST_OPERATION = 'tasks.list';
const TASKS_GET_OPERATION = 'tasks.get';

/**
 * F-006 计划实体「不可见/不存在」统一 not_found（与 receipts.get 同一纪律：
 * 不区分存在性，不回显归属或实体身份）；能力缺失仍先行 forbidden。
 */
function planEntityNotFound(
  operation: string,
  entityType: 'phase' | 'feature' | 'task',
): never {
  throw new PublicError('not_found', operation, '计划实体不存在或不可见', {
    details: { reason: 'plan_entity_not_found', entityType },
  });
}

/**
 * P03-3 / F-010 执行域目标「不可见/不存在/跨项目」统一 not_found（同一错误
 * 形状，不区分存在性，不回显归属或实体身份）；能力缺失仍先行 forbidden。
 */
function executionEntityNotFound(operation: string): never {
  throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
    details: { reason: 'execution_entity_not_found', entityType: 'execution_batch' },
  });
}

/**
 * P03-4 / F-007 调度/审计目标「不可见/不存在/跨项目」统一 not_found（与
 * executionEntityNotFound 同一形状纪律：不区分存在性，不回显归属或实体
 * 身份，逐字段一致）；能力缺失仍先行 forbidden。
 */
function executionScheduleTargetNotFound(
  operation: string,
  entityType: 'run' | 'task' | 'attempt',
): never {
  throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
    details: { reason: 'execution_entity_not_found', entityType },
  });
}

/**
 * P04-9 / F-008 派发投影：Attempt → 公开摘要（未知时间/退出保持 null）。
 */
function dispatchAttemptView(attempt: AttemptRecord | null) {
  if (attempt === null) return null;
  return {
    id: attempt.id,
    taskId: attempt.taskId,
    number: attempt.number,
    status: attempt.status,
    executionStage: attempt.executionStage,
    ownerId: attempt.owner,
    executionVersion: attempt.executionVersion,
    startedAt:
      attempt.startedAtUtcMs === null ? null : new Date(attempt.startedAtUtcMs).toISOString(),
    endedAt: attempt.endedAtUtcMs === null ? null : new Date(attempt.endedAtUtcMs).toISOString(),
    exitCode: attempt.exitCode,
    durationMs: attempt.durationMs,
  };
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/**
 * P03-6 / F-011 Session/证据目标「不可见/不存在/跨项目/非成员」统一
 * not_found（同一形状纪律：不区分存在性，不回显归属或实体身份，逐字段
 * 一致；防枚举）；能力缺失仍先行 forbidden。
 */
function workSessionTargetNotFound(
  operation: string,
  entityType: 'session' | 'attempt' | 'artifact',
): never {
  throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
    details: { reason: 'execution_entity_not_found', entityType },
  });
}

/**
 * P03-5 / F-011 工作区目标「不可见/不存在/跨项目」统一 not_found（同一形状
 * 纪律：不区分存在性，不回显归属或实体身份，逐字段一致）；能力缺失仍先行
 * forbidden。
 */
function workspaceTargetNotFound(
  operation: string,
  entityType: 'workspace' | 'workspace_operation',
): never {
  throw new PublicError('not_found', operation, '工作区实体不存在或不可见', {
    details: { reason: 'workspace_entity_not_found', entityType },
  });
}

/**
 * P03-8 / F-009 Git 操作查询目标「不可见/不存在/跨项目」统一 not_found（同一
 * 形状纪律：不区分存在性，不回显归属或实体身份，逐字段一致）；能力缺失仍
 * 先行 forbidden。
 */
function gitOperationTargetNotFound(
  operation: string,
  entityType: 'feature' | 'run' | 'git_operation',
): never {
  throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
    details: { reason: 'execution_entity_not_found', entityType },
  });
}

/**
 * P03-8 / F-010 Feature 分轴查询目标「不可见/不存在/跨项目」统一 not_found
 *（同一形状纪律：不区分存在性，不回显归属或实体身份）；能力缺失仍先行
 * forbidden。
 */
function featureDeliveryTargetNotFound(operation: string): never {
  throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
    details: { reason: 'execution_entity_not_found', entityType: 'feature' },
  });
}

/**
 * 装配 QueryService。只校验依赖形态，不执行任何 I/O；import 本模块无副作用。
 */
export function createQueryService(options: QueryServiceOptions): QueryService {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createQueryService: options 必须是对象');
  }
  const {
    projectReads,
    snapshots,
    eventReads,
    stateStore,
    configurationService,
    planReads,
    executionBudgetReads,
    scheduleReads,
    workspaceReads,
    workSessionReads,
    taskEvidenceReads,
    gitOperationReads,
    featureReportReads,
    featureDeliveryReads,
    batchDeliveryReads,
    resultDiagnosticsReads,
    notificationReads,
    gitAgentRepairReads,
    integrationPlanReads,
    deliveryDisplayReads,
    executionControlReads,
    artifacts,
    artifactFiles,
    capabilityCatalog,
    dataRootIdentity,
  } = options;
  if (typeof dataRootIdentity !== 'string' || !/^[0-9a-f]{64}$/.test(dataRootIdentity)) {
    throw new TypeError('createQueryService: dataRootIdentity 必须是 64 位小写十六进制（可信装配派生）');
  }
  const nowUtcMs = options.nowUtcMs ?? Date.now;

  /**
   * F-013（P08 DAG）：展示上下文装配辅助（稳定层级编码/名称/branchName）。
   * - 未装配展示读取端口时返回 undefined（查询保持既有字段，不虚构编码）；
   * - 单体读取跨项目/不存在折叠为 null（存在性折叠由主查询负责）；
   * - 列表按去重 featureId 批量读取（有界），缺失折叠为 null。
   */
  const readDisplay = (projectId: string, featureId: string) => {
    if (deliveryDisplayReads === undefined) return undefined;
    return deliveryDisplayReads.readFeatureDeliveryDisplay(projectId, featureId) ?? null;
  };
  const listDisplays = (projectId: string, featureIds: readonly string[]) => {
    if (deliveryDisplayReads === undefined) return undefined;
    const unique = [...new Set(featureIds)];
    if (unique.length === 0) return new Map<string, NonNullable<ReturnType<typeof readDisplay>>>();
    const found = deliveryDisplayReads.listFeatureDeliveryDisplays(projectId, unique);
    return new Map(unique.map(id => [id, found.get(id) ?? null] as const));
  };

  // P03-6 / F-011：结果证据（小 JSON）与诊断制品正文的完整性核验读取器
  // （复用既有 ArtifactVerifier；缓冲与时间上限显式有限，hash/size 核验失败即拒绝）。
  const settlementVerifier = createArtifactVerifier({
    artifacts,
    files: artifactFiles,
    limits: { maxReadBytes: WORK_SESSION_SETTLEMENT_MAX_READ_BYTES, maxReadMs: WORK_SESSION_SETTLEMENT_MAX_READ_MS },
    nowMs: nowUtcMs,
  });
  const evidenceVerifier = createArtifactVerifier({
    artifacts,
    files: artifactFiles,
    limits: { maxReadBytes: WORK_SESSION_EVIDENCE_MAX_READ_BYTES, maxReadMs: WORK_SESSION_EVIDENCE_MAX_READ_MS },
    nowMs: nowUtcMs,
  });

  /**
   * P07-4 / F-002：结果证据正文按明确制品引用的核验读取（getWorkSession
   * fail-closed 与报告/诊断 issue 路径共用）：ready 元数据不等于正文有效——
   * 索引状态、内容摘要、字节数、JSON 结构/版本与适用执行身份逐项核对；任一
   * 失败均为 corrupt_state + 冻结细分原因码 + 稳定制品引用，绝不伪造空正文。
   */
  async function readVerifiedResultEvidence(
    projectId: string,
    attempt: Pick<AttemptRecord, 'id' | 'taskId' | 'runId' | 'owner' | 'hostInstanceId' | 'executionVersion'>,
    session: { readonly id: string } | null,
    ref: string | null,
    artifact: ArtifactRecord | undefined,
    operation: string,
  ): Promise<PublicWorkSessionResultEvidence> {
    const fail = (reason: ResultEvidenceIssue): PublicError =>
      new PublicError('corrupt_state', operation, '结果证据正文不可读取', { details: { reason, artifactId: ref } });
    if (artifact === undefined || artifact.status !== 'ready') throw fail('result_evidence_missing');
    if (artifact.contentHash === null || artifact.sizeBytes === null) throw fail('result_evidence_body_corrupt');
    let verified;
    try {
      verified = await settlementVerifier.readVerifiedContent(projectId, artifact.id);
    } catch (error) {
      if (isArtifactVerifyError(error, 'size_limit_exceeded')) throw fail('result_evidence_body_size_limit');
      if (isArtifactVerifyError(error, 'timeout')) throw fail('result_evidence_body_timeout');
      if (isArtifactVerifyError(error, 'conflict') || isArtifactVerifyError(error, 'not_found') || isArtifactVerifyError(error, 'ownership')) {
        throw fail('result_evidence_missing');
      }
      if (isArtifactVerifyError(error) && error.corruption?.kind === 'missing') throw fail('result_evidence_body_missing');
      if (isArtifactVerifyError(error, 'corrupt')) throw fail('result_evidence_body_corrupt');
      throw fail('result_evidence_unavailable');
    }
    if (verified.contentHash !== artifact.contentHash || verified.sizeBytes !== artifact.sizeBytes) {
      throw fail('result_evidence_body_corrupt');
    }
    let body: { kind?: unknown; identity?: Record<string, unknown>; taskId?: unknown; runId?: unknown };
    try {
      const decoded: unknown = JSON.parse(Buffer.from(verified.content).toString('utf8'));
      if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('shape');
      body = decoded as typeof body;
    } catch {
      throw fail('result_evidence_body_invalid');
    }
    let evidence: WorkSessionResultEvidence;
    try {
      evidence = validateWorkSessionResultEvidence(body);
    } catch {
      throw fail('result_evidence_body_invalid');
    }
    const identity = body.identity;
    if (artifact.kind !== 'runtime-settlement' || identity?.projectId !== projectId
      || identity.attemptId !== attempt.id || identity.executionVersion !== attempt.executionVersion
      || identity.owner !== attempt.owner || identity.hostInstanceId !== attempt.hostInstanceId
      || (evidence.kind === 'runtime-settlement'
        ? identity.taskId !== attempt.taskId || identity.runId !== attempt.runId || identity.sessionId !== session?.id
        : body.taskId !== attempt.taskId || body.runId !== attempt.runId)) {
      throw fail('result_evidence_identity_mismatch');
    }
    return toPublicWorkSessionResultEvidence(evidence);
  }

  /** 结果证据索引解析：索引缺失/归属不可解析为 result_evidence_missing（fail-closed 携带引用）。 */
  async function readSettlementEvidence(
    projectId: string,
    artifactId: string,
    attempt: Pick<AttemptRecord, 'id' | 'taskId' | 'runId' | 'owner' | 'hostInstanceId' | 'executionVersion'>,
    session: { readonly id: string } | null,
    operation: string,
  ): Promise<PublicWorkSessionResultEvidence> {
    let artifact: ArtifactRecord | undefined;
    try {
      artifact = await artifacts.getArtifact(projectId, artifactId);
    } catch (error) {
      if (isStorageError(error, 'not_found') || isStorageError(error, 'ownership')) {
        throw new PublicError('corrupt_state', operation, '结果证据正文不可读取', {
          details: { reason: 'result_evidence_missing', artifactId },
        });
      }
      throw error;
    }
    return readVerifiedResultEvidence(projectId, attempt, session, artifactId, artifact, operation);
  }

  /**
   * P07-4 / F-001/F-002：Attempt 结果证据解析（与 Feature 报告同一规则）：
   * 正文按读事务内冻结的不可变快照核验 hash/size 与执行身份绑定；问题按冻结
   * 细分词表返回 issue + 稳定制品引用；缺失/损坏不伪造空正文。
   */
  async function readAttemptResultEvidence(
    projectId: string,
    attempt: Pick<AttemptRecord, 'id' | 'taskId' | 'runId' | 'owner' | 'hostInstanceId' | 'executionVersion'>,
    session: { readonly id: string } | null,
    ref: string | null,
    artifact: ArtifactRecord | undefined,
    operation: string,
  ): Promise<ResultEvidenceResolution> {
    if (ref === null || artifact === undefined || artifact.status !== 'ready') {
      return { evidence: null, issue: 'result_evidence_missing', artifactId: ref };
    }
    try {
      return {
        evidence: await readVerifiedResultEvidence(projectId, attempt, session, ref, artifact, operation),
        issue: null,
        artifactId: ref,
      };
    } catch (error) {
      if (error instanceof PublicError && error.code === 'corrupt_state') {
        const reason = (error.details as { reason?: unknown } | undefined)?.reason;
        return {
          evidence: null,
          issue: typeof reason === 'string' ? (reason as ResultEvidenceIssue) : 'result_evidence_unavailable',
          artifactId: ref,
        };
      }
      throw error;
    }
  }

  /** 游标绑定：数据根身份 + scope（每次构造；createEventCursorBinding 复核形状）。 */
  function cursorBinding(scope: PublicEventScope, operation: string): EventCursorBinding {
    return createEventCursorBinding({ rootIdentity: dataRootIdentity, scope }, operation);
  }

  /** 项目目标身份校验（非法稳定 ID 在任何授权/读取之前 invalid_input）。 */
  function requireProjectId(projectId: unknown, operation: string): string {
    const context: ValidationContext = { operation, entity: { type: 'project' } };
    return validateStableId(projectId, context, 'projectId');
  }

  /** F-006：层级列表分页过滤器（只取 limit/cursor；非法参数/未知键拒绝）。 */
  function validatedPlanFilter(
    object: Record<string, unknown>,
    operation: string,
  ): ValidatedPlanListFilter {
    const filter: Record<string, unknown> = {};
    if (object.limit !== undefined) filter.limit = object.limit;
    if (object.cursor !== undefined) filter.cursor = object.cursor;
    return validatePlanListFilter(filter, operation);
  }

  /** F-006：游标绑定（数据根 + 列表 scope；仅可信装配构造，绝不来自请求字段）。 */
  function planCursorBinding(scope: PlanListScope, operation: string): PlanListCursorBinding {
    return createPlanListCursorBinding({ rootIdentity: dataRootIdentity, scope }, operation);
  }

  /** F-006：游标 → 键集排他下界（非法/跨根/跨项目/跨父级一律 invalid_cursor）。 */
  function planListRequest(
    filter: ValidatedPlanListFilter & Partial<EntityLabelFilter>,
    binding: PlanListCursorBinding,
    operation: string,
  ): PlanListRequest {
    return {
      afterId:
        filter.cursor === undefined
          ? null
          : decodePlanListCursor(filter.cursor, binding, operation).lastId,
      limit: filter.limit,
      ...(filter.labels === undefined ? {} : { labels: filter.labels, match: filter.match }),
    };
  }

  function labelSelector(object: Record<string, unknown>, operation: string): EntityLabelSelector {
    if (typeof object.entity !== 'string' || !['phase', 'feature', 'task', 'run'].includes(object.entity)) {
      throw new PublicError('invalid_input', operation);
    }
    const entity = object.entity as EntityLabelSelector['entity'];
    const parents: { phaseId?: string; featureId?: string; batchId?: string } = {};
    for (const [field, allowed] of [
      ['phaseId', entity === 'feature'], ['featureId', entity === 'task' || entity === 'run'],
      ['batchId', entity === 'run'],
    ] as const) {
      if (object[field] === undefined) continue;
      if (!allowed) throw new PublicError('invalid_input', operation);
      parents[field] = validateStableId(object[field], { operation }, field);
    }
    return { entity, projectId: object.projectId as string, ...parents };
  }

  function labelCursorBinding(scope: PlanListScope, filter: EntityLabelFilter, operation: string): PlanListCursorBinding {
    // Ordering/duplicates are irrelevant; empty labels mean no constraint.
    const rootIdentity = filter.labels.length === 0 ? dataRootIdentity : createHash('sha256')
      .update(JSON.stringify([dataRootIdentity, filter.match, [...filter.labels].sort()])).digest('hex');
    return createPlanListCursorBinding({ rootIdentity, scope }, operation);
  }

  return {
    batchDeliveryAvailable: batchDeliveryReads !== undefined,
    async listProjects(principal: unknown, filter?: unknown): Promise<ProjectListResult> {
      assertTrustedPrincipal(principal);
      const operation = PROJECTS_LIST_OPERATION;
      try {
        // 能力核验先于筛选校验与任何读取；可见谓词随端口下推 SQL。
        const visibility = authorizeProjectsList(principal, operation);
        const valid = validateProjectListFilter(filter, operation);
        const page = projectReads.listVisibleProjects(visibility, filter);
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'project-list',
          records: page.records.map(toPublicProjectRecord),
          nextCursor: page.nextCursor,
          limit: valid.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async countProjectLabels(principal: unknown): Promise<ProjectLabelCountsResult> {
      assertTrustedPrincipal(principal);
      const operation = PROJECTS_LABEL_COUNTS_OPERATION;
      try {
        const visibility = authorizeProjectLabelCounts(principal, operation);
        return { labels: [...projectReads.countVisibleProjectLabels(visibility)] };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getProject(principal: unknown, projectId: unknown): Promise<ProjectDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = PROJECTS_GET_OPERATION;
      try {
        const id = requireProjectId(projectId, operation);
        authorizeProjectRead(principal, id, operation);
        let project;
        try {
          project = await stateStore.getProject(id);
        } catch (error) {
          mapProjectLookupError(error, operation);
        }
        let binding = null;
        try {
          binding = await stateStore.getRepositoryBinding(id);
        } catch (error) {
          // 项目存在但尚无绑定 → binding:null；项目缺失已在上面折算 forbidden。
          if (isStorageError(error, 'not_found') && error.entity?.type === 'repository_binding') {
            binding = null;
          } else {
            throw error;
          }
        }
        return {
          project: toPublicProjectRecord(project),
          binding: binding === null ? null : toPublicRepositoryBindingRecord(binding),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getRepositoryBinding(principal: unknown, projectId: unknown): Promise<ProjectBindingResult> {
      assertTrustedPrincipal(principal);
      const operation = PROJECTS_BINDING_GET_OPERATION;
      try {
        const id = requireProjectId(projectId, operation);
        authorizeProjectRead(principal, id, operation);
        let binding;
        try {
          binding = await stateStore.getRepositoryBinding(id);
        } catch (error) {
          mapProjectLookupError(error, operation);
        }
        return { binding: toPublicRepositoryBindingRecord(binding) };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getGlobalSettings(principal: unknown): Promise<PublicSettingsState> {
      assertTrustedPrincipal(principal);
      const operation = SETTINGS_GLOBAL_GET_OPERATION;
      try {
        authorizeGlobalSettingsRead(principal, operation);
        const record = await configurationService.getCurrentSettings({ kind: 'global' });
        return toPublicSettingsState({ kind: 'global' }, record);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getProjectSettings(principal: unknown, projectId: unknown): Promise<PublicSettingsState> {
      assertTrustedPrincipal(principal);
      const operation = SETTINGS_PROJECT_GET_OPERATION;
      try {
        const id = requireProjectId(projectId, operation);
        authorizeProjectSettingsRead(principal, id, operation);
        const scope: SettingsScope = { kind: 'project', projectId: id };
        const record = await configurationService.getCurrentSettings(scope);
        return toPublicSettingsState(scope, record);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getEffectiveSettings(principal: unknown, projectId: unknown, selector?: unknown): Promise<EffectiveSettings> {
      assertTrustedPrincipal(principal);
      const operation = SETTINGS_PROJECT_EFFECTIVE_OPERATION;
      try {
        const id = requireProjectId(projectId, operation);
        authorizeProjectSettingsRead(principal, id, operation);
        try {
          if (selector !== undefined) return queryObjectEffectiveSettings(id, selector, planReads, snapshots);
          return await configurationService.getEffectiveSettings(id);
        } catch (error) {
          // 项目缺失折算为与不可见相同的 forbidden；配置损坏等其余错误原样传播。
          mapProjectLookupError(error, operation);
        }
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async exportGlobalSettings(principal: unknown): Promise<ExportedSettings> {
      assertTrustedPrincipal(principal);
      const operation = SETTINGS_GLOBAL_EXPORT_OPERATION;
      try {
        authorizeGlobalSettingsRead(principal, operation);
        return await configurationService.exportSettings();
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async exportProjectSettings(principal: unknown, projectId: unknown): Promise<ExportedSettings> {
      assertTrustedPrincipal(principal);
      const operation = SETTINGS_PROJECT_EXPORT_OPERATION;
      try {
        const id = requireProjectId(projectId, operation);
        authorizeProjectSettingsRead(principal, id, operation);
        try {
          return await configurationService.exportSettings(id);
        } catch (error) {
          mapProjectLookupError(error, operation);
        }
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getSnapshot(principal: unknown, scopeInput: unknown): Promise<SnapshotResult> {
      assertTrustedPrincipal(principal);
      const operation = SNAPSHOT_GET_OPERATION;
      try {
        const scope = validateEventScope(scopeInput, operation);
        authorizeSnapshot(principal, scope, operation);
        const binding = cursorBinding(scope, operation);
        const readAt = new Date(nowUtcMs()).toISOString();
        if (scope.kind === 'global') {
          const view = snapshots.readGlobalSnapshotView();
          const watermark = createEventWatermark(
            normalizeMaxEventSequence(view.maxEventSequence, operation),
            binding,
          );
          return {
            schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
            scope,
            settings:
              view.globalSettings === null
                ? null
                : toPublicSettingsState({ kind: 'global' }, view.globalSettings),
            watermark,
            readAt,
          };
        }
        let view;
        try {
          view = snapshots.readProjectSnapshotView(scope.projectId);
        } catch (error) {
          mapProjectLookupError(error, operation);
        }
        if (view.project === null) {
          // 端口契约：项目缺失必须抛 not_found 而不是返回空视图（实现缺陷）。
          throw new TypeError('项目快照视图缺失项目行（适配器实现缺陷）');
        }
        const watermark = createEventWatermark(
          normalizeMaxEventSequence(view.maxEventSequence, operation),
          binding,
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope,
          project: toPublicProjectRecord(view.project),
          binding:
            view.binding === null ? null : toPublicRepositoryBindingRecord(view.binding),
          settings:
            view.projectSettings === null
              ? null
              : toPublicSettingsState(scope, view.projectSettings),
          // 有效配置与内容/水位同一读视图：全局来源 revision 随视图记录进入合并。
          effective: mergeEffectiveSettings({
            global:
              view.globalSettings === null
                ? null
                : {
                    scopeRevision: view.globalSettings.revision,
                    payload: view.globalSettings.payload,
                  },
            project:
              view.projectSettings === null
                ? null
                : {
                    scopeRevision: view.projectSettings.revision,
                    payload: view.projectSettings.payload,
                  },
          }),
          watermark,
          readAt,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listEvents(principal: unknown, input: unknown): Promise<StateEventPage> {
      assertTrustedPrincipal(principal);
      const operation = EVENTS_SUBSCRIBE_OPERATION_NAME;
      try {
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['scope', 'cursor', 'limit'], { operation }, 'input');
        const scope = validateEventScope(object.scope, operation);
        const binding = cursorBinding(scope, operation);
        if (object.cursor === undefined) {
          throw new PublicError('invalid_input', operation, undefined, {
            details: { field: 'cursor', reason: 'cursor_required' },
          });
        }
        const cursor = decodeEventCursor(object.cursor, binding, operation);
        const limit = validateEventPageLimit(object.limit, operation);
        // 授权在任何读取之前：events.read + 范围读能力 + 项目可见性。
        authorizeEventSubscription(principal, scope, operation);
        const rows = eventReads.listPersistedEvents({
          scope,
          afterSequence: cursor.sequence,
          limit,
        });
        // 行级可见过滤器复核（F-005）：SQL 谓词已下推，此处为防御纵深——
        // 结果与谓词不一致是适配器编程错误，绝不静默跳过/透传。
        const visibilityFilter = createEventVisibilityFilter(scope);
        for (const row of rows) {
          if (!visibilityFilter(row)) {
            throw new TypeError('事件读取结果越出授权范围（适配器实现缺陷）');
          }
        }
        const events = mapStateEvents(rows, operation);
        const last = events[events.length - 1];
        return {
          scope,
          events,
          nextCursor:
            events.length === limit && last !== undefined
              ? encodeEventCursor(last.sequence, binding)
              : null,
          limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async resolveEventResume(principal: unknown, input: unknown): Promise<EventResumePosition> {
      assertTrustedPrincipal(principal);
      const operation = EVENTS_SUBSCRIBE_OPERATION_NAME;
      try {
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['scope', 'cursor', 'lastEventId'], { operation }, 'input');
        const scope = validateEventScope(object.scope, operation);
        // 授权在任何读取之前：events.read + 范围读能力 + 项目可见性。
        authorizeEventSubscription(principal, scope, operation);
        const binding = cursorBinding(scope, operation);
        let afterSequence: number;
        if (object.lastEventId !== undefined) {
          // §9.4 优先级：Last-Event-ID（eventId）先于 ?cursor=；同一授权 scope
          // 内解析，未命中不区分「不存在」与「跨 scope」（防存在性探测）。
          if (typeof object.lastEventId !== 'string' || !isUuidV4(object.lastEventId)) {
            throw new PublicError('invalid_input', operation, undefined, {
              details: { field: 'lastEventId', reason: 'invalid_event_id' },
            });
          }
          const sequence = eventReads.findPersistedEventSequence({
            scope,
            eventId: object.lastEventId,
          });
          if (sequence === undefined) {
            throw new PublicError('invalid_input', operation, undefined, {
              details: { field: 'lastEventId', reason: 'unknown_event_id' },
            });
          }
          afterSequence = sequence;
        } else if (object.cursor !== undefined) {
          afterSequence = decodeEventCursor(object.cursor, binding, operation).sequence;
        } else {
          throw new PublicError('invalid_input', operation, undefined, {
            details: { field: 'cursor', reason: 'cursor_required' },
          });
        }
        return {
          scope,
          afterSequence,
          resumeCursor: encodeEventCursor(afterSequence, binding),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async readEventBatch(principal: unknown, input: unknown): Promise<StateEventBatch> {
      assertTrustedPrincipal(principal);
      const operation = EVENTS_SUBSCRIBE_OPERATION_NAME;
      try {
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['scope', 'afterSequence', 'limit'], { operation }, 'input');
        const scope = validateEventScope(object.scope, operation);
        const afterSequence = object.afterSequence;
        if (
          typeof afterSequence !== 'number' ||
          !Number.isSafeInteger(afterSequence) ||
          afterSequence < 0
        ) {
          throw new PublicError('invalid_input', operation, undefined, {
            details: { field: 'afterSequence', reason: '必须是 0..2^53-1 的安全整数' },
          });
        }
        const limit = validateEventPageLimit(object.limit, operation);
        // 每次轮询重新核验当前授权：能力/可见性撤销即拒绝，不凭建连时快照。
        authorizeEventSubscription(principal, scope, operation);
        const rows = eventReads.listPersistedEvents({ scope, afterSequence, limit });
        // 行级可见过滤器复核（与 listEvents 同一防御纵深）。
        const visibilityFilter = createEventVisibilityFilter(scope);
        for (const row of rows) {
          if (!visibilityFilter(row)) {
            throw new TypeError('事件读取结果越出授权范围（适配器实现缺陷）');
          }
        }
        const events = mapStateEvents(rows, operation);
        const last = events[events.length - 1];
        return {
          scope,
          events,
          lastSequence: last === undefined ? afterSequence : last.sequence,
          limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getPhase(principal: unknown, phaseId: unknown): Promise<PhaseDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = PHASES_GET_OPERATION;
      try {
        const id = validateStableId(phaseId, { operation, entity: { type: 'phase' } }, 'phaseId');
        // 能力核验先于数据库读取；不可见与不存在统一 not_found（不区分存在性）。
        requireCapability(principal, 'project.read', operation);
        const record = planReads.readPhaseRecord(id);
        if (record === undefined || !isProjectVisible(principal, record.projectId)) {
          planEntityNotFound(operation, 'phase');
        }
        return { phase: toPublicPhaseRecord(record) };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getPhaseGraph(principal: unknown, input: unknown): Promise<PhaseGraphResult> {
      assertTrustedPrincipal(principal);
      const operation = PHASES_GRAPH_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'phaseId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = validateStableId(object.projectId, { operation, entity: { type: 'project' } }, 'projectId');
        const phaseId = validateStableId(object.phaseId, { operation, entity: { type: 'phase' } }, 'phaseId');
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'phase-graph', projectId, phaseId }, operation);
        const request = planListRequest(filter, binding, operation);
        const view = planReads.readPhaseGraphView(projectId, phaseId);
        if (view === undefined || !isProjectVisible(principal, view.phase.projectId)) {
          planEntityNotFound(operation, 'phase');
        }

        const featureIds = new Set(view.features.map((feature) => feature.id));
        const missingDependencyIds = new Map<string, string[]>();
        for (const edge of view.dependencies) {
          if (!featureIds.has(edge.featureId)) {
            const ids = missingDependencyIds.get(edge.featureId) ?? [];
            ids.push(edge.featureId);
            missingDependencyIds.set(edge.featureId, ids);
          }
          if (!featureIds.has(edge.dependsOnId)) {
            const ids = missingDependencyIds.get(edge.featureId) ?? [];
            ids.push(edge.dependsOnId);
            missingDependencyIds.set(edge.featureId, ids);
          }
        }
        const evaluation: FeatureDagEvaluation = evaluateFeatureDag({
          projectId,
          phaseId,
          features: view.features.map((feature) => ({
            id: feature.id,
            projectId: feature.projectId,
            phaseId: feature.phaseId,
            status: feature.status,
            revision: feature.revision,
            // F-004（P07 DAG）：证据由视图在同一事务内投影；未投影时 fail-closed 为 null。
            integrationEvidence: view.nodeIntegrationEvidence?.get(feature.id) ?? null,
          })),
          existingEdges: view.dependencies.filter((edge) =>
            featureIds.has(edge.featureId) && featureIds.has(edge.dependsOnId),
          ).map((edge) => ({
            ...edge,
            integrationEvidence: view.edgeIntegrationEvidence?.get(featureDagEdgeEvidenceKey(edge.featureId, edge.dependsOnId)) ?? null,
          })),
        });
        const readinessById = new Map(evaluation.readiness.map((item) => [item.featureId, item] as const));
        const activeFeatureIds = new Set(view.activeFeatureIds);
        const graphFeatures = view.features.map((feature) => {
          const readiness = readinessById.get(feature.id);
          if (readiness === undefined) throw new TypeError('Feature DAG readiness 缺少节点（适配器实现缺陷）');
          const featureEdges = view.dependencies.filter((edge) => edge.featureId === feature.id);
          const blockers = derivePhaseFeatureBlockers({
            readiness,
            taskCount: view.taskCounts[feature.id] ?? 0,
            planStatus: feature.planStatus,
            activeBatch: activeFeatureIds.has(feature.id),
            missingCodeBaseline: featureEdges.some((edge) => edge.codeBaselineRef === null),
            missingDependencyIds: missingDependencyIds.get(feature.id) ?? [],
          });
          return { feature, readiness: { ...readiness, blockers }, blockers };
        });
        const afterId = request.afterId;
        const ordered = graphFeatures.filter((item) => afterId === null || item.feature.id > afterId);
        const pageItems = ordered.slice(0, filter.limit);
        const nextCursor = ordered.length > filter.limit
          ? encodePlanListCursor(pageItems[pageItems.length - 1]!.feature.id, binding)
          : null;
        const pageIds = new Set(pageItems.map((item) => item.feature.id));
        // F-013（P08 DAG）：同事务视图携带的稳定层级展示编码（未投影时缺省）。
        const phaseDisplayCode = view.phaseDisplayCode ?? undefined;
        const featureDisplayCode = (featureId: string): string | undefined =>
          view.featureDisplayCodes?.get(featureId) ?? undefined;
        const phaseRecord = toPublicPhaseRecord(view.phase);
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'phase-graph',
          phase: phaseDisplayCode === undefined ? phaseRecord : { ...phaseRecord, displayCode: phaseDisplayCode },
          features: pageItems.map((item) => {
            const record = toPublicFeatureRecord(item.feature);
            const code = featureDisplayCode(item.feature.id);
            return code === undefined ? record : { ...record, displayCode: code };
          }),
          dependencies: view.dependencies.map(toPublicFeatureDependencyEdge),
          readiness: pageItems.map((item) => item.readiness),
          readyFeatureIds: evaluation.readyFeatureIds.filter((id) =>
            pageIds.has(id) && (missingDependencyIds.get(id)?.length ?? 0) === 0,
          ),
          executableFeatureIds: pageItems
            .filter((item) => item.readiness.ready && item.blockers.length === 0)
            .map((item) => item.feature.id),
          nextCursor,
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getFeature(principal: unknown, featureId: unknown): Promise<FeatureDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = FEATURES_GET_OPERATION;
      try {
        const id = validateStableId(featureId, { operation, entity: { type: 'feature' } }, 'featureId');
        requireCapability(principal, 'project.read', operation);
        const view = planReads.readFeaturePlanView(id);
        if (view === undefined || !isProjectVisible(principal, view.feature.projectId)) {
          planEntityNotFound(operation, 'feature');
        }
        // 防御纵深：一致读视图内 Task/边必须属于同一 Feature；混合状态是适配器
        // 实现缺陷（TypeError），绝不静默返回半新半旧的计划。
        const taskIds = new Set<string>();
        for (const task of view.tasks) {
          if (
            task.featureId !== id ||
            task.projectId !== view.feature.projectId ||
            taskIds.has(task.id)
          ) {
            throw new TypeError('Feature 计划视图内 Task 归属不一致（适配器实现缺陷）');
          }
          taskIds.add(task.id);
        }
        for (const edge of view.dependencies) {
          if (
            edge.featureId !== id ||
            edge.projectId !== view.feature.projectId ||
            !taskIds.has(edge.taskId) ||
            !taskIds.has(edge.dependsOnId)
          ) {
            throw new TypeError('Feature 计划视图内依赖边归属不一致（适配器实现缺陷）');
          }
        }
        const validation: FeaturePlanValidationSummary = {
          taskCount: view.tasks.length,
          dependencyEdgeCount: view.dependencies.length,
          // F-001 §3.1 同源结构前提（taskCount>0）；不代表已批准或已执行。
          executable: view.tasks.length > 0,
        };
        return {
          feature: toPublicFeatureRecord(view.feature),
          validation,
          notExecutableReasons: deriveFeatureNotExecutableReasons({
            taskCount: view.tasks.length,
            planStatus: view.feature.planStatus,
          }),
          tasks: view.tasks.map(toPublicTaskRecord),
          dependencies: view.dependencies.map(toPublicTaskDependencyEdge),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getFeatureApprovals(principal: unknown, featureId: unknown): Promise<FeatureApprovalsResult> {
      assertTrustedPrincipal(principal);
      const operation = PLAN_APPROVAL_QUERY_OPERATION;
      try {
        const id = validateStableId(featureId, { operation, entity: { type: 'feature' } }, 'featureId');
        requireCapability(principal, 'project.read', operation);
        const view = planReads.readFeatureApprovalsView(id);
        if (view === undefined || !isProjectVisible(principal, view.feature.projectId)) {
          planEntityNotFound(operation, 'feature');
        }
        // current 按计划摘要区分历史；同一计划可因检查政策变更保留多个决定。
        // 有效批准仍由下方完整审批身份核验，不能只取第一条同计划记录。
        const currentDigest = view.feature.planDigest;
        const decisions = view.approvals.map((record) => ({
          ...toPublicPlanApprovalRecord(record),
          current: record.subjectDigest === currentDigest,
        }));
        // P03-2 / F-003：同一权威读视图的有效批准核验（fail-closed，明确过期
        // 原因）——适用检查政策身份从视图内全局/项目当前配置合并计算，不依赖
        // 可变配置路径、通用配置 revision 或 labels。
        const checkPolicyDigest = resolveCurrentCheckPolicyDigest(
          view.settings.global,
          view.settings.project,
          { featureId: view.feature.id, taskIds: view.taskIds ?? [], planDigest: view.feature.planDigest, decisions: view.approvals },
        );
        const validity = evaluatePlanApprovalValidity({
          planDigest: view.feature.planDigest,
          planStatus: view.feature.planStatus,
          taskCount: view.taskCount,
          decisions: view.approvals,
          currentCheckPolicyDigest: checkPolicyDigest,
        });
        return {
          feature: toPublicFeatureRecord(view.feature),
          currentDecision: decisions.find((decision) => decision.current && decision.id === validity.currentDecisionId)
            ?? decisions.find((decision) => decision.current) ?? null,
          decisions,
          validity,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getTask(principal: unknown, taskId: unknown): Promise<TaskDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = TASKS_GET_OPERATION;
      try {
        const id = validateStableId(taskId, { operation, entity: { type: 'task' } }, 'taskId');
        requireCapability(principal, 'project.read', operation);
        const record = planReads.readTaskRecord(id);
        if (record === undefined || !isProjectVisible(principal, record.projectId)) {
          planEntityNotFound(operation, 'task');
        }
        return { task: toPublicTaskRecord(record) };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async previewTaskStrategyReapplication(principal: unknown, input: unknown): Promise<TaskStrategyReapplicationPreview> {
      assertTrustedPrincipal(principal);
      const operation = 'task.strategy.reapply.preview';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'taskIds'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        return previewTaskStrategyReapplication(input, {
          reads: planReads,
          ...(capabilityCatalog === undefined ? {} : { capabilityCatalog }),
        });
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getExecutionBudgetStatus(
      principal: unknown,
      input: unknown,
    ): Promise<ExecutionBudgetStatusResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_BUDGET_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'batchId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const batchId = validateStableId(
          object.batchId,
          { operation, entity: { type: 'execution_batch' } },
          'batchId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = executionBudgetReads.readExecutionBudgetView(projectId, batchId);
        if (view === undefined) {
          executionEntityNotFound(operation);
        }
        // 总 Attempt 上限：同一读视图内全局/项目配置段合并（未配置 = null，
        // 不虚构上限；策略副本的 maxCodeAttempts 由纯投影单独解析）。
        const effective = mergeEffectiveSettings({
          global: view.settings.global,
          project: view.settings.project,
        });
        const maxAttemptsPerTask = effective.policies.executionLimits?.value.maxAttemptsPerTask ?? null;
        return buildExecutionBudgetStatus(view, { nowUtcMs: nowUtcMs(), maxAttemptsPerTask });
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listBatchBudgetRevisions(
      principal: unknown,
      input: unknown,
    ): Promise<BudgetRevisionListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_BUDGET_REVISIONS_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'batchId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const batchId = validateStableId(
          object.batchId,
          { operation, entity: { type: 'execution_batch' } },
          'batchId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'budget-revisions', projectId, batchId }, operation);
        // 游标解析先于任何读取：跨批次/跨项目/跨根重放一律 invalid_cursor，
        // 绝不当作从零读取，也不先泄漏目标存在性。
        const request = planListRequest(filter, binding, operation);
        if (executionBudgetReads.findExecutionBatchRecord(projectId, batchId) === undefined) {
          executionEntityNotFound(operation);
        }
        const page = executionBudgetReads.listBatchBudgetRevisionRecords(
          principalProjectVisibility(principal),
          projectId,
          batchId,
          request,
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'budget-revision-list',
          records: page.records.map(toPublicBatchBudgetRevisionRecord),
          nextCursor: page.nextId === null ? null : encodePlanListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getRunScheduleStatus(
      principal: unknown,
      input: unknown,
    ): Promise<RunScheduleStatusResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_RUN_SCHEDULE_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'runId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const runId = validateStableId(object.runId, { operation, entity: { type: 'run' } }, 'runId');
        requireProjectVisible(principal, projectId, operation);
        const view = scheduleReads.readRunScheduleView(projectId, runId);
        if (view === undefined) {
          executionScheduleTargetNotFound(operation, 'run');
        }
        // 同一就绪判定规则（evaluateTaskDag）从一致读视图派生；ready/blocked
        // 是只读派生结果，绝不落库为第二套可写 Task 状态。损坏持久视图降级为
        // invalid_graph（diagnostic 明确），Run/Attempt/占用事实仍如实可读。
        let schedule: RunScheduleEvaluation;
        let tasks: readonly PublicScheduleTaskView[];
        if (view.dag === null) {
          schedule = {
            reason: 'invalid_graph',
            diagnostic: 'corrupt_persisted_view',
            readyTaskIds: [],
            handoff: null,
          };
          tasks = [];
        } else {
          const evaluation = evaluateTaskDag(view.dag, nowUtcMs());
          schedule = {
            reason: evaluation.reason,
            diagnostic: evaluation.diagnostic ?? (evaluation.reason === 'ready' && view.run.reason
              && /^[a-z][a-z0-9_]{0,127}$/.test(view.run.reason) ? view.run.reason : null),
            readyTaskIds: [...evaluation.readyTaskIds],
            handoff: evaluation.handoff,
          };
          const planTasks = new Map(view.dag.plan.tasks.map((task) => [task.id, task]));
          const facts = new Map(view.dag.facts.map((fact) => [fact.taskId, fact]));
          const latestByTask = new Map<string, AttemptRecord>();
          for (const attempt of view.attempts) {
            const existing = latestByTask.get(attempt.taskId);
            if (existing === undefined || attempt.number > existing.number) {
              latestByTask.set(attempt.taskId, attempt);
            }
          }
          tasks = evaluation.tasks.map((entry) => {
            const planTask = planTasks.get(entry.taskId);
            const fact = facts.get(entry.taskId);
            if (planTask === undefined || fact === undefined) {
              throw new TypeError('DAG 评估结果与一致读视图不一致（适配器实现缺陷）');
            }
            const latest = latestByTask.get(entry.taskId);
            return {
              taskId: entry.taskId,
              status: planTask.status,
              reason: entry.reason,
              dependencyIds: [...entry.dependencyIds],
              executionVersion: fact.executionVersion,
              manualBlock: fact.manualBlock,
              latestAttempt:
                latest === undefined
                  ? null
                  : {
                      id: latest.id,
                      number: latest.number,
                      status: latest.status,
                      executionStage: latest.executionStage,
                      exitCode: latest.exitCode,
                      durationMs: latest.durationMs,
                      startedAt:
                        latest.startedAtUtcMs === null
                          ? null
                          : new Date(latest.startedAtUtcMs).toISOString(),
                      endedAt:
                        latest.endedAtUtcMs === null
                          ? null
                          : new Date(latest.endedAtUtcMs).toISOString(),
                      errorKind: latest.errorKind,
                    },
            };
          });
        }
        const run = view.run;
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'run-schedule',
          run: {
            id: run.id,
            projectId: run.projectId,
            batchId: run.batchId,
            featureId: run.featureId,
            purpose: run.purpose,
            workKey: run.workKey,
            dispatchOrdinal: run.dispatchOrdinal,
            status: run.status,
            reason: run.reason,
            startedAt:
              run.startedAtUtcMs === null ? null : new Date(run.startedAtUtcMs).toISOString(),
            endedAt: run.endedAtUtcMs === null ? null : new Date(run.endedAtUtcMs).toISOString(),
            createdAt: new Date(run.createdAtUtcMs).toISOString(),
          },
          schedule,
          tasks,
          occupancy: view.occupancy.map((row) => ({
            id: row.lease.id,
            attemptId: row.lease.owner,
            runId: row.runId,
            resourceKind: row.lease.resourceKind,
            resourceKey: row.lease.resourceKey,
            state: row.lease.state,
            leaseUntil: new Date(row.lease.leaseUntilUtcMs).toISOString(),
            processIdentity: row.lease.processIdentity !== null,
          })),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listExecutionAttempts(principal: unknown, input: unknown): Promise<AttemptListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_ATTEMPTS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'taskId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const taskId = validateStableId(object.taskId, { operation, entity: { type: 'task' } }, 'taskId');
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'task-attempts', projectId, taskId }, operation);
        // 游标解析先于任何读取：跨 Task/跨项目/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取，也不先泄漏目标存在性。
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const task = planReads.readTaskRecord(taskId);
        if (task === undefined || task.projectId !== projectId) {
          executionScheduleTargetNotFound(operation, 'task');
        }
        const page = scheduleReads.listTaskAttemptRecords(
          principalProjectVisibility(principal),
          projectId,
          taskId,
          request,
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'attempt-list',
          records: page.records.map(toPublicAttemptRecord),
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listAttemptDiagnostics(
      principal: unknown,
      input: unknown,
    ): Promise<AttemptDiagnosticsResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_ATTEMPT_DIAGNOSTICS_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(
          object,
          ['projectId', 'attemptId', 'limit', 'cursor'],
          { operation },
          'input',
        );
        const projectId = requireProjectId(object.projectId, operation);
        const attemptId = validateStableId(
          object.attemptId,
          { operation, entity: { type: 'attempt' } },
          'attemptId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'attempt-diagnostics', projectId, attemptId }, operation);
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        if (scheduleReads.readAttemptRecord(projectId, attemptId) === undefined) {
          executionScheduleTargetNotFound(operation, 'attempt');
        }
        const page = scheduleReads.listAttemptDiagnosticRecords(
          principalProjectVisibility(principal),
          projectId,
          attemptId,
          request,
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'attempt-diagnostic-list',
          records: page.records.map(toPublicAttemptDiagnosticRecord),
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listExecutionDispatchQueue(
      principal: unknown,
      input: unknown,
    ): Promise<DispatchQueueListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_DISPATCH_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'batchId', 'featureId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const batchId = object.batchId === undefined
          ? undefined
          : validateStableId(object.batchId, { operation, entity: { type: 'execution_batch' } }, 'batchId');
        const featureId = object.featureId === undefined
          ? undefined
          : validateStableId(object.featureId, { operation, entity: { type: 'feature' } }, 'featureId');
        if (batchId !== undefined && featureId !== undefined) {
          throw new PublicError('invalid_input', operation, undefined, {
            details: { field: 'selector', reason: 'conflicting_scope' },
          });
        }
        requireProjectVisible(principal, projectId, operation);
        if (batchId !== undefined && executionBudgetReads.findExecutionBatchRecord(projectId, batchId) === undefined) {
          executionEntityNotFound(operation);
        }
        if (featureId !== undefined) {
          const feature = planReads.readFeaturePlanView(featureId);
          if (feature === undefined || feature.feature.projectId !== projectId) {
            planEntityNotFound(operation, 'feature');
          }
        }
        const filter = validatedPlanFilter(object, operation);
        const selector: DispatchQueueSelector | undefined =
          batchId === undefined && featureId === undefined
            ? undefined
            : batchId !== undefined
              ? { batchId }
              : { featureId };
        const binding = planCursorBinding(
          batchId !== undefined
            ? { kind: 'dispatch-queue-batch', projectId, batchId }
            : featureId !== undefined
              ? { kind: 'dispatch-queue-feature', projectId, featureId }
              : { kind: 'dispatch-queue', projectId },
          operation,
        );
        // 游标先于存储读取核验：跨项目/跨根/篡改载荷一律 invalid_cursor，
        // 绝不当作从零读取。
        const after = planListRequest(filter, binding, operation);
        const request = {
          after:
            after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const page = scheduleReads.listDispatchQueueRecords(
          principalProjectVisibility(principal),
          projectId,
          request,
          selector,
        );
        const now = nowUtcMs();
        const records: PublicDispatchQueueRecord[] = page.records.map(
          (row: DispatchQueueViewRow) => {
            // 展示状态与阻塞原因复用 F-001 同一派生规则；容量事实来自同一
            // 一致读的全局槽位摘要（不由 Run 状态猜测）。
            const display = deriveRunDispatchDisplay({
              runStatus: row.run.status,
              claim: row.claim,
              slot: row.slot,
              activeAttempt:
                row.activeAttempt === null
                  ? null
                  : {
                      executionVersion: row.activeAttempt.executionVersion,
                      ownerId: row.activeAttempt.owner,
                      hostInstanceId: row.activeAttempt.hostInstanceId,
                    },
              slotCapacityAvailable: page.slots.availableCount > 0,
              nowUtcMs: now,
            });
            return {
              runId: row.run.id,
              projectId: row.run.projectId,
              featureId: row.run.featureId,
              runStatus: row.run.status,
              runReason: row.run.reason,
              dispatchOrdinal: row.run.dispatchOrdinal,
              state: display.state,
              blockingReason: display.blockingReason,
              claim:
                row.claim === null
                  ? null
                  : {
                      claimId: row.claim.id,
                      claimVersion: row.claim.claimVersion,
                      origin: row.claim.origin,
                      resumedFromClaimId: row.claim.resumedFromClaimId,
                      resumedFromClaimVersion: row.claim.resumedFromClaimVersion,
                      ownerId: row.claim.ownerId,
                      hostInstanceId: row.claim.hostInstanceId,
                      state: row.claim.state,
                      acquiredAt: new Date(row.claim.acquiredAtUtcMs).toISOString(),
                      leaseUntil: new Date(row.claim.leaseUntilUtcMs).toISOString(),
                      settledAt: isoOrNull(row.claim.settledAtUtcMs),
                      reason: row.claim.reason,
                    },
              slot:
                row.slot === null
                  ? null
                  : {
                      slotId: row.slot.id,
                      slotIndex: row.slot.slotIndex,
                      claimId: row.slot.claimId,
                      claimVersion: row.slot.claimVersion,
                      ownerId: row.slot.ownerId,
                      hostInstanceId: row.slot.hostInstanceId,
                      state: row.slot.state,
                      acquiredAt: new Date(row.slot.acquiredAtUtcMs).toISOString(),
                      leaseUntil: new Date(row.slot.leaseUntilUtcMs).toISOString(),
                      releasedAt: isoOrNull(row.slot.releasedAtUtcMs),
                      reason: row.slot.reason,
                    },
              activeAttempt: dispatchAttemptView(row.activeAttempt),
              latestAttempt: dispatchAttemptView(row.latestAttempt),
              attemptCount: row.attemptCount,
              createdAt: new Date(row.run.createdAtUtcMs).toISOString(),
              startedAt: isoOrNull(row.run.startedAtUtcMs),
              endedAt: isoOrNull(row.run.endedAtUtcMs),
              pauseRequestedAt: isoOrNull(row.run.pauseRequestedAtUtcMs),
            };
          },
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'dispatch-queue',
          slots: page.slots,
          records,
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listRuns(principal: unknown, input: unknown): Promise<RunListResult> {
      assertTrustedPrincipal(principal);
      const operation = 'runs.list';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId', 'batchId', 'labels', 'match', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        const selector = labelSelector({ ...object, entity: 'run', projectId }, operation);
        const filter = validateEntityLabelFilter(object, operation);
        const binding = labelCursorBinding({ kind: 'runs', projectId, featureId: selector.featureId, batchId: selector.batchId }, filter, operation);
        const request = planListRequest(filter, binding, operation);
        if (options.labelReads === undefined) throw new PublicError('unsupported', operation);
        const page = options.labelReads.listLabelRunRecords(principalProjectVisibility(principal), selector,
          { ...request, labels: filter.labels, match: filter.match });
        return { schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION, scope: 'run-list', records: page.records,
          nextCursor: page.nextId === null ? null : encodePlanListCursor(page.nextId, binding), limit: filter.limit };
      } catch (error) { throw mapToPublicError(error, { operation }); }
    },

    async getLabelCounts(principal: unknown, input: unknown): Promise<EntityLabelCountsResult> {
      assertTrustedPrincipal(principal);
      const operation = 'labels.counts';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['entity', 'projectId', 'phaseId', 'featureId', 'batchId', 'labels', 'match'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        const selector = labelSelector({ ...object, projectId }, operation);
        const filter = validateEntityLabelFilter(object, operation);
        if (options.labelReads === undefined) throw new PublicError('unsupported', operation);
        return { entity: selector.entity,
          labels: options.labelReads.countEntityLabels(principalProjectVisibility(principal), selector, filter) };
      } catch (error) { throw mapToPublicError(error, { operation }); }
    },

    async listPhases(principal: unknown, input: unknown): Promise<PhaseListResult> {
      assertTrustedPrincipal(principal);
      const operation = PHASES_LIST_OPERATION;
      try {
        // 能力与可见性先于分页/计数：受限主体对不可见项目 forbidden（与不存在
        // 项目同一错误）；全量范围下未知项目自然空页，不泄漏存在性。
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'limit', 'cursor', 'labels', 'match'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        const filter = validateEntityLabelFilter(object, operation);
        const binding = labelCursorBinding({ kind: 'phases', projectId }, filter, operation);
        const page = planReads.listPhaseRecords(
          principalProjectVisibility(principal),
          projectId,
          planListRequest(filter, binding, operation),
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'phase-list',
          records: page.records.map(toPublicPhaseRecord),
          nextCursor: page.nextId === null ? null : encodePlanListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listFeatures(principal: unknown, input: unknown): Promise<FeatureListResult> {
      assertTrustedPrincipal(principal);
      const operation = FEATURES_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'phaseId', 'limit', 'cursor', 'labels', 'match'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const phaseId = validateStableId(
          object.phaseId,
          { operation, entity: { type: 'phase' } },
          'phaseId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validateEntityLabelFilter(object, operation);
        const binding = labelCursorBinding({ kind: 'features', projectId, phaseId }, filter, operation);
        const page = planReads.listFeatureRecords(
          principalProjectVisibility(principal),
          projectId,
          phaseId,
          planListRequest(filter, binding, operation),
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'feature-list',
          records: page.records.map(toPublicFeatureRecord),
          nextCursor: page.nextId === null ? null : encodePlanListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listTasks(principal: unknown, input: unknown): Promise<TaskListResult> {
      assertTrustedPrincipal(principal);
      const operation = TASKS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId', 'limit', 'cursor', 'labels', 'match'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const featureId = validateStableId(
          object.featureId,
          { operation, entity: { type: 'feature' } },
          'featureId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validateEntityLabelFilter(object, operation);
        const binding = labelCursorBinding({ kind: 'tasks', projectId, featureId }, filter, operation);
        const page = planReads.listTaskRecords(
          principalProjectVisibility(principal),
          projectId,
          featureId,
          planListRequest(filter, binding, operation),
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'task-list',
          records: page.records.map(toPublicTaskRecord),
          nextCursor: page.nextId === null ? null : encodePlanListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-5 / F-011：工作区状态只读查询（§4：能力核验 → 身份/过滤器校验 →
    // 项目可见 → 一致读；跨项目/不存在折叠 not_found；脱敏投影在端口层）。
    async listWorkspaces(principal: unknown, input: unknown): Promise<WorkspaceListResult> {
      assertTrustedPrincipal(principal);
      const operation = 'workspaces.list';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const filter = validateWorkspaceListFilter(object, operation);
        requireProjectVisible(principal, projectId, operation);
        const binding = createWorkspaceListCursorBinding(
          { rootIdentity: dataRootIdentity, scope: { kind: 'workspaces', projectId, featureId: filter.featureId } },
          operation,
        );
        const page = workspaceReads.listWorkspaceRecords(projectId, filter.featureId, {
          afterId:
            filter.cursor === undefined
              ? null
              : decodeWorkspaceListCursor(filter.cursor, binding, operation).lastId,
          limit: filter.limit,
        });
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'workspace-list',
          records: page.records.map(toPublicWorkspaceRecord),
          nextCursor: page.nextId === null ? null : encodeWorkspaceListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getWorkspace(principal: unknown, input: unknown): Promise<WorkspaceDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = 'workspaces.get';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const featureId = validateStableId(
          object.featureId,
          { operation, entity: { type: 'feature' } },
          'featureId',
        );
        requireProjectVisible(principal, projectId, operation);
        const detail = workspaceReads.readWorkspaceDetail(projectId, featureId);
        if (detail === undefined) {
          workspaceTargetNotFound(operation, 'workspace');
        }
        return {
          workspace: toPublicWorkspaceRecord(detail.workspace),
          preparationOperation:
            detail.preparation === null ? null : toPublicWorkspaceOperationRecord(detail.preparation),
          latestOperation: detail.latest === null ? null : toPublicWorkspaceOperationRecord(detail.latest),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listWorkspaceOperations(
      principal: unknown,
      input: unknown,
    ): Promise<WorkspaceOperationListResult> {
      assertTrustedPrincipal(principal);
      const operation = 'workspace.operations.list';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const filter = validateWorkspaceListFilter(object, operation);
        requireProjectVisible(principal, projectId, operation);
        const binding = createWorkspaceListCursorBinding(
          { rootIdentity: dataRootIdentity, scope: { kind: 'workspace-operations', projectId, featureId: filter.featureId } },
          operation,
        );
        const page = workspaceReads.listWorkspaceOperationViews(projectId, filter.featureId, {
          afterId:
            filter.cursor === undefined
              ? null
              : decodeWorkspaceListCursor(filter.cursor, binding, operation).lastId,
          limit: filter.limit,
        });
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'workspace-operation-list',
          records: page.records.map(toPublicWorkspaceOperationRecord),
          nextCursor: page.nextId === null ? null : encodeWorkspaceListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getWorkspaceOperation(
      principal: unknown,
      input: unknown,
    ): Promise<WorkspaceOperationDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = 'workspace.operations.get';
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'operationId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const operationId = validateStableId(
          object.operationId,
          { operation, entity: { type: 'workspace_operation' } },
          'operationId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = workspaceReads.readWorkspaceOperationView(projectId, operationId);
        if (view === undefined) {
          workspaceTargetNotFound(operation, 'workspace_operation');
        }
        return { operation: toPublicWorkspaceOperationRecord(view) };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-6 / F-011：Work Session 只读查询（能力核验 → 身份/过滤器校验 →
    // 项目可见 → 一致读；跨项目/不存在折叠 not_found；脱敏投影在端口层；
    // 查询零写入、零事件、零续租、不触发取消或执行）。
    async listWorkRecording(principal: unknown, input: unknown): Promise<WorkRecordingPage> {
      assertTrustedPrincipal(principal);
      const operation = WORK_RECORDING_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const { raw, target } = validateWorkRecordingTarget(input, operation);
        const projectId = requireProjectId(raw.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        const recordType = raw.recordType as WorkRecordingRecordType;
        const direction = raw.direction === 'desc' ? 'desc' as const : 'asc' as const;
        const filter = validatedPlanFilter(raw, operation);
        const binding = planCursorBinding({ kind: 'work-recording', projectId,
          parentKind: target.kind, parentId: target.id, recordType,
          ...(direction === 'desc' ? { direction } : {}) }, operation);
        const after = planListRequest(filter, binding, operation);
        const page = workSessionReads.listWorkRecordingRows(projectId, target, recordType, {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation), limit: filter.limit, direction });
        if (page === undefined) workSessionTargetNotFound(operation, target.kind === 'run' ? 'session' : target.kind);
        return { schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION, scope: 'work-recording', recordType,
          records: page.records.map(publicWorkRecordingRow), limit: filter.limit,
          nextCursor: page.nextKey === null ? null : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding) };
      } catch (error) { throw mapToPublicError(error, { operation }); }
    },

    async readWorkRecordingBody(principal: unknown, input: unknown): Promise<WorkRecordingBody> {
      assertTrustedPrincipal(principal);
      const operation = WORK_RECORDING_BODY_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const { raw, target } = validateWorkRecordingTarget(input, operation, true);
        const projectId = requireProjectId(raw.projectId, operation);
        const artifactId = validateStableId(raw.artifactId, { operation }, 'artifactId');
        requireProjectVisible(principal, projectId, operation);
        const ref = workSessionReads.readWorkRecordingArtifactRef(projectId, target, artifactId);
        if (ref === undefined) workSessionTargetNotFound(operation, 'artifact');
        let artifact;
        try { artifact = await artifacts.getArtifact(projectId, artifactId); }
        catch (error) {
          if (isStorageError(error, 'not_found') || isStorageError(error, 'ownership')) workSessionTargetNotFound(operation, 'artifact');
          throw error;
        }
        if (artifact.status !== 'ready') workSessionTargetNotFound(operation, 'artifact');
        if (artifact.contentHash !== ref.contentHash || artifact.expectedHash !== ref.contentHash
          || artifact.sizeBytes !== ref.sizeBytes || artifact.locator !== ref.locator) {
          throw new PublicError('corrupt_state', operation, '记录制品索引不一致', { details: { reason: 'recording_reference_mismatch', artifactId } });
        }
        let verified;
        try { verified = await evidenceVerifier.readVerifiedContent(projectId, artifactId); }
        catch (error) {
          // P07-4 / F-002：缺失/篡改/上限/超时/未信任文件分别可诊断 + 稳定引用。
          const reason = isArtifactVerifyError(error, 'size_limit_exceeded') ? 'recording_body_size_limit'
            : isArtifactVerifyError(error, 'timeout') ? 'recording_body_timeout'
            : isArtifactVerifyError(error) && error.corruption?.kind === 'missing' ? 'recording_body_missing'
            : isArtifactVerifyError(error, 'corrupt') ? 'recording_body_corrupt'
            : 'recording_body_unavailable';
          throw new PublicError('corrupt_state', operation, '记录正文不可读取', { details: { reason, artifactId } });
        }
        if (verified.contentHash !== ref.contentHash || verified.sizeBytes !== ref.sizeBytes || verified.locator !== ref.locator) {
          throw new PublicError('corrupt_state', operation, '记录正文与引用不一致', { details: { reason: 'recording_reference_mismatch', artifactId } });
        }
        return { schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION, scope: 'work-recording-body',
          artifact: publicWorkRecordingRef(ref), content: verified.content };
      } catch (error) { throw mapToPublicError(error, { operation }); }
    },

    async listWorkSessions(principal: unknown, input: unknown): Promise<WorkSessionListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_WORK_SESSIONS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const selector = validateWorkSessionListSelector(object, operation);
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding(
          selector.parent.kind === 'run'
            ? { kind: 'run-work-sessions', projectId, runId: selector.parent.runId }
            : { kind: 'task-work-sessions', projectId, taskId: selector.parent.taskId },
          operation,
        );
        // 游标解析先于任何读取：跨父级/跨项目/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取，也不先泄漏目标存在性。
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        let page;
        if (selector.parent.kind === 'run') {
          if (workSessionReads.readRunRef(projectId, selector.parent.runId) === undefined) {
            executionScheduleTargetNotFound(operation, 'run');
          }
          page = workSessionReads.listRunWorkSessions(
            principalProjectVisibility(principal),
            projectId,
            selector.parent.runId,
            request,
          );
        } else {
          const task = planReads.readTaskRecord(selector.parent.taskId);
          if (task === undefined || task.projectId !== projectId) {
            executionScheduleTargetNotFound(operation, 'task');
          }
          page = workSessionReads.listTaskWorkSessions(
            principalProjectVisibility(principal),
            projectId,
            selector.parent.taskId,
            request,
          );
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'work-session-list',
          records: page.records.map(toPublicWorkSessionSummary),
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getWorkSession(principal: unknown, input: unknown): Promise<WorkSessionDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_WORK_SESSION_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'attemptId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const attemptId = validateStableId(
          object.attemptId,
          { operation, entity: { type: 'attempt' } },
          'attemptId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = workSessionReads.readWorkSessionDetail(projectId, attemptId);
        if (view === undefined) {
          workSessionTargetNotFound(operation, 'attempt');
        }
        // 结果证据：Session 已结算时读 resultRef；启动前拒绝场景回退到受控
        // locator 的未启动拒绝证据。正文经完整性核验读取并严格校验（含执行
        // 身份绑定）；缺失/损坏/归属错误按细分原因码 fail-closed（P07-4/F-002），
        // 绝不降级为「无证据」。
        const settlementRef =
          view.session?.resultRef ??
          view.evidence.find(
            (artifact) =>
              artifact.kind === 'runtime-settlement' &&
              artifact.status === 'ready' &&
              artifact.locator === `attempts/${view.attempt.id}/launch-rejection.json`,
          )?.id ??
          null;
        let resultEvidence: PublicWorkSessionResultEvidence | null = null;
        if (settlementRef !== null) {
          resultEvidence = await readSettlementEvidence(projectId, settlementRef, view.attempt, view.session, operation);
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'work-session',
          attempt: toPublicWorkSessionAttempt(view.attempt),
          executionState: deriveWorkSessionQueryState(view.attempt, view.session),
          session: view.session === null ? null : toPublicWorkSessionRecord(view.session),
          resultEvidence,
          occupancy: view.occupancy.map((lease) => ({
            id: lease.id,
            attemptId: lease.owner,
            runId: view.attempt.runId,
            resourceKind: lease.resourceKind,
            resourceKey: lease.resourceKey,
            state: lease.state,
            leaseUntil: new Date(lease.leaseUntilUtcMs).toISOString(),
            processIdentity: lease.processIdentity !== null,
          })),
          evidence: view.evidence.map(toPublicWorkSessionEvidenceRef),
          evidenceTruncated: view.evidenceTruncated,
          diagnostics: view.diagnostics.map(toPublicAttemptDiagnosticRecord),
          diagnosticsTruncated: view.diagnosticsTruncated,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async readWorkSessionEvidence(
      principal: unknown,
      input: unknown,
    ): Promise<WorkSessionEvidenceContent> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_WORK_SESSION_EVIDENCE_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'attemptId', 'artifactId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const attemptId = validateStableId(
          object.attemptId,
          { operation, entity: { type: 'attempt' } },
          'attemptId',
        );
        const artifactId = validateStableId(
          object.artifactId,
          { operation, entity: { type: 'artifact' } },
          'artifactId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = workSessionReads.readWorkSessionDetail(projectId, attemptId);
        if (view === undefined) {
          workSessionTargetNotFound(operation, 'attempt');
        }
        // 成员资格：同项目 ready 制品 + 受控 locator 前缀（sessions/<id>/ 或
        // attempts/<id>/）；未知/跨项目/非成员/非 ready 统一 not_found 防枚举，
        // 绝不接受任意文件路径。
        let artifact;
        try {
          artifact = await artifacts.getArtifact(projectId, artifactId);
        } catch (error) {
          if (isStorageError(error, 'not_found') || isStorageError(error, 'ownership')) {
            workSessionTargetNotFound(operation, 'artifact');
          }
          throw error;
        }
        if (
          artifact.status !== 'ready' ||
          !isWorkSessionEvidenceLocator(artifact.locator, view.session?.id ?? null, attemptId)
        ) {
          workSessionTargetNotFound(operation, 'artifact');
        }
        let verified;
        try {
          verified = await evidenceVerifier.readVerifiedContent(projectId, artifactId);
        } catch (error) {
          // P07-4 / F-002：missing/corrupt/上限/超时/未信任文件分别可诊断，
          // 携带稳定制品引用；不降级为「无证据」。
          const reason = isArtifactVerifyError(error, 'size_limit_exceeded') ? 'evidence_body_size_limit'
            : isArtifactVerifyError(error, 'timeout') ? 'evidence_body_timeout'
            : isArtifactVerifyError(error) && error.corruption?.kind === 'missing' ? 'evidence_body_missing'
            : isArtifactVerifyError(error, 'corrupt') ? 'evidence_body_corrupt'
            : 'evidence_body_unavailable';
          throw new PublicError('corrupt_state', operation, '证据完整性核验失败', {
            details: { reason, artifactId },
          });
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'work-session-evidence',
          artifact: {
            artifactId: verified.artifactId,
            kind: artifact.kind,
            mediaType: artifact.mediaType,
            contentHash: verified.contentHash,
            sizeBytes: verified.sizeBytes,
            version: artifact.version,
          },
          content: verified.content,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-7 / F-013：Task 机器证据/人审事项/有限返工链只读查询（能力核验 →
    // 身份/分页校验 → 项目可见 → 一致读；跨项目/不存在折叠 not_found；脱敏
    // 投影在端口层；查询零写入、零事件、不触发 Runtime、不扣预算）。
    async getTaskVerification(
      principal: unknown,
      input: unknown,
    ): Promise<TaskVerificationDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = TASK_VERIFICATION_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'taskId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const taskId = validateStableId(
          object.taskId,
          { operation, entity: { type: 'task' } },
          'taskId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = taskEvidenceReads.readTaskVerificationView(projectId, taskId);
        if (view === undefined) {
          executionScheduleTargetNotFound(operation, 'task');
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'task-verification',
          task: toPublicTaskEvidenceState(view.task),
          // 机器结论只反映机器事实；有效 Task passed 恒以 task.status 为准，
          // 机器 passed 绝不展示为有效 Task passed。
          machine: deriveTaskMachineConclusion(view),
          batches: view.batches.map(toPublicVerificationBatchRecord),
          batchesTruncated: view.batchesTruncated,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listTaskApprovalItems(
      principal: unknown,
      input: unknown,
    ): Promise<TaskApprovalItemListResult> {
      assertTrustedPrincipal(principal);
      const operation = TASK_APPROVAL_ITEMS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'taskId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const taskId = validateStableId(
          object.taskId,
          { operation, entity: { type: 'task' } },
          'taskId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'task-approvals', projectId, taskId }, operation);
        // 游标解析先于任何读取：跨 Task/跨项目/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取，也不先泄漏目标存在性。
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const task = planReads.readTaskRecord(taskId);
        if (task === undefined || task.projectId !== projectId) {
          executionScheduleTargetNotFound(operation, 'task');
        }
        const page = taskEvidenceReads.listTaskApprovalItemRows(
          principalProjectVisibility(principal),
          projectId,
          taskId,
          request,
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'task-approval-item-list',
          records: page.records.map(toPublicTaskApprovalItemRecord),
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listTaskReworkChain(
      principal: unknown,
      input: unknown,
    ): Promise<TaskReworkChainListResult> {
      assertTrustedPrincipal(principal);
      const operation = TASK_REWORK_CHAIN_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'taskId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const taskId = validateStableId(
          object.taskId,
          { operation, entity: { type: 'task' } },
          'taskId',
        );
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'task-rework-chain', projectId, taskId }, operation);
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const view = taskEvidenceReads.readTaskReworkView(projectId, taskId);
        if (view === undefined) {
          executionScheduleTargetNotFound(operation, 'task');
        }
        const page = taskEvidenceReads.listTaskReworkAttemptRows(
          principalProjectVisibility(principal),
          projectId,
          taskId,
          request,
        );
        // 总预算阻止原因与后继 blocked 原因从既有纯派生同一规则取得：预算判定
        // 复用 buildExecutionBudgetStatus（含 Task 代码资格上限），后继阻断复用
        // evaluateTaskDag；均是只读派生，不落第二套可写状态。
        let budgetBlockReasons: TaskReworkChainListResult['summary']['budgetBlockReasons'] = [];
        let blockedSuccessors: readonly PublicReworkSuccessorView[] = [];
        if (view.run !== null) {
          const budgetView = executionBudgetReads.readExecutionBudgetView(projectId, view.run.batchId);
          if (budgetView !== undefined) {
            const effective = mergeEffectiveSettings({
              global: budgetView.settings.global,
              project: budgetView.settings.project,
            });
            budgetBlockReasons = buildExecutionBudgetStatus(budgetView, {
              nowUtcMs: nowUtcMs(),
              maxAttemptsPerTask: effective.policies.executionLimits?.value.maxAttemptsPerTask ?? null,
            }).blockingReasons;
          }
          const scheduleView = scheduleReads.readRunScheduleView(projectId, view.run.id);
          if (scheduleView !== undefined && scheduleView.dag !== null) {
            const evaluation = evaluateTaskDag(scheduleView.dag, nowUtcMs());
            const planTasks = new Map(scheduleView.dag.plan.tasks.map((task) => [task.id, task]));
            blockedSuccessors = evaluation.tasks
              .filter((entry) => entry.dependencyIds.includes(taskId))
              .map((entry) => {
                const planTask = planTasks.get(entry.taskId);
                if (planTask === undefined) {
                  throw new TypeError('DAG 评估结果与一致读视图不一致（适配器实现缺陷）');
                }
                return { taskId: entry.taskId, status: planTask.status, reason: entry.reason };
              });
          }
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'task-rework-chain',
          records: page.records.map(toPublicReworkAttemptRecord),
          nextCursor:
            page.nextKey === null
              ? null
              : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
          summary: {
            // 代码资格已用/剩余只取持久计数与策略副本上限；基础设施错误与
            // 等待人审不显示为代码额度消耗。
            codeEligibility: buildReworkCodeEligibility(view.task),
            attempts: buildReworkAttemptTotals(view.task),
            run: view.run === null ? null : toPublicReworkRunView(view.run),
            budgetBlockReasons,
            blockedSuccessors,
          },
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-8 / F-009：Git 意图/实际提交/操作回执只读查询（能力核验 → 身份/
    // 分页校验 → 项目可见 → 一致读；跨项目/不存在折叠 not_found；脱敏投影
    // 在端口层——不含 worktree 路径/执行归属/凭据；查询零写入、零事件、
    // 不触发 Git 或执行）。
    async listGitOperations(principal: unknown, input: unknown): Promise<GitOperationListResult> {
      assertTrustedPrincipal(principal);
      const operation = GIT_OPERATIONS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(
          object,
          ['projectId', 'featureId', 'runId', 'limit', 'cursor'],
          { operation },
          'input',
        );
        const projectId = requireProjectId(object.projectId, operation);
        const parent = validateGitOperationListSelector(object, operation);
        requireProjectVisible(principal, projectId, operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding(
          parent.kind === 'feature'
            ? { kind: 'feature-git-operations', projectId, featureId: parent.featureId }
            : { kind: 'run-git-operations', projectId, runId: parent.runId },
          operation,
        );
        // 游标解析先于任何读取：跨父级/跨项目/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取，也不先泄漏目标存在性。
        const request = planListRequest(filter, binding, operation);
        const page =
          parent.kind === 'feature'
            ? (() => {
                const view = planReads.readFeaturePlanView(parent.featureId);
                if (view === undefined || view.feature.projectId !== projectId) {
                  gitOperationTargetNotFound(operation, 'feature');
                }
                return gitOperationReads.listGitOperationRecordsByFeature(
                  principalProjectVisibility(principal),
                  projectId,
                  parent.featureId,
                  request,
                );
              })()
            : (() => {
                if (workSessionReads.readRunRef(projectId, parent.runId) === undefined) {
                  gitOperationTargetNotFound(operation, 'run');
                }
                return gitOperationReads.listGitOperationRecordsByRun(
                  principalProjectVisibility(principal),
                  projectId,
                  parent.runId,
                  request,
                );
              })();
        // F-013：批量展示上下文（去重 featureId 有界读取；未装配时缺省）。
        const displays = listDisplays(projectId, page.records.map(record => record.intent.featureId));
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'git-operation-list',
          records: page.records.map(record => {
            const publicRecord = toPublicGitOperationRecord(record);
            return displays === undefined
              ? publicRecord
              : { ...publicRecord, featureDisplay: displays.get(record.intent.featureId) ?? null };
          }),
          nextCursor:
            page.nextId === null ? null : encodePlanListCursor(page.nextId, binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getGitOperation(principal: unknown, input: unknown): Promise<GitOperationDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = GIT_OPERATION_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'operationId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const operationId = validateStableId(
          object.operationId,
          { operation, entity: { type: 'git_operation' } },
          'operationId',
        );
        requireProjectVisible(principal, projectId, operation);
        const record = gitOperationReads.readGitOperationRecord(projectId, operationId);
        if (record === undefined) {
          gitOperationTargetNotFound(operation, 'git_operation');
        }
        const base = toPublicGitOperationRecord(record!);
        return {
          operation: deliveryDisplayReads === undefined
            ? base
            : { ...base, featureDisplay: readDisplay(projectId, record!.intent.featureId) },
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listGitAgentRepairs(principal: unknown, input: unknown): Promise<GitAgentRepairListResult> {
      assertTrustedPrincipal(principal);
      const operation = GIT_REPAIRS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        requireProjectVisible(principal, projectId, operation);
        if (gitAgentRepairReads === undefined) throw new PublicError('unsupported', operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'git-repairs', projectId }, operation);
        const request = planListRequest(filter, binding, operation);
        const page = gitAgentRepairReads.listGitAgentRepairs(projectId, request);
        const displays = listDisplays(projectId, page.records.map(view => view.request.featureId));
        const records = page.records.map(view => {
          const source = gitOperationReads.readGitOperationRecord(projectId, view.request.source.operationId);
          const candidateId = gitAgentRepairCommitOperationId(view.request.repairId);
          const candidate = gitOperationReads.readGitOperationRecord(projectId, candidateId);
          return toPublicGitAgentRepairRecord(view,
            source === undefined ? null : toPublicGitOperationRecord(source),
            candidate === undefined ? null : toPublicGitOperationRecord(candidate),
            displays === undefined ? undefined : (displays.get(view.request.featureId) ?? null));
        });
        const lastId = page.nextCursor;
        return { schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION, scope: 'git-repair-list', records,
          nextCursor: lastId === null ? null : encodePlanListCursor(lastId, binding), limit: filter.limit };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getGitAgentRepair(principal: unknown, input: unknown): Promise<GitAgentRepairDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = GIT_REPAIR_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'repairId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const repairId = validateStableId(object.repairId, { operation, entity: { type: 'git_operation' } }, 'repairId');
        requireProjectVisible(principal, projectId, operation);
        if (gitAgentRepairReads === undefined) throw new PublicError('unsupported', operation);
        const view = gitAgentRepairReads.readGitAgentRepair(projectId, repairId);
        if (view === undefined) throw new PublicError('not_found', operation, undefined,
          { details: { reason: 'git_agent_repair_not_found', entityType: 'git_agent_repair' } });
        const source = gitOperationReads.readGitOperationRecord(projectId, view.request.source.operationId);
        const candidate = gitOperationReads.readGitOperationRecord(projectId, gitAgentRepairCommitOperationId(repairId));
        return { repair: toPublicGitAgentRepairRecord(view,
          source === undefined ? null : toPublicGitOperationRecord(source),
          candidate === undefined ? null : toPublicGitOperationRecord(candidate),
          deliveryDisplayReads === undefined ? undefined : readDisplay(projectId, view.request.featureId)) };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getFeatureReport(principal: unknown, input: unknown): Promise<FeatureExecutionReport> {
      assertTrustedPrincipal(principal);
      const operation = FEATURE_REPORT_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const featureId = validateStableId(object.featureId, { operation, entity: { type: 'feature' } }, 'featureId');
        requireProjectVisible(principal, projectId, operation);
        if (featureReportReads === undefined) throw new PublicError('unsupported', operation);
        const view = featureReportReads.readFeatureExecutionReportView(projectId, featureId);
        if (view === undefined) featureDeliveryTargetNotFound(operation);
        const artifactsById = new Map(view.artifacts.map(a => [a.id, a]));
        const results = new Map<string, FeatureReportResultEvidence>();
        // Ready Artifact bodies are verified against the captured snapshot.
        // No mutable domain facts are reread after the read transaction ends.
        for (const detail of view.attempts) {
          if (results.has(detail.attempt.id)) continue;
          const ref = detail.session?.resultRef ?? detail.evidence.find(a =>
            a.kind === 'runtime-settlement' && a.locator === `attempts/${detail.attempt.id}/launch-rejection.json`)?.id;
          const artifact = ref == null ? undefined : artifactsById.get(ref);
          results.set(detail.attempt.id, await readAttemptResultEvidence(projectId, detail.attempt, detail.session, ref ?? null, artifact, operation));
        }
        // Old settlements recorded routing only for fallback attempts. Recover the
        // executed choice from immutable input, never from today's project settings.
        for (const detail of view.attempts) {
          const resolved = results.get(detail.attempt.id);
          if (!resolved?.evidence || resolved.evidence.kind !== 'runtime-settlement' || resolved.evidence.routing?.selected || !detail.session) continue;
          const attempt = detail.attempt;
          let strategy = attempt.inputSnapshot.runtimeFallback?.strategy ?? ('selectedStrategy' in attempt.inputSnapshot ? attempt.inputSnapshot.selectedStrategy : undefined);
          if (!strategy) {
            const ref = attempt.inputSnapshot.group.snapshot;
            const artifact = artifactsById.get(ref.artifactId);
            if (!artifact || artifact.projectId !== projectId || artifact.status !== 'ready' || artifact.contentHash !== ref.contentHash || artifact.sizeBytes !== ref.sizeBytes) continue;
            try {
              const verified = await settlementVerifier.readVerifiedContent(projectId, artifact.id);
              if (verified.contentHash !== ref.contentHash || verified.sizeBytes !== ref.sizeBytes) continue;
              const snapshot = JSON.parse(Buffer.from(verified.content).toString('utf8'));
              if (snapshot.projectId !== projectId || snapshot.featureId !== featureId || snapshot.taskId !== attempt.taskId) continue;
              const candidate = snapshot.task?.executionConfig;
              if (candidate && typeof candidate.runtime === 'string' && typeof candidate.provider === 'string' && typeof candidate.model === 'string') strategy = candidate;
            } catch { continue; }
          }
          if (!strategy || strategy.runtime !== detail.session.runtime) continue;
          const safe = (value: string) => /^[A-Za-z0-9._:-]{1,200}$/.test(value);
          if (![strategy.runtime, strategy.provider, strategy.model].every(safe)) continue;
          results.set(attempt.id, { ...resolved, evidence: { ...resolved.evidence, routing: {
            category: resolved.evidence.routing?.category ?? null,
            previousFailures: resolved.evidence.routing?.previousFailures ?? [],
            selected: { runtime: strategy.runtime, provider: strategy.provider, model: strategy.model, source: 'input_snapshot' },
          } } });
        }
        return buildFeatureExecutionReport(view, results);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-8 / F-010：Feature 分轴结果只读查询（能力核验 → 身份校验 → 项目
    // 可见 → 一致读视图重建；跨项目/不存在折叠 not_found；脱敏投影复用
    // F-013/F-009 公共形状；查询零写入、零事件、不触发 Git 或执行）。
    async getFeatureDelivery(
      principal: unknown,
      input: unknown,
    ): Promise<FeatureDeliveryDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = FEATURE_DELIVERY_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const featureId = validateStableId(
          object.featureId,
          { operation, entity: { type: 'feature' } },
          'featureId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = featureDeliveryReads.readFeatureDeliveryView(projectId, featureId);
        if (view === undefined) {
          featureDeliveryTargetNotFound(operation);
        }
        return buildFeatureDeliveryDetailResult(view);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async getBatchDelivery(
      principal: unknown,
      input: unknown,
    ): Promise<PublicBatchDeliveryResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_BATCH_DELIVERY_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'batchId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const batchId = validateStableId(object.batchId, { operation, entity: { type: 'execution_batch' } }, 'batchId');
        requireProjectVisible(principal, projectId, operation);
        if (batchDeliveryReads === undefined) throw new PublicError('unsupported', operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({ kind: 'batch-delivery', projectId, batchId }, operation);
        const request = planListRequest(filter, binding, operation);
        const view = batchDeliveryReads.readBatchDeliveryView(projectId, batchId, request);
        if (view === undefined) executionEntityNotFound(operation);
        const nextCursor = view.nextId === null ? null : encodePlanListCursor(view.nextId, binding);
        return buildBatchDeliveryResult(view, nextCursor, filter.limit);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P07-4 / F-001：按 Batch/Run/Attempt/Work Session 定位的结果诊断分页查询
    //（能力核验 → 恰一父级选择器校验 → 项目可见 → 受控游标解码先于读取 →
    // 单一一致读视图分页 → 结果证据正文按不可变快照核验；三轴区分 Runtime
    // 完成/Task 验收/Feature 交付；查询零写入、零事件、不触发 Git 或执行）。
    async listResultDiagnostics(principal: unknown, input: unknown): Promise<ResultDiagnosticsListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_RESULT_DIAGNOSTICS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, [...RESULT_DIAGNOSTICS_INPUT_KEYS], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const parent = validateResultDiagnosticsSelector(object, operation);
        requireProjectVisible(principal, projectId, operation);
        if (resultDiagnosticsReads === undefined) throw new PublicError('unsupported', operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({
          kind: 'result-diagnostics',
          projectId,
          parentKind: parent.kind,
          parentId: resultDiagnosticsParentId(parent),
        }, operation);
        // 游标解析先于任何读取：跨父级/跨项目/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取，也不先泄漏目标存在性。
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const page = resultDiagnosticsReads.readResultDiagnosticsPage(projectId, parent, request);
        if (page === undefined) {
          throw new PublicError('not_found', operation, '执行实体不存在或不可见', {
            details: { reason: 'execution_entity_not_found', entityType: parent.kind === 'batch' ? 'execution_batch' : parent.kind === 'run' ? 'run' : parent.kind === 'attempt' ? 'attempt' : 'work_session' },
          });
        }
        const observations: (BuiltResultDiagnostic['normalized'])[] = page.records.map(() => null);
        const records: PublicResultDiagnosticRecord[] = [];
        for (let index = 0; index < page.records.length; index++) {
          const row = page.records[index];
          const ref = row.session?.resultRef ?? row.evidence.find(a =>
            a.kind === 'runtime-settlement' && a.locator === `attempts/${row.attempt.id}/launch-rejection.json`)?.id ?? null;
          const artifact = ref === null ? undefined : row.evidence.find(a => a.id === ref);
          const resolution = await readAttemptResultEvidence(projectId, row.attempt, row.session, ref, artifact, operation);
          const built = buildResultDiagnosticRecord(row, resolution);
          observations[index] = built.normalized;
          records.push(built.record);
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'result-diagnostics',
          parent,
          parentFacts: page.scope,
          records,
          nextCursor: page.nextKey === null
            ? null
            : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
          eventWatermark: page.eventWatermark,
          usage: buildResultPageUsage(observations),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P07-4 / F-009：项目范围本地通知分页查询（能力核验 → 实体/状态筛选
    // 校验 → 项目可见 → 受控游标解码先于读取 → 一致读分页 → 冻结投影；
    // 查询零写入、零认领、零重试，不授予受限 Agent 管理权限）。
    async listNotifications(principal: unknown, input: unknown): Promise<NotificationDeliveryListResult> {
      assertTrustedPrincipal(principal);
      const operation = NOTIFICATIONS_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, [...NOTIFICATION_LIST_INPUT_KEYS], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const selector = validateNotificationListSelector(object, operation);
        requireProjectVisible(principal, projectId, operation);
        if (notificationReads === undefined) throw new PublicError('unsupported', operation);
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({
          kind: 'notifications',
          projectId,
          ...(selector.entity === undefined ? {} : { entityKind: selector.entity.kind, entityId: selector.entity.id }),
          ...(selector.status === undefined ? {} : { status: selector.status }),
        }, operation);
        // 游标解析先于任何读取：跨项目/跨筛选/跨根重放或篡改载荷一律
        // invalid_cursor，绝不当作从零读取。
        const after = planListRequest(filter, binding, operation);
        const decoded = after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation);
        const request = {
          after: decoded === null ? null : { eventSequence: decoded.sort, deliveryId: decoded.id },
          limit: filter.limit,
          ...(selector.entity === undefined ? {} : { entity: selector.entity }),
          ...(selector.status === undefined ? {} : { status: selector.status }),
        };
        const page = notificationReads.listNotificationDeliveries(projectId, request);
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'notifications',
          filter: {
            ...(selector.entity === undefined ? {} : { entity: selector.entity }),
            ...(selector.status === undefined ? {} : { status: selector.status }),
          },
          records: page.rows.map(row => toPublicNotificationDeliveryRecord(row, operation)),
          nextCursor: page.nextKey === null
            ? null
            : encodePlanListCursor(
              encodeExecutionListKey({ sort: page.nextKey.eventSequence, id: page.nextKey.deliveryId }),
              binding,
            ),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P07-4 / F-009：按稳定 deliveryId 查询通知详情与本地执行审计（能力
    // 核验 → 身份校验 → 项目可见 → 一致读点读；跨项目/不存在统一 not_found；
    // 损坏持久行 fail-closed corrupt_state；查询零写入）。
    async getNotificationDelivery(principal: unknown, input: unknown): Promise<NotificationDeliveryDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = NOTIFICATIONS_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'deliveryId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const deliveryId = validateStableId(
          object.deliveryId,
          { operation, entity: { type: 'notification_delivery' } },
          'deliveryId',
        );
        requireProjectVisible(principal, projectId, operation);
        if (notificationReads === undefined) throw new PublicError('unsupported', operation);
        const detail = notificationReads.readNotificationDelivery(projectId, deliveryId);
        if (detail === undefined) {
          throw new PublicError('not_found', operation, '通知投递不存在或不可见', {
            details: { reason: 'notification_delivery_not_found' },
          });
        }
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'notification',
          delivery: toPublicNotificationDeliveryRecord(detail, operation),
          attempts: detail.results.map(result => ({
            attempt: result.attempt,
            outcome: result.outcome,
            receipt: result.receipt,
            failureReason: result.failureReason,
            occurredAt: new Date(result.occurredAt).toISOString(),
          })),
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    async listExecutionResources(
      principal: unknown,
      input: unknown,
    ): Promise<ResourceListResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_RESOURCE_LIST_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'featureId', 'batchId', 'limit', 'cursor'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const featureId = object.featureId === undefined
          ? undefined
          : validateStableId(object.featureId, { operation, entity: { type: 'feature' } }, 'featureId');
        const batchId = object.batchId === undefined
          ? undefined
          : validateStableId(object.batchId, { operation, entity: { type: 'execution_batch' } }, 'batchId');
        if (featureId !== undefined && batchId !== undefined) {
          throw new PublicError('invalid_input', operation, undefined, {
            details: { field: 'selector', reason: 'conflicting_scope' },
          });
        }
        requireProjectVisible(principal, projectId, operation);
        if (featureId !== undefined) {
          const feature = planReads.readFeaturePlanView(featureId);
          if (feature === undefined || feature.feature.projectId !== projectId) planEntityNotFound(operation, 'feature');
        }
        if (batchId !== undefined && executionBudgetReads.findExecutionBatchRecord(projectId, batchId) === undefined) {
          executionEntityNotFound(operation);
        }
        const filter = validatedPlanFilter(object, operation);
        const binding = planCursorBinding({
          kind: 'execution-resources',
          projectId,
          ...(featureId === undefined ? {} : { featureId }),
          ...(batchId === undefined ? {} : { batchId }),
        }, operation);
        const after = planListRequest(filter, binding, operation);
        const request = {
          after: after.afterId === null ? null : decodeExecutionListKey(after.afterId, operation),
          limit: filter.limit,
        };
        const page = executionControlReads.listFeatureResourceRecords(
          projectId,
          request,
          {
            ...(featureId === undefined ? {} : { featureId }),
            ...(batchId === undefined ? {} : { batchId }),
          },
        );
        return {
          schemaVersion: WIRE_MESSAGE_SCHEMA_VERSION,
          scope: 'execution-resources',
          records: page.records.map(toPublicExecutionResourceRecord),
          nextCursor: page.nextKey === null
            ? null
            : encodePlanListCursor(encodeExecutionListKey(page.nextKey), binding),
          limit: filter.limit,
        };
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P05-6 / F-005：固定成果/基线/顺序/阻塞原因只读投影；查询不触发
    // Git、Runtime、租约或事件写入。
    async getIntegrationPlan(
      principal: unknown,
      input: unknown,
    ): Promise<IntegrationPlanQueryResult> {
      assertTrustedPrincipal(principal);
      const operation = INTEGRATION_PLAN_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'integrationId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const integrationId = validateStableId(
          object.integrationId,
          { operation, entity: { type: 'integration_plan' } },
          'integrationId',
        );
        requireProjectVisible(principal, projectId, operation);
        if (integrationPlanReads === undefined) throw new PublicError('unsupported', operation);
        const view = integrationPlanReads.readIntegrationPlanView(projectId, integrationId);
        if (view === undefined) {
          throw new PublicError('not_found', operation, '集成计划不存在或不可见', {
            details: { reason: 'integration_plan_not_found' },
          });
        }
        // F-013：展示上下文（后继 + 全部前置，一次有界批量读取；未装配时缺省）。
        let displayView: typeof view.display;
        if (deliveryDisplayReads !== undefined) {
          const ids = [view.plan.successorFeatureId, ...view.predecessors.map(predecessor => predecessor.featureId)];
          const found = deliveryDisplayReads.listFeatureDeliveryDisplays(projectId, ids);
          const successor = found.get(view.plan.successorFeatureId);
          if (successor !== undefined) {
            displayView = {
              successor,
              predecessors: view.predecessors.map(predecessor => {
                const display = found.get(predecessor.featureId);
                return {
                  featureId: predecessor.featureId,
                  displayCode: display?.displayCode ?? null,
                  title: display?.title ?? predecessor.featureId,
                };
              }),
            };
          }
        }
        return buildIntegrationPlanQueryResult(displayView === undefined ? view : { ...view, display: displayView });
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // → 一致读视图重建；跨项目/不存在折叠 not_found；持久状态与原因原样，
    // 不以日志推断完成；查询零写入、零事件、零唤醒，重复读取不增加计数）。
    async getRunControl(principal: unknown, input: unknown): Promise<RunControlDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_RUN_CONTROL_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'runId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const runId = validateStableId(
          object.runId,
          { operation, entity: { type: 'run' } },
          'runId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = executionControlReads.readRunControlView(projectId, runId);
        if (view === undefined) {
          executionScheduleTargetNotFound(operation, 'run');
        }
        return buildRunControlDetailResult(view);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-9 / F-013：Batch 控制进度只读查询（子 Run/Attempt 有界扫描；超限
    // 置 truncated；其余纪律与 execution.run.control.get 相同）。
    async getBatchControl(principal: unknown, input: unknown): Promise<BatchControlDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_BATCH_CONTROL_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'batchId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const batchId = validateStableId(
          object.batchId,
          { operation, entity: { type: 'execution_batch' } },
          'batchId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = executionControlReads.readBatchControlView(projectId, batchId);
        if (view === undefined) {
          executionEntityNotFound(operation);
        }
        return buildBatchControlDetailResult(view);
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },

    // P03-9 / F-013：恢复与 retryFinal 诊断只读查询（finalization scope 来自
    // 持久 input_snapshot；续接记录来自已校验 Attempt 输入；累计预算与分轴
    // 事实复用同一持久事实源；用量未知恒 null 不以 0 冒充；重复查询零副作用）。
    async getRunRecovery(principal: unknown, input: unknown): Promise<RunRecoveryDetailResult> {
      assertTrustedPrincipal(principal);
      const operation = EXECUTION_RUN_RECOVERY_GET_OPERATION;
      try {
        requireCapability(principal, 'project.read', operation);
        const object = requirePlainObject(input, { operation }, 'input');
        rejectUnknownKeys(object, ['projectId', 'runId'], { operation }, 'input');
        const projectId = requireProjectId(object.projectId, operation);
        const runId = validateStableId(
          object.runId,
          { operation, entity: { type: 'run' } },
          'runId',
        );
        requireProjectVisible(principal, projectId, operation);
        const view = executionControlReads.readRunRecoveryView(projectId, runId);
        if (view === undefined) {
          executionScheduleTargetNotFound(operation, 'run');
        }
        const result = buildRunRecoveryDetailResult(view);
        if (view.run.status === 'paused' && view.run.purpose === 'execute' && view.finalization === null && options.executionPreflight) {
          const issues = await options.executionPreflight(projectId, [view.run.featureId]);
          const blockedBy = issues.length ? ['preflight_failed'] : [];
          if (view.batch.budgetSnapshot.batch.maxTokenTotal !== undefined || view.batch.budgetSnapshot.batch.maxCostTotal !== undefined) {
            blockedBy.push('budget_usage_unconfirmed');
          }
          if (blockedBy.length) return { ...result, startup: { ...result.startup,
            nextSteps: result.startup.nextSteps.map(step => step.action === 'execution.resume'
              ? {...step,executable:false,blockedBy:[...new Set([...step.blockedBy,...blockedBy])]} : step) } };
        }
        return result;
      } catch (error) {
        throw mapToPublicError(error, { operation });
      }
    },
  };
}
