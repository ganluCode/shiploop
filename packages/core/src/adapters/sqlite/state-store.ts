/**
 * F-006 SQLite StateStore 适配器（adapters 层）：项目与全局/项目当前配置的
 * 基础创建、读取与 expectedRevision CAS 更新。
 *
 * 设计依据：core-design/03 §1-3（端口先校验后持久化、短同步写事务、revision CAS）、
 * core-design/11 §1/§3（projects / global_settings 单例 id=global / project_settings
 * UNIQUE(project_id)；更新走 revision CAS，不建配置历史版本表）与 F-002 端口契约
 * （ports/state-store.ts；语义基线见 test/modules/storage/storage-contracts.test.ts 与
 * test/helpers/in-memory-store.ts——本适配器实现同组行为断言的真实 SQLite 版本）。
 *
 * 不变量：
 * - 输入一律为 unknown，先经 F-002 运行时校验器再持久化：校验失败发生在任何
 *   SQL 执行之前，真实库中没有半条记录；读取持久 JSON 时重新经
 *   parseStoredSettingsPayload 校验，损坏 JSON / 未知 schemaVersion 一律以
 *   kind='corrupt' 拒绝，不作为有效配置返回；
 * - 所有写入在 F-004 短同步写事务（BEGIN IMMEDIATE）内完成：重复创建以事务内
 *   存在性检查给出结构化 conflict（写入被串行化，不存在 check-then-insert 竞争窗口），
 *   CAS 更新以“UPDATE ... WHERE revision = expectedRevision”单语句完成，不采用
 *   先读后无条件覆盖；createProjectWithInitialSettings（F-007）把项目与初始项目配置
 *   封装为同一业务原子操作——两个输入都在任何 SQL 之前完成校验，第二步失败时
 *   整组回滚，无残留项目或配置；跨进程竞争、失败注入与组合写入的深度验证见
 *   test/modules/storage/sqlite/sqlite-cas-and-atomicity.test.ts；
 * - 稳定 ID（UUID）与应用侧 UTC 毫秒时间由注入时钟提供；displayName/description
 *   与标签不参与 ID 或物理路径推导；payload 只保存经校验的结构化 JSON，
 *   不存明文凭据（F-002 Schema 限定 credentialRef 为引用形态）；
 * - 会话已关闭时所有端口操作抛出明确“已关闭”错误，不使用失效连接；
 * - P01-3 / F-005 起新增仓库绑定读写：createProjectWithRepositoryBinding 把
 *   项目与绑定封装为同一业务原子操作（BEGIN IMMEDIATE 下按 canonical_path
 *   检查并插入；同路径已注册时复用胜者返回 already_exists，不新增行、不覆盖
 *   既有元数据；唯一约束冲突时事务回滚后有界核对一次），getRepositoryBinding
 *   按项目读取绑定（项目缺失/无绑定均为 not_found）；P02-2 / F-008 起抽取
 *   createProjectWithBindingInTransaction 同步原语供原子命令事务复用——命令
 *   路径新建时同事务追加唯一一条 project.registered 创建事件，P01 直接
 *   服务首建仍不写事件（契约 §15.3），两者共用同一 SQL/校验/幂等规则；
 * - P01-3 / F-007 起补齐只读查询：listProjects 以绑定参数 + json_each 实现任一/
 *   全部标签筛选与稳定 id 升序键集分页（无新表、无新迁移）；countProjectLabels
 *   按项目去重计数；两者不参与写路径。
 * - P01-3 / F-010 起配置写入扩展：updateGlobalSettings/updateProjectSettings 在
 *   CAS 成功后的同一事务内追加 state_events 脱敏审计记录（settingsChangeSummary
 *   摘要）；createProjectSettings/updateProjectSettings 接受可选 consistency
 *   一致性前置条件，在同一写事务内核对全局 revision（stale_dependency 拒绝）；
 *   P02-2 / F-009 起抽取配置读写同步原语（getGlobalSettingsOrNull、
 *   getProjectSettingsOrNull 与各 create/update InTransaction 原语）供原子命令事务复用——
 *   命令路径新建时同事务追加唯一一条 settings.global_created/settings.project_created
 *   创建事件（recordCreatedEvent），P01 直接服务首建仍不写事件（契约 §15.3），
 *   两条路径共用同一 SQL/校验/consistency 规则。
 * - 本模块不实现：PathService 默认 OS 数据根、配置有效合并、模型路由、
 *   Host/CLI 命令。
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { PrincipalScope } from '../../ports/authorization.js';
import { deriveRepoIdentity } from '../../ports/repository-inspector.js';
import { StorageError } from '../../ports/errors.js';
import type { StorageEntityRef } from '../../ports/errors.js';
import { rememberVerificationPolicies } from './verification-policy-snapshots.js';
import {
  projectLifecycleTransition,
  validateProjectLifecycleRequest,
} from '../../ports/data-lifecycle.js';
import { PROJECT_STATUS_CHANGED_EVENT_TYPE } from '../../ports/project-lifecycle.js';
import {
  validateStateEventPageRequest,
  validateStateEventSequenceLookup,
  type PersistedStateEventRow,
} from '../../ports/events.js';
import {
  assertPrincipalVisibility,
  type SnapshotView,
} from '../../ports/queries.js';
import { parseStoredSettingsPayload } from '../../ports/settings-schema.js';
import type { SettingsPayload } from '../../ports/settings-schema.js';
import {
  GLOBAL_SETTINGS_CREATED_EVENT_TYPE,
  GLOBAL_SETTINGS_ID,
  GLOBAL_SETTINGS_UPDATED_EVENT_TYPE,
  PROJECT_METADATA_UPDATED_EVENT_TYPE,
  PROJECT_REGISTERED_EVENT_TYPE,
  PROJECT_REPOSITORY_REBOUND_EVENT_TYPE,
  PROJECT_SETTINGS_CREATED_EVENT_TYPE,
  PROJECT_SETTINGS_UPDATED_EVENT_TYPE,
  projectMetadataChangedFields,
  retainProjectSettingsSections,
  settingsChangeSummary,
  validateCreateProjectInput,
  validateCreateProjectSettingsInput,
  validateCreateRepositoryBindingInput,
  validateRebindRepositoryInput,
  validateProjectListFilter,
  validateUpdateProjectInput,
  validatePutSettingsInput,
  validateUpdateProjectSettingsInput,
  validateUpdateSettingsInput,
} from '../../ports/state-store.js';
import type {
  GlobalSettingsRecord,
  ProjectLabelCount,
  ProjectPage,
  ProjectRecord,
  ProjectSettingsRecord,
  ProjectStatus,
  ProjectWithInitialSettingsRecord,
  ProjectWithRepositoryBindingResult,
  RepositoryBindingRecord,
  RepositoryBindingSnapshotRecord,
  RepositoryRebindResult,
  SettingsWriteConsistency,
  StateStore,
  ValidatedCreateProjectInput,
  ValidatedCreateRepositoryBindingInput,
  ValidatedProjectListFilter,
} from '../../ports/state-store.js';
import { validateStableId, validationError } from '../../ports/validation.js';
import type { ValidationContext } from '../../ports/validation.js';
import type { SqliteStorageSession } from './session.js';

export interface SqliteStateStoreOptions {
  /** UTC 毫秒时钟（默认 Date.now）；测试注入以获得确定性时间。 */
  readonly nowUtcMs?: () => number;
}

interface ProjectRow {
  readonly id: string;
  readonly created_at: number;
  readonly revision: number;
  readonly updated_at: number;
  readonly display_name: string;
  readonly status: string;
  readonly description: string | null;
  readonly labels: string;
  readonly repository_binding_id: string | null;
}

interface GlobalSettingsRow {
  readonly id: string;
  readonly created_at: number;
  readonly revision: number;
  readonly updated_at: number;
  readonly schema_version: number;
  readonly payload: string;
}

interface ProjectSettingsRow extends GlobalSettingsRow {
  readonly project_id: string;
}

interface RepositoryBindingRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly revision: number;
  readonly updated_at: number;
  readonly canonical_path: string;
  readonly git_common_dir: string | null;
  readonly repo_identity: string;
  readonly binding_revision: number;
}

interface RepositoryBindingSnapshotRow {
  readonly id: string;
  readonly created_at: number;
  readonly project_id: string;
  readonly binding_id: string;
  readonly revision: number;
  readonly binding_revision: number;
  readonly canonical_path: string;
  readonly git_common_dir: string | null;
  readonly repo_identity: string;
  readonly captured_at: number;
  readonly change_kind: 'previous' | 'current';
}

function bindingSnapshotFromRow(row: RepositoryBindingSnapshotRow): RepositoryBindingSnapshotRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    bindingId: row.binding_id,
    revision: row.revision,
    bindingRevision: row.binding_revision,
    canonicalPath: row.canonical_path,
    gitCommonDir: row.git_common_dir,
    repoIdentity: row.repo_identity,
    capturedAtUtcMs: row.captured_at,
    changeKind: row.change_kind,
  };
}

function bindingFromRow(row: RepositoryBindingRow): RepositoryBindingRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    canonicalPath: row.canonical_path,
    gitCommonDir: row.git_common_dir,
    repoIdentity: row.repo_identity,
    revision: row.revision,
    bindingRevision: row.binding_revision,
    createdAtUtcMs: row.created_at,
    updatedAtUtcMs: row.updated_at,
  };
}

/** state_events 持久行列（snake_case 列名；payload 为 JSON 文本）。 */
interface StateEventRow {
  readonly id: string;
  readonly sequence: number;
  readonly event_type: string;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly aggregate_revision: number;
  readonly project_id: string | null;
  readonly payload: string;
  readonly occurred_at: number;
}

interface BoundQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** 可见范围谓词（P02-2 / F-010）：先收窄再分页/计数；allowlist 为空是编程错误。 */
export function visibilityCondition(visibility: PrincipalScope, column: string): { readonly condition?: string; readonly params: readonly unknown[] } {
  if (visibility.kind === 'all') {
    return { params: [] };
  }
  if (visibility.projectIds.length === 0) {
    throw new TypeError('可见范围 allowlist 不允许为空（可信装配编程错误）');
  }
  return {
    condition: `${column} IN (${visibility.projectIds.map(() => '?').join(', ')})`,
    params: [...visibility.projectIds],
  };
}

/**
 * 项目列表 SELECT 构建（P01 规则单一实现）：稳定 id 升序键集分页 + 任一/全部
 * 标签筛选（绑定参数 + json_each），叠加 F-010 可见范围谓词下推。
 * StateStore.listProjects（P01，无授权收窄）与 F-010 listVisibleProjects 共用。
 */
function buildProjectListQuery(
  valid: ValidatedProjectListFilter,
  visibility: PrincipalScope,
): BoundQuery {
  const conditions: string[] = ['id > ?'];
  const params: unknown[] = [valid.cursor ?? ''];
  const visible = visibilityCondition(visibility, 'id');
  if (visible.condition !== undefined) {
    conditions.push(visible.condition);
    params.push(...visible.params);
  }
  // P07-3 / F-008：缺省隐藏 archived；'all' 不加条件；具体状态精确筛选。
  if (valid.status === 'visible') {
    conditions.push("status <> 'archived'");
  } else if (valid.status !== 'all') {
    conditions.push('status = ?');
    params.push(valid.status);
  }
  if (valid.labels.length > 0) {
    const placeholders = valid.labels.map(() => '?').join(', ');
    if (valid.match === 'any') {
      conditions.push(
        `EXISTS (SELECT 1 FROM json_each(projects.labels) AS jt WHERE jt.value IN (${placeholders}))`,
      );
      params.push(...valid.labels);
    } else {
      // all：项目内命中的请求标签数必须等于请求标签总数（标签已在实体内去重）。
      conditions.push(
        `(SELECT COUNT(DISTINCT jt.value) FROM json_each(projects.labels) AS jt WHERE jt.value IN (${placeholders})) = ?`,
      );
      params.push(...valid.labels, valid.labels.length);
    }
  }
  params.push(valid.limit + 1);
  return {
    sql: `SELECT * FROM projects WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT ?`,
    params,
  };
}

/** 项目层标签去重计数 SELECT 构建（同一项目同标签只计一次）+ F-010 可见范围下推；P07-3 / F-008 缺省与 listProjects 一致隐藏 archived。 */
function buildProjectLabelCountsQuery(visibility: PrincipalScope): BoundQuery {
  const visible = visibilityCondition(visibility, 'projects.id');
  const conditions = ["status <> 'archived'"];
  if (visible.condition !== undefined) conditions.push(visible.condition);
  return {
    sql:
      'SELECT jt.value AS label, COUNT(DISTINCT projects.id) AS project_count ' +
      `FROM projects, json_each(projects.labels) AS jt WHERE ${conditions.join(' AND ')} ` +
      'GROUP BY jt.value ORDER BY jt.value',
    params: visible.params,
  };
}

/** canonical_path 唯一约束冲突识别（better-sqlite3 SqliteError 带 code 字段）。 */
function isCanonicalPathUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT') &&
    error instanceof Error &&
    error.message.includes('canonical_path')
  );
}

/** better-sqlite3 的 SqliteError 带 code 字段；busy 族（含 _SNAPSHOT 等子码）按前缀识别。 */
function isSqliteBusyReadError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SQLITE_BUSY')
  );
}

const PROJECT_STATUSES: readonly ProjectStatus[] = ['active', 'archiving', 'archived', 'deleting'];

function statusFromRow(row: ProjectRow, context: ValidationContext): ProjectStatus {
  const status = PROJECT_STATUSES.find((candidate) => candidate === row.status);
  if (status === undefined) {
    throw new StorageError('corrupt', context.operation, `${context.operation}: 项目状态列超出契约枚举`, {
      entity: context.entity,
      details: { reason: 'unknown_status' },
    });
  }
  return status;
}

function labelsFromRow(row: ProjectRow, context: ValidationContext): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.labels);
  } catch (cause) {
    throw new StorageError('corrupt', context.operation, `${context.operation}: 项目标签持久 JSON 损坏`, {
      entity: context.entity,
      details: { reason: 'invalid_labels_json' },
      cause,
    });
  }
  if (!Array.isArray(parsed) || parsed.some((label) => typeof label !== 'string')) {
    throw new StorageError('corrupt', context.operation, `${context.operation}: 项目标签不是字符串数组`, {
      entity: context.entity,
      details: { reason: 'labels_not_string_array' },
    });
  }
  return [...parsed];
}

function projectFromRow(row: ProjectRow, context: ValidationContext): ProjectRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    description: row.description,
    status: statusFromRow(row, context),
    labels: labelsFromRow(row, context),
    repositoryBindingId: row.repository_binding_id,
    revision: row.revision,
    createdAtUtcMs: row.created_at,
    updatedAtUtcMs: row.updated_at,
  };
}

/** 设置行的读取路径：持久 JSON 必须重新通过 F-002 结构校验，否则 corrupt。 */
function payloadFromRow(row: GlobalSettingsRow, context: ValidationContext): SettingsPayload {
  return parseStoredSettingsPayload(row.payload, context);
}

function globalSettingsFromRow(row: GlobalSettingsRow, context: ValidationContext): GlobalSettingsRecord {
  const payload = payloadFromRow(row, context);
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    payload,
    revision: row.revision,
    createdAtUtcMs: row.created_at,
    updatedAtUtcMs: row.updated_at,
  };
}

function projectSettingsFromRow(row: ProjectSettingsRow, context: ValidationContext): ProjectSettingsRecord {
  return { ...globalSettingsFromRow(row, context), projectId: row.project_id };
}

/**
 * F-010 一致读视图事务（BEGIN DEFERRED）：同一读事务内取得全部内容行与
 * MAX(state_events.sequence)——视图内后续写入要么整体可见（事件 sequence
 * 已计入水位）要么整体不可见（sequence 严格大于水位），不存在中间形态。
 * 只读事务在 WAL 下不阻塞写者；busy 复用会话有限预算，耗尽明确失败。
 * 嵌套于写事务内调用是编程错误（TypeError）：读视图不得静默并入写事务。
 * P03-1 / F-006 计划详情/DAG 一致读视图（adapters/sqlite/plan-store.ts）复用
 * 同一实现，不另立第二套事务规则。
 */
export function transactSqliteConsistentRead<T>(
  session: SqliteStorageSession,
  operation: string,
  fn: (db: Database.Database) => T,
): T {
  if (!session.isOpen()) {
    throw new Error(`SQLite 存储会话已关闭，拒绝继续操作（operation: ${operation}）`);
  }
  const db = session.database;
  if (db.inTransaction) {
    throw new TypeError(`${operation}: 一致读视图必须位于独立读事务（不得嵌套写事务）`);
  }
  const runner = db.transaction((inner: Database.Database) => fn(inner));
  let lastBusy: unknown;
  for (let attempt = 1; attempt <= session.busyRetryAttempts; attempt += 1) {
    try {
      return runner.deferred(db);
    } catch (error) {
      if (isSqliteBusyReadError(error)) {
        lastBusy = error;
        continue;
      }
      throw error;
    }
  }
  throw new StorageError(
    'busy',
    operation,
    `SQLite 一致读视图在有限 busy 预算内未完成（${session.busyRetryAttempts} 次尝试）`,
    { details: { attempts: session.busyRetryAttempts }, cause: lastBusy },
  );
}

/**
 * 装配一个基于真实 SQLite 会话的 StateStore 端口实现。
 *
 * - 调用方负责先完成迁移（F-005 migrateSqliteStorage）再装配本适配器；
 * - import 本模块无副作用；本函数不打开/关闭会话，会话生命周期由调用方管理；
 * - 返回对象不泄漏驱动连接（database 句柄仅在适配器内部与测试诊断中使用）。
 */
export function createSqliteStateStore(
  session: SqliteStorageSession,
  options: SqliteStateStoreOptions = {},
): StateStore {
  return createSqliteStateAccess(session, options).store;
}

/** 适配器内部访问面：共享 P01 SQL/校验/事件，不导出到公共 assembly。 */
export function createSqliteStateAccess(
  session: SqliteStorageSession,
  options: SqliteStateStoreOptions = {},
): {
  store: StateStore;
  getProject(projectId: string): ProjectRecord;
  getRepositoryBinding(projectId: string): RepositoryBindingRecord;
  updateProjectInTransaction(projectId: string, input: unknown, timestamp?: number): ProjectRecord;
  /** P07-3 / F-008：生命周期受控迁移原语（archive/archiveComplete/restore/delete）；调用方必须已持有写事务。 */
  transitionProjectStatusInTransaction(input: unknown, timestamp?: number): ProjectRecord;
  /**
   * F-008：项目 + 绑定 +（可选）project.registered 创建事件的原子创建原语；
   * 仅供适配器内部组合（原子命令事务），调用方必须已持有本会话写事务。
   */
  createProjectWithBindingInTransaction(
    projectInput: unknown,
    bindingInput: unknown,
    options?: { readonly timestamp?: number; readonly recordRegisteredEvent?: boolean },
  ): ProjectWithRepositoryBindingResult;
  /** F-003：项目绑定 CAS 更新；调用方必须已持有写事务。 */
  rebindRepositoryInTransaction(projectId: string, input: unknown, timestamp?: number): RepositoryRebindResult;
  listRepositoryBindingSnapshots(projectId: string): readonly RepositoryBindingSnapshotRecord[];
  /** F-009：全局当前配置同步读取（未配置 null）；原子命令事务内外复用同一实现。 */
  getGlobalSettingsOrNull(): GlobalSettingsRecord | null;
  /** F-009：项目当前配置同步读取（未配置 null）。 */
  getProjectSettingsOrNull(projectId: string): ProjectSettingsRecord | null;
  /** F-009：全局配置 insert-only 首建同步原语；调用方必须已持有本会话写事务。 */
  createGlobalSettingsInTransaction(
    input: unknown,
    options?: { readonly timestamp?: number; readonly recordCreatedEvent?: boolean },
  ): GlobalSettingsRecord;
  /** F-009：全局配置 expectedRevision CAS 更新同步原语（同事务写既有 *_updated 事件）。 */
  updateGlobalSettingsInTransaction(
    input: unknown,
    options?: { readonly timestamp?: number },
  ): GlobalSettingsRecord;
  /** F-009：项目配置 insert-only 首建同步原语（consistency 同事务核对）。 */
  createProjectSettingsInTransaction(
    projectId: string,
    input: unknown,
    options?: { readonly timestamp?: number; readonly recordCreatedEvent?: boolean; readonly resourceWrite?: boolean },
  ): ProjectSettingsRecord;
  /** F-009：项目配置 expectedRevision CAS 更新同步原语（consistency 先于 CAS 核对）。 */
  updateProjectSettingsInTransaction(
    projectId: string,
    input: unknown,
    options?: { readonly timestamp?: number; readonly resourceWrite?: boolean },
  ): ProjectSettingsRecord;
  /** F-010：可见范围下推的项目列表查询（复用 P01 筛选/分页 SQL 构建）。 */
  listVisibleProjects(visibility: unknown, filter: unknown): ProjectPage;
  /** F-010：可见范围下推的项目层标签去重计数。 */
  countVisibleProjectLabels(visibility: unknown): readonly ProjectLabelCount[];
  /** F-010：项目 scope 一致读视图（同一 DEFERRED 读事务；项目缺失 not_found）。 */
  readProjectSnapshotView(projectId: unknown): SnapshotView;
  /** F-010：全局 scope 一致读视图（同一 DEFERRED 读事务）。 */
  readGlobalSnapshotView(): SnapshotView;
  /** F-010：持久 state_events 授权范围分页读取（sequence 升序、排他下界、有界）。 */
  listPersistedEvents(request: unknown): readonly PersistedStateEventRow[];
  /** F-012：在授权 scope 内把 Last-Event-ID 解析为持久 sequence（未命中 undefined）。 */
  findPersistedEventSequence(request: unknown): number | undefined;
  /** P02-3 / F-004：按 canonicalPath 只读查找绑定（未命中 null；写事务外调用）。 */
  findBindingByCanonicalPath(canonicalPath: unknown): RepositoryBindingRecord | null;
} {
  const nowUtcMs = options.nowUtcMs ?? Date.now;

  function assertOpen(operation: string): void {
    if (!session.isOpen()) {
      throw new Error(`SQLite 存储会话已关闭，拒绝继续操作（operation: ${operation}）`);
    }
  }

  function conflict(
    operation: string,
    message: string,
    entity: StorageEntityRef,
    details?: Record<string, unknown>,
  ): StorageError {
    return new StorageError('conflict', operation, message, { entity, details });
  }

  function notFound(operation: string, entity: StorageEntityRef, message: string): StorageError {
    return new StorageError('not_found', operation, message, { entity });
  }

  function validateProjectId(projectId: string, operation: string, entityType: StorageEntityRef['type']): string {
    return validateStableId(projectId, { operation, entity: { type: entityType, id: projectId } }, 'projectId');
  }

  function selectProjectRow(db: Database.Database, id: string, operation: string): ProjectRow {
    const row = db
      .prepare<[string], ProjectRow>('SELECT * FROM projects WHERE id = ?')
      .get(id) as ProjectRow | undefined;
    if (row === undefined) {
      throw notFound(operation, { type: 'project', id }, `项目 ${id} 不存在`);
    }
    return row;
  }

  function selectGlobalSettingsRow(
    db: Database.Database,
    operation: string,
  ): GlobalSettingsRow {
    const row = db
      .prepare<[string], GlobalSettingsRow>('SELECT * FROM global_settings WHERE id = ?')
      .get(GLOBAL_SETTINGS_ID) as GlobalSettingsRow | undefined;
    if (row === undefined) {
      throw notFound(
        operation,
        { type: 'global_settings', id: GLOBAL_SETTINGS_ID },
        '全局当前配置不存在',
      );
    }
    return row;
  }

  function selectProjectSettingsRow(
    db: Database.Database,
    projectId: string,
    operation: string,
  ): ProjectSettingsRow {
    const row = db
      .prepare<[string], ProjectSettingsRow>('SELECT * FROM project_settings WHERE project_id = ?')
      .get(projectId) as ProjectSettingsRow | undefined;
    if (row === undefined) {
      throw notFound(
        operation,
        { type: 'project_settings', projectId },
        `项目 ${projectId} 的当前配置不存在`,
      );
    }
    return row;
  }

  /** 项目行插入（事务内使用；调用方保证输入已通过 F-002 校验）。 */
  function insertProjectRow(
    db: Database.Database,
    id: string,
    timestamp: number,
    valid: ValidatedCreateProjectInput,
  ): void {
    db.prepare(
      'INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, description, labels, repository_binding_id) ' +
        'VALUES (?, ?, 1, ?, ?, ?, ?, ?, NULL)',
    ).run(id, timestamp, timestamp, valid.displayName, 'active', valid.description, JSON.stringify(valid.labels));
  }

  /** 绑定行插入（事务内使用；调用方保证项目行已在本事务内插入且输入已校验）。 */
  function insertBindingRow(
    db: Database.Database,
    id: string,
    projectId: string,
    timestamp: number,
    valid: ValidatedCreateRepositoryBindingInput,
  ): void {
    db.prepare(
      'INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, git_common_dir, repo_identity, binding_revision) ' +
        'VALUES (?, ?, ?, 1, ?, ?, ?, ?, 1)',
    ).run(
      id,
      timestamp,
      projectId,
      timestamp,
      valid.canonicalPath,
      valid.gitCommonDir,
      valid.repoIdentity,
    );
  }

  function selectBindingRowByCanonicalPath(
    db: Database.Database,
    canonicalPath: string,
  ): RepositoryBindingRow | undefined {
    return db
      .prepare<[string], RepositoryBindingRow>('SELECT * FROM repository_bindings WHERE canonical_path = ?')
      .get(canonicalPath) as RepositoryBindingRow | undefined;
  }

  function selectBindingRowByProjectId(
    db: Database.Database,
    projectId: string,
  ): RepositoryBindingRow | undefined {
    return db
      .prepare<[string], RepositoryBindingRow>(
        'SELECT repository_bindings.* FROM repository_bindings JOIN projects ON projects.repository_binding_id = repository_bindings.id WHERE projects.id = ?',
      )
      .get(projectId) as RepositoryBindingRow | undefined;
  }

  /** 项目配置行插入（事务内使用；调用方保证项目存在且 payload 已通过 F-002 校验）。 */
  function insertProjectSettingsRow(
    db: Database.Database,
    id: string,
    projectId: string,
    timestamp: number,
    payload: SettingsPayload,
  ): void {
    db.prepare(
      'INSERT INTO project_settings (id, created_at, project_id, revision, updated_at, schema_version, payload) ' +
        'VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(id, timestamp, projectId, timestamp, payload.schemaVersion, JSON.stringify(payload));
  }

  /** CAS 更新结果为 0 行时的判定：实体缺失（not_found）或 revision 过期（conflict）。 */
  function requireCasTarget<T extends { revision: number }>(
    row: T | undefined,
    operation: string,
    entity: StorageEntityRef,
    expectedRevision: number,
    missingMessage: string,
  ): void {
    if (row === undefined) {
      throw notFound(operation, entity, missingMessage);
    }
    throw conflict(
      operation,
      'expectedRevision 与当前 revision 不匹配（CAS 冲突），未覆盖现有记录',
      entity,
      { expectedRevision, actualRevision: row.revision },
    );
  }

  /**
   * state_events 审计记录插入（事务内使用；调用方保证实体写入已在本事务内成功）。
   * sequence 为数据库持久全局游标：BEGIN IMMEDIATE 下由本事务分配，重启不重置；
   * 本插入失败时事务整组回滚，不产生半条记录。payload 只含脱敏摘要对象。
   */
  function insertStateEventRow(
    db: Database.Database,
    timestamp: number,
    event: {
      readonly projectId: string | null;
      readonly eventType: string;
      readonly aggregateType: 'project' | 'global_settings' | 'project_settings';
      readonly aggregateId: string;
      readonly aggregateRevision: number;
      readonly summary: object;
    },
  ): void {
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
      event.projectId,
      nextSequence?.next ?? 1,
      event.eventType,
      event.aggregateType,
      event.aggregateId,
      event.aggregateRevision,
      JSON.stringify(event.summary),
      timestamp,
    );
  }

  /**
   * 一致性前置条件核对（事务内使用，F-010）：项目配置写入校验所依赖的全局当前
   * 配置在提交时点必须与校验时所读一致（globalRevision=null 表示校验时全局
   * 配置不存在，提交时点仍须不存在）；不一致即 conflict（stale_dependency），
   * 事务回滚，不提交基于陈旧依赖校验过的写入。
   */
  function assertGlobalSettingsConsistency(
    db: Database.Database,
    operation: string,
    entity: StorageEntityRef,
    consistency: SettingsWriteConsistency,
  ): void {
    const row = db
      .prepare<[string], { revision: number }>('SELECT revision FROM global_settings WHERE id = ?')
      .get(GLOBAL_SETTINGS_ID) as { revision: number } | undefined;
    const actual = row?.revision ?? null;
    if (actual !== consistency.globalRevision) {
      throw conflict(
        operation,
        '全局当前配置在校验后已被并发修改（一致性前置条件不满足），未提交基于陈旧依赖的写入',
        entity,
        {
          reason: 'stale_dependency',
          expectedGlobalRevision: consistency.globalRevision,
          actualGlobalRevision: actual,
        },
      );
    }
  }

  /**
   * F-009 同步原语的共享选项：timestamp 缺省取注入时钟；recordCreatedEvent=true
   * 仅命令路径（原子命令事务）在新建成功时同事务追加 settings.*_created 创建事件，
   * P01 直接服务首建不写（契约 §15.3）。
   */
  interface SettingsWritePrimitiveOptions {
    readonly timestamp?: number;
    readonly recordCreatedEvent?: boolean;
    /** Adapter-only: bypass generic settings resource guard after resource service validation. */
    readonly resourceWrite?: boolean;
  }

  /** 全局当前配置同步读取；未配置返回 null（不是错误），损坏 JSON/未知版本仍 corrupt。 */
  function getGlobalSettingsOrNull(): GlobalSettingsRecord | null {
    const operation = 'StateStore.getGlobalSettings';
    assertOpen(operation);
    const entity: StorageEntityRef = { type: 'global_settings', id: GLOBAL_SETTINGS_ID };
    const context: ValidationContext = { operation, entity };
    const row = session.database
      .prepare<[string], GlobalSettingsRow>('SELECT * FROM global_settings WHERE id = ?')
      .get(GLOBAL_SETTINGS_ID) as GlobalSettingsRow | undefined;
    return row === undefined ? null : globalSettingsFromRow(row, context);
  }

  /** 项目当前配置同步读取；未配置返回 null（不区分项目缺失——由调用方先用 getProject 把关）。 */
  function getProjectSettingsOrNull(projectId: string): ProjectSettingsRecord | null {
    const operation = 'StateStore.getProjectSettings';
    assertOpen(operation);
    const id = validateProjectId(projectId, operation, 'project_settings');
    const entity: StorageEntityRef = { type: 'project_settings', projectId: id };
    const context: ValidationContext = { operation, entity };
    const row = session.database
      .prepare<[string], ProjectSettingsRow>('SELECT * FROM project_settings WHERE project_id = ?')
      .get(id) as ProjectSettingsRow | undefined;
    return row === undefined ? null : projectSettingsFromRow(row, context);
  }

  /**
   * 全局配置 insert-only 首建同步原语（调用方必须已持有本会话写事务）。
   * 与 P01 直接服务同一 SQL/校验：已存在返回 conflict（不覆盖）；
   * recordCreatedEvent=true 时新建成功同事务追加 settings.global_created。
   */
  function createGlobalSettingsInTransaction(
    input: unknown,
    options: SettingsWritePrimitiveOptions = {},
  ): GlobalSettingsRecord {
    const operation = 'StateStore.createGlobalSettings';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('全局配置创建必须位于写事务内');
    const entity: StorageEntityRef = { type: 'global_settings', id: GLOBAL_SETTINGS_ID };
    const valid = validatePutSettingsInput(input, operation, entity);
    const timestamp = options.timestamp ?? nowUtcMs();
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    if (db.prepare('SELECT 1 FROM global_settings WHERE id = ?').get(GLOBAL_SETTINGS_ID) !== undefined) {
      throw conflict(
        operation,
        '全局当前配置已存在（单例），重复创建被拒绝而不是覆盖',
        entity,
      );
    }
    db.prepare(
      'INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) ' +
        "VALUES (?, ?, 1, ?, ?, ?)",
    ).run(
      GLOBAL_SETTINGS_ID,
      timestamp,
      timestamp,
      valid.payload.schemaVersion,
      JSON.stringify({ ...valid.payload, locale: valid.payload.locale ?? 'en-US' }),
    );
    const created = globalSettingsFromRow(selectGlobalSettingsRow(db, operation), context);
    if (options.recordCreatedEvent === true) {
      insertStateEventRow(db, timestamp, {
        projectId: null,
        eventType: GLOBAL_SETTINGS_CREATED_EVENT_TYPE,
        aggregateType: 'global_settings',
        aggregateId: GLOBAL_SETTINGS_ID,
        aggregateRevision: created.revision,
        summary: settingsChangeSummary(valid.payload),
      });
    }
    return created;
  }

  /**
   * 全局配置 expectedRevision CAS 更新同步原语（调用方必须已持有本会话写事务）。
   * 与 P01 同一路径：CAS 成功后的同一事务内追加 settings.global_updated 脱敏审计记录。
   */
  function updateGlobalSettingsInTransaction(
    input: unknown,
    options: SettingsWritePrimitiveOptions = {},
  ): GlobalSettingsRecord {
    const operation = 'StateStore.updateGlobalSettings';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('全局配置更新必须位于写事务内');
    const entity: StorageEntityRef = { type: 'global_settings', id: GLOBAL_SETTINGS_ID };
    const valid = validateUpdateSettingsInput(input, operation, entity);
    rememberVerificationPolicies(session);
    const timestamp = options.timestamp ?? nowUtcMs();
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    const result = db
      .prepare(
        'UPDATE global_settings SET revision = revision + 1, updated_at = ?, schema_version = ?, payload = ? ' +
          'WHERE id = ? AND revision = ?',
      )
      .run(timestamp, valid.payload.schemaVersion, JSON.stringify({ ...valid.payload, locale: valid.payload.locale ?? 'en-US' }), GLOBAL_SETTINGS_ID, valid.expectedRevision);
    if (result.changes === 0) {
      requireCasTarget(
        (db
          .prepare('SELECT revision FROM global_settings WHERE id = ?')
          .get(GLOBAL_SETTINGS_ID) as { revision: number } | undefined),
        operation,
        entity,
        valid.expectedRevision,
        '全局当前配置不存在',
      );
    }
    const updated = globalSettingsFromRow(selectGlobalSettingsRow(db, operation), context);
    // P01-3 / F-010：同一短事务内追加脱敏审计记录（全局范围 project_id=NULL，
    // 由 state_events_project_scope_check 限定仅 global_settings 可为空）；
    // 注入记录写入失败时配置与 revision 一并回滚。
    insertStateEventRow(db, timestamp, {
      projectId: null,
      eventType: GLOBAL_SETTINGS_UPDATED_EVENT_TYPE,
      aggregateType: 'global_settings',
      aggregateId: GLOBAL_SETTINGS_ID,
      aggregateRevision: updated.revision,
      summary: settingsChangeSummary(valid.payload),
    });
    return updated;
  }

  /**
   * 项目配置 insert-only 首建同步原语（调用方必须已持有本会话写事务）。
   * 与 P01 同一 SQL/校验：项目缺失 not_found、已存在 conflict（不覆盖）；
   * consistency 前置条件在同一事务内核对（stale_dependency 拒绝）；
   * recordCreatedEvent=true 时新建成功同事务追加 settings.project_created
   * （aggregate_id 为新配置行 id）。
   */
  function assertTaskCheckBindingOwnership(projectId: string, payload: import('../../ports/settings-schema.js').SettingsPayload, operation: string): void {
    const scopes = payload.policies?.verification?.taskChecksByFeature;
    if (scopes !== undefined) {
      const database = session.database;
      const feature = database.prepare('SELECT 1 FROM features WHERE project_id = ? AND id = ?');
      const task = database.prepare("SELECT 1 FROM tasks WHERE project_id = ? AND feature_id = ? AND id = ? AND kind <> 'planning'");
      for (const [featureId, bindings] of Object.entries(scopes)) {
        if (!feature.get(projectId, featureId) || Object.keys(bindings).some(taskId => !task.get(projectId, featureId, taskId))) {
          throw new StorageError('validation', operation, 'Task check bindings must belong to the configured project and Feature', {
            details: { field: 'payload.policies.verification.taskChecksByFeature', reason: 'task_check_scope_mismatch' },
          });
        }
      }
    }
    const overrides = payload.objectOverrides;
    if (overrides === undefined) return;
    const db = session.database;
    const queries = {
      phase: db.prepare('SELECT 1 FROM phases WHERE project_id = ? AND id = ?'),
      feature: db.prepare('SELECT 1 FROM features f LEFT JOIN phases p ON p.id = f.phase_id AND p.project_id = f.project_id WHERE f.project_id = ? AND f.id = ? AND (f.phase_id IS NULL OR p.id IS NOT NULL)'),
      task: db.prepare("SELECT 1 FROM tasks t JOIN features f ON f.id = t.feature_id AND f.project_id = t.project_id LEFT JOIN phases p ON p.id = f.phase_id AND p.project_id = f.project_id WHERE t.project_id = ? AND t.id = ? AND t.kind <> 'planning' AND (f.phase_id IS NULL OR p.id IS NOT NULL)"),
    } as const;
    for (const kind of ['phase', 'feature', 'task'] as const) {
      const ids = [...Object.keys(overrides[kind] ?? {}), ...(overrides.remove?.[kind] ?? [])];
      for (const objectId of ids) {
        if (queries[kind].get(projectId, objectId) === undefined) {
          throw new StorageError('validation', operation, 'Object override target must belong to the configured project', {
            details: { field: `payload.objectOverrides.${kind}.${objectId}`, reason: 'object_scope_mismatch' },
          });
        }
      }
    }
  }

  function createProjectSettingsInTransaction(
    projectId: string,
    input: unknown,
    options: SettingsWritePrimitiveOptions = {},
  ): ProjectSettingsRecord {
    const operation = 'StateStore.createProjectSettings';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('项目配置创建必须位于写事务内');
    const id = validateProjectId(projectId, operation, 'project_settings');
    const entity: StorageEntityRef = { type: 'project_settings', projectId: id };
    const valid = validateCreateProjectSettingsInput(input, operation, entity);
    assertTaskCheckBindingOwnership(id, valid.payload, operation);
    rememberVerificationPolicies(session, id);
    if (valid.payload.projectResources !== undefined && options.resourceWrite !== true) {
      throw new StorageError('validation', operation, 'Resource changes require the resource service', {
        entity, details: { reason: 'resource_service_required' },
      });
    }
    const timestamp = options.timestamp ?? nowUtcMs();
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    if (db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id) === undefined) {
      throw notFound(operation, { type: 'project', id }, `项目 ${id} 不存在`);
    }
    if (db.prepare('SELECT 1 FROM project_settings WHERE project_id = ?').get(id) !== undefined) {
      throw conflict(
        operation,
        '该项目当前配置已存在（每项目一条），重复创建被拒绝而不是覆盖',
        entity,
      );
    }
    // F-010：一致性前置条件在同一写事务内核对（写入被串行化，无检查-提交窗口）。
    if (valid.consistency !== undefined) {
      assertGlobalSettingsConsistency(db, operation, entity, valid.consistency);
    }
    const settingsId = randomUUID();
    const payload = retainProjectSettingsSections(undefined, valid.payload);
    insertProjectSettingsRow(db, settingsId, id, timestamp, payload);
    const created = projectSettingsFromRow(selectProjectSettingsRow(db, id, operation), context);
    if (options.recordCreatedEvent === true) {
      insertStateEventRow(db, timestamp, {
        projectId: id,
        eventType: PROJECT_SETTINGS_CREATED_EVENT_TYPE,
        aggregateType: 'project_settings',
        aggregateId: settingsId,
        aggregateRevision: created.revision,
        summary: settingsChangeSummary(valid.payload),
      });
    }
    return created;
  }

  /**
   * 项目配置 expectedRevision CAS 更新同步原语（调用方必须已持有本会话写事务）。
   * 与 P01 同一路径：consistency 前置条件先于 CAS 写入核对；CAS 成功后同一事务
   * 追加 settings.project_updated 脱敏审计记录。
   */
  function updateProjectSettingsInTransaction(
    projectId: string,
    input: unknown,
    options: SettingsWritePrimitiveOptions = {},
  ): ProjectSettingsRecord {
    const operation = 'StateStore.updateProjectSettings';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('项目配置更新必须位于写事务内');
    const id = validateProjectId(projectId, operation, 'project_settings');
    const entity: StorageEntityRef = { type: 'project_settings', projectId: id };
    const valid = validateUpdateProjectSettingsInput(input, operation, entity);
    assertTaskCheckBindingOwnership(id, valid.payload, operation);
    rememberVerificationPolicies(session, id);
    if (valid.payload.projectResources !== undefined && options.resourceWrite !== true) {
      throw new StorageError('validation', operation, 'Resource changes require the resource service', {
        entity, details: { reason: 'resource_service_required' },
      });
    }
    // Ordinary settings replacements retain the Core-managed section. Its revision
    // shares this exact row/CAS; it cannot be erased by an older settings client.
    const previous = getProjectSettingsOrNull(id)?.payload;
    const retained = retainProjectSettingsSections(previous, valid.payload);
    const payload = options.resourceWrite === true ? { ...retained, projectResources: valid.payload.projectResources } : retained;
    const timestamp = options.timestamp ?? nowUtcMs();
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    // F-010：一致性前置条件在同一写事务内核对（先于 CAS 写入，失败整组回滚）。
    if (valid.consistency !== undefined) {
      assertGlobalSettingsConsistency(db, operation, entity, valid.consistency);
    }
    const result = db
      .prepare(
        'UPDATE project_settings SET revision = revision + 1, updated_at = ?, schema_version = ?, payload = ? ' +
          'WHERE project_id = ? AND revision = ?',
      )
      .run(timestamp, payload.schemaVersion, JSON.stringify(payload), id, valid.expectedRevision);
    if (result.changes === 0) {
      requireCasTarget(
        (db
          .prepare('SELECT revision FROM project_settings WHERE project_id = ?')
          .get(id) as { revision: number } | undefined),
        operation,
        entity,
        valid.expectedRevision,
        `项目 ${id} 的当前配置不存在`,
      );
    }
    const updated = projectSettingsFromRow(selectProjectSettingsRow(db, id, operation), context);
    // P01-3 / F-010：同一短事务内追加脱敏审计记录（项目范围 project_id 必填）；
    // 注入记录写入失败时配置与 revision 一并回滚。
    insertStateEventRow(db, timestamp, {
      projectId: id,
      eventType: PROJECT_SETTINGS_UPDATED_EVENT_TYPE,
      aggregateType: 'project_settings',
      aggregateId: updated.id,
      aggregateRevision: updated.revision,
      summary: settingsChangeSummary(payload),
    });
    return updated;
  }

/** 全局当前配置行（读事务内使用；未配置返回 undefined）。 */
  function selectGlobalSettingsRowOrNull(db: Database.Database): GlobalSettingsRow | undefined {
    return db
      .prepare<[string], GlobalSettingsRow>('SELECT * FROM global_settings WHERE id = ?')
      .get(GLOBAL_SETTINGS_ID) as GlobalSettingsRow | undefined;
  }

  /** 项目当前配置行（读事务内使用；未配置返回 undefined）。 */
  function selectProjectSettingsRowOrNull(
    db: Database.Database,
    projectId: string,
  ): ProjectSettingsRow | undefined {
    return db
      .prepare<[string], ProjectSettingsRow>('SELECT * FROM project_settings WHERE project_id = ?')
      .get(projectId) as ProjectSettingsRow | undefined;
  }

  /** 一致读视图内的 MAX(state_events.sequence)（空库 0；非安全整数为持久损坏）。 */
  function readMaxEventSequence(db: Database.Database, operation: string): number {
    const row = db
      .prepare<[], { m: unknown }>('SELECT COALESCE(MAX(sequence), 0) AS m FROM state_events')
      .get();
    const value = row?.m ?? 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new StorageError('corrupt', operation, `${operation}: 事件水位超出契约形态`, {
        details: { reason: 'corrupt_watermark' },
      });
    }
    return value;
  }

  /** F-010：可见范围下推的项目列表（与 P01 listProjects 同一 SQL 构建器）。 */
  function listVisibleProjects(visibility: unknown, filter: unknown): ProjectPage {
    const operation = 'StateStore.listProjects';
    assertOpen(operation);
    // 可见范围形状非法 = 可信装配编程错误（TypeError），不折算客户端错误。
    assertPrincipalVisibility(visibility);
    const valid = validateProjectListFilter(filter, operation);
    const context: ValidationContext = { operation };
    const query = buildProjectListQuery(valid, visibility);
    const rows = session.database
      .prepare<unknown[], ProjectRow>(query.sql)
      .all(...query.params) as ProjectRow[];
    const hasMore = rows.length > valid.limit;
    const pageRows = hasMore ? rows.slice(0, valid.limit) : rows;
    return {
      records: pageRows.map((row) => projectFromRow(row, context)),
      nextCursor: hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null,
    };
  }

  /** F-010：可见范围下推的项目层标签去重计数（与 P01 countProjectLabels 同一构建器）。 */
  function countVisibleProjectLabels(visibility: unknown): readonly ProjectLabelCount[] {
    const operation = 'StateStore.countProjectLabels';
    assertOpen(operation);
    assertPrincipalVisibility(visibility);
    const query = buildProjectLabelCountsQuery(visibility);
    const rows = session.database
      .prepare<unknown[], { label: unknown; project_count: unknown }>(query.sql)
      .all(...query.params);
    return rows.map((row) => {
      if (typeof row.label !== 'string' || typeof row.project_count !== 'number') {
        throw new StorageError('corrupt', operation, `${operation}: 项目标签计数结果超出契约形态`, {
          details: { reason: 'invalid_label_count_row' },
        });
      }
      return { label: row.label, projectCount: row.project_count };
    });
  }

  /** F-010：项目 scope 一致读视图；项目缺失 not_found（应用层折算 forbidden）。 */
  function readProjectSnapshotView(projectId: unknown): SnapshotView {
    const operation = 'SnapshotStore.readProjectSnapshotView';
    const id = validateStableId(projectId, { operation, entity: { type: 'project' } }, 'projectId');
    return transactSqliteConsistentRead(session, operation, (db) => {
      const context: ValidationContext = { operation, entity: { type: 'project', id } };
      const project = projectFromRow(selectProjectRow(db, id, operation), context);
      const bindingRow = selectBindingRowByProjectId(db, id);
      const settingsRow = selectProjectSettingsRowOrNull(db, id);
      const globalRow = selectGlobalSettingsRowOrNull(db);
      return {
        project,
        binding: bindingRow === undefined ? null : bindingFromRow(bindingRow),
        projectSettings:
          settingsRow === undefined
            ? null
            : projectSettingsFromRow(settingsRow, {
                operation,
                entity: { type: 'project_settings', projectId: id },
              }),
        globalSettings:
          globalRow === undefined
            ? null
            : globalSettingsFromRow(globalRow, {
                operation,
                entity: { type: 'global_settings', id: GLOBAL_SETTINGS_ID },
              }),
        maxEventSequence: readMaxEventSequence(db, operation),
      };
    });
  }

  /** F-010：全局 scope 一致读视图（全局当前配置 + 水位，同一读事务）。 */
  function readGlobalSnapshotView(): SnapshotView {
    const operation = 'SnapshotStore.readGlobalSnapshotView';
    return transactSqliteConsistentRead(session, operation, (db) => {
      const globalRow = selectGlobalSettingsRowOrNull(db);
      return {
        project: null,
        binding: null,
        projectSettings: null,
        globalSettings:
          globalRow === undefined
            ? null
            : globalSettingsFromRow(globalRow, {
                operation,
                entity: { type: 'global_settings', id: GLOBAL_SETTINGS_ID },
              }),
        maxEventSequence: readMaxEventSequence(db, operation),
      };
    });
  }

  /** 事件 payload JSON 解析：非法 JSON 为持久损坏（F-003 定案的 corrupt_event_row）。 */
  function parseStateEventPayload(text: string, operation: string): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw new StorageError('corrupt', operation, `${operation}: 事件 payload 持久 JSON 损坏`, {
        details: { reason: 'corrupt_event_row' },
        cause,
      });
    }
  }

  /**
   * F-010：持久 state_events 授权范围分页读取。scope 谓词下推 SQL（项目流
   * project_id = ?、全局流 project_id IS NULL），sequence 升序、排他下界、
   * 至多 limit 条；持久审计表是唯一事件来源。行列结构/白名单核验由
   * mapStateEvent（F-003）负责，本层只做列名映射与 payload JSON 解析。
   */
  function listPersistedEvents(request: unknown): readonly PersistedStateEventRow[] {
    const operation = 'StateEventReadStore.listPersistedEvents';
    assertOpen(operation);
    if (session.database.inTransaction) {
      throw new TypeError(`${operation}: 事件读取不得嵌套在写事务内（编程错误）`);
    }
    const valid = validateStateEventPageRequest(request, operation);
    const conditions: string[] = ['sequence > ?'];
    const params: unknown[] = [valid.afterSequence];
    if (valid.scope.kind === 'global') {
      conditions.push('project_id IS NULL');
    } else {
      conditions.push('project_id = ?');
      params.push(valid.scope.projectId);
    }
    params.push(valid.limit);
    const rows = session.database
      .prepare<unknown[], StateEventRow>(
        'SELECT id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, project_id, payload, occurred_at ' +
          `FROM state_events WHERE ${conditions.join(' AND ')} ORDER BY sequence ASC LIMIT ?`,
      )
      .all(...params) as StateEventRow[];
    return rows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      eventType: row.event_type,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateRevision: row.aggregate_revision,
      projectId: row.project_id,
      payload: parseStateEventPayload(row.payload, operation),
      occurredAtUtcMs: row.occurred_at,
    }));
  }

  function findPersistedEventSequence(request: unknown): number | undefined {
    const operation = 'StateEventReadStore.findPersistedEventSequence';
    assertOpen(operation);
    if (session.database.inTransaction) {
      throw new TypeError(`${operation}: 事件读取不得嵌套在写事务内（编程错误）`);
    }
    const valid = validateStateEventSequenceLookup(request, operation);
    const conditions: string[] = ['id = ?'];
    const params: unknown[] = [valid.eventId];
    if (valid.scope.kind === 'global') {
      conditions.push('project_id IS NULL');
    } else {
      conditions.push('project_id = ?');
      params.push(valid.scope.projectId);
    }
    const row = session.database
      .prepare<unknown[], { sequence: unknown }>(
        `SELECT sequence FROM state_events WHERE ${conditions.join(' AND ')}`,
      )
      .get(...params) as { sequence: unknown } | undefined;
    if (row === undefined) {
      // 不存在或属于其他 scope 一律 undefined（不区分，防存在性探测）。
      return undefined;
    }
    if (typeof row.sequence !== 'number' || !Number.isSafeInteger(row.sequence) || row.sequence < 1) {
      throw new StorageError('corrupt', operation, `${operation}: 事件 sequence 持久值损坏`, {
        details: { reason: 'corrupt_event_row' },
      });
    }
    return row.sequence;
  }

  /**
   * P02-3 / F-004：按 canonicalPath 只读查找绑定（projects.inspect 的
   * alreadyRegistered 判定）。未命中返回 null；不得嵌套在写事务内调用。
   */
  function findBindingByCanonicalPath(canonicalPath: unknown): RepositoryBindingRecord | null {
    const operation = 'RepositoryBindingLookup.findBindingByCanonicalPath';
    assertOpen(operation);
    if (session.database.inTransaction) {
      throw new TypeError(`${operation}: 绑定查找不得嵌套在写事务内（编程错误）`);
    }
    const context: ValidationContext = { operation, entity: { type: 'repository_binding' } };
    if (typeof canonicalPath !== 'string' || canonicalPath.length === 0) {
      throw validationError(context, 'canonicalPath', '必须是非空字符串（规范仓库根绝对路径）', canonicalPath);
    }
    if (canonicalPath.includes('\0')) {
      throw validationError(context, 'canonicalPath', '不允许包含 NUL 字节', canonicalPath);
    }
    if (!canonicalPath.startsWith('/')) {
      throw validationError(context, 'canonicalPath', '必须是 POSIX 绝对路径', canonicalPath);
    }
    const row = selectBindingRowByCanonicalPath(session.database, canonicalPath);
    return row === undefined ? null : bindingFromRow(row);
  }

  // 仅适配器内部同步访问；变更调用方必须已持有本会话写事务。
  function getProject(projectId: string): ProjectRecord {
    const operation = 'StateStore.getProject';
    assertOpen(operation);
    const id = validateProjectId(projectId, operation, 'project');
    const context: ValidationContext = { operation, entity: { type: 'project', id } };
    const row = selectProjectRow(session.database, id, operation);
    return projectFromRow(row, context);
  }

  function updateProjectInTransaction(projectId: string, input: unknown, timestamp = nowUtcMs()): ProjectRecord {
    const operation = 'StateStore.updateProject';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('项目变更必须位于写事务内');
    const id = validateProjectId(projectId, operation, 'project');
    const valid = validateUpdateProjectInput(input, operation);
    const entity: StorageEntityRef = { type: 'project', id };
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    const assignments = ['revision = revision + 1', 'updated_at = ?'];
    const params: unknown[] = [timestamp];
    if (valid.displayName !== undefined) {
      assignments.push('display_name = ?');
      params.push(valid.displayName);
    }
    if (valid.description !== undefined) {
      assignments.push('description = ?');
      params.push(valid.description);
    }
    if (valid.labels !== undefined) {
      assignments.push('labels = ?');
      params.push(JSON.stringify(valid.labels));
    }
    params.push(id, valid.expectedRevision);
    const result = db
      .prepare(`UPDATE projects SET ${assignments.join(', ')} WHERE id = ? AND revision = ?`)
      .run(...params);
    if (result.changes === 0) {
      requireCasTarget(
        (db.prepare('SELECT revision FROM projects WHERE id = ?').get(id) as { revision: number } | undefined),
        operation,
        entity,
        valid.expectedRevision,
        `项目 ${id} 不存在`,
      );
    }
    const updated = projectFromRow(selectProjectRow(db, id, operation), context);
    // P01-3 / F-006：同一短事务内追加脱敏审计记录，使“变更记录”与元数据
    // 原子一致；注入记录写入失败时上面的元数据/revision 一并回滚（无半条记录）。
    insertStateEventRow(db, timestamp, {
      projectId: id,
      eventType: PROJECT_METADATA_UPDATED_EVENT_TYPE,
      aggregateType: 'project',
      aggregateId: id,
      aggregateRevision: updated.revision,
      summary: { changedFields: projectMetadataChangedFields(valid) },
    });
    return updated;
  }

  /**
   * P07-3 / F-008：项目生命周期受控迁移原语（active→archiving→archived、
   * archived→active、archived→deleting；调用方必须已持有本会话写事务）。
   *
   * 输入经 F-001 validateProjectLifecycleRequest 校验，迁移合法性复用
   * PROJECT_LIFECYCLE_TRANSITIONS 单一权威：revision CAS 先核（不匹配 →
   * conflict），当前状态不在迁移起点 → conflict(invalid_project_transition)；
   * 成功时同一短事务内更新 status/revision/updated_at 并追加唯一一条
   * project.status_changed 脱敏事件（payload 只含 from/to）。本原语不向普通
   * 元数据更新暴露，也不做收尾占用检查（占用检查在归档命令用例内完成）。
   */
  function transitionProjectStatusInTransaction(input: unknown, timestamp = nowUtcMs()): ProjectRecord {
    const operation = 'StateStore.transitionProjectStatus';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('项目生命周期迁移必须位于写事务内');
    const valid = validateProjectLifecycleRequest(input, operation);
    const entity: StorageEntityRef = { type: 'project', id: valid.projectId };
    const context: ValidationContext = { operation, entity };
    const db = session.database;
    const current = projectFromRow(selectProjectRow(db, valid.projectId, operation), context);
    if (current.revision !== valid.expectedRevision) {
      requireCasTarget(
        db.prepare<[string], { revision: number } | undefined>('SELECT revision FROM projects WHERE id = ?').get(valid.projectId),
        operation,
        entity,
        valid.expectedRevision,
        `项目 ${valid.projectId} 不存在`,
      );
    }
    const next = projectLifecycleTransition(valid.operation, current.status);
    if (next === null) {
      throw conflict(
        operation,
        '项目生命周期迁移不合法',
        entity,
        { reason: 'invalid_project_transition', lifecycleOperation: valid.operation, from: current.status },
      );
    }
    const changed = db
      .prepare('UPDATE projects SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
      .run(next, timestamp, valid.projectId, valid.expectedRevision);
    if (changed.changes !== 1) {
      throw new Error('Project lifecycle CAS failed inside serialized transaction');
    }
    const updated = projectFromRow(selectProjectRow(db, valid.projectId, operation), context);
    insertStateEventRow(db, timestamp, {
      projectId: valid.projectId,
      eventType: PROJECT_STATUS_CHANGED_EVENT_TYPE,
      aggregateType: 'project',
      aggregateId: valid.projectId,
      aggregateRevision: updated.revision,
      summary: { from: current.status, to: next },
    });
    return updated;
  }

  /** already_exists 幂等复用：读胜者项目 + 绑定，不新增行、不覆盖元数据、不写事件。 */
  function alreadyExistsResult(
    db: Database.Database,
    winner: RepositoryBindingRow,
    operation: string,
  ): ProjectWithRepositoryBindingResult {
    const projectRow = selectProjectRow(db, winner.project_id, operation);
    const context: ValidationContext = {
      operation,
      entity: { type: 'project', id: winner.project_id },
    };
    return {
      status: 'already_exists',
      project: projectFromRow(projectRow, context),
      binding: bindingFromRow(winner),
    };
  }

  /**
   * 项目 + 仓库绑定原子创建同步原语（调用方必须已持有本会话写事务）。
   * 与 P01 直接服务同一 SQL/校验/幂等规则：canonicalPath 已注册返回
   * already_exists（不写事件、不覆盖元数据）；新建时仅当
   * recordRegisteredEvent=true（F-008 幂等命令路径）才在同事务追加唯一一条
   * project.registered 创建事件（P01 直接服务首建不写事件，契约 §15.3）；
   * 事件写入失败整组回滚，不产生半条记录。
   */
  function createProjectWithBindingInTransaction(
    projectInput: unknown,
    bindingInput: unknown,
    options: { readonly timestamp?: number; readonly recordRegisteredEvent?: boolean } = {},
  ): ProjectWithRepositoryBindingResult {
    const operation = 'StateStore.createProjectWithRepositoryBinding';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('项目与绑定创建必须位于写事务内');
    const validProject = validateCreateProjectInput(projectInput, operation);
    const validBinding = validateCreateRepositoryBindingInput(bindingInput, operation);
    const timestamp = options.timestamp ?? nowUtcMs();
    const projectId = randomUUID();
    const bindingId = randomUUID();
    const context: ValidationContext = { operation, entity: { type: 'project', id: projectId } };
    const db = session.database;
    // BEGIN IMMEDIATE 下检查与插入被串行化：同一路径的并发注册在此看到
    // 胜者已提交的绑定并复用，不新增行、不覆盖既有元数据、不写创建事件。
    const existing = selectBindingRowByCanonicalPath(db, validBinding.canonicalPath);
    if (existing !== undefined) {
      const legacyPathIdentity = validBinding.gitCommonDir === null
        ? null
        : deriveRepoIdentity(validBinding.gitCommonDir);
      if (
        existing.repo_identity !== validBinding.repoIdentity &&
        existing.repo_identity !== legacyPathIdentity
      ) {
        throw conflict(
          operation,
          '规范路径已绑定到不同的本地仓库身份',
          { type: 'repository_binding', projectId: existing.project_id },
          { reason: 'repository_identity_mismatch' },
        );
      }
      return alreadyExistsResult(db, existing, operation);
    }
    insertProjectRow(db, projectId, timestamp, validProject);
    insertBindingRow(db, bindingId, projectId, timestamp, validBinding);
    // 绑定回写项目（同项目复合外键由 DDL 强制）；同一事务内对外不可分。
    db.prepare('UPDATE projects SET repository_binding_id = ? WHERE id = ?').run(
      bindingId,
      projectId,
    );
    const bindingRow = selectBindingRowByCanonicalPath(db, validBinding.canonicalPath);
    if (bindingRow === undefined) {
      // 防御纵深：本事务刚插入的行必定可读；不可读即实现缺陷，整组回滚。
      throw new Error(`${operation}: 绑定行插入后不可读（实现缺陷），事务回滚`);
    }
    const project = projectFromRow(selectProjectRow(db, projectId, operation), context);
    if (options.recordRegisteredEvent === true) {
      insertStateEventRow(db, timestamp, {
        projectId,
        eventType: PROJECT_REGISTERED_EVENT_TYPE,
        aggregateType: 'project',
        aggregateId: projectId,
        aggregateRevision: project.revision,
        summary: { registered: true },
      });
    }
    return { status: 'registered', project, binding: bindingFromRow(bindingRow) };
  }

  function getRepositoryBinding(projectId: string): RepositoryBindingRecord {
    const operation = 'StateStore.getRepositoryBinding';
    assertOpen(operation);
    const id = validateStableId(projectId, { operation, entity: { type: 'repository_binding', projectId } }, 'projectId');
    const row = selectBindingRowByProjectId(session.database, id);
    if (row === undefined) {
      selectProjectRow(session.database, id, operation);
      throw notFound(operation, { type: 'repository_binding', projectId: id }, `项目 ${id} 尚无仓库绑定`);
    }
    return bindingFromRow(row);
  }

  /** F-004：重新绑定的资格门控必须与绑定 CAS 位于同一 BEGIN IMMEDIATE。租约到期、PID 消失
   * 或客户端断开都不改变这些持久事实；只有领域收尾/释放原语才可移除占用。 */
  function assertRepositoryRebindIdle(projectId: string, operation: string): void {
    const db = session.database;
    const baselineOccupancy = db.prepare<[], { holder_operation_id: string | null }>(
      "SELECT holder_operation_id FROM baseline_occupancy WHERE id = 'global'",
    ).get();
    if (baselineOccupancy?.holder_operation_id !== null && baselineOccupancy?.holder_operation_id !== undefined) {
      throw conflict(operation, '基线占用尚未安全释放，拒绝重新绑定', { type: 'baseline_occupancy', projectId }, {
        reason: 'baseline_occupancy_unresolved',
      });
    }
    const activeBaseline = db.prepare<[string], { id: string }>(
      "SELECT id FROM baseline_operations WHERE project_id = ? AND status IN ('accepted', 'running', 'cancelling', 'interrupted') LIMIT 1",
    ).get(projectId);
    if (activeBaseline !== undefined) {
      throw conflict(operation, '项目存在活动基线，拒绝重新绑定', { type: 'baseline_operation', id: activeBaseline.id, projectId }, {
        reason: 'active_baseline',
      });
    }
    const activeExecution = db.prepare<[string, string], { id: string }>(
      "SELECT id FROM runs WHERE project_id = ? AND status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted') UNION ALL SELECT id FROM execution_batches WHERE project_id = ? AND status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted') LIMIT 1",
    ).get(projectId, projectId);
    if (activeExecution !== undefined) {
      throw conflict(operation, '项目存在待执行或运行中的 Work，拒绝重新绑定', { type: 'run', id: activeExecution.id, projectId }, {
        reason: 'active_work',
      });
    }
    const activeAttempt = db.prepare<[string], { id: string }>(
      "SELECT id FROM attempts WHERE project_id = ? AND status IN ('preparing', 'executing', 'verifying') LIMIT 1",
    ).get(projectId);
    if (activeAttempt !== undefined) {
      throw conflict(operation, '项目存在活动 Attempt，拒绝重新绑定', { type: 'attempt', id: activeAttempt.id, projectId }, {
        reason: 'active_attempt',
      });
    }
    const retainedLease = db.prepare<[string], { id: string }>(
      "SELECT id FROM workspace_leases WHERE project_id = ? AND state IN ('held', 'quarantined') LIMIT 1",
    ).get(projectId);
    if (retainedLease !== undefined) {
      throw conflict(operation, '项目存在持有或隔离中的工作区占用，拒绝重新绑定', { type: 'workspace_lease', id: retainedLease.id, projectId }, {
        reason: 'workspace_occupancy_unresolved',
      });
    }
    const uncertainStop = db.prepare<[string], { id: string }>(
      "SELECT id FROM execution_stop_operations WHERE project_id = ? AND status IN ('stopping', 'uncertain') LIMIT 1",
    ).get(projectId);
    if (uncertainStop !== undefined) {
      throw conflict(operation, '项目存在停止未确认或恢复隔离状态，拒绝重新绑定', { type: 'workspace_operation', id: uncertainStop.id, projectId }, {
        reason: 'stop_unconfirmed',
      });
    }
  }

  /**
   * F-003：在一个 BEGIN IMMEDIATE 内创建新 binding 身份并切换项目指针。
   * 旧 binding 行永不更新，因而基线/工作区/Git 记录的外键仍解析到原路径。
   */
  function rebindRepositoryInTransaction(
    projectId: string,
    input: unknown,
    timestamp = nowUtcMs(),
  ): RepositoryRebindResult {
    const operation = 'StateStore.rebindRepository';
    assertOpen(operation);
    if (!session.database.inTransaction) throw new TypeError('仓库重新绑定必须位于写事务内');
    const id = validateProjectId(projectId, operation, 'project');
    const valid = validateRebindRepositoryInput(input, operation);
    const project = selectProjectRow(session.database, id, operation);
    if (project.status !== 'active') {
      throw conflict(operation, '项目当前状态不允许重新绑定', { type: 'project', id }, {
        reason: 'project_not_active', status: project.status,
      });
    }
    assertRepositoryRebindIdle(id, operation);
    const previousRow = selectBindingRowByProjectId(session.database, id);
    if (previousRow === undefined) {
      throw notFound(operation, { type: 'repository_binding', projectId: id }, `项目 ${id} 尚无仓库绑定`);
    }
    if (valid.expectedBindingId !== undefined && valid.expectedBindingId !== previousRow.id) {
      throw conflict(operation, '当前绑定身份已变化，重新绑定 CAS 未命中', { type: 'repository_binding', projectId: id }, {
        reason: 'binding_identity_mismatch', expectedBindingId: valid.expectedBindingId, actualBindingId: previousRow.id,
      });
    }
    if (previousRow.revision !== valid.expectedRevision || previousRow.binding_revision !== valid.expectedBindingRevision) {
      throw conflict(operation, '当前绑定 revision 已变化，重新绑定 CAS 未命中', { type: 'repository_binding', projectId: id }, {
        reason: 'revision_mismatch', expectedRevision: valid.expectedRevision, actualRevision: previousRow.revision,
        expectedBindingRevision: valid.expectedBindingRevision, actualBindingRevision: previousRow.binding_revision,
      });
    }
    const occupied = selectBindingRowByCanonicalPath(session.database, valid.canonicalPath);
    if (occupied !== undefined) {
      throw conflict(operation, '目标规范路径已被其他绑定占用', { type: 'repository_binding', projectId: occupied.project_id }, {
        reason: 'canonical_path_occupied', canonicalPath: valid.canonicalPath,
      });
    }
    const nextBindingId = randomUUID();
    const nextRevision = previousRow.revision + 1;
    const nextBindingRevision = previousRow.binding_revision + 1;
    session.database.prepare(
      'INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, git_common_dir, repo_identity, binding_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(nextBindingId, timestamp, id, nextRevision, timestamp, valid.canonicalPath, valid.gitCommonDir ?? null, valid.repoIdentity, nextBindingRevision);
    const switched = session.database.prepare(
      'UPDATE projects SET repository_binding_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND repository_binding_id = ?',
    ).run(nextBindingId, timestamp, id, previousRow.id);
    if (switched.changes !== 1) {
      throw conflict(operation, '项目当前绑定已变化，重新绑定未提交', { type: 'project', id }, { reason: 'project_binding_mismatch' });
    }
    const snapshotRows: RepositoryBindingSnapshotRecord[] = [];
    for (const [row, changeKind] of [[previousRow, 'previous'], [selectBindingRowByCanonicalPath(session.database, valid.canonicalPath), 'current']] as const) {
      if (row === undefined) throw new Error(`${operation}: 新绑定行不可读，事务回滚`);
      const snapshotId = randomUUID();
      session.database.prepare(
        'INSERT INTO repository_binding_snapshots (id, created_at, project_id, binding_id, revision, binding_revision, canonical_path, git_common_dir, repo_identity, captured_at, change_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(snapshotId, timestamp, id, row.id, row.revision, row.binding_revision, row.canonical_path, row.git_common_dir, row.repo_identity, timestamp, changeKind);
      const snapshot = session.database.prepare< [string], RepositoryBindingSnapshotRow >(
        'SELECT * FROM repository_binding_snapshots WHERE id = ?',
      ).get(snapshotId) as RepositoryBindingSnapshotRow;
      snapshotRows.push(bindingSnapshotFromRow(snapshot));
    }
    const updatedProject = projectFromRow(selectProjectRow(session.database, id, operation), {
      operation, entity: { type: 'project', id },
    });
    insertStateEventRow(session.database, timestamp, {
      projectId: id,
      eventType: PROJECT_REPOSITORY_REBOUND_EVENT_TYPE,
      aggregateType: 'project',
      aggregateId: id,
      aggregateRevision: updatedProject.revision,
      summary: {
        rebound: true,
        previousBindingId: previousRow.id,
        bindingId: nextBindingId,
        previousBindingRevision: previousRow.binding_revision,
        bindingRevision: nextBindingRevision,
      },
    });
    const currentRow = selectBindingRowByCanonicalPath(session.database, valid.canonicalPath);
    if (currentRow === undefined) throw new Error(`${operation}: 当前绑定行不可读，事务回滚`);
    return {
      project: updatedProject,
      previousBinding: bindingFromRow(previousRow),
      binding: bindingFromRow(currentRow),
      snapshots: snapshotRows,
    };
  }

  function listRepositoryBindingSnapshots(projectId: string): readonly RepositoryBindingSnapshotRecord[] {
    const operation = 'StateStore.listRepositoryBindingSnapshots';
    assertOpen(operation);
    const id = validateProjectId(projectId, operation, 'repository_binding');
    selectProjectRow(session.database, id, operation);
    const rows = session.database.prepare<[string], RepositoryBindingSnapshotRow>(
      'SELECT * FROM repository_binding_snapshots WHERE project_id = ? ORDER BY captured_at ASC, CASE change_kind WHEN \'previous\' THEN 0 ELSE 1 END, id ASC',
    ).all(id) as RepositoryBindingSnapshotRow[];
    return rows.map(bindingSnapshotFromRow);
  }

  const store: StateStore = {
    async createProject(input: unknown): Promise<ProjectRecord> {
      const operation = 'StateStore.createProject';
      assertOpen(operation);
      const valid = validateCreateProjectInput(input, operation);
      const timestamp = nowUtcMs();
      const id = randomUUID();
      const context: ValidationContext = { operation, entity: { type: 'project', id } };
      return session.transactWrite(operation, (db) => {
        insertProjectRow(db, id, timestamp, valid);
        return projectFromRow(selectProjectRow(db, id, operation), context);
      });
    },

    async createProjectWithInitialSettings(
      projectInput: unknown,
      settingsInput: unknown,
    ): Promise<ProjectWithInitialSettingsRecord> {
      const operation = 'StateStore.createProjectWithInitialSettings';
      assertOpen(operation);
      // 两个输入都在任何 SQL 之前完成校验：第二步校验失败不会残留项目行。
      const validProject = validateCreateProjectInput(projectInput, operation);
      const validSettings = validatePutSettingsInput(settingsInput, operation, { type: 'project_settings' });
      if (validSettings.payload.projectResources !== undefined) {
        throw new StorageError('validation', operation, 'Resource changes require the resource service', {
          details: { reason: 'resource_service_required' },
        });
      }
      const timestamp = nowUtcMs();
      const projectId = randomUUID();
      const projectContext: ValidationContext = { operation, entity: { type: 'project', id: projectId } };
      const settingsContext: ValidationContext = {
        operation,
        entity: { type: 'project_settings', projectId },
      };
      return session.transactWrite(operation, (db) => {
        assertTaskCheckBindingOwnership(projectId, validSettings.payload, operation);
        insertProjectRow(db, projectId, timestamp, validProject);
        insertProjectSettingsRow(db, randomUUID(), projectId, timestamp, retainProjectSettingsSections(undefined, validSettings.payload));
        return {
          project: projectFromRow(selectProjectRow(db, projectId, operation), projectContext),
          settings: projectSettingsFromRow(selectProjectSettingsRow(db, projectId, operation), settingsContext),
        };
      });
    },

    async getProject(projectId: string): Promise<ProjectRecord> {
      return getProject(projectId);
    },

    async listProjects(filter?: unknown): Promise<ProjectPage> {
      // P01 直接服务无授权收窄（可见范围 all）；授权下推变体见 listVisibleProjects。
      return listVisibleProjects({ kind: 'all' }, filter);
    },

    async countProjectLabels(): Promise<readonly ProjectLabelCount[]> {
      return countVisibleProjectLabels({ kind: 'all' });
    },

    async createProjectWithRepositoryBinding(
      projectInput: unknown,
      bindingInput: unknown,
    ): Promise<ProjectWithRepositoryBindingResult> {
      const operation = 'StateStore.createProjectWithRepositoryBinding';
      assertOpen(operation);
      // 两个输入都在任何 SQL 之前完成校验：第二步校验失败不会残留项目行。
      validateCreateProjectInput(projectInput, operation);
      const validBinding = validateCreateRepositoryBindingInput(bindingInput, operation);
      try {
        // P01 直接服务首建不写创建事件（契约 §15.3）；F-008 命令路径经
        // registerProject 以 recordRegisteredEvent=true 调用同一原语。
        return session.transactWrite(operation, () =>
          createProjectWithBindingInTransaction(projectInput, bindingInput));
      } catch (error) {
        // 唯一约束兜底（防御纵深：BEGIN IMMEDIATE 下正常不会到达）：冲突后事务
        // 已整体回滚（无孤立项目），有界核对一次——核对到既有绑定则复用胜者，
        // 否则原错误继续抛出，绝不伪装成注册成功。
        if (isCanonicalPathUniqueViolation(error)) {
          const winner = selectBindingRowByCanonicalPath(session.database, validBinding.canonicalPath);
          if (winner !== undefined) {
            return alreadyExistsResult(session.database, winner, operation);
          }
        }
        throw error;
      }
    },

    async getRepositoryBinding(projectId: string): Promise<RepositoryBindingRecord> {
      return getRepositoryBinding(projectId);
    },

    async rebindRepository(projectId: string, input: unknown): Promise<RepositoryRebindResult> {
      const operation = 'StateStore.rebindRepository';
      assertOpen(operation);
      const id = validateProjectId(projectId, operation, 'project');
      validateRebindRepositoryInput(input, operation);
      return session.transactWrite(operation, () => rebindRepositoryInTransaction(id, input));
    },

    async listRepositoryBindingSnapshots(projectId: string): Promise<readonly RepositoryBindingSnapshotRecord[]> {
      return listRepositoryBindingSnapshots(projectId);
    },

    async updateProject(projectId: string, input: unknown): Promise<ProjectRecord> {
      // P01 入口也走同一同步 SQL 原语；命令入口由外层事务调用原语。
      const operation = 'StateStore.updateProject';
      assertOpen(operation);
      validateProjectId(projectId, operation, 'project');
      validateUpdateProjectInput(input, operation);
      const timestamp = nowUtcMs();
      return session.transactWrite(operation, () => updateProjectInTransaction(projectId, input, timestamp));
    },

    async createGlobalSettings(input: unknown): Promise<GlobalSettingsRecord> {
      const operation = 'StateStore.createGlobalSettings';
      assertOpen(operation);
      // 事务外先校验（非法输入不进入写事务）；同步原语在事务内重校验。
      validatePutSettingsInput(input, operation, { type: 'global_settings', id: GLOBAL_SETTINGS_ID });
      // P01 直接服务首建不写创建事件（契约 §15.3）；F-009 命令路径经
      // createGlobalSettingsInTransaction 以 recordCreatedEvent=true 调用同一原语。
      return session.transactWrite(operation, () => createGlobalSettingsInTransaction(input));
    },

    async getGlobalSettings(): Promise<GlobalSettingsRecord> {
      const record = getGlobalSettingsOrNull();
      if (record === null) {
        throw notFound(
          'StateStore.getGlobalSettings',
          { type: 'global_settings', id: GLOBAL_SETTINGS_ID },
          '全局当前配置不存在',
        );
      }
      return record;
    },

    async updateGlobalSettings(input: unknown): Promise<GlobalSettingsRecord> {
      const operation = 'StateStore.updateGlobalSettings';
      assertOpen(operation);
      // 事务外先校验（非法输入不进入写事务）；同步原语在事务内重校验。
      validateUpdateSettingsInput(input, operation, { type: 'global_settings', id: GLOBAL_SETTINGS_ID });
      return session.transactWrite(operation, () => updateGlobalSettingsInTransaction(input));
    },

    async createProjectSettings(projectId: string, input: unknown): Promise<ProjectSettingsRecord> {
      const operation = 'StateStore.createProjectSettings';
      assertOpen(operation);
      const id = validateProjectId(projectId, operation, 'project_settings');
      // 事务外先校验（非法输入不进入写事务）；同步原语在事务内重校验。
      validateCreateProjectSettingsInput(input, operation, { type: 'project_settings', projectId: id });
      return session.transactWrite(operation, () => createProjectSettingsInTransaction(id, input));
    },

    async getProjectSettings(projectId: string): Promise<ProjectSettingsRecord> {
      const record = getProjectSettingsOrNull(projectId);
      if (record === null) {
        const id = validateProjectId(projectId, 'StateStore.getProjectSettings', 'project_settings');
        throw notFound(
          'StateStore.getProjectSettings',
          { type: 'project_settings', projectId: id },
          `项目 ${id} 的当前配置不存在`,
        );
      }
      return record;
    },

    async updateProjectSettings(projectId: string, input: unknown): Promise<ProjectSettingsRecord> {
      const operation = 'StateStore.updateProjectSettings';
      assertOpen(operation);
      const id = validateProjectId(projectId, operation, 'project_settings');
      // 事务外先校验（非法输入不进入写事务）；同步原语在事务内重校验。
      validateUpdateProjectSettingsInput(input, operation, { type: 'project_settings', projectId: id });
      return session.transactWrite(operation, () => updateProjectSettingsInTransaction(id, input));
    },
  };
  return {
    store,
    getProject,
    getRepositoryBinding,
    updateProjectInTransaction,
    transitionProjectStatusInTransaction,
    createProjectWithBindingInTransaction,
    rebindRepositoryInTransaction,
    listRepositoryBindingSnapshots,
    getGlobalSettingsOrNull,
    getProjectSettingsOrNull,
    createGlobalSettingsInTransaction,
    updateGlobalSettingsInTransaction,
    createProjectSettingsInTransaction,
    updateProjectSettingsInTransaction,
    listVisibleProjects,
    countVisibleProjectLabels,
    readProjectSnapshotView,
    readGlobalSnapshotView,
    listPersistedEvents,
    findPersistedEventSequence,
    findBindingByCanonicalPath,
  };
}
