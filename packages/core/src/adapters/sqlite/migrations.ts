/**
 * F-003 可版本控制的 SQLite 迁移（adapters 层）。
 *
 * 设计依据：core-design/03 §6（迁移记录版本与校验摘要）与 core-design/11 §9
 * （schema_migrations：version 唯一、checksum、applied_at）。
 *
 * 形态与不变量：
 * - 迁移 SQL 为自包含 DDL，作为模块常量内嵌（不读取外部文件、不引用源码 cwd 或
 *   开发机绝对路径），因此随构建产物 packages/core/dist/adapters/sqlite/migrations.js
 *   分发并可定位；表结构以 ./schema.ts 的 Drizzle Schema 为准，一致性由
 *   test/modules/storage/sqlite/sqlite-schema-migrations.test.ts 经真实 pragma 交叉核对；
 * - 每个迁移携带唯一递增版本（自 1 起）与稳定校验摘要：checksum 为迁移 SQL 内容
 *   的 SHA-256 小写 hex（内容函数，跨机器/构建稳定，可用于篡改与漂移检测）；
 * - 迁移执行、schema_migrations 记录写入、高版本拒写与失败恢复由 F-005 实现；
 *   本模块只声明内容与身份，不在 import 时打开数据库或产生任何副作用。
 */
import { createHash } from 'node:crypto';
import { BATCH_DELIVERY_MIGRATION_SQL } from './batch-delivery-migration.js';
import { INTEGRATION_REVERIFICATION_MIGRATION_SQL } from './integration-reverification-migration.js';
import { INTEGRATION_REPAIR_RETRY_MIGRATION_SQL } from './integration-repair-retry-migration.js';
import { DAG_EXECUTION_ASSEMBLY_MIGRATION_SQL } from './dag-execution-assembly-migration.js';
import { INTEGRATION_REPAIR_AUTHORIZATION_MIGRATION_SQL } from './integration-repair-authorization-migration.js';
import { INTEGRATION_REPAIR_ATTEMPTS_MIGRATION_SQL } from './integration-repair-attempts-migration.js';
import { INTEGRATION_REPAIR_CONTEXTS_MIGRATION_SQL } from './integration-repair-contexts-migration.js';
import { INTEGRATION_REPAIR_CANDIDATES_MIGRATION_SQL } from './integration-repair-candidates-migration.js';
import { INTEGRATION_REPAIR_VERIFICATIONS_MIGRATION_SQL } from './integration-repair-verifications-migration.js';
import { ENTITY_DISPLAY_CODES_MIGRATION_SQL } from './entity-display-codes-migration.js';
import { GIT_NAMING_MIGRATION_SQL } from './git-naming-migration.js';
import { MANAGED_DOCUMENTS_MIGRATION_SQL } from './managed-documents-migration.js';
import { FEATURE_CLOSEOUT_MIGRATION_SQL } from './feature-closeout-migration.js';
import { PRODUCTION_OPERATIONS_MIGRATION_SQL } from './production-operations-migration.js';
import { PROJECT_DELETE_MIGRATION_SQL } from './project-delete-migration.js';
import { PROJECT_DELETE_CHECKPOINT_MIGRATION_SQL } from './project-delete-checkpoint-migration.js';
import { WORK_RECORDING_V32_JSON_GUARDS_SQL } from './work-recording-constraints.js';
import { RETENTION_CLEANUP_MIGRATION_SQL } from './retention-cleanup-migration.js';
import { BACKUP_RECEIPT_MIGRATION_SQL } from './backup-receipt-migration.js';
import { VERIFICATION_PROCESS_RETENTION_MESSAGE_MIGRATION_SQL } from './verification-process-retention-migration.js';

export interface SqliteMigration {
  /** 唯一递增的迁移版本（≥1），与 schema_migrations.version 一致。 */
  readonly version: number;
  /** 迁移 SQL 脚本全文（自包含 DDL，可整体 exec）。 */
  readonly sql: string;
  /** sql 内容的 SHA-256 小写 hex 校验摘要（稳定、可重算核对）。 */
  readonly checksum: string;
  /**
   * 重建被其他表外键引用的既有表时置 true（缺省 false）：迁移器在事务外先
   * PRAGMA foreign_keys=OFF（事务内切换无效），执行后于同一事务内做全库
   * foreign_key_check，发现违规整组回滚；finally 恢复 foreign_keys=ON。
   * 仅限表重建类迁移使用；常规增量迁移保持默认的 foreign_keys=ON 执行。
   */
  readonly foreignKeysOff?: boolean;
}

/** 首个基础迁移：仅建立 P01-2 存储闭环的六张表，不生成后续执行/Chat 等表。 */
const MIGRATION_001_SQL = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  description TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  repository_binding_id TEXT,
  CONSTRAINT projects_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT projects_display_name_not_empty_check CHECK (length(display_name) > 0),
  CONSTRAINT projects_status_enum_check CHECK (status IN ('active', 'archiving', 'archived', 'deleting')),
  CONSTRAINT projects_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  CONSTRAINT projects_repository_binding_fk FOREIGN KEY (repository_binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT projects_repository_binding_same_project_fk FOREIGN KEY (id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT
);

CREATE TABLE repository_bindings (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  canonical_path TEXT NOT NULL,
  git_common_dir TEXT,
  repo_identity TEXT NOT NULL,
  binding_revision INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT repository_bindings_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT repository_bindings_canonical_path_not_empty_check CHECK (length(canonical_path) > 0),
  CONSTRAINT repository_bindings_repo_identity_not_empty_check CHECK (length(repo_identity) > 0),
  CONSTRAINT repository_bindings_binding_revision_positive_check CHECK (binding_revision >= 1),
  CONSTRAINT repository_bindings_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX repository_bindings_canonical_path_unique ON repository_bindings (canonical_path);
CREATE UNIQUE INDEX repository_bindings_project_id_id_unique ON repository_bindings (project_id, id);

CREATE TABLE global_settings (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  payload TEXT NOT NULL,
  CONSTRAINT global_settings_singleton_id_check CHECK (id = 'global'),
  CONSTRAINT global_settings_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT global_settings_schema_version_positive_check CHECK (schema_version >= 1),
  CONSTRAINT global_settings_payload_json_check CHECK (json_valid(payload))
);

CREATE TABLE project_settings (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  payload TEXT NOT NULL,
  CONSTRAINT project_settings_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT project_settings_schema_version_positive_check CHECK (schema_version >= 1),
  CONSTRAINT project_settings_payload_json_check CHECK (json_valid(payload)),
  CONSTRAINT project_settings_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX project_settings_project_id_unique ON project_settings (project_id);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  media_type TEXT NOT NULL,
  expected_hash TEXT NOT NULL,
  content_hash TEXT,
  size_bytes INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  storage_locator TEXT NOT NULL,
  failure_reason TEXT,
  CONSTRAINT artifacts_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT artifacts_kind_not_empty_check CHECK (length(kind) > 0),
  CONSTRAINT artifacts_status_enum_check CHECK (status IN ('pending', 'ready', 'failed')),
  CONSTRAINT artifacts_media_type_not_empty_check CHECK (length(media_type) > 0),
  CONSTRAINT artifacts_expected_hash_sha256_check CHECK (length(expected_hash) = 64 AND expected_hash NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT artifacts_content_hash_sha256_check CHECK (content_hash IS NULL OR (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT artifacts_size_bytes_non_negative_check CHECK (size_bytes IS NULL OR size_bytes >= 0),
  CONSTRAINT artifacts_version_positive_check CHECK (version >= 1),
  CONSTRAINT artifacts_locator_not_empty_check CHECK (length(storage_locator) > 0),
  CONSTRAINT artifacts_ready_identity_check CHECK (status <> 'ready' OR (content_hash IS NOT NULL AND size_bytes IS NOT NULL)),
  CONSTRAINT artifacts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);

CREATE INDEX artifacts_project_id_status_index ON artifacts (project_id, status);

CREATE TABLE schema_migrations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  CONSTRAINT schema_migrations_version_positive_check CHECK (version >= 1),
  CONSTRAINT schema_migrations_checksum_sha256_check CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*')
);

CREATE UNIQUE INDEX schema_migrations_version_unique ON schema_migrations (version);
`;

/**
 * 第二个迁移（P01-3 / F-006）：新增 state_events 审计切片。
 *
 * 只为已确认的业务状态变化（项目元数据更新等）提供持久、脱敏、可与实体写入同事务的
 * 审计记录；不建执行域表、不建通知投递表。列与约束同 ./schema.ts 的 stateEvents，
 * 一致性由 test/modules/storage/sqlite/sqlite-schema-migrations.test.ts 经真实 pragma 交叉核对。
 */
const MIGRATION_002_SQL = `
CREATE TABLE state_events (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  project_id TEXT,
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_revision INTEGER NOT NULL,
  payload TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  CONSTRAINT state_events_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT state_events_sequence_positive_check CHECK (sequence >= 1),
  CONSTRAINT state_events_event_type_not_empty_check CHECK (length(event_type) > 0),
  CONSTRAINT state_events_aggregate_id_not_empty_check CHECK (length(aggregate_id) > 0),
  CONSTRAINT state_events_aggregate_revision_positive_check CHECK (aggregate_revision >= 1),
  CONSTRAINT state_events_payload_json_object_check CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  CONSTRAINT state_events_project_scope_check CHECK ((project_id IS NOT NULL) OR (aggregate_type = 'global_settings')),
  CONSTRAINT state_events_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX state_events_sequence_unique ON state_events (sequence);
`;

/**
 * 第三个迁移（P02-2 / F-006）：新增 command_receipts 幂等命令回执表。
 *
 * 契约依据：docs/phases/p02/p02-2-commands-events-contract.md §10（表设计冻结）与 §15.1
 * （project_id 可空 + scope CHECK 的显式偏离登记，与 v2 state_events 同一先例）。
 * 列与约束同 ./schema.ts 的 commandReceipts，一致性由
 * test/modules/storage/sqlite/sqlite-schema-migrations.test.ts 经真实 pragma 交叉核对。
 *
 * 边界：不建 operations 表、不加 operation_id 列；本版本不持久化 accepted
 * （status CHECK 只允许 completed/rejected）；唯一约束以 CREATE UNIQUE INDEX
 * 落库（与 v1/v2 既有迁移同一表示，pragma index_list origin='c' 与 Drizzle
 * uniqueIndex 可交叉核对），语义与表级 UNIQUE 约束等价。
 */
const MIGRATION_003_SQL = `
CREATE TABLE command_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  project_id TEXT,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  result_ref TEXT,
  error_code TEXT,
  error_message TEXT,
  error_details TEXT,
  issued_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  CONSTRAINT command_receipts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_scope_check CHECK ((scope_kind = 'project' AND project_id IS NOT NULL) OR (scope_kind IN ('registration','global') AND project_id IS NULL)),
  CONSTRAINT command_receipts_status_check CHECK (status IN ('completed','rejected')),
  CONSTRAINT command_receipts_completed_check CHECK (status <> 'completed' OR (result_json IS NOT NULL AND result_ref IS NOT NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_rejected_check CHECK (status <> 'rejected' OR (error_code IS NOT NULL AND result_json IS NULL)),
  CONSTRAINT command_receipts_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*')
);

CREATE UNIQUE INDEX command_receipts_principal_command_unique ON command_receipts (principal_id, command_id);
CREATE UNIQUE INDEX command_receipts_result_ref_unique ON command_receipts (result_ref);
CREATE INDEX command_receipts_principal_project_index ON command_receipts (principal_id, project_id);
`;

/**
 * 第四个迁移（P02-3 / F-007）：基线作用域四表。
 *
 * 契约依据：docs/phases/p02/p02-3-onboarding-contract.md §10（表设计冻结）与 §15.8
 * （基线作用域表名与设计 11 通用验证表的关系，不提前建通用验证表）。
 *
 * 相对契约 §10 冻结 DDL 的 F-007 补充（已写回契约 §10 注记，均为加强约束、
 * 不改变冻结列集）：
 * - baseline_occupancy 新增 process_identity（JSON 对象可空）：记录可恢复的
 *   进程身份（pid/启动信息），供 F-013 重启后核对旧进程；语义与设计 11
 *   workspace_leases.process_identity 对齐（§15.8 字段对齐要求）；
 * - baseline_occupancy 新增单例 CHECK（id='global'）：与 global_settings 同一
 *   先例，保证全局单并发占用只有一行；
 * - 同项目复合外键（与 v1 projects↔repository_bindings 的 F-008 补齐同一先例）：
 *   baseline_authorizations(project_id, repository_binding_id) →
 *   repository_bindings(project_id, id)；baseline_operations(project_id,
 *   authorization_id) → baseline_authorizations(project_id, id)；
 *   baseline_check_results(project_id, operation_id) → baseline_operations
 *   (project_id, id)；另加 baseline_check_results.output_artifact_id →
 *   artifacts(id)（制品引用存在性）。直接 SQL 的跨项目引用在 DDL 级被拒绝。
 *
 * 列与约束同 ./schema.ts 的同名 Drizzle 表，一致性由
 * test/modules/storage/sqlite/sqlite-schema-migrations.test.ts 经真实 pragma 交叉核对。
 * 不建 Work/Task/Attempt/Chat 或通用验证表（§2.2/§15.8）。
 */
const MIGRATION_004_SQL = `
CREATE TABLE baseline_authorizations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  repository_binding_id TEXT NOT NULL,
  head_commit TEXT,
  working_tree_digest TEXT NOT NULL,
  has_uncommitted_changes INTEGER NOT NULL,
  policy_revision TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  authorized_by TEXT NOT NULL,
  authorized_at INTEGER NOT NULL,
  CONSTRAINT baseline_authorizations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_authorizations_binding_fk FOREIGN KEY (repository_binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_authorizations_binding_same_project_fk FOREIGN KEY (project_id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT baseline_authorizations_digest_check CHECK (length(working_tree_digest) = 64 AND length(plan_digest) = 64),
  CONSTRAINT baseline_authorizations_plan_json_check CHECK (json_valid(plan_json))
);

CREATE UNIQUE INDEX baseline_authorizations_project_id_id_unique ON baseline_authorizations (project_id, id);

CREATE TABLE baseline_operations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  authorization_id TEXT,
  status TEXT NOT NULL,
  reason_code TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  CONSTRAINT baseline_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_operations_authorization_fk FOREIGN KEY (authorization_id) REFERENCES baseline_authorizations (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_operations_authorization_same_project_fk FOREIGN KEY (project_id, authorization_id) REFERENCES baseline_authorizations (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT baseline_operations_status_check CHECK (
    status IN ('accepted','running','cancelling','completed','cancelled','failed','interrupted','not_run')
  )
);

CREATE INDEX baseline_operations_project_index ON baseline_operations (project_id, id);
CREATE UNIQUE INDEX baseline_operations_project_id_id_unique ON baseline_operations (project_id, id);

CREATE TABLE baseline_check_results (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  check_key TEXT NOT NULL,
  argv_json TEXT NOT NULL,
  cwd_ref TEXT,
  environment_ref TEXT,
  timeout_ms INTEGER NOT NULL,
  required INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason_code TEXT,
  exit_code INTEGER,
  signal TEXT,
  timed_out INTEGER NOT NULL DEFAULT 0,
  output_artifact_id TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  CONSTRAINT baseline_check_results_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_check_results_operation_fk FOREIGN KEY (operation_id) REFERENCES baseline_operations (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_check_results_operation_same_project_fk FOREIGN KEY (project_id, operation_id) REFERENCES baseline_operations (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT baseline_check_results_output_artifact_fk FOREIGN KEY (output_artifact_id) REFERENCES artifacts (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_check_results_status_check CHECK (
    status IN ('passed','failed','error','inconclusive','not_run')
  ),
  CONSTRAINT baseline_check_results_argv_json_check CHECK (json_valid(argv_json) AND json_type(argv_json) = 'array'),
  CONSTRAINT baseline_check_results_timeout_positive_check CHECK (timeout_ms >= 1),
  CONSTRAINT baseline_check_results_revision_positive_check CHECK (revision >= 1)
);

CREATE UNIQUE INDEX baseline_check_results_operation_check_unique ON baseline_check_results (operation_id, check_key);

CREATE TABLE baseline_occupancy (
  id TEXT PRIMARY KEY NOT NULL,
  holder_operation_id TEXT,
  acquired_at INTEGER,
  heartbeat_at INTEGER,
  process_identity TEXT,
  CONSTRAINT baseline_occupancy_singleton_id_check CHECK (id = 'global'),
  CONSTRAINT baseline_occupancy_holder_fk FOREIGN KEY (holder_operation_id) REFERENCES baseline_operations (id) ON DELETE RESTRICT,
  CONSTRAINT baseline_occupancy_process_identity_json_check CHECK (process_identity IS NULL OR (json_valid(process_identity) AND json_type(process_identity) = 'object'))
);
`;

/**
 * 第五个迁移（P02-3 / F-008）：command_receipts 表重建，持久化 accepted 回执。
 *
 * 契约依据：docs/phases/p02/p02-3-onboarding-contract.md §5.3（accepted 回执与操作行同一
 * 提交事务持久化，§15.6 首次启用）与 §10 的 F-008 写回注记（v4 冻结时不含
 * 本列；F-007 登记的张力由本迁移落定）。
 *
 * 变更（相对 v3 冻结 DDL，均为加强约束）：
 * - 新增 operation_id 列（可空；accepted 回执的同事务 baseline_operations
 *   行身份，FK ON DELETE RESTRICT + 唯一索引：一条 accepted 回执至多对应
 *   一个操作）；
 * - status CHECK 扩展 accepted；新增 accepted 交叉字段 CHECK（accepted 必须
 *   携带 operation_id 且不带 result/result_ref/error）。
 *
 * 既有行迁移：INSERT ... SELECT 原样保留（v3/v4 行无 accepted，operation_id
 *   置 NULL）；SQLite 不支持 ALTER 修改 CHECK，按标准十二步重建（新表→拷贝
 * →删旧→改名→重建索引）；无其他表引用 command_receipts，DROP 安全。
 */
const MIGRATION_005_SQL = `
CREATE TABLE command_receipts_v5 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  project_id TEXT,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  operation_id TEXT,
  result_json TEXT,
  result_ref TEXT,
  error_code TEXT,
  error_message TEXT,
  error_details TEXT,
  issued_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  CONSTRAINT command_receipts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_operation_fk FOREIGN KEY (operation_id) REFERENCES baseline_operations (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_scope_check CHECK ((scope_kind = 'project' AND project_id IS NOT NULL) OR (scope_kind IN ('registration','global') AND project_id IS NULL)),
  CONSTRAINT command_receipts_status_check CHECK (status IN ('completed','rejected','accepted')),
  CONSTRAINT command_receipts_completed_check CHECK (status <> 'completed' OR (result_json IS NOT NULL AND result_ref IS NOT NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_rejected_check CHECK (status <> 'rejected' OR (error_code IS NOT NULL AND result_json IS NULL)),
  CONSTRAINT command_receipts_accepted_check CHECK (status <> 'accepted' OR (operation_id IS NOT NULL AND result_json IS NULL AND result_ref IS NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*')
);

INSERT INTO command_receipts_v5 (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, operation_id, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at)
SELECT id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, NULL, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at FROM command_receipts;

DROP TABLE command_receipts;

ALTER TABLE command_receipts_v5 RENAME TO command_receipts;

CREATE UNIQUE INDEX command_receipts_principal_command_unique ON command_receipts (principal_id, command_id);
CREATE UNIQUE INDEX command_receipts_result_ref_unique ON command_receipts (result_ref);
CREATE UNIQUE INDEX command_receipts_operation_id_unique ON command_receipts (operation_id);
CREATE INDEX command_receipts_principal_project_index ON command_receipts (principal_id, project_id);
`;

/**
 * 第六个迁移（P03-1 / F-002）：计划结构四表 phases/features/tasks/task_dependencies。
 *
 * 契约依据：docs/phases/p03/p03-1-plan-import-contract.md（§2 计划 payload 契约、§9.1 多引用形态
 * 由本迁移定案：requirements 以多值 JSON 数组 requirements_refs 存储，与 F-001 纯校验
 * 的多引用形态一致）与 core-design/11 §4（字段与约束）、02 §10（标题/描述/标签规则）。
 *
 * 边界（仅建立本项必需表）：不建 feature_dependencies（Feature DAG）、
 * execution_batches/runs/attempts（执行域）、approvals（审批域）或配置/计划版本表；
 * tasks 不提前加 kind/attempt_counter/code_attempts_used/execution_version 等执行域列，
 * 随对应功能迁移增加。
 *
 * 约束先例（与 v1/v4 同一表示）：
 * - 同项目复合外键：features(project_id,phase_id) → phases(project_id,id)、
 *   tasks(project_id,feature_id) → features(project_id,id)；task_dependencies 另有
 *   同 Feature 复合外键 (feature_id,task_id)/(feature_id,depends_on_id) →
 *   tasks(feature_id,id)——跨项目父级与跨 Feature 依赖在 DDL 级被拒绝；
 * - 自依赖：CHECK(task_id <> depends_on_id)；重复边：UNIQUE(feature_id,task_id,
 *   depends_on_id)；环检测不在 DDL 层（不可表达），由存储原语在事务内以 DFS 校验；
 * - 枚举/JSON/版本检查：status/plan_status/complexity 枚举 CHECK；labels/source_refs/
 *   requirements_refs 为 JSON 数组、acceptance/execution_config 为 JSON 对象；
 *   revision >= 1；plan_digest 可空但携带时必须 64 位小写 hex；config_source 非空
 *   （完整策略来源取值由 F-003 定案，不在 DDL 预冻结枚举）；
 * - 状态枚举取自设计 02/11 的完整生命周期（与 v1 projects 同一先例：先冻结枚举，
 *   状态迁移语义随对应功能实现）。
 */
const MIGRATION_006_SQL = `
CREATE TABLE phases (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  description TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  CONSTRAINT phases_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT phases_title_not_empty_check CHECK (length(title) > 0),
  CONSTRAINT phases_status_enum_check CHECK (status IN ('open', 'closed', 'archived')),
  CONSTRAINT phases_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  CONSTRAINT phases_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX phases_project_id_id_unique ON phases (project_id, id);

CREATE TABLE features (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  plan_status TEXT NOT NULL DEFAULT 'draft',
  description TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  source_refs TEXT NOT NULL DEFAULT '[]',
  plan_digest TEXT,
  CONSTRAINT features_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT features_title_not_empty_check CHECK (length(title) > 0),
  CONSTRAINT features_status_enum_check CHECK (
    status IN ('draft', 'ready', 'running', 'awaiting_approval', 'completed', 'partial', 'failed')
  ),
  CONSTRAINT features_plan_status_enum_check CHECK (plan_status IN ('draft', 'pending_approval', 'approved')),
  CONSTRAINT features_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  CONSTRAINT features_source_refs_json_array_check CHECK (json_valid(source_refs) AND json_type(source_refs) = 'array'),
  CONSTRAINT features_plan_digest_sha256_check CHECK (plan_digest IS NULL OR (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT features_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT features_phase_fk FOREIGN KEY (phase_id) REFERENCES phases (id) ON DELETE RESTRICT,
  CONSTRAINT features_phase_same_project_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX features_project_id_id_unique ON features (project_id, id);
CREATE INDEX features_phase_id_status_index ON features (phase_id, status);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  complexity TEXT,
  description TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  acceptance TEXT NOT NULL,
  requirements_refs TEXT NOT NULL DEFAULT '[]',
  execution_config TEXT NOT NULL,
  config_source TEXT NOT NULL,
  config_source_key TEXT,
  CONSTRAINT tasks_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT tasks_title_not_empty_check CHECK (length(title) > 0),
  CONSTRAINT tasks_status_enum_check CHECK (status IN ('pending', 'running', 'passed', 'failed', 'skipped', 'cancelled')),
  CONSTRAINT tasks_complexity_enum_check CHECK (complexity IS NULL OR complexity IN ('low', 'medium', 'high')),
  CONSTRAINT tasks_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  CONSTRAINT tasks_acceptance_json_object_check CHECK (json_valid(acceptance) AND json_type(acceptance) = 'object'),
  CONSTRAINT tasks_requirements_refs_json_array_check CHECK (json_valid(requirements_refs) AND json_type(requirements_refs) = 'array'),
  CONSTRAINT tasks_execution_config_json_object_check CHECK (json_valid(execution_config) AND json_type(execution_config) = 'object'),
  CONSTRAINT tasks_config_source_not_empty_check CHECK (length(config_source) > 0),
  CONSTRAINT tasks_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT tasks_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT tasks_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX tasks_project_id_id_unique ON tasks (project_id, id);
CREATE UNIQUE INDEX tasks_feature_id_id_unique ON tasks (feature_id, id);
CREATE INDEX tasks_feature_id_status_index ON tasks (feature_id, status);

CREATE TABLE task_dependencies (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on_id TEXT NOT NULL,
  CONSTRAINT task_dependencies_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT task_dependencies_no_self_dependency_check CHECK (task_id <> depends_on_id),
  CONSTRAINT task_dependencies_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_task_fk FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_task_same_feature_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_depends_on_fk FOREIGN KEY (depends_on_id) REFERENCES tasks (id) ON DELETE RESTRICT,
  CONSTRAINT task_dependencies_depends_on_same_feature_fk FOREIGN KEY (feature_id, depends_on_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX task_dependencies_feature_edge_unique ON task_dependencies (feature_id, task_id, depends_on_id);
CREATE INDEX task_dependencies_feature_depends_on_index ON task_dependencies (feature_id, depends_on_id);
`;

/**
 * 第七个迁移（P03-2 / F-002）：计划批准/拒绝决策记录表 approvals。
 *
 * 契约依据：docs/phases/p03/p03-2-plan-approval-contract.md（本 Feature 契约文档）与
 * core-design/11 §7（approvals：subject_type/subject_id/subject_digest/status/
 * decision_actor/reason/decided_at；主体摘要变更使旧批准失效——按摘要绑定区分
 * 当前/历史决定，不改写旧行）；v6 冻结时登记的「approvals（审批域）」张力
 * 由本迁移落定。
 *
 * 边界：只建决策记录表，不建计划/配置历史版本表（PlanRevision/
 * configuration_revisions 均属 PRD 明确不建设范围，设计 11 §3/§5）；
 * P03-2 决策命令只插入已决定（approved/rejected）行，pending/superseded
 * 为设计完整枚举先冻结（与 v1 projects/v6 features 同一先例），不提前实现
 * pending→decided 两段流或 superseded 改写原语。
 *
 * 约束先例（与 v1/v4/v6 同一表示）：
 * - 同项目复合外键 approvals(project_id,subject_id) → features(project_id,id)
 *  ——subject_type='feature_plan' 时 subject_id 即 Feature 稳定 ID，跨项目
 *   主体在 DDL 级被拒绝；subject_type 枚举 CHECK 先冻结仅 'feature_plan'，
 *   后续审批对象类型随对应功能扩展迁移；
 * - 状态枚举 CHECK（pending/approved/rejected/superseded）与已决定形态 CHECK
 *   （approved/rejected 必须携带 decision_actor 与 decided_at；pending 不得
 *   携带）——「不把拒绝显示为已批准」在行级即有形态约束；
 * - UNIQUE(project_id,subject_type,subject_id,subject_digest)：同一主体同一
 *   摘要至多一条决策（两个竞争决定最多一个生效的 DDL 兜底；命令层以
 *   Feature 聚合 CAS 先行裁决）；CAS 纪律经 revision ≥1 与命令层条件 UPDATE
 *   保证（本版本决策行为 insert-only，无更新原语）；
 * - 摘要 64 位小写 hex CHECK（与 features.plan_digest 同一形态）。
 */
const MIGRATION_007_SQL = `
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  subject_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decision_actor TEXT,
  reason TEXT,
  decided_at INTEGER,
  CONSTRAINT approvals_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT approvals_subject_type_enum_check CHECK (subject_type = 'feature_plan'),
  CONSTRAINT approvals_subject_digest_sha256_check CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT approvals_status_enum_check CHECK (status IN ('pending', 'approved', 'rejected', 'superseded')),
  CONSTRAINT approvals_decision_actor_not_empty_check CHECK (decision_actor IS NULL OR length(decision_actor) > 0),
  CONSTRAINT approvals_decided_shape_check CHECK (
    (status IN ('approved', 'rejected') AND decision_actor IS NOT NULL AND decided_at IS NOT NULL)
    OR (status = 'pending' AND decision_actor IS NULL AND decided_at IS NULL)
    OR status = 'superseded'
  ),
  CONSTRAINT approvals_decided_at_non_negative_check CHECK (decided_at IS NULL OR decided_at >= 0),
  CONSTRAINT approvals_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT approvals_feature_same_project_fk FOREIGN KEY (project_id, subject_id) REFERENCES features (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX approvals_subject_decision_unique ON approvals (project_id, subject_type, subject_id, subject_digest);
CREATE INDEX approvals_project_subject_index ON approvals (project_id, subject_id);
`;

/**
 * 第八个迁移（P03-2 / F-003）：approvals 决策记录绑定适用检查政策身份。
 *
 * 契约依据：docs/phases/p03/p03-2-plan-approval-verification-contract.md（本 Feature 契约
 * 文档）与 p03-plan-approval PRD 验收标准 2（需求或检查政策改动后不能用旧
 * 批准执行）；core-design/11 §7（approvals 只批准具体版本，主体摘要变更使旧
 * 批准失效）。v7 冻结时「检查政策身份未入摘要」由本迁移以**显式绑定核验值**
 * 落定（planDigest 计算不变，与 P03-1 摘要契约兼容）。
 *
 * 变更：
 * - approvals 新增 check_policy_digest 列（可空；64 位小写 hex CHECK）。v8 起
 *   决策命令恒写入当前适用检查政策内容摘要（由命令用例在同一写事务内从
 *   全局+项目当前配置合并计算）；v7 遗留行升级为 NULL——不等于任何当前
 *   身份，有效批准核验 fail-closed（需重新批准当前身份）；
 * - 唯一索引重建为 (project_id, subject_type, subject_id, subject_digest,
 *   check_policy_digest)：决策身份 = 计划摘要 + 检查政策摘要复合——检查政策
 *   变化后同一 planDigest 可重新批准当前身份（新行），旧行作为历史证据保留；
 *   SQLite 唯一索引中 NULL 互不相等，v7 遗留行不与新决策冲突。
 *
 * 边界：不建配置/计划历史版本表；不重建 approvals 表（既有行原样保留，
 * 只增列与重建索引）。
 */
const MIGRATION_008_SQL = `
ALTER TABLE approvals ADD COLUMN check_policy_digest TEXT CONSTRAINT approvals_check_policy_digest_sha256_check CHECK (check_policy_digest IS NULL OR (length(check_policy_digest) = 64 AND check_policy_digest NOT GLOB '*[^0-9a-f]*'));

DROP INDEX approvals_subject_decision_unique;
CREATE UNIQUE INDEX approvals_subject_decision_unique ON approvals (project_id, subject_type, subject_id, subject_digest, check_policy_digest);
`;

/**
 * 第九个迁移（P03-3 / F-002）：单 Feature 执行域三表 execution_batches/runs/
 * batch_budget_revisions（+不可变内容校验触发器）。
 *
 * 契约依据：core-design/11 §5（表字段与约束）、§10（条件唯一/不可变内容校验须有
 * 失败用例/常用索引/ON DELETE RESTRICT）与 02 §3/§8（Run/Batch 状态机：活动集 =
 * queued/running/pausing/paused/cancelling/interrupted，终态 = succeeded/failed/
 * cancelled）；docs/phases/p03/p03-3-execution-schema-contract.md（本 Feature 契约文档，含
 * 相对设计 11 的登记偏离）。
 *
 * 边界（仅建立本项必需持久数据）：不建完整 attempts/workspace_leases/sessions/
 * chat_turns/recording_manifests/通知表（随 P03-4+ 对应功能迁移），不建计划/配置
 * 业务版本表（设计 11 §3/§5 明确不建设）；state_events 不加 run_id/task_id/
 * attempt_id 列（随其关联表同迁移加入）。
 *
 * 约束先例（与 v1/v4/v6 同一表示）：
 * - 同项目/同归属复合外键：execution_batches(project_id,phase_id,feature_id) →
 *   features(project_id,phase_id,id)（跨项目引用拒绝且 batch 的 phase_id 必须是
 *   其 Feature 的真实 Phase，直接 SQL 伪造归属被拒）；runs(project_id,batch_id) →
 *   execution_batches(project_id,id)、runs(project_id,feature_id) →
 *   features(project_id,id)、runs(batch_id,feature_id) →
 *   execution_batches(id,feature_id)（Run 必须落在父 Batch 的单 Feature 范围内）；
 *   batch_budget_revisions(project_id,batch_id) → execution_batches(project_id,id)；
 *   全部 ON DELETE RESTRICT；
 * - 单 Feature 不可变范围：Batch 以 feature_id（NOT NULL）+ scope_snapshot 保存恰
 *   一个 Feature 的范围，CHECK 强制 scope_snapshot.featureIds 为恰含一个成员的 JSON
 *   数组；config_snapshot/input_snapshot 为 JSON 对象（完整结构校验在端口，DDL 为
 *   合法性底线）；
 * - 有限初始预算与累计计数：budget_snapshot（JSON 对象，形态由 ports/
 *   execution-budget 的 schemaVersion=1 契约校验）+ budget_revision(≥1) +
 *   deadline_at(≥1 绝对 UTC 毫秒)；runs_created/attempts_created/runtime_starts/
 *   no_progress_runs 非负（负计数在 DDL 级拒绝）；Run 上限 max_attempts_per_run/
 *   run_time_limit_ms 存于 Run 行（派发时冻结；精确范围归 ports 契约，DDL 只保正
 *   底线，避免把待确认的实施范围值冻结进不可变迁移）；
 * - 条件唯一（设计 11 §10）：同 Phase 有效活动 Batch 唯一、同 Feature 有效活动 Run
 *   唯一（部分唯一索引；活动集含 paused/interrupted——暂停与归属待核对不是可绕过的
 *   终态）；派发身份 UNIQUE(batch_id,work_key,dispatch_ordinal)；修订身份
 *   UNIQUE(batch_id,version)；
 * - 不可变内容（触发器 + 失败用例）：Batch 身份/范围/配置快照、Run 身份/输入快照/
 *   派发身份/Run 上限与时间依据（started_at 设定后不可改）UPDATE 拒绝；
 *   batch_budget_revisions 为初始与历史预算快照证据行，UPDATE/DELETE 一律拒绝
 *   ——当前预算在 Batch 行上正常演进时不覆盖任何历史版本。
 */
const MIGRATION_009_SQL = `
CREATE TABLE execution_batches (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  scope_snapshot TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  budget_revision INTEGER NOT NULL DEFAULT 1,
  budget_snapshot TEXT NOT NULL,
  runs_created INTEGER NOT NULL DEFAULT 0,
  attempts_created INTEGER NOT NULL DEFAULT 0,
  runtime_starts INTEGER NOT NULL DEFAULT 0,
  no_progress_runs INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER NOT NULL,
  reason TEXT,
  CONSTRAINT execution_batches_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT execution_batches_status_enum_check CHECK (status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted')),
  CONSTRAINT execution_batches_scope_snapshot_json_check CHECK (json_valid(scope_snapshot) AND json_type(scope_snapshot) = 'object'),
  CONSTRAINT execution_batches_scope_single_feature_check CHECK (json_type(scope_snapshot, '$.featureIds') IS 'array' AND json_array_length(scope_snapshot, '$.featureIds') = 1),
  CONSTRAINT execution_batches_config_snapshot_json_check CHECK (json_valid(config_snapshot) AND json_type(config_snapshot) = 'object'),
  CONSTRAINT execution_batches_budget_revision_positive_check CHECK (budget_revision >= 1),
  CONSTRAINT execution_batches_budget_snapshot_json_check CHECK (json_valid(budget_snapshot) AND json_type(budget_snapshot) = 'object'),
  CONSTRAINT execution_batches_runs_created_non_negative_check CHECK (runs_created >= 0),
  CONSTRAINT execution_batches_attempts_created_non_negative_check CHECK (attempts_created >= 0),
  CONSTRAINT execution_batches_runtime_starts_non_negative_check CHECK (runtime_starts >= 0),
  CONSTRAINT execution_batches_no_progress_runs_non_negative_check CHECK (no_progress_runs >= 0),
  CONSTRAINT execution_batches_deadline_at_positive_check CHECK (deadline_at >= 1),
  CONSTRAINT execution_batches_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_phase_fk FOREIGN KEY (phase_id) REFERENCES phases (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_feature_phase_same_project_fk FOREIGN KEY (project_id, phase_id, feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX execution_batches_project_id_id_unique ON execution_batches (project_id, id);
CREATE UNIQUE INDEX execution_batches_id_feature_id_unique ON execution_batches (id, feature_id);
CREATE UNIQUE INDEX execution_batches_active_phase_unique ON execution_batches (phase_id) WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted');

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  input_snapshot TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  scope_digest TEXT NOT NULL,
  work_key TEXT NOT NULL,
  dispatch_ordinal INTEGER NOT NULL DEFAULT 1,
  max_attempts_per_run INTEGER NOT NULL,
  run_time_limit_ms INTEGER NOT NULL,
  attempts_created INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  CONSTRAINT runs_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT runs_purpose_not_empty_check CHECK (length(purpose) > 0),
  CONSTRAINT runs_input_snapshot_json_check CHECK (json_valid(input_snapshot) AND json_type(input_snapshot) = 'object'),
  CONSTRAINT runs_config_snapshot_json_check CHECK (json_valid(config_snapshot) AND json_type(config_snapshot) = 'object'),
  CONSTRAINT runs_status_enum_check CHECK (status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted')),
  CONSTRAINT runs_scope_digest_sha256_check CHECK (length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT runs_work_key_not_empty_check CHECK (length(work_key) > 0),
  CONSTRAINT runs_dispatch_ordinal_positive_check CHECK (dispatch_ordinal >= 1),
  CONSTRAINT runs_max_attempts_per_run_positive_check CHECK (max_attempts_per_run >= 1),
  CONSTRAINT runs_run_time_limit_ms_positive_check CHECK (run_time_limit_ms >= 1),
  CONSTRAINT runs_attempts_created_non_negative_check CHECK (attempts_created >= 0),
  CONSTRAINT runs_started_at_non_negative_check CHECK (started_at IS NULL OR started_at >= 0),
  CONSTRAINT runs_ended_at_non_negative_check CHECK (ended_at IS NULL OR ended_at >= 0),
  CONSTRAINT runs_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_fk FOREIGN KEY (batch_id) REFERENCES execution_batches (id) ON DELETE RESTRICT,
  CONSTRAINT runs_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_same_project_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT runs_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_feature_same_scope_fk FOREIGN KEY (batch_id, feature_id) REFERENCES execution_batches (id, feature_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX runs_dispatch_identity_unique ON runs (batch_id, work_key, dispatch_ordinal);
CREATE UNIQUE INDEX runs_active_feature_unique ON runs (feature_id) WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted');
CREATE INDEX runs_batch_id_status_index ON runs (batch_id, status);

CREATE TABLE batch_budget_revisions (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  budget_snapshot TEXT NOT NULL,
  deadline_at INTEGER NOT NULL,
  approved_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  CONSTRAINT batch_budget_revisions_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT batch_budget_revisions_version_positive_check CHECK (version >= 1),
  CONSTRAINT batch_budget_revisions_budget_snapshot_json_check CHECK (json_valid(budget_snapshot) AND json_type(budget_snapshot) = 'object'),
  CONSTRAINT batch_budget_revisions_deadline_at_positive_check CHECK (deadline_at >= 1),
  CONSTRAINT batch_budget_revisions_approved_by_not_empty_check CHECK (length(approved_by) > 0),
  CONSTRAINT batch_budget_revisions_reason_not_empty_check CHECK (length(reason) > 0),
  CONSTRAINT batch_budget_revisions_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT batch_budget_revisions_batch_fk FOREIGN KEY (batch_id) REFERENCES execution_batches (id) ON DELETE RESTRICT,
  CONSTRAINT batch_budget_revisions_batch_same_project_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX batch_budget_revisions_batch_version_unique ON batch_budget_revisions (batch_id, version);

CREATE UNIQUE INDEX features_project_phase_id_id_unique ON features (project_id, phase_id, id);

CREATE TRIGGER execution_batches_immutable_columns_update BEFORE UPDATE ON execution_batches
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.phase_id IS NOT OLD.phase_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.scope_snapshot IS NOT OLD.scope_snapshot OR NEW.config_snapshot IS NOT OLD.config_snapshot
BEGIN
  SELECT RAISE(ABORT, 'execution_batches immutable scope, config and identity columns cannot be updated');
END;

CREATE TRIGGER runs_immutable_columns_update BEFORE UPDATE ON runs
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.batch_id IS NOT OLD.batch_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.purpose IS NOT OLD.purpose OR NEW.input_snapshot IS NOT OLD.input_snapshot
  OR NEW.config_snapshot IS NOT OLD.config_snapshot OR NEW.scope_digest IS NOT OLD.scope_digest
  OR NEW.work_key IS NOT OLD.work_key OR NEW.dispatch_ordinal IS NOT OLD.dispatch_ordinal
  OR NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
BEGIN
  SELECT RAISE(ABORT, 'runs immutable input, dispatch identity and time basis columns cannot be updated');
END;

CREATE TRIGGER batch_budget_revisions_immutable_update BEFORE UPDATE ON batch_budget_revisions
BEGIN
  SELECT RAISE(ABORT, 'batch_budget_revisions rows are immutable snapshots');
END;

CREATE TRIGGER batch_budget_revisions_immutable_delete BEFORE DELETE ON batch_budget_revisions
BEGIN
  SELECT RAISE(ABORT, 'batch_budget_revisions rows are immutable snapshots');
END;
`;

/** v10: preserve operation_id publicly, constrain its typed target with real FKs. */
const MIGRATION_010_SQL = `
CREATE UNIQUE INDEX runs_receipt_identity_unique ON runs (project_id, batch_id, id);

CREATE TABLE command_receipts_v10 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  project_id TEXT,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  operation_id TEXT,
  receipt_version INTEGER NOT NULL DEFAULT 5,
  baseline_operation_id TEXT GENERATED ALWAYS AS (CASE WHEN receipt_version = 5 THEN operation_id END) STORED,
  batch_id TEXT,
  run_id TEXT,
  result_json TEXT,
  result_ref TEXT,
  error_code TEXT,
  error_message TEXT,
  error_details TEXT,
  issued_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  CONSTRAINT command_receipts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_operation_fk FOREIGN KEY (baseline_operation_id) REFERENCES baseline_operations (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_baseline_same_project_fk FOREIGN KEY (project_id, baseline_operation_id) REFERENCES baseline_operations (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_work_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_work_run_fk FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_scope_check CHECK ((scope_kind = 'project' AND project_id IS NOT NULL) OR (scope_kind IN ('registration','global') AND project_id IS NULL)),
  CONSTRAINT command_receipts_status_check CHECK (status IN ('completed','rejected','accepted')),
  CONSTRAINT command_receipts_completed_check CHECK (status <> 'completed' OR (result_json IS NOT NULL AND result_ref IS NOT NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_rejected_check CHECK (status <> 'rejected' OR (error_code IS NOT NULL AND result_json IS NULL)),
  CONSTRAINT command_receipts_accepted_check CHECK (status <> 'accepted' OR (operation_id IS NOT NULL AND result_json IS NULL AND result_ref IS NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_association_check CHECK (
    (receipt_version = 5 AND batch_id IS NULL AND run_id IS NULL) OR
    (receipt_version = 6 AND operation = 'execution.start' AND status = 'accepted' AND scope_kind = 'project'
      AND batch_id IS NOT NULL AND run_id IS NOT NULL AND operation_id = batch_id
      AND error_message IS NULL AND error_details IS NULL)
  ),
  CONSTRAINT command_receipts_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*')
);

INSERT INTO command_receipts_v10 (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, operation_id, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at)
SELECT id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, operation_id, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at FROM command_receipts;

DROP TABLE command_receipts;
ALTER TABLE command_receipts_v10 RENAME TO command_receipts;
CREATE UNIQUE INDEX command_receipts_principal_command_unique ON command_receipts (principal_id, command_id);
CREATE UNIQUE INDEX command_receipts_result_ref_unique ON command_receipts (result_ref);
CREATE UNIQUE INDEX command_receipts_operation_id_unique ON command_receipts (operation_id);
CREATE INDEX command_receipts_principal_project_index ON command_receipts (principal_id, project_id);
`;

/**
 * v11: P03-3 / F-006 Task 尝试计数列与预占账本表。
 *
 * - tasks 追加执行域累计计数列（设计 11 §3.1 tasks.attempt_counter /
 *   code_attempts_used；总尝试与代码尝试分开）：非负且 code ≤ total 的列级
 *   CHECK 底线（ALTER TABLE ADD COLUMN 的内联 CHECK；不具名——具名约束无法
 *   经 ADD COLUMN 声明，精确范围校验属 ports 契约）；既有行默认 0；
 * - 新建 task_attempt_reservations 预占账本表：受信 Core 分类定值
 *   classified_by='core'（DDL 拒绝任何其他主体，客户端/模型不能自报）、
 *   classification ∈ {code,infrastructure}、幂等身份 UNIQUE(project_id,
 *   task_id,attempt_key)（同身份重放去重、跨 Run 复用冲突）、同项目复合外键
 *   链（execution_batches(project_id,id) / runs(project_id,batch_id,id) /
 *   tasks(project_id,id)，全部 ON DELETE RESTRICT）；
 * - 本迁移不建完整 attempts 表（UNIQUE(task_id,number)、owner/lease/进程字段
 *   属 P03-4 真实 Attempt 生命周期），也不建 workspace_leases/sessions/通知表；
 *   state_events 不加 attempt 关联列（随 attempts 表同迁移加入）。
 */
const MIGRATION_011_SQL = `
ALTER TABLE tasks ADD COLUMN attempt_counter INTEGER NOT NULL DEFAULT 0 CHECK (attempt_counter >= 0);
ALTER TABLE tasks ADD COLUMN code_attempts_used INTEGER NOT NULL DEFAULT 0 CHECK (code_attempts_used >= 0 AND code_attempts_used <= attempt_counter);

CREATE TABLE task_attempt_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  classification TEXT NOT NULL,
  classified_by TEXT NOT NULL,
  reason TEXT,
  CONSTRAINT task_attempt_reservations_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT task_attempt_reservations_attempt_key_not_empty_check CHECK (length(attempt_key) > 0),
  CONSTRAINT task_attempt_reservations_classification_enum_check CHECK (classification IN ('code', 'infrastructure')),
  CONSTRAINT task_attempt_reservations_classified_by_core_check CHECK (classified_by = 'core'),
  CONSTRAINT task_attempt_reservations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT task_attempt_reservations_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_attempt_reservations_run_fk FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_attempt_reservations_task_fk FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX task_attempt_reservations_task_attempt_key_unique ON task_attempt_reservations (project_id, task_id, attempt_key);
CREATE INDEX task_attempt_reservations_run_id_index ON task_attempt_reservations (run_id);
`;

/**
 * v12: P03-3 / F-007 Runtime 启动额度预占账本表。
 *
 * - 新建 runtime_start_reservations 预占账本表：SDK 启动前原子预占
 *   runtime_starts（设计 04 §6.1「SDK启动前预占runtimeStart额度，启动失败可
 *   保守计数，不盲目退还」）；幂等启动身份 UNIQUE(project_id,start_key)（同身份
 *   重放去重只计一次、跨 Run 复用同身份被 DDL 拒绝——启动身份属于其获准 Run），
 *   同项目复合外键链（execution_batches(project_id,id) / runs(project_id,batch_id,id)，
 *   全部 ON DELETE RESTRICT）；
 * - 账本行只是预占证据：不含 token/cost 用量列、不含 sdk_started/outcome/进程
 *   列（不伪造实际用量或真实 SDK 已启动事实；Runner/停止管理/会话记录属后续
 *   任务），启动失败保守保留计数——无任何退额列或退额原语承载；
 * - 本迁移不建 sessions/recording_manifests 等会话记录表（P03-4），不建
 *   workspace_leases/通知表，state_events 不加 runtime 启动事件类型（派发事件
 *   execution.run.dispatched 语义仍为派发而非已启动）。
 */
const MIGRATION_012_SQL = `
CREATE TABLE runtime_start_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  start_key TEXT NOT NULL,
  CONSTRAINT runtime_start_reservations_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT runtime_start_reservations_start_key_not_empty_check CHECK (length(start_key) > 0),
  CONSTRAINT runtime_start_reservations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT runtime_start_reservations_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT runtime_start_reservations_run_fk FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX runtime_start_reservations_project_start_key_unique ON runtime_start_reservations (project_id, start_key);
CREATE INDEX runtime_start_reservations_run_id_index ON runtime_start_reservations (run_id);
`;

/**
 * v13: P03-3 / F-008 Run 结果结算账本与时间依据保护。
 *
 * - 新建 run_outcome_settlements 结算账本表：受信 Core 内部结算入口一次性
 *   记录 Run 结果与 Batch 无进展计数（设计 04 §6.1「记录结果 不退还 Run 次数」
 *   「连续无进展次数仅在有效 Task 通过、批准的新产物或其他预定义领域进展时
 *   重置，不能靠模型报告成功重置」）；幂等结算身份 UNIQUE(project_id,result_key)
 *   （同 resultKey 重放去重不重复调账、跨 Run 复用同身份被 DDL 拒绝——结算身份
 *   属于其 Run），生效进展证据部分唯一索引（同 (project_id,progress_task_id)
 *   的 new_valid_task_passed 证据至多一条——重放旧成功证据不得再次重置计数），
 *   同项目复合外键链（execution_batches(project_id,id) / runs(project_id,batch_id,id) /
 *   tasks(project_id,id) 进展证据归属，全部 ON DELETE RESTRICT）；
 * - 结算行是不可变证据行（UPDATE/DELETE 一律拒绝，与 batch_budget_revisions 同
 *   风格）：outcome 仅终态（succeeded/failed/cancelled），progress_type 冻结为
 *   none/new_valid_task_passed 两枚举（运行成功文本、SDK 正常结束、心跳、日志、
 *   换模型都不是进展类型——不进入 DDL 枚举，输入面即拒绝）；无 token/cost
 *   用量列（用量结算属后续任务，不伪造）；
 * - runs.ended_at 结算后不可重写触发器：时间依据（started_at 已由 v9 保护）在
 *   重开、暂停及后续 Run 中保持不变，终态不得倒写；首次设定（NULL→值）仍允许；
 * - 本迁移不建 Verifier/check_results 表（结算入口不代替后续 Verifier）、不建
 *   暂停/取消/恢复流程表，state_events 不加结算事件类型（查询面属 F-010）。
 */
const MIGRATION_013_SQL = `
ALTER TABLE tasks ADD COLUMN first_passed_at INTEGER
  CONSTRAINT tasks_first_passed_at_positive_check CHECK (first_passed_at IS NULL OR first_passed_at >= 1);

-- Existing passes are historical facts, not progress produced by a later Run.
UPDATE tasks SET first_passed_at = updated_at WHERE status = 'passed';

CREATE TRIGGER tasks_first_passed_at_insert AFTER INSERT ON tasks
WHEN NEW.status = 'passed' AND NEW.first_passed_at IS NULL
BEGIN
  UPDATE tasks SET first_passed_at = NEW.updated_at WHERE id = NEW.id;
END;

CREATE TRIGGER tasks_first_passed_at_record AFTER UPDATE OF status ON tasks
WHEN OLD.status <> 'passed' AND NEW.status = 'passed' AND OLD.first_passed_at IS NULL
BEGIN
  UPDATE tasks SET first_passed_at = NEW.updated_at WHERE id = NEW.id;
END;

CREATE TRIGGER tasks_first_passed_at_immutable BEFORE UPDATE ON tasks
WHEN OLD.first_passed_at IS NOT NULL AND NEW.first_passed_at IS NOT OLD.first_passed_at
BEGIN
  SELECT RAISE(ABORT, 'task first_passed_at is immutable');
END;

CREATE TABLE run_outcome_settlements (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  result_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  progress_type TEXT NOT NULL,
  progress_task_id TEXT,
  run_ended_at INTEGER NOT NULL,
  no_progress_runs_after INTEGER NOT NULL,
  reason TEXT,
  CONSTRAINT run_outcome_settlements_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT run_outcome_settlements_result_key_not_empty_check CHECK (length(result_key) > 0),
  CONSTRAINT run_outcome_settlements_outcome_terminal_check CHECK (outcome IN ('succeeded', 'failed', 'cancelled')),
  CONSTRAINT run_outcome_settlements_progress_type_enum_check CHECK (progress_type IN ('none', 'new_valid_task_passed')),
  CONSTRAINT run_outcome_settlements_progress_shape_check CHECK (
    (progress_type = 'none' AND progress_task_id IS NULL)
    OR (progress_type = 'new_valid_task_passed' AND progress_task_id IS NOT NULL AND length(progress_task_id) > 0)
  ),
  CONSTRAINT run_outcome_settlements_run_ended_at_positive_check CHECK (run_ended_at >= 1),
  CONSTRAINT run_outcome_settlements_no_progress_after_non_negative_check CHECK (no_progress_runs_after >= 0),
  CONSTRAINT run_outcome_settlements_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT run_outcome_settlements_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT run_outcome_settlements_run_fk FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id) ON DELETE RESTRICT,
  CONSTRAINT run_outcome_settlements_progress_task_fk FOREIGN KEY (project_id, progress_task_id) REFERENCES tasks (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX run_outcome_settlements_project_result_key_unique ON run_outcome_settlements (project_id, result_key);
CREATE UNIQUE INDEX run_outcome_settlements_progress_evidence_unique ON run_outcome_settlements (project_id, progress_task_id) WHERE progress_type = 'new_valid_task_passed';
CREATE UNIQUE INDEX run_outcome_settlements_run_id_unique ON run_outcome_settlements (run_id);

CREATE TRIGGER run_outcome_settlements_immutable_update BEFORE UPDATE ON run_outcome_settlements
BEGIN
  SELECT RAISE(ABORT, 'run outcome settlement rows are immutable evidence');
END;

CREATE TRIGGER run_outcome_settlements_immutable_delete BEFORE DELETE ON run_outcome_settlements
BEGIN
  SELECT RAISE(ABORT, 'run outcome settlement rows are immutable evidence');
END;

CREATE TRIGGER runs_ended_at_immutable_update BEFORE UPDATE ON runs
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at
BEGIN
  SELECT RAISE(ABORT, 'runs ended_at cannot be rewritten after settlement');
END;
`;

const MIGRATION_014_SQL = `
CREATE UNIQUE INDEX runs_feature_id_id_unique ON runs (feature_id, id);
CREATE UNIQUE INDEX artifacts_project_id_id_unique ON artifacts (project_id, id);
ALTER TABLE tasks ADD COLUMN execution_version INTEGER NOT NULL DEFAULT 0
  CONSTRAINT tasks_execution_version_non_negative_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 0);

CREATE TABLE attempts (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  execution_version INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'preparing',
  execution_stage TEXT NOT NULL DEFAULT 'preflight',
  input_snapshot TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  input_ref TEXT NOT NULL,
  session_id TEXT,
  invocation_id TEXT,
  code_ref TEXT,
  error_kind TEXT,
  diagnostic_ref TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  duration_ms INTEGER,
  exit_code INTEGER,
  usage_summary TEXT,
  CONSTRAINT attempts_revision_check CHECK (revision >= 1),
  CONSTRAINT attempts_number_check CHECK (typeof(number) = 'integer' AND number >= 1),
  CONSTRAINT attempts_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT attempts_owner_check CHECK (length(owner_id) > 0 AND length(host_instance_id) > 0),
  CONSTRAINT attempts_lease_check CHECK (typeof(lease_until) = 'integer' AND lease_until >= 0),
  CONSTRAINT attempts_status_check CHECK (status IN ('preparing', 'executing', 'verifying', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  CONSTRAINT attempts_stage_check CHECK (execution_stage IN ('preflight', 'runtime', 'verification', 'commit', 'cleanup')),
  CONSTRAINT attempts_snapshot_check CHECK (CASE WHEN json_valid(input_snapshot) THEN
    json_type(input_snapshot) = 'object' AND json_type(input_snapshot, '$.schemaVersion') IS 'integer'
    AND json_extract(input_snapshot, '$.schemaVersion') = 1
    AND json_extract(input_snapshot, '$.projectId') IS project_id
    AND json_extract(input_snapshot, '$.featureId') IS feature_id
    AND json_extract(input_snapshot, '$.taskId') IS task_id
    AND json_extract(input_snapshot, '$.digests.snapshotDigest') IS input_digest
    AND json_extract(input_snapshot, '$.group.snapshot.artifactId') IS input_ref
    ELSE 0 END),
  CONSTRAINT attempts_digest_check CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT attempts_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT attempts_exit_check CHECK (exit_code IS NULL OR typeof(exit_code) = 'integer'),
  CONSTRAINT attempts_times_check CHECK ((started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (started_at IS NULL OR ended_at IS NULL OR ended_at >= started_at)),
  CONSTRAINT attempts_usage_check CHECK (usage_summary IS NULL OR CASE WHEN json_valid(usage_summary) THEN
    json_type(usage_summary) = 'object' AND json_type(usage_summary, '$.schemaVersion') IS 'integer'
    AND json_extract(usage_summary, '$.schemaVersion') = 1 ELSE 0 END),
  CONSTRAINT attempts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT attempts_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_input_fk FOREIGN KEY (project_id, input_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_code_fk FOREIGN KEY (project_id, code_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_diagnostic_fk FOREIGN KEY (project_id, diagnostic_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX attempts_project_id_id_unique ON attempts (project_id, id);
CREATE UNIQUE INDEX attempts_task_number_unique ON attempts (task_id, number);
CREATE UNIQUE INDEX attempts_active_task_unique ON attempts (task_id) WHERE status IN ('preparing', 'executing', 'verifying');
CREATE UNIQUE INDEX attempts_session_unique ON attempts (session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX attempts_invocation_unique ON attempts (invocation_id) WHERE invocation_id IS NOT NULL;
CREATE INDEX attempts_run_id_index ON attempts (run_id);

CREATE TRIGGER attempts_group_artifacts_check BEFORE INSERT ON attempts
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.group') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
) OR EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.requiredInputs') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND json_extract(ref.value, '$.projectId') = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
)
BEGIN SELECT RAISE(ABORT, 'attempt input artifact identity mismatch'); END;

CREATE TRIGGER attempts_input_immutable BEFORE UPDATE ON attempts
WHEN NEW.input_snapshot IS NOT OLD.input_snapshot OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.input_ref IS NOT OLD.input_ref OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.number IS NOT OLD.number
  OR NEW.id IS NOT OLD.id OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.host_instance_id IS NOT OLD.host_instance_id OR NEW.execution_version IS NOT OLD.execution_version
  OR (OLD.session_id IS NOT NULL AND NEW.session_id IS NOT OLD.session_id)
  OR (OLD.invocation_id IS NOT NULL AND NEW.invocation_id IS NOT OLD.invocation_id)
BEGIN SELECT RAISE(ABORT, 'attempt input and business identity are immutable'); END;

CREATE TABLE workspace_leases (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  resource_key TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  execution_version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'held',
  lease_until INTEGER NOT NULL,
  process_identity TEXT,
  CONSTRAINT workspace_leases_revision_check CHECK (revision >= 1),
  CONSTRAINT workspace_leases_resource_check CHECK (length(resource_key) > 0 AND resource_kind IN ('global', 'project', 'workspace')),
  CONSTRAINT workspace_leases_owner_check CHECK (owner_kind = 'attempt' AND length(host_instance_id) > 0),
  CONSTRAINT workspace_leases_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT workspace_leases_state_check CHECK (state IN ('held', 'quarantined')),
  CONSTRAINT workspace_leases_lease_check CHECK (typeof(lease_until) = 'integer' AND lease_until >= 0),
  CONSTRAINT workspace_leases_process_check CHECK (process_identity IS NULL OR (json_valid(process_identity) AND json_type(process_identity) = 'object')),
  CONSTRAINT workspace_leases_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT workspace_leases_attempt_fk FOREIGN KEY (project_id, owner_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX workspace_leases_resource_key_unique ON workspace_leases (resource_key);
CREATE INDEX workspace_leases_owner_id_index ON workspace_leases (owner_id);
`;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const MIGRATION_015_SQL = `
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'coding'
  CONSTRAINT tasks_kind_check CHECK (kind IN ('coding', 'planning'));
ALTER TABLE tasks ADD COLUMN manual_block INTEGER NOT NULL DEFAULT 0
  CONSTRAINT tasks_manual_block_check CHECK (typeof(manual_block) = 'integer' AND manual_block IN (0, 1));
`;

const MIGRATION_016_SQL = `
CREATE TABLE task_claim_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  receipt TEXT NOT NULL,
  CONSTRAINT task_claim_receipts_id_check CHECK (length(id) > 0),
  CONSTRAINT task_claim_receipts_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT task_claim_receipts_json_check CHECK (CASE WHEN json_valid(receipt) THEN
    json_type(receipt) = 'object' AND json_extract(receipt, '$.schemaVersion') IS 1
    AND json_extract(receipt, '$.claimKey') IS id
    AND json_extract(receipt, '$.attempt.id') IS attempt_id
    AND json_extract(receipt, '$.attempt.projectId') IS project_id ELSE 0 END),
  CONSTRAINT task_claim_receipts_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX task_claim_receipts_attempt_unique ON task_claim_receipts (attempt_id);
CREATE TRIGGER task_claim_receipts_immutable_update BEFORE UPDATE ON task_claim_receipts
BEGIN SELECT RAISE(ABORT, 'task claim receipts are immutable'); END;
CREATE TRIGGER task_claim_receipts_immutable_delete BEFORE DELETE ON task_claim_receipts
BEGIN SELECT RAISE(ABORT, 'task claim receipts are immutable'); END;
`;

const MIGRATION_017_SQL = `
CREATE TABLE attempt_notifications (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  receipt TEXT NOT NULL,
  CONSTRAINT attempt_notifications_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT attempt_notifications_receipt_check CHECK (length(receipt) <= 8192 AND json_valid(receipt) AND json_type(receipt) = 'object'),
  FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX attempt_notifications_identity_unique ON attempt_notifications (attempt_id, notification_id);
CREATE TRIGGER attempt_notifications_immutable_update BEFORE UPDATE ON attempt_notifications
BEGIN SELECT RAISE(ABORT, 'attempt notifications are immutable'); END;
CREATE TRIGGER attempt_notifications_immutable_delete BEFORE DELETE ON attempt_notifications
BEGIN SELECT RAISE(ABORT, 'attempt notifications are immutable'); END;
CREATE TABLE attempt_notification_diagnostics (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  notification_digest TEXT NOT NULL,
  reason TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  CONSTRAINT attempt_diagnostics_digest_check CHECK (length(notification_digest) = 64 AND notification_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT attempt_diagnostics_reason_check CHECK (reason IN ('stale_execution_identity', 'invalid_transition', 'notification_id_reused')),
  CONSTRAINT attempt_diagnostics_time_check CHECK (occurred_at >= 0),
  FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX attempt_diagnostics_identity_unique ON attempt_notification_diagnostics (attempt_id, notification_digest);
CREATE TRIGGER attempt_diagnostics_bounded BEFORE INSERT ON attempt_notification_diagnostics
WHEN (SELECT count(*) FROM attempt_notification_diagnostics WHERE attempt_id = NEW.attempt_id) >= 32
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER attempt_diagnostics_immutable_update BEFORE UPDATE ON attempt_notification_diagnostics
BEGIN SELECT RAISE(ABORT, 'attempt diagnostics are immutable'); END;
CREATE TRIGGER attempt_diagnostics_immutable_delete BEFORE DELETE ON attempt_notification_diagnostics
BEGIN SELECT RAISE(ABORT, 'attempt diagnostics are immutable'); END;
`;

const MIGRATION_018_SQL = `
ALTER TABLE state_events ADD COLUMN operation_id TEXT;
ALTER TABLE state_events ADD COLUMN run_id TEXT;
ALTER TABLE state_events ADD COLUMN attempt_id TEXT;
ALTER TABLE state_events ADD COLUMN execution_stage TEXT;

CREATE UNIQUE INDEX runs_project_id_id_unique ON runs (project_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS attempts_project_id_id_unique ON attempts (project_id, id);

CREATE TABLE managed_workspaces (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, feature_id TEXT NOT NULL,
  repository_binding_id TEXT NOT NULL, repository_binding_revision INTEGER NOT NULL, repo_identity TEXT NOT NULL,
  canonical_path TEXT NOT NULL, git_common_dir TEXT NOT NULL, branch TEXT NOT NULL, base_commit TEXT NOT NULL,
  head_commit TEXT, code_digest TEXT, status TEXT NOT NULL, preparation_operation_id TEXT NOT NULL,
  owner_id TEXT NOT NULL, host_instance_id TEXT NOT NULL, execution_version INTEGER NOT NULL,
  run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  CONSTRAINT managed_workspaces_revision_check CHECK (revision >= 1),
  CONSTRAINT managed_workspaces_status_check CHECK (status IN ('preparing','ready','retained','quarantined','cleanup_pending','cleaned')),
  CONSTRAINT managed_workspaces_base_commit_check CHECK (length(base_commit) IN (40,64) AND base_commit NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT managed_workspaces_code_digest_check CHECK (code_digest IS NULL OR (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT managed_workspaces_revision_binding_check CHECK (repository_binding_revision >= 1),
  CONSTRAINT managed_workspaces_execution_version_check CHECK (execution_version >= 1),
  CONSTRAINT managed_workspaces_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT managed_workspaces_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT managed_workspaces_binding_same_project_fk FOREIGN KEY (project_id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT managed_workspaces_run_same_project_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT managed_workspaces_attempt_same_project_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX managed_workspaces_project_feature_unique ON managed_workspaces (project_id, feature_id);
CREATE UNIQUE INDEX managed_workspaces_canonical_path_unique ON managed_workspaces (canonical_path);
CREATE UNIQUE INDEX managed_workspaces_project_id_id_unique ON managed_workspaces (project_id, id);
CREATE INDEX managed_workspaces_project_updated_index ON managed_workspaces (project_id, updated_at, id);

CREATE TABLE workspace_operations (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, feature_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  owner_id TEXT NOT NULL, host_instance_id TEXT NOT NULL, execution_version INTEGER NOT NULL,
  kind TEXT NOT NULL, execution_stage TEXT NOT NULL, principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL, request_digest TEXT NOT NULL, input_snapshot TEXT NOT NULL,
  status TEXT NOT NULL, result_json TEXT, receipt_id TEXT NOT NULL, finish_snapshot TEXT,
  CONSTRAINT workspace_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT workspace_operations_kind_check CHECK (kind IN ('prepare','retain','cleanup')),
  CONSTRAINT workspace_operations_stage_check CHECK (execution_stage IN ('preflight','runtime','verification','commit','cleanup')),
  CONSTRAINT workspace_operations_status_check CHECK (status IN ('pending','succeeded','failed','blocked')),
  CONSTRAINT workspace_operations_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT workspace_operations_input_json_check CHECK (json_valid(input_snapshot) AND json_type(input_snapshot) = 'object'),
  CONSTRAINT workspace_operations_result_json_check CHECK (result_json IS NULL OR (json_valid(result_json) AND json_type(result_json) = 'object')),
  CONSTRAINT workspace_operations_finish_json_check CHECK (finish_snapshot IS NULL OR (json_valid(finish_snapshot) AND json_type(finish_snapshot) = 'object')),
  CONSTRAINT workspace_operations_execution_version_check CHECK (execution_version >= 1),
  CONSTRAINT workspace_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_workspace_fk FOREIGN KEY (project_id, workspace_id) REFERENCES managed_workspaces (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_run_same_project_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_attempt_same_project_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_receipt_fk FOREIGN KEY (receipt_id) REFERENCES command_receipts (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX workspace_operations_principal_command_unique ON workspace_operations (principal_id, command_id);
CREATE UNIQUE INDEX workspace_operations_project_id_id_unique ON workspace_operations (project_id, id);
CREATE INDEX workspace_operations_project_created_index ON workspace_operations (project_id, created_at, id);

CREATE TRIGGER managed_workspaces_execution_identity BEFORE INSERT ON managed_workspaces
WHEN NOT EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON t.id = a.task_id
  WHERE a.project_id = NEW.project_id AND a.id = NEW.attempt_id AND a.run_id = NEW.run_id
    AND t.feature_id = NEW.feature_id AND a.owner_id = NEW.owner_id AND a.host_instance_id = NEW.host_instance_id
    AND a.execution_version = NEW.execution_version AND t.execution_version = NEW.execution_version)
BEGIN SELECT RAISE(ABORT, 'managed workspace execution identity mismatch'); END;
CREATE TRIGGER workspace_operations_execution_identity BEFORE INSERT ON workspace_operations
WHEN NOT EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON t.id = a.task_id
  JOIN managed_workspaces w ON w.id = NEW.workspace_id AND w.project_id = NEW.project_id AND w.feature_id = NEW.feature_id
  WHERE a.project_id = NEW.project_id AND a.id = NEW.attempt_id AND a.run_id = NEW.run_id
    AND t.feature_id = NEW.feature_id AND a.owner_id = NEW.owner_id AND a.host_instance_id = NEW.host_instance_id
    AND a.execution_version = NEW.execution_version AND t.execution_version = NEW.execution_version)
BEGIN SELECT RAISE(ABORT, 'workspace operation execution identity mismatch'); END;
CREATE TRIGGER managed_workspaces_immutable_baseline BEFORE UPDATE OF project_id, feature_id, repository_binding_id, repository_binding_revision, repo_identity, canonical_path, git_common_dir, branch, base_commit, preparation_operation_id, run_id, attempt_id, owner_id, host_instance_id, execution_version ON managed_workspaces
BEGIN SELECT RAISE(ABORT, 'managed workspace baseline is immutable'); END;
CREATE TRIGGER workspace_operations_immutable_input BEFORE UPDATE OF project_id, feature_id, workspace_id, run_id, attempt_id, owner_id, host_instance_id, execution_version, kind, execution_stage, principal_id, command_id, request_digest, input_snapshot ON workspace_operations
BEGIN SELECT RAISE(ABORT, 'workspace operation intent is immutable'); END;
CREATE TRIGGER workspace_operations_immutable_result BEFORE UPDATE ON workspace_operations
WHEN OLD.status != 'pending'
BEGIN SELECT RAISE(ABORT, 'workspace operation result is immutable'); END;
`;

/**
 * v19: P03-5 / F-010 人工丢弃 operation kind（workspace_operations 追加
 * 'discard' 枚举值）。SQLite 不能 ALTER CHECK，按既有先例（v5/v10
 * command_receipts 重建）重建子表：新建 workspace_operations_v19（除
 * kind_check 外逐列/约束/外键一致）→ 整表复制 → DROP 旧表（无其他表引用
 * workspace_operations，子表删除不触碰父表 managed_workspaces）→ RENAME →
 * 重建索引与三个不变量触发器。历史行、迁移记录与 checksum 不变；
 * managed_workspaces 不变（丢弃终态复用 'cleaned'：目录确证消失、审计保留）。
 */
const MIGRATION_019_SQL = `
CREATE TABLE workspace_operations_v19 (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, feature_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  owner_id TEXT NOT NULL, host_instance_id TEXT NOT NULL, execution_version INTEGER NOT NULL,
  kind TEXT NOT NULL, execution_stage TEXT NOT NULL, principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL, request_digest TEXT NOT NULL, input_snapshot TEXT NOT NULL,
  status TEXT NOT NULL, result_json TEXT, receipt_id TEXT NOT NULL, finish_snapshot TEXT,
  CONSTRAINT workspace_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT workspace_operations_kind_check CHECK (kind IN ('prepare','retain','cleanup','discard')),
  CONSTRAINT workspace_operations_stage_check CHECK (execution_stage IN ('preflight','runtime','verification','commit','cleanup')),
  CONSTRAINT workspace_operations_status_check CHECK (status IN ('pending','succeeded','failed','blocked')),
  CONSTRAINT workspace_operations_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT workspace_operations_input_json_check CHECK (json_valid(input_snapshot) AND json_type(input_snapshot) = 'object'),
  CONSTRAINT workspace_operations_result_json_check CHECK (result_json IS NULL OR (json_valid(result_json) AND json_type(result_json) = 'object')),
  CONSTRAINT workspace_operations_finish_json_check CHECK (finish_snapshot IS NULL OR (json_valid(finish_snapshot) AND json_type(finish_snapshot) = 'object')),
  CONSTRAINT workspace_operations_execution_version_check CHECK (execution_version >= 1),
  CONSTRAINT workspace_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_workspace_fk FOREIGN KEY (project_id, workspace_id) REFERENCES managed_workspaces (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_run_same_project_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_attempt_same_project_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT workspace_operations_receipt_fk FOREIGN KEY (receipt_id) REFERENCES command_receipts (id) ON DELETE RESTRICT
);
INSERT INTO workspace_operations_v19 (id, created_at, project_id, revision, updated_at, feature_id, workspace_id, run_id, attempt_id, owner_id, host_instance_id, execution_version, kind, execution_stage, principal_id, command_id, request_digest, input_snapshot, status, result_json, receipt_id, finish_snapshot)
SELECT id, created_at, project_id, revision, updated_at, feature_id, workspace_id, run_id, attempt_id, owner_id, host_instance_id, execution_version, kind, execution_stage, principal_id, command_id, request_digest, input_snapshot, status, result_json, receipt_id, finish_snapshot FROM workspace_operations;
DROP TABLE workspace_operations;
ALTER TABLE workspace_operations_v19 RENAME TO workspace_operations;
CREATE UNIQUE INDEX workspace_operations_principal_command_unique ON workspace_operations (principal_id, command_id);
CREATE UNIQUE INDEX workspace_operations_project_id_id_unique ON workspace_operations (project_id, id);
CREATE INDEX workspace_operations_project_created_index ON workspace_operations (project_id, created_at, id);
CREATE TRIGGER workspace_operations_execution_identity BEFORE INSERT ON workspace_operations
WHEN NOT EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON t.id = a.task_id
  JOIN managed_workspaces w ON w.id = NEW.workspace_id AND w.project_id = NEW.project_id AND w.feature_id = NEW.feature_id
  WHERE a.project_id = NEW.project_id AND a.id = NEW.attempt_id AND a.run_id = NEW.run_id
    AND t.feature_id = NEW.feature_id AND a.owner_id = NEW.owner_id AND a.host_instance_id = NEW.host_instance_id
    AND a.execution_version = NEW.execution_version AND t.execution_version = NEW.execution_version)
BEGIN SELECT RAISE(ABORT, 'workspace operation execution identity mismatch'); END;
CREATE TRIGGER workspace_operations_immutable_input BEFORE UPDATE OF project_id, feature_id, workspace_id, run_id, attempt_id, owner_id, host_instance_id, execution_version, kind, execution_stage, principal_id, command_id, request_digest, input_snapshot ON workspace_operations
BEGIN SELECT RAISE(ABORT, 'workspace operation intent is immutable'); END;
CREATE TRIGGER workspace_operations_immutable_result BEFORE UPDATE ON workspace_operations
WHEN OLD.status != 'pending'
BEGIN SELECT RAISE(ABORT, 'workspace operation result is immutable'); END;
`;

const MIGRATION_020_SQL = `
-- v20（P03-6 / F-006）：最小 Work Session 与 Attempt 执行诊断持久关联。
-- 顶层 Work Session 唯一关联同项目 Attempt（attempt_id 部分唯一）；区分启动预占
-- （reserved）/实际已启动（started）/执行已结束（ended）/已停止（stopped）；可读
-- 实际 runtime、适配版本、输入引用（与 Attempt 输入快照一致）、executionStage、
-- 结果/诊断制品引用与最后活动；保存可见记录范围（recording_watermark）与缺口
-- （recording_gaps）最小元数据。不建 ChatTurn/session_messages/SessionRecorder 表组；
-- 正文一律经 ready Artifact 引用；未知指标保持 NULL。复用既有 Artifact/状态事件/
-- JSON 形状约定，不引入配置/计划版本表。
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  attempt_id TEXT, parent_session_id TEXT, kind TEXT NOT NULL, title TEXT,
  purpose TEXT NOT NULL, runtime TEXT NOT NULL, adapter_version TEXT NOT NULL,
  provider_session_id TEXT, status TEXT NOT NULL DEFAULT 'reserved',
  execution_stage TEXT NOT NULL DEFAULT 'preflight', input_ref TEXT NOT NULL, result_ref TEXT,
  last_activity_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, stopped_at INTEGER,
  native_ref TEXT, recording_watermark INTEGER, recording_gaps TEXT,
  CONSTRAINT sessions_revision_check CHECK (revision >= 1),
  CONSTRAINT sessions_kind_check CHECK (kind IN ('work', 'chat')),
  CONSTRAINT sessions_status_check CHECK (status IN ('reserved', 'started', 'ended', 'stopped')),
  CONSTRAINT sessions_stage_check CHECK (execution_stage IN ('preflight', 'runtime', 'verification', 'commit', 'cleanup')),
  CONSTRAINT sessions_descriptor_check CHECK (length(purpose) > 0 AND length(runtime) > 0
    AND length(adapter_version) > 0
    AND (provider_session_id IS NULL OR length(provider_session_id) > 0)
    AND (title IS NULL OR (length(title) BETWEEN 1 AND 200))),
  CONSTRAINT sessions_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(last_activity_at) = 'integer' AND last_activity_at >= 0
    AND (started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (stopped_at IS NULL OR (typeof(stopped_at) = 'integer' AND stopped_at >= 0))),
  CONSTRAINT sessions_native_ref_check CHECK (native_ref IS NULL OR (json_valid(native_ref)
    AND json_type(native_ref) = 'object'
    AND json_type(native_ref, '$.schemaVersion') IS 'integer'
    AND json_extract(native_ref, '$.schemaVersion') = 1
    AND json_type(native_ref, '$.storageKind') = 'text'
    AND length(json_extract(native_ref, '$.storageKind')) > 0
    AND json_type(native_ref, '$.formatVersion') = 'text'
    AND length(json_extract(native_ref, '$.formatVersion')) > 0)),
  CONSTRAINT sessions_watermark_check CHECK (recording_watermark IS NULL
    OR (typeof(recording_watermark) = 'integer' AND recording_watermark >= 0)),
  CONSTRAINT sessions_gaps_check CHECK (recording_gaps IS NULL OR (json_valid(recording_gaps)
    AND json_type(recording_gaps) = 'array' AND length(recording_gaps) <= 8192)),
  -- 形状：chat 不关联 Attempt；顶层 Work Session 必须关联 Attempt；子 Session 属于父会话。
  CONSTRAINT sessions_lifecycle_shape_check CHECK (
    (kind = 'chat' AND attempt_id IS NULL)
    OR (kind = 'work' AND parent_session_id IS NULL AND attempt_id IS NOT NULL)
    OR (kind = 'work' AND parent_session_id IS NOT NULL AND attempt_id IS NULL)),
  -- 生命周期形状：reserved 无时间/结果；started 必有 started_at；ended 可无 started_at
  -- （启动失败）但时间单调；stopped 必有 ended/stopped 且单调；result_ref 仅 ended/stopped。
  CONSTRAINT sessions_status_shape_check CHECK (
    (status = 'reserved' AND started_at IS NULL AND ended_at IS NULL AND stopped_at IS NULL AND result_ref IS NULL)
    OR (status = 'started' AND started_at IS NOT NULL AND ended_at IS NULL AND stopped_at IS NULL AND result_ref IS NULL)
    OR (status = 'ended' AND ended_at IS NOT NULL AND stopped_at IS NULL
        AND (started_at IS NULL OR ended_at >= started_at))
    OR (status = 'stopped' AND ended_at IS NOT NULL AND stopped_at IS NOT NULL
        AND stopped_at >= ended_at AND (started_at IS NULL OR ended_at >= started_at))),
  CONSTRAINT sessions_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT sessions_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_parent_fk FOREIGN KEY (project_id, parent_session_id) REFERENCES sessions (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_input_ref_fk FOREIGN KEY (project_id, input_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_result_ref_fk FOREIGN KEY (project_id, result_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX sessions_project_id_id_unique ON sessions (project_id, id);
-- 顶层 Work Session 唯一：同一 Attempt 至多一条 Session。
CREATE UNIQUE INDEX sessions_attempt_unique ON sessions (attempt_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX sessions_project_kind_activity_index ON sessions (project_id, kind, last_activity_at);
-- Session 输入引用必须与所关联 Attempt 的输入快照引用一致（防止错误 Attempt 关联）。
CREATE TRIGGER sessions_attempt_input_check BEFORE INSERT ON sessions
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM attempts WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id
    AND attempts.input_ref = NEW.input_ref)
BEGIN SELECT RAISE(ABORT, 'sessions attempt input mismatch'); END;
-- 结果/诊断制品引用必须指向同项目 ready Artifact（正文不落入 sessions 表）。
CREATE TRIGGER sessions_result_ref_ready_insert BEFORE INSERT ON sessions
WHEN NEW.result_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts WHERE artifacts.project_id = NEW.project_id AND artifacts.id = NEW.result_ref
    AND artifacts.status = 'ready')
BEGIN SELECT RAISE(ABORT, 'sessions result artifact is not ready'); END;
CREATE TRIGGER sessions_result_ref_ready_update BEFORE UPDATE OF result_ref ON sessions
WHEN NEW.result_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts WHERE artifacts.project_id = NEW.project_id AND artifacts.id = NEW.result_ref
    AND artifacts.status = 'ready')
BEGIN SELECT RAISE(ABORT, 'sessions result artifact is not ready'); END;
-- 身份/运行时/输入列不可变。
CREATE TRIGGER sessions_identity_immutable BEFORE UPDATE ON sessions
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.parent_session_id IS NOT OLD.parent_session_id OR NEW.kind IS NOT OLD.kind
  OR NEW.runtime IS NOT OLD.runtime OR NEW.adapter_version IS NOT OLD.adapter_version
  OR NEW.input_ref IS NOT OLD.input_ref
BEGIN SELECT RAISE(ABORT, 'sessions identity fields are immutable'); END;
-- 已绑定事实只可写一次；记录水位与最后活动只前进不后退。
CREATE TRIGGER sessions_bound_facts_set_once BEFORE UPDATE ON sessions
WHEN (OLD.provider_session_id IS NOT NULL AND NEW.provider_session_id IS NOT OLD.provider_session_id)
  OR (OLD.native_ref IS NOT NULL AND NEW.native_ref IS NOT OLD.native_ref)
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
  OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at)
  OR (OLD.stopped_at IS NOT NULL AND NEW.stopped_at IS NOT OLD.stopped_at)
  OR (OLD.result_ref IS NOT NULL AND NEW.result_ref IS NOT OLD.result_ref)
  OR (OLD.recording_watermark IS NOT NULL
      AND (NEW.recording_watermark IS NULL OR NEW.recording_watermark < OLD.recording_watermark))
  OR NEW.last_activity_at < OLD.last_activity_at
BEGIN SELECT RAISE(ABORT, 'sessions bound facts are set-once or monotonic'); END;
`;

const MIGRATION_031_SQL = `
-- v31 (F-003): allow a new Attempt Session to retain the stopped parent Session.
PRAGMA foreign_keys = OFF;
ALTER TABLE sessions RENAME TO sessions_v30;
DROP INDEX sessions_project_id_id_unique;
DROP INDEX sessions_attempt_unique;
DROP INDEX sessions_project_kind_activity_index;
DROP TRIGGER sessions_attempt_input_check;
DROP TRIGGER sessions_result_ref_ready_insert;
DROP TRIGGER sessions_result_ref_ready_update;
DROP TRIGGER sessions_identity_immutable;
DROP TRIGGER sessions_bound_facts_set_once;
-- v20（P03-6 / F-006）：最小 Work Session 与 Attempt 执行诊断持久关联。
-- 顶层 Work Session 唯一关联同项目 Attempt（attempt_id 部分唯一）；区分启动预占
-- （reserved）/实际已启动（started）/执行已结束（ended）/已停止（stopped）；可读
-- 实际 runtime、适配版本、输入引用（与 Attempt 输入快照一致）、executionStage、
-- 结果/诊断制品引用与最后活动；保存可见记录范围（recording_watermark）与缺口
-- （recording_gaps）最小元数据。不建 ChatTurn/session_messages/SessionRecorder 表组；
-- 正文一律经 ready Artifact 引用；未知指标保持 NULL。复用既有 Artifact/状态事件/
-- JSON 形状约定，不引入配置/计划版本表。
CREATE TABLE sessions_recreated (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  attempt_id TEXT, parent_session_id TEXT, kind TEXT NOT NULL, title TEXT,
  purpose TEXT NOT NULL, runtime TEXT NOT NULL, adapter_version TEXT NOT NULL,
  provider_session_id TEXT, status TEXT NOT NULL DEFAULT 'reserved',
  execution_stage TEXT NOT NULL DEFAULT 'preflight', input_ref TEXT NOT NULL, result_ref TEXT,
  last_activity_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, stopped_at INTEGER,
  native_ref TEXT, recording_watermark INTEGER, recording_gaps TEXT,
  CONSTRAINT sessions_revision_check CHECK (revision >= 1),
  CONSTRAINT sessions_kind_check CHECK (kind IN ('work', 'chat')),
  CONSTRAINT sessions_status_check CHECK (status IN ('reserved', 'started', 'ended', 'stopped')),
  CONSTRAINT sessions_stage_check CHECK (execution_stage IN ('preflight', 'runtime', 'verification', 'commit', 'cleanup')),
  CONSTRAINT sessions_descriptor_check CHECK (length(purpose) > 0 AND length(runtime) > 0
    AND length(adapter_version) > 0
    AND (provider_session_id IS NULL OR length(provider_session_id) > 0)
    AND (title IS NULL OR (length(title) BETWEEN 1 AND 200))),
  CONSTRAINT sessions_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(last_activity_at) = 'integer' AND last_activity_at >= 0
    AND (started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (stopped_at IS NULL OR (typeof(stopped_at) = 'integer' AND stopped_at >= 0))),
  CONSTRAINT sessions_native_ref_check CHECK (native_ref IS NULL OR (json_valid(native_ref)
    AND json_type(native_ref) = 'object'
    AND json_type(native_ref, '$.schemaVersion') IS 'integer'
    AND json_extract(native_ref, '$.schemaVersion') = 1
    AND json_type(native_ref, '$.storageKind') = 'text'
    AND length(json_extract(native_ref, '$.storageKind')) > 0
    AND json_type(native_ref, '$.formatVersion') = 'text'
    AND length(json_extract(native_ref, '$.formatVersion')) > 0)),
  CONSTRAINT sessions_watermark_check CHECK (recording_watermark IS NULL
    OR (typeof(recording_watermark) = 'integer' AND recording_watermark >= 0)),
  CONSTRAINT sessions_gaps_check CHECK (recording_gaps IS NULL OR (json_valid(recording_gaps)
    AND json_type(recording_gaps) = 'array' AND length(recording_gaps) <= 8192)),
  -- 形状：chat 不关联 Attempt；顶层 Work Session 必须关联 Attempt；子 Session 属于父会话。
  CONSTRAINT sessions_lifecycle_shape_check CHECK (
    (kind = 'chat' AND attempt_id IS NULL)
    OR (kind = 'work' AND attempt_id IS NOT NULL)
    OR (kind = 'work' AND parent_session_id IS NOT NULL AND attempt_id IS NULL)),
  -- 生命周期形状：reserved 无时间/结果；started 必有 started_at；ended 可无 started_at
  -- （启动失败）但时间单调；stopped 必有 ended/stopped 且单调；result_ref 仅 ended/stopped。
  CONSTRAINT sessions_status_shape_check CHECK (
    (status = 'reserved' AND started_at IS NULL AND ended_at IS NULL AND stopped_at IS NULL AND result_ref IS NULL)
    OR (status = 'started' AND started_at IS NOT NULL AND ended_at IS NULL AND stopped_at IS NULL AND result_ref IS NULL)
    OR (status = 'ended' AND ended_at IS NOT NULL AND stopped_at IS NULL
        AND (started_at IS NULL OR ended_at >= started_at))
    OR (status = 'stopped' AND ended_at IS NOT NULL AND stopped_at IS NOT NULL
        AND stopped_at >= ended_at AND (started_at IS NULL OR ended_at >= started_at))),
  CONSTRAINT sessions_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT sessions_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_parent_fk FOREIGN KEY (project_id, parent_session_id) REFERENCES sessions_recreated (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_input_ref_fk FOREIGN KEY (project_id, input_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT sessions_result_ref_fk FOREIGN KEY (project_id, result_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX sessions_project_id_id_unique ON sessions_recreated (project_id, id);
-- 顶层 Work Session 唯一：同一 Attempt 至多一条 Session。
CREATE UNIQUE INDEX sessions_attempt_unique ON sessions_recreated (attempt_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX sessions_project_kind_activity_index ON sessions_recreated (project_id, kind, last_activity_at);
-- Session 输入引用必须与所关联 Attempt 的输入快照引用一致（防止错误 Attempt 关联）。
CREATE TRIGGER sessions_attempt_input_check BEFORE INSERT ON sessions_recreated
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM attempts WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id
    AND attempts.input_ref = NEW.input_ref)
BEGIN SELECT RAISE(ABORT, 'sessions attempt input mismatch'); END;
-- 结果/诊断制品引用必须指向同项目 ready Artifact（正文不落入 sessions 表）。
CREATE TRIGGER sessions_result_ref_ready_insert BEFORE INSERT ON sessions_recreated
WHEN NEW.result_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts WHERE artifacts.project_id = NEW.project_id AND artifacts.id = NEW.result_ref
    AND artifacts.status = 'ready')
BEGIN SELECT RAISE(ABORT, 'sessions result artifact is not ready'); END;
CREATE TRIGGER sessions_result_ref_ready_update BEFORE UPDATE OF result_ref ON sessions_recreated
WHEN NEW.result_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts WHERE artifacts.project_id = NEW.project_id AND artifacts.id = NEW.result_ref
    AND artifacts.status = 'ready')
BEGIN SELECT RAISE(ABORT, 'sessions result artifact is not ready'); END;
-- 身份/运行时/输入列不可变。
CREATE TRIGGER sessions_identity_immutable BEFORE UPDATE ON sessions_recreated
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.parent_session_id IS NOT OLD.parent_session_id OR NEW.kind IS NOT OLD.kind
  OR NEW.runtime IS NOT OLD.runtime OR NEW.adapter_version IS NOT OLD.adapter_version
  OR NEW.input_ref IS NOT OLD.input_ref
BEGIN SELECT RAISE(ABORT, 'sessions identity fields are immutable'); END;
-- 已绑定事实只可写一次；记录水位与最后活动只前进不后退。
CREATE TRIGGER sessions_bound_facts_set_once BEFORE UPDATE ON sessions_recreated
WHEN (OLD.provider_session_id IS NOT NULL AND NEW.provider_session_id IS NOT OLD.provider_session_id)
  OR (OLD.native_ref IS NOT NULL AND NEW.native_ref IS NOT OLD.native_ref)
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
  OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at)
  OR (OLD.stopped_at IS NOT NULL AND NEW.stopped_at IS NOT OLD.stopped_at)
  OR (OLD.result_ref IS NOT NULL AND NEW.result_ref IS NOT OLD.result_ref)
  OR (OLD.recording_watermark IS NOT NULL
      AND (NEW.recording_watermark IS NULL OR NEW.recording_watermark < OLD.recording_watermark))
  OR NEW.last_activity_at < OLD.last_activity_at
BEGIN SELECT RAISE(ABORT, 'sessions bound facts are set-once or monotonic'); END;
INSERT INTO sessions_recreated SELECT * FROM sessions_v30;
DROP TABLE sessions_v30;
ALTER TABLE sessions_recreated RENAME TO sessions;
PRAGMA foreign_keys = ON;
`;

const MIGRATION_021_SQL = `
-- v21（P03-7 / F-002）：VerificationBatch / CheckResult 与不可变验证证据身份。
-- 批次把针对同一代码状态的一组可信检查归为权威边界：关联 Project/Feature/Run/Task/
-- Attempt/executionVersion 与 operation，保存代码身份（code_digest）、检查定义快照
-- （check_snapshot）、策略身份（policy_digest）、环境身份（environment_summary）与
-- 选择/回退理由（selection）；逐项保存状态、argv/cwd/timeout 快照、时间、exit_code/
-- signal、输出 Artifact 引用与有界 tail；未知指标保持 NULL，不填 0。不建
-- check_definitions 表（定义存 settings，批次保存快照）与配置/计划版本表；大输出
-- 正文永不进库，仅引用同项目 ready Artifact 并记录其摘要身份（output_digest）。
CREATE TABLE verification_batches (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL, run_id TEXT NOT NULL, task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL, execution_version INTEGER NOT NULL,
  operation TEXT NOT NULL, code_digest TEXT NOT NULL, policy_digest TEXT NOT NULL,
  environment_summary TEXT NOT NULL, check_snapshot TEXT NOT NULL, selection TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running', started_at INTEGER, ended_at INTEGER,
  CONSTRAINT verification_batches_revision_check CHECK (revision >= 1),
  CONSTRAINT verification_batches_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT verification_batches_operation_check CHECK (length(operation) > 0 AND length(operation) <= 128),
  CONSTRAINT verification_batches_digest_check CHECK (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'
    AND length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT verification_batches_environment_check CHECK (json_valid(environment_summary)
    AND json_type(environment_summary) = 'object' AND length(environment_summary) <= 8192),
  CONSTRAINT verification_batches_snapshot_check CHECK (json_valid(check_snapshot)
    AND json_type(check_snapshot) = 'array' AND json_array_length(check_snapshot) >= 1
    AND length(check_snapshot) <= 65536),
  CONSTRAINT verification_batches_selection_check CHECK (json_valid(selection)
    AND json_type(selection) = 'object' AND length(selection) <= 16384),
  CONSTRAINT verification_batches_status_check CHECK (status IN ('running', 'passed', 'failed', 'error', 'inconclusive')),
  -- 生命周期形状：running 无 ended_at；终态必须有 ended_at 且不早于 started_at；未知时间为 NULL。
  CONSTRAINT verification_batches_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND (started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND ((status = 'running' AND ended_at IS NULL)
      OR (status <> 'running' AND ended_at IS NOT NULL AND (started_at IS NULL OR ended_at >= started_at)))),
  CONSTRAINT verification_batches_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT verification_batches_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT verification_batches_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT verification_batches_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT verification_batches_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX verification_batches_project_id_id_unique ON verification_batches (project_id, id);
CREATE INDEX verification_batches_project_attempt_index ON verification_batches (project_id, attempt_id, id);
-- 批次关联必须与 Attempt 当前身份一致（防止跨项目或混用不同 Attempt/代际的验证记录）。
CREATE TRIGGER verification_batches_attempt_identity_check BEFORE INSERT ON verification_batches
WHEN NOT EXISTS (
  SELECT 1 FROM attempts JOIN tasks ON tasks.id = attempts.task_id AND tasks.project_id = attempts.project_id
  WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id
    AND attempts.feature_id = NEW.feature_id AND attempts.run_id = NEW.run_id
    AND attempts.task_id = NEW.task_id AND attempts.execution_version = NEW.execution_version
    AND tasks.execution_version = NEW.execution_version)
BEGIN SELECT RAISE(ABORT, 'verification batch attempt identity mismatch'); END;
-- 身份与快照列不可变（代码身份、检查定义、策略/环境身份与选择理由一经保存不可改写）。
CREATE TRIGGER verification_batches_identity_immutable BEFORE UPDATE ON verification_batches
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.execution_version IS NOT OLD.execution_version
  OR NEW.operation IS NOT OLD.operation OR NEW.code_digest IS NOT OLD.code_digest
  OR NEW.policy_digest IS NOT OLD.policy_digest OR NEW.environment_summary IS NOT OLD.environment_summary
  OR NEW.check_snapshot IS NOT OLD.check_snapshot OR NEW.selection IS NOT OLD.selection
  OR NEW.started_at IS NOT OLD.started_at
BEGIN SELECT RAISE(ABORT, 'verification batch identity fields are immutable'); END;
-- 定版一次性：仅 running 可进入终态，终态不可改写或回退 running；ended_at 只写一次。
CREATE TRIGGER verification_batches_terminal_immutable BEFORE UPDATE OF status, ended_at ON verification_batches
WHEN OLD.status <> 'running' OR NEW.status = 'running'
  OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at)
BEGIN SELECT RAISE(ABORT, 'verification batch terminal status is immutable'); END;
CREATE TABLE check_results (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL, check_key TEXT NOT NULL, argv_json TEXT NOT NULL,
  cwd_ref TEXT, environment_ref TEXT, timeout_ms INTEGER NOT NULL, required INTEGER NOT NULL,
  status TEXT NOT NULL, exit_code INTEGER, signal TEXT, timed_out INTEGER NOT NULL DEFAULT 0,
  output_artifact_id TEXT, output_digest TEXT, output_tail TEXT,
  started_at INTEGER, ended_at INTEGER,
  CONSTRAINT check_results_revision_check CHECK (revision >= 1),
  CONSTRAINT check_results_check_key_check CHECK (length(check_key) > 0 AND length(check_key) <= 128),
  CONSTRAINT check_results_status_check CHECK (status IN ('passed', 'failed', 'error', 'inconclusive', 'not_run')),
  CONSTRAINT check_results_argv_json_check CHECK (json_valid(argv_json) AND json_type(argv_json) = 'array'
    AND json_array_length(argv_json) >= 1),
  CONSTRAINT check_results_timeout_check CHECK (typeof(timeout_ms) = 'integer' AND timeout_ms >= 1),
  CONSTRAINT check_results_required_check CHECK (required IN (0, 1)),
  CONSTRAINT check_results_timed_out_check CHECK (timed_out IN (0, 1)),
  CONSTRAINT check_results_exit_check CHECK (exit_code IS NULL OR typeof(exit_code) = 'integer'),
  CONSTRAINT check_results_signal_check CHECK (signal IS NULL OR (length(signal) > 0 AND length(signal) <= 32)),
  CONSTRAINT check_results_digest_check CHECK (output_digest IS NULL
    OR (length(output_digest) = 64 AND output_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT check_results_tail_check CHECK (output_tail IS NULL OR length(output_tail) <= 8192),
  CONSTRAINT check_results_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND (started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (started_at IS NULL OR ended_at IS NULL OR ended_at >= started_at)),
  -- 证据身份形状：制品引用与记录摘要同时存在或同时为 NULL。
  CONSTRAINT check_results_output_shape_check CHECK ((output_artifact_id IS NULL) = (output_digest IS NULL)),
  -- 状态形状：not_run 无退出码/信号/超时/时间；passed 必须 exit_code=0 且未超时；
  -- 超时只允许 failed/error（未知指标保持 NULL，不填 0）。
  CONSTRAINT check_results_status_shape_check CHECK (
    (status = 'not_run' AND exit_code IS NULL AND signal IS NULL AND timed_out = 0
      AND started_at IS NULL AND ended_at IS NULL)
    OR (status = 'passed' AND exit_code = 0 AND timed_out = 0)
    OR (status IN ('failed', 'error', 'inconclusive'))),
  CONSTRAINT check_results_timed_out_shape_check CHECK (timed_out = 0 OR status IN ('failed', 'error')),
  CONSTRAINT check_results_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT check_results_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES verification_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT check_results_output_artifact_fk FOREIGN KEY (project_id, output_artifact_id) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX check_results_project_id_id_unique ON check_results (project_id, id);
CREATE UNIQUE INDEX check_results_batch_check_unique ON check_results (batch_id, check_key);
-- 输出证据引用必须指向同项目 ready Artifact 且记录摘要与实测摘要一致。
CREATE TRIGGER check_results_output_ready_insert BEFORE INSERT ON check_results
WHEN NEW.output_artifact_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts WHERE artifacts.project_id = NEW.project_id
    AND artifacts.id = NEW.output_artifact_id AND artifacts.status = 'ready'
    AND artifacts.content_hash = NEW.output_digest)
BEGIN SELECT RAISE(ABORT, 'check result output artifact is not ready or digest mismatch'); END;
-- 逐项结果不可变：结论、定义快照与证据身份一经保存不可改写（历史失败记录不被覆盖）。
CREATE TRIGGER check_results_immutable_update BEFORE UPDATE ON check_results
BEGIN SELECT RAISE(ABORT, 'check results are immutable'); END;
`;

const MIGRATION_022_SQL = `
CREATE TABLE task_approval_items (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL, kind TEXT NOT NULL, description TEXT NOT NULL,
  responsible_party TEXT NOT NULL, plan_digest TEXT NOT NULL, code_digest TEXT,
  artifact_refs TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL,
  CONSTRAINT task_approval_items_revision_check CHECK (revision >= 1),
  CONSTRAINT task_approval_items_kind_check CHECK (kind IN ('block', 'approval')),
  CONSTRAINT task_approval_items_status_check CHECK (status = 'pending'),
  CONSTRAINT task_approval_items_plan_digest_check CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT task_approval_items_code_digest_check CHECK (code_digest IS NULL OR (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT task_approval_items_artifacts_check CHECK (json_valid(artifact_refs) AND json_type(artifact_refs) = 'array'),
  CONSTRAINT task_approval_items_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT task_approval_items_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_approval_items_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX task_approval_items_project_id_id_unique ON task_approval_items (project_id, id);
CREATE UNIQUE INDEX task_approval_items_task_identity_unique ON task_approval_items (project_id, feature_id, task_id, kind, description, responsible_party, plan_digest, code_digest, artifact_refs);
CREATE INDEX task_approval_items_task_status_index ON task_approval_items (project_id, task_id, status);
`;

/** F-008：为人审事项增加不可变决定事实与终态；历史 pending 行逐条保留。 */
const MIGRATION_023_SQL = `
CREATE TABLE task_approval_items_v23 (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL, kind TEXT NOT NULL, description TEXT NOT NULL,
  responsible_party TEXT NOT NULL, plan_digest TEXT NOT NULL, code_digest TEXT,
  artifact_refs TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL,
  decision TEXT, decision_actor TEXT, decision_reason TEXT, decision_code_digest TEXT,
  decision_artifact_refs TEXT NOT NULL DEFAULT '[]', decided_at INTEGER,
  CONSTRAINT task_approval_items_revision_check CHECK (revision >= 1),
  CONSTRAINT task_approval_items_kind_check CHECK (kind IN ('block', 'approval')),
  CONSTRAINT task_approval_items_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'unblocked')),
  CONSTRAINT task_approval_items_decision_check CHECK (decision IS NULL OR decision IN ('approve', 'reject', 'unblock')),
  CONSTRAINT task_approval_items_decision_binding_check CHECK ((status = 'pending' AND decision IS NULL AND decision_actor IS NULL AND decided_at IS NULL) OR (status = 'approved' AND decision = 'approve' AND decision_actor IS NOT NULL AND decided_at IS NOT NULL) OR (status = 'rejected' AND decision = 'reject' AND decision_actor IS NOT NULL AND decided_at IS NOT NULL) OR (status = 'unblocked' AND decision = 'unblock' AND decision_actor IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT task_approval_items_plan_digest_check CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT task_approval_items_code_digest_check CHECK (code_digest IS NULL OR (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT task_approval_items_decision_code_digest_check CHECK (decision_code_digest IS NULL OR (length(decision_code_digest) = 64 AND decision_code_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT task_approval_items_artifacts_check CHECK (json_valid(artifact_refs) AND json_type(artifact_refs) = 'array' AND json_valid(decision_artifact_refs) AND json_type(decision_artifact_refs) = 'array'),
  CONSTRAINT task_approval_items_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT task_approval_items_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT task_approval_items_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT
);
INSERT INTO task_approval_items_v23 (id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by)
  SELECT id, created_at, project_id, feature_id, task_id, revision, updated_at, kind, description, responsible_party, plan_digest, code_digest, artifact_refs, status, created_by FROM task_approval_items;
DROP TABLE task_approval_items;
ALTER TABLE task_approval_items_v23 RENAME TO task_approval_items;
CREATE UNIQUE INDEX task_approval_items_project_id_id_unique ON task_approval_items (project_id, id);
CREATE UNIQUE INDEX task_approval_items_task_identity_unique ON task_approval_items (project_id, feature_id, task_id, kind, description, responsible_party, plan_digest, code_digest, artifact_refs);
CREATE INDEX task_approval_items_task_status_index ON task_approval_items (project_id, task_id, status);
`;

/** 已声明的全部 SQLite 迁移，按版本升序；F-005 的执行器按此顺序应用并核对摘要。 */
/**
 * v24: P03-7 / F-011 ContextBuilder 契约升版（schemaVersion 2，可选同 Task 返工
 * 输入）。attempts_snapshot_check 原钉住 input_snapshot.schemaVersion = 1，升版后
 * v1 历史快照与 v2 新快照都必须可持久化；SQLite 不能 ALTER CHECK，重建
 * attempts（除 attempts_snapshot_check 放宽为 IN (1, 2) 外逐列/约束/外键一致）
 * → 整表复制 → DROP → 重建 6 个索引 → RENAME → 重建 2 个不变量触发器。
 * attempts 被 workspace_leases / sessions / task_claim_receipts /
 * verification_batches / workspace_operations / managed_workspaces 等表外键引用；
 * DROP 的隐式 DELETE 无法在 foreign_keys=ON 下安全完成（即时违反或
 * defer_foreign_keys 的挂起违规计数无法经异名表 INSERT 抵消），因此描述符标记
 * foreignKeysOff，由迁移器在事务外关闭外键执行、提交前全库 foreign_key_check
 * 核验一致性后恢复。legacy_alter_table 在事务内启用并在末尾复位，避免 RENAME
 * 重新校验其他表上引用 attempts 的触发器（rename 窗口内 attempts 尚未重建）。
 * 历史行、迁移记录与 checksum 不变。
 */
const MIGRATION_024_SQL = `
PRAGMA legacy_alter_table = ON;

CREATE TABLE attempts_v24 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  execution_version INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'preparing',
  execution_stage TEXT NOT NULL DEFAULT 'preflight',
  input_snapshot TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  input_ref TEXT NOT NULL,
  session_id TEXT,
  invocation_id TEXT,
  code_ref TEXT,
  error_kind TEXT,
  diagnostic_ref TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  duration_ms INTEGER,
  exit_code INTEGER,
  usage_summary TEXT,
  CONSTRAINT attempts_revision_check CHECK (revision >= 1),
  CONSTRAINT attempts_number_check CHECK (typeof(number) = 'integer' AND number >= 1),
  CONSTRAINT attempts_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT attempts_owner_check CHECK (length(owner_id) > 0 AND length(host_instance_id) > 0),
  CONSTRAINT attempts_lease_check CHECK (typeof(lease_until) = 'integer' AND lease_until >= 0),
  CONSTRAINT attempts_status_check CHECK (status IN ('preparing', 'executing', 'verifying', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  CONSTRAINT attempts_stage_check CHECK (execution_stage IN ('preflight', 'runtime', 'verification', 'commit', 'cleanup')),
  CONSTRAINT attempts_snapshot_check CHECK (CASE WHEN json_valid(input_snapshot) THEN
    json_type(input_snapshot) = 'object' AND json_type(input_snapshot, '$.schemaVersion') IS 'integer'
    AND json_extract(input_snapshot, '$.schemaVersion') IN (1, 2)
    AND json_extract(input_snapshot, '$.projectId') IS project_id
    AND json_extract(input_snapshot, '$.featureId') IS feature_id
    AND json_extract(input_snapshot, '$.taskId') IS task_id
    AND json_extract(input_snapshot, '$.digests.snapshotDigest') IS input_digest
    AND json_extract(input_snapshot, '$.group.snapshot.artifactId') IS input_ref
    ELSE 0 END),
  CONSTRAINT attempts_digest_check CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT attempts_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT attempts_exit_check CHECK (exit_code IS NULL OR typeof(exit_code) = 'integer'),
  CONSTRAINT attempts_times_check CHECK ((started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (started_at IS NULL OR ended_at IS NULL OR ended_at >= started_at)),
  CONSTRAINT attempts_usage_check CHECK (usage_summary IS NULL OR CASE WHEN json_valid(usage_summary) THEN
    json_type(usage_summary) = 'object' AND json_type(usage_summary, '$.schemaVersion') IS 'integer'
    AND json_extract(usage_summary, '$.schemaVersion') = 1 ELSE 0 END),
  CONSTRAINT attempts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT attempts_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_input_fk FOREIGN KEY (project_id, input_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_code_fk FOREIGN KEY (project_id, code_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_diagnostic_fk FOREIGN KEY (project_id, diagnostic_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
INSERT INTO attempts_v24 (id, created_at, project_id, revision, updated_at, feature_id, run_id, task_id, number, owner_id, host_instance_id, execution_version, lease_until, status, execution_stage, input_snapshot, input_digest, input_ref, session_id, invocation_id, code_ref, error_kind, diagnostic_ref, started_at, ended_at, duration_ms, exit_code, usage_summary)
SELECT id, created_at, project_id, revision, updated_at, feature_id, run_id, task_id, number, owner_id, host_instance_id, execution_version, lease_until, status, execution_stage, input_snapshot, input_digest, input_ref, session_id, invocation_id, code_ref, error_kind, diagnostic_ref, started_at, ended_at, duration_ms, exit_code, usage_summary FROM attempts;
DROP TABLE attempts;
CREATE UNIQUE INDEX attempts_project_id_id_unique ON attempts_v24 (project_id, id);
CREATE UNIQUE INDEX attempts_task_number_unique ON attempts_v24 (task_id, number);
CREATE UNIQUE INDEX attempts_active_task_unique ON attempts_v24 (task_id) WHERE status IN ('preparing', 'executing', 'verifying');
CREATE UNIQUE INDEX attempts_session_unique ON attempts_v24 (session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX attempts_invocation_unique ON attempts_v24 (invocation_id) WHERE invocation_id IS NOT NULL;
CREATE INDEX attempts_run_id_index ON attempts_v24 (run_id);
ALTER TABLE attempts_v24 RENAME TO attempts;

CREATE TRIGGER attempts_group_artifacts_check BEFORE INSERT ON attempts
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.group') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
) OR EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.requiredInputs') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND json_extract(ref.value, '$.projectId') = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
)
BEGIN SELECT RAISE(ABORT, 'attempt input artifact identity mismatch'); END;

CREATE TRIGGER attempts_input_immutable BEFORE UPDATE ON attempts
WHEN NEW.input_snapshot IS NOT OLD.input_snapshot OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.input_ref IS NOT OLD.input_ref OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.number IS NOT OLD.number
  OR NEW.id IS NOT OLD.id OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.host_instance_id IS NOT OLD.host_instance_id OR NEW.execution_version IS NOT OLD.execution_version
  OR (OLD.session_id IS NOT NULL AND NEW.session_id IS NOT OLD.session_id)
  OR (OLD.invocation_id IS NOT NULL AND NEW.invocation_id IS NOT OLD.invocation_id)
BEGIN SELECT RAISE(ABORT, 'attempt input and business identity are immutable'); END;

PRAGMA legacy_alter_table = OFF;
`;
/**
 * v25: P03-8 / F-001 ContextBuilder 契约升版（schemaVersion 3，可选交付政策
 * deliveryPolicy 固定进执行输入快照）。attempts_snapshot_check 在 v24 钉住
 * IN (1, 2)，升版后 v1/v2 历史快照与 v3 新快照都必须可持久化；与 v24 同一
 * 纪律重建 attempts（除 attempts_snapshot_check 放宽为 IN (1, 2, 3) 外逐列/
 * 约束/外键一致）→ 整表复制 → DROP → 重建 6 个索引 → RENAME → 重建 2 个
 * 不变量触发器；描述符标记 foreignKeysOff（事务外关外键 + 全库
 * foreign_key_check；legacy_alter_table 同 v24）。历史行、迁移记录与 checksum
 * 不变。
 */
const MIGRATION_025_SQL = `
PRAGMA legacy_alter_table = ON;

CREATE TABLE attempts_v25 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  execution_version INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'preparing',
  execution_stage TEXT NOT NULL DEFAULT 'preflight',
  input_snapshot TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  input_ref TEXT NOT NULL,
  session_id TEXT,
  invocation_id TEXT,
  code_ref TEXT,
  error_kind TEXT,
  diagnostic_ref TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  duration_ms INTEGER,
  exit_code INTEGER,
  usage_summary TEXT,
  CONSTRAINT attempts_revision_check CHECK (revision >= 1),
  CONSTRAINT attempts_number_check CHECK (typeof(number) = 'integer' AND number >= 1),
  CONSTRAINT attempts_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT attempts_owner_check CHECK (length(owner_id) > 0 AND length(host_instance_id) > 0),
  CONSTRAINT attempts_lease_check CHECK (typeof(lease_until) = 'integer' AND lease_until >= 0),
  CONSTRAINT attempts_status_check CHECK (status IN ('preparing', 'executing', 'verifying', 'succeeded', 'failed', 'cancelled', 'interrupted')),
  CONSTRAINT attempts_stage_check CHECK (execution_stage IN ('preflight', 'runtime', 'verification', 'commit', 'cleanup')),
  CONSTRAINT attempts_snapshot_check CHECK (CASE WHEN json_valid(input_snapshot) THEN
    json_type(input_snapshot) = 'object' AND json_type(input_snapshot, '$.schemaVersion') IS 'integer'
    AND json_extract(input_snapshot, '$.schemaVersion') IN (1, 2, 3)
    AND json_extract(input_snapshot, '$.projectId') IS project_id
    AND json_extract(input_snapshot, '$.featureId') IS feature_id
    AND json_extract(input_snapshot, '$.taskId') IS task_id
    AND json_extract(input_snapshot, '$.digests.snapshotDigest') IS input_digest
    AND json_extract(input_snapshot, '$.group.snapshot.artifactId') IS input_ref
    ELSE 0 END),
  CONSTRAINT attempts_digest_check CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT attempts_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT attempts_exit_check CHECK (exit_code IS NULL OR typeof(exit_code) = 'integer'),
  CONSTRAINT attempts_times_check CHECK ((started_at IS NULL OR (typeof(started_at) = 'integer' AND started_at >= 0))
    AND (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= 0))
    AND (started_at IS NULL OR ended_at IS NULL OR ended_at >= started_at)),
  CONSTRAINT attempts_usage_check CHECK (usage_summary IS NULL OR CASE WHEN json_valid(usage_summary) THEN
    json_type(usage_summary) = 'object' AND json_type(usage_summary, '$.schemaVersion') IS 'integer'
    AND json_extract(usage_summary, '$.schemaVersion') = 1 ELSE 0 END),
  CONSTRAINT attempts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT attempts_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_task_fk FOREIGN KEY (feature_id, task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_input_fk FOREIGN KEY (project_id, input_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_code_fk FOREIGN KEY (project_id, code_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT attempts_diagnostic_fk FOREIGN KEY (project_id, diagnostic_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
INSERT INTO attempts_v25 (id, created_at, project_id, revision, updated_at, feature_id, run_id, task_id, number, owner_id, host_instance_id, execution_version, lease_until, status, execution_stage, input_snapshot, input_digest, input_ref, session_id, invocation_id, code_ref, error_kind, diagnostic_ref, started_at, ended_at, duration_ms, exit_code, usage_summary)
SELECT id, created_at, project_id, revision, updated_at, feature_id, run_id, task_id, number, owner_id, host_instance_id, execution_version, lease_until, status, execution_stage, input_snapshot, input_digest, input_ref, session_id, invocation_id, code_ref, error_kind, diagnostic_ref, started_at, ended_at, duration_ms, exit_code, usage_summary FROM attempts;
DROP TABLE attempts;
CREATE UNIQUE INDEX attempts_project_id_id_unique ON attempts_v25 (project_id, id);
CREATE UNIQUE INDEX attempts_task_number_unique ON attempts_v25 (task_id, number);
CREATE UNIQUE INDEX attempts_active_task_unique ON attempts_v25 (task_id) WHERE status IN ('preparing', 'executing', 'verifying');
CREATE UNIQUE INDEX attempts_session_unique ON attempts_v25 (session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX attempts_invocation_unique ON attempts_v25 (invocation_id) WHERE invocation_id IS NOT NULL;
CREATE INDEX attempts_run_id_index ON attempts_v25 (run_id);
ALTER TABLE attempts_v25 RENAME TO attempts;

CREATE TRIGGER attempts_group_artifacts_check BEFORE INSERT ON attempts
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.group') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
) OR EXISTS (
  SELECT 1 FROM json_each(NEW.input_snapshot, '$.requiredInputs') AS ref
  WHERE NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.project_id = NEW.project_id
    AND json_extract(ref.value, '$.projectId') = NEW.project_id
    AND a.id = json_extract(ref.value, '$.artifactId') AND a.status = 'ready'
    AND a.version = json_extract(ref.value, '$.version')
    AND a.content_hash = json_extract(ref.value, '$.contentHash')
    AND a.size_bytes = json_extract(ref.value, '$.sizeBytes')
    AND a.storage_locator = json_extract(ref.value, '$.locator')
    AND a.media_type = json_extract(ref.value, '$.mediaType'))
)
BEGIN SELECT RAISE(ABORT, 'attempt input artifact identity mismatch'); END;

CREATE TRIGGER attempts_input_immutable BEFORE UPDATE ON attempts
WHEN NEW.input_snapshot IS NOT OLD.input_snapshot OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.input_ref IS NOT OLD.input_ref OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.number IS NOT OLD.number
  OR NEW.id IS NOT OLD.id OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.host_instance_id IS NOT OLD.host_instance_id OR NEW.execution_version IS NOT OLD.execution_version
  OR (OLD.session_id IS NOT NULL AND NEW.session_id IS NOT OLD.session_id)
  OR (OLD.invocation_id IS NOT NULL AND NEW.invocation_id IS NOT OLD.invocation_id)
BEGIN SELECT RAISE(ABORT, 'attempt input and business identity are immutable'); END;

PRAGMA legacy_alter_table = OFF;
`;

/**
 * 第二十六个迁移（P03-8 / F-002）：受控 Git 提交意图与操作回执。
 *
 * 契约依据：docs/phases/p03/p03-8-f002-git-operation-contract.md 与设计 07 §4（提交作为
 * operation：保存预期 HEAD、代码摘要、消息和策略→执行 git→核对新 HEAD/tree→
 * 回执落库）、设计 11 §9（operations 的恢复意图/回执语义）。本迁移只建立
 * 提交意图与回执的持久化边界，不执行 Git；F-003 在事务外执行受控提交，
 * F-004 依据本表意图核对不确定副作用。
 *
 * 结构决策：
 * - 复用既有 Project/Feature/Run/Attempt/RepositoryBinding 身份与复合外键，
 *   不新建第二套项目/仓库表；不建立设计 11 中面向未来的通用 operations 表
 *   （本表即 Git 外部副作用的专用 intent/step/receipt 记录，F-002 范围更窄）；
 * - features 追加 delivery_status 列（设计 02 §交付状态四态），历史 features
 *   行取默认 not_requested；仅以 ADD COLUMN 追加，不重建历史表、不改历史
 *   checksum；
 * - 意图列不可变（触发器 + 应用侧 CAS）；终态后任何 UPDATE 拒绝（迟到结果/
 *   重复收尾不能覆盖权威事实）；INSERT 只允许 pending（未固定意图不能先有终态）；
 * - 未知退出码/耗时保持 NULL；succeeded 的 actual_tree 必须等于固定候选 tree，
 *   no_change 的 actual_commit 必须等于固定 expected_head（行级 CHECK + 应用侧
 *   双重校验）；unknown 不得携带 actual commit/tree；
 * - 大正文/路径不进事件 payload；本表只保存身份级事实与用户明确身份，不保存
 *   凭据、原始 diff 或 Git 输出正文。
 */
const MIGRATION_026_SQL = `
ALTER TABLE features ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'not_requested'
  CONSTRAINT features_delivery_status_enum_check
  CHECK (delivery_status IN ('not_requested', 'pending', 'succeeded', 'failed'));

CREATE TABLE git_operations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT,
  execution_version INTEGER NOT NULL,
  operation_type TEXT NOT NULL,
  repository_binding_id TEXT NOT NULL,
  repo_identity TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  expected_head TEXT NOT NULL,
  candidate_tree TEXT NOT NULL,
  code_digest TEXT NOT NULL,
  verification_refs TEXT NOT NULL,
  approval_refs TEXT NOT NULL,
  message TEXT NOT NULL,
  identity_name TEXT NOT NULL,
  identity_email TEXT NOT NULL,
  delivery_policy_digest TEXT NOT NULL,
  runtime_source TEXT,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  actual_commit TEXT,
  actual_tree TEXT,
  exit_code INTEGER,
  duration_ms INTEGER,
  reason_code TEXT,
  receipt TEXT,
  delivery_status TEXT,
  settled_at INTEGER,
  CONSTRAINT git_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT git_operations_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT git_operations_type_check CHECK (operation_type = 'feature_final_commit'),
  CONSTRAINT git_operations_oid_check CHECK (
    (length(expected_head) IN (40, 64) AND expected_head NOT GLOB '*[^0-9a-f]*')
    AND (length(candidate_tree) IN (40, 64) AND candidate_tree NOT GLOB '*[^0-9a-f]*')
    AND (actual_commit IS NULL OR (length(actual_commit) IN (40, 64) AND actual_commit NOT GLOB '*[^0-9a-f]*'))
    AND (actual_tree IS NULL OR (length(actual_tree) IN (40, 64) AND actual_tree NOT GLOB '*[^0-9a-f]*'))
  ),
  CONSTRAINT git_operations_digest_check CHECK (
    length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'
    AND length(delivery_policy_digest) = 64 AND delivery_policy_digest NOT GLOB '*[^0-9a-f]*'
    AND length(intent_digest) = 64 AND intent_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT git_operations_refs_check CHECK (
    json_valid(verification_refs) AND json_type(verification_refs) = 'array'
    AND json_valid(approval_refs) AND json_type(approval_refs) = 'array'
  ),
  CONSTRAINT git_operations_message_check CHECK (length(trim(message)) > 0 AND length(message) <= 16384),
  CONSTRAINT git_operations_identity_check CHECK (length(trim(identity_name)) > 0 AND length(trim(identity_email)) > 0),
  CONSTRAINT git_operations_runtime_check CHECK (runtime_source IS NULL OR (json_valid(runtime_source) AND json_type(runtime_source) = 'object')),
  CONSTRAINT git_operations_status_check CHECK (status IN ('pending', 'succeeded', 'no_change', 'failed', 'unknown')),
  CONSTRAINT git_operations_delivery_status_check CHECK (delivery_status IS NULL OR delivery_status IN ('not_requested', 'pending', 'succeeded', 'failed')),
  CONSTRAINT git_operations_exit_check CHECK (exit_code IS NULL OR (typeof(exit_code) = 'integer' AND exit_code >= 0)),
  CONSTRAINT git_operations_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT git_operations_reason_check CHECK (reason_code IS NULL OR reason_code GLOB '[a-z]*' AND length(reason_code) <= 64 AND reason_code NOT GLOB '*[^a-z0-9_]*'),
  CONSTRAINT git_operations_receipt_check CHECK (receipt IS NULL OR (json_valid(receipt) AND json_type(receipt) = 'object')),
  CONSTRAINT git_operations_times_check CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND (settled_at IS NULL OR (typeof(settled_at) = 'integer' AND settled_at >= 0))
  ),
  CONSTRAINT git_operations_terminal_shape_check CHECK (
    (status = 'pending' AND actual_commit IS NULL AND actual_tree IS NULL AND exit_code IS NULL
      AND duration_ms IS NULL AND reason_code IS NULL AND receipt IS NULL
      AND delivery_status IS NULL AND settled_at IS NULL)
    OR (status = 'succeeded' AND actual_commit IS NOT NULL AND actual_tree = candidate_tree
      AND receipt IS NOT NULL AND delivery_status = 'succeeded' AND settled_at IS NOT NULL)
    OR (status = 'no_change' AND actual_commit = expected_head AND actual_tree IS NOT NULL
      AND receipt IS NOT NULL AND delivery_status = 'succeeded' AND settled_at IS NOT NULL)
    OR (status = 'failed' AND receipt IS NOT NULL AND delivery_status = 'failed' AND settled_at IS NOT NULL)
    OR (status = 'unknown' AND actual_commit IS NULL AND actual_tree IS NULL
      AND receipt IS NOT NULL AND delivery_status = 'pending' AND settled_at IS NOT NULL)
  ),
  CONSTRAINT git_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_fk FOREIGN KEY (repository_binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_same_project_fk FOREIGN KEY (project_id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX git_operations_project_id_id_unique ON git_operations (project_id, id);
CREATE INDEX git_operations_project_feature_status_index ON git_operations (project_id, feature_id, status);
CREATE INDEX git_operations_project_run_index ON git_operations (project_id, run_id);
CREATE INDEX git_operations_project_intent_index ON git_operations (project_id, intent_digest);

CREATE TRIGGER git_operations_insert_pending BEFORE INSERT ON git_operations
WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'git operation must start pending'); END;

CREATE TRIGGER git_operations_attempt_identity_check BEFORE INSERT ON git_operations
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM attempts
  WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id
    AND attempts.feature_id = NEW.feature_id AND attempts.run_id = NEW.run_id
    AND attempts.execution_version = NEW.execution_version
)
BEGIN SELECT RAISE(ABORT, 'git operation attempt identity mismatch'); END;

CREATE TRIGGER git_operations_intent_immutable BEFORE UPDATE ON git_operations
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.execution_version IS NOT OLD.execution_version
  OR NEW.operation_type IS NOT OLD.operation_type
  OR NEW.repository_binding_id IS NOT OLD.repository_binding_id
  OR NEW.repo_identity IS NOT OLD.repo_identity OR NEW.worktree_path IS NOT OLD.worktree_path
  OR NEW.expected_head IS NOT OLD.expected_head OR NEW.candidate_tree IS NOT OLD.candidate_tree
  OR NEW.code_digest IS NOT OLD.code_digest
  OR NEW.verification_refs IS NOT OLD.verification_refs
  OR NEW.approval_refs IS NOT OLD.approval_refs
  OR NEW.message IS NOT OLD.message
  OR NEW.identity_name IS NOT OLD.identity_name OR NEW.identity_email IS NOT OLD.identity_email
  OR NEW.delivery_policy_digest IS NOT OLD.delivery_policy_digest
  OR NEW.runtime_source IS NOT OLD.runtime_source
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.host_instance_id IS NOT OLD.host_instance_id
  OR NEW.intent_digest IS NOT OLD.intent_digest
  OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'git operation intent is immutable'); END;

CREATE TRIGGER git_operations_terminal_immutable BEFORE UPDATE ON git_operations
WHEN OLD.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'git operation is terminal'); END;
`;

/**
 * P03-9 / F-001 Task 边界暂停意图（迁移 v27）。
 *
 * 仅追加两列，复用既有 status/reason/revision：
 * - pause_requested_at 记录用户显式暂停意图的持久时刻（NULL 表示未请求）；
 *   意图在活动 Attempt 收尾后仍保留，避免验证/审批路径把 Run 自动恢复 running；
 * - 不改写既有 CHECK/索引/触发器，不清预算、不改 deadline、不删除代码；
 * - 历史迁移 checksum 不变；空库与前序 v26 库均按顺序应用本迁移。
 */
const MIGRATION_027_SQL = `
ALTER TABLE execution_batches ADD COLUMN pause_requested_at INTEGER
  CONSTRAINT execution_batches_pause_requested_at_non_negative_check
  CHECK (pause_requested_at IS NULL OR (typeof(pause_requested_at) = 'integer' AND pause_requested_at >= 1));

ALTER TABLE runs ADD COLUMN pause_requested_at INTEGER
  CONSTRAINT runs_pause_requested_at_non_negative_check
  CHECK (pause_requested_at IS NULL OR (typeof(pause_requested_at) = 'integer' AND pause_requested_at >= 1));
`;


/**
 * P03-9 / F-002 Run/Batch 取消意图的持久停止 operation（迁移 v28）。
 *
 * 取消命令在短事务内把目标置为 cancelling（有活动执行/占用）或 cancelled
 * （无活动且占用确认安全），并关联一条本表 operation。operation 的身份
 * （project/command/target/run/batch/reason/created_at）不可变；status 只允许
 * stopping → stopped/uncertain。partial unique index 保证同一目标至多一条活动
 * operation，避免重复取消创建第二个停止身份。
 *
 * 不新增业务表或改写既有表/索引/CHECK；历史迁移 checksum 不变。
 */
const MIGRATION_028_SQL = `
CREATE TABLE execution_stop_operations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  run_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  settled_at INTEGER,
  CONSTRAINT execution_stop_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT execution_stop_operations_target_kind_check CHECK (target_kind IN ('run','batch')),
  CONSTRAINT execution_stop_operations_status_check CHECK (status IN ('stopping','stopped','uncertain')),
  CONSTRAINT execution_stop_operations_reason_check CHECK (reason = 'user_cancel'),
  CONSTRAINT execution_stop_operations_target_shape_check CHECK (
    (target_kind = 'run' AND run_id = target_id) OR (target_kind = 'batch' AND run_id IS NULL)
  ),
  CONSTRAINT execution_stop_operations_times_check CHECK (
    typeof(created_at) = 'integer' AND created_at >= 1
    AND typeof(updated_at) = 'integer' AND updated_at >= 1
    AND typeof(requested_at) = 'integer' AND requested_at >= 1
    AND (settled_at IS NULL OR (typeof(settled_at) = 'integer' AND settled_at >= requested_at))
  ),
  CONSTRAINT execution_stop_operations_command_check CHECK (length(command_id) > 0 AND length(command_id) <= 128),
  CONSTRAINT execution_stop_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_stop_operations_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT execution_stop_operations_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX execution_stop_operations_project_id_id_unique ON execution_stop_operations (project_id, id);
CREATE UNIQUE INDEX execution_stop_operations_project_command_unique ON execution_stop_operations (project_id, command_id);
CREATE UNIQUE INDEX execution_stop_operations_active_target_unique ON execution_stop_operations (project_id, target_kind, target_id)
  WHERE status IN ('stopping', 'uncertain');
CREATE INDEX execution_stop_operations_target_index ON execution_stop_operations (project_id, target_kind, target_id, requested_at);
CREATE TRIGGER execution_stop_operations_identity_immutable BEFORE UPDATE ON execution_stop_operations
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.command_id IS NOT OLD.command_id OR NEW.target_kind IS NOT OLD.target_kind
  OR NEW.target_id IS NOT OLD.target_id OR NEW.batch_id IS NOT OLD.batch_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.reason IS NOT OLD.reason
  OR NEW.requested_at IS NOT OLD.requested_at
BEGIN SELECT RAISE(ABORT, 'execution stop operation identity is immutable'); END;
`;

/**
 * P03-9 / F-003 停止证据关联（迁移 v29）。
 *
 * 取消意图/停止 operation 已在 v28 持久化；本迁移只追加证据引用与核验结果列，
 * 供停止控制在同一 operation 上 CAS 写入 stopped/uncertain、证据 Artifact、
 * 实际强制停止情况与核验时刻。既有表/索引/触发器/CHECK 与历史 checksum 不变。
 */
const MIGRATION_029_SQL = `
ALTER TABLE execution_stop_operations ADD COLUMN evidence_ref TEXT
  CONSTRAINT execution_stop_operations_evidence_ref_check
  CHECK (evidence_ref IS NULL OR (length(evidence_ref) > 0 AND length(evidence_ref) <= 128));

ALTER TABLE execution_stop_operations ADD COLUMN stop_confirmed INTEGER
  CONSTRAINT execution_stop_operations_stop_confirmed_check
  CHECK (stop_confirmed IS NULL OR stop_confirmed IN (0, 1));

ALTER TABLE execution_stop_operations ADD COLUMN forced INTEGER
  CONSTRAINT execution_stop_operations_forced_check
  CHECK (forced IS NULL OR forced IN (0, 1));

ALTER TABLE execution_stop_operations ADD COLUMN checked_at INTEGER
  CONSTRAINT execution_stop_operations_checked_at_check
  CHECK (checked_at IS NULL OR (typeof(checked_at) = 'integer' AND checked_at >= 1));
`;

/** v30: 重建 CHECK，原样复制历史行及 rowid，再恢复全部既有索引/触发器/外键。
 * 必须事务外关闭外键：DROP 的隐式 DELETE 不能靠 defer_foreign_keys 抵消。
 * migrator 在提交前执行全库 foreign_key_check，失败回滚并恢复 foreign_keys。
 */
const MIGRATION_030_SQL = `
CREATE TABLE git_operations_v30 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT,
  execution_version INTEGER NOT NULL,
  operation_type TEXT NOT NULL,
  repository_binding_id TEXT NOT NULL,
  repo_identity TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  expected_head TEXT NOT NULL,
  candidate_tree TEXT NOT NULL,
  code_digest TEXT NOT NULL,
  verification_refs TEXT NOT NULL,
  approval_refs TEXT NOT NULL,
  message TEXT NOT NULL,
  identity_name TEXT NOT NULL,
  identity_email TEXT NOT NULL,
  delivery_policy_digest TEXT NOT NULL,
  runtime_source TEXT,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  actual_commit TEXT,
  actual_tree TEXT,
  exit_code INTEGER,
  duration_ms INTEGER,
  reason_code TEXT,
  receipt TEXT,
  delivery_status TEXT,
  settled_at INTEGER,
  CONSTRAINT git_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT git_operations_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT git_operations_type_check CHECK (operation_type IN ('feature_final_commit', 'task_commit')),
  CONSTRAINT git_operations_task_attempt_check CHECK (operation_type <> 'task_commit' OR attempt_id IS NOT NULL),
  CONSTRAINT git_operations_oid_check CHECK (
    (length(expected_head) IN (40, 64) AND expected_head NOT GLOB '*[^0-9a-f]*')
    AND (length(candidate_tree) IN (40, 64) AND candidate_tree NOT GLOB '*[^0-9a-f]*')
    AND (actual_commit IS NULL OR (length(actual_commit) IN (40, 64) AND actual_commit NOT GLOB '*[^0-9a-f]*'))
    AND (actual_tree IS NULL OR (length(actual_tree) IN (40, 64) AND actual_tree NOT GLOB '*[^0-9a-f]*'))
  ),
  CONSTRAINT git_operations_digest_check CHECK (
    length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'
    AND length(delivery_policy_digest) = 64 AND delivery_policy_digest NOT GLOB '*[^0-9a-f]*'
    AND length(intent_digest) = 64 AND intent_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT git_operations_refs_check CHECK (
    json_valid(verification_refs) AND json_type(verification_refs) = 'array'
    AND json_valid(approval_refs) AND json_type(approval_refs) = 'array'
  ),
  CONSTRAINT git_operations_message_check CHECK (length(trim(message)) > 0 AND length(message) <= 16384),
  CONSTRAINT git_operations_identity_check CHECK (length(trim(identity_name)) > 0 AND length(trim(identity_email)) > 0),
  CONSTRAINT git_operations_runtime_check CHECK (runtime_source IS NULL OR (json_valid(runtime_source) AND json_type(runtime_source) = 'object')),
  CONSTRAINT git_operations_status_check CHECK (status IN ('pending', 'succeeded', 'no_change', 'failed', 'unknown')),
  CONSTRAINT git_operations_delivery_status_check CHECK (delivery_status IS NULL OR delivery_status IN ('not_requested', 'pending', 'succeeded', 'failed')),
  CONSTRAINT git_operations_exit_check CHECK (exit_code IS NULL OR (typeof(exit_code) = 'integer' AND exit_code >= 0)),
  CONSTRAINT git_operations_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT git_operations_reason_check CHECK (reason_code IS NULL OR reason_code GLOB '[a-z]*' AND length(reason_code) <= 64 AND reason_code NOT GLOB '*[^a-z0-9_]*'),
  CONSTRAINT git_operations_receipt_check CHECK (receipt IS NULL OR (json_valid(receipt) AND json_type(receipt) = 'object')),
  CONSTRAINT git_operations_times_check CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND (settled_at IS NULL OR (typeof(settled_at) = 'integer' AND settled_at >= 0))
  ),
  CONSTRAINT git_operations_terminal_shape_check CHECK (
    (status = 'pending' AND actual_commit IS NULL AND actual_tree IS NULL AND exit_code IS NULL
      AND duration_ms IS NULL AND reason_code IS NULL AND receipt IS NULL
      AND delivery_status IS NULL AND settled_at IS NULL)
    OR (status = 'succeeded' AND actual_commit IS NOT NULL AND actual_tree = candidate_tree
      AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type = 'task_commit' THEN 'not_requested' ELSE 'succeeded' END AND settled_at IS NOT NULL)
    OR (status = 'no_change' AND actual_commit = expected_head AND actual_tree IS NOT NULL
      AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type = 'task_commit' THEN 'not_requested' ELSE 'succeeded' END AND settled_at IS NOT NULL)
    OR (status = 'failed' AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type = 'task_commit' THEN 'not_requested' ELSE 'failed' END AND settled_at IS NOT NULL)
    OR (status = 'unknown' AND actual_commit IS NULL AND actual_tree IS NULL
      AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type = 'task_commit' THEN 'not_requested' ELSE 'pending' END AND settled_at IS NOT NULL)
  ),
  CONSTRAINT git_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_fk FOREIGN KEY (repository_binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_same_project_fk FOREIGN KEY (project_id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT
);

INSERT INTO git_operations_v30 (rowid, id, created_at, updated_at, revision, project_id, feature_id, run_id, attempt_id, execution_version, operation_type, repository_binding_id, repo_identity, worktree_path, expected_head, candidate_tree, code_digest, verification_refs, approval_refs, message, identity_name, identity_email, delivery_policy_digest, runtime_source, owner_id, host_instance_id, intent_digest, status, actual_commit, actual_tree, exit_code, duration_ms, reason_code, receipt, delivery_status, settled_at)
SELECT rowid, id, created_at, updated_at, revision, project_id, feature_id, run_id, attempt_id, execution_version, operation_type, repository_binding_id, repo_identity, worktree_path, expected_head, candidate_tree, code_digest, verification_refs, approval_refs, message, identity_name, identity_email, delivery_policy_digest, runtime_source, owner_id, host_instance_id, intent_digest, status, actual_commit, actual_tree, exit_code, duration_ms, reason_code, receipt, delivery_status, settled_at FROM git_operations;
DROP TABLE git_operations;
ALTER TABLE git_operations_v30 RENAME TO git_operations;

CREATE UNIQUE INDEX git_operations_project_id_id_unique ON git_operations (project_id, id);
CREATE INDEX git_operations_project_feature_status_index ON git_operations (project_id, feature_id, status);
CREATE INDEX git_operations_project_run_index ON git_operations (project_id, run_id);
CREATE INDEX git_operations_project_intent_index ON git_operations (project_id, intent_digest);

CREATE TRIGGER git_operations_insert_pending BEFORE INSERT ON git_operations
WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'git operation must start pending'); END;

CREATE TRIGGER git_operations_attempt_identity_check BEFORE INSERT ON git_operations
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM attempts
  WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id
    AND attempts.feature_id = NEW.feature_id AND attempts.run_id = NEW.run_id
    AND attempts.execution_version = NEW.execution_version
)
BEGIN SELECT RAISE(ABORT, 'git operation attempt identity mismatch'); END;

CREATE TRIGGER git_operations_intent_immutable BEFORE UPDATE ON git_operations
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.execution_version IS NOT OLD.execution_version
  OR NEW.operation_type IS NOT OLD.operation_type
  OR NEW.repository_binding_id IS NOT OLD.repository_binding_id
  OR NEW.repo_identity IS NOT OLD.repo_identity OR NEW.worktree_path IS NOT OLD.worktree_path
  OR NEW.expected_head IS NOT OLD.expected_head OR NEW.candidate_tree IS NOT OLD.candidate_tree
  OR NEW.code_digest IS NOT OLD.code_digest
  OR NEW.verification_refs IS NOT OLD.verification_refs
  OR NEW.approval_refs IS NOT OLD.approval_refs
  OR NEW.message IS NOT OLD.message
  OR NEW.identity_name IS NOT OLD.identity_name OR NEW.identity_email IS NOT OLD.identity_email
  OR NEW.delivery_policy_digest IS NOT OLD.delivery_policy_digest
  OR NEW.runtime_source IS NOT OLD.runtime_source
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.host_instance_id IS NOT OLD.host_instance_id
  OR NEW.intent_digest IS NOT OLD.intent_digest
  OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'git operation intent is immutable'); END;

CREATE TRIGGER git_operations_terminal_immutable BEFORE UPDATE ON git_operations
WHEN OLD.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'git operation is terminal'); END;

CREATE TRIGGER git_operations_task_identity_check BEFORE INSERT ON git_operations
WHEN NEW.operation_type = 'task_commit' AND NOT EXISTS (
  SELECT 1 FROM attempts a
  JOIN tasks t ON t.id = a.task_id AND t.project_id = a.project_id
    AND t.feature_id = a.feature_id AND t.execution_version = a.execution_version
  WHERE a.id = NEW.attempt_id AND a.project_id = NEW.project_id
    AND a.feature_id = NEW.feature_id AND a.run_id = NEW.run_id
    AND a.execution_version = NEW.execution_version
    AND a.owner_id = NEW.owner_id AND a.host_instance_id = NEW.host_instance_id
)
BEGIN SELECT RAISE(ABORT, 'task commit current identity mismatch'); END;
`;

const MIGRATION_032_SQL = `
-- v32 (P04-5 / F-001): bounded public Work recording indexes.
-- Bodies remain in ready Artifacts; these tables retain only identity, ordering,
-- provenance, bounded metadata and artifact references.
CREATE TABLE session_messages (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  session_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL, execution_version INTEGER NOT NULL,
  sequence INTEGER NOT NULL, event_id TEXT NOT NULL, message_key TEXT NOT NULL,
  kind TEXT NOT NULL, role TEXT NOT NULL,
  content_ref TEXT NOT NULL, content_hash TEXT NOT NULL, content_size_bytes INTEGER NOT NULL,
  content_locator TEXT NOT NULL, provider_message_id TEXT, tool_call_id TEXT,
  parent_tool_call_id TEXT, source TEXT NOT NULL, source_refs TEXT NOT NULL,
  attachment_refs TEXT NOT NULL, occurred_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0, redacted INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT session_messages_numeric_check CHECK ((typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991)
    AND (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991)
    AND (typeof(revision) = 'integer' AND revision BETWEEN 0 AND 9007199254740991)
    AND (typeof(execution_version) = 'integer' AND execution_version BETWEEN 0 AND 9007199254740991)
    AND (typeof(sequence) = 'integer' AND sequence BETWEEN 0 AND 9007199254740991)
    AND (typeof(content_size_bytes) = 'integer' AND content_size_bytes BETWEEN 0 AND 9007199254740991)
    AND (typeof(occurred_at) = 'integer' AND occurred_at BETWEEN 0 AND 9007199254740991)
    AND (typeof(recorded_at) = 'integer' AND recorded_at BETWEEN 0 AND 9007199254740991)),
  CONSTRAINT session_messages_bounds_check CHECK (length(event_id) <= 256 AND length(message_key) <= 256
    AND length(content_locator) BETWEEN 1 AND 1024
    AND (provider_message_id IS NULL OR length(provider_message_id) BETWEEN 1 AND 256)
    AND (tool_call_id IS NULL OR length(tool_call_id) BETWEEN 1 AND 256)
    AND (parent_tool_call_id IS NULL OR length(parent_tool_call_id) BETWEEN 1 AND 256)
    AND length(CAST(source_refs AS BLOB)) <= 65536 AND length(CAST(attachment_refs AS BLOB)) <= 65536),
  CONSTRAINT session_messages_tool_check CHECK ((kind NOT IN ('tool_started','tool_finished') OR tool_call_id IS NOT NULL)
    AND (parent_tool_call_id IS NULL OR (tool_call_id IS NOT NULL AND parent_tool_call_id <> tool_call_id))),
  CONSTRAINT session_messages_revision_check CHECK (revision >= 1),
  CONSTRAINT session_messages_execution_version_check CHECK (execution_version >= 1),
  CONSTRAINT session_messages_sequence_check CHECK (sequence >= 1),
  CONSTRAINT session_messages_text_check CHECK (length(event_id) > 0 AND length(message_key) > 0
    AND length(invocation_id) > 0 AND length(kind) > 0 AND length(role) > 0),
  CONSTRAINT session_messages_kind_check CHECK (kind IN ('message','tool_started','tool_finished','error','final_result','attachment')),
  CONSTRAINT session_messages_role_check CHECK (role IN ('system','user','assistant','tool','error','result')),
  CONSTRAINT session_messages_source_check CHECK (source IN ('live','native','recovered','mixed')),
  CONSTRAINT session_messages_content_size_check CHECK (content_size_bytes >= 0),
  CONSTRAINT session_messages_timestamp_check CHECK (created_at >= 0 AND updated_at >= 0
    AND occurred_at >= 0 AND recorded_at >= occurred_at),
  CONSTRAINT session_messages_boolean_check CHECK (truncated IN (0,1) AND redacted IN (0,1)),
  CONSTRAINT session_messages_source_refs_check CHECK (json_valid(source_refs) AND json_type(source_refs) = 'array'
    AND json_array_length(source_refs) <= 16),
  CONSTRAINT session_messages_attachment_refs_check CHECK (json_valid(attachment_refs) AND json_type(attachment_refs) = 'array'
    AND json_array_length(attachment_refs) <= 32),
  CONSTRAINT session_messages_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT session_messages_session_fk FOREIGN KEY (project_id, session_id) REFERENCES sessions (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT session_messages_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT session_messages_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT session_messages_content_artifact_fk FOREIGN KEY (project_id, content_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX session_messages_project_id_id_unique ON session_messages (project_id, id);
CREATE UNIQUE INDEX session_messages_session_sequence_unique ON session_messages (session_id, sequence);
CREATE UNIQUE INDEX session_messages_session_message_key_unique ON session_messages (session_id, message_key);
CREATE UNIQUE INDEX session_messages_project_event_unique ON session_messages (project_id, event_id);
CREATE INDEX session_messages_project_session_sequence_index ON session_messages (project_id, session_id, sequence);

CREATE TRIGGER session_messages_scope_check BEFORE INSERT ON session_messages
WHEN NOT EXISTS (
  WITH RECURSIVE ancestry(id, parent_session_id, attempt_id) AS (
    SELECT id, parent_session_id, attempt_id FROM sessions
      WHERE project_id = NEW.project_id AND id = NEW.session_id AND kind = 'work'
    UNION
    SELECT s.id, s.parent_session_id, s.attempt_id FROM sessions s JOIN ancestry c ON s.id = c.parent_session_id
      WHERE s.project_id = NEW.project_id AND s.kind = 'work' AND c.attempt_id IS NULL
  )
  SELECT 1 FROM ancestry s JOIN attempts a ON a.id = s.attempt_id AND a.project_id = NEW.project_id
    WHERE a.id = NEW.attempt_id AND a.execution_version = NEW.execution_version AND a.run_id = NEW.run_id
      AND a.session_id = s.id AND a.invocation_id = NEW.invocation_id
)
BEGIN SELECT RAISE(ABORT, 'session message scope identity mismatch'); END;
CREATE TRIGGER session_messages_immutable BEFORE UPDATE ON session_messages
BEGIN SELECT RAISE(ABORT, 'session message index is immutable'); END;
CREATE TRIGGER session_messages_content_ready_insert BEFORE INSERT ON session_messages
WHEN NOT EXISTS (
  SELECT 1 FROM artifacts a WHERE a.project_id = NEW.project_id AND a.id = NEW.content_ref
    AND a.status = 'ready' AND a.content_hash = NEW.content_hash
    AND a.size_bytes = NEW.content_size_bytes AND a.storage_locator = NEW.content_locator
)
OR EXISTS (
  SELECT 1 FROM json_each(NEW.attachment_refs) r WHERE NOT EXISTS (
    SELECT 1 FROM artifacts a WHERE a.project_id = NEW.project_id
      AND a.id = json_extract(r.value, '$.artifactId') AND a.status = 'ready'
      AND a.content_hash = json_extract(r.value, '$.contentHash')
      AND a.size_bytes = json_extract(r.value, '$.sizeBytes')
      AND a.storage_locator = json_extract(r.value, '$.locator'))
)
BEGIN SELECT RAISE(ABORT, 'session message artifact identity mismatch or artifact is not ready'); END;


CREATE TABLE recording_manifests (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  session_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL, execution_version INTEGER NOT NULL, version INTEGER NOT NULL,
  manifest_ref TEXT, manifest_hash TEXT, manifest_size_bytes INTEGER, manifest_locator TEXT,
  watermark INTEGER, final_sequence INTEGER,
  sequence_reconciliation TEXT NOT NULL, coverage TEXT NOT NULL, source TEXT NOT NULL,
  scope TEXT NOT NULL, missing_reasons TEXT NOT NULL, diagnostics TEXT NOT NULL,
  truncation TEXT NOT NULL, redaction TEXT NOT NULL, sdk_version TEXT, format_version TEXT NOT NULL,
  native_ref TEXT, unknown_event_count INTEGER, finalized INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT recording_manifests_numeric_check CHECK ((typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991)
    AND (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991)
    AND (typeof(revision) = 'integer' AND revision BETWEEN 0 AND 9007199254740991)
    AND (typeof(execution_version) = 'integer' AND execution_version BETWEEN 0 AND 9007199254740991)
    AND (typeof(version) = 'integer' AND version BETWEEN 0 AND 9007199254740991)
    AND (watermark IS NULL OR (typeof(watermark) = 'integer' AND watermark BETWEEN 0 AND 9007199254740991))
    AND (final_sequence IS NULL OR (typeof(final_sequence) = 'integer' AND final_sequence BETWEEN 0 AND 9007199254740991))
    AND (unknown_event_count IS NULL OR (typeof(unknown_event_count) = 'integer' AND unknown_event_count BETWEEN 0 AND 9007199254740991))
    AND (manifest_size_bytes IS NULL OR (typeof(manifest_size_bytes) = 'integer' AND manifest_size_bytes BETWEEN 0 AND 9007199254740991))),
  CONSTRAINT recording_manifests_ref_shape_check CHECK ((manifest_ref IS NULL AND manifest_hash IS NULL AND manifest_size_bytes IS NULL AND manifest_locator IS NULL)
    OR (manifest_ref IS NOT NULL AND manifest_hash IS NOT NULL AND manifest_size_bytes IS NOT NULL AND manifest_locator IS NOT NULL)),
  CONSTRAINT recording_manifests_bounds_check CHECK (length(format_version) BETWEEN 1 AND 128
    AND (sdk_version IS NULL OR length(sdk_version) BETWEEN 1 AND 128)
    AND length(CAST(scope AS BLOB)) <= 65536 AND length(CAST(missing_reasons AS BLOB)) <= 65536
    AND length(CAST(diagnostics AS BLOB)) <= 65536 AND length(CAST(truncation AS BLOB)) <= 65536
    AND length(CAST(redaction AS BLOB)) <= 65536
    AND (native_ref IS NULL OR length(CAST(native_ref AS BLOB)) <= 2048)),
  CONSTRAINT recording_manifests_honest_check CHECK ((coverage = 'complete' OR json_array_length(missing_reasons) > 0)
    AND (coverage <> 'complete' OR (unknown_event_count IS 0 AND json_extract(truncation, '$.applied') IS 0
      AND (finalized = 0 OR sequence_reconciliation = 'match')))
    AND (sequence_reconciliation <> 'match' OR (watermark IS NOT NULL AND final_sequence IS NOT NULL AND watermark = final_sequence))),
  CONSTRAINT recording_manifests_revision_check CHECK (revision >= 1),
  CONSTRAINT recording_manifests_version_check CHECK (version >= 1 AND execution_version >= 1),
  CONSTRAINT recording_manifests_watermark_check CHECK (watermark IS NULL OR watermark >= 0),
  CONSTRAINT recording_manifests_final_sequence_check CHECK (final_sequence IS NULL OR final_sequence >= 0),
  CONSTRAINT recording_manifests_watermark_order_check CHECK (watermark IS NULL OR final_sequence IS NULL OR watermark <= final_sequence),
  CONSTRAINT recording_manifests_reconciliation_check CHECK (sequence_reconciliation IN ('match','mismatch','not_available')),
  CONSTRAINT recording_manifests_coverage_check CHECK (coverage IN ('complete','partial','failed')),
  CONSTRAINT recording_manifests_source_check CHECK (source IN ('live','native','recovered','mixed')),
  CONSTRAINT recording_manifests_json_check CHECK (json_valid(scope) AND json_type(scope) = 'object'
    AND json_valid(missing_reasons) AND json_type(missing_reasons) = 'array' AND json_array_length(missing_reasons) <= 32
    AND json_valid(diagnostics) AND json_type(diagnostics) = 'array' AND json_array_length(diagnostics) <= 32
    AND json_valid(truncation) AND json_type(truncation) = 'object'
    AND json_valid(redaction) AND json_type(redaction) = 'object'),
  CONSTRAINT recording_manifests_complete_shape_check CHECK (coverage <> 'complete' OR json_array_length(missing_reasons) = 0),
  CONSTRAINT recording_manifests_boolean_check CHECK (finalized IN (0,1)),
  CONSTRAINT recording_manifests_unknown_count_check CHECK (unknown_event_count IS NULL OR unknown_event_count >= 0),
  CONSTRAINT recording_manifests_time_check CHECK (created_at >= 0 AND updated_at >= 0),
  CONSTRAINT recording_manifests_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT recording_manifests_session_fk FOREIGN KEY (project_id, session_id) REFERENCES sessions (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT recording_manifests_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT recording_manifests_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT recording_manifests_artifact_fk FOREIGN KEY (project_id, manifest_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX recording_manifests_project_id_id_unique ON recording_manifests (project_id, id);
CREATE UNIQUE INDEX recording_manifests_session_version_unique ON recording_manifests (session_id, version);
CREATE INDEX recording_manifests_project_session_version_index ON recording_manifests (project_id, session_id, version);

CREATE TRIGGER recording_manifests_scope_check BEFORE INSERT ON recording_manifests
WHEN NOT EXISTS (
  WITH RECURSIVE ancestry(id, parent_session_id, attempt_id) AS (
    SELECT id, parent_session_id, attempt_id FROM sessions
      WHERE project_id = NEW.project_id AND id = NEW.session_id AND kind = 'work'
    UNION
    SELECT s.id, s.parent_session_id, s.attempt_id FROM sessions s JOIN ancestry c ON s.id = c.parent_session_id
      WHERE s.project_id = NEW.project_id AND s.kind = 'work' AND c.attempt_id IS NULL
  )
  SELECT 1 FROM ancestry s JOIN attempts a ON a.id = s.attempt_id AND a.project_id = NEW.project_id
    WHERE a.id = NEW.attempt_id AND a.execution_version = NEW.execution_version AND a.run_id = NEW.run_id
      AND a.session_id = s.id AND a.invocation_id = NEW.invocation_id
)
BEGIN SELECT RAISE(ABORT, 'recording manifest scope identity mismatch'); END;
CREATE TRIGGER recording_manifests_immutable BEFORE UPDATE ON recording_manifests
BEGIN SELECT RAISE(ABORT, 'recording manifest index is immutable'); END;
CREATE TRIGGER recording_manifests_artifact_ready_insert BEFORE INSERT ON recording_manifests
WHEN NEW.manifest_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM artifacts a WHERE a.project_id = NEW.project_id AND a.id = NEW.manifest_ref AND a.status = 'ready'
    AND a.content_hash = NEW.manifest_hash AND a.size_bytes = NEW.manifest_size_bytes
    AND a.storage_locator = NEW.manifest_locator
)
BEGIN SELECT RAISE(ABORT, 'recording manifest artifact identity mismatch or artifact is not ready'); END;
CREATE TRIGGER recording_manifests_watermark_guard BEFORE INSERT ON recording_manifests
WHEN (NEW.watermark > 0 AND NOT EXISTS (
  SELECT 1 FROM session_messages m WHERE m.session_id = NEW.session_id AND m.sequence = NEW.watermark
)) OR (NEW.coverage = 'complete' AND NEW.watermark IS NOT NULL AND NEW.watermark <> (
  SELECT COUNT(*) FROM session_messages m WHERE m.session_id = NEW.session_id AND m.sequence <= NEW.watermark
)) OR EXISTS (SELECT 1 FROM recording_manifests old WHERE old.session_id = NEW.session_id
  AND (old.version >= NEW.version OR (old.watermark IS NOT NULL AND (NEW.watermark IS NULL OR old.watermark > NEW.watermark))))
BEGIN SELECT RAISE(ABORT, 'recording manifest version or durable watermark mismatch'); END;

${WORK_RECORDING_V32_JSON_GUARDS_SQL}
`;


/**
 * P04-9 / F-001（迁移 v33）：Run 级持久派发认领与单执行槽位。
 *
 * 只新增既有结构无法表达的三件事实：Run 级认领代次（owner/host/claimVersion）、
 * 槽位归属（slot_index + claim 身份）与恢复关联（origin/resumed_from_*）。
 * `runs` 的 queued/控制/终态仍唯一表达业务状态；本迁移不新建 Task/预算状态机，
 * 不把 `work_key` 作为队列唯一键，也不改动 v1–v32 任何 SQL/checksum。
 *
 * 迁移不自动认领、不释放或隔离既有 workspace_leases：旧活动/隔离占用保持原样，
 * 旧 queued Run 仍按 `runs.status` 可被后续补扫。
 */
const MIGRATION_033_SQL = `
CREATE TABLE run_dispatch_claims (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL,
  origin TEXT NOT NULL,
  resumed_from_claim_id TEXT,
  resumed_from_claim_version INTEGER,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'held',
  reason TEXT,
  settled_at INTEGER,
  CONSTRAINT run_dispatch_claims_revision_check CHECK (revision >= 1),
  CONSTRAINT run_dispatch_claims_version_check CHECK (typeof(claim_version) = 'integer' AND claim_version >= 1),
  CONSTRAINT run_dispatch_claims_origin_check CHECK (origin IN ('dispatch', 'resume')),
  CONSTRAINT run_dispatch_claims_state_check CHECK (state IN ('held', 'released', 'quarantined')),
  CONSTRAINT run_dispatch_claims_owner_check CHECK (length(owner_id) BETWEEN 1 AND 128 AND length(host_instance_id) BETWEEN 1 AND 128),
  CONSTRAINT run_dispatch_claims_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(acquired_at) = 'integer' AND acquired_at >= 1
    AND typeof(lease_until) = 'integer' AND lease_until >= acquired_at),
  CONSTRAINT run_dispatch_claims_generation_check CHECK (
    (origin = 'dispatch' AND claim_version = 1
      AND resumed_from_claim_id IS NULL AND resumed_from_claim_version IS NULL)
    OR (origin = 'resume' AND resumed_from_claim_id IS NOT NULL AND resumed_from_claim_version IS NOT NULL
      AND resumed_from_claim_version = claim_version - 1)),
  CONSTRAINT run_dispatch_claims_settlement_check CHECK (
    (state = 'held' AND settled_at IS NULL AND reason IS NULL)
    OR (state = 'quarantined' AND settled_at IS NOT NULL AND settled_at >= acquired_at
      AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 512)
    OR (state = 'released' AND settled_at IS NOT NULL AND settled_at >= acquired_at
      AND (reason IS NULL OR length(reason) BETWEEN 1 AND 512))),
  CONSTRAINT run_dispatch_claims_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT run_dispatch_claims_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT run_dispatch_claims_feature_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT run_dispatch_claims_lineage_fk FOREIGN KEY (project_id, resumed_from_claim_id) REFERENCES run_dispatch_claims (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX run_dispatch_claims_project_id_id_unique ON run_dispatch_claims (project_id, id);
CREATE UNIQUE INDEX run_dispatch_claims_run_version_unique ON run_dispatch_claims (project_id, run_id, claim_version);
CREATE UNIQUE INDEX run_dispatch_claims_active_run_unique ON run_dispatch_claims (project_id, run_id)
  WHERE state IN ('held', 'quarantined');
CREATE INDEX run_dispatch_claims_project_state_index ON run_dispatch_claims (project_id, state, acquired_at);

CREATE TRIGGER run_dispatch_claims_insert_scope_check BEFORE INSERT ON run_dispatch_claims
WHEN NOT EXISTS (
  SELECT 1 FROM runs r WHERE r.project_id = NEW.project_id AND r.id = NEW.run_id
    AND r.feature_id = NEW.feature_id
    AND r.status IN ('queued', 'running', 'paused', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'run dispatch claim scope or run state mismatch'); END;
CREATE TRIGGER run_dispatch_claims_lineage_check BEFORE INSERT ON run_dispatch_claims
WHEN NEW.origin = 'resume' AND NOT EXISTS (
  SELECT 1 FROM run_dispatch_claims p WHERE p.project_id = NEW.project_id AND p.id = NEW.resumed_from_claim_id
    AND p.run_id = NEW.run_id AND p.feature_id = NEW.feature_id
    AND p.claim_version = NEW.resumed_from_claim_version AND p.state = 'released'
)
BEGIN SELECT RAISE(ABORT, 'run dispatch resume lineage mismatch or previous claim not released'); END;
CREATE TRIGGER run_dispatch_claims_identity_immutable BEFORE UPDATE ON run_dispatch_claims
WHEN NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.claim_version IS NOT OLD.claim_version OR NEW.origin IS NOT OLD.origin
  OR NEW.resumed_from_claim_id IS NOT OLD.resumed_from_claim_id
  OR NEW.resumed_from_claim_version IS NOT OLD.resumed_from_claim_version
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.host_instance_id IS NOT OLD.host_instance_id
  OR NEW.acquired_at IS NOT OLD.acquired_at
BEGIN SELECT RAISE(ABORT, 'run dispatch claim identity is immutable'); END;
CREATE TRIGGER run_dispatch_claims_transition_check BEFORE UPDATE ON run_dispatch_claims
WHEN (OLD.state = 'released' AND NEW.state <> 'released')
  OR (OLD.state = 'quarantined' AND NEW.state = 'held')
BEGIN SELECT RAISE(ABORT, 'illegal run dispatch claim state transition'); END;

CREATE TABLE execution_slot_claims (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  slot_index INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  claim_version INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'held',
  reason TEXT,
  released_at INTEGER,
  CONSTRAINT execution_slot_claims_revision_check CHECK (revision >= 1),
  CONSTRAINT execution_slot_claims_slot_check CHECK (typeof(slot_index) = 'integer' AND slot_index >= 0),
  CONSTRAINT execution_slot_claims_version_check CHECK (typeof(claim_version) = 'integer' AND claim_version >= 1),
  CONSTRAINT execution_slot_claims_state_check CHECK (state IN ('held', 'quarantined', 'released')),
  CONSTRAINT execution_slot_claims_owner_check CHECK (length(owner_id) BETWEEN 1 AND 128 AND length(host_instance_id) BETWEEN 1 AND 128),
  CONSTRAINT execution_slot_claims_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(acquired_at) = 'integer' AND acquired_at >= 1
    AND typeof(lease_until) = 'integer' AND lease_until >= acquired_at),
  CONSTRAINT execution_slot_claims_settlement_check CHECK (
    (state = 'held' AND released_at IS NULL AND reason IS NULL)
    OR (state = 'quarantined' AND released_at IS NULL
      AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 512)
    OR (state = 'released' AND released_at IS NOT NULL AND released_at >= acquired_at
      AND (reason IS NULL OR length(reason) BETWEEN 1 AND 512))),
  CONSTRAINT execution_slot_claims_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_slot_claims_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT execution_slot_claims_claim_fk FOREIGN KEY (project_id, claim_id) REFERENCES run_dispatch_claims (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX execution_slot_claims_active_slot_unique ON execution_slot_claims (slot_index)
  WHERE state IN ('held', 'quarantined');
CREATE UNIQUE INDEX execution_slot_claims_active_run_unique ON execution_slot_claims (project_id, run_id)
  WHERE state IN ('held', 'quarantined');
CREATE INDEX execution_slot_claims_project_state_index ON execution_slot_claims (project_id, state, acquired_at);

CREATE TRIGGER execution_slot_claims_claim_scope_check BEFORE INSERT ON execution_slot_claims
WHEN NOT EXISTS (
  SELECT 1 FROM run_dispatch_claims c
   WHERE c.project_id = NEW.project_id AND c.id = NEW.claim_id AND c.run_id = NEW.run_id
     AND c.feature_id = NEW.feature_id AND c.claim_version = NEW.claim_version
     AND c.owner_id = NEW.owner_id AND c.host_instance_id = NEW.host_instance_id
     AND c.state = 'held' AND c.lease_until >= NEW.lease_until
)
BEGIN SELECT RAISE(ABORT, 'execution slot claim identity mismatch'); END;
CREATE TRIGGER execution_slot_claims_identity_immutable BEFORE UPDATE ON execution_slot_claims
WHEN NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.slot_index IS NOT OLD.slot_index OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.claim_id IS NOT OLD.claim_id
  OR NEW.claim_version IS NOT OLD.claim_version OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.host_instance_id IS NOT OLD.host_instance_id OR NEW.acquired_at IS NOT OLD.acquired_at
BEGIN SELECT RAISE(ABORT, 'execution slot claim identity is immutable'); END;
CREATE TRIGGER execution_slot_claims_transition_check BEFORE UPDATE ON execution_slot_claims
WHEN (OLD.state = 'released' AND NEW.state <> 'released')
  OR (OLD.state = 'quarantined' AND NEW.state = 'held')
BEGIN SELECT RAISE(ABORT, 'illegal execution slot claim state transition'); END;

CREATE TRIGGER run_dispatch_claims_release_requires_slot_released BEFORE UPDATE ON run_dispatch_claims
WHEN NEW.state = 'released' AND OLD.state <> 'released' AND EXISTS (
  SELECT 1 FROM execution_slot_claims s WHERE s.project_id = NEW.project_id AND s.claim_id = NEW.id
    AND s.state IN ('held', 'quarantined')
)
BEGIN SELECT RAISE(ABORT, 'run dispatch claim release requires released slot'); END;
`;

/**
 * P05-1 / F-002（迁移 v35）：一次性规划上下文（planning_contexts）。
 *
 * 只持久绑定一次规划的身份与依据事实：Project/Phase/Feature、规划 Run
 * （Run.purpose=plan）、planning Task、candidateId、输入身份 inputDigest、目标
 * revision/计划摘要（应用候选时的 CAS 依据）、候选 Artifact/摘要（发布后写入，
 * 未生成时恒为 NULL）及后续决策/应用关联。预算/队列/Artifact 正文/审批决策正文
 * 一律复用既有设施，本表不复制，也不新建任何 Task/预算状态机。
 *
 * 入口约束：复合外键冻结同项目归属（project/phase/feature 三层一致、Run 属于
 * 同一 Feature、planning Task 属于同一 Feature）；(project_id, candidate_id) 与
 * (project_id, run_id) 唯一（单候选、单 Run 一上下文）；部分唯一索引限制同
 * Feature 同时只有一个活动规划（open/candidate_published）。
 *
 * 状态与写一次约束：状态枚举 CHECK 冻结 open/candidate_published/applied/
 * rejected/cancelled；候选形状 CHECK（open 无候选事实、发布后候选齐备）与决策
 * 一致性 CHECK（approved ⇒ applied+应用关联，rejected ⇒ 无应用关联）；身份列
 * 不可变触发器、候选绑定写一次触发器与决策写一次触发器作为防御纵深。
 * 迁移不改动 v1–v34 任何 SQL/checksum，也不自动创建规划 Run/Task。
 */
const MIGRATION_035_SQL = `
CREATE TABLE planning_contexts (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  planning_task_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  plan_digest TEXT,
  candidate_artifact_id TEXT,
  candidate_content_hash TEXT,
  candidate_digest TEXT,
  candidate_summary TEXT,
  status TEXT NOT NULL,
  decision TEXT,
  decision_reason TEXT,
  decided_at INTEGER,
  applied_revision INTEGER,
  applied_at INTEGER,
  CONSTRAINT planning_contexts_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND (decided_at IS NULL OR (typeof(decided_at) = 'integer' AND decided_at >= 1 AND decided_at >= created_at))
    AND (applied_at IS NULL OR (typeof(applied_at) = 'integer' AND applied_at >= 1 AND applied_at >= created_at))),
  CONSTRAINT planning_contexts_status_check CHECK (status IN ('open', 'candidate_published', 'applied', 'rejected', 'cancelled')),
  CONSTRAINT planning_contexts_digest_check CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'
    AND (plan_digest IS NULL OR (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^0-9a-f]*'))
    AND (candidate_digest IS NULL OR (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*'))
    AND (candidate_content_hash IS NULL OR (length(candidate_content_hash) = 64 AND candidate_content_hash NOT GLOB '*[^0-9a-f]*'))),
  CONSTRAINT planning_contexts_revision_check CHECK (typeof(target_revision) = 'integer' AND target_revision >= 1
    AND (applied_revision IS NULL OR (typeof(applied_revision) = 'integer' AND applied_revision >= 1))),
  CONSTRAINT planning_contexts_candidate_shape_check CHECK (
    (status = 'open' AND candidate_artifact_id IS NULL AND candidate_content_hash IS NULL
      AND candidate_digest IS NULL AND candidate_summary IS NULL)
    OR (status IN ('candidate_published', 'applied', 'rejected') AND candidate_artifact_id IS NOT NULL
      AND candidate_content_hash IS NOT NULL AND candidate_digest IS NOT NULL AND candidate_summary IS NOT NULL)
    OR status = 'cancelled'),
  CONSTRAINT planning_contexts_summary_check CHECK (candidate_summary IS NULL OR length(candidate_summary) BETWEEN 1 AND 2000),
  CONSTRAINT planning_contexts_decision_check CHECK (
    (decision IS NULL AND status IN ('open', 'candidate_published', 'cancelled'))
    OR (decision = 'approved' AND status = 'applied' AND decided_at IS NOT NULL
      AND applied_revision IS NOT NULL AND applied_at IS NOT NULL)
    OR (decision = 'rejected' AND status = 'rejected' AND decided_at IS NOT NULL
      AND applied_revision IS NULL AND applied_at IS NULL)),
  CONSTRAINT planning_contexts_decision_reason_check CHECK (decision_reason IS NULL OR length(decision_reason) BETWEEN 1 AND 512),
  CONSTRAINT planning_contexts_candidate_artifact_fk FOREIGN KEY (project_id, candidate_artifact_id) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_phase_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_feature_fk FOREIGN KEY (project_id, phase_id, feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_feature_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT planning_contexts_planning_task_fk FOREIGN KEY (feature_id, planning_task_id) REFERENCES tasks (feature_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX planning_contexts_candidate_unique ON planning_contexts (project_id, candidate_id);
CREATE UNIQUE INDEX planning_contexts_run_unique ON planning_contexts (project_id, run_id);
CREATE UNIQUE INDEX planning_contexts_feature_active_unique ON planning_contexts (feature_id)
  WHERE status IN ('open', 'candidate_published');
CREATE INDEX planning_contexts_project_updated_index ON planning_contexts (project_id, updated_at);

CREATE TRIGGER planning_contexts_identity_immutable BEFORE UPDATE ON planning_contexts
WHEN NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.phase_id IS NOT OLD.phase_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.planning_task_id IS NOT OLD.planning_task_id
  OR NEW.candidate_id IS NOT OLD.candidate_id OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.target_revision IS NOT OLD.target_revision OR NEW.plan_digest IS NOT OLD.plan_digest
  OR typeof(NEW.updated_at) <> 'integer' OR NEW.updated_at < OLD.updated_at
BEGIN SELECT RAISE(ABORT, 'planning context identity is immutable'); END;
CREATE TRIGGER planning_contexts_candidate_write_once BEFORE UPDATE ON planning_contexts
WHEN (NEW.candidate_artifact_id IS NOT OLD.candidate_artifact_id AND OLD.candidate_artifact_id IS NOT NULL)
  OR (NEW.candidate_content_hash IS NOT OLD.candidate_content_hash AND OLD.candidate_content_hash IS NOT NULL)
  OR (NEW.candidate_digest IS NOT OLD.candidate_digest AND OLD.candidate_digest IS NOT NULL)
  OR (NEW.candidate_summary IS NOT OLD.candidate_summary AND OLD.candidate_summary IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'planning candidate binding is write-once'); END;
CREATE TRIGGER planning_contexts_decision_write_once BEFORE UPDATE ON planning_contexts
WHEN (NEW.decision IS NOT OLD.decision AND OLD.decision IS NOT NULL)
  OR (NEW.decision_reason IS NOT OLD.decision_reason AND OLD.decision_reason IS NOT NULL)
  OR (NEW.decided_at IS NOT OLD.decided_at AND OLD.decided_at IS NOT NULL)
  OR (NEW.applied_revision IS NOT OLD.applied_revision AND OLD.applied_revision IS NOT NULL)
  OR (NEW.applied_at IS NOT OLD.applied_at AND OLD.applied_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'planning decision is write-once'); END;
`;

/**
 * P04-9 / F-002（迁移 v34）：Run 已授权即持久执行意图。
 *
 * 只新增既有列无法表达的三件入队事实：第几次以何种授权来源登记（source）、
 * 授权身份摘要（authorization_digest）与可用于有界补扫的登记顺序
 * （enqueued_at）。Run 的 queued/控制/终态与不可变授权快照仍是唯一业务事实；
 * 本表不新建 Task/预算状态机，不按 Task 数量复制行，也不用 `work_key` 作唯一键
 * （显式重试的新 Run 天然有独立意图）。
 *
 * 入口约束：insert trigger 在同一事务内重核项目 active、Run queued、Batch 未终态、
 * 同项目/同 Feature/同 Batch 归属；身份列由 trigger 冻结（仅插入）。
 * 迁移不自动入队、不认领、不唤醒、不启动 Runner，也不改动 v1–v33 任何 SQL。
 */
const MIGRATION_034_SQL = `
CREATE TABLE run_dispatch_intents (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  feature_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  source TEXT NOT NULL,
  authorization_digest TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  reason TEXT,
  CONSTRAINT run_dispatch_intents_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(enqueued_at) = 'integer' AND enqueued_at >= 1),
  CONSTRAINT run_dispatch_intents_source_check CHECK (source IN ('start', 'retry', 'resume', 'finalization_retry')),
  CONSTRAINT run_dispatch_intents_digest_check CHECK (length(authorization_digest) = 64
    AND authorization_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT run_dispatch_intents_reason_check CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 512),
  CONSTRAINT run_dispatch_intents_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT run_dispatch_intents_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT run_dispatch_intents_feature_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX run_dispatch_intents_run_unique ON run_dispatch_intents (project_id, run_id);
CREATE INDEX run_dispatch_intents_project_enqueued_index ON run_dispatch_intents (project_id, enqueued_at);

CREATE TRIGGER run_dispatch_intents_insert_scope_check BEFORE INSERT ON run_dispatch_intents
WHEN NOT EXISTS (
  SELECT 1 FROM runs r
    JOIN projects p ON p.id = r.project_id
    JOIN execution_batches b ON b.project_id = r.project_id AND b.id = r.batch_id
  WHERE r.project_id = NEW.project_id AND r.id = NEW.run_id
    AND r.feature_id = NEW.feature_id AND r.batch_id = NEW.batch_id
    AND r.status = 'queued' AND p.status = 'active'
    AND b.status IN ('queued', 'running')
)
BEGIN SELECT RAISE(ABORT, 'run dispatch intent scope or state mismatch'); END;
CREATE TRIGGER run_dispatch_intents_identity_immutable BEFORE UPDATE ON run_dispatch_intents
WHEN NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.batch_id IS NOT OLD.batch_id
  OR NEW.run_id IS NOT OLD.run_id OR NEW.source IS NOT OLD.source
  OR NEW.authorization_digest IS NOT OLD.authorization_digest
  OR NEW.enqueued_at IS NOT OLD.enqueued_at OR NEW.reason IS NOT OLD.reason
BEGIN SELECT RAISE(ABORT, 'run dispatch intent identity is immutable'); END;
`;

/**
 * v36: P05-1 / F-003 planning.start 接受回执（receipt v7）持久列。
 *
 * - command_receipts 重建（v10 同一方式）：追加 planning_task_id/candidate_id
 *   两列（v5/v6 恒 NULL），v7 关联 CHECK 冻结 operation='planning.start' +
 *   accepted + project scope + 四重身份非空 + operation_id = batch_id；
 * - 新增复合外键 (project_id, candidate_id) → planning_contexts(project_id,
 *   candidate_id)（v35 唯一索引）；既有 work_batch/work_run/baseline 外键与
 *   全部索引原样保留；既有行经 INSERT…SELECT 逐列保留（规划列 NULL）；
 * - 不触碰 v1–v35 任何其他表；不新建预算/队列/回执以外的新表。
 */
const MIGRATION_036_SQL = `
CREATE TABLE command_receipts_v36 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  project_id TEXT,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  operation_id TEXT,
  receipt_version INTEGER NOT NULL DEFAULT 5,
  baseline_operation_id TEXT GENERATED ALWAYS AS (CASE WHEN receipt_version = 5 THEN operation_id END) STORED,
  batch_id TEXT,
  run_id TEXT,
  planning_task_id TEXT,
  candidate_id TEXT,
  result_json TEXT,
  result_ref TEXT,
  error_code TEXT,
  error_message TEXT,
  error_details TEXT,
  issued_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  CONSTRAINT command_receipts_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_operation_fk FOREIGN KEY (baseline_operation_id) REFERENCES baseline_operations (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_baseline_same_project_fk FOREIGN KEY (project_id, baseline_operation_id) REFERENCES baseline_operations (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_work_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_work_run_fk FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_planning_context_fk FOREIGN KEY (project_id, candidate_id) REFERENCES planning_contexts (project_id, candidate_id) ON DELETE RESTRICT,
  CONSTRAINT command_receipts_scope_check CHECK ((scope_kind = 'project' AND project_id IS NOT NULL) OR (scope_kind IN ('registration','global') AND project_id IS NULL)),
  CONSTRAINT command_receipts_status_check CHECK (status IN ('completed','rejected','accepted')),
  CONSTRAINT command_receipts_completed_check CHECK (status <> 'completed' OR (result_json IS NOT NULL AND result_ref IS NOT NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_rejected_check CHECK (status <> 'rejected' OR (error_code IS NOT NULL AND result_json IS NULL)),
  CONSTRAINT command_receipts_accepted_check CHECK (status <> 'accepted' OR (operation_id IS NOT NULL AND result_json IS NULL AND result_ref IS NULL AND error_code IS NULL)),
  CONSTRAINT command_receipts_association_check CHECK (
    (receipt_version = 5 AND batch_id IS NULL AND run_id IS NULL AND planning_task_id IS NULL AND candidate_id IS NULL) OR
    (receipt_version = 6 AND operation = 'execution.start' AND status = 'accepted' AND scope_kind = 'project'
      AND batch_id IS NOT NULL AND run_id IS NOT NULL AND operation_id = batch_id
      AND planning_task_id IS NULL AND candidate_id IS NULL
      AND error_message IS NULL AND error_details IS NULL) OR
    (receipt_version = 7 AND operation = 'planning.start' AND status = 'accepted' AND scope_kind = 'project'
      AND batch_id IS NOT NULL AND run_id IS NOT NULL AND planning_task_id IS NOT NULL AND candidate_id IS NOT NULL
      AND operation_id = batch_id AND error_message IS NULL AND error_details IS NULL)
  ),
  CONSTRAINT command_receipts_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*')
);

INSERT INTO command_receipts_v36 (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, operation_id, receipt_version, batch_id, run_id, planning_task_id, candidate_id, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at)
SELECT id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, operation_id, receipt_version, batch_id, run_id, NULL, NULL, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at FROM command_receipts;

DROP TABLE command_receipts;
ALTER TABLE command_receipts_v36 RENAME TO command_receipts;
CREATE UNIQUE INDEX command_receipts_principal_command_unique ON command_receipts (principal_id, command_id);
CREATE UNIQUE INDEX command_receipts_result_ref_unique ON command_receipts (result_ref);
CREATE UNIQUE INDEX command_receipts_operation_id_unique ON command_receipts (operation_id);
CREATE INDEX command_receipts_principal_project_index ON command_receipts (principal_id, project_id);
`;

/**
 * P05-2 / F-001（迁移 v37）：Feature DAG 依赖边。
 *
 * 依赖边必须属于同一项目、同一 Phase，且两端都是该 Phase 的 Feature；简单外键
 * 保证实体存在，复合外键防止直接 SQL 伪造项目/Phase 归属。自依赖和重复边由
 * CHECK/唯一索引拒绝；环检测属于依赖写入原语的事务校验，不在 SQLite DDL 中复制。
 * code_baseline_ref 是可选的前置代码集成基线引用，不承载 Batch/Run/Attempt 状态。
 */
const MIGRATION_037_SQL = `
CREATE TABLE feature_dependencies (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  depends_on_id TEXT NOT NULL,
  code_baseline_ref TEXT,
  CONSTRAINT feature_dependencies_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT feature_dependencies_no_self_dependency_check CHECK (feature_id <> depends_on_id),
  CONSTRAINT feature_dependencies_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_phase_fk FOREIGN KEY (phase_id) REFERENCES phases (id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_depends_on_fk FOREIGN KEY (depends_on_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_phase_same_project_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_feature_same_phase_fk FOREIGN KEY (project_id, phase_id, feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT,
  CONSTRAINT feature_dependencies_depends_on_same_phase_fk FOREIGN KEY (project_id, phase_id, depends_on_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX feature_dependencies_phase_edge_unique ON feature_dependencies (phase_id, feature_id, depends_on_id);
CREATE INDEX feature_dependencies_phase_depends_on_index ON feature_dependencies (phase_id, depends_on_id);
`;

/**
 * P05-3 / F-001（迁移 v38）：固定 Batch 的多 Feature 成员关系。
 *
 * 旧 Batch 保留 feature_id 作为 P04 兼容锚点；scope_snapshot.featureIds 是完整
 * 固定范围，成员表是 Run 的权威归属。迁移先回填既有单 Feature Batch，再重建 runs
 * 以移除 v9 的单 Feature 复合外键。foreignKeysOff 只用于这个表重建窗口，提交前
 * 由迁移器执行全库 foreign_key_check，失败时整组回滚。
 */
const MIGRATION_038_SQL = `
PRAGMA legacy_alter_table = ON;
CREATE TABLE execution_batches_v38 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  scope_snapshot TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  budget_revision INTEGER NOT NULL DEFAULT 1,
  budget_snapshot TEXT NOT NULL,
  runs_created INTEGER NOT NULL DEFAULT 0,
  attempts_created INTEGER NOT NULL DEFAULT 0,
  runtime_starts INTEGER NOT NULL DEFAULT 0,
  no_progress_runs INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER NOT NULL,
  reason TEXT,
  pause_requested_at INTEGER,
  CONSTRAINT execution_batches_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT execution_batches_status_enum_check CHECK (status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted')),
  CONSTRAINT execution_batches_scope_snapshot_json_check CHECK (json_valid(scope_snapshot) AND json_type(scope_snapshot) = 'object'),
  CONSTRAINT execution_batches_scope_members_check CHECK (json_type(scope_snapshot, '$.featureIds') IS 'array' AND json_array_length(scope_snapshot, '$.featureIds') >= 1),
  CONSTRAINT execution_batches_config_snapshot_json_check CHECK (json_valid(config_snapshot) AND json_type(config_snapshot) = 'object'),
  CONSTRAINT execution_batches_budget_revision_positive_check CHECK (budget_revision >= 1),
  CONSTRAINT execution_batches_budget_snapshot_json_check CHECK (json_valid(budget_snapshot) AND json_type(budget_snapshot) = 'object'),
  CONSTRAINT execution_batches_runs_created_non_negative_check CHECK (runs_created >= 0),
  CONSTRAINT execution_batches_attempts_created_non_negative_check CHECK (attempts_created >= 0),
  CONSTRAINT execution_batches_runtime_starts_non_negative_check CHECK (runtime_starts >= 0),
  CONSTRAINT execution_batches_no_progress_runs_non_negative_check CHECK (no_progress_runs >= 0),
  CONSTRAINT execution_batches_deadline_at_positive_check CHECK (deadline_at >= 1),
  CONSTRAINT execution_batches_pause_requested_at_non_negative_check CHECK (pause_requested_at IS NULL OR (typeof(pause_requested_at) = 'integer' AND pause_requested_at >= 1)),
  CONSTRAINT execution_batches_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_phase_fk FOREIGN KEY (phase_id) REFERENCES phases (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batches_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT
);
DROP TRIGGER IF EXISTS run_dispatch_intents_insert_scope_check;
INSERT INTO execution_batches_v38 SELECT id, created_at, project_id, revision, updated_at, phase_id, feature_id,
  scope_snapshot, config_snapshot, status, budget_revision, budget_snapshot, runs_created, attempts_created,
  runtime_starts, no_progress_runs, deadline_at, reason, pause_requested_at FROM execution_batches;
DROP TABLE execution_batches;
ALTER TABLE execution_batches_v38 RENAME TO execution_batches;
CREATE UNIQUE INDEX execution_batches_project_id_id_unique ON execution_batches (project_id, id);
CREATE UNIQUE INDEX execution_batches_id_feature_id_unique ON execution_batches (id, feature_id);
CREATE UNIQUE INDEX execution_batches_active_phase_unique ON execution_batches (phase_id) WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted');
CREATE TRIGGER execution_batches_immutable_columns_update BEFORE UPDATE ON execution_batches
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.phase_id IS NOT OLD.phase_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.scope_snapshot IS NOT OLD.scope_snapshot OR NEW.config_snapshot IS NOT OLD.config_snapshot
BEGIN
  SELECT RAISE(ABORT, 'execution_batches immutable scope, config and identity columns cannot be updated');
END;

CREATE TABLE execution_batch_members (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  member_ordinal INTEGER NOT NULL,
  CONSTRAINT execution_batch_members_created_at_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0),
  CONSTRAINT execution_batch_members_ordinal_check CHECK (typeof(member_ordinal) = 'integer' AND member_ordinal >= 1),
  CONSTRAINT execution_batch_members_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_batch_members_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT execution_batch_members_feature_fk FOREIGN KEY (project_id, phase_id, feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX execution_batch_members_batch_feature_unique ON execution_batch_members (project_id, batch_id, feature_id);
CREATE UNIQUE INDEX execution_batch_members_batch_ordinal_unique ON execution_batch_members (batch_id, member_ordinal);
CREATE UNIQUE INDEX execution_batch_members_project_id_id_unique ON execution_batch_members (project_id, id);
CREATE INDEX execution_batch_members_batch_index ON execution_batch_members (project_id, batch_id, member_ordinal);

INSERT INTO execution_batch_members (id, created_at, project_id, batch_id, phase_id, feature_id, member_ordinal)
SELECT b.id || ':' || b.feature_id, b.created_at, b.project_id, b.id, b.phase_id, b.feature_id, 1
FROM execution_batches b;

CREATE TRIGGER execution_batch_members_immutable_update BEFORE UPDATE ON execution_batch_members
BEGIN SELECT RAISE(ABORT, 'execution batch member rows are immutable'); END;
CREATE TRIGGER execution_batch_members_immutable_delete BEFORE DELETE ON execution_batch_members
BEGIN SELECT RAISE(ABORT, 'execution batch member rows are immutable'); END;
CREATE TRIGGER execution_batches_scope_member_anchor_check BEFORE INSERT ON execution_batches
WHEN NOT EXISTS (
  SELECT 1 FROM json_each(NEW.scope_snapshot, '$.featureIds') WHERE value = NEW.feature_id
)
BEGIN SELECT RAISE(ABORT, 'execution batch feature anchor is outside fixed member scope'); END;
CREATE TRIGGER execution_batches_scope_members_insert AFTER INSERT ON execution_batches
BEGIN
  INSERT INTO execution_batch_members (id, created_at, project_id, batch_id, phase_id, feature_id, member_ordinal)
  SELECT NEW.id || ':' || CAST(value AS TEXT), NEW.created_at, NEW.project_id, NEW.id, NEW.phase_id,
    CAST(value AS TEXT), CAST(key AS INTEGER) + 1
  FROM json_each(NEW.scope_snapshot, '$.featureIds');
END;

CREATE TABLE runs_v38 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  input_snapshot TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  scope_digest TEXT NOT NULL,
  work_key TEXT NOT NULL,
  dispatch_ordinal INTEGER NOT NULL DEFAULT 1,
  max_attempts_per_run INTEGER NOT NULL,
  run_time_limit_ms INTEGER NOT NULL,
  attempts_created INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  pause_requested_at INTEGER,
  CONSTRAINT runs_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT runs_purpose_not_empty_check CHECK (length(purpose) > 0),
  CONSTRAINT runs_input_snapshot_json_check CHECK (json_valid(input_snapshot) AND json_type(input_snapshot) = 'object'),
  CONSTRAINT runs_config_snapshot_json_check CHECK (json_valid(config_snapshot) AND json_type(config_snapshot) = 'object'),
  CONSTRAINT runs_status_enum_check CHECK (status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted')),
  CONSTRAINT runs_scope_digest_sha256_check CHECK (length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT runs_work_key_not_empty_check CHECK (length(work_key) > 0),
  CONSTRAINT runs_dispatch_ordinal_positive_check CHECK (dispatch_ordinal >= 1),
  CONSTRAINT runs_max_attempts_per_run_positive_check CHECK (max_attempts_per_run >= 1),
  CONSTRAINT runs_run_time_limit_ms_positive_check CHECK (run_time_limit_ms >= 1),
  CONSTRAINT runs_attempts_created_non_negative_check CHECK (attempts_created >= 0),
  CONSTRAINT runs_started_at_non_negative_check CHECK (started_at IS NULL OR started_at >= 0),
  CONSTRAINT runs_ended_at_non_negative_check CHECK (ended_at IS NULL OR ended_at >= 0),
  CONSTRAINT runs_pause_requested_at_non_negative_check CHECK (pause_requested_at IS NULL OR (typeof(pause_requested_at) = 'integer' AND pause_requested_at >= 1)),
  CONSTRAINT runs_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_fk FOREIGN KEY (batch_id) REFERENCES execution_batches (id) ON DELETE RESTRICT,
  CONSTRAINT runs_feature_fk FOREIGN KEY (feature_id) REFERENCES features (id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_same_project_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT runs_feature_same_project_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT runs_batch_member_same_scope_fk FOREIGN KEY (project_id, batch_id, feature_id) REFERENCES execution_batch_members (project_id, batch_id, feature_id) ON DELETE RESTRICT
);
DROP TRIGGER IF EXISTS run_dispatch_claims_insert_scope_check;
DROP TRIGGER IF EXISTS run_dispatch_intents_insert_scope_check;
INSERT INTO runs_v38 SELECT id, created_at, project_id, revision, updated_at, batch_id, feature_id, purpose,
  input_snapshot, config_snapshot, status, scope_digest, work_key, dispatch_ordinal, max_attempts_per_run,
  run_time_limit_ms, attempts_created, reason, started_at, ended_at, pause_requested_at FROM runs;
DROP TABLE runs;
ALTER TABLE runs_v38 RENAME TO runs;

CREATE UNIQUE INDEX runs_dispatch_identity_unique ON runs (batch_id, work_key, dispatch_ordinal);
CREATE UNIQUE INDEX runs_active_feature_unique ON runs (feature_id) WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted');
CREATE INDEX runs_batch_id_status_index ON runs (batch_id, status);
CREATE UNIQUE INDEX runs_receipt_identity_unique ON runs (project_id, batch_id, id);
CREATE UNIQUE INDEX runs_feature_id_id_unique ON runs (feature_id, id);
CREATE UNIQUE INDEX runs_project_id_id_unique ON runs (project_id, id);

CREATE TRIGGER runs_immutable_columns_update BEFORE UPDATE ON runs
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.batch_id IS NOT OLD.batch_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.purpose IS NOT OLD.purpose OR NEW.input_snapshot IS NOT OLD.input_snapshot
  OR NEW.config_snapshot IS NOT OLD.config_snapshot OR NEW.scope_digest IS NOT OLD.scope_digest
  OR NEW.work_key IS NOT OLD.work_key OR NEW.dispatch_ordinal IS NOT OLD.dispatch_ordinal
  OR NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
BEGIN
  SELECT RAISE(ABORT, 'runs immutable input, dispatch identity and time basis columns cannot be updated');
END;
CREATE TRIGGER runs_ended_at_immutable_update BEFORE UPDATE ON runs
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at
BEGIN SELECT RAISE(ABORT, 'runs ended_at cannot be rewritten after settlement'); END;
CREATE TRIGGER run_dispatch_claims_insert_scope_check BEFORE INSERT ON run_dispatch_claims
WHEN NOT EXISTS (
  SELECT 1 FROM runs r WHERE r.project_id = NEW.project_id AND r.id = NEW.run_id
    AND r.feature_id = NEW.feature_id
    AND r.status IN ('queued', 'running', 'paused', 'interrupted')
)
BEGIN SELECT RAISE(ABORT, 'run dispatch claim scope or run state mismatch'); END;
CREATE TRIGGER run_dispatch_intents_insert_scope_check BEFORE INSERT ON run_dispatch_intents
WHEN NOT EXISTS (
  SELECT 1 FROM runs r
    JOIN projects p ON p.id = r.project_id
    JOIN execution_batches b ON b.project_id = r.project_id AND b.id = r.batch_id
  WHERE r.project_id = NEW.project_id AND r.id = NEW.run_id
    AND r.feature_id = NEW.feature_id AND r.batch_id = NEW.batch_id
    AND r.status = 'queued' AND p.status = 'active'
    AND b.status IN ('queued', 'running')
)
BEGIN SELECT RAISE(ABORT, 'run dispatch intent scope or state mismatch'); END;
PRAGMA legacy_alter_table = OFF;
`;

const MIGRATION_039_SQL = `
-- P05-4：不同 Feature 的独立 worktree 可以同时持有同名 global/project gate。
-- 资源键保留 P04 的稳定语义；同 Feature 排他由 WorkResourceAccess 按 Attempt→Feature
-- 事实核对，workspace 键仍唯一标识具体 worktree。
DROP INDEX workspace_leases_resource_key_unique;
CREATE INDEX workspace_leases_resource_key_index ON workspace_leases (resource_key);
`;

const MIGRATION_040_SQL = `
-- v40 (P05-5 / F-002): durable Feature shared-resource leases.
-- This table is independent from Attempt workspace_leases and Run dispatch claims.
CREATE TABLE feature_resource_leases (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  resource_key TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  access_mode TEXT NOT NULL,
  lease_mode TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  owner_version INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'held',
  waiting_reason TEXT,
  released_at INTEGER,
  CONSTRAINT feature_resource_leases_revision_check CHECK (revision >= 1),
  CONSTRAINT feature_resource_leases_resource_check CHECK (length(resource_key) BETWEEN 1 AND 256),
  CONSTRAINT feature_resource_leases_kind_check CHECK (resource_kind IN ('planning_exclusive', 'feature_code_shared', 'worktree_write_exclusive', 'git_public_metadata_short', 'migration', 'contract')),
  CONSTRAINT feature_resource_leases_mode_check CHECK (access_mode IN ('exclusive', 'shared') AND lease_mode IN ('lease', 'short')),
  CONSTRAINT feature_resource_leases_semantics_check CHECK (
    (resource_kind = 'feature_code_shared' AND access_mode = 'shared' AND lease_mode = 'lease')
    OR (resource_kind <> 'feature_code_shared' AND access_mode = 'exclusive'
      AND ((resource_kind = 'git_public_metadata_short' AND lease_mode = 'short')
        OR (resource_kind <> 'git_public_metadata_short' AND lease_mode = 'lease')))),
  CONSTRAINT feature_resource_leases_owner_check CHECK (length(owner_id) BETWEEN 1 AND 128 AND typeof(owner_version) = 'integer' AND owner_version >= 1),
  CONSTRAINT feature_resource_leases_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0
    AND typeof(updated_at) = 'integer' AND updated_at >= 0
    AND typeof(acquired_at) = 'integer' AND acquired_at >= 0
    AND typeof(lease_until) = 'integer' AND lease_until >= acquired_at),
  CONSTRAINT feature_resource_leases_state_check CHECK (state IN ('held', 'quarantined', 'released')),
  CONSTRAINT feature_resource_leases_waiting_reason_check CHECK (waiting_reason IS NULL OR (json_valid(waiting_reason) AND json_type(waiting_reason) = 'object'
    AND json_type(waiting_reason, '$.code') = 'text' AND json_type(waiting_reason, '$.resourceKey') = 'text'
    AND json_extract(waiting_reason, '$.resourceKey') = resource_key)),
  CONSTRAINT feature_resource_leases_settlement_check CHECK (
    (state = 'held' AND waiting_reason IS NULL AND released_at IS NULL)
    OR (state = 'quarantined' AND waiting_reason IS NOT NULL AND released_at IS NULL)
    OR (state = 'released' AND waiting_reason IS NULL AND released_at IS NOT NULL AND released_at >= acquired_at)),
  CONSTRAINT feature_resource_leases_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX feature_resource_leases_active_exclusive_unique ON feature_resource_leases (project_id, resource_key)
  WHERE state IN ('held', 'quarantined') AND access_mode = 'exclusive';
CREATE UNIQUE INDEX feature_resource_leases_active_shared_owner_unique ON feature_resource_leases (project_id, resource_key, owner_id, owner_version)
  WHERE state IN ('held', 'quarantined') AND access_mode = 'shared';
CREATE INDEX feature_resource_leases_project_state_index ON feature_resource_leases (project_id, state, updated_at);
CREATE INDEX feature_resource_leases_owner_index ON feature_resource_leases (project_id, owner_id, owner_version);
CREATE TRIGGER feature_resource_leases_project_key_insert BEFORE INSERT ON feature_resource_leases
WHEN substr(NEW.resource_key, 1, length('project:' || NEW.project_id || ':')) <> 'project:' || NEW.project_id || ':'
BEGIN SELECT RAISE(ABORT, 'feature resource key is outside project'); END;
CREATE TRIGGER feature_resource_leases_project_key_update BEFORE UPDATE OF project_id, resource_key ON feature_resource_leases
WHEN substr(NEW.resource_key, 1, length('project:' || NEW.project_id || ':')) <> 'project:' || NEW.project_id || ':'
BEGIN SELECT RAISE(ABORT, 'feature resource key is outside project'); END;
CREATE TRIGGER feature_resource_leases_identity_immutable BEFORE UPDATE ON feature_resource_leases
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.resource_key IS NOT OLD.resource_key
  OR NEW.resource_kind IS NOT OLD.resource_kind OR NEW.access_mode IS NOT OLD.access_mode OR NEW.lease_mode IS NOT OLD.lease_mode
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.owner_version IS NOT OLD.owner_version OR NEW.acquired_at IS NOT OLD.acquired_at
BEGIN SELECT RAISE(ABORT, 'feature resource lease identity is immutable'); END;
CREATE TRIGGER feature_resource_leases_revision_cas BEFORE UPDATE ON feature_resource_leases
WHEN NEW.revision IS NOT OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'feature resource lease revision CAS failed'); END;
CREATE TRIGGER feature_resource_leases_state_transition BEFORE UPDATE ON feature_resource_leases
WHEN (OLD.state = 'released' AND NEW.state <> 'released') OR (OLD.state = 'quarantined' AND NEW.state = 'held')
BEGIN SELECT RAISE(ABORT, 'illegal feature resource lease transition'); END;
`;

const MIGRATION_041_SQL = `
-- P05-5 / F-006：停止 operation 增加 Feature 目标，保留旧 Run/Batch 行。
PRAGMA legacy_alter_table = ON;
CREATE TABLE execution_stop_operations_v41 (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  feature_id TEXT,
  run_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  settled_at INTEGER,
  evidence_ref TEXT,
  stop_confirmed INTEGER,
  forced INTEGER,
  checked_at INTEGER,
  CONSTRAINT execution_stop_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT execution_stop_operations_target_kind_check CHECK (target_kind IN ('run','batch','feature')),
  CONSTRAINT execution_stop_operations_status_check CHECK (status IN ('stopping','stopped','uncertain')),
  CONSTRAINT execution_stop_operations_reason_check CHECK (reason = 'user_cancel'),
  CONSTRAINT execution_stop_operations_target_shape_check CHECK (
    (target_kind = 'run' AND run_id = target_id AND feature_id IS NULL)
    OR (target_kind = 'batch' AND run_id IS NULL AND feature_id IS NULL)
    OR (target_kind = 'feature' AND run_id IS NULL AND feature_id = target_id)
  ),
  CONSTRAINT execution_stop_operations_times_check CHECK (
    typeof(created_at) = 'integer' AND created_at >= 1
    AND typeof(updated_at) = 'integer' AND updated_at >= 1
    AND typeof(requested_at) = 'integer' AND requested_at >= 1
    AND (settled_at IS NULL OR (typeof(settled_at) = 'integer' AND settled_at >= requested_at))
  ),
  CONSTRAINT execution_stop_operations_command_check CHECK (length(command_id) > 0 AND length(command_id) <= 128),
  CONSTRAINT execution_stop_operations_evidence_ref_check CHECK (evidence_ref IS NULL OR (length(evidence_ref) > 0 AND length(evidence_ref) <= 128)),
  CONSTRAINT execution_stop_operations_stop_confirmed_check CHECK (stop_confirmed IS NULL OR stop_confirmed IN (0, 1)),
  CONSTRAINT execution_stop_operations_forced_check CHECK (forced IS NULL OR forced IN (0, 1)),
  CONSTRAINT execution_stop_operations_checked_at_check CHECK (checked_at IS NULL OR (typeof(checked_at) = 'integer' AND checked_at >= 1)),
  CONSTRAINT execution_stop_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT execution_stop_operations_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT execution_stop_operations_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT execution_stop_operations_run_fk FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE RESTRICT
);
INSERT INTO execution_stop_operations_v41
  (id, created_at, project_id, revision, updated_at, command_id, target_kind, target_id,
   batch_id, feature_id, run_id, reason, status, requested_at, settled_at, evidence_ref,
   stop_confirmed, forced, checked_at)
SELECT id, created_at, project_id, revision, updated_at, command_id, target_kind, target_id,
  batch_id, NULL, run_id, reason, status, requested_at, settled_at, evidence_ref,
  stop_confirmed, forced, checked_at
FROM execution_stop_operations;
DROP TABLE execution_stop_operations;
ALTER TABLE execution_stop_operations_v41 RENAME TO execution_stop_operations;
CREATE UNIQUE INDEX execution_stop_operations_project_id_id_unique ON execution_stop_operations (project_id, id);
CREATE UNIQUE INDEX execution_stop_operations_project_command_unique ON execution_stop_operations (project_id, command_id);
CREATE UNIQUE INDEX execution_stop_operations_active_target_unique ON execution_stop_operations (project_id, target_kind, target_id)
  WHERE status IN ('stopping', 'uncertain');
CREATE INDEX execution_stop_operations_target_index ON execution_stop_operations (project_id, target_kind, target_id, requested_at);
CREATE TRIGGER execution_stop_operations_identity_immutable BEFORE UPDATE ON execution_stop_operations
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.command_id IS NOT OLD.command_id OR NEW.target_kind IS NOT OLD.target_kind
  OR NEW.target_id IS NOT OLD.target_id OR NEW.batch_id IS NOT OLD.batch_id
  OR NEW.feature_id IS NOT OLD.feature_id OR NEW.run_id IS NOT OLD.run_id OR NEW.reason IS NOT OLD.reason
  OR NEW.requested_at IS NOT OLD.requested_at
BEGIN SELECT RAISE(ABORT, 'execution stop operation identity is immutable'); END;
PRAGMA legacy_alter_table = OFF;
`;


/**
 * P05-6 / F-002（迁移 v42）：冻结的集成计划及前置成果快照。
 *
 * 计划正文、获准输入、合并顺序、验证范围和策略摘要只保存身份级 JSON；每个
 * 前置 Feature 单独保存一行成果快照，使查询和重启读取不依赖当前 branch HEAD。
 * 所有归属由复合外键和插入触发器双重保护，冻结后输入列与快照列不可改写。
 */
const MIGRATION_042_SQL = `
CREATE TABLE integration_plans (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  phase_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  successor_feature_id TEXT NOT NULL,
  target_baseline TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  mode TEXT NOT NULL,
  merge_order TEXT NOT NULL,
  approved_inputs TEXT NOT NULL,
  verification_scope TEXT NOT NULL,
  strategy_summary TEXT NOT NULL,
  integration_result TEXT,
  status TEXT NOT NULL,
  block_reasons TEXT NOT NULL DEFAULT '[]',
  stale_reasons TEXT NOT NULL DEFAULT '[]',
  frozen_at INTEGER,
  CONSTRAINT integration_plans_revision_check CHECK (revision >= 1),
  CONSTRAINT integration_plans_target_baseline_check CHECK (length(target_baseline) IN (40, 64) AND target_baseline NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT integration_plans_input_digest_check CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT integration_plans_mode_check CHECK (mode IN ('reuse_single_predecessor', 'merge_multiple_predecessors')),
  CONSTRAINT integration_plans_status_check CHECK (status IN ('dependency_passed', 'integration_passed', 'stale', 'blocked')),
  CONSTRAINT integration_plans_merge_order_json_check CHECK (json_valid(merge_order) AND json_type(merge_order) = 'array'),
  CONSTRAINT integration_plans_approved_inputs_json_check CHECK (json_valid(approved_inputs) AND json_type(approved_inputs) = 'array'),
  CONSTRAINT integration_plans_verification_scope_json_check CHECK (json_valid(verification_scope) AND json_type(verification_scope) = 'array'),
  CONSTRAINT integration_plans_strategy_json_check CHECK (json_valid(strategy_summary) AND json_type(strategy_summary) = 'object'),
  CONSTRAINT integration_plans_result_json_check CHECK (integration_result IS NULL OR (json_valid(integration_result) AND json_type(integration_result) = 'object')),
  CONSTRAINT integration_plans_reasons_json_check CHECK (json_valid(block_reasons) AND json_type(block_reasons) = 'array' AND json_valid(stale_reasons) AND json_type(stale_reasons) = 'array'),
  CONSTRAINT integration_plans_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 1 AND typeof(updated_at) = 'integer' AND updated_at >= created_at AND (frozen_at IS NULL OR (typeof(frozen_at) = 'integer' AND frozen_at >= created_at))),
  CONSTRAINT integration_plans_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT integration_plans_phase_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT integration_plans_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT integration_plans_successor_fk FOREIGN KEY (project_id, phase_id, successor_feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX integration_plans_project_id_id_unique ON integration_plans (project_id, id);
CREATE INDEX integration_plans_project_status_index ON integration_plans (project_id, status, updated_at, id);

CREATE TABLE integration_predecessor_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  predecessor_ordinal INTEGER NOT NULL,
  dependency_passed INTEGER NOT NULL,
  delivery_commit TEXT,
  delivery_evidence_id TEXT,
  delivery_evidence_digest TEXT,
  covered_input_ids TEXT NOT NULL,
  ancestor_verified INTEGER NOT NULL,
  CONSTRAINT integration_snapshots_created_check CHECK (typeof(created_at) = 'integer' AND created_at >= 1),
  CONSTRAINT integration_snapshots_ordinal_check CHECK (typeof(predecessor_ordinal) = 'integer' AND predecessor_ordinal >= 1),
  CONSTRAINT integration_snapshots_boolean_check CHECK (dependency_passed IN (0, 1) AND ancestor_verified IN (0, 1)),
  CONSTRAINT integration_snapshots_commit_check CHECK (delivery_commit IS NULL OR (length(delivery_commit) IN (40, 64) AND delivery_commit NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT integration_snapshots_evidence_shape_check CHECK ((delivery_commit IS NULL AND delivery_evidence_id IS NULL AND delivery_evidence_digest IS NULL) OR (delivery_commit IS NOT NULL AND length(delivery_evidence_id) > 0 AND length(delivery_evidence_digest) = 64 AND delivery_evidence_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT integration_snapshots_inputs_json_check CHECK (json_valid(covered_input_ids) AND json_type(covered_input_ids) = 'array'),
  CONSTRAINT integration_snapshots_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT integration_snapshots_plan_fk FOREIGN KEY (project_id, plan_id) REFERENCES integration_plans (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT integration_snapshots_feature_fk FOREIGN KEY (project_id, phase_id, feature_id) REFERENCES features (project_id, phase_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX integration_snapshots_plan_feature_unique ON integration_predecessor_snapshots (plan_id, feature_id);
CREATE UNIQUE INDEX integration_snapshots_plan_ordinal_unique ON integration_predecessor_snapshots (plan_id, predecessor_ordinal);
CREATE UNIQUE INDEX integration_snapshots_project_id_id_unique ON integration_predecessor_snapshots (project_id, id);

CREATE TRIGGER integration_plans_batch_phase_check BEFORE INSERT ON integration_plans
WHEN NOT EXISTS (SELECT 1 FROM execution_batches WHERE project_id = NEW.project_id AND id = NEW.batch_id AND phase_id = NEW.phase_id)
BEGIN SELECT RAISE(ABORT, 'integration plan batch is outside phase'); END;
CREATE TRIGGER integration_plans_identity_immutable BEFORE UPDATE ON integration_plans
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.phase_id IS NOT OLD.phase_id OR NEW.batch_id IS NOT OLD.batch_id OR NEW.successor_feature_id IS NOT OLD.successor_feature_id
  OR NEW.target_baseline IS NOT OLD.target_baseline OR NEW.input_digest IS NOT OLD.input_digest OR NEW.mode IS NOT OLD.mode
  OR NEW.merge_order IS NOT OLD.merge_order OR NEW.approved_inputs IS NOT OLD.approved_inputs
  OR NEW.verification_scope IS NOT OLD.verification_scope OR NEW.strategy_summary IS NOT OLD.strategy_summary
BEGIN SELECT RAISE(ABORT, 'integration plan frozen input is immutable'); END;
CREATE TRIGGER integration_plans_frozen_at_immutable BEFORE UPDATE ON integration_plans
WHEN OLD.frozen_at IS NOT NULL AND NEW.frozen_at IS NOT OLD.frozen_at
BEGIN SELECT RAISE(ABORT, 'integration plan freeze seal is immutable'); END;
CREATE TRIGGER integration_predecessor_snapshots_immutable_update BEFORE UPDATE ON integration_predecessor_snapshots
BEGIN SELECT RAISE(ABORT, 'integration predecessor snapshot is immutable'); END;
CREATE TRIGGER integration_predecessor_snapshots_immutable_delete BEFORE DELETE ON integration_predecessor_snapshots
BEGIN SELECT RAISE(ABORT, 'integration predecessor snapshot is immutable'); END;
`;

const MIGRATION_043_SQL = `
-- P05-7 / F-002: extend the existing Git operation fact with integration intent/result.
-- Rebuild is required because SQLite cannot alter the v30 operation/status checks in place.
PRAGMA foreign_keys = OFF;
CREATE TABLE git_operations_v43 (
  id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, project_id TEXT NOT NULL, feature_id TEXT NOT NULL,
  run_id TEXT NOT NULL, attempt_id TEXT, execution_version INTEGER NOT NULL,
  operation_type TEXT NOT NULL, repository_binding_id TEXT NOT NULL, repo_identity TEXT NOT NULL,
  worktree_path TEXT NOT NULL, expected_head TEXT NOT NULL, candidate_tree TEXT NOT NULL,
  integration_plan TEXT, budget_snapshot TEXT, code_digest TEXT NOT NULL,
  verification_refs TEXT NOT NULL, approval_refs TEXT NOT NULL, message TEXT NOT NULL,
  identity_name TEXT NOT NULL, identity_email TEXT NOT NULL, delivery_policy_digest TEXT NOT NULL,
  runtime_source TEXT, owner_id TEXT NOT NULL, host_instance_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', actual_commit TEXT,
  actual_tree TEXT, exit_code INTEGER, duration_ms INTEGER, reason_code TEXT, receipt TEXT,
  integration_result TEXT, recovery_state TEXT NOT NULL DEFAULT 'none',
  workspace_preserved INTEGER NOT NULL DEFAULT 0, delivery_status TEXT, settled_at INTEGER,
  CONSTRAINT git_operations_revision_check CHECK (revision >= 1),
  CONSTRAINT git_operations_version_check CHECK (typeof(execution_version) = 'integer' AND execution_version >= 1),
  CONSTRAINT git_operations_type_check CHECK (operation_type IN ('feature_final_commit', 'task_commit', 'integration', 'integration_commit')),
  CONSTRAINT git_operations_task_attempt_check CHECK (operation_type <> 'task_commit' OR attempt_id IS NOT NULL),
  CONSTRAINT git_operations_oid_check CHECK (
    length(expected_head) IN (40, 64) AND expected_head NOT GLOB '*[^0-9a-f]*'
    AND length(candidate_tree) IN (40, 64) AND candidate_tree NOT GLOB '*[^0-9a-f]*'
    AND (actual_commit IS NULL OR (length(actual_commit) IN (40, 64) AND actual_commit NOT GLOB '*[^0-9a-f]*'))
    AND (actual_tree IS NULL OR (length(actual_tree) IN (40, 64) AND actual_tree NOT GLOB '*[^0-9a-f]*'))
  ),
  CONSTRAINT git_operations_digest_check CHECK (
    length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'
    AND length(delivery_policy_digest) = 64 AND delivery_policy_digest NOT GLOB '*[^0-9a-f]*'
    AND length(intent_digest) = 64 AND intent_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT git_operations_refs_check CHECK (json_valid(verification_refs) AND json_type(verification_refs) = 'array' AND json_valid(approval_refs) AND json_type(approval_refs) = 'array'),
  CONSTRAINT git_operations_message_check CHECK (length(trim(message)) > 0 AND length(message) <= 16384),
  CONSTRAINT git_operations_identity_check CHECK (length(trim(identity_name)) > 0 AND length(trim(identity_email)) > 0),
  CONSTRAINT git_operations_runtime_check CHECK (runtime_source IS NULL OR (json_valid(runtime_source) AND json_type(runtime_source) = 'object')),
  CONSTRAINT git_operations_integration_plan_check CHECK (integration_plan IS NULL OR (json_valid(integration_plan) AND json_type(integration_plan) = 'object')),
  CONSTRAINT git_operations_budget_snapshot_check CHECK (budget_snapshot IS NULL OR (json_valid(budget_snapshot) AND json_type(budget_snapshot) = 'object')),
  CONSTRAINT git_operations_integration_result_check CHECK (integration_result IS NULL OR (json_valid(integration_result) AND json_type(integration_result) = 'object')),
  CONSTRAINT git_operations_recovery_check CHECK (recovery_state IN ('none', 'resumable', 'preserved', 'cleaned', 'quarantined') AND workspace_preserved IN (0, 1)),
  CONSTRAINT git_operations_status_check CHECK (status IN ('pending', 'succeeded', 'no_change', 'failed', 'unknown')),
  CONSTRAINT git_operations_delivery_status_check CHECK (delivery_status IS NULL OR delivery_status IN ('not_requested', 'pending', 'succeeded', 'failed')),
  CONSTRAINT git_operations_exit_check CHECK (exit_code IS NULL OR (typeof(exit_code) = 'integer' AND exit_code >= 0)),
  CONSTRAINT git_operations_duration_check CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  CONSTRAINT git_operations_reason_check CHECK (reason_code IS NULL OR reason_code GLOB '[a-z]*' AND length(reason_code) <= 64 AND reason_code NOT GLOB '*[^a-z0-9_]'),
  CONSTRAINT git_operations_receipt_check CHECK (receipt IS NULL OR (json_valid(receipt) AND json_type(receipt) = 'object')),
  CONSTRAINT git_operations_times_check CHECK (typeof(created_at) = 'integer' AND created_at >= 0 AND typeof(updated_at) = 'integer' AND updated_at >= 0 AND (settled_at IS NULL OR (typeof(settled_at) = 'integer' AND settled_at >= 0))),
  CONSTRAINT git_operations_terminal_shape_check CHECK (
    (status = 'pending' AND actual_commit IS NULL AND actual_tree IS NULL AND exit_code IS NULL AND duration_ms IS NULL AND reason_code IS NULL AND receipt IS NULL AND integration_result IS NULL AND recovery_state = 'none' AND workspace_preserved = 0 AND delivery_status IS NULL AND settled_at IS NULL)
    OR (status = 'succeeded' AND actual_commit IS NOT NULL AND actual_tree IS NOT NULL AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type IN ('task_commit', 'integration', 'integration_commit') THEN 'not_requested' ELSE 'succeeded' END AND settled_at IS NOT NULL)
    OR (status = 'no_change' AND actual_commit = expected_head AND actual_tree IS NOT NULL AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type IN ('task_commit', 'integration', 'integration_commit') THEN 'not_requested' ELSE 'succeeded' END AND settled_at IS NOT NULL)
    OR (status = 'failed' AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type IN ('task_commit', 'integration', 'integration_commit') THEN 'not_requested' ELSE 'failed' END AND settled_at IS NOT NULL)
    OR (status = 'unknown' AND actual_commit IS NULL AND actual_tree IS NULL AND receipt IS NOT NULL AND delivery_status = CASE WHEN operation_type IN ('task_commit', 'integration', 'integration_commit') THEN 'not_requested' ELSE 'pending' END AND settled_at IS NOT NULL)
  ),
  CONSTRAINT git_operations_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_fk FOREIGN KEY (repository_binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_feature_fk FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_run_fk FOREIGN KEY (feature_id, run_id) REFERENCES runs (feature_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_attempt_fk FOREIGN KEY (project_id, attempt_id) REFERENCES attempts (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT git_operations_binding_same_project_fk FOREIGN KEY (project_id, repository_binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT
);
INSERT INTO git_operations_v43
  (rowid, id, created_at, updated_at, revision, project_id, feature_id, run_id, attempt_id,
   execution_version, operation_type, repository_binding_id, repo_identity, worktree_path,
   expected_head, candidate_tree, code_digest, verification_refs, approval_refs, message,
   identity_name, identity_email, delivery_policy_digest, runtime_source, owner_id,
   host_instance_id, intent_digest, status, actual_commit, actual_tree, exit_code, duration_ms,
   reason_code, receipt, delivery_status, settled_at)
SELECT rowid, id, created_at, updated_at, revision, project_id, feature_id, run_id, attempt_id,
   execution_version, operation_type, repository_binding_id, repo_identity, worktree_path,
   expected_head, candidate_tree, code_digest, verification_refs, approval_refs, message,
   identity_name, identity_email, delivery_policy_digest, runtime_source, owner_id,
   host_instance_id, intent_digest, status, actual_commit, actual_tree, exit_code, duration_ms,
   reason_code, receipt, delivery_status, settled_at FROM git_operations;
DROP TABLE git_operations;
ALTER TABLE git_operations_v43 RENAME TO git_operations;
CREATE UNIQUE INDEX git_operations_project_id_id_unique ON git_operations (project_id, id);
CREATE INDEX git_operations_project_feature_status_index ON git_operations (project_id, feature_id, status);
CREATE INDEX git_operations_project_run_index ON git_operations (project_id, run_id);
CREATE INDEX git_operations_project_intent_index ON git_operations (project_id, intent_digest);
CREATE TRIGGER git_operations_insert_pending BEFORE INSERT ON git_operations WHEN NEW.status <> 'pending' BEGIN SELECT RAISE(ABORT, 'git operation must start pending'); END;
CREATE TRIGGER git_operations_attempt_identity_check BEFORE INSERT ON git_operations WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attempts WHERE attempts.id = NEW.attempt_id AND attempts.project_id = NEW.project_id AND attempts.feature_id = NEW.feature_id AND attempts.run_id = NEW.run_id AND attempts.execution_version = NEW.execution_version) BEGIN SELECT RAISE(ABORT, 'git operation attempt identity mismatch'); END;
CREATE TRIGGER git_operations_integration_shape_check BEFORE INSERT ON git_operations WHEN (NEW.operation_type IN ('integration', 'integration_commit') AND (NEW.integration_plan IS NULL OR json_extract(NEW.integration_plan, '$.integrationId') <> NEW.id)) OR (NEW.operation_type NOT IN ('integration', 'integration_commit') AND NEW.integration_plan IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'git operation integration intent mismatch'); END;
CREATE TRIGGER git_operations_intent_immutable BEFORE UPDATE ON git_operations WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.feature_id IS NOT OLD.feature_id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.execution_version IS NOT OLD.execution_version OR NEW.operation_type IS NOT OLD.operation_type OR NEW.repository_binding_id IS NOT OLD.repository_binding_id OR NEW.repo_identity IS NOT OLD.repo_identity OR NEW.worktree_path IS NOT OLD.worktree_path OR NEW.expected_head IS NOT OLD.expected_head OR NEW.candidate_tree IS NOT OLD.candidate_tree OR NEW.code_digest IS NOT OLD.code_digest OR NEW.verification_refs IS NOT OLD.verification_refs OR NEW.approval_refs IS NOT OLD.approval_refs OR NEW.message IS NOT OLD.message OR NEW.identity_name IS NOT OLD.identity_name OR NEW.identity_email IS NOT OLD.identity_email OR NEW.delivery_policy_digest IS NOT OLD.delivery_policy_digest OR NEW.runtime_source IS NOT OLD.runtime_source OR NEW.integration_plan IS NOT OLD.integration_plan OR NEW.budget_snapshot IS NOT OLD.budget_snapshot OR NEW.owner_id IS NOT OLD.owner_id OR NEW.host_instance_id IS NOT OLD.host_instance_id OR NEW.intent_digest IS NOT OLD.intent_digest OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'git operation intent is immutable'); END;
CREATE TRIGGER git_operations_terminal_immutable BEFORE UPDATE ON git_operations WHEN OLD.status <> 'pending' BEGIN SELECT RAISE(ABORT, 'git operation is terminal'); END;
CREATE TRIGGER git_operations_task_identity_check BEFORE INSERT ON git_operations WHEN NEW.operation_type = 'task_commit' AND NOT EXISTS (SELECT 1 FROM attempts a JOIN tasks t ON t.id = a.task_id AND t.project_id = a.project_id AND t.feature_id = a.feature_id AND t.execution_version = a.execution_version WHERE a.id = NEW.attempt_id AND a.project_id = NEW.project_id AND a.feature_id = NEW.feature_id AND a.run_id = NEW.run_id AND a.execution_version = NEW.execution_version AND a.owner_id = NEW.owner_id AND a.host_instance_id = NEW.host_instance_id) BEGIN SELECT RAISE(ABORT, 'task commit current identity mismatch'); END;
PRAGMA foreign_keys = ON;
`;

const MIGRATION_044_SQL = `
-- Evidence only: lifecycle and fencing remain in git_operations.
CREATE TABLE git_integration_commands (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CONSTRAINT git_integration_commands_digest_check CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT git_integration_commands_time_check CHECK (created_at >= 1),
  FOREIGN KEY (project_id, operation_id) REFERENCES git_operations (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX git_integration_commands_command_index ON git_integration_commands (project_id, command_id);
CREATE TABLE git_integration_observations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  operation_revision INTEGER NOT NULL,
  observation TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CONSTRAINT git_integration_observations_revision_check CHECK (operation_revision >= 1 AND sequence >= 1),
  CONSTRAINT git_integration_observations_json_check CHECK (json_valid(observation) AND json_type(observation) = 'object'),
  CONSTRAINT git_integration_observations_time_check CHECK (created_at >= 1),
  FOREIGN KEY (project_id, operation_id) REFERENCES git_operations (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX git_integration_observations_operation_index ON git_integration_observations (project_id, operation_id, sequence);
CREATE TRIGGER git_integration_commands_immutable BEFORE UPDATE ON git_integration_commands BEGIN SELECT RAISE(ABORT, 'integration command is immutable'); END;
CREATE TRIGGER git_integration_commands_retained BEFORE DELETE ON git_integration_commands BEGIN SELECT RAISE(ABORT, 'integration command is retained'); END;
CREATE TRIGGER git_integration_observations_immutable BEFORE UPDATE ON git_integration_observations BEGIN SELECT RAISE(ABORT, 'integration observation is immutable'); END;
CREATE TRIGGER git_integration_observations_retained BEFORE DELETE ON git_integration_observations BEGIN SELECT RAISE(ABORT, 'integration observation is retained'); END;
`;

const MIGRATION_045_SQL = `
-- Repair authorizations and attempt admissions extend existing Runs, queues and budgets.
-- Repair attempts have no coding Task and cannot publish task passes or integration success.
CREATE TABLE git_agent_repairs (
  repair_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  source_operation_id TEXT NOT NULL,
  run_id TEXT,
  request TEXT NOT NULL CHECK (json_valid(request) AND json_type(request) = 'object'),
  authorization_digest TEXT NOT NULL CHECK (length(authorization_digest) = 64),
  authorization_version INTEGER NOT NULL CHECK (authorization_version >= 1),
  receipt TEXT NOT NULL CHECK (json_valid(receipt) AND json_type(receipt) = 'object'),
  blocked_reason TEXT CHECK (blocked_reason IS NULL OR blocked_reason IN
    ('public_contract_break','requirements_tradeoff','high_risk_delete','out_of_scope','identity_or_lock',
     'budget_exhausted','invalid_runtime_output','stop_unconfirmed')),
  created_at INTEGER NOT NULL CHECK (created_at >= 1),
  UNIQUE (project_id, source_operation_id),
  FOREIGN KEY (project_id, batch_id, feature_id) REFERENCES execution_batch_members (project_id, batch_id, feature_id),
  FOREIGN KEY (project_id, source_operation_id) REFERENCES git_operations (project_id, id),
  FOREIGN KEY (project_id, batch_id, run_id) REFERENCES runs (project_id, batch_id, id)
);
CREATE TABLE git_agent_repair_commands (
  project_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  repair_id TEXT NOT NULL REFERENCES git_agent_repairs (repair_id),
  command_digest TEXT NOT NULL CHECK (length(command_digest) = 64),
  PRIMARY KEY (project_id, command_id)
);
CREATE TABLE git_agent_repair_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  repair_id TEXT NOT NULL REFERENCES git_agent_repairs (repair_id),
  run_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_instance_id TEXT NOT NULL,
  authorization_version INTEGER NOT NULL CHECK (authorization_version >= 1),
  dispatch TEXT NOT NULL CHECK (json_valid(dispatch) AND json_type(dispatch) = 'object'),
  started_at INTEGER NOT NULL CHECK (started_at >= 1),
  deadline_at INTEGER NOT NULL CHECK (deadline_at > started_at),
  max_tokens INTEGER NOT NULL CHECK (max_tokens >= 1),
  max_runtime_ms INTEGER NOT NULL CHECK (max_runtime_ms >= 1),
  output TEXT CHECK (output IS NULL OR (json_valid(output) AND json_type(output) = 'object')),
  stopped_at INTEGER CHECK (stopped_at IS NULL OR stopped_at >= started_at),
  FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id)
);
CREATE TRIGGER git_agent_repair_run_identity BEFORE INSERT ON git_agent_repairs
WHEN NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id = NEW.project_id
 AND g.id = NEW.source_operation_id AND g.feature_id = NEW.feature_id
 AND g.run_id = json_extract(NEW.request, '$.runId'))
 OR (NEW.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.project_id = NEW.project_id
 AND r.id = NEW.run_id AND r.batch_id = NEW.batch_id AND r.feature_id = NEW.feature_id
 AND r.purpose = 'git_agent_repair' AND r.scope_digest = NEW.authorization_digest))
BEGIN SELECT RAISE(ABORT, 'repair Run/source identity mismatch'); END;
CREATE TRIGGER git_agent_repair_attempt_identity BEFORE INSERT ON git_agent_repair_attempts
WHEN NOT EXISTS (SELECT 1 FROM git_agent_repairs r JOIN run_dispatch_claims c
 ON c.project_id = r.project_id AND c.run_id = r.run_id JOIN execution_slot_claims s ON s.claim_id = c.id
 WHERE r.repair_id = NEW.repair_id AND r.project_id = NEW.project_id AND r.run_id = NEW.run_id
 AND r.authorization_version = NEW.authorization_version AND r.blocked_reason IS NULL
 AND c.owner_id = NEW.owner_id AND c.host_instance_id = NEW.host_instance_id AND c.state = 'held'
 AND c.id = json_extract(NEW.dispatch, '$.claimId') AND c.claim_version = json_extract(NEW.dispatch, '$.claimVersion')
 AND s.id = json_extract(NEW.dispatch, '$.slotId') AND s.state = 'held' AND s.run_id = NEW.run_id
 AND s.owner_id = c.owner_id AND s.host_instance_id = c.host_instance_id AND s.claim_version = c.claim_version)
BEGIN SELECT RAISE(ABORT, 'repair Attempt owner identity mismatch'); END;
CREATE UNIQUE INDEX git_agent_repair_attempt_active ON git_agent_repair_attempts (repair_id) WHERE stopped_at IS NULL;
CREATE INDEX git_agent_repair_attempt_run ON git_agent_repair_attempts (project_id, run_id);
CREATE TRIGGER git_agent_repair_identity BEFORE UPDATE ON git_agent_repairs
WHEN NEW.repair_id IS NOT OLD.repair_id OR NEW.project_id IS NOT OLD.project_id
 OR NEW.batch_id IS NOT OLD.batch_id OR NEW.feature_id IS NOT OLD.feature_id
 OR NEW.source_operation_id IS NOT OLD.source_operation_id OR NEW.run_id IS NOT OLD.run_id
 OR NEW.request IS NOT OLD.request OR NEW.authorization_digest IS NOT OLD.authorization_digest
 OR NEW.authorization_version IS NOT OLD.authorization_version OR NEW.receipt IS NOT OLD.receipt
 OR NEW.created_at IS NOT OLD.created_at OR OLD.blocked_reason IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'repair authorization or hold is immutable'); END;
CREATE TRIGGER git_agent_repair_retained BEFORE DELETE ON git_agent_repairs BEGIN SELECT RAISE(ABORT, 'repair retained'); END;
CREATE TRIGGER git_agent_repair_command_immutable BEFORE UPDATE ON git_agent_repair_commands BEGIN SELECT RAISE(ABORT, 'repair command immutable'); END;
CREATE TRIGGER git_agent_repair_command_retained BEFORE DELETE ON git_agent_repair_commands BEGIN SELECT RAISE(ABORT, 'repair command retained'); END;
CREATE TRIGGER git_agent_repair_attempt_immutable BEFORE UPDATE ON git_agent_repair_attempts
WHEN NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.repair_id IS NOT OLD.repair_id
 OR NEW.run_id IS NOT OLD.run_id OR NEW.owner_id IS NOT OLD.owner_id OR NEW.host_instance_id IS NOT OLD.host_instance_id
 OR NEW.authorization_version IS NOT OLD.authorization_version OR NEW.dispatch IS NOT OLD.dispatch
 OR NEW.started_at IS NOT OLD.started_at OR NEW.deadline_at IS NOT OLD.deadline_at
 OR NEW.max_tokens IS NOT OLD.max_tokens OR NEW.max_runtime_ms IS NOT OLD.max_runtime_ms
 OR (OLD.output IS NOT NULL AND NEW.output IS NOT OLD.output) OR OLD.stopped_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'repair attempt identity and settled facts immutable'); END;
CREATE TRIGGER git_agent_repair_attempt_retained BEFORE DELETE ON git_agent_repair_attempts BEGIN SELECT RAISE(ABORT, 'repair attempt retained'); END;
-- An unconfirmed repair writer prevents every generic cleanup path from releasing its ownership.
CREATE TRIGGER git_agent_repair_claim_retained BEFORE UPDATE OF state ON run_dispatch_claims
WHEN NEW.state = 'released' AND EXISTS (SELECT 1 FROM git_agent_repair_attempts a
 WHERE a.project_id = OLD.project_id AND a.run_id = OLD.run_id AND a.stopped_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'repair writer stop unconfirmed'); END;
CREATE TRIGGER git_agent_repair_slot_retained BEFORE UPDATE OF state ON execution_slot_claims
WHEN NEW.state = 'released' AND EXISTS (SELECT 1 FROM git_agent_repair_attempts a
 WHERE a.project_id = OLD.project_id AND a.run_id = OLD.run_id AND a.stopped_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'repair writer stop unconfirmed'); END;
CREATE TRIGGER git_agent_repair_resource_retained BEFORE UPDATE OF state ON feature_resource_leases
WHEN NEW.state = 'released' AND EXISTS (SELECT 1 FROM git_agent_repair_attempts a
 WHERE a.project_id = OLD.project_id AND json_extract(a.dispatch, '$.claimId') = OLD.owner_id
 AND json_extract(a.dispatch, '$.claimVersion') = OLD.owner_version AND a.stopped_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'repair writer stop unconfirmed'); END;
`;

const MIGRATION_046_SQL = `
-- P05-9 / F-003: durable Phase delivery candidates. Identity and frozen inputs
-- are immutable; lifecycle transitions use application CAS on revision.
CREATE TABLE phase_delivery_candidates (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  batch_revision INTEGER NOT NULL,
  scope_digest TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  target_baseline TEXT NOT NULL,
  approved_inputs TEXT NOT NULL,
  leaf_feature_ids TEXT NOT NULL,
  merge_order TEXT NOT NULL,
  leaves TEXT NOT NULL,
  verification_scope TEXT NOT NULL,
  strategy_summary TEXT NOT NULL,
  status TEXT NOT NULL,
  integration TEXT,
  verification TEXT,
  workspace_preserved INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT phase_delivery_candidates_revision_check CHECK (revision >= 1),
  CONSTRAINT phase_delivery_candidates_batch_revision_check CHECK (batch_revision >= 1),
  CONSTRAINT phase_delivery_candidates_digest_check CHECK (
    length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'
    AND length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT phase_delivery_candidates_target_baseline_check CHECK (length(target_baseline) IN (40, 64) AND target_baseline NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT phase_delivery_candidates_status_check CHECK (status IN ('pending_integration', 'awaiting_verification', 'reconciliation_required', 'blocked', 'ready_for_phase_approval')),
  CONSTRAINT phase_delivery_candidates_inputs_json_check CHECK (json_valid(approved_inputs) AND json_type(approved_inputs) = 'array'),
  CONSTRAINT phase_delivery_candidates_features_json_check CHECK (json_valid(leaf_feature_ids) AND json_type(leaf_feature_ids) = 'array' AND json_valid(merge_order) AND json_type(merge_order) = 'array' AND json_valid(leaves) AND json_type(leaves) = 'array'),
  CONSTRAINT phase_delivery_candidates_scope_json_check CHECK (json_valid(verification_scope) AND json_type(verification_scope) = 'array' AND json_valid(strategy_summary) AND json_type(strategy_summary) = 'object'),
  CONSTRAINT phase_delivery_candidates_result_json_check CHECK ((integration IS NULL OR (json_valid(integration) AND json_type(integration) = 'object')) AND (verification IS NULL OR (json_valid(verification) AND json_type(verification) = 'object'))),
  CONSTRAINT phase_delivery_candidates_workspace_check CHECK (workspace_preserved IN (0, 1)),
  CONSTRAINT phase_delivery_candidates_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT phase_delivery_candidates_phase_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT phase_delivery_candidates_batch_fk FOREIGN KEY (project_id, batch_id) REFERENCES execution_batches (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX phase_delivery_candidates_project_id_id_unique ON phase_delivery_candidates (project_id, id);
CREATE UNIQUE INDEX phase_delivery_candidates_command_unique ON phase_delivery_candidates (project_id, command_id);
CREATE INDEX phase_delivery_candidates_batch_index ON phase_delivery_candidates (project_id, batch_id, updated_at, id);
CREATE TRIGGER phase_delivery_candidates_batch_gate BEFORE INSERT ON phase_delivery_candidates
WHEN NOT EXISTS (SELECT 1 FROM execution_batches WHERE project_id = NEW.project_id AND id = NEW.batch_id AND phase_id = NEW.phase_id AND status = 'succeeded')
BEGIN SELECT RAISE(ABORT, 'phase delivery candidate requires succeeded parent Batch'); END;
CREATE TRIGGER phase_delivery_candidates_identity_immutable BEFORE UPDATE ON phase_delivery_candidates
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
 OR NEW.command_id IS NOT OLD.command_id OR NEW.phase_id IS NOT OLD.phase_id OR NEW.batch_id IS NOT OLD.batch_id
 OR NEW.batch_revision IS NOT OLD.batch_revision OR NEW.scope_digest IS NOT OLD.scope_digest OR NEW.input_digest IS NOT OLD.input_digest
 OR NEW.target_baseline IS NOT OLD.target_baseline OR NEW.approved_inputs IS NOT OLD.approved_inputs OR NEW.leaf_feature_ids IS NOT OLD.leaf_feature_ids
 OR NEW.merge_order IS NOT OLD.merge_order OR NEW.leaves IS NOT OLD.leaves OR NEW.verification_scope IS NOT OLD.verification_scope
 OR NEW.strategy_summary IS NOT OLD.strategy_summary
BEGIN SELECT RAISE(ABORT, 'phase delivery candidate frozen identity is immutable'); END;
CREATE TRIGGER phase_delivery_candidates_retained BEFORE DELETE ON phase_delivery_candidates
BEGIN SELECT RAISE(ABORT, 'phase delivery candidate is retained'); END;
`;

const MIGRATION_047_SQL = `
-- P05-9 / F-004: human Phase delivery approval binding. Approval is an
-- immutable evidence snapshot; invalidation and Phase pointer update are Core CAS facts.
CREATE TABLE phases_new (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  description TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  delivery_status TEXT NOT NULL DEFAULT 'not_requested',
  delivery_approval_id TEXT,
  delivery_candidate_id TEXT,
  delivery_batch_id TEXT,
  delivery_summary_digest TEXT,
  CONSTRAINT phases_revision_positive_check CHECK (revision >= 1),
  CONSTRAINT phases_title_not_empty_check CHECK (length(title) > 0),
  CONSTRAINT phases_status_enum_check CHECK (status IN ('open', 'closed', 'archived')),
  CONSTRAINT phases_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array'),
  CONSTRAINT phases_delivery_status_enum_check CHECK (delivery_status IN ('not_requested', 'awaiting_approval', 'approved', 'invalidated')),
  CONSTRAINT phases_delivery_summary_digest_check CHECK (delivery_summary_digest IS NULL OR (length(delivery_summary_digest) = 64 AND delivery_summary_digest NOT GLOB '*[^0-9a-f]*')),
  CONSTRAINT phases_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);
INSERT INTO phases_new (id, created_at, project_id, revision, updated_at, title, status, description, labels)
  SELECT id, created_at, project_id, revision, updated_at, title, status, description, labels FROM phases;
DROP TABLE phases;
ALTER TABLE phases_new RENAME TO phases;
CREATE UNIQUE INDEX phases_project_id_id_unique ON phases (project_id, id);
CREATE TABLE phase_delivery_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  candidate_revision INTEGER NOT NULL,
  batch_revision INTEGER NOT NULL,
  scope_digest TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  target_baseline TEXT NOT NULL,
  integration_commit_sha TEXT NOT NULL,
  integration_tree_sha TEXT NOT NULL,
  leaf_commit_shas TEXT NOT NULL,
  integration_evidence_id TEXT NOT NULL,
  integration_evidence_digest TEXT NOT NULL,
  verification_evidence_id TEXT NOT NULL,
  verification_evidence_digest TEXT NOT NULL,
  budget_digest TEXT NOT NULL,
  budget_summary TEXT NOT NULL,
  code_summary TEXT NOT NULL,
  plan_summary TEXT NOT NULL,
  summary_digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'approved',
  invalidation_reason TEXT,
  CONSTRAINT phase_delivery_approvals_revision_check CHECK (revision >= 1 AND candidate_revision >= 1 AND batch_revision >= 1),
  CONSTRAINT phase_delivery_approvals_digest_check CHECK (
    length(scope_digest) = 64 AND scope_digest NOT GLOB '*[^0-9a-f]*'
    AND length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'
    AND length(budget_digest) = 64 AND budget_digest NOT GLOB '*[^0-9a-f]*'
    AND length(summary_digest) = 64 AND summary_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT phase_delivery_approvals_sha_check CHECK (
    length(target_baseline) IN (40, 64) AND target_baseline NOT GLOB '*[^0-9a-f]*'
    AND length(integration_commit_sha) IN (40, 64) AND integration_commit_sha NOT GLOB '*[^0-9a-f]*'
    AND length(integration_tree_sha) IN (40, 64) AND integration_tree_sha NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT phase_delivery_approvals_evidence_digest_check CHECK (
    length(integration_evidence_digest) = 64 AND integration_evidence_digest NOT GLOB '*[^0-9a-f]*'
    AND length(verification_evidence_digest) = 64 AND verification_evidence_digest NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT phase_delivery_approvals_json_check CHECK (
    json_valid(leaf_commit_shas) AND json_type(leaf_commit_shas) = 'array'
    AND json_valid(budget_summary) AND json_type(budget_summary) = 'object'
    AND json_valid(code_summary) AND json_type(code_summary) = 'object'
    AND json_valid(plan_summary) AND json_type(plan_summary) = 'object'
  ),
  CONSTRAINT phase_delivery_approvals_status_check CHECK (
    status IN ('approved', 'invalidated')
    AND ((status = 'approved' AND invalidation_reason IS NULL) OR (status = 'invalidated' AND invalidation_reason IS NOT NULL))
  ),
  CONSTRAINT phase_delivery_approvals_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT phase_delivery_approvals_phase_fk FOREIGN KEY (project_id, phase_id) REFERENCES phases (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT phase_delivery_approvals_candidate_fk FOREIGN KEY (project_id, candidate_id) REFERENCES phase_delivery_candidates (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX phase_delivery_approvals_project_id_id_unique ON phase_delivery_approvals (project_id, id);
CREATE UNIQUE INDEX phase_delivery_approvals_command_unique ON phase_delivery_approvals (project_id, command_id);
CREATE INDEX phase_delivery_approvals_candidate_index ON phase_delivery_approvals (project_id, phase_id, candidate_id, updated_at);
CREATE TRIGGER phase_delivery_approvals_identity_immutable BEFORE UPDATE ON phase_delivery_approvals
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
 OR NEW.command_id IS NOT OLD.command_id OR NEW.actor_id IS NOT OLD.actor_id OR NEW.phase_id IS NOT OLD.phase_id
 OR NEW.batch_id IS NOT OLD.batch_id OR NEW.candidate_id IS NOT OLD.candidate_id OR NEW.candidate_revision IS NOT OLD.candidate_revision
 OR NEW.batch_revision IS NOT OLD.batch_revision OR NEW.scope_digest IS NOT OLD.scope_digest OR NEW.input_digest IS NOT OLD.input_digest
 OR NEW.target_baseline IS NOT OLD.target_baseline OR NEW.integration_commit_sha IS NOT OLD.integration_commit_sha
 OR NEW.integration_tree_sha IS NOT OLD.integration_tree_sha OR NEW.leaf_commit_shas IS NOT OLD.leaf_commit_shas
 OR NEW.integration_evidence_id IS NOT OLD.integration_evidence_id OR NEW.integration_evidence_digest IS NOT OLD.integration_evidence_digest
 OR NEW.verification_evidence_id IS NOT OLD.verification_evidence_id OR NEW.verification_evidence_digest IS NOT OLD.verification_evidence_digest
 OR NEW.budget_digest IS NOT OLD.budget_digest OR NEW.budget_summary IS NOT OLD.budget_summary
 OR NEW.code_summary IS NOT OLD.code_summary OR NEW.plan_summary IS NOT OLD.plan_summary OR NEW.summary_digest IS NOT OLD.summary_digest
BEGIN SELECT RAISE(ABORT, 'phase delivery approval identity is immutable'); END;
CREATE TRIGGER phase_delivery_approvals_retained BEFORE DELETE ON phase_delivery_approvals
BEGIN SELECT RAISE(ABORT, 'phase delivery approval is retained'); END;
`;

const MIGRATION_048_SQL = `
-- P06-1 / F-002: immutable project profile and capability module snapshots.
CREATE TABLE project_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  version INTEGER NOT NULL,
  profile_revision TEXT,
  status TEXT NOT NULL,
  modules TEXT NOT NULL,
  document_refs TEXT NOT NULL,
  detection_refs TEXT NOT NULL,
  detection_evidence TEXT NOT NULL DEFAULT '[]',
  confirmed_by TEXT,
  profile_digest TEXT NOT NULL,
  CONSTRAINT project_profiles_revision_check CHECK (typeof(revision) = 'integer' AND revision >= 1),
  CONSTRAINT project_profiles_schema_version_check CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1),
  CONSTRAINT project_profiles_version_check CHECK (typeof(version) = 'integer' AND version >= 1),
  CONSTRAINT project_profiles_profile_revision_check CHECK (profile_revision IS NULL OR length(profile_revision) > 0),
  CONSTRAINT project_profiles_status_check CHECK (status IN ('candidate', 'confirmed', 'rejected', 'manual_configuration_required')),
  CONSTRAINT project_profiles_modules_json_check CHECK (json_valid(modules) AND json_type(modules) = 'array'),
  CONSTRAINT project_profiles_document_refs_json_check CHECK (json_valid(document_refs) AND json_type(document_refs) = 'array'),
  CONSTRAINT project_profiles_detection_refs_json_check CHECK (json_valid(detection_refs) AND json_type(detection_refs) = 'array'),
  CONSTRAINT project_profiles_detection_evidence_json_check CHECK (json_valid(detection_evidence) AND json_type(detection_evidence) = 'array'),
  CONSTRAINT project_profiles_confirmed_by_check CHECK ((status = 'confirmed' AND confirmed_by IS NOT NULL) OR (status <> 'confirmed' AND confirmed_by IS NULL)),
  CONSTRAINT project_profiles_digest_check CHECK (length(profile_digest) = 64 AND profile_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT project_profiles_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX project_profiles_project_version_unique ON project_profiles (project_id, version);
CREATE UNIQUE INDEX project_profiles_project_id_unique ON project_profiles (project_id, id);
CREATE INDEX project_profiles_project_status_index ON project_profiles (project_id, status, version);
CREATE TRIGGER project_profiles_immutable_update BEFORE UPDATE ON project_profiles
BEGIN SELECT RAISE(ABORT, 'project profiles are immutable'); END;
CREATE TRIGGER project_profiles_immutable_delete BEFORE DELETE ON project_profiles
BEGIN SELECT RAISE(ABORT, 'project profiles are immutable'); END;

CREATE TABLE capability_modules (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  module_key TEXT NOT NULL,
  version TEXT NOT NULL,
  scope TEXT NOT NULL,
  applies_to TEXT NOT NULL,
  dependencies TEXT NOT NULL,
  content_ref TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL,
  CONSTRAINT capability_modules_revision_check CHECK (typeof(revision) = 'integer' AND revision >= 1),
  CONSTRAINT capability_modules_schema_version_check CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1),
  CONSTRAINT capability_modules_key_check CHECK (length(module_key) > 0),
  CONSTRAINT capability_modules_version_check CHECK (length(version) > 0),
  CONSTRAINT capability_modules_scope_json_check CHECK (json_valid(scope) AND json_type(scope) = 'array'),
  CONSTRAINT capability_modules_applies_to_json_check CHECK (json_valid(applies_to) AND json_type(applies_to) = 'array'),
  CONSTRAINT capability_modules_dependencies_json_check CHECK (json_valid(dependencies) AND json_type(dependencies) = 'array'),
  CONSTRAINT capability_modules_content_ref_check CHECK (length(content_ref) > 0),
  CONSTRAINT capability_modules_digest_check CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT capability_modules_status_check CHECK (status IN ('candidate', 'confirmed', 'rejected', 'manual_configuration_required')),
  CONSTRAINT capability_modules_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX capability_modules_project_module_version_unique ON capability_modules (project_id, module_key, version);
CREATE UNIQUE INDEX capability_modules_project_id_unique ON capability_modules (project_id, id);
CREATE INDEX capability_modules_project_status_index ON capability_modules (project_id, status, module_key, version);
CREATE TRIGGER capability_modules_immutable_update BEFORE UPDATE ON capability_modules
BEGIN SELECT RAISE(ABORT, 'capability modules are immutable'); END;
CREATE TRIGGER capability_modules_immutable_delete BEFORE DELETE ON capability_modules
BEGIN SELECT RAISE(ABORT, 'capability modules are immutable'); END;
`;

const MIGRATION_049_SQL = `
-- P06-2 / F-001: project-isolated document versions and lightweight memory indexes.
CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  document_type TEXT NOT NULL,
  effective_version_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  CONSTRAINT documents_revision_check CHECK (typeof(revision) = 'integer' AND revision >= 1),
  CONSTRAINT documents_title_check CHECK (length(title) > 0),
  CONSTRAINT documents_type_check CHECK (length(document_type) > 0),
  CONSTRAINT documents_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT documents_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX documents_project_id_unique ON documents (project_id, id);
CREATE INDEX documents_project_status_index ON documents (project_id, status, id);
CREATE TRIGGER documents_effective_version_same_project_insert
BEFORE INSERT ON documents
WHEN NEW.effective_version_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM document_versions WHERE project_id = NEW.project_id AND id = NEW.effective_version_id
)
BEGIN SELECT RAISE(ABORT, 'document effective version must belong to project'); END;
CREATE TRIGGER documents_effective_version_same_project_update
BEFORE UPDATE OF project_id, effective_version_id ON documents
WHEN NEW.effective_version_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM document_versions WHERE project_id = NEW.project_id AND id = NEW.effective_version_id
)
BEGIN SELECT RAISE(ABORT, 'document effective version must belong to project'); END;

CREATE TABLE document_versions (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  document_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  content_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_refs TEXT NOT NULL DEFAULT '[]',
  review_status TEXT NOT NULL DEFAULT 'pending',
  reviewed_against_revision TEXT,
  CONSTRAINT document_versions_revision_check CHECK (typeof(revision) = 'integer' AND revision >= 1),
  CONSTRAINT document_versions_version_check CHECK (typeof(version) = 'integer' AND version >= 1),
  CONSTRAINT document_versions_status_check CHECK (status IN ('draft', 'published', 'withdrawn')),
  CONSTRAINT document_versions_content_ref_check CHECK (length(content_ref) > 0),
  CONSTRAINT document_versions_content_hash_check CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT document_versions_source_refs_json_check CHECK (json_valid(source_refs) AND json_type(source_refs) = 'array'),
  CONSTRAINT document_versions_review_status_check CHECK (review_status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT document_versions_reviewed_revision_check CHECK (reviewed_against_revision IS NULL OR length(reviewed_against_revision) > 0),
  CONSTRAINT document_versions_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT document_versions_document_same_project_fk FOREIGN KEY (project_id, document_id) REFERENCES documents (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT document_versions_content_artifact_same_project_fk FOREIGN KEY (project_id, content_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX document_versions_project_id_unique ON document_versions (project_id, id);
CREATE UNIQUE INDEX document_versions_document_version_unique ON document_versions (document_id, version);
CREATE INDEX document_versions_project_status_index ON document_versions (project_id, status, version);
CREATE TRIGGER document_versions_identity_immutable_update BEFORE UPDATE ON document_versions
WHEN OLD.status = 'published'
  OR NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.document_id IS NOT OLD.document_id
  OR NEW.version IS NOT OLD.version OR NEW.content_ref IS NOT OLD.content_ref
  OR NEW.content_hash IS NOT OLD.content_hash OR NEW.source_refs IS NOT OLD.source_refs
BEGIN SELECT RAISE(ABORT, 'document version identity is immutable'); END;
CREATE TRIGGER document_versions_retained BEFORE DELETE ON document_versions
BEGIN SELECT RAISE(ABORT, 'document version is retained'); END;

CREATE TABLE memory_records (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  record_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  content_ref TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_refs TEXT NOT NULL DEFAULT '[]',
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT memory_records_revision_check CHECK (typeof(revision) = 'integer' AND revision >= 1),
  CONSTRAINT memory_records_key_check CHECK (length(record_key) > 0),
  CONSTRAINT memory_records_version_check CHECK (typeof(version) = 'integer' AND version >= 1),
  CONSTRAINT memory_records_scope_check CHECK (length(scope) > 0),
  CONSTRAINT memory_records_status_check CHECK (status IN ('candidate', 'accepted', 'revoked')),
  CONSTRAINT memory_records_content_ref_check CHECK (length(content_ref) > 0),
  CONSTRAINT memory_records_content_hash_check CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT memory_records_source_refs_json_check CHECK (json_valid(source_refs) AND json_type(source_refs) = 'array'),
  CONSTRAINT memory_records_retrieval_count_check CHECK (typeof(retrieval_count) = 'integer' AND retrieval_count >= 0),
  CONSTRAINT memory_records_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT memory_records_content_artifact_same_project_fk FOREIGN KEY (project_id, content_ref) REFERENCES artifacts (project_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX memory_records_project_key_version_unique ON memory_records (project_id, record_key, version);
CREATE UNIQUE INDEX memory_records_project_id_unique ON memory_records (project_id, id);
CREATE INDEX memory_records_project_status_index ON memory_records (project_id, status, record_key, version);
`;

/**
 * v51：P06-5 重新绑定事实。当前项目切换到新 binding 行，旧 binding 外键保持
 * 可解析；快照与触发器提供不可变、同项目、可核验的路径/身份证据。
 */
const MIGRATION_051_SQL = `
CREATE TABLE repository_binding_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  binding_revision INTEGER NOT NULL,
  canonical_path TEXT NOT NULL,
  git_common_dir TEXT,
  repo_identity TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  change_kind TEXT NOT NULL,
  CONSTRAINT repository_binding_snapshots_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT,
  CONSTRAINT repository_binding_snapshots_binding_fk FOREIGN KEY (binding_id) REFERENCES repository_bindings (id) ON DELETE RESTRICT,
  CONSTRAINT repository_binding_snapshots_binding_same_project_fk FOREIGN KEY (project_id, binding_id) REFERENCES repository_bindings (project_id, id) ON DELETE RESTRICT,
  CONSTRAINT repository_binding_snapshots_revision_check CHECK (revision >= 1),
  CONSTRAINT repository_binding_snapshots_binding_revision_check CHECK (binding_revision >= 1),
  CONSTRAINT repository_binding_snapshots_path_check CHECK (length(canonical_path) > 0),
  CONSTRAINT repository_binding_snapshots_identity_check CHECK (length(repo_identity) > 0),
  CONSTRAINT repository_binding_snapshots_kind_check CHECK (change_kind IN ('previous', 'current'))
);
CREATE UNIQUE INDEX repository_binding_snapshots_binding_revision_unique
  ON repository_binding_snapshots (binding_id, revision, binding_revision, change_kind);
CREATE INDEX repository_binding_snapshots_project_captured_index
  ON repository_binding_snapshots (project_id, captured_at, id);
CREATE TRIGGER repository_binding_snapshots_immutable_update
BEFORE UPDATE ON repository_binding_snapshots
BEGIN SELECT RAISE(ABORT, 'repository binding snapshot is immutable'); END;
CREATE TRIGGER repository_binding_snapshots_immutable_delete
BEFORE DELETE ON repository_binding_snapshots
BEGIN SELECT RAISE(ABORT, 'repository binding snapshot is immutable'); END;
CREATE TRIGGER repository_bindings_immutable
BEFORE UPDATE OF project_id, revision, updated_at, canonical_path, git_common_dir, repo_identity, binding_revision ON repository_bindings
BEGIN SELECT RAISE(ABORT, 'repository binding facts are immutable'); END;
`;
/**
 * v50：ContextBuilder v4/v5 快照兼容修复。v26–v49 未重建 attempts，导致
 * 当前基线仍拒绝已由 Core 支持的 schemaVersion 4/5。复用 v25 的完整重建与
 * 外键关闭策略，只放宽快照版本约束；历史迁移 SQL/checksum 保持不变。
 */
const MIGRATION_050_SQL = MIGRATION_025_SQL
  .replaceAll('attempts_v25', 'attempts_v50')
  .replace('IN (1, 2, 3)', 'IN (1, 2, 3, 4, 5)');

const MIGRATION_052_SQL = `
-- v52（P06-5 / F-005）：基线授权绑定、脏范围和获准环境身份的不可变快照。
-- NULL 只表示 v1-v51 历史记录没有该事实；迁移不猜测或回填旧环境。
ALTER TABLE baseline_authorizations ADD COLUMN repository_binding_revision INTEGER
  CONSTRAINT baseline_authorizations_binding_revision_check CHECK (repository_binding_revision IS NULL OR repository_binding_revision >= 1);
ALTER TABLE baseline_authorizations ADD COLUMN dirty_scope_json TEXT
  CONSTRAINT baseline_authorizations_dirty_scope_json_check CHECK (dirty_scope_json IS NULL OR (json_valid(dirty_scope_json) AND json_type(dirty_scope_json) = 'object'));
ALTER TABLE baseline_authorizations ADD COLUMN environment_identity_json TEXT
  CONSTRAINT baseline_authorizations_environment_identity_json_check CHECK (environment_identity_json IS NULL OR (json_valid(environment_identity_json) AND json_type(environment_identity_json) = 'object'));
CREATE TRIGGER baseline_authorizations_immutable_update
BEFORE UPDATE ON baseline_authorizations
BEGIN SELECT RAISE(ABORT, 'baseline authorization is immutable'); END;
CREATE TRIGGER baseline_authorizations_immutable_delete
BEFORE DELETE ON baseline_authorizations
BEGIN SELECT RAISE(ABORT, 'baseline authorization is immutable'); END;
`;
const MIGRATION_053_SQL = `
-- v53（P06-6 / F-004）：Run 独立标签元数据；历史 Run 统一得到空数组。
-- 标签不进入输入/范围快照或执行预算事实，规范化由受控写入口完成。
ALTER TABLE runs ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'
  CONSTRAINT runs_labels_json_array_check CHECK (json_valid(labels) AND json_type(labels) = 'array');
`;
const MIGRATION_054_SQL = `
-- Verifier identities are append-only facts, committed before workload acknowledgement.
CREATE TABLE verification_processes (
  batch_id TEXT NOT NULL REFERENCES verification_batches(id) ON DELETE RESTRICT,
  check_key TEXT NOT NULL CONSTRAINT verification_processes_key_check CHECK (length(check_key) BETWEEN 1 AND 128),
  process_identity TEXT NOT NULL CONSTRAINT verification_processes_identity_check CHECK (json_valid(process_identity) AND json_type(process_identity) = 'object'),
  PRIMARY KEY (batch_id, check_key)
);
CREATE TRIGGER verification_processes_immutable_update BEFORE UPDATE ON verification_processes
BEGIN SELECT RAISE(ABORT, 'verification process identity immutable'); END;
CREATE TRIGGER verification_processes_immutable_delete BEFORE DELETE ON verification_processes
BEGIN SELECT RAISE(ABORT, 'verification process identity immutable'); END;
`;

const MIGRATION_055_SQL = `
-- P07-3 / F-002：独立维护占用。不可由租约过期、PID 消失或单个回执自动回收。
CREATE TABLE maintenance_occupancy (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'idle',
  operation TEXT,
  operation_id TEXT,
  owner_id TEXT,
  host_instance_id TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER,
  blocked_reason TEXT,
  CONSTRAINT maintenance_occupancy_singleton_check CHECK (id = 'global'),
  CONSTRAINT maintenance_occupancy_revision_check CHECK (revision >= 1),
  CONSTRAINT maintenance_occupancy_state_check CHECK (state IN ('idle', 'held', 'blocked')),
  CONSTRAINT maintenance_occupancy_operation_check CHECK (operation IS NULL OR operation IN ('backup', 'migration', 'restore', 'project_archive', 'project_delete')),
  CONSTRAINT maintenance_occupancy_shape_check CHECK (
    (state = 'idle' AND operation IS NULL AND operation_id IS NULL AND owner_id IS NULL AND host_instance_id IS NULL AND blocked_reason IS NULL)
    OR (state = 'held' AND operation IS NOT NULL AND length(operation_id) BETWEEN 1 AND 128 AND length(owner_id) BETWEEN 1 AND 128 AND length(host_instance_id) BETWEEN 1 AND 128 AND acquired_at IS NOT NULL AND blocked_reason IS NULL)
    OR (state = 'blocked' AND operation IS NOT NULL AND length(operation_id) BETWEEN 1 AND 128 AND length(owner_id) BETWEEN 1 AND 128 AND length(host_instance_id) BETWEEN 1 AND 128 AND blocked_reason IS NOT NULL)
  ),
  CONSTRAINT maintenance_occupancy_fence_check CHECK (fence >= 0)
);
INSERT INTO maintenance_occupancy (id) VALUES ('global');
CREATE TRIGGER maintenance_occupancy_identity_immutable
BEFORE UPDATE ON maintenance_occupancy
WHEN NEW.id IS NOT OLD.id OR NEW.fence < OLD.fence
BEGIN SELECT RAISE(ABORT, 'maintenance occupancy identity/fence invalid'); END;
`;

const MIGRATION_061_SQL = `
-- v61（P07-4 / F-004）：独立通知 delivery、扫描水位与本地结果记录。
-- 通知只消费项目范围 state_events；项目归属由源事件同事务权威派生，
-- (project_id,event_id) 复合外键在数据库级拒绝跨项目/全局事件引用。
CREATE UNIQUE INDEX state_events_project_id_id_unique ON state_events(project_id, id);

CREATE TABLE notification_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  policy_digest TEXT NOT NULL,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  last_receipt TEXT,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES state_events(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, event_id) REFERENCES state_events(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_deliveries_revision_check CHECK (revision >= 1),
  CONSTRAINT notification_deliveries_updated_check CHECK (updated_at >= created_at),
  CONSTRAINT notification_deliveries_channel_check CHECK (channel_id IN ('local-results')),
  CONSTRAINT notification_deliveries_status_check CHECK (status IN ('pending','in_flight','delivered','retry_scheduled','exhausted')),
  CONSTRAINT notification_deliveries_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 16),
  CONSTRAINT notification_deliveries_claim_generation_check CHECK (claim_generation >= 0),
  CONSTRAINT notification_deliveries_event_sequence_check CHECK (event_sequence >= 1),
  CONSTRAINT notification_deliveries_policy_version_check CHECK (policy_version >= 1),
  CONSTRAINT notification_deliveries_policy_digest_check CHECK (length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT notification_deliveries_summary_check CHECK (json_valid(summary_json) AND json_type(summary_json) = 'object' AND length(summary_json) <= 4096),
  CONSTRAINT notification_deliveries_receipt_check CHECK (last_receipt IS NULL OR (json_valid(last_receipt) AND json_type(last_receipt) = 'object' AND length(last_receipt) <= 8192)),
  CONSTRAINT notification_deliveries_next_attempt_check CHECK (next_attempt_at >= created_at),
  CONSTRAINT notification_deliveries_pending_shape_check CHECK (status <> 'pending' OR (attempt_count = 0 AND last_receipt IS NULL)),
  CONSTRAINT notification_deliveries_in_flight_shape_check CHECK (status <> 'in_flight' OR last_receipt IS NULL),
  CONSTRAINT notification_deliveries_delivered_shape_check CHECK (status <> 'delivered' OR last_receipt IS NOT NULL),
  CONSTRAINT notification_deliveries_retry_shape_check CHECK (status NOT IN ('retry_scheduled','exhausted') OR attempt_count >= 1)
);
CREATE UNIQUE INDEX notification_deliveries_event_channel_unique ON notification_deliveries(event_id, channel_id);
CREATE UNIQUE INDEX notification_deliveries_project_id_id_unique ON notification_deliveries(project_id, id);
CREATE INDEX notification_deliveries_due_index ON notification_deliveries(status, next_attempt_at);
CREATE INDEX notification_deliveries_project_status_index ON notification_deliveries(project_id, status);

CREATE TABLE notification_scan_state (
  channel_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_scanned_sequence INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT notification_scan_state_revision_check CHECK (revision >= 1),
  CONSTRAINT notification_scan_state_updated_check CHECK (updated_at >= created_at),
  CONSTRAINT notification_scan_state_channel_check CHECK (channel_id IN ('local-results')),
  CONSTRAINT notification_scan_state_sequence_check CHECK (last_scanned_sequence >= 0)
);

CREATE TABLE notification_delivery_results (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  receipt TEXT,
  failure_reason TEXT,
  occurred_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (delivery_id) REFERENCES notification_deliveries(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, delivery_id) REFERENCES notification_deliveries(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_delivery_results_attempt_check CHECK (attempt BETWEEN 1 AND 16),
  CONSTRAINT notification_delivery_results_outcome_check CHECK (outcome IN ('succeeded','failed')),
  CONSTRAINT notification_delivery_results_receipt_check CHECK (receipt IS NULL OR (json_valid(receipt) AND json_type(receipt) = 'object' AND length(receipt) <= 8192)),
  CONSTRAINT notification_delivery_results_failure_reason_check CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 256),
  CONSTRAINT notification_delivery_results_occurred_check CHECK (occurred_at >= 1),
  CONSTRAINT notification_delivery_results_succeeded_shape_check CHECK (outcome <> 'succeeded' OR (receipt IS NOT NULL AND failure_reason IS NULL)),
  CONSTRAINT notification_delivery_results_failed_shape_check CHECK (outcome <> 'failed' OR (receipt IS NULL AND failure_reason IS NOT NULL))
);
CREATE UNIQUE INDEX notification_delivery_results_delivery_attempt_unique ON notification_delivery_results(delivery_id, attempt);
`;

// P07-4 / F-007：认领 owner/租约只追加字段；已有 delivery 保持未认领，
// 旧发送者的回执仍由 claim_generation fencing 拒绝。
const MIGRATION_062_SQL = `
ALTER TABLE notification_deliveries ADD COLUMN claim_owner TEXT;
ALTER TABLE notification_deliveries ADD COLUMN claim_until_at INTEGER;
CREATE INDEX notification_deliveries_claim_index ON notification_deliveries(status, next_attempt_at, claim_until_at);
`;

// P07-4 / F-007：v62 以 ALTER TABLE 追加认领字段，SQLite 无法追加表级 CHECK；
// v63 重建表以把认领字段约束纳入实际 DDL，并恢复与 Drizzle Schema 一致的列顺序。
const MIGRATION_063_SQL = `
PRAGMA legacy_alter_table = ON;

CREATE TABLE notification_deliveries_v63 (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  policy_digest TEXT NOT NULL,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  claim_owner TEXT,
  claim_until_at INTEGER,
  last_receipt TEXT,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES state_events(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, event_id) REFERENCES state_events(project_id, id) ON DELETE RESTRICT,
  CONSTRAINT notification_deliveries_revision_check CHECK (revision >= 1),
  CONSTRAINT notification_deliveries_updated_check CHECK (updated_at >= created_at),
  CONSTRAINT notification_deliveries_channel_check CHECK (channel_id IN ('local-results')),
  CONSTRAINT notification_deliveries_status_check CHECK (status IN ('pending','in_flight','delivered','retry_scheduled','exhausted')),
  CONSTRAINT notification_deliveries_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 16),
  CONSTRAINT notification_deliveries_claim_generation_check CHECK (claim_generation >= 0),
  CONSTRAINT notification_deliveries_claim_owner_check CHECK (claim_owner IS NULL OR length(claim_owner) BETWEEN 1 AND 128),
  CONSTRAINT notification_deliveries_claim_until_check CHECK (claim_until_at IS NULL OR claim_until_at >= created_at),
  CONSTRAINT notification_deliveries_event_sequence_check CHECK (event_sequence >= 1),
  CONSTRAINT notification_deliveries_policy_version_check CHECK (policy_version >= 1),
  CONSTRAINT notification_deliveries_policy_digest_check CHECK (length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT notification_deliveries_summary_check CHECK (json_valid(summary_json) AND json_type(summary_json) = 'object' AND length(summary_json) <= 4096),
  CONSTRAINT notification_deliveries_receipt_check CHECK (last_receipt IS NULL OR (json_valid(last_receipt) AND json_type(last_receipt) = 'object' AND length(last_receipt) <= 8192)),
  CONSTRAINT notification_deliveries_next_attempt_check CHECK (next_attempt_at >= created_at),
  CONSTRAINT notification_deliveries_pending_shape_check CHECK (status <> 'pending' OR (attempt_count = 0 AND last_receipt IS NULL)),
  CONSTRAINT notification_deliveries_in_flight_shape_check CHECK (status <> 'in_flight' OR last_receipt IS NULL),
  CONSTRAINT notification_deliveries_delivered_shape_check CHECK (status <> 'delivered' OR last_receipt IS NOT NULL),
  CONSTRAINT notification_deliveries_retry_shape_check CHECK (status NOT IN ('retry_scheduled','exhausted') OR attempt_count >= 1)
);
INSERT INTO notification_deliveries_v63 (
  id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence,
  event_type, summary_json, status, attempt_count, next_attempt_at, policy_version,
  policy_digest, claim_generation, claim_owner, claim_until_at, last_receipt
)
SELECT
  id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence,
  event_type, summary_json, status, attempt_count, next_attempt_at, policy_version,
  policy_digest, claim_generation, claim_owner, claim_until_at, last_receipt
FROM notification_deliveries;
DROP TABLE notification_deliveries;
ALTER TABLE notification_deliveries_v63 RENAME TO notification_deliveries;
CREATE UNIQUE INDEX notification_deliveries_event_channel_unique ON notification_deliveries(event_id, channel_id);
CREATE UNIQUE INDEX notification_deliveries_project_id_id_unique ON notification_deliveries(project_id, id);
CREATE INDEX notification_deliveries_due_index ON notification_deliveries(status, next_attempt_at);
CREATE INDEX notification_deliveries_claim_index ON notification_deliveries(status, next_attempt_at, claim_until_at);
CREATE INDEX notification_deliveries_project_status_index ON notification_deliveries(project_id, status);

PRAGMA legacy_alter_table = OFF;
`;

const TASK_LANGUAGES_MIGRATION_SQL = `
ALTER TABLE tasks ADD COLUMN languages TEXT NOT NULL DEFAULT '[]'
  CONSTRAINT tasks_languages_json_array_check CHECK (json_valid(languages) AND json_type(languages) = 'array' AND json_array_length(languages) <= 16);
`;

const WORKFLOW_LOCALE_MIGRATION_SQL = `
ALTER TABLE feature_repair_attempts ADD COLUMN locale TEXT NOT NULL DEFAULT 'zh-CN' CHECK(locale IN ('en-US', 'zh-CN'));
CREATE TRIGGER feature_repair_locale_immutable BEFORE UPDATE ON feature_repair_attempts
WHEN NEW.locale IS NOT OLD.locale
BEGIN SELECT RAISE(ABORT, 'feature repair locale immutable'); END;
UPDATE global_settings SET payload = json_set(payload, '$.locale', 'en-US'), revision = revision + 1
WHERE json_type(payload, '$.locale') IS NULL;
`;

// P08 DAG / F-012：v71 为 Phase 交付批准追加冻结 Phase revision 与 Feature DAG 摘要列；
// 历史行保持 NULL，新批准必须写入；列级约束由写入路径校验，不重建表。
const MIGRATION_071_SQL = `
ALTER TABLE phase_delivery_approvals ADD COLUMN phase_revision INTEGER;
ALTER TABLE phase_delivery_approvals ADD COLUMN dag_digest TEXT;
`;

const VERIFICATION_POLICY_SNAPSHOTS_SQL = `
CREATE TABLE verification_policy_snapshots (
  digest TEXT PRIMARY KEY NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object')
);
CREATE TRIGGER verification_policy_snapshots_no_update BEFORE UPDATE ON verification_policy_snapshots
BEGIN SELECT RAISE(ABORT, 'verification policy snapshots are immutable'); END;
CREATE TRIGGER verification_policy_snapshots_no_delete BEFORE DELETE ON verification_policy_snapshots
BEGIN SELECT RAISE(ABORT, 'verification policy snapshots are immutable'); END;
`;

const ARTIFACT_LOCATOR_INDEX_SQL = `
CREATE INDEX artifacts_project_locator_index ON artifacts(project_id, storage_locator, id);
`;

export const RUN_BUDGET_AMENDMENT_SQL = `
DROP TRIGGER runs_immutable_columns_update;
CREATE TRIGGER runs_immutable_columns_update BEFORE UPDATE ON runs
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.project_id IS NOT OLD.project_id
  OR NEW.batch_id IS NOT OLD.batch_id OR NEW.feature_id IS NOT OLD.feature_id
  OR NEW.purpose IS NOT OLD.purpose OR NEW.input_snapshot IS NOT OLD.input_snapshot
  OR NEW.config_snapshot IS NOT OLD.config_snapshot OR NEW.scope_digest IS NOT OLD.scope_digest
  OR NEW.work_key IS NOT OLD.work_key OR NEW.dispatch_ordinal IS NOT OLD.dispatch_ordinal
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
BEGIN
  SELECT RAISE(ABORT, 'runs immutable input, dispatch identity and time basis columns cannot be updated');
END;
CREATE TRIGGER runs_budget_amendment_guard BEFORE UPDATE ON runs
WHEN (NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms)
  AND (OLD.purpose <> 'execute' OR OLD.status <> 'paused' OR OLD.reason IS NOT 'budget_exhausted'
    OR NEW.status IS NOT OLD.status OR NEW.reason IS NOT OLD.reason
    OR NEW.attempts_created IS NOT OLD.attempts_created OR NEW.revision <> OLD.revision + 1
    OR NEW.max_attempts_per_run < OLD.max_attempts_per_run OR NEW.run_time_limit_ms < OLD.run_time_limit_ms)
BEGIN
  SELECT RAISE(ABORT, 'run budget changes require a monotonic paused Run revision');
END;
`;

export const RUN_DEADLINE_AMENDMENT_SQL = `
ALTER TABLE runs ADD COLUMN active_time_ms INTEGER;
ALTER TABLE runs ADD COLUMN active_since INTEGER;

-- Historical pauses were not tracked. Recover evidenced work intervals without double-counting overlaps.
WITH intervals AS (
  SELECT a.run_id, MAX(a.started_at, r.started_at) AS began, a.ended_at AS finished, a.id
  FROM attempts a JOIN runs r ON r.id = a.run_id AND r.project_id = a.project_id
  WHERE r.started_at IS NOT NULL AND r.ended_at IS NULL
    AND a.started_at IS NOT NULL AND a.ended_at > MAX(a.started_at, r.started_at)
), previous AS (
  SELECT *, MAX(finished) OVER (PARTITION BY run_id ORDER BY began, id
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end
  FROM intervals
), totals AS (
  SELECT run_id, SUM(MAX(0, finished - MAX(began, COALESCE(previous_end, began)))) AS elapsed
  FROM previous GROUP BY run_id
)
UPDATE runs SET
  active_time_ms = CASE WHEN started_at IS NULL THEN 0
    WHEN ended_at IS NOT NULL THEN MAX(0, ended_at - started_at)
    ELSE COALESCE((SELECT elapsed FROM totals WHERE run_id = runs.id), 0) END,
  active_since = CASE WHEN started_at IS NOT NULL AND status IN ('running', 'pausing', 'cancelling')
    THEN updated_at ELSE NULL END;

CREATE TRIGGER runs_active_clock_update AFTER UPDATE OF status, started_at ON runs
WHEN OLD.status IS NOT NEW.status OR OLD.started_at IS NOT NEW.started_at
BEGIN
  UPDATE runs SET
    active_time_ms = COALESCE(OLD.active_time_ms, 0)
      + CASE WHEN OLD.active_since IS NOT NULL AND NEW.status NOT IN ('running', 'pausing', 'cancelling')
        THEN MAX(0, (CASE WHEN NEW.status = 'interrupted' AND NEW.reason = 'restart_recovery'
          THEN MAX(OLD.updated_at, COALESCE((
            SELECT MAX(s.last_activity_at) FROM attempts a JOIN sessions s ON s.attempt_id = a.id
            WHERE a.run_id = OLD.id AND s.project_id = OLD.project_id
          ), OLD.updated_at))
          ELSE NEW.updated_at END) - OLD.active_since) ELSE 0 END,
    active_since = CASE WHEN NEW.started_at IS NOT NULL AND NEW.status IN ('running', 'pausing', 'cancelling')
      THEN COALESCE(OLD.active_since, CASE WHEN OLD.started_at IS NULL THEN NEW.started_at ELSE NEW.updated_at END)
      ELSE NULL END
  WHERE id = NEW.id;
END;

DROP TRIGGER runs_budget_amendment_guard;
CREATE TRIGGER runs_budget_amendment_guard BEFORE UPDATE ON runs
WHEN (NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms)
  AND (OLD.purpose <> 'execute' OR OLD.status <> 'paused' OR OLD.pause_requested_at IS NOT NULL
    OR (OLD.reason IS NOT 'budget_exhausted' AND ((OLD.reason IS NOT 'parent_deadline'
      AND OLD.reason IS NOT 'category_not_switchable')
      OR COALESCE(OLD.active_time_ms, MAX(0, OLD.updated_at - OLD.started_at), 0) < OLD.run_time_limit_ms))
    OR NEW.status IS NOT OLD.status OR NEW.reason IS NOT OLD.reason
    OR NEW.attempts_created IS NOT OLD.attempts_created OR NEW.revision <> OLD.revision + 1
    OR NEW.max_attempts_per_run < OLD.max_attempts_per_run OR NEW.run_time_limit_ms < OLD.run_time_limit_ms)
BEGIN
  SELECT RAISE(ABORT, 'run budget changes require a monotonic paused Run revision');
END;
`;

export const PAUSED_RUN_BUDGET_RECOVERY_SQL = `
DROP TRIGGER runs_budget_amendment_guard;
CREATE TRIGGER runs_budget_amendment_guard BEFORE UPDATE ON runs
WHEN (NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms)
  AND (OLD.purpose <> 'execute' OR OLD.status <> 'paused'
    OR NOT (
      (OLD.pause_requested_at IS NULL AND (OLD.reason IS 'budget_exhausted'
        OR ((OLD.reason IS 'parent_deadline' OR OLD.reason IS 'category_not_switchable')
          AND COALESCE(OLD.active_time_ms, MAX(0, OLD.updated_at - OLD.started_at), 0) >= OLD.run_time_limit_ms)))
      OR (OLD.reason IS 'user_pause' AND OLD.pause_requested_at IS NOT NULL AND (
        OLD.attempts_created >= OLD.max_attempts_per_run
        OR COALESCE(OLD.active_time_ms, MAX(0, OLD.updated_at - OLD.started_at), 0) >= OLD.run_time_limit_ms)))
    OR NEW.status IS NOT OLD.status OR NEW.reason IS NOT OLD.reason
    OR NEW.pause_requested_at IS NOT OLD.pause_requested_at
    OR NEW.attempts_created IS NOT OLD.attempts_created OR NEW.revision <> OLD.revision + 1
    OR NEW.max_attempts_per_run < OLD.max_attempts_per_run OR NEW.run_time_limit_ms < OLD.run_time_limit_ms)
BEGIN
  SELECT RAISE(ABORT, 'run budget changes require a monotonic paused Run revision');
END;
`;

export const RUN_ATTEMPT_CAP_SWITCH_SQL = `
DROP TRIGGER runs_budget_amendment_guard;
CREATE TRIGGER runs_budget_amendment_guard BEFORE UPDATE ON runs
WHEN (NEW.max_attempts_per_run IS NOT OLD.max_attempts_per_run OR NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms)
  AND (OLD.purpose <> 'execute' OR OLD.status <> 'paused'
    OR NOT (
      (OLD.pause_requested_at IS NULL AND (OLD.reason IS 'budget_exhausted'
        OR ((OLD.reason IS 'parent_deadline' OR OLD.reason IS 'category_not_switchable')
          AND COALESCE(OLD.active_time_ms, MAX(0, OLD.updated_at - OLD.started_at), 0) >= OLD.run_time_limit_ms)))
      OR (OLD.reason IS 'user_pause' AND OLD.pause_requested_at IS NOT NULL AND (
        (NEW.max_attempts_per_run = 1e999) <> (OLD.max_attempts_per_run = 1e999)
        OR OLD.attempts_created >= OLD.max_attempts_per_run
        OR COALESCE(OLD.active_time_ms, MAX(0, OLD.updated_at - OLD.started_at), 0) >= OLD.run_time_limit_ms)))
    OR NEW.status IS NOT OLD.status OR NEW.reason IS NOT OLD.reason
    OR NEW.pause_requested_at IS NOT OLD.pause_requested_at
    OR NEW.attempts_created IS NOT OLD.attempts_created OR NEW.revision <> OLD.revision + 1
    OR NEW.run_time_limit_ms < OLD.run_time_limit_ms
    OR (NEW.max_attempts_per_run < OLD.max_attempts_per_run AND OLD.max_attempts_per_run <> 1e999)
    OR (((NEW.max_attempts_per_run = 1e999) <> (OLD.max_attempts_per_run = 1e999))
      AND (NEW.run_time_limit_ms IS NOT OLD.run_time_limit_ms OR NEW.max_attempts_per_run <= OLD.attempts_created)))
BEGIN
  SELECT RAISE(ABORT, 'run budget changes require an authorized paused Run revision');
END;
`;

export const NOTIFICATION_DESTINATION_PROGRESS_SQL = `
ALTER TABLE notification_deliveries ADD COLUMN destination_progress TEXT
  CHECK (destination_progress IS NULL OR
    (json_valid(destination_progress) AND json_type(destination_progress)='object' AND length(destination_progress)<=8192));
`;

export const PLANNING_CONCURRENCY_SQL = `
DROP INDEX execution_batches_active_phase_unique;
CREATE UNIQUE INDEX execution_batches_active_phase_unique ON execution_batches (phase_id)
WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted')
  AND json_type(config_snapshot, '$.planning') IS NULL;
`;

export const FEATURE_REPAIR_RECOVERY_SQL = `
DROP TRIGGER runs_ended_at_immutable_update;
CREATE TRIGGER runs_ended_at_immutable_update BEFORE UPDATE ON runs
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at
  AND NOT (
    OLD.status='failed' AND OLD.reason='repair_failed' AND NEW.status='queued' AND NEW.ended_at IS NULL
    AND NEW.revision=OLD.revision+1 AND OLD.pause_requested_at IS NULL
    AND EXISTS (SELECT 1 FROM feature_closeouts c WHERE c.project_id=OLD.project_id AND c.run_id=OLD.id
      AND c.stage='pending' AND c.repair_count>0
      AND c.repair_count=(SELECT COUNT(*) FROM feature_repair_attempts a WHERE a.project_id=c.project_id AND a.run_id=c.run_id)
      AND NOT EXISTS (SELECT 1 FROM feature_repair_attempts a WHERE a.project_id=c.project_id AND a.run_id=c.run_id
        AND (a.stop_confirmed<>1 OR a.status NOT IN ('completed','failed','interrupted'))))
    AND EXISTS (SELECT 1 FROM state_events e WHERE e.project_id=OLD.project_id AND e.aggregate_type='run'
      AND e.aggregate_id=OLD.id AND e.aggregate_revision=NEW.revision AND e.event_type='execution.run.resumed'
      AND json_extract(e.payload,'$.recovery.kind')='feature_repair_failed'
      AND json_extract(e.payload,'$.recovery.priorRevision')=OLD.revision
      AND json_extract(e.payload,'$.recovery.priorEndedAt')=OLD.ended_at)
  )
BEGIN SELECT RAISE(ABORT, 'runs ended_at cannot be rewritten after settlement'); END;
`;

export const DOCUMENT_DECISIONS_SQL = `
CREATE TABLE document_decisions (
  id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_id TEXT NOT NULL, plan_digest TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
  principal_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE document_catalogs (
  id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  paths_json TEXT NOT NULL
);`;

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    sql: MIGRATION_001_SQL,
    checksum: sha256Hex(MIGRATION_001_SQL),
  },
  {
    version: 2,
    sql: MIGRATION_002_SQL,
    checksum: sha256Hex(MIGRATION_002_SQL),
  },
  {
    version: 3,
    sql: MIGRATION_003_SQL,
    checksum: sha256Hex(MIGRATION_003_SQL),
  },
  {
    version: 4,
    sql: MIGRATION_004_SQL,
    checksum: sha256Hex(MIGRATION_004_SQL),
  },
  {
    version: 5,
    sql: MIGRATION_005_SQL,
    checksum: sha256Hex(MIGRATION_005_SQL),
  },
  {
    version: 6,
    sql: MIGRATION_006_SQL,
    checksum: sha256Hex(MIGRATION_006_SQL),
  },
  {
    version: 7,
    sql: MIGRATION_007_SQL,
    checksum: sha256Hex(MIGRATION_007_SQL),
  },
  {
    version: 8,
    sql: MIGRATION_008_SQL,
    checksum: sha256Hex(MIGRATION_008_SQL),
  },
  {
    version: 9,
    sql: MIGRATION_009_SQL,
    checksum: sha256Hex(MIGRATION_009_SQL),
  },
  {
    version: 10,
    sql: MIGRATION_010_SQL,
    checksum: sha256Hex(MIGRATION_010_SQL),
  },
  {
    version: 11,
    sql: MIGRATION_011_SQL,
    checksum: sha256Hex(MIGRATION_011_SQL),
  },
  {
    version: 12,
    sql: MIGRATION_012_SQL,
    checksum: sha256Hex(MIGRATION_012_SQL),
  },
  {
    version: 13,
    sql: MIGRATION_013_SQL,
    checksum: sha256Hex(MIGRATION_013_SQL),
  },
  {
    version: 14,
    sql: MIGRATION_014_SQL,
    checksum: sha256Hex(MIGRATION_014_SQL),
  },
  {
    version: 15,
    sql: MIGRATION_015_SQL,
    checksum: sha256Hex(MIGRATION_015_SQL),
  },
  {
    version: 16,
    sql: MIGRATION_016_SQL,
    checksum: sha256Hex(MIGRATION_016_SQL),
  },
  { version: 17, sql: MIGRATION_017_SQL, checksum: sha256Hex(MIGRATION_017_SQL) },
  { version: 18, sql: MIGRATION_018_SQL, checksum: sha256Hex(MIGRATION_018_SQL) },
  { version: 19, sql: MIGRATION_019_SQL, checksum: sha256Hex(MIGRATION_019_SQL) },
  { version: 20, sql: MIGRATION_020_SQL, checksum: sha256Hex(MIGRATION_020_SQL) },
  { version: 21, sql: MIGRATION_021_SQL, checksum: sha256Hex(MIGRATION_021_SQL) },
  { version: 22, sql: MIGRATION_022_SQL, checksum: sha256Hex(MIGRATION_022_SQL) },
  { version: 23, sql: MIGRATION_023_SQL, checksum: sha256Hex(MIGRATION_023_SQL) },
  { version: 24, sql: MIGRATION_024_SQL, checksum: sha256Hex(MIGRATION_024_SQL), foreignKeysOff: true },
  { version: 25, sql: MIGRATION_025_SQL, checksum: sha256Hex(MIGRATION_025_SQL), foreignKeysOff: true },
  { version: 26, sql: MIGRATION_026_SQL, checksum: sha256Hex(MIGRATION_026_SQL) },
  { version: 27, sql: MIGRATION_027_SQL, checksum: sha256Hex(MIGRATION_027_SQL) },
  { version: 28, sql: MIGRATION_028_SQL, checksum: sha256Hex(MIGRATION_028_SQL) },
  { version: 29, sql: MIGRATION_029_SQL, checksum: sha256Hex(MIGRATION_029_SQL) },
  { version: 30, sql: MIGRATION_030_SQL, checksum: sha256Hex(MIGRATION_030_SQL), foreignKeysOff: true },
  { version: 31, sql: MIGRATION_031_SQL, checksum: sha256Hex(MIGRATION_031_SQL), foreignKeysOff: true },
  { version: 32, sql: MIGRATION_032_SQL, checksum: sha256Hex(MIGRATION_032_SQL) },
  { version: 33, sql: MIGRATION_033_SQL, checksum: sha256Hex(MIGRATION_033_SQL) },
  { version: 34, sql: MIGRATION_034_SQL, checksum: sha256Hex(MIGRATION_034_SQL) },
  { version: 35, sql: MIGRATION_035_SQL, checksum: sha256Hex(MIGRATION_035_SQL) },
  { version: 36, sql: MIGRATION_036_SQL, checksum: sha256Hex(MIGRATION_036_SQL), foreignKeysOff: true },
  { version: 37, sql: MIGRATION_037_SQL, checksum: sha256Hex(MIGRATION_037_SQL) },
  { version: 38, sql: MIGRATION_038_SQL, checksum: sha256Hex(MIGRATION_038_SQL), foreignKeysOff: true },
  { version: 39, sql: MIGRATION_039_SQL, checksum: sha256Hex(MIGRATION_039_SQL) },
  { version: 40, sql: MIGRATION_040_SQL, checksum: sha256Hex(MIGRATION_040_SQL) },
  { version: 41, sql: MIGRATION_041_SQL, checksum: sha256Hex(MIGRATION_041_SQL), foreignKeysOff: true },
  { version: 42, sql: MIGRATION_042_SQL, checksum: sha256Hex(MIGRATION_042_SQL) },
  { version: 43, sql: MIGRATION_043_SQL, checksum: sha256Hex(MIGRATION_043_SQL), foreignKeysOff: true },
  { version: 44, sql: MIGRATION_044_SQL, checksum: sha256Hex(MIGRATION_044_SQL) },
  { version: 45, sql: MIGRATION_045_SQL, checksum: sha256Hex(MIGRATION_045_SQL) },
  { version: 46, sql: MIGRATION_046_SQL, checksum: sha256Hex(MIGRATION_046_SQL) },
  { version: 47, sql: MIGRATION_047_SQL, checksum: sha256Hex(MIGRATION_047_SQL), foreignKeysOff: true },
  { version: 48, sql: MIGRATION_048_SQL, checksum: sha256Hex(MIGRATION_048_SQL) },
  { version: 49, sql: MIGRATION_049_SQL, checksum: sha256Hex(MIGRATION_049_SQL) },
  { version: 50, sql: MIGRATION_050_SQL, checksum: sha256Hex(MIGRATION_050_SQL), foreignKeysOff: true },
  { version: 51, sql: MIGRATION_051_SQL, checksum: sha256Hex(MIGRATION_051_SQL) },
  { version: 52, sql: MIGRATION_052_SQL, checksum: sha256Hex(MIGRATION_052_SQL) },
  { version: 53, sql: MIGRATION_053_SQL, checksum: sha256Hex(MIGRATION_053_SQL) },
  { version: 54, sql: MIGRATION_054_SQL, checksum: sha256Hex(MIGRATION_054_SQL) },
  { version: 55, sql: MIGRATION_055_SQL, checksum: sha256Hex(MIGRATION_055_SQL) },
  { version: 56, sql: PROJECT_DELETE_MIGRATION_SQL, checksum: sha256Hex(PROJECT_DELETE_MIGRATION_SQL) },
  { version: 57, sql: PROJECT_DELETE_CHECKPOINT_MIGRATION_SQL, checksum: sha256Hex(PROJECT_DELETE_CHECKPOINT_MIGRATION_SQL) },
  { version: 58, sql: RETENTION_CLEANUP_MIGRATION_SQL, checksum: sha256Hex(RETENTION_CLEANUP_MIGRATION_SQL), foreignKeysOff: true },
  { version: 59, sql: BACKUP_RECEIPT_MIGRATION_SQL, checksum: sha256Hex(BACKUP_RECEIPT_MIGRATION_SQL), foreignKeysOff: true },
  { version: 60, sql: VERIFICATION_PROCESS_RETENTION_MESSAGE_MIGRATION_SQL, checksum: sha256Hex(VERIFICATION_PROCESS_RETENTION_MESSAGE_MIGRATION_SQL) },
  { version: 61, sql: MIGRATION_061_SQL, checksum: sha256Hex(MIGRATION_061_SQL) },
  { version: 62, sql: MIGRATION_062_SQL, checksum: sha256Hex(MIGRATION_062_SQL) },
  { version: 63, sql: MIGRATION_063_SQL, checksum: sha256Hex(MIGRATION_063_SQL), foreignKeysOff: true },
  { version: 64, sql: FEATURE_CLOSEOUT_MIGRATION_SQL, checksum: sha256Hex(FEATURE_CLOSEOUT_MIGRATION_SQL) },
  { version: 65, sql: PRODUCTION_OPERATIONS_MIGRATION_SQL, checksum: sha256Hex(PRODUCTION_OPERATIONS_MIGRATION_SQL) },
  { version: 66, sql: TASK_LANGUAGES_MIGRATION_SQL, checksum: sha256Hex(TASK_LANGUAGES_MIGRATION_SQL) },
  { version: 67, sql: WORKFLOW_LOCALE_MIGRATION_SQL, checksum: sha256Hex(WORKFLOW_LOCALE_MIGRATION_SQL) },
  { version: 68, sql: MANAGED_DOCUMENTS_MIGRATION_SQL, checksum: sha256Hex(MANAGED_DOCUMENTS_MIGRATION_SQL) },
  { version: 69, sql: ENTITY_DISPLAY_CODES_MIGRATION_SQL, checksum: sha256Hex(ENTITY_DISPLAY_CODES_MIGRATION_SQL) },
  { version: 70, sql: GIT_NAMING_MIGRATION_SQL, checksum: sha256Hex(GIT_NAMING_MIGRATION_SQL) },
  { version: 71, sql: MIGRATION_071_SQL, checksum: sha256Hex(MIGRATION_071_SQL) },
  { version: 72, sql: DAG_EXECUTION_ASSEMBLY_MIGRATION_SQL, checksum: sha256Hex(DAG_EXECUTION_ASSEMBLY_MIGRATION_SQL) },
  { version: 73, sql: INTEGRATION_REPAIR_AUTHORIZATION_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_AUTHORIZATION_MIGRATION_SQL) },
  { version: 74, sql: INTEGRATION_REPAIR_ATTEMPTS_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_ATTEMPTS_MIGRATION_SQL) },
  { version: 75, sql: INTEGRATION_REPAIR_CONTEXTS_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_CONTEXTS_MIGRATION_SQL) },
  { version: 76, sql: INTEGRATION_REPAIR_CANDIDATES_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_CANDIDATES_MIGRATION_SQL) },
  { version: 77, sql: INTEGRATION_REPAIR_VERIFICATIONS_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_VERIFICATIONS_MIGRATION_SQL) },
  { version: 78, sql: VERIFICATION_POLICY_SNAPSHOTS_SQL, checksum: sha256Hex(VERIFICATION_POLICY_SNAPSHOTS_SQL) },
  { version: 79, sql: BATCH_DELIVERY_MIGRATION_SQL, checksum: sha256Hex(BATCH_DELIVERY_MIGRATION_SQL) },
  { version: 80, sql: INTEGRATION_REVERIFICATION_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REVERIFICATION_MIGRATION_SQL) },
  { version: 81, sql: INTEGRATION_REPAIR_RETRY_MIGRATION_SQL, checksum: sha256Hex(INTEGRATION_REPAIR_RETRY_MIGRATION_SQL) },
  { version: 82, sql: ARTIFACT_LOCATOR_INDEX_SQL, checksum: sha256Hex(ARTIFACT_LOCATOR_INDEX_SQL) },
  { version: 83, sql: RUN_BUDGET_AMENDMENT_SQL, checksum: sha256Hex(RUN_BUDGET_AMENDMENT_SQL) },
  { version: 84, sql: RUN_DEADLINE_AMENDMENT_SQL, checksum: sha256Hex(RUN_DEADLINE_AMENDMENT_SQL) },
  { version: 85, sql: PAUSED_RUN_BUDGET_RECOVERY_SQL, checksum: sha256Hex(PAUSED_RUN_BUDGET_RECOVERY_SQL) },
  { version: 86, sql: RUN_ATTEMPT_CAP_SWITCH_SQL, checksum: sha256Hex(RUN_ATTEMPT_CAP_SWITCH_SQL) },
  { version: 87, sql: NOTIFICATION_DESTINATION_PROGRESS_SQL, checksum: sha256Hex(NOTIFICATION_DESTINATION_PROGRESS_SQL) },
  { version: 88, sql: PLANNING_CONCURRENCY_SQL, checksum: sha256Hex(PLANNING_CONCURRENCY_SQL) },
  { version: 89, sql: FEATURE_REPAIR_RECOVERY_SQL, checksum: sha256Hex(FEATURE_REPAIR_RECOVERY_SQL) },
  { version: 90, sql: DOCUMENT_DECISIONS_SQL, checksum: sha256Hex(DOCUMENT_DECISIONS_SQL) },
];
