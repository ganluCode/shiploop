/**
 * P03-1 / F-002 计划结构 SQLite 适配器（adapters 层）：phases/features/tasks/
 * task_dependencies 的同会话同步插入原语，供原子命令事务在同一 BEGIN IMMEDIATE
 * 内组合使用（ports/plan-store.ts 契约）。
 *
 * 不变量：
 * - 写原语只允许在写事务内调用（唯一事务由原子命令事务拥有）；事务内不执行
 *   文件流、SDK、Git、网络或长检查；
 * - 输入一律 unknown，先经 ports 校验器再持久化：校验失败发生在任何 SQL 之前，
 *   真实库中没有半条记录；
 * - 归属核验在同一事务内以绑定参数查询完成：项目/父级缺失 → not_found；
 *   跨项目父级、跨 Feature 依赖 → ownership；DDL 外键/复合外键作为防御纵深兜底
 *   （SQLITE_CONSTRAINT 映射为结构化错误，不泄漏 SQL 原文）；
 * - 重复身份/重复边以事务内存在性检查给出结构化 conflict（写入被串行化，无
 *   check-then-insert 竞争窗口），唯一索引兜底；
 * - 环检测在事务内加载同 Feature 既有边 + 新边后 DFS 复核（DDL 无法表达环约束）；
 * - Phase/Feature 稳定 ID 由适配器生成 UUID v4；Task 保留计划作者稳定 ID；
 *   时间为注入的 UTC 毫秒，创建 revision=1；JSON 列只写入经校验的结构化 JSON；
 * - 读取映射对持久 JSON 重新解析，损坏 JSON 以 kind='corrupt' 拒绝，不作为
 *   有效记录返回；不泄漏驱动会话或 ORM 类型。
 */
import { validatePhaseMutationInput } from '../../ports/phase-lifecycle.js';
import { validateFeaturePhaseMoveInput } from '../../ports/feature-phase.js';
import { entityLabelCondition } from './entity-label-condition.js';
import { randomUUID } from 'node:crypto';
import { countHeldBatchDeliveryLeases, countUnconfirmedBatchDeliveryWriters } from './batch-delivery-closeout.js';
import { createFeatureBranchName } from '../../ports/git-naming.js';
import type Database from 'better-sqlite3';
import { StorageError } from '../../ports/errors.js';
import type { StorageEntityRef } from '../../ports/errors.js';
import { readVerificationPolicySnapshot } from './verification-policy-snapshots.js';
import {
  assertNoDependencyCycle,
  validateCreateFeatureInput,
  validateCreatePhaseInput,
  validateCreateTaskDependencyInput,
  validateCreateTaskInput,
  validateInsertPlanApprovalInput,
  validatePlanEventAppend,
  validateReplaceFeaturePlanInput,
  validateUpdateFeaturePlanStatusInput,
  validateTaskApprovalItemInput,
  validateUpdatePlanEntityLabelsInput,
  validateUpdateTaskStrategyInput,
} from '../../ports/plan-store.js';
import type {
  FeaturePlanReplaceResult,
  FeaturePlanSnapshot,
  FeatureRecord,
  PhaseRecord,
  PlanApprovalRecord,
  TaskApprovalItemInput,
  TaskApprovalItemInsertResult,
  TaskApprovalItemRecord,
  TaskApprovalItemDecisionInput,
  TaskDependencyRecord,
  TaskRecord,
} from '../../ports/plan-store.js';
import { validateFeatureDagUpdateInput, edgeKey, featureDagUpdateGraphError } from '../../ports/feature-dag-update.js';
import type { PlanArtifactRef, PlanComplexity } from '../../ports/feature-plan.js';
import { normalizeTaskLanguages } from '../../ports/task-languages.js';
import type { FeatureDependencyRecord } from '../../ports/feature-dag.js';
import type { FeatureDagUpdateResult } from '../../ports/feature-dag-update.js';
import { validateFeatureDag, evaluateFeatureDag } from '../../ports/feature-dag.js';
import { featureDagEdgeEvidenceKey } from '../../ports/feature-dag.js';
import { readFeatureDagIntegrationEvidenceInView } from './feature-dag-integration-projection.js';
import type { ArtifactInputRef } from '../../ports/artifact-store.js';
import { assertPrincipalVisibility, PLAN_LIST_MAX_LIMIT } from '../../ports/queries.js';
import type {
  FeatureApprovalsView,
  FeaturePlanView,
  PhaseFeatureGraphView,
  PlanListRequest,
  PlanRecordPage,
} from '../../ports/queries.js';
import type { ExecutionInputPreparationView } from '../../ports/execution-input-prepare.js';
import { ACTIVE_EXECUTION_STATUSES } from '../../ports/execution-preview.js';
import type {
  ExecutionPreviewMemberView,
  ExecutionPreviewResolvedInput,
  ExecutionPreviewSelection,
  ExecutionPreviewScopeView,
  ExecutionPreviewView,
} from '../../ports/execution-preview.js';
import type {
  TaskStrategyReapplicationReadView,
  TaskStrategyReapplicationTaskFact,
} from '../../ports/task-strategy-preview.js';
import type { ProjectStatus } from '../../ports/state-store.js';
import { validateSha256Digest, validateStableId } from '../../ports/validation.js';
import type { ProjectProfileStore } from '../../ports/project-profile-store.js';
import { computeProfileConfirmationDigest, validateProfileModuleSelection } from '../../ports/project-profile.js';
import type { ProfileExecutionSnapshot } from '../../ports/project-profile.js';
import { parseStoredSettingsPayload } from '../../ports/settings-schema.js';
import type { SqliteStorageSession } from './session.js';
import { transactSqliteConsistentRead, visibilityCondition } from './state-store.js';

export interface SqlitePlanStoreOptions {
  /** P06-1：与计划一致读视图共用的画像权威读取端口。 */
  readonly profileStore?: ProjectProfileStore;
  /** UTC 毫秒时钟（默认 Date.now）；测试注入以获得确定性时间。 */
  readonly nowUtcMs?: () => number;
}

interface PhaseSqlRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly title: string;
  readonly status: string;
  readonly description: string | null;
  readonly labels: string;
}

interface FeatureSqlRow {
  readonly branch_name: string | null;
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly phase_id: string;
  readonly title: string;
  readonly status: string;
  readonly plan_status: string;
  readonly delivery_status: string;
  readonly description: string | null;
  readonly labels: string;
  readonly source_refs: string;
  readonly plan_digest: string | null;
}

interface TaskSqlRow {
  readonly languages: string;
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly feature_id: string;
  readonly title: string;
  readonly status: string;
  readonly complexity: string | null;
  readonly description: string | null;
  readonly labels: string;
  readonly acceptance: string;
  readonly requirements_refs: string;
  readonly execution_config: string;
  readonly config_source: string;
  readonly config_source_key: string | null;
}

export interface TaskApprovalItemSqlRow {
  readonly id: string; readonly created_at: number; readonly project_id: string;
  readonly feature_id: string; readonly task_id: string; readonly revision: number;
  readonly updated_at: number; readonly kind: string; readonly description: string;
  readonly responsible_party: string; readonly plan_digest: string; readonly code_digest: string | null;
  readonly artifact_refs: string; readonly status: string; readonly created_by: string;
  readonly decision: string | null; readonly decision_actor: string | null; readonly decision_reason: string | null;
  readonly decision_code_digest: string | null; readonly decision_artifact_refs: string; readonly decided_at: number | null;
}

interface FeatureDependencySqlRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly phase_id: string;
  readonly feature_id: string;
  readonly depends_on_id: string;
  readonly code_baseline_ref: string | null;
}

interface TaskDependencySqlRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly feature_id: string;
  readonly task_id: string;
  readonly depends_on_id: string;
}

interface ApprovalSqlRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly subject_type: string;
  readonly subject_id: string;
  readonly subject_digest: string;
  /** P03-2 / F-003 迁移 v8：决策绑定的适用检查政策身份摘要（v7 遗留为 NULL）。 */
  readonly check_policy_digest: string | null;
  readonly status: string;
  readonly decision_actor: string | null;
  readonly reason: string | null;
  readonly decided_at: number | null;
}

const SELECT_PHASE =
  'SELECT id, created_at, project_id, revision, updated_at, title, status, description, labels FROM phases';
const SELECT_FEATURE =
  'SELECT id, created_at, project_id, revision, updated_at, phase_id, title, status, plan_status, ' +
  'description, labels, source_refs, plan_digest, delivery_status, branch_name FROM features';
const SELECT_TASK =
  'SELECT id, created_at, project_id, revision, updated_at, feature_id, title, status, complexity, ' +
  'description, labels, languages, acceptance, requirements_refs, execution_config, config_source, config_source_key FROM tasks';
const SELECT_TASK_DEPENDENCY =
  'SELECT id, created_at, project_id, feature_id, task_id, depends_on_id FROM task_dependencies';
const SELECT_APPROVAL =
  'SELECT id, created_at, project_id, revision, updated_at, subject_type, subject_id, ' +
  'subject_digest, check_policy_digest, status, decision_actor, reason, decided_at FROM approvals';

/** F-007 纯标签编辑目标映射（冻结表名/SELECT；非用户输入，查询均绑定参数）。 */
const LABELS_EDIT_TARGET_SPECS: Readonly<
  Record<'phase' | 'feature' | 'task', { readonly table: string; readonly select: string }>
> = Object.freeze({
  phase: Object.freeze({ table: 'phases', select: SELECT_PHASE }),
  feature: Object.freeze({ table: 'features', select: SELECT_FEATURE }),
  task: Object.freeze({ table: 'tasks', select: SELECT_TASK }),
});

function isSqliteConstraintError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    ((error as { code?: unknown }).code as string).startsWith('SQLITE_CONSTRAINT')
  );
}

/** 同会话同步原语集合：供原子命令事务复用，绝不嵌套 Promise/事务。 */
export interface SqlitePlanAccess {
  insertPhaseInTransaction(input: unknown): PhaseRecord;
  updatePhaseInTransaction(input: unknown): PhaseRecord;
  moveFeaturePhaseInTransaction(input: unknown): FeatureRecord;
  updateFeatureDagInTransaction(input: unknown): FeatureDagUpdateResult;
  insertFeatureInTransaction(input: unknown): FeatureRecord;
  insertTaskInTransaction(input: unknown): TaskRecord;
  insertTaskDependencyInTransaction(input: unknown): TaskDependencyRecord;
  /**
   * P03-1 / F-007：纯标签 CAS 编辑（单语句条件 UPDATE；缺失 not_found、
   * 跨项目 ownership、revision 不匹配 conflict）。
   */
  updatePlanEntityLabelsInTransaction(input: unknown): PhaseRecord | FeatureRecord | TaskRecord;
  /** F-004：计划域事件追加（脱敏 payload；与业务行/回执同一事务组合）。 */
  appendPlanEventInTransaction(input: unknown): void;
  /** F-005：同项目读取目标 Phase（缺失 not_found、跨项目 ownership）。 */
  getPhaseInTransaction(projectId: string, phaseId: string): PhaseRecord;
  /** F-005：同项目 ready 制品有效输入引用（与 ArtifactStore 同一契约语义）。 */
  getArtifactInputRefInTransaction(projectId: string, artifactId: string): ArtifactInputRef;
  /** F-005：既有任务 → 所属 Feature 解析（仅返回存在行）。 */
  getTaskFeatureLinksInTransaction(taskIds: readonly string[]): ReadonlyMap<string, string>;
  /** F-008：判断 coding Task 是否已有 Attempt/预算/人审历史，禁止不安全删除。 */
  hasTaskExecutionHistoryInTransaction(projectId: string, taskIds: readonly string[]): ReadonlySet<string>;
  /** F-008：修订事务内读取 Feature 计划快照（缺失 not_found、跨项目 ownership）。 */
  getFeaturePlanInTransaction(projectId: string, featureId: string): FeaturePlanSnapshot;
  /**
   * P03-2 / F-001：策略编辑事务内读取目标 Task（缺失 not_found、跨项目
   * ownership 抛出，零写入）。
   */
  getTaskInTransaction(projectId: string, taskId: string): TaskRecord;
  insertTaskApprovalItemInTransaction(input: unknown): TaskApprovalItemInsertResult;
  listTaskApprovalItemsInTransaction(projectId: string, taskId: string): readonly TaskApprovalItemRecord[];
  decideTaskApprovalItemInTransaction(input: TaskApprovalItemDecisionInput): TaskApprovalItemRecord;
  /**
   * P03-2 / F-001：Task 策略副本 CAS 编辑（单语句条件 UPDATE；缺失 not_found、
   * 跨项目 ownership、revision 不匹配 conflict）。
   */
  updateTaskStrategyInTransaction(input: unknown): TaskRecord;
  /**
   * P03-2 / F-002：按主体身份查既设计划决策（只读；subjectType 冻结
   * feature_plan；F-003 起决策身份 = (subjectDigest, checkPolicyDigest) 复合，
   * 同主体同身份至多一条决策，未决策返回 undefined）。
   */
  findPlanApprovalInTransaction(
    projectId: string,
    featureId: string,
    subjectDigest: string,
    checkPolicyDigest: string,
  ): PlanApprovalRecord | undefined;
  /**
   * P03-2 / F-003：列出目标 Feature 的全部计划决策记录（事务内只读；稳定
   * 排序 decided_at → id；供有效批准核验在写事务内复用同一权威视图）。
   */
  listPlanApprovalsInTransaction(
    projectId: string,
    featureId: string,
  ): readonly PlanApprovalRecord[];
  /**
   * P03-2 / F-002：插入已决定（approved/rejected）计划决策记录（insert-only；
   * 缺失 not_found、跨项目 ownership、同主体同身份已有决策 conflict）。
   */
  insertPlanApprovalInTransaction(input: unknown): PlanApprovalRecord;
  /**
   * P03-2 / F-002：Feature 计划审批状态 CAS 更新（单语句条件 UPDATE 只触达
   * plan_status/revision/updated_at；缺失 not_found、跨项目 ownership、
   * revision 不匹配 conflict）。
   */
  updateFeaturePlanStatusInTransaction(input: unknown): FeatureRecord;
  /**
   * P03-1 / F-008：实质计划修订整体替换（同一写事务内原子生效）。既有成员
   * 按稳定 ID 保留身份与策略副本，新成员携带创建策略副本，被移除成员与
   * 全部旧边删除；Feature 聚合一次 CAS 一次递增。
   */
  replaceFeaturePlanInTransaction(input: unknown): FeaturePlanReplaceResult;
  /**
   * F-006 查询读取：单行详情（未命中 undefined；不在写事务内调用）。
   * 可见性折叠由应用层统一处理，本层不区分不存在与跨项目。
   */
  readPhaseRecord(phaseId: unknown): PhaseRecord | undefined;
  /** F-006：Phase + Feature DAG + Task 计数/活动范围的单一一致读视图。 */
  readPhaseGraphView(projectId: unknown, phaseId: unknown): PhaseFeatureGraphView | undefined;
  readTaskRecord(taskId: unknown): TaskRecord | undefined;
  readTaskStrategyReapplicationView(
    projectId: unknown,
    taskIds: readonly unknown[],
  ): TaskStrategyReapplicationReadView;
  /** F-002：确认命令在同一 BEGIN IMMEDIATE 内重读预览事实。 */
  readTaskStrategyReapplicationViewInTransaction(
    projectId: unknown,
    taskIds: readonly unknown[],
  ): TaskStrategyReapplicationReadView;
  /** F-006：Feature + 全部 Task + 全部依赖边（单一 DEFERRED 读事务一致视图）。 */
  readFeaturePlanView(featureId: unknown): FeaturePlanView | undefined;
  /** P03-2 / F-002：Feature + 全部计划决策记录（单一 DEFERRED 读事务一致视图）。 */
  readFeatureApprovalsView(featureId: unknown): FeatureApprovalsView | undefined;
  /**
   * P03-2 / F-006：执行输入准备一致读视图（Feature + 全部 Task + 全部依赖边 +
   * 全部决策记录 + 全局/项目当前配置；单一 DEFERRED 读事务内取得）。目标
   * Feature 缺失返回 undefined；跨项目抛 StorageError(ownership)（与写事务内
   * getFeaturePlan 同一判定）；嵌套于写事务内调用是编程错误（TypeError）。
   */
  readExecutionInputPreparationView(
    projectId: string,
    featureId: string,
  ): ExecutionInputPreparationView | undefined;
  /**
   * P03-3 / F-004：执行预览一致读视图（项目状态/绑定/Phase/Feature/全部
   * Task/依赖边/决策记录/全局与项目配置/必需输入解析/同 Feature 活动 Run/
   * 同 Phase 活动 Batch/基线占用；单一 DEFERRED 读事务内取得）。目标
   * Feature 缺失返回 undefined；跨项目抛 StorageError(ownership)；嵌套于
   * 写事务内调用是编程错误（TypeError）。
   */
  /** P05-3 / F-002：Phase/显式 Feature 选择与 DAG 闭包的一致读视图。 */
  readExecutionPreviewScopeView(
    projectId: string,
    selection: ExecutionPreviewSelection,
  ): ExecutionPreviewScopeView | undefined;
  readExecutionPreviewView(projectId: string, featureId: string): ExecutionPreviewView | undefined;
  readExecutionPreviewView(projectId: string, selection: ExecutionPreviewSelection): ExecutionPreviewScopeView | undefined;
  /** F-006 层级列表：可见范围谓词下推 + 稳定 id 升序键集分页（先收窄再分页）。 */
  listPhaseRecords(
    visibility: unknown,
    projectId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<PhaseRecord>;
  listFeatureRecords(
    visibility: unknown,
    projectId: unknown,
    phaseId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<FeatureRecord>;
  listTaskRecords(
    visibility: unknown,
    projectId: unknown,
    featureId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<TaskRecord>;
}

function parseJsonColumn(text: string, operation: string, reason: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new StorageError('corrupt', operation, `${operation}: 计划结构持久 JSON 列损坏`, {
      details: { reason },
      cause,
    });
  }
}

/**
 * P03-7 / F-013：人审事项行 → TaskApprovalItemRecord（fail-closed：损坏行抛
 * corrupt，不泄漏原始内容）；导出供只读查询窄端口复用，不建第二套映射规则。
 */
export function taskApprovalItemFromRow(row: TaskApprovalItemSqlRow): TaskApprovalItemRecord {
  const operation = 'PlanStore.readTaskApprovalItem';
  const refs = parseJsonColumn(row.artifact_refs, operation, 'invalid_artifact_refs_json');
  if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'object' || ref === null)) {
    throw new StorageError('corrupt', operation, '人审事项 Artifact 引用损坏');
  }
  if (row.kind !== 'block' && row.kind !== 'approval' || !['pending', 'approved', 'rejected', 'unblocked'].includes(row.status)) {
    throw new StorageError('corrupt', operation, '人审事项状态损坏');
  }
  const decisionRefs = parseJsonColumn(row.decision_artifact_refs, operation, 'invalid_decision_artifact_refs_json');
  if (!Array.isArray(decisionRefs) || decisionRefs.some((ref) => typeof ref !== 'object' || ref === null)) {
    throw new StorageError('corrupt', operation, '人审事项决定制品引用损坏');
  }
  const decision = row.decision === null ? null : row.decision as TaskApprovalItemRecord['decision'];
  if (decision !== null && decision !== 'approve' && decision !== 'reject' && decision !== 'unblock') {
    throw new StorageError('corrupt', operation, '人审事项决定损坏');
  }
  const expectedDecision = row.status === 'pending' ? null : row.status === 'approved' ? 'approve' : row.status === 'rejected' ? 'reject' : 'unblock';
  if (decision !== expectedDecision || (decision === null && (row.decision_actor !== null || row.decided_at !== null))
    || (decision !== null && (row.decision_actor === null || row.decided_at === null))) {
    throw new StorageError('corrupt', operation, '人审事项决定绑定损坏');
  }
  return {
    id: row.id, projectId: row.project_id, featureId: row.feature_id, taskId: row.task_id,
    revision: row.revision, kind: row.kind as TaskApprovalItemRecord['kind'], description: row.description,
    responsibleParty: row.responsible_party, planDigest: row.plan_digest,
    codeDigest: row.code_digest,
    artifactRefs: refs as TaskApprovalItemRecord['artifactRefs'], status: row.status as TaskApprovalItemRecord['status'],
    createdBy: row.created_by, decision, decisionActor: row.decision_actor, decisionReason: row.decision_reason,
    decisionCodeDigest: row.decision_code_digest,
    decisionArtifactRefs: decisionRefs as TaskApprovalItemRecord['decisionArtifactRefs'], decidedAtUtcMs: row.decided_at,
    createdAtUtcMs: row.created_at, updatedAtUtcMs: row.updated_at,
  };
}

export function createSqlitePlanAccess(
  session: SqliteStorageSession,
  options: SqlitePlanStoreOptions = {},
): SqlitePlanAccess {
  const nowUtcMs = options.nowUtcMs ?? Date.now;
  const profileStore = options.profileStore;

  function readExecutionProfileSnapshot(projectId: string, operation: string): ProfileExecutionSnapshot | null | undefined {
    if (profileStore === undefined) return undefined;
    const profiles = profileStore.listProjectProfiles(projectId);
    let current = null;
    for (let index = profiles.length - 1; index >= 0; index -= 1) {
      if (profiles[index]!.profile.status === 'confirmed') {
        current = profiles[index]!;
        break;
      }
    }
    if (current === null) return null;
    const catalog = profileStore.listCapabilityModules(projectId).map((row) => row.module);
    validateProfileModuleSelection(current.profile, catalog);
    const moduleKeys = new Set<string>();
    const modules = current.profile.modules.flatMap((binding) => [
      { id: binding.id, version: binding.version, reason: 'confirmed_profile_scope_match' },
      ...binding.capabilityRefs.map((reference) => {
        const separator = reference.lastIndexOf('@');
        return separator > 0
          ? { id: reference.slice(0, separator), version: reference.slice(separator + 1), reason: 'confirmed_profile_dependency' }
          : null;
      }).filter((value): value is { id: string; version: string; reason: string } => value !== null),
    ]).filter((module) => {
      const key = `${module.id}@${module.version}`;
      if (moduleKeys.has(key)) return false;
      moduleKeys.add(key);
      return true;
    }).sort((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`));
    if (current.profile.confirmedBy === null) return null;
    return {
      schemaVersion: 1,
      profileVersion: current.profile.version,
      profileDigest: current.profileDigest,
      confirmationDigest: computeProfileConfirmationDigest({
        projectId,
        profileVersion: current.profile.version,
        profileDigest: current.profileDigest,
        confirmedBy: current.profile.confirmedBy,
      }),
      modules,
    };
  }
  function assertOpen(operation: string): void {
    if (!session.isOpen()) {
      throw new Error(`SQLite 存储会话已关闭，拒绝继续操作（operation: ${operation}）`);
    }
  }

  function assertInTransaction(operation: string): void {
    if (!session.database.inTransaction) {
      throw new TypeError(`${operation}: 计划结构写原语必须位于写事务内（原子命令事务拥有唯一事务）`);
    }
  }

  function notFound(operation: string, entity: StorageEntityRef, message: string): StorageError {
    return new StorageError('not_found', operation, `${operation}: ${message}`, { entity });
  }

  function ownership(operation: string, entity: StorageEntityRef, message: string): StorageError {
    return new StorageError('ownership', operation, `${operation}: ${message}`, { entity });
  }

  function conflict(
    operation: string,
    message: string,
    entity: StorageEntityRef,
    details: Record<string, unknown>,
  ): StorageError {
    return new StorageError('conflict', operation, `${operation}: ${message}`, { entity, details });
  }

  function parseLabels(text: string, operation: string): string[] {
    const parsed = parseJsonColumn(text, operation, 'invalid_labels_json');
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new StorageError('corrupt', operation, `${operation}: labels 列不是字符串数组`, {
        details: { reason: 'invalid_labels_json' },
      });
    }
    return parsed as string[];
  }

  function parseTaskLanguages(text: string, operation: string): string[] {
    const parsed = parseJsonColumn(text, operation, 'invalid_languages_json');
    try {
      const normalized = normalizeTaskLanguages(parsed, { operation });
      if (JSON.stringify(normalized) === JSON.stringify(parsed)) return normalized;
    } catch (error) {
      if (!(error instanceof StorageError) || error.kind !== 'validation') throw error;
    }
    throw new StorageError('corrupt', operation, 'tasks.languages 列不是规范化的语言数组', {
      details: { reason: 'invalid_languages_json' },
    });
  }

  function parseArtifactRefs(text: string, operation: string, reason: string): PlanArtifactRef[] {
    const parsed = parseJsonColumn(text, operation, reason);
    if (!Array.isArray(parsed)) {
      throw new StorageError('corrupt', operation, `${operation}: 引用列不是 JSON 数组`, {
        details: { reason },
      });
    }
    return parsed as PlanArtifactRef[];
  }

  /** 防御纵深：端口核验未命中时由 DDL（FK/复合外键/CHECK）兜底拒写，映射为结构化错误；
   * 触发器 ABORT（仅测试故障注入/库外装置产生）与非约束异常原样抛出，公开映射为 internal。 */
  function mapConstraintError(
    error: unknown,
    operation: string,
    entity: StorageEntityRef,
    kind: 'phase' | 'feature' | 'task' | 'task_dependency' | 'approval',
  ): StorageError {
    const code = isSqliteConstraintError(error) ? error.code : '';
    if (code.startsWith('SQLITE_CONSTRAINT_UNIQUE')) {
      return conflict(operation, '重复身份或重复依赖边（唯一约束拒绝）', entity, {
        reason: `${kind}_already_exists`,
      });
    }
    if (
      code === 'SQLITE_CONSTRAINT_CHECK' ||
      code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
      code === 'SQLITE_CONSTRAINT_NOTNULL'
    ) {
      return new StorageError('validation', operation, `${operation}: 输入违反存储约束（外键/CHECK 兜底）`, {
        entity,
        details: { reason: `${kind}_constraint_rejected`, sqliteCode: code },
        cause: error,
      });
    }
    throw error;
  }

  /** 事务内项目存在性核验（绑定参数；缺失 → not_found）。 */
  function assertProjectExists(
    db: Database.Database,
    operation: string,
    projectId: string,
    entity: StorageEntityRef,
  ): void {
    const row = db
      .prepare<[string], { id: string }>('SELECT id FROM projects WHERE id = ?')
      .get(projectId);
    if (row === undefined) {
      throw notFound(operation, entity, `项目 ${projectId} 不存在`);
    }
  }

  function phaseFromRow(row: PhaseSqlRow): PhaseRecord {
    const operation = 'PlanStore.readPhase';
    if (row.status !== 'open' && row.status !== 'closed' && row.status !== 'archived') {
      throw new StorageError('corrupt', operation, 'phases.status 列不是合法枚举值', {
        entity: { type: 'phase', id: row.id },
        details: { reason: 'invalid_status' },
      });
    }
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      description: row.description,
      labels: parseLabels(row.labels, operation),
      status: row.status,
      revision: row.revision,
      createdAtUtcMs: row.created_at,
      updatedAtUtcMs: row.updated_at,
    };
  }

  function featureFromRow(row: FeatureSqlRow): FeatureRecord {
    const operation = 'PlanStore.readFeature';
    const featureStatuses = [
      'draft',
      'ready',
      'running',
      'awaiting_approval',
      'completed',
      'partial',
      'failed',
    ] as const;
    const planStatuses = ['draft', 'pending_approval', 'approved'] as const;
    if (!featureStatuses.includes(row.status as (typeof featureStatuses)[number])) {
      throw new StorageError('corrupt', operation, 'features.status 列不是合法枚举值', {
        entity: { type: 'feature', id: row.id },
        details: { reason: 'invalid_status' },
      });
    }
    if (!planStatuses.includes(row.plan_status as (typeof planStatuses)[number])) {
      throw new StorageError('corrupt', operation, 'features.plan_status 列不是合法枚举值', {
        entity: { type: 'feature', id: row.id },
        details: { reason: 'invalid_plan_status' },
      });
    }
    if (!['not_requested', 'pending', 'succeeded', 'failed'].includes(row.delivery_status)) {
      throw new StorageError('corrupt', operation, 'features.delivery_status 列不是合法枚举值', {
        entity: { type: 'feature', id: row.id },
        details: { reason: 'invalid_delivery_status' },
      });
    }
    return {
      id: row.id,
      projectId: row.project_id,
      phaseId: row.phase_id,
      title: row.title,
      description: row.description,
      labels: parseLabels(row.labels, operation),
      status: row.status as (typeof featureStatuses)[number],
      deliveryStatus: row.delivery_status as FeatureRecord['deliveryStatus'],
      branchName: row.branch_name,
      planStatus: row.plan_status as (typeof planStatuses)[number],
      planDigest: row.plan_digest,
      sourceRefs: parseArtifactRefs(row.source_refs, operation, 'invalid_source_refs_json'),
      revision: row.revision,
      createdAtUtcMs: row.created_at,
      updatedAtUtcMs: row.updated_at,
    };
  }

  function taskFromRow(row: TaskSqlRow): TaskRecord {
    const operation = 'PlanStore.readTask';
    const taskStatuses = [
      'pending',
      'running',
      'passed',
      'failed',
      'skipped',
      'cancelled',
    ] as const;
    const complexityValues = ['low', 'medium', 'high'] as const;
    if (!taskStatuses.includes(row.status as (typeof taskStatuses)[number])) {
      throw new StorageError('corrupt', operation, 'tasks.status 列不是合法枚举值', {
        entity: { type: 'task', id: row.id },
        details: { reason: 'invalid_status' },
      });
    }
    if (
      row.complexity !== null &&
      !complexityValues.includes(row.complexity as (typeof complexityValues)[number])
    ) {
      throw new StorageError('corrupt', operation, 'tasks.complexity 列不是合法枚举值', {
        entity: { type: 'task', id: row.id },
        details: { reason: 'invalid_complexity' },
      });
    }
    const acceptance = parseJsonColumn(row.acceptance, operation, 'invalid_acceptance_json');
    if (
      typeof acceptance !== 'object' ||
      acceptance === null ||
      !Array.isArray((acceptance as { criteria?: unknown }).criteria) ||
      (acceptance as { criteria: unknown[] }).criteria.some((item) => typeof item !== 'string')
    ) {
      throw new StorageError('corrupt', operation, 'tasks.acceptance 列不是结构化验收对象', {
        entity: { type: 'task', id: row.id },
        details: { reason: 'invalid_acceptance_json' },
      });
    }
    const executionConfig = parseJsonColumn(row.execution_config, operation, 'invalid_execution_config_json');
    if (typeof executionConfig !== 'object' || executionConfig === null || Array.isArray(executionConfig)) {
      throw new StorageError('corrupt', operation, 'tasks.execution_config 列不是 JSON 对象', {
        entity: { type: 'task', id: row.id },
        details: { reason: 'invalid_execution_config_json' },
      });
    }
    return {
      id: row.id,
      projectId: row.project_id,
      featureId: row.feature_id,
      title: row.title,
      description: row.description,
      labels: parseLabels(row.labels, operation),
      status: row.status as (typeof taskStatuses)[number],
      complexity: row.complexity as PlanComplexity | null,
      languages: parseTaskLanguages(row.languages, operation),
      acceptance: acceptance as { criteria: string[] },
      requirementsRefs: parseArtifactRefs(row.requirements_refs, operation, 'invalid_requirements_refs_json'),
      executionConfig: executionConfig as Record<string, unknown>,
      configSource: row.config_source,
      configSourceKey: row.config_source_key,
      revision: row.revision,
      createdAtUtcMs: row.created_at,
      updatedAtUtcMs: row.updated_at,
    };
  }

  function taskDependencyFromRow(row: TaskDependencySqlRow): TaskDependencyRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      featureId: row.feature_id,
      taskId: row.task_id,
      dependsOnId: row.depends_on_id,
      createdAtUtcMs: row.created_at,
    };
  }

  /**
   * P03-2 / F-002：approvals 行 → PlanApprovalRecord（枚举/形态损坏 corrupt 拒绝，
   * 不作为有效记录返回；与 features/tasks 读取映射同一纪律）。
   */
  function approvalFromRow(row: ApprovalSqlRow): PlanApprovalRecord {
    const operation = 'PlanStore.readApproval';
    const checkPolicySnapshot = readVerificationPolicySnapshot(session, row.check_policy_digest);
    if (
      !(
        row.subject_type === 'feature_plan' &&
        (row.status === 'pending' ||
          row.status === 'approved' ||
          row.status === 'rejected' ||
          row.status === 'superseded')
      )
    ) {
      throw new StorageError('corrupt', operation, 'approvals 行不是合法枚举值', {
        entity: { type: 'feature', projectId: row.project_id, id: row.subject_id },
        details: { reason: 'invalid_approval_status' },
      });
    }
    return {
      id: row.id,
      projectId: row.project_id,
      subjectType: row.subject_type as PlanApprovalRecord['subjectType'],
      subjectId: row.subject_id,
      subjectDigest: row.subject_digest,
      checkPolicyDigest: row.check_policy_digest,
      ...(checkPolicySnapshot === undefined ? {} : { checkPolicySnapshot }),
      status: row.status as PlanApprovalRecord['status'],
      decisionActor: row.decision_actor,
      reason: row.reason,
      decidedAtUtcMs: row.decided_at,
      revision: row.revision,
      createdAtUtcMs: row.created_at,
      updatedAtUtcMs: row.updated_at,
    };
  }

  function insertPhaseInTransaction(input: unknown): PhaseRecord {
    const operation = 'PlanStore.insertPhase';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateCreatePhaseInput(input, operation);
    const entity: StorageEntityRef = {
      type: 'phase',
      projectId: valid.projectId,
      ...(valid.id !== null ? { id: valid.id } : {}),
    };
    const db = session.database;
    assertProjectExists(db, operation, valid.projectId, entity);
    // 稳定 ID：调用方可指定（validateStableId）；缺省由适配器生成 UUID v4（F-002 定案）。
    const id = valid.id ?? randomUUID();
    // 重复身份：事务内存在性检查（写入串行化，无竞争窗口；唯一索引兜底）。
    const existing = db.prepare<[string], { id: string }>('SELECT id FROM phases WHERE id = ?').get(id);
    if (existing !== undefined) {
      throw conflict(operation, `Phase ${id} 已存在（重复业务 ID 拒绝，不覆盖）`, entity, {
        reason: 'phase_already_exists',
        phaseId: id,
      });
    }
    const timestamp = nowUtcMs();
    let row: PhaseSqlRow | undefined;
    try {
      db.prepare(
        'INSERT INTO phases (id, created_at, project_id, revision, updated_at, title, status, description, labels) ' +
          "VALUES (?, ?, ?, 1, ?, ?, 'open', ?, ?)",
      ).run(id, timestamp, valid.projectId, timestamp, valid.title, valid.description, JSON.stringify(valid.labels));
      row = db.prepare<[string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ?`).get(id);
    } catch (error) {
      throw mapConstraintError(error, operation, entity, 'phase');
    }
    return phaseFromRow(row!);
  }

  function updatePhaseInTransaction(input: unknown): PhaseRecord {
    const operation = 'PlanStore.updatePhase';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validatePhaseMutationInput(input);
    const current = getPhaseInTransaction(valid.projectId, valid.payload.phaseId);
    const entity: StorageEntityRef = { type: 'phase', id: current.id, projectId: valid.projectId };
    if (current.revision !== valid.expectedRevision) {
      throw conflict(operation, 'Phase revision 不匹配', entity, {
        reason: 'conflict', expectedRevision: valid.expectedRevision, actualRevision: current.revision,
      });
    }
    const db = session.database;
    let status = current.status;
    if (valid.operation !== 'phase.metadata.update') {
      const required = valid.operation === 'phase.close' ? 'open' : 'closed';
      if (current.status !== required) {
        throw conflict(operation, 'Phase 生命周期迁移不合法', entity, { reason: 'invalid_phase_transition' });
      }
      status = valid.operation === 'phase.close' ? 'closed'
        : valid.operation === 'phase.reopen' ? 'open' : 'archived';
      if (valid.operation !== 'phase.reopen') {
        // BEGIN IMMEDIATE serializes these checks with Batch creation, claims and recovery.
        // Expiry does not prove a writer stopped; held/quarantined rows remain blockers.
        const active = ACTIVE_EXECUTION_STATUSES.map(() => '?').join(',');
        const batch = db.prepare(`SELECT 1 FROM execution_batches WHERE project_id = ? AND phase_id = ?
          AND status IN (${active}) LIMIT 1`).get(valid.projectId, current.id, ...ACTIVE_EXECUTION_STATUSES);
        const execution = db.prepare(`SELECT 1 FROM runs r JOIN features f ON f.id = r.feature_id
          WHERE f.project_id = ? AND f.phase_id = ? AND (
            r.status IN (${active})
            OR EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id AND a.status IN ('preparing','executing','verifying'))
            OR EXISTS (SELECT 1 FROM workspace_leases l JOIN attempts a ON a.id = l.owner_id WHERE a.run_id = r.id)
            OR EXISTS (SELECT 1 FROM run_dispatch_claims c WHERE c.run_id = r.id AND c.state IN ('held','quarantined'))
            OR EXISTS (SELECT 1 FROM execution_slot_claims s WHERE s.run_id = r.id AND s.state IN ('held','quarantined'))
          ) LIMIT 1`).get(valid.projectId, current.id, ...ACTIVE_EXECUTION_STATUSES);
        const stop = db.prepare(`SELECT 1 FROM execution_stop_operations s
          JOIN execution_batches b ON b.id = s.batch_id
          WHERE b.project_id = ? AND b.phase_id = ?
            AND (s.status <> 'stopped' OR s.stop_confirmed IS NOT 1) LIMIT 1`).get(valid.projectId, current.id);
        if (batch !== undefined || execution !== undefined || stop !== undefined
          || countHeldBatchDeliveryLeases(db,valid.projectId,current.id)>0
          || countUnconfirmedBatchDeliveryWriters(db,valid.projectId,current.id)>0) {
          throw conflict(operation, 'Phase 仍有活动执行或未核验停止的占用', entity, { reason: 'phase_execution_active' });
        }
      }
    }
    const updated = db.prepare(`UPDATE phases SET title = ?, description = ?, labels = ?, status = ?,
      revision = revision + 1, updated_at = ? WHERE id = ? AND project_id = ? AND revision = ?`)
      .run(valid.payload.title ?? current.title,
        valid.payload.description === undefined ? current.description : valid.payload.description,
        JSON.stringify(valid.payload.labels ?? current.labels), status, nowUtcMs(),
        current.id, valid.projectId, valid.expectedRevision);
    if (updated.changes !== 1) {
      // Unexpected write failure must roll back, never become a persisted business rejection.
      throw new Error('Phase CAS failed inside serialized transaction');
    }
    return getPhaseInTransaction(valid.projectId, current.id);
  }

  function moveFeaturePhaseInTransaction(input: unknown): FeatureRecord {
    const operation = 'PlanStore.moveFeaturePhase';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateFeaturePhaseMoveInput(input);
    const { projectId, payload } = valid;
    const db = session.database;
    const current = getFeaturePlanInTransaction(projectId, payload.featureId).feature;
    const source = getPhaseInTransaction(projectId, payload.sourcePhaseId);
    const target = getPhaseInTransaction(projectId, payload.targetPhaseId);
    const entity: StorageEntityRef = { type: 'feature', projectId, id: current.id };
    const reject = (reason: string): never => {
      throw conflict(operation, 'Feature 归属调整被拒绝', entity, { reason });
    };
    if (current.phaseId !== source.id) reject('source_phase_mismatch');
    if (source.id === target.id) reject('same_phase');
    for (const [record, expected] of [[current, valid.expectedRevision],
      [source, payload.sourcePhaseRevision], [target, payload.targetPhaseRevision]] as const) {
      if (record.revision !== expected) {
        throw conflict(operation, '归属 revision 不匹配', entity, {
          reason: 'conflict', expectedRevision: expected, actualRevision: record.revision,
        });
      }
    }
    if (source.status !== 'open' || target.status !== 'open') reject('phase_not_open');
    const active = ACTIVE_EXECUTION_STATUSES.map(() => '?').join(',');
    // Include transitive prerequisites, even when they are outside the selected Batch.
    // UNION also terminates safely if corrupt persisted edges contain a cycle.
    const protectedMember = db.prepare(`WITH RECURSIVE protected(id) AS (
      SELECT feature_id FROM execution_batches WHERE project_id = ? AND status IN (${active})
      UNION SELECT d.depends_on_id FROM feature_dependencies d JOIN protected p ON p.id = d.feature_id
        WHERE d.project_id = ?
    ) SELECT 1 FROM protected WHERE id = ? LIMIT 1`)
      .get(projectId, ...ACTIVE_EXECUTION_STATUSES, projectId, current.id);
    if (protectedMember !== undefined) reject('active_batch_scope');
    const execution = db.prepare(`SELECT 1 FROM runs r WHERE r.project_id = ? AND r.feature_id = ? AND (
      r.status IN (${active})
      OR EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id AND a.status IN ('preparing','executing','verifying'))
      OR EXISTS (SELECT 1 FROM workspace_leases l JOIN attempts a ON a.id = l.owner_id WHERE a.run_id = r.id)
      OR EXISTS (SELECT 1 FROM run_dispatch_claims c WHERE c.run_id = r.id AND c.state IN ('held','quarantined'))
      OR EXISTS (SELECT 1 FROM execution_slot_claims s WHERE s.run_id = r.id AND s.state IN ('held','quarantined'))
      OR EXISTS (SELECT 1 FROM execution_stop_operations s WHERE s.run_id = r.id
        AND (s.status <> 'stopped' OR s.stop_confirmed IS NOT 1))
    ) LIMIT 1`).get(projectId, current.id, ...ACTIVE_EXECUTION_STATUSES);
    if (execution !== undefined || current.status === 'running' || current.status === 'awaiting_approval') {
      reject('active_execution_inputs');
    }
    // A single-node move cannot retain same-Phase edges. Never delete/rewrite them implicitly.
    const edge = db.prepare(`SELECT 1 FROM feature_dependencies WHERE project_id = ?
      AND (feature_id = ? OR depends_on_id = ?) LIMIT 1`).get(projectId, current.id, current.id);
    if (edge !== undefined) reject('feature_has_dependencies');
    // Existing Batch rows retain a composite FK to the original Phase/Feature tuple.
    // Preserve historical scopes instead of rewriting terminal execution evidence.
    if (db.prepare('SELECT 1 FROM execution_batches WHERE project_id = ? AND feature_id = ? LIMIT 1')
      .get(projectId, current.id) !== undefined) reject('feature_batch_scope_bound');
    // Planning contexts retain the original Phase identity for recovery and audit.
    if (db.prepare('SELECT 1 FROM planning_contexts WHERE project_id = ? AND feature_id = ? LIMIT 1')
      .get(projectId, current.id) !== undefined) reject('feature_planning_context_bound');

    // No conflict decisions after the first write: unexpected faults must roll back all three CAS writes.
    const timestamp = nowUtcMs();
    const changed = db.prepare(`UPDATE features SET phase_id = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND project_id = ? AND revision = ? AND phase_id = ?`)
      .run(target.id, timestamp, current.id, projectId, valid.expectedRevision, source.id);
    if (changed.changes !== 1) throw new Error('Feature affiliation CAS failed inside serialized transaction');
    for (const phase of [source, target]) {
      const changedPhase = db.prepare(`UPDATE phases SET revision = revision + 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND revision = ? AND status = 'open'`)
        .run(timestamp, phase.id, projectId, phase.revision);
      if (changedPhase.changes !== 1) throw new Error('Phase affiliation CAS failed inside serialized transaction');
    }
    // Phase identity is absent from planDigest. Approval validity and Task/history facts are untouched.
    return getFeaturePlanInTransaction(projectId, current.id).feature;
  }

  function updateFeatureDagInTransaction(input: unknown): FeatureDagUpdateResult {
    const operation = 'PlanStore.updateFeatureDag';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateFeatureDagUpdateInput(input);
    const db = session.database;
    const phase = getPhaseInTransaction(valid.projectId, valid.phaseId);
    const entity: StorageEntityRef = { type: 'phase', projectId: valid.projectId, id: valid.phaseId };
    if (phase.status !== 'open') {
      throw conflict(operation, 'Feature DAG 只能修改 open Phase', entity, { reason: 'phase_not_open' });
    }
    if (phase.revision !== valid.expectedRevision) {
      throw conflict(operation, 'Phase DAG revision 不匹配', entity, {
        reason: 'conflict', expectedRevision: valid.expectedRevision, actualRevision: phase.revision,
      });
    }

    const featureRows = db.prepare<[string, string], FeatureSqlRow>(
      `${SELECT_FEATURE} WHERE project_id = ? AND phase_id = ? ORDER BY id ASC`,
    ).all(valid.projectId, valid.phaseId) as FeatureSqlRow[];
    const features = featureRows.map((row) => featureFromRow(row));
    const edgeRows = db.prepare<[string, string], FeatureDependencySqlRow>(
      'SELECT id, created_at, project_id, phase_id, feature_id, depends_on_id, code_baseline_ref FROM feature_dependencies WHERE project_id = ? AND phase_id = ? ORDER BY feature_id ASC, depends_on_id ASC',
    ).all(valid.projectId, valid.phaseId) as FeatureDependencySqlRow[];
    const existingEdges = edgeRows.map((row) => ({
      id: row.id, projectId: row.project_id, phaseId: row.phase_id,
      featureId: row.feature_id, dependsOnId: row.depends_on_id, codeBaselineRef: row.code_baseline_ref,
    }));
    let graph;
    try {
      graph = validateFeatureDag({
        projectId: valid.projectId,
        phaseId: valid.phaseId,
        features: features.map((feature) => ({
          id: feature.id, projectId: feature.projectId, phaseId: feature.phaseId, status: feature.status,
        })),
        candidateEdges: valid.edges,
      });
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw featureDagUpdateGraphError('invalid_graph');
    }

    const currentByKey = new Map(existingEdges.map((edge) => [edgeKey(edge), edge] as const));
    const requestedByKey = new Map(graph.edges.map((edge) => [edgeKey(edge), edge] as const));
    for (const [key, requested] of requestedByKey) {
      const current = currentByKey.get(key);
      if (current !== undefined && current.codeBaselineRef !== requested.codeBaselineRef) {
        throw conflict(operation, '依赖边的 code baseline 引用与当前事实不匹配', entity, {
          reason: 'code_baseline_mismatch', featureId: requested.featureId, dependsOnFeatureId: requested.dependsOnId,
        });
      }
    }

    const activeStatuses = ACTIVE_EXECUTION_STATUSES.map(() => '?').join(',');
    const activeBatches = db.prepare<[string, ...string[]], { id: string; scope_snapshot: string }>(
      `SELECT id, scope_snapshot FROM execution_batches WHERE project_id = ? AND phase_id = ? AND status IN (${activeStatuses}) ORDER BY id ASC`,
    ).all(valid.projectId, valid.phaseId, ...ACTIVE_EXECUTION_STATUSES) as Array<{ id: string; scope_snapshot: string }>;
    const stableIncoming = (edges: readonly FeatureDependencyRecord[], featureIds: ReadonlySet<string>): string[] => edges
      .filter((edge) => featureIds.has(edge.featureId))
      .map((edge) => `${edge.featureId}:${edge.dependsOnId}:${edge.codeBaselineRef ?? ''}`)
      .sort();
    for (const batch of activeBatches) {
      let snapshot: unknown;
      try { snapshot = JSON.parse(batch.scope_snapshot); } catch (cause) {
        throw new StorageError('corrupt', operation, '活动 Batch 范围快照损坏', { entity, details: { reason: 'invalid_scope_snapshot' }, cause });
      }
      const scope = snapshot as { featureIds?: unknown };
      if (!Array.isArray(scope.featureIds) || scope.featureIds.some((id) => typeof id !== 'string')) {
        throw new StorageError('corrupt', operation, '活动 Batch 范围快照缺少 Feature 身份', { entity, details: { reason: 'invalid_scope_snapshot' } });
      }
      const featureIds = new Set(scope.featureIds as string[]);
      if (stableIncoming(existingEdges, featureIds).join('|') !== stableIncoming(graph.edges, featureIds).join('|')) {
        throw conflict(operation, '活动 Batch 范围内的前置关系不能变更', entity, {
          reason: 'active_batch_scope', batchId: batch.id,
        });
      }
    }

    const timestamp = nowUtcMs();
    const phaseUpdate = db.prepare(
      "UPDATE phases SET revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND revision = ? AND status = 'open'",
    ).run(timestamp, valid.projectId, valid.phaseId, valid.expectedRevision);
    if (phaseUpdate.changes !== 1) {
      throw conflict(operation, 'Phase DAG CAS 未命中', entity, {
        reason: 'conflict', expectedRevision: valid.expectedRevision, actualRevision: phase.revision,
      });
    }
    db.prepare('DELETE FROM feature_dependencies WHERE project_id = ? AND phase_id = ?')
      .run(valid.projectId, valid.phaseId);
    const insert = db.prepare(
      'INSERT INTO feature_dependencies (id, created_at, project_id, revision, updated_at, phase_id, feature_id, depends_on_id, code_baseline_ref) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
    );
    const edges: FeatureDependencyRecord[] = graph.edges.map((edge) => {
      const id = currentByKey.get(edgeKey(edge))?.id ?? randomUUID();
      insert.run(id, timestamp, valid.projectId, timestamp, valid.phaseId, edge.featureId, edge.dependsOnId, edge.codeBaselineRef);
      return { id, projectId: valid.projectId, phaseId: valid.phaseId, featureId: edge.featureId, dependsOnId: edge.dependsOnId, codeBaselineRef: edge.codeBaselineRef };
    });
    const updatedPhase = getPhaseInTransaction(valid.projectId, valid.phaseId);
    return { phase: updatedPhase, edges };
  }

  function insertFeatureInTransaction(input: unknown): FeatureRecord {
    const operation = 'PlanStore.insertFeature';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateCreateFeatureInput(input, operation);
    const entity: StorageEntityRef = { type: 'feature', projectId: valid.projectId };
    const db = session.database;
    assertProjectExists(db, operation, valid.projectId, entity);
    const phase = db
      .prepare<[string], { project_id: string; status: string }>('SELECT project_id, status FROM phases WHERE id = ?')
      .get(valid.phaseId);
    if (phase === undefined) {
      throw notFound(operation, entity, `Phase ${valid.phaseId} 不存在`);
    }
    if (phase.project_id !== valid.projectId) {
      throw ownership(operation, entity, 'Phase 不属于声明的项目（跨项目父级被拒绝）');
    }
    if (phase.status !== 'open') {
      throw conflict(operation, '目标 Phase 非 open', entity, { reason: 'phase_not_open' });
    }
    const timestamp = nowUtcMs();
    const id = randomUUID();
    let row: FeatureSqlRow | undefined;
    try {
      db.prepare(
        'INSERT INTO features (id, created_at, project_id, revision, updated_at, phase_id, title, status, ' +
          "plan_status, description, labels, source_refs, plan_digest) VALUES (?, ?, ?, 1, ?, ?, ?, 'draft', 'draft', ?, ?, ?, ?)",
      ).run(
        id,
        timestamp,
        valid.projectId,
        timestamp,
        valid.phaseId,
        valid.title,
        valid.description,
        JSON.stringify(valid.labels),
        JSON.stringify(valid.sourceRefs),
        valid.planDigest,
      );
      const alias = db.prepare<[string, string], { code: string }>(
        "SELECT code FROM entity_display_codes WHERE project_id = ? AND entity_kind = 'feature' AND entity_id = ?",
      ).get(valid.projectId, id);
      if (!alias) throw new StorageError('corrupt', operation, 'feature_display_code_required');
      db.prepare('UPDATE features SET branch_name = ? WHERE project_id = ? AND id = ?')
        .run(createFeatureBranchName(alias.code, valid.title), valid.projectId, id);
      row = db.prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`).get(id);
    } catch (error) {
      throw mapConstraintError(error, operation, entity, 'feature');
    }
    return featureFromRow(row!);
  }

  function insertTaskInTransaction(input: unknown): TaskRecord {
    const operation = 'PlanStore.insertTask';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateCreateTaskInput(input, operation);
    const entity: StorageEntityRef = { type: 'task', projectId: valid.projectId, id: valid.id };
    const db = session.database;
    assertProjectExists(db, operation, valid.projectId, entity);
    const feature = db
      .prepare<[string], { project_id: string }>('SELECT project_id FROM features WHERE id = ?')
      .get(valid.featureId);
    if (feature === undefined) {
      throw notFound(operation, entity, `Feature ${valid.featureId} 不存在`);
    }
    if (feature.project_id !== valid.projectId) {
      throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目父级被拒绝）');
    }
    // 重复任务身份：事务内存在性检查（写入串行化，无竞争窗口）。
    const existing = db.prepare<[string], { id: string }>('SELECT id FROM tasks WHERE id = ?').get(valid.id);
    if (existing !== undefined) {
      throw conflict(operation, `任务 ${valid.id} 已存在（重复身份拒绝，不覆盖）`, entity, {
        reason: 'task_already_exists',
        taskId: valid.id,
      });
    }
    const timestamp = nowUtcMs();
    let row: TaskSqlRow | undefined;
    try {
      db.prepare(
        'INSERT INTO tasks (id, created_at, project_id, revision, updated_at, feature_id, title, status, ' +
          'complexity, description, labels, languages, acceptance, requirements_refs, execution_config, config_source, config_source_key) ' +
          "VALUES (?, ?, ?, 1, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        valid.id,
        timestamp,
        valid.projectId,
        timestamp,
        valid.featureId,
        valid.title,
        valid.complexity,
        valid.description,
        JSON.stringify(valid.labels),
        JSON.stringify(valid.languages),
        JSON.stringify(valid.acceptance),
        JSON.stringify(valid.requirementsRefs),
        JSON.stringify(valid.executionConfig),
        valid.configSource,
        valid.configSourceKey,
      );
      row = db.prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE id = ?`).get(valid.id);
    } catch (error) {
      throw mapConstraintError(error, operation, entity, 'task');
    }
    return taskFromRow(row!);
  }

  function insertTaskDependencyInTransaction(input: unknown): TaskDependencyRecord {
    const operation = 'PlanStore.insertTaskDependency';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateCreateTaskDependencyInput(input, operation);
    const entity: StorageEntityRef = { type: 'task_dependency', projectId: valid.projectId };
    const db = session.database;
    assertProjectExists(db, operation, valid.projectId, entity);
    const feature = db
      .prepare<[string], { project_id: string }>('SELECT project_id FROM features WHERE id = ?')
      .get(valid.featureId);
    if (feature === undefined) {
      throw notFound(operation, entity, `Feature ${valid.featureId} 不存在`);
    }
    if (feature.project_id !== valid.projectId) {
      throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目引用被拒绝）');
    }
    // 两端任务核验：存在 + 同 Feature（跨 Feature 依赖结构化拒绝；DDL 复合外键兜底）。
    for (const [field, taskId] of [
      ['taskId', valid.taskId],
      ['dependsOnId', valid.dependsOnId],
    ] as const) {
      const task = db
        .prepare<[string], { feature_id: string }>('SELECT feature_id FROM tasks WHERE id = ?')
        .get(taskId);
      if (task === undefined) {
        throw notFound(operation, { type: 'task', id: taskId, projectId: valid.projectId }, `任务 ${taskId} 不存在`);
      }
      if (task.feature_id !== valid.featureId) {
        throw ownership(operation, entity, `${field} 指向的任务不属于声明的 Feature（跨 Feature 依赖被拒绝）`);
      }
    }
    // 重复边：事务内存在性检查（唯一索引兜底）。
    const existingEdge = db
      .prepare<[string, string, string], { id: string }>(
        'SELECT id FROM task_dependencies WHERE feature_id = ? AND task_id = ? AND depends_on_id = ?',
      )
      .get(valid.featureId, valid.taskId, valid.dependsOnId);
    if (existingEdge !== undefined) {
      throw conflict(operation, '依赖边已存在（重复边拒绝）', entity, {
        reason: 'task_dependency_already_exists',
        taskId: valid.taskId,
        dependsOnTaskId: valid.dependsOnId,
      });
    }
    // 环检测：同 Feature 既有边 + 新边后 DFS 复核（应用层校验；DDL 无法表达）。
    const edges = db
      .prepare<[string], { task_id: string; depends_on_id: string }>(
        'SELECT task_id, depends_on_id FROM task_dependencies WHERE feature_id = ?',
      )
      .all(valid.featureId) as { task_id: string; depends_on_id: string }[];
    assertNoDependencyCycle(
      [
        ...edges.map((edge) => ({ taskId: edge.task_id, dependsOnId: edge.depends_on_id })),
        { taskId: valid.taskId, dependsOnId: valid.dependsOnId },
      ],
      operation,
      entity,
    );
    const timestamp = nowUtcMs();
    const id = randomUUID();
    let row: TaskDependencySqlRow | undefined;
    try {
      db.prepare(
        'INSERT INTO task_dependencies (id, created_at, revision, updated_at, project_id, feature_id, task_id, depends_on_id) ' +
          'VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
      ).run(id, timestamp, timestamp, valid.projectId, valid.featureId, valid.taskId, valid.dependsOnId);
      row = db.prepare<[string], TaskDependencySqlRow>(`${SELECT_TASK_DEPENDENCY} WHERE id = ?`).get(id);
    } catch (error) {
      throw mapConstraintError(error, operation, entity, 'task_dependency');
    }
    return taskDependencyFromRow(row!);
  }

  /**
   * F-004：计划域事件追加（事务内使用；调用方保证业务行已在本事务内成功）。
   * payload 只含受控脱敏形状（ports/plan-store.ts 校验器同源）；插入失败整组回滚。
   */
  function appendPlanEventInTransaction(input: unknown): void {
    const operation = 'PlanStore.appendPlanEvent';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validatePlanEventAppend(input, operation);
    const db = session.database;
    const timestamp = nowUtcMs();
    const nextSequence = db
      .prepare<[], { next: number }>('SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM state_events')
      .get();
    db.prepare(
      'INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) ' +
        'VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(),
      timestamp,
      timestamp,
      valid.projectId,
      nextSequence?.next ?? 1,
      valid.eventType,
      valid.aggregateType,
      valid.aggregateId,
      valid.aggregateRevision,
      JSON.stringify(valid.payload),
      timestamp,
    );
  }

  /**
   * F-005：同项目读取目标 Phase（导入事务内归属重核；缺失 not_found、
   * 跨项目 ownership，与插入原语同一判定）。
   */
  function getPhaseInTransaction(projectId: string, phaseId: string): PhaseRecord {
    const operation = 'PlanStore.getPhase';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validPhaseId = validateStableId(phaseId, { operation }, 'phaseId');
    const entity: StorageEntityRef = { type: 'phase', projectId: validProjectId, id: validPhaseId };
    const row = session.database
      .prepare<[string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ?`)
      .get(validPhaseId);
    if (row === undefined) {
      throw notFound(operation, entity, `Phase ${validPhaseId} 不存在`);
    }
    if (row.project_id !== validProjectId) {
      throw ownership(operation, entity, 'Phase 不属于声明的项目（跨项目父级被拒绝）');
    }
    return phaseFromRow(row);
  }

  /**
   * P03-1 / F-007：纯标签 CAS 编辑（事务内）。单语句条件 UPDATE 只触达
   * labels/revision/updated_at（不改标题/描述/状态/策略/摘要/引用/依赖，不向
   * 父子实体传播）；目标缺失 not_found、跨项目 ownership（抛出零写入）；
   * expectedRevision 为实体自身 revision，不匹配或条件 UPDATE 未命中均
   * conflict（details 携带 expectedRevision/actualRevision）。
   */
  function updatePlanEntityLabelsInTransaction(
    input: unknown,
  ): PhaseRecord | FeatureRecord | TaskRecord {
    const operation = 'PlanStore.updatePlanEntityLabels';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateUpdatePlanEntityLabelsInput(input, operation);
    const db = session.database;
    const entity: StorageEntityRef = {
      type: valid.entityType,
      projectId: valid.projectId,
      id: valid.id,
    };
    if (valid.entityType === 'run') {
      throw new StorageError('validation', operation, 'Run 标签由执行存储原语更新');
    }
    // 表名/SELECT 来自冻结映射（非用户输入）；全部查询使用绑定参数。
    const spec = LABELS_EDIT_TARGET_SPECS[valid.entityType];
    const row = db
      .prepare<[string], { project_id: string; revision: number }>(`${spec.select} WHERE id = ?`)
      .get(valid.id);
    if (row === undefined) {
      throw notFound(operation, entity, `${valid.entityType} ${valid.id} 不存在`);
    }
    if (row.project_id !== valid.projectId) {
      throw ownership(operation, entity, '目标实体不属于声明的项目（跨项目目标被拒绝）');
    }
    const casConflict = (): StorageError =>
      conflict(operation, '标签编辑 CAS 不匹配（旧 revision 拒绝）', entity, {
        reason: 'conflict',
        expectedRevision: valid.expectedRevision,
        actualRevision: row.revision,
      });
    if (row.revision !== valid.expectedRevision) {
      throw casConflict();
    }
    const timestamp = nowUtcMs();
    // 单语句条件 UPDATE（而非先读后无条件覆盖）：同 revision 竞争编辑仅一个生效。
    const updated = db
      .prepare(
        `UPDATE ${spec.table} SET labels = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?`,
      )
      .run(JSON.stringify(valid.labels), timestamp, valid.id, valid.expectedRevision);
    if (updated.changes !== 1) {
      throw casConflict();
    }
    const reread = (): unknown =>
      db.prepare<[string], unknown>(`${spec.select} WHERE id = ?`).get(valid.id);
    switch (valid.entityType) {
      case 'phase':
        return phaseFromRow(reread() as PhaseSqlRow);
      case 'feature':
        return featureFromRow(reread() as FeatureSqlRow);
      case 'task':
        return taskFromRow(reread() as TaskSqlRow);
    }
  }

  /**
   * F-005：导入事务内引用身份重核——与 ArtifactStore.getArtifactInputRef 同一
   * 契约语义（adapters/sqlite/artifact-store.ts 同一判定：缺失 not_found、跨
   * 项目 ownership（即使 ready 也不放行）、非 ready 或缺 hash/size 证据
   * conflict）。索引级身份重核不含文件 I/O（文件完整性核对不在写事务内）。
   */
  function getArtifactInputRefInTransaction(projectId: string, artifactId: string): ArtifactInputRef {
    const operation = 'PlanStore.getArtifactInputRef';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validArtifactId = validateStableId(artifactId, { operation }, 'artifactId');
    const entity: StorageEntityRef = {
      type: 'artifact',
      projectId: validProjectId,
      id: validArtifactId,
    };
    const row = session.database
      .prepare<[string], { id: string; project_id: string; status: string; content_hash: string | null; size_bytes: number | null; storage_locator: string; version: number }>(
        'SELECT id, project_id, status, content_hash, size_bytes, storage_locator, version FROM artifacts WHERE id = ?',
      )
      .get(validArtifactId);
    if (row === undefined) {
      throw notFound(operation, entity, `制品 ${validArtifactId} 不存在`);
    }
    if (row.project_id !== validProjectId) {
      throw ownership(operation, entity, '制品不属于请求项目，禁止跨项目访问（即使制品 ready）');
    }
    if (row.status !== 'ready' || row.content_hash === null || row.size_bytes === null) {
      throw conflict(operation, `制品状态 ${row.status} 不能取得有效输入引用（仅核验通过的 ready 制品可用）`, entity, {
        status: row.status,
      });
    }
    return {
      artifactId: row.id,
      projectId: row.project_id,
      contentHash: row.content_hash,
      sizeBytes: row.size_bytes,
      locator: row.storage_locator,
      version: row.version,
    };
  }

  /**
   * F-005：既有任务 → 所属 Feature 解析（重复业务 ID 预检与跨 Feature 依赖定位；
   * 输入稳定 ID 逐项校验，仅返回存在的行）。
   */
  function getTaskFeatureLinksInTransaction(taskIds: readonly string[]): ReadonlyMap<string, string> {
    const operation = 'PlanStore.getTaskFeatureLinks';
    assertOpen(operation);
    assertInTransaction(operation);
    const links = new Map<string, string>();
    const seen = new Set<string>();
    for (const taskId of taskIds) {
      const validTaskId = validateStableId(taskId, { operation }, 'taskIds');
      if (seen.has(validTaskId)) {
        continue;
      }
      seen.add(validTaskId);
      const row = session.database
        .prepare<[string], { id: string; feature_id: string }>(
          'SELECT id, feature_id FROM tasks WHERE id = ?',
        )
        .get(validTaskId);
      if (row !== undefined) {
        links.set(row.id, row.feature_id);
      }
    }
    return links;
  }

  function hasTaskExecutionHistoryInTransaction(projectId: string, taskIds: readonly string[]): ReadonlySet<string> {
    const operation = 'PlanStore.hasTaskExecutionHistory';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validTaskIds = [...new Set(taskIds.map(taskId => validateStableId(taskId, { operation }, 'taskIds')) )];
    if (validTaskIds.length === 0) return new Set();
    const placeholders = validTaskIds.map(() => '?').join(',');
    const result = new Set<string>();
    for (const table of ['attempts', 'task_attempt_reservations', 'task_approval_items']) {
      const exists = session.database.prepare<[string], { n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(table);
      if (exists?.n !== 1) continue;
      const rows = session.database.prepare<[string, ...string[]], { task_id: string }>(
        `SELECT task_id FROM ${table} WHERE project_id = ? AND task_id IN (${placeholders})`,
      ).all(validProjectId, ...validTaskIds);
      for (const row of rows) result.add(row.task_id);
    }
    return result;
  }

  /**
   * P03-2 / F-001：读取目标 Task（同项目；缺失 not_found、跨项目 ownership
   * 抛出，零写入），供策略编辑事务内重核归属/revision。
   */
  function getTaskInTransaction(projectId: string, taskId: string): TaskRecord {
    const operation = 'PlanStore.getTask';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validTaskId = validateStableId(taskId, { operation }, 'taskId');
    const entity: StorageEntityRef = { type: 'task', projectId: validProjectId, id: validTaskId };
    const row = session.database
      .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE id = ?`)
      .get(validTaskId);
    if (row === undefined) {
      throw notFound(operation, entity, `Task ${validTaskId} 不存在`);
    }
    if (row.project_id !== validProjectId) {
      throw ownership(operation, entity, 'Task 不属于声明的项目（跨项目目标被拒绝）');
    }
    return taskFromRow(row);
  }

  function listTaskApprovalItemsInTransaction(projectId: string, taskId: string): readonly TaskApprovalItemRecord[] {
    const operation = 'PlanStore.listTaskApprovalItems';
    assertOpen(operation); assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validTaskId = validateStableId(taskId, { operation }, 'taskId');
    getTaskInTransaction(validProjectId, validTaskId);
    return session.database.prepare<[string, string], TaskApprovalItemSqlRow>(
      'SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by, decision, decision_actor, decision_reason, decision_code_digest, decision_artifact_refs, decided_at FROM task_approval_items WHERE project_id = ? AND task_id = ? ORDER BY created_at, id',
    ).all(validProjectId, validTaskId).map(taskApprovalItemFromRow);
  }

  function decideTaskApprovalItemInTransaction(input: TaskApprovalItemDecisionInput): TaskApprovalItemRecord {
    const operation = 'PlanStore.decideTaskApprovalItem';
    assertOpen(operation); assertInTransaction(operation);
    const projectId = validateStableId(input.projectId, { operation }, 'projectId');
    const taskId = validateStableId(input.taskId, { operation }, 'taskId');
    const itemId = validateStableId(input.itemId, { operation }, 'itemId');
    const task = getTaskInTransaction(projectId, taskId);
    const row = session.database.prepare<[string, string, string], TaskApprovalItemSqlRow>(
      'SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by, decision, decision_actor, decision_reason, decision_code_digest, decision_artifact_refs, decided_at FROM task_approval_items WHERE project_id = ? AND task_id = ? AND id = ?',
    ).get(projectId, taskId, itemId);
    if (row === undefined) throw new StorageError('not_found', operation, '人审事项不存在');
    if (row.feature_id !== task.featureId) throw new StorageError('ownership', operation, '人审事项不属于目标 Task');
    if (row.status !== 'pending') throw new StorageError('conflict', operation, '人审事项已经决定');
    if (row.revision !== input.expectedRevision) throw new StorageError('conflict', operation, '人审事项 revision 已变化');
    const status = input.decision === 'approve' ? 'approved' : input.decision === 'reject' ? 'rejected' : 'unblocked';
    const now = nowUtcMs();
    const result = session.database.prepare(
      `UPDATE task_approval_items SET status = ?, decision = ?, decision_actor = ?, decision_reason = ?, decision_code_digest = ?, decision_artifact_refs = ?, decided_at = ?, updated_at = ?, revision = revision + 1 WHERE project_id = ? AND task_id = ? AND id = ? AND revision = ? AND status = 'pending'`,
    ).run(status, input.decision, input.decisionActor, input.reason, input.codeDigest, JSON.stringify(input.artifactRefs), now, now, projectId, taskId, itemId, input.expectedRevision);
    if (result.changes !== 1) throw new StorageError('conflict', operation, '人审事项 revision 已变化');
    if (input.decision === 'unblock' || input.decision === 'approve') {
      const remainingBlock = session.database.prepare<[string, string], { id: string }>(
        "SELECT id FROM task_approval_items WHERE project_id = ? AND task_id = ? AND (status = 'pending' OR (kind = 'approval' AND status = 'rejected')) LIMIT 1",
      ).get(projectId, taskId);
      if (remainingBlock === undefined) {
        session.database.prepare("UPDATE tasks SET manual_block = 0, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND manual_block = 1").run(now, projectId, taskId);
      }
    }
    return taskApprovalItemFromRow(session.database.prepare<[string, string, string], TaskApprovalItemSqlRow>(
      'SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by, decision, decision_actor, decision_reason, decision_code_digest, decision_artifact_refs, decided_at FROM task_approval_items WHERE project_id = ? AND task_id = ? AND id = ?',
    ).get(projectId, taskId, itemId)!);
  }

  function insertTaskApprovalItemInTransaction(input: unknown): TaskApprovalItemInsertResult {
    const operation = 'PlanStore.insertTaskApprovalItem';
    assertOpen(operation); assertInTransaction(operation);
    const valid = validateTaskApprovalItemInput(input, operation);
    const task = getTaskInTransaction(valid.projectId, valid.taskId);
    if (task.featureId !== valid.featureId) {
      throw ownership(operation, { type: 'task', projectId: valid.projectId, id: valid.taskId }, '事项 Feature 与 Task 不一致');
    }
    const artifactRefs = valid.artifactRefs.map((ref) => {
      const stored = getArtifactInputRefInTransaction(valid.projectId, ref.artifactId);
      if (ref.contentHash !== null && ref.contentHash !== stored.contentHash) {
        throw conflict(operation, 'Artifact 摘要与当前 ready 制品不一致', { type: 'artifact', projectId: valid.projectId, id: ref.artifactId }, {});
      }
      return { artifactId: ref.artifactId, contentHash: ref.contentHash ?? stored.contentHash };
    });
    const artifactJson = JSON.stringify(artifactRefs);
    const existing = session.database.prepare<[string, string, string, string, string, string, string, string | null, string], TaskApprovalItemSqlRow>(
      'SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by, decision, decision_actor, decision_reason, decision_code_digest, decision_artifact_refs, decided_at FROM task_approval_items WHERE project_id = ? AND feature_id = ? AND task_id = ? AND kind = ? AND description = ? AND responsible_party = ? AND plan_digest = ? AND code_digest IS ? AND artifact_refs = ?',
    ).get(valid.projectId, valid.featureId, valid.taskId, valid.kind, valid.description, valid.responsibleParty, valid.planDigest, valid.codeDigest, artifactJson);
    if (existing !== undefined) return { record: taskApprovalItemFromRow(existing), created: false };
    const timestamp = nowUtcMs();
    const id = randomUUID();
    session.database.prepare(
      'INSERT INTO task_approval_items (id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, \'pending\', ?)',
    ).run(id, timestamp, valid.projectId, valid.featureId, valid.taskId, timestamp, valid.kind, valid.description,
      valid.responsibleParty, valid.planDigest, valid.codeDigest, artifactJson, valid.createdBy);
    const row = session.database.prepare<[string], TaskApprovalItemSqlRow>(
      'SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by, decision, decision_actor, decision_reason, decision_code_digest, decision_artifact_refs, decided_at FROM task_approval_items WHERE id = ?',
    ).get(id);
    if (row === undefined) throw new StorageError('corrupt', operation, '人审事项写入后无法读取');
    return { record: taskApprovalItemFromRow(row), created: true };
  }

  /**
   * P03-2 / F-001：Task 策略副本 CAS 编辑（事务内）。单语句条件 UPDATE 只
   * 触达 execution_config/config_source/config_source_key/revision/updated_at
   * （不改标题/验收/依赖/planDigest/planStatus，不影响其他 Task）；目标缺失
   * not_found、跨项目 ownership（抛出零写入）；expectedRevision 为 Task 自身
   * revision，不匹配或条件 UPDATE 未命中均 conflict（details 携带
   * expectedRevision/actualRevision）。
   */
  function updateTaskStrategyInTransaction(input: unknown): TaskRecord {
    const operation = 'PlanStore.updateTaskStrategy';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateUpdateTaskStrategyInput(input, operation);
    const db = session.database;
    const entity: StorageEntityRef = {
      type: 'task',
      projectId: valid.projectId,
      id: valid.taskId,
    };
    const row = db
      .prepare<[string], { project_id: string; revision: number }>(
        `${SELECT_TASK} WHERE id = ?`,
      )
      .get(valid.taskId);
    if (row === undefined) {
      throw notFound(operation, entity, `Task ${valid.taskId} 不存在`);
    }
    if (row.project_id !== valid.projectId) {
      throw ownership(operation, entity, '目标 Task 不属于声明的项目（跨项目目标被拒绝）');
    }
    const casConflict = (): StorageError =>
      conflict(operation, '策略编辑 CAS 不匹配（旧 revision 拒绝）', entity, {
        reason: 'conflict',
        expectedRevision: valid.expectedRevision,
        actualRevision: row.revision,
      });
    if (row.revision !== valid.expectedRevision) {
      throw casConflict();
    }
    const timestamp = nowUtcMs();
    // 单语句条件 UPDATE（而非先读后无条件覆盖）：同 revision 竞争编辑仅一个生效。
    const updated = db
      .prepare(
        'UPDATE tasks SET execution_config = ?, config_source = ?, config_source_key = ?, ' +
          'revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
      )
      .run(
        JSON.stringify(valid.executionConfig),
        valid.configSource,
        valid.configSourceKey,
        timestamp,
        valid.taskId,
        valid.expectedRevision,
      );
    if (updated.changes !== 1) {
      throw casConflict();
    }
    const reread = db.prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE id = ?`).get(valid.taskId);
    return taskFromRow(reread as TaskSqlRow);
  }

  /**
   * P03-2 / F-002：按主体摘要查既设计划决策（只读；subjectType 冻结
   * feature_plan，subjectId 即 Feature 稳定 ID；同主体同摘要至多一条决策）。
   */
  function findPlanApprovalInTransaction(
    projectId: string,
    featureId: string,
    subjectDigest: string,
    checkPolicyDigest: string,
  ): PlanApprovalRecord | undefined {
    const operation = 'PlanStore.findPlanApproval';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validFeatureId = validateStableId(featureId, { operation }, 'featureId');
    const validDigest = validateSha256Digest(subjectDigest, { operation }, 'subjectDigest');
    // P03-2 / F-003：决策身份 = 计划摘要 + 检查政策摘要复合。
    const validCheckPolicyDigest = validateSha256Digest(checkPolicyDigest, { operation }, 'checkPolicyDigest');
    const row = session.database
      .prepare<[string, string, string, string], ApprovalSqlRow>(
        `${SELECT_APPROVAL} WHERE project_id = ? AND subject_type = 'feature_plan' AND subject_id = ? AND subject_digest = ? AND check_policy_digest = ?`,
      )
      .get(validProjectId, validFeatureId, validDigest, validCheckPolicyDigest);
    return row === undefined ? undefined : approvalFromRow(row);
  }

  /**
   * P03-2 / F-003：列出目标 Feature 的全部计划决策记录（事务内只读；稳定
   * 排序 decided_at → id；供有效批准核验在写事务内复用同一权威视图）。
   */
  function listPlanApprovalsInTransaction(
    projectId: string,
    featureId: string,
  ): readonly PlanApprovalRecord[] {
    const operation = 'PlanStore.listPlanApprovals';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validFeatureId = validateStableId(featureId, { operation }, 'featureId');
    const rows = session.database
      .prepare<[string, string], ApprovalSqlRow>(
        `${SELECT_APPROVAL} WHERE project_id = ? AND subject_type = 'feature_plan' AND subject_id = ? ORDER BY decided_at, id`,
      )
      .all(validProjectId, validFeatureId) as ApprovalSqlRow[];
    return rows.map((row) => approvalFromRow(row));
  }

  /**
   * P03-2 / F-002：插入已决定（approved/rejected）计划决策记录（事务内）。
   * 目标 Feature 缺失 not_found、跨项目 ownership；同主体同身份（计划摘要 +
   * 检查政策摘要复合，F-003）已有决策 conflict（重复竞争决策 fail-closed；
   * DDL 唯一索引兜底）；id/revision=1/时间戳由适配器定值（UUID v4 + 注入
   * UTC 毫秒）。
   */
  function insertPlanApprovalInTransaction(input: unknown): PlanApprovalRecord {
    const operation = 'PlanStore.insertPlanApproval';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateInsertPlanApprovalInput(input, operation);
    const db = session.database;
    const entity: StorageEntityRef = {
      type: 'feature',
      projectId: valid.projectId,
      id: valid.subjectId,
    };
    const featureRow = db
      .prepare<[string], { project_id: string }>(
        'SELECT project_id FROM features WHERE id = ?',
      )
      .get(valid.subjectId);
    if (featureRow === undefined) {
      throw notFound(operation, entity, `Feature ${valid.subjectId} 不存在`);
    }
    if (featureRow.project_id !== valid.projectId) {
      throw ownership(operation, entity, '决策主体不属于声明的项目（跨项目目标被拒绝）');
    }
    const existing = db
      .prepare<[string, string, string, string], { id: string }>(
        "SELECT id FROM approvals WHERE project_id = ? AND subject_type = 'feature_plan' AND subject_id = ? AND subject_digest = ? AND check_policy_digest = ?",
      )
      .get(valid.projectId, valid.subjectId, valid.subjectDigest, valid.checkPolicyDigest);
    if (existing !== undefined) {
      throw conflict(
        operation,
        '同一计划身份（摘要 + 检查政策）已有决策记录（重复竞争决策拒绝，不覆盖）',
        entity,
        { reason: 'approval_already_decided' },
      );
    }
    const timestamp = nowUtcMs();
    const id = randomUUID();
    try {
      db.prepare(
        'INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, ' +
          'subject_id, subject_digest, check_policy_digest, status, decision_actor, reason, decided_at) ' +
          'VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        timestamp,
        valid.projectId,
        timestamp,
        valid.subjectType,
        valid.subjectId,
        valid.subjectDigest,
        valid.checkPolicyDigest,
        valid.status,
        valid.decisionActor,
        valid.reason,
        valid.decidedAtUtcMs,
      );
    } catch (error) {
      throw mapConstraintError(error, operation, entity, 'approval');
    }
    const reread = db.prepare<[string], ApprovalSqlRow>(`${SELECT_APPROVAL} WHERE id = ?`).get(id);
    return approvalFromRow(reread as ApprovalSqlRow);
  }

  /**
   * P03-2 / F-002：Feature 计划审批状态 CAS 更新（事务内）。单语句条件 UPDATE
   * 只触达 plan_status/revision/updated_at（不改计划内容/摘要/标题/Task）；
   * 目标缺失 not_found、跨项目 ownership（抛出零写入）；expectedRevision 为
   * Feature 聚合 revision，不匹配或条件 UPDATE 未命中均 conflict（携带
   * expected/actual）。
   */
  function updateFeaturePlanStatusInTransaction(input: unknown): FeatureRecord {
    const operation = 'PlanStore.updateFeaturePlanStatus';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateUpdateFeaturePlanStatusInput(input, operation);
    const db = session.database;
    const entity: StorageEntityRef = {
      type: 'feature',
      projectId: valid.projectId,
      id: valid.featureId,
    };
    const row = db
      .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
      .get(valid.featureId);
    if (row === undefined) {
      throw notFound(operation, entity, `Feature ${valid.featureId} 不存在`);
    }
    if (row.project_id !== valid.projectId) {
      throw ownership(operation, entity, '目标 Feature 不属于声明的项目（跨项目目标被拒绝）');
    }
    const casConflict = (): StorageError =>
      conflict(operation, '计划审批状态更新 CAS 不匹配（旧 revision 拒绝）', entity, {
        reason: 'conflict',
        expectedRevision: valid.expectedRevision,
        actualRevision: row.revision,
        entityType: 'feature',
      });
    if (row.revision !== valid.expectedRevision) {
      throw casConflict();
    }
    const timestamp = nowUtcMs();
    // 单语句条件 UPDATE：同 revision 竞争决策/编辑仅一个生效。
    const updated = db
      .prepare(
        'UPDATE features SET plan_status = ?, revision = revision + 1, updated_at = ? ' +
          'WHERE id = ? AND revision = ?',
      )
      .run(valid.planStatus, timestamp, valid.featureId, valid.expectedRevision);
    if (updated.changes !== 1) {
      throw casConflict();
    }
    const reread = db
      .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
      .get(valid.featureId);
    return featureFromRow(reread as FeatureSqlRow);
  }

  /**
   * F-008：修订事务内读取 Feature 计划快照（Feature + 全部 Task + 全部边；
   * 缺失 not_found、跨项目 ownership，与插入/标签编辑原语同一判定）。
   */
  function getFeaturePlanInTransaction(projectId: string, featureId: string): FeaturePlanSnapshot {
    const operation = 'PlanStore.getFeaturePlan';
    assertOpen(operation);
    assertInTransaction(operation);
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validFeatureId = validateStableId(featureId, { operation }, 'featureId');
    const entity: StorageEntityRef = { type: 'feature', projectId: validProjectId, id: validFeatureId };
    const db = session.database;
    const featureRow = db
      .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
      .get(validFeatureId);
    if (featureRow === undefined) {
      throw notFound(operation, entity, `Feature ${validFeatureId} 不存在`);
    }
    if (featureRow.project_id !== validProjectId) {
      throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目目标被拒绝）');
    }
    const taskRows = db
      .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`)
      .all(validFeatureId) as TaskSqlRow[];
    const dependencyRows = db
      .prepare<[string], TaskDependencySqlRow>(`${SELECT_TASK_DEPENDENCY} WHERE feature_id = ? ORDER BY task_id, depends_on_id`)
      .all(validFeatureId) as TaskDependencySqlRow[];
    return {
      feature: featureFromRow(featureRow),
      tasks: taskRows.map(taskFromRow),
      dependencies: dependencyRows.map(taskDependencyFromRow),
    };
  }

  /**
   * P03-1 / F-008：实质计划修订整体替换（同一写事务内）。写入顺序：Feature
   * 聚合 CAS 条件 UPDATE（一次 CAS 一次递增，先于成员写入）→ 删除全部旧边 →
   * 删除被移除成员 → 保留成员业务内容 UPDATE（策略副本/状态/创建时间不变，
   * revision 递增一次）→ 新建成员 INSERT（创建策略副本，pending，revision=1）→
   * 新边 INSERT。保留/新建由库内既有成员身仈权威划分；新成员 ID 与库内任何
   * 既有任务冲突即 conflict；最终边集合 DFS 复核无环（防御纵深）。
   */
  function replaceFeaturePlanInTransaction(input: unknown): FeaturePlanReplaceResult {
    const operation = 'PlanStore.replaceFeaturePlan';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateReplaceFeaturePlanInput(input, operation);
    const db = session.database;
    const entity: StorageEntityRef = {
      type: 'feature',
      projectId: valid.projectId,
      id: valid.featureId,
    };
    const featureRow = db
      .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
      .get(valid.featureId);
    if (featureRow === undefined) {
      throw notFound(operation, entity, `Feature ${valid.featureId} 不存在`);
    }
    if (featureRow.project_id !== valid.projectId) {
      throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目目标被拒绝）');
    }
    // 库内既有成员身份（同事务读取，串行化无竞争窗口）。P05-1 / F-002 起业务
    // 计划成员只含 kind='coding' 行：planning Task 不参与保留/移除划分，也不被
    // 计划修订删除（保留其 Attempt/Session 历史引用；应用候选时同样保留）。
    const existingRows = db
      .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`)
      .all(valid.featureId) as TaskSqlRow[];
    const existingIds = new Set(existingRows.map((row) => row.id));
    const finalIds = new Set(valid.tasks.map((task) => task.id));
    // 新成员 ID 全局唯一性：与库内任何其他 Feature 任务冲突即拒绝（不覆盖）。
    for (const task of valid.tasks) {
      if (existingIds.has(task.id)) {
        continue;
      }
      const clash = db
        .prepare<[string], { feature_id: string }>('SELECT feature_id FROM tasks WHERE id = ?')
        .get(task.id);
      if (clash !== undefined) {
        throw conflict(
          operation,
          `任务 ${task.id} 已存在（重复身份拒绝，不覆盖）`,
          { type: 'task', projectId: valid.projectId, id: task.id },
          { reason: 'task_already_exists', taskId: task.id },
        );
      }
    }
    // 最终边集合环检测（防御纵深；应用层纯校验已先行）。
    assertNoDependencyCycle(valid.dependencies, operation, entity);

    const keptTasks = valid.tasks.filter((task) => existingIds.has(task.id));
    const createdTasks = valid.tasks.filter((task) => !existingIds.has(task.id));
    const removedTaskIds = existingRows
      .filter((row) => !finalIds.has(row.id))
      .map((row) => row.id);

    // Feature 聚合 CAS：先比对再单语句条件 UPDATE（防御纵深，事务内串行化）。
    const casConflict = (): StorageError =>
      conflict(operation, '计划修订 CAS 不匹配（旧 revision 拒绝）', entity, {
        reason: 'conflict',
        expectedRevision: valid.expectedRevision,
        actualRevision: featureRow.revision,
        entityType: 'feature',
      });
    if (featureRow.revision !== valid.expectedRevision) {
      throw casConflict();
    }
    const timestamp = nowUtcMs();
    /** 防御纵深：DDL 约束违规映射为结构化错误（按写入目标表选择 kind，不泄漏 SQL 原文）。 */
    const guarded = <R>(kind: 'feature' | 'task' | 'task_dependency', run: () => R): R => {
      try {
        return run();
      } catch (error) {
        if (error instanceof StorageError) {
          throw error;
        }
        throw mapConstraintError(error, operation, entity, kind);
      }
    };
    guarded('feature', () => {
      const updatedFeature = db
        .prepare(
          'UPDATE features SET title = ?, description = ?, labels = ?, source_refs = ?, plan_digest = ?, ' +
            'plan_status = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
        )
        .run(
          valid.feature.title,
          valid.feature.description,
          JSON.stringify(valid.feature.labels),
          JSON.stringify(valid.feature.sourceRefs),
          valid.feature.planDigest,
          valid.feature.planStatus,
          timestamp,
          valid.featureId,
          valid.expectedRevision,
        );
      if (updatedFeature.changes !== 1) {
        throw casConflict();
      }
    });

    // 旧边整体删除（边插后不可变；修订在聚合事务内整体替换）。
    guarded('task_dependency', () => {
      db.prepare<[string]>('DELETE FROM task_dependencies WHERE feature_id = ?').run(valid.featureId);
    });
    // 被移除成员删除（历史证据由事件流承载，不伪造成员“从未存在”）。
    for (const removedId of removedTaskIds) {
      guarded('task', () => {
        db.prepare<[string, string]>('DELETE FROM tasks WHERE feature_id = ? AND id = ?').run(
          valid.featureId,
          removedId,
        );
      });
    }
    // 保留成员：业务内容整体替换（含标签），策略副本/状态/创建时间不变，
    // revision 递增一次（聚合级整体替换的一部分，与 Feature 聚合同组生效）。
    for (const task of keptTasks) {
      guarded('task', () => {
        const updatedTask = db
          .prepare(
            'UPDATE tasks SET title = ?, description = ?, labels = ?, languages = ?, complexity = ?, acceptance = ?, ' +
              'requirements_refs = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND feature_id = ?',
          )
          .run(
            task.title,
            task.description,
            JSON.stringify(task.labels),
            JSON.stringify(task.languages),
            task.complexity,
            JSON.stringify(task.acceptance),
            JSON.stringify(task.requirementsRefs),
            timestamp,
            task.id,
            valid.featureId,
          );
        if (updatedTask.changes !== 1) {
          throw new StorageError(
            'corrupt',
            operation,
            `${operation}: 保留成员 ${task.id} 在替换中缺失（防御纵深拒绝）`,
            {
              entity: { type: 'task', id: task.id, projectId: valid.projectId },
              details: { reason: 'kept_member_missing' },
            },
          );
        }
      });
    }
    // 新建成员：创建策略副本 + pending + revision=1（状态恒为创建初值）。
    for (const task of createdTasks) {
      guarded('task', () => {
        db.prepare(
          'INSERT INTO tasks (id, created_at, project_id, revision, updated_at, feature_id, title, status, ' +
            'complexity, description, labels, languages, acceptance, requirements_refs, execution_config, config_source, config_source_key) ' +
            "VALUES (?, ?, ?, 1, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          task.id,
          timestamp,
          valid.projectId,
          timestamp,
          valid.featureId,
          task.title,
          task.complexity,
          task.description,
          JSON.stringify(task.labels),
          JSON.stringify(task.languages),
          JSON.stringify(task.acceptance),
          JSON.stringify(task.requirementsRefs),
          JSON.stringify(task.executionConfig),
          task.configSource,
          task.configSourceKey,
        );
      });
    }
    // 新边插入（端点已在端口校验内限定为最终成员集合）。
    for (const edge of valid.dependencies) {
      guarded('task_dependency', () => {
        db.prepare(
          'INSERT INTO task_dependencies (id, created_at, revision, updated_at, project_id, feature_id, task_id, depends_on_id) ' +
            'VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
        ).run(
          randomUUID(),
          timestamp,
          timestamp,
          valid.projectId,
          valid.featureId,
          edge.taskId,
          edge.dependsOnId,
        );
      });
    }

    const feature = featureFromRow(
      db.prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`).get(valid.featureId)!,
    );
    const tasks = (
      db.prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`).all(valid.featureId) as TaskSqlRow[]
    ).map(taskFromRow);
    return {
      feature,
      tasks,
      keptTaskIds: keptTasks.map((task) => task.id),
      createdTaskIds: createdTasks.map((task) => task.id),
      removedTaskIds,
    };
  }

  /* ------------------ F-006 查询读取（非事务写路径） ------------------ */

  /** 查询读取：写事务内调用是编程错误（查询面绝不并入写事务/不产生副作用）。 */
  function assertNotInTransaction(operation: string): void {
    if (session.database.inTransaction) {
      throw new TypeError(`${operation}: 计划查询读取不得嵌套在写事务内（编程错误）`);
    }
  }

  /** 查询读取的稳定 ID 入口校验（未知输入 → validation；不读 SQL）。 */
  function planReadId(
    operation: string,
    value: unknown,
    field: string,
    entityType: StorageEntityRef['type'],
  ): string {
    return validateStableId(value, { operation, entity: { type: entityType } }, field);
  }

  function assertPlanListRequest(request: PlanListRequest): void {
    if (
      request === null ||
      typeof request !== 'object' ||
      (request.afterId !== null &&
        (typeof request.afterId !== 'string' || request.afterId.length === 0)) ||
      typeof request.limit !== 'number' ||
      !Number.isInteger(request.limit) ||
      request.limit < 1 || request.limit > PLAN_LIST_MAX_LIMIT
    ) {
      throw new TypeError('PlanStore.list: request 必须是 {afterId: string|null, limit: 1..200 整数}（已校验分页形态）');
    }
  }

  /**
   * 层级列表 SELECT：可见范围谓词（project_id）随查询下推，与父级过滤、
   * 键集下界（id > afterId）同一条 WHERE，再 ORDER BY id LIMIT n+1——先收窄
   * 再分页；父级跨项目/不存在/空父级统一空页，不泄漏存在性。
   */
  function listPlanRows<T>(
    operation: string,
    visibility: unknown,
    select: string,
    projectId: unknown,
    parent: { readonly column: string; readonly value: unknown; readonly entityType: StorageEntityRef['type'] } | null,
    request: PlanListRequest,
    mapRow: (row: unknown) => T,
    extraCondition?: string,
  ): PlanRecordPage<T> {
    assertOpen(operation);
    assertNotInTransaction(operation);
    // 可见范围形状非法 = 可信装配编程错误（TypeError），不折算客户端错误。
    assertPrincipalVisibility(visibility);
    assertPlanListRequest(request);
    const validProjectId = planReadId(operation, projectId, 'projectId', 'project');
    const conditions = ['id > ?', 'project_id = ?'];
    const params: unknown[] = [request.afterId ?? '', validProjectId];
    if (parent !== null) {
      const validParentId = planReadId(operation, parent.value, parent.column, parent.entityType);
      conditions.push(`${parent.column} = ?`);
      params.push(validParentId);
    }
    const visible = visibilityCondition(visibility, 'project_id');
    if (visible.condition !== undefined) {
      conditions.push(visible.condition);
      params.push(...visible.params);
    }
    if (extraCondition !== undefined) {
      conditions.push(extraCondition);
    }
    const labels = entityLabelCondition('labels', request);
    conditions.push(labels.condition);
    params.push(...labels.params);
    params.push(request.limit + 1);
    const rows = session.database
      .prepare<unknown[], unknown>(
        `${select} WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT ?`,
      )
      .all(...params);
    const hasMore = rows.length > request.limit;
    const pageRows = hasMore ? rows.slice(0, request.limit) : rows;
    return {
      records: pageRows.map(mapRow),
      nextId: hasMore ? ((pageRows[pageRows.length - 1] as { id?: string } | undefined)?.id ?? null) : null,
    };
  }

  function readPhaseRecord(phaseId: unknown): PhaseRecord | undefined {
    const operation = 'PlanStore.readPhase';
    assertOpen(operation);
    assertNotInTransaction(operation);
    const id = planReadId(operation, phaseId, 'phaseId', 'phase');
    const row = session.database
      .prepare<[string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ?`)
      .get(id);
    return row === undefined ? undefined : phaseFromRow(row);
  }

  function readPhaseGraphView(projectId: unknown, phaseId: unknown): PhaseFeatureGraphView | undefined {
    const operation = 'PlanStore.readPhaseGraphView';
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validPhaseId = planReadId(operation, phaseId, 'phaseId', 'phase');
    return transactSqliteConsistentRead(session, operation, (db) => {
      const phaseRow = db
        .prepare<[string, string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ? AND project_id = ?`)
        .get(validPhaseId, validProjectId);
      if (phaseRow === undefined) return undefined;
      const featureRows = db
        .prepare<[string, string], FeatureSqlRow>(
          `${SELECT_FEATURE} WHERE project_id = ? AND phase_id = ? ORDER BY id ASC`,
        )
        .all(validProjectId, validPhaseId) as FeatureSqlRow[];
      const edgeRows = db
        .prepare<[string, string], FeatureDependencySqlRow>(
          'SELECT id, created_at, project_id, revision, updated_at, phase_id, feature_id, depends_on_id, code_baseline_ref ' +
            'FROM feature_dependencies WHERE project_id = ? AND phase_id = ? ORDER BY feature_id ASC, depends_on_id ASC',
        )
        .all(validProjectId, validPhaseId) as FeatureDependencySqlRow[];
      const countRows = db
        .prepare<[string, string], { feature_id: string; count: number }>(
          "SELECT t.feature_id, COUNT(*) AS count FROM tasks t JOIN features f ON f.id = t.feature_id " +
            "WHERE t.project_id = ? AND f.phase_id = ? AND t.kind = 'coding' GROUP BY t.feature_id",
        )
        .all(validProjectId, validPhaseId) as { feature_id: string; count: number }[];
      const activeStatuses = ACTIVE_EXECUTION_STATUSES as readonly string[];
      const activePlaceholders = activeStatuses.map(() => '?').join(', ');
      const activeRows = db
        .prepare<[string, string, ...string[]], { feature_id: string }>(
          `SELECT DISTINCT feature_id FROM execution_batches WHERE project_id = ? AND phase_id = ? AND status IN (${activePlaceholders}) ORDER BY feature_id ASC`,
        )
        .all(validProjectId, validPhaseId, ...activeStatuses) as { feature_id: string }[];
      const taskCounts: Record<string, number> = {};
      for (const row of countRows) taskCounts[row.feature_id] = row.count;
      // F-004（P07 DAG）：同事务投影边级/节点级集成证据（含 plan revision 与摘要核对）。
      const evidence = readFeatureDagIntegrationEvidenceInView(db, {
        projectId: validProjectId,
        phaseId: validPhaseId,
        operation,
        featureIds: new Set(featureRows.map((row) => row.id)),
        edges: edgeRows.map((row) => ({ featureId: row.feature_id, dependsOnId: row.depends_on_id })),
      });
      // F-013（P08 DAG）：同事务读取稳定层级展示编码（display-only 别名）。
      const phaseCodeRow = db
        .prepare<[string, string], { code: string }>(
          "SELECT code FROM entity_display_codes WHERE project_id = ? AND entity_kind = 'phase' AND entity_id = ?",
        )
        .get(validProjectId, validPhaseId);
      const featureCodeRows = db
        .prepare<[string, string], { entity_id: string; code: string }>(
          "SELECT entity_id, code FROM entity_display_codes WHERE project_id = ? AND entity_kind = 'feature' AND parent_id = ?",
        )
        .all(validProjectId, validPhaseId) as { entity_id: string; code: string }[];
      const featureDisplayCodes = new Map<string, string>(featureCodeRows.map(row => [row.entity_id, row.code]));
      return {
        phase: phaseFromRow(phaseRow),
        features: featureRows.map(featureFromRow),
        dependencies: edgeRows.map((row) => ({
          id: row.id,
          projectId: row.project_id,
          phaseId: row.phase_id,
          featureId: row.feature_id,
          dependsOnId: row.depends_on_id,
          codeBaselineRef: row.code_baseline_ref,
          revision: row.revision,
          integrationEvidence: evidence.edgeEvidence.get(featureDagEdgeEvidenceKey(row.feature_id, row.depends_on_id)) ?? null,
        })),
        taskCounts,
        activeFeatureIds: activeRows.map((row) => row.feature_id),
        nodeIntegrationEvidence: evidence.nodeEvidence,
        edgeIntegrationEvidence: evidence.edgeEvidence,
        phaseDisplayCode: phaseCodeRow?.code ?? null,
        featureDisplayCodes,
      };
    });
  }

  function readTaskRecord(taskId: unknown): TaskRecord | undefined {
    const operation = 'PlanStore.readTask';
    assertOpen(operation);
    assertNotInTransaction(operation);
    const id = planReadId(operation, taskId, 'taskId', 'task');
    const row = session.database
      .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE id = ?`)
      .get(id);
    return row === undefined ? undefined : taskFromRow(row);
  }

  function validateTaskStrategyReapplicationIds(
    operation: string,
    projectId: unknown,
    taskIds: readonly unknown[],
  ): { readonly projectId: string; readonly taskIds: readonly string[] } {
    const context = { operation, entity: { type: 'project' as const } };
    const validProjectId = validateStableId(projectId, context, 'projectId');
    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      throw new StorageError('validation', operation, 'taskIds 必须是非空数组', {
        entity: { type: 'project', id: validProjectId }, details: { field: 'taskIds' },
      });
    }
    const validTaskIds = taskIds.map((taskId, index) =>
      validateStableId(taskId, context, `taskIds[${index}]`),
    );
    if (new Set(validTaskIds).size !== validTaskIds.length) {
      throw new StorageError('validation', operation, 'taskIds 不得重复', {
        entity: { type: 'project', id: validProjectId }, details: { field: 'taskIds' },
      });
    }
    return { projectId: validProjectId, taskIds: validTaskIds };
  }

  function readTaskStrategyReapplicationViewFromDatabase(
    db: typeof session.database,
    operation: string,
    validProjectId: string,
    validTaskIds: readonly string[],
  ): TaskStrategyReapplicationReadView {
    const projectExists = db.prepare<[string], { id: string }>(
      'SELECT id FROM projects WHERE id = ?',
    ).get(validProjectId) !== undefined;
    const globalRow = db.prepare<[], { revision: number; payload: string }>(
      "SELECT revision, payload FROM global_settings WHERE id = 'global'",
    ).get();
    const projectRow = db.prepare<[string], { revision: number; payload: string }>(
      'SELECT revision, payload FROM project_settings WHERE project_id = ?',
    ).get(validProjectId);
    const settings = (
      row: { readonly revision: number; readonly payload: string } | undefined,
      scope: 'global' | 'project',
    ) => row === undefined ? null : {
      revision: row.revision,
      payload: parseStoredSettingsPayload(row.payload, {
        operation,
        entity: scope === 'global'
          ? { type: 'global_settings', id: 'global' }
          : { type: 'project_settings', projectId: validProjectId },
      }),
    };

    const placeholders = validTaskIds.map(() => '?').join(',');
    const rows = db.prepare<unknown[], TaskSqlRow>(
      `${SELECT_TASK} WHERE id IN (${placeholders}) ORDER BY id`,
    ).all(...validTaskIds) as TaskSqlRow[];
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const tasks: TaskStrategyReapplicationTaskFact[] = validTaskIds.map((taskId) => {
      const row = rowById.get(taskId);
      if (row === undefined) {
        return {
          task: null,
          ownership: 'missing',
          execution: { hasExecutionHistory: false, hasActiveExecutionInputs: false, hasAuthorizedBatchScope: false },
        };
      }
      const task = taskFromRow(row);
      if (task.projectId !== validProjectId) {
        return {
          task,
          ownership: 'other_project',
          execution: { hasExecutionHistory: false, hasActiveExecutionInputs: false, hasAuthorizedBatchScope: false },
        };
      }
      const hasAttempt = db.prepare<[string, string], { present: number }>(
        'SELECT EXISTS (SELECT 1 FROM attempts WHERE project_id = ? AND task_id = ?) AS present',
      ).get(validProjectId, task.id)?.present === 1;
      const hasRun = db.prepare<[string, string], { present: number }>(
        'SELECT EXISTS (SELECT 1 FROM runs WHERE project_id = ? AND feature_id = ?) AS present',
      ).get(validProjectId, task.featureId)?.present === 1;
      const hasActiveRun = db.prepare<[string, string], { present: number }>(
        "SELECT EXISTS (SELECT 1 FROM runs WHERE project_id = ? AND feature_id = ? AND status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted')) AS present",
      ).get(validProjectId, task.featureId)?.present === 1;
      const hasAuthorizedBatch = db.prepare<[string, string], { present: number }>(
        'SELECT EXISTS (SELECT 1 FROM execution_batch_members WHERE project_id = ? AND feature_id = ?) AS present',
      ).get(validProjectId, task.featureId)?.present === 1;
      return {
        task,
        ownership: 'same_project',
        execution: {
          hasExecutionHistory: hasAttempt || hasRun,
          hasActiveExecutionInputs: hasActiveRun,
          hasAuthorizedBatchScope: hasAuthorizedBatch,
        },
      };
    });
    return {
      projectExists,
      globalSettings: settings(globalRow, 'global'),
      projectSettings: settings(projectRow, 'project'),
      tasks,
    };
  }

  function readTaskStrategyReapplicationView(
    projectId: unknown,
    taskIds: readonly unknown[],
  ): TaskStrategyReapplicationReadView {
    const operation = 'PlanStore.readTaskStrategyReapplicationView';
    assertOpen(operation);
    const valid = validateTaskStrategyReapplicationIds(operation, projectId, taskIds);
    return transactSqliteConsistentRead(session, operation, (db) =>
      readTaskStrategyReapplicationViewFromDatabase(db, operation, valid.projectId, valid.taskIds));
  }

  function readTaskStrategyReapplicationViewInTransaction(
    projectId: unknown,
    taskIds: readonly unknown[],
  ): TaskStrategyReapplicationReadView {
    const operation = 'PlanStore.readTaskStrategyReapplicationViewInTransaction';
    assertOpen(operation);
    assertInTransaction(operation);
    const valid = validateTaskStrategyReapplicationIds(operation, projectId, taskIds);
    return readTaskStrategyReapplicationViewFromDatabase(
      session.database, operation, valid.projectId, valid.taskIds);
  }

  /**
   * F-006：Feature 计划详情 + 完整同 Feature Task DAG 的一致读视图（单一
   * BEGIN DEFERRED 读事务）。并发修订只能观察到完整修订前或修订后：视图内
   * Feature 行、全部 Task 行与全部依赖边来自同一快照，不存在新 Task 配旧边/
   * 旧摘要的混合状态；嵌套于写事务内调用是编程错误（TypeError）。
   */
  function readFeaturePlanView(featureId: unknown): FeaturePlanView | undefined {
    const operation = 'PlanStore.readFeaturePlanView';
    const id = planReadId(operation, featureId, 'featureId', 'feature');
    return transactSqliteConsistentRead(session, operation, (db) => {
      const featureRow = db
        .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
        .get(id);
      if (featureRow === undefined) {
        return undefined;
      }
      const taskRows = db
        .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`)
        .all(id) as TaskSqlRow[];
      const dependencyRows = db
        .prepare<[string], TaskDependencySqlRow>(
          `${SELECT_TASK_DEPENDENCY} WHERE feature_id = ? ORDER BY task_id, depends_on_id`,
        )
        .all(id) as TaskDependencySqlRow[];
      return {
        feature: featureFromRow(featureRow),
        tasks: taskRows.map((row) => taskFromRow(row)),
        dependencies: dependencyRows.map((row) => taskDependencyFromRow(row)),
      };
    });
  }

  /**
   * P03-2 / F-002：Feature + 全部决策记录的一致读视图（单一 DEFERRED 读事务）；
   * 排序稳定（decided_at → id）；未命中返回 undefined（可见性折叠由应用层
   * 统一为 not_found）。
   */
  function readFeatureApprovalsView(featureId: unknown): FeatureApprovalsView | undefined {
    const operation = 'PlanStore.readFeatureApprovalsView';
    const id = planReadId(operation, featureId, 'featureId', 'feature');
    return transactSqliteConsistentRead(session, operation, (db) => {
      const featureRow = db
        .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
        .get(id);
      if (featureRow === undefined) {
        return undefined;
      }
      const feature = featureFromRow(featureRow);
      const approvalRows = db
        .prepare<[string], ApprovalSqlRow>(
          `${SELECT_APPROVAL} WHERE subject_type = 'feature_plan' AND subject_id = ? ORDER BY decided_at, id`,
        )
        .all(id) as ApprovalSqlRow[];
      // P03-2 / F-003：全局与项目当前配置来自同一 DEFERRED 读视图（供有效
      // 批准核验在同一权威视图内计算当前适用检查政策身份）；持久 payload
      // 重新经结构校验，损坏 corrupt 拒绝（fail-closed）。
      const globalRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM global_settings WHERE id = ?',
        )
        .get('global');
      const projectRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM project_settings WHERE project_id = ?',
        )
        .get(feature.projectId);
      return {
        feature,
        approvals: approvalRows.map((row) => approvalFromRow(row)),
        taskIds: db.prepare("SELECT id FROM tasks WHERE feature_id=? AND kind='coding' ORDER BY id").all(id).map(row => (row as {id:string}).id),
        // P05-1 / F-011：taskCount 只统计 kind='coding' 的业务 Task；planning
        // Task 是规划历史身份，不计入可编码业务 Task 或完成数量。
        taskCount:
          db
            .prepare<[string], { n: number }>(
              "SELECT COUNT(*) AS n FROM tasks WHERE feature_id = ? AND kind = 'coding'",
            )
            .get(id)?.n ?? 0,
        settings: {
          global:
            globalRow === undefined
              ? null
              : {
                  scopeRevision: globalRow.revision,
                  payload: parseStoredSettingsPayload(globalRow.payload, {
                    operation,
                    entity: { type: 'global_settings', id: 'global' },
                  }),
                },
          project:
            projectRow === undefined
              ? null
              : {
                  scopeRevision: projectRow.revision,
                  payload: parseStoredSettingsPayload(projectRow.payload, {
                    operation,
                    entity: { type: 'project_settings', projectId: feature.projectId },
                  }),
                },
        },
      };
    });
  }

  /**
   * P03-2 / F-006：执行输入准备一致读视图（单一 DEFERRED 读事务）：Feature +
   * 全部 Task + 全部依赖边 + 全部决策记录 + 全局/项目当前配置在同一快照内
   * 取得（并发修订/决策/配置变化只能观察到完整前后状态）。跨项目抛
   * ownership；嵌套写事务 TypeError（transactSqliteConsistentRead 把关）。
   */
  function readExecutionInputPreparationView(
    projectId: string,
    featureId: string,
  ): ExecutionInputPreparationView | undefined {
    const operation = 'PlanStore.readExecutionInputPreparationView';
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validFeatureId = validateStableId(featureId, { operation }, 'featureId');
    const entity: StorageEntityRef = { type: 'feature', projectId: validProjectId, id: validFeatureId };
    return transactSqliteConsistentRead(session, operation, (db) => {
      const featureRow = db
        .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
        .get(validFeatureId);
      if (featureRow === undefined) {
        return undefined;
      }
      if (featureRow.project_id !== validProjectId) {
        throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目目标被拒绝）');
      }
      const taskRows = db
        .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`)
        .all(validFeatureId) as TaskSqlRow[];
      const dependencyRows = db
        .prepare<[string], TaskDependencySqlRow>(
          `${SELECT_TASK_DEPENDENCY} WHERE feature_id = ? ORDER BY task_id, depends_on_id`,
        )
        .all(validFeatureId) as TaskDependencySqlRow[];
      const approvalRows = db
        .prepare<[string], ApprovalSqlRow>(
          `${SELECT_APPROVAL} WHERE subject_type = 'feature_plan' AND subject_id = ? ORDER BY decided_at, id`,
        )
        .all(validFeatureId) as ApprovalSqlRow[];
      // 全局与项目当前配置来自同一 DEFERRED 读视图（检查政策身份的权威输入）；
      // 持久 payload 重新经结构校验，损坏 corrupt 拒绝（fail-closed）。
      const globalRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM global_settings WHERE id = ?',
        )
        .get('global');
      const projectRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM project_settings WHERE project_id = ?',
        )
        .get(validProjectId);
      return {
        feature: featureFromRow(featureRow),
        tasks: taskRows.map((row) => taskFromRow(row)),
        dependencies: dependencyRows.map((row) => taskDependencyFromRow(row)),
        approvals: approvalRows.map((row) => approvalFromRow(row)),
        profile: readExecutionProfileSnapshot(validProjectId, operation),
        settings: {
          global:
            globalRow === undefined
              ? null
              : {
                  scopeRevision: globalRow.revision,
                  payload: parseStoredSettingsPayload(globalRow.payload, {
                    operation,
                    entity: { type: 'global_settings', id: 'global' },
                  }),
                },
          project:
            projectRow === undefined
              ? null
              : {
                  scopeRevision: projectRow.revision,
                  payload: parseStoredSettingsPayload(projectRow.payload, {
                    operation,
                    entity: { type: 'project_settings', projectId: validProjectId },
                  }),
                },
        },
      };
    });
  }

  function readExecutionPreviewScopeView(
    projectId: string,
    selection: ExecutionPreviewSelection,
  ): ExecutionPreviewScopeView | undefined {
    const operation = 'PlanStore.readExecutionPreviewScopeView';
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const hasPhase = selection.phaseId !== null;
    const requestedIds = [...selection.featureIds];
    if (hasPhase === (requestedIds.length > 0)) {
      throw new StorageError('validation', operation, 'Phase 与 Feature 选择器必须恰有一个', {
        details: { reason: hasPhase ? 'multiple_scope_selectors' : 'missing_scope_selector' },
      });
    }
    const validPhaseId = hasPhase
      ? validateStableId(selection.phaseId, { operation }, 'phaseId')
      : null;
    const validFeatureIds = requestedIds.map((id, index) => validateStableId(id, { operation }, `featureIds[${index}]`));
    const maxMembers = 16;
    if (validFeatureIds.length > maxMembers) {
      throw new StorageError('validation', operation, '执行预览范围超过成员上限', {
        details: { reason: 'limit_exceeded', limit: maxMembers },
      });
    }
    return transactSqliteConsistentRead(session, operation, (db) => {
      const projectRow = db.prepare<[string], { id: string; status: string }>(
        'SELECT id, status FROM projects WHERE id = ?',
      ).get(validProjectId);
      if (projectRow === undefined) {
        throw notFound(operation, { type: 'project', id: validProjectId }, `项目 ${validProjectId} 不存在`);
      }
      if (!(['active', 'archiving', 'archived', 'deleting'] as readonly string[]).includes(projectRow.status)) {
        throw new StorageError('corrupt', operation, '项目状态非法', {
          entity: { type: 'project', id: validProjectId }, details: { reason: 'invalid_status' },
        });
      }

      const selectedRows: FeatureSqlRow[] = [];
      if (validPhaseId !== null) {
        const phase = db.prepare<[string, string], PhaseSqlRow>(
          `${SELECT_PHASE} WHERE id = ? AND project_id = ?`,
        ).get(validPhaseId, validProjectId);
        if (phase === undefined) {
          const foreignPhase = db.prepare<[string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ?`).get(validPhaseId);
          if (foreignPhase !== undefined && foreignPhase.project_id !== validProjectId) {
            throw ownership(operation, { type: 'phase', projectId: validProjectId, id: validPhaseId }, 'Phase 不属于声明的项目');
          }
          return undefined;
        }
      } else {
        for (const featureId of validFeatureIds) {
          const row = db.prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`).get(featureId);
          if (row === undefined) return undefined;
          if (row.project_id !== validProjectId) {
            throw ownership(operation, { type: 'feature', projectId: validProjectId, id: featureId }, 'Feature 不属于声明的项目');
          }
          selectedRows.push(row);
        }
      }

      const phaseId = validPhaseId ?? selectedRows[0]?.phase_id;
      if (phaseId === undefined) return undefined;
      for (const row of selectedRows) {
        if (row.phase_id !== phaseId) {
          throw new StorageError('validation', operation, '显式 Feature 必须属于同一 Phase', {
            entity: { type: 'feature', projectId: validProjectId, id: row.id },
            details: { reason: 'cross_phase', phaseId },
          });
        }
      }
      const phaseRow = db.prepare<[string, string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ? AND project_id = ?`)
        .get(phaseId, validProjectId);
      if (phaseRow === undefined) return undefined;
      const featureRows = db.prepare<[string, string], FeatureSqlRow>(
        `${SELECT_FEATURE} WHERE project_id = ? AND phase_id = ? ORDER BY id ASC`,
      ).all(validProjectId, phaseId) as FeatureSqlRow[];
      const edgeRows = db.prepare<[string, string], FeatureDependencySqlRow>(
        'SELECT id, created_at, project_id, revision, updated_at, phase_id, feature_id, depends_on_id, code_baseline_ref ' +
          'FROM feature_dependencies WHERE project_id = ? AND phase_id = ? ORDER BY feature_id ASC, depends_on_id ASC',
      ).all(validProjectId, phaseId) as FeatureDependencySqlRow[];
      const features = featureRows.map(featureFromRow);
      // F-004（P07 DAG）：预览与调度读取同一套权威集成证据投影（同事务、fail-closed）。
      const previewEvidence = readFeatureDagIntegrationEvidenceInView(db, {
        projectId: validProjectId,
        phaseId,
        operation,
        featureIds: new Set(featureRows.map((row) => row.id)),
        edges: edgeRows.map((row) => ({ featureId: row.feature_id, dependsOnId: row.depends_on_id })),
        excludeCancelledBatches: true,
      });
      const featureEdges: FeatureDependencyRecord[] = edgeRows.map((row) => ({
        id: row.id, projectId: row.project_id, phaseId: row.phase_id,
        featureId: row.feature_id, dependsOnId: row.depends_on_id, codeBaselineRef: row.code_baseline_ref,
        revision: row.revision,
        integrationEvidence: previewEvidence.edgeEvidence.get(featureDagEdgeEvidenceKey(row.feature_id, row.depends_on_id)) ?? null,
      }));
      const graph = evaluateFeatureDag({
        projectId: validProjectId,
        phaseId,
        features: features.map((feature) => ({
          id: feature.id,
          projectId: feature.projectId,
          phaseId: feature.phaseId,
          status: feature.status,
          revision: featureRows.find((row) => row.id === feature.id)?.revision,
          // 集成证据只由权威 integration plan 投影；缺失即 fail-closed 为 null。
          integrationEvidence: previewEvidence.nodeEvidence.get(feature.id) ?? null,
        })),
        existingEdges: featureEdges,
      });
      const requested = validPhaseId === null
        ? [...new Set(validFeatureIds)].sort()
        : featureRows.map((row) => row.id).sort();
      const memberSet = new Set<string>();
      const collect = (featureId: string): void => {
        if (memberSet.has(featureId)) return;
        memberSet.add(featureId);
        for (const edge of featureEdges) {
          if (edge.featureId === featureId) collect(edge.dependsOnId);
        }
      };
      for (const featureId of requested) collect(featureId);
      const memberFeatureIds = graph.topologicalOrder.filter((id) => memberSet.has(id));
      if (memberFeatureIds.length > maxMembers) {
        throw new StorageError('validation', operation, '依赖闭包超过执行预览成员上限', {
          details: { reason: 'closure_limit_exceeded', limit: maxMembers },
        });
      }
      const featureById = new Map(features.map((feature) => [feature.id, feature] as const));
      const readinessById = new Map(graph.readiness.map((item) => [item.featureId, item] as const));
      const taskRowsFor = (featureId: string): TaskSqlRow[] => db.prepare<[string], TaskSqlRow>(
        `${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`,
      ).all(featureId) as TaskSqlRow[];
      const resolveInputs = (feature: FeatureRecord, tasks: readonly TaskRecord[]): ExecutionPreviewResolvedInput[] => {
        const refs = new Map<string, ExecutionPreviewResolvedInput>();
        const collectRefs = (items: readonly PlanArtifactRef[]): void => {
          for (const ref of items) {
            const key = `${ref.artifactId}\\u0000${ref.contentHash ?? ''}`;
            if (!refs.has(key)) refs.set(key, {
              artifactId: ref.artifactId,
              declaredContentHash: ref.contentHash ?? null,
              resolved: null,
              unavailableReason: null,
            });
          }
        };
        collectRefs(feature.sourceRefs);
        for (const task of tasks) collectRefs(task.requirementsRefs);
        return [...refs.values()].map((input) => {
          const artifact = db.prepare<[string, string], { version: number; content_hash: string | null; size_bytes: number | null; status: string }>(
            'SELECT version, content_hash, size_bytes, status FROM artifacts WHERE project_id = ? AND id = ?',
          ).get(validProjectId, input.artifactId);
          if (artifact === undefined) return { ...input, resolved: null, unavailableReason: 'not_found' as const };
          if (artifact.status !== 'ready' || artifact.content_hash === null || artifact.size_bytes === null) {
            return { ...input, resolved: null, unavailableReason: 'not_ready' as const };
          }
          return { ...input, resolved: {
            version: artifact.version, contentHash: artifact.content_hash, sizeBytes: artifact.size_bytes,
          }, unavailableReason: null };
        });
      };
      const activePlaceholders = (ACTIVE_EXECUTION_STATUSES as readonly string[]).map(() => '?').join(', ');
      const members: ExecutionPreviewMemberView[] = memberFeatureIds.map((featureId) => {
        const feature = featureById.get(featureId);
        const readiness = readinessById.get(featureId);
        if (feature === undefined || readiness === undefined) {
          throw new StorageError('corrupt', operation, 'DAG 闭包缺少 Feature 身份', {
            details: { reason: 'invalid_graph', featureId },
          });
        }
        const tasks = taskRowsFor(featureId).map(taskFromRow);
        const dependencies = (db.prepare<[string], TaskDependencySqlRow>(
          `${SELECT_TASK_DEPENDENCY} WHERE feature_id = ? ORDER BY task_id, depends_on_id`,
        ).all(featureId) as TaskDependencySqlRow[]).map(taskDependencyFromRow);
        const approvals = (db.prepare<[string], ApprovalSqlRow>(
          `${SELECT_APPROVAL} WHERE subject_type = 'feature_plan' AND subject_id = ? ORDER BY decided_at, id`,
        ).all(featureId) as ApprovalSqlRow[]).map(approvalFromRow);
        const activeRuns = db.prepare<unknown[], { id: string; status: string }>(
          `SELECT id, status FROM runs WHERE project_id = ? AND feature_id = ? AND status IN (${activePlaceholders}) ORDER BY id`,
        ).all(validProjectId, featureId, ...(ACTIVE_EXECUTION_STATUSES as readonly string[])) as { id: string; status: string }[];
        return {
          feature,
          tasks,
          dependencies,
          approvals,
          resolvedInputs: resolveInputs(feature, tasks),
          activeRuns,
          entity: { revision: feature.revision, planDigest: feature.planDigest },
          readiness,
        };
      });
      const globalRow = db.prepare<[string], { revision: number; payload: string }>(
        'SELECT revision, payload FROM global_settings WHERE id = ?',
      ).get('global');
      const projectSettingsRow = db.prepare<[string], { revision: number; payload: string }>(
        'SELECT revision, payload FROM project_settings WHERE project_id = ?',
      ).get(validProjectId);
      const settings = {
        global: globalRow === undefined ? null : {
          scopeRevision: globalRow.revision,
          payload: parseStoredSettingsPayload(globalRow.payload, { operation, entity: { type: 'global_settings', id: 'global' } }),
        },
        project: projectSettingsRow === undefined ? null : {
          scopeRevision: projectSettingsRow.revision,
          payload: parseStoredSettingsPayload(projectSettingsRow.payload, { operation, entity: { type: 'project_settings', projectId: validProjectId } }),
        },
      };
      const batchRows = db.prepare<unknown[], { id: string; status: string; feature_id: string | null }>(
        `SELECT b.id, b.status, m.feature_id FROM execution_batches b LEFT JOIN execution_batch_members m ON m.project_id = b.project_id AND m.batch_id = b.id ` +
          `WHERE b.project_id = ? AND b.phase_id = ? AND b.status IN (${activePlaceholders}) ORDER BY b.id, m.member_ordinal`,
      ).all(validProjectId, phaseId, ...(ACTIVE_EXECUTION_STATUSES as readonly string[])) as { id: string; status: string; feature_id: string | null }[];
      const batchMap = new Map<string, { id: string; status: string; featureIds: string[] }>();
      for (const row of batchRows) {
        const batch = batchMap.get(row.id) ?? { id: row.id, status: row.status, featureIds: [] };
        if (row.feature_id !== null) batch.featureIds.push(row.feature_id);
        batchMap.set(row.id, batch);
      }
      const occupancy = db.prepare<[], { holder_operation_id: string | null }>(
        "SELECT holder_operation_id FROM baseline_occupancy WHERE id = 'global'",
      ).get();
      const bindingRow = db.prepare<[string], { canonical_path: string; repo_identity: string }>(
        'SELECT canonical_path, repo_identity FROM repository_bindings WHERE project_id = ?',
      ).get(validProjectId);
      return {
        project: { id: projectRow.id, status: projectRow.status as ProjectStatus },
        binding: bindingRow === undefined ? null : { canonicalPath: bindingRow.canonical_path, repoIdentity: bindingRow.repo_identity },
        phase: phaseFromRow(phaseRow),
        selection: { phaseId: validPhaseId, requestedFeatureIds: requested, memberFeatureIds },
        members,
        featureDependencies: featureEdges.filter((edge) => memberSet.has(edge.featureId) && memberSet.has(edge.dependsOnId)),
        settings,
        activePhaseBatches: [...batchMap.values()],
        baselineOccupancy: { holderOperationId: occupancy?.holder_operation_id ?? null },
      };
    });
  }

  function readExecutionPreviewView(projectId: string, featureId: string): ExecutionPreviewView | undefined;
  function readExecutionPreviewView(projectId: string, selection: ExecutionPreviewSelection): ExecutionPreviewScopeView | undefined;
  function readExecutionPreviewView(
    projectId: string,
    featureIdOrSelection: string | ExecutionPreviewSelection,
  ): ExecutionPreviewView | ExecutionPreviewScopeView | undefined {
    if (typeof featureIdOrSelection !== 'string') {
      return readExecutionPreviewScopeView(projectId, featureIdOrSelection);
    }
    const featureId = featureIdOrSelection;
    const operation = 'PlanStore.readExecutionPreviewView';
    const validProjectId = validateStableId(projectId, { operation }, 'projectId');
    const validFeatureId = validateStableId(featureId, { operation }, 'featureId');
    const entity: StorageEntityRef = { type: 'feature', projectId: validProjectId, id: validFeatureId };
    const activeStatusList = ACTIVE_EXECUTION_STATUSES as readonly string[];
    const activePlaceholders = activeStatusList.map(() => '?').join(', ');
    return transactSqliteConsistentRead(session, operation, (db) => {
      const featureRow = db
        .prepare<[string], FeatureSqlRow>(`${SELECT_FEATURE} WHERE id = ?`)
        .get(validFeatureId);
      if (featureRow === undefined) {
        return undefined;
      }
      if (featureRow.project_id !== validProjectId) {
        throw ownership(operation, entity, 'Feature 不属于声明的项目（跨项目目标被拒绝）');
      }
      // Phase 行来自同一读视图（Feature 复合外键保证归属一致）。
      const phaseRow = db
        .prepare<[string], PhaseSqlRow>(`${SELECT_PHASE} WHERE id = ?`)
        .get(featureRow.phase_id) as PhaseSqlRow | undefined;
      if (phaseRow === undefined) {
        throw new StorageError(
          'corrupt',
          operation,
          `${operation}: Feature 所属 Phase 缺失（外部键漂移）`,
          { entity: { type: 'phase', projectId: validProjectId, id: featureRow.phase_id } },
        );
      }
      // 项目最小只读面（状态）与绑定最小只读面（身份）。状态值经枚举核验，
      // 损坏行 fail-closed（不作为有效视图返回）。
      const projectRow = db
        .prepare<[string], { id: string; status: string }>(
          'SELECT id, status FROM projects WHERE id = ?',
        )
        .get(validProjectId) as { id: string; status: string } | undefined;
      if (projectRow === undefined) {
        throw notFound(operation, { type: 'project', id: validProjectId }, `项目 ${validProjectId} 不存在`);
      }
      const projectStatuses = ['active', 'archiving', 'archived', 'deleting'] as const;
      if (!(projectStatuses as readonly string[]).includes(projectRow.status)) {
        throw new StorageError(
          'corrupt',
          operation,
          `${operation}: 项目状态非法（${projectRow.status}）`,
          { entity: { type: 'project', id: validProjectId }, details: { reason: 'invalid_status' } },
        );
      }
      const bindingRow = db
        .prepare<[string], { canonical_path: string; repo_identity: string }>(
          'SELECT canonical_path, repo_identity FROM repository_bindings WHERE project_id = ?',
        )
        .get(validProjectId) as { canonical_path: string; repo_identity: string } | undefined;

      const taskRows = db
        .prepare<[string], TaskSqlRow>(`${SELECT_TASK} WHERE feature_id = ? AND kind = 'coding' ORDER BY id`)
        .all(validFeatureId) as TaskSqlRow[];
      const dependencyRows = db
        .prepare<[string], TaskDependencySqlRow>(
          `${SELECT_TASK_DEPENDENCY} WHERE feature_id = ? ORDER BY task_id, depends_on_id`,
        )
        .all(validFeatureId) as TaskDependencySqlRow[];
      const approvalRows = db
        .prepare<[string], ApprovalSqlRow>(
          `${SELECT_APPROVAL} WHERE subject_type = 'feature_plan' AND subject_id = ? ORDER BY decided_at, id`,
        )
        .all(validFeatureId) as ApprovalSqlRow[];
      const globalRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM global_settings WHERE id = ?',
        )
        .get('global');
      const projectSettingsRow = db
        .prepare<[string], { revision: number; payload: string }>(
          'SELECT revision, payload FROM project_settings WHERE project_id = ?',
        )
        .get(validProjectId);

      // 必需不可变输入引用解析（Feature sourceRefs + Task requirementsRefs 去重；
      // 同一读事务内查权威制品索引，正文永不内联）。
      const feature = featureFromRow(featureRow);
      const tasks = taskRows.map((row) => taskFromRow(row));
      const refMap = new Map<string, ExecutionPreviewResolvedInput>();
      const collectRefs = (refs: readonly PlanArtifactRef[]): void => {
        for (const ref of refs) {
          const key = `${ref.artifactId}\u0000${ref.contentHash ?? ''}`;
          if (!refMap.has(key)) {
            refMap.set(key, {
              artifactId: ref.artifactId,
              declaredContentHash: ref.contentHash ?? null,
              resolved: null,
              unavailableReason: null,
            });
          }
        }
      };
      collectRefs(feature.sourceRefs);
      for (const task of tasks) {
        collectRefs(task.requirementsRefs);
      }
      const resolvedInputs: ExecutionPreviewResolvedInput[] = Array.from(refMap.values())
        .map((input) => {
          const artifactRow = db
            .prepare<[string, string], { version: number; content_hash: string | null; size_bytes: number | null; status: string }>(
              'SELECT version, content_hash, size_bytes, status FROM artifacts WHERE project_id = ? AND id = ?',
            )
            .get(validProjectId, input.artifactId) as
            | { version: number; content_hash: string | null; size_bytes: number | null; status: string }
            | undefined;
          if (artifactRow === undefined) {
            return { ...input, resolved: null, unavailableReason: 'not_found' as const };
          }
          if (
            artifactRow.status !== 'ready' ||
            artifactRow.content_hash === null ||
            artifactRow.size_bytes === null
          ) {
            return { ...input, resolved: null, unavailableReason: 'not_ready' as const };
          }
          return {
            ...input,
            resolved: {
              version: artifactRow.version,
              contentHash: artifactRow.content_hash,
              sizeBytes: artifactRow.size_bytes,
            },
            unavailableReason: null,
          };
        });

      // 活动执行（与迁移 v9 条件唯一部分索引同源的活动集）与基线占用。
      const activeRuns = (
        db
          .prepare<unknown[], { id: string; status: string }>(
            `SELECT id, status FROM runs WHERE project_id = ? AND feature_id = ? AND status IN (${activePlaceholders}) ORDER BY id`,
          )
          .all(validProjectId, validFeatureId, ...activeStatusList) as { id: string; status: string }[]
      ).map((row) => ({ id: row.id, status: row.status }));
      const activeBatchRow = db
        .prepare<unknown[], { id: string; feature_id: string; status: string }>(
          `SELECT id, feature_id, status FROM execution_batches WHERE project_id = ? AND phase_id = ? AND status IN (${activePlaceholders}) ORDER BY id LIMIT 1`,
        )
        .all(validProjectId, featureRow.phase_id, ...activeStatusList)[0] as
        | { id: string; feature_id: string; status: string }
        | undefined;
      const occupancyRow = db
        .prepare<[], { holder_operation_id: string | null }>(
          "SELECT holder_operation_id FROM baseline_occupancy WHERE id = 'global'",
        )
        .get() as { holder_operation_id: string | null } | undefined;

      return {
        project: { id: projectRow.id, status: projectRow.status as ProjectStatus },
        binding:
          bindingRow === undefined
            ? null
            : { canonicalPath: bindingRow.canonical_path, repoIdentity: bindingRow.repo_identity },
        phase: phaseFromRow(phaseRow),
        feature,
        tasks,
        dependencies: dependencyRows.map((row) => taskDependencyFromRow(row)),
        approvals: approvalRows.map((row) => approvalFromRow(row)),
        settings: {
          global:
            globalRow === undefined
              ? null
              : {
                  scopeRevision: globalRow.revision,
                  payload: parseStoredSettingsPayload(globalRow.payload, {
                    operation,
                    entity: { type: 'global_settings', id: 'global' },
                  }),
                },
          project:
            projectSettingsRow === undefined
              ? null
              : {
                  scopeRevision: projectSettingsRow.revision,
                  payload: parseStoredSettingsPayload(projectSettingsRow.payload, {
                    operation,
                    entity: { type: 'project_settings', projectId: validProjectId },
                  }),
                },
        },
        resolvedInputs,
        activeRuns,
        activePhaseBatch:
          activeBatchRow === undefined
            ? null
            : { id: activeBatchRow.id, featureId: activeBatchRow.feature_id, status: activeBatchRow.status },
        baselineOccupancy: {
          holderOperationId: occupancyRow === undefined ? null : occupancyRow.holder_operation_id,
        },
      };
    });
  }

  function listPhaseRecords(
    visibility: unknown,
    projectId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<PhaseRecord> {
    return listPlanRows('PlanStore.listPhases', visibility, SELECT_PHASE, projectId, null, request, (row) =>
      phaseFromRow(row as PhaseSqlRow),
    );
  }

  function listFeatureRecords(
    visibility: unknown,
    projectId: unknown,
    phaseId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<FeatureRecord> {
    return listPlanRows(
      'PlanStore.listFeatures',
      visibility,
      SELECT_FEATURE,
      projectId,
      { column: 'phase_id', value: phaseId, entityType: 'phase' },
      request,
      (row) => featureFromRow(row as FeatureSqlRow),
    );
  }

  function listTaskRecords(
    visibility: unknown,
    projectId: unknown,
    featureId: unknown,
    request: PlanListRequest,
  ): PlanRecordPage<TaskRecord> {
    return listPlanRows(
      'PlanStore.listTasks',
      visibility,
      SELECT_TASK,
      projectId,
      { column: 'feature_id', value: featureId, entityType: 'feature' },
      request,
      (row) => taskFromRow(row as TaskSqlRow),
      // P05-1 / F-002：业务 Task 列表只含 kind='coding' 成员；planning Task 由
      // 规划上下文查询（F-011）提供，不混入业务计划成员分页。
      "kind = 'coding'",
    );
  }

  return {
    insertPhaseInTransaction,
    updatePhaseInTransaction,
    moveFeaturePhaseInTransaction,
    updateFeatureDagInTransaction,
    insertFeatureInTransaction,
    insertTaskInTransaction,
    insertTaskDependencyInTransaction,
    updatePlanEntityLabelsInTransaction,
    appendPlanEventInTransaction,
    getPhaseInTransaction,
    getArtifactInputRefInTransaction,
    getTaskFeatureLinksInTransaction,
    hasTaskExecutionHistoryInTransaction,
    getFeaturePlanInTransaction,
    replaceFeaturePlanInTransaction,
    getTaskInTransaction,
    insertTaskApprovalItemInTransaction,
    listTaskApprovalItemsInTransaction,
    decideTaskApprovalItemInTransaction,
    updateTaskStrategyInTransaction,
    findPlanApprovalInTransaction,
    insertPlanApprovalInTransaction,
    updateFeaturePlanStatusInTransaction,
    listPlanApprovalsInTransaction,
    readPhaseRecord,
    readPhaseGraphView,
    readTaskRecord,
    readTaskStrategyReapplicationView,
    readTaskStrategyReapplicationViewInTransaction,
    readFeaturePlanView,
    readFeatureApprovalsView,
    readExecutionInputPreparationView,
    readExecutionPreviewScopeView,
    readExecutionPreviewView,
    listPhaseRecords,
    listFeatureRecords,
    listTaskRecords,
  };
}
