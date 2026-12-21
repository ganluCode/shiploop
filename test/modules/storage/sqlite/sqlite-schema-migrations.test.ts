/**
 * F-003 Drizzle Schema 与可版本控制 SQLite 迁移回归（真实临时 SQLite，非 mock）。
 *
 * 覆盖（P01-2 / F-003 验收点，全部为真实断言）：
 * - 迁移描述符：唯一递增版本（自 1 起）、稳定 SHA-256 校验摘要（与 SQL 内容一致、
 *   可经 F-002 ports 契约 validateMigrationDescriptor 校验）；SQL 为自包含 DDL，
 *   不含文件系统路径、cwd 或源码位置，随构建产物（dist 内编译模块）可定位；
 * - 空临时库执行 v1 迁移后建立 projects、repository_bindings、global_settings、
 *   project_settings、artifacts、schema_migrations 六表，不生成 Phase/Feature/Task/
 *   Run/Attempt/Batch/Session/Chat 等后续表；v2 迁移（P01-3 / F-006）新增
 *   state_events 审计表；v3 迁移（P02-2 / F-006）新增 command_receipts 幂等命令
 *   回执表；重复应用同一迁移真实失败；
 * - 实际表/列/索引与 Drizzle Schema 一致：列名/可空性/主键/默认值经 pragma table_info
 *   与 getTableColumns/getTableConfig 交叉核对；命名 CHECK 与索引（含 UNIQUE）经
 *   sqlite_master 与 pragma index_list/index_info 核对；外键目标与 ON DELETE RESTRICT
 *   经 pragma foreign_key_list 核对；
 * - 真实 SQL 失败样例：revision/版本/size 数值限制、状态枚举、JSON 合法性（含 labels
 *   数组类型）、摘要长度/小写 hex、全局单例 id=global、项目配置 UNIQUE(project_id)、
 *   仓库规范路径唯一、ready 必须带 hash/size、缺失项目外键失败、被引用行 RESTRICT 删除
 *   保护——每项都断言抛错且行数不变；关闭重开后 schema 与数据逐字段一致。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../packages/core/src/adapters/sqlite/schema.ts';
import { SQLITE_MIGRATIONS } from '../../../../packages/core/src/adapters/sqlite/migrations.ts';
import { validateMigrationDescriptor } from '../../../../packages/core/src/ports/migrations.ts';
import { computeNotificationPolicyDigest, DEFAULT_NOTIFICATION_DELIVERY_POLICY } from '../../../../packages/core/src/ports/notification-delivery.ts';
import { openSqliteConnection } from '../../../../packages/core/src/adapters/sqlite/connection.ts';
import { withTempSandbox } from '../../../helpers/temp-sandbox.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

type CoreConnection = ReturnType<typeof openSqliteConnection>;
type CoreDatabase = CoreConnection['database'];

/** Drizzle Schema 声明的全部表：名称必须与设计 11 §3/§8/§9 的逻辑表一致。 */
const SCHEMA_TABLES = [
  ['entity_display_codes', schema.entityDisplayCodes],
  ['projects', schema.projects],
  ['repository_bindings', schema.repositoryBindings],
  ['repository_binding_snapshots', schema.repositoryBindingSnapshots],
  ['global_settings', schema.globalSettings],
  ['project_settings', schema.projectSettings],
  // P06-1 / F-002：不可变项目画像与项目能力模块版本（迁移 v48）。
  ['project_profiles', schema.projectProfiles],
  ['capability_modules', schema.capabilityModules],
  // P06-2 / F-001：项目隔离文档、不可变文档版本与轻量记忆（迁移 v49）。
  ['documents', schema.documents],
  ['document_catalogs', schema.documentCatalogs],
  ['document_decisions', schema.documentDecisions],
  ['managed_document_sources', schema.managedDocumentSources],
  ['feature_document_sources', schema.featureDocumentSources],
  ['document_versions', schema.documentVersions],
  ['memory_records', schema.memoryRecords],
  ['artifacts', schema.artifacts],
  // P01-3 / F-006：状态事件审计切片（设计 11 §9）。
  ['state_events', schema.stateEvents],
  // P02-2 / F-006：幂等命令回执（契约 §10）。
  ['command_receipts', schema.commandReceipts],
  // P02-3 / F-007：基线作用域四表（契约 §10，迁移 v4）。
  ['baseline_authorizations', schema.baselineAuthorizations],
  ['baseline_operations', schema.baselineOperations],
  ['baseline_check_results', schema.baselineCheckResults],
  ['baseline_occupancy', schema.baselineOccupancy],
  // P03-1 / F-002：计划结构四表（docs/phases/p03/p03-1-plan-import-contract.md 与设计 11 §4，迁移 v6）。
  ['phases', schema.phases],
  ['features', schema.features],
  ['tasks', schema.tasks],
  ['task_approval_items', schema.taskApprovalItems],
  ['task_dependencies', schema.taskDependencies],
  // P05-2 / F-001：同项目同 Phase 的 Feature DAG 依赖边（迁移 v37）。
  ['feature_dependencies', schema.featureDependencies],
  // P03-2 / F-002：计划决策记录（docs/phases/p03/p03-2-plan-approval-contract.md 与设计 11 §7，迁移 v7）。
  ['approvals', schema.approvals],
  // P03-3 / F-002：单 Feature 执行域三表（docs/phases/p03/p03-3-execution-schema-contract.md 与
  // 设计 11 §5，迁移 v9）；P03-3 / F-006：Task 尝试预占账本（迁移 v11）；
  // P03-3 / F-007：Runtime 启动预占账本（迁移 v12）。
  ['execution_batches', schema.executionBatches],
  ['execution_batch_members', schema.executionBatchMembers],
  ['runs', schema.runs],
  // P03-9 / F-002：Run/Batch 取消的持久停止 operation（迁移 v28）。
  ['execution_stop_operations', schema.executionStopOperations],
  ['batch_budget_revisions', schema.batchBudgetRevisions],
  ['task_attempt_reservations', schema.taskAttemptReservations],
  ['runtime_start_reservations', schema.runtimeStartReservations],
  ['run_outcome_settlements', schema.runOutcomeSettlements],
  ['attempts', schema.attempts],
  ['workspace_leases', schema.workspaceLeases],
  ['managed_workspaces', schema.managedWorkspaces],
  ['workspace_operations', schema.workspaceOperations],
  ['task_claim_receipts', schema.taskClaimReceipts],
  ['attempt_notifications', schema.attemptNotifications],
  ['attempt_notification_diagnostics', schema.attemptNotificationDiagnostics],
  // P03-6 / F-006：最小 Work Session 与 Attempt 执行诊断持久关联（迁移 v20）。
  ['sessions', schema.sessions],
  // P04-5 / F-001：Work 公开消息索引与 recording manifest（迁移 v32）。
  ['session_messages', schema.sessionMessages],
  ['recording_manifests', schema.recordingManifests],
  // P04-9 / F-001：Run 级持久派发认领与单执行槽位（迁移 v33）。
  ['run_dispatch_claims', schema.runDispatchClaims],
  ['execution_slot_claims', schema.executionSlotClaims],
  // P04-9 / F-002：Run 持久入队意图（迁移 v34）。
  ['run_dispatch_intents', schema.runDispatchIntents],
  // P05-1 / F-002：一次性规划上下文（迁移 v35）。
  ['planning_contexts', schema.planningContexts],
  // P03-7 / F-002：VerificationBatch / CheckResult 与不可变验证证据身份（迁移 v21）。
  ['verification_batches', schema.verificationBatches],
  ['verification_processes', schema.verificationProcesses],
  ['check_results', schema.checkResults],
  // P03-8 / F-002：受控 Git 操作意图与回执（迁移 v26）。
  ['git_operations', schema.gitOperations],
  ['git_integration_commands', schema.gitIntegrationCommands],
  ['git_integration_observations', schema.gitIntegrationObservations],
  // P05-5 / F-002：Feature 共享资源租约（迁移 v40）。
  ['feature_resource_leases', schema.featureResourceLeases],
  // P05-6 / F-002：冻结的集成计划和前置成果快照（迁移 v42）。
  ['integration_plans', schema.integrationPlans],
  ['integration_predecessor_snapshots', schema.integrationPredecessorSnapshots],
  // P05-9 / F-003：Phase 交付候选冻结事实与收尾生命周期。
  ['phase_delivery_candidates', schema.phaseDeliveryCandidates],
  // P05-9 / F-004：人工批准绑定及失效事实。
  ['phase_delivery_approvals', schema.phaseDeliveryApprovals],
  // P07-3 / F-002：Core/Host 共享维护占用 fencing（迁移 v55）。
  ['maintenance_occupancy', schema.maintenanceOccupancy],
  // P07-3 / F-013：清理/轮换的持久操作与逐项检查点（迁移 v58）。
  ['retention_operations', schema.retentionOperations],
  ['retention_operation_items', schema.retentionOperationItems],
  // P07-4 / F-004：独立通知 delivery、扫描水位与本地结果记录（迁移 v61）。
  ['notification_deliveries', schema.notificationDeliveries],
  ['notification_scan_state', schema.notificationScanState],
  ['notification_delivery_results', schema.notificationDeliveryResults],
  ['project_delete_operations', schema.projectDeleteOperations],
  ['project_delete_steps', schema.projectDeleteSteps],
  ['project_delete_receipts', schema.projectDeleteReceipts],
  ['schema_migrations', schema.schemaMigrations],
  ['feature_closeouts', schema.featureCloseouts],
  ['feature_repair_attempts', schema.featureRepairAttempts],
  ['git_pushes', schema.gitPushes],
  ['run_execution_baselines', schema.runExecutionBaselines],
  ['integration_execution_claims', schema.integrationExecutionClaims],
  ['integration_processes', schema.integrationProcesses],
  ['batch_delivery_processes',schema.batchDeliveryProcesses],
  ['batch_delivery_repair_authorizations',schema.batchDeliveryRepairAuthorizations],
  ['batch_repair_events',schema.batchRepairEvents],
  ['integration_repair_authorizations', schema.integrationRepairAuthorizations],
  ['integration_repair_attempts', schema.integrationRepairAttempts],
  ['integration_repair_contexts', schema.integrationRepairContexts],
  ['integration_repair_candidate_holds', schema.integrationRepairCandidateHolds],
  ['integration_repair_verifications', schema.integrationRepairVerifications],
] as const;

const EXPECTED_TABLE_NAMES = [
  ...SCHEMA_TABLES.map(([name]) => name),
  // v45 GitAgent repair tables are migration-owned execution tables and are
  // intentionally not part of the Drizzle public schema list above.
  'git_agent_repairs',
  'git_agent_repair_commands',
  'git_agent_repair_attempts',
  'verification_policy_snapshots',
  'integration_reverification_attempts',
].sort();

/** 迁移与未来功能明确不在本 Feature 建立的后续表（设计 11 §4-§7、§9）。
 * P07-4 / F-004 已建立 notification_deliveries 等三表（迁移 v61），从禁止清单移除；
 * notification_channels（可编辑外部渠道表）仍属未来范围：内置固定本地渠道不建渠道表。 */
const FORBIDDEN_TABLE_NAMES = [
  'chat_turns',
  'check_definitions',
  'operations',
  'notification_channels',
];

const VALID_SHA256 = 'ab'.repeat(32);
/** 第二个合法 64 位小写 hex（P03-2 / F-003：检查政策身份摘要种子）。 */
const VALID_SHA256_B = 'cd'.repeat(32);
const OTHER_SHA256 = 'cd'.repeat(32);
const NOW_MS = 1_700_000_123_456;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 在独立临时沙箱中打开文件库并应用全部已声明迁移（真实 exec，非 mock）。 */
function withMigratedDatabase<T>(fn: (db: CoreDatabase, root: string) => T): T {
  return withTempSandbox(
    (root) => {
      const connection = openSqliteConnection(join(root, 'state.db'));
      try {
        const db = connection.database;
        db.exec('PRAGMA foreign_keys = ON');
        for (const migration of SQLITE_MIGRATIONS) {
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec(migration.sql);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        }
        return fn(db, root);
      } finally {
        connection.close();
      }
    },
    { prefix: 'shiploop-f003-' },
  );
}

function listUserTables(db: CoreDatabase): string[] {
  const rows = db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  return rows.map((row) => row.name);
}

type TableInfoRow = {
  name: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden: number;
};

function tableInfo(db: CoreDatabase, tableName: string): TableInfoRow[] {
  return db.prepare<[], TableInfoRow>(`PRAGMA table_xinfo(${tableName})`).all();
}

function tableDdl(db: CoreDatabase, tableName: string): string {
  const row = db
    .prepare<[string], { sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  expect(row, `${tableName} 的 DDL 必须存在于 sqlite_master`).toBeDefined();
  return String(row?.sql);
}

function countRows(db: CoreDatabase, tableName: string): number {
  const row = db.prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName}`).get();
  return Number(row?.count ?? 0);
}

// ---------------------------------------------------------------------------
// 夹具级合法种子：真实 INSERT，供失败样例测试在其上注入非法记录。
// ---------------------------------------------------------------------------

function seedProject(db: CoreDatabase, id = 'proj-1'): void {
  db.prepare(
    'INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, description, labels) ' +
      "VALUES (?, ?, 1, ?, '示例项目', 'active', NULL, '[]')",
  ).run(id, NOW_MS, NOW_MS);
}

function seedBinding(db: CoreDatabase, id = 'bind-1', projectId = 'proj-1', canonicalPath = '/repo/a'): void {
  db.prepare(
    'INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, git_common_dir, repo_identity) ' +
      "VALUES (?, ?, ?, 1, ?, ?, NULL, 'identity-1')",
  ).run(id, NOW_MS, projectId, NOW_MS, canonicalPath);
}

function seedGlobalSettings(db: CoreDatabase): void {
  db.prepare(
    'INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) ' +
      "VALUES ('global', ?, 1, ?, 1, ?)",
  ).run(NOW_MS, NOW_MS, JSON.stringify({ schemaVersion: 1, strategies: {} }));
}

function seedProjectSettings(db: CoreDatabase, projectId = 'proj-1', id = 'ps-1'): void {
  db.prepare(
    'INSERT INTO project_settings (id, created_at, project_id, revision, updated_at, schema_version, payload) ' +
      'VALUES (?, ?, ?, 1, ?, 1, ?)',
  ).run(id, NOW_MS, projectId, NOW_MS, JSON.stringify({ schemaVersion: 1, strategies: {} }));
}

function seedArtifact(db: CoreDatabase, id = 'art-1', projectId = 'proj-1'): void {
  db.prepare(
    'INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, status, media_type, expected_hash, version, storage_locator) ' +
      "VALUES (?, ?, ?, 1, ?, 'report', 'pending', 'application/json', ?, 1, 'artifacts/a1/v1/report.json')",
  ).run(id, NOW_MS, projectId, NOW_MS, VALID_SHA256);
}

function seedStateEvent(
  db: CoreDatabase,
  id = 'ev-1',
  projectId: string | null = 'proj-1',
  aggregateType = 'project',
): void {
  db.prepare(
    'INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) ' +
      'VALUES (?, ?, 1, ?, ?, 1, ?, ?, ?, 1, ?, ?)',
  ).run(
    id,
    NOW_MS,
    NOW_MS,
    projectId,
    'project.metadata_updated',
    aggregateType,
    projectId ?? 'global',
    JSON.stringify({ changedFields: ['displayName'] }),
    NOW_MS,
  );
}

/** P07-4 / F-004：合法 pending delivery 种子（默认策略摘要；表级直接 SQL）。 */
function seedNotificationDelivery(db: CoreDatabase, id = 'nd-1', projectId = 'proj-1'): void {
  db.prepare(
    'INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) ' +
      "VALUES (?, 1, ?, ?, ?, '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', ?, 'pending', 0, ?, 1, ?)",
  ).run(id, NOW_MS, NOW_MS, projectId, JSON.stringify({ cancelled: true }), NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY));
}

/** P02-2 / F-006：合法 completed 注册回执种子（registration scope，project_id NULL）。 */
function seedCommandReceipt(
  db: CoreDatabase,
  id = 'rc-1',
  principalId = 'local-owner',
  commandId = '11111111-1111-4111-8111-111111111111',
): void {
  db.prepare(
    'INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) ' +
      "VALUES (?, ?, 1, ?, ?, ?, 'registration', NULL, 'project.register', ?, 'completed', ?, ?, NULL, NULL, NULL, ?, ?)",
  ).run(
    id,
    NOW_MS,
    NOW_MS,
    principalId,
    commandId,
    VALID_SHA256,
    JSON.stringify({ status: 'registered' }),
    `v1.${'A'.repeat(43)}`,
    NOW_MS,
    NOW_MS,
  );
}

/** P03-1 计划结构种子：open Phase（proj-1）。 */
function seedPhase(db: CoreDatabase, id = 'phase-1', projectId = 'proj-1'): void {
  db.prepare(
    'INSERT INTO phases (id, created_at, project_id, revision, updated_at, title, status, description, labels) ' +
      "VALUES (?, ?, ?, 1, ?, '阶段一', 'open', NULL, '[]')",
  ).run(id, NOW_MS, projectId, NOW_MS);
}

/** P03-1 计划结构种子：draft Feature（含当前 plan_digest）。 */
function seedFeature(
  db: CoreDatabase,
  id = 'feature-1',
  projectId = 'proj-1',
  phaseId = 'phase-1',
  planDigest: string | null = VALID_SHA256,
): void {
  db.prepare(
    'INSERT INTO features (id, created_at, project_id, revision, updated_at, phase_id, title, status, plan_status, description, labels, source_refs, plan_digest) ' +
      "VALUES (?, ?, ?, 1, ?, ?, '特性一', 'draft', 'draft', NULL, '[]', '[]', ?)",
  ).run(id, NOW_MS, projectId, NOW_MS, phaseId, planDigest);
}

/** P03-2 / F-002 计划决策种子：已决定（approved）记录绑定 subject_digest + 检查政策摘要（F-003）。 */
function seedApproval(
  db: CoreDatabase,
  id = 'appr-1',
  projectId = 'proj-1',
  subjectId = 'feature-1',
  subjectDigest = VALID_SHA256,
  status = 'approved',
  checkPolicyDigest: string | null = VALID_SHA256_B,
): void {
  db.prepare(
    'INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, check_policy_digest, status, decision_actor, reason, decided_at) ' +
      "VALUES (?, ?, ?, 1, ?, 'feature_plan', ?, ?, ?, ?, 'local-owner', ?, ?)",
  ).run(id, NOW_MS, projectId, NOW_MS, subjectId, subjectDigest, checkPolicyDigest, status, null, NOW_MS);
}

// ---------------------------------------------------------------------------
// 迁移描述符与自包含性
// ---------------------------------------------------------------------------

describe('F-003 versioned migration descriptors', () => {
  it('declares migrations with unique ascending versions starting at 1', () => {
    expect(SQLITE_MIGRATIONS.length).toBeGreaterThan(0);
    expect(SQLITE_MIGRATIONS[0]?.version).toBe(1);
    for (let index = 1; index < SQLITE_MIGRATIONS.length; index += 1) {
      const previous = SQLITE_MIGRATIONS[index - 1]?.version ?? 0;
      const current = SQLITE_MIGRATIONS[index]?.version ?? 0;
      expect(
        current,
        `迁移版本必须严格递增：第 ${index} 个为 ${current}，前一个为 ${previous}`,
      ).toBeGreaterThan(previous);
    }
  });

  it('derives a stable lowercase SHA-256 checksum from the migration SQL content', () => {
    for (const migration of SQLITE_MIGRATIONS) {
      expect(migration.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(migration.checksum).toBe(sha256Hex(migration.sql));
      // F-002 ports 契约可校验同一描述符形态（版本 + 摘要），不依赖实现细节。
      expect(() =>
        validateMigrationDescriptor(
          { version: migration.version, checksum: migration.checksum },
          'F-003-test',
        ),
      ).not.toThrow();
    }
  });

  it('embeds self-contained DDL that ships with the build artifacts, free of source-cwd or absolute paths', () => {
    // 迁移内容内嵌在编译模块中（packages/core/dist/adapters/sqlite/migrations.js），
    // 属于包 tsconfig include 的 src/**/*.ts 编译范围；这里断言其不读取任何外部文件。
    const sourcePath = resolve(repoRoot, 'packages/core/src/adapters/sqlite/migrations.ts');
    expect(existsSync(sourcePath)).toBe(true);
    const source = readFileSync(sourcePath, 'utf-8');
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bfrom\s+['"]node:(fs|path)['"]/);
    for (const migration of SQLITE_MIGRATIONS) {
      expect(migration.sql).not.toMatch(/\/Users\/|process\.cwd|__dirname|import\.meta/);
    }
    // v1 建立基础六表；v2（P01-3 / F-006）建立 state_events 审计表；
    // v3（P02-2 / F-006）建立 command_receipts 幂等回执表；v6（P03-1 / F-002）
    // 建立计划结构四表（phases/features/tasks/task_dependencies）。
    expect(SQLITE_MIGRATIONS[0]?.sql).toMatch(/CREATE TABLE projects/);
    expect(SQLITE_MIGRATIONS[0]?.sql).toMatch(/CREATE TABLE schema_migrations/);
    expect(SQLITE_MIGRATIONS[1]?.sql).toMatch(/CREATE TABLE state_events/);
    expect(SQLITE_MIGRATIONS[2]?.sql).toMatch(/CREATE TABLE command_receipts/);
    expect(SQLITE_MIGRATIONS[5]?.sql).toMatch(/CREATE TABLE phases/);
    expect(SQLITE_MIGRATIONS[5]?.sql).toMatch(/CREATE TABLE features/);
    expect(SQLITE_MIGRATIONS[5]?.sql).toMatch(/CREATE TABLE tasks/);
    expect(SQLITE_MIGRATIONS[5]?.sql).toMatch(/CREATE TABLE task_dependencies/);
    expect(SQLITE_MIGRATIONS[6]?.sql).toMatch(/CREATE TABLE approvals/);
    // P03-2 / F-002：不建计划/配置历史版本表（PRD §5 明确不建设范围）。
    const allMigrationSql = SQLITE_MIGRATIONS.map((migration) => migration.sql).join('\n');
    for (const forbidden of ['plan_revisions', 'configuration_revisions', 'feature_revisions']) {
      expect(allMigrationSql).not.toMatch(new RegExp(`CREATE TABLE (IF NOT EXISTS )?${forbidden}`));
    }
  });
});

// ---------------------------------------------------------------------------
// 空临时库迁移执行与表集合
// ---------------------------------------------------------------------------

describe('F-003 versioned migrations applied to an empty temporary database', () => {
  it('creates exactly the designed tables and no future-phase tables', () => {
    withMigratedDatabase((db) => {
      expect(listUserTables(db)).toEqual(EXPECTED_TABLE_NAMES);
      for (const forbidden of FORBIDDEN_TABLE_NAMES) {
        expect(listUserTables(db), `不得生成后续表 ${forbidden}`).not.toContain(forbidden);
      }
    });
  });

  it('fails recognizably when the same migration is applied a second time', () => {
    withMigratedDatabase((db) => {
      expect(() => db.exec(SQLITE_MIGRATIONS[0]?.sql ?? '')).toThrow(/already exists/i);
      // 重复应用失败不损坏既有结构。
      expect(listUserTables(db)).toEqual(EXPECTED_TABLE_NAMES);
    });
  });

  it('keeps the schema intact across close and reopen of the same file database', () => {
    withTempSandbox(
      (root) => {
        const dbPath = join(root, 'state.db');
        const first = openSqliteConnection(dbPath);
        first.database.exec('PRAGMA foreign_keys = ON');
        for (const migration of SQLITE_MIGRATIONS) {
          first.database.exec(migration.sql);
        }
        seedProject(first.database);
        seedProjectSettings(first.database);
        first.close();

        const second = openSqliteConnection(dbPath);
        try {
          expect(listUserTables(second.database)).toEqual(EXPECTED_TABLE_NAMES);
          expect(countRows(second.database, 'projects')).toBe(1);
          expect(countRows(second.database, 'project_settings')).toBe(1);
        } finally {
          second.close();
        }
      },
      { prefix: 'shiploop-f003-reopen-' },
    );
  });
});

// ---------------------------------------------------------------------------
// Drizzle Schema 与实际 DDL 的一致性交叉核对
// ---------------------------------------------------------------------------

describe('F-003 migrated DDL matches the Drizzle schema', () => {
  it('keeps column names, nullability, primary keys and default presence aligned', () => {
    withMigratedDatabase((db) => {
      for (const [tableName, table] of SCHEMA_TABLES) {
        const actual = tableInfo(db, tableName).sort((a, b) => a.name.localeCompare(b.name));
        const drizzleColumns = (
          Object.values(getTableColumns(table)) as {
            name: string;
            notNull: boolean;
            primary: boolean;
            hasDefault: boolean;
            generated?: { mode?: string };
          }[]
        ).sort((a, b) => a.name.localeCompare(b.name));
        expect(
          actual.map((row) => row.name),
          `${tableName} 实际列必须与 Drizzle Schema 完全一致`,
        ).toEqual(drizzleColumns.map((column) => column.name));
        const compositePrimary = getTableConfig(table).primaryKeys.flatMap(key => key.columns.map(column => column.name));
        for (const column of drizzleColumns) {
          const info = actual.find((row) => row.name === column.name);
          expect(info, `${tableName}.${column.name} 必须存在于实际 DDL`).toBeDefined();
          if (column.primary || compositePrimary.includes(column.name)) {
            expect(info?.pk, `${tableName}.${column.name} 必须是主键`).toBeGreaterThan(0);
            if (compositePrimary.includes(column.name)) {
              expect(info?.pk).toBe(compositePrimary.indexOf(column.name) + 1);
              expect(info?.notnull).toBe(column.notNull ? 1 : 0);
            }
          } else {
            expect(info?.pk, `${tableName}.${column.name} 不得是主键`).toBe(0);
            expect(info?.notnull, `${tableName}.${column.name} 的 NOT NULL 必须一致`).toBe(
              column.notNull ? 1 : 0,
            );
          }
          expect(info?.hidden, `${tableName}.${column.name} 生成列模式必须一致`).toBe(
            column.generated === undefined ? 0 : column.generated.mode === 'stored' ? 3 : 2,
          );
          expect(info?.dflt_value !== null, `${tableName}.${column.name} 默认值存在性必须一致`).toBe(
            column.hasDefault && column.generated === undefined,
          );
        }
      }
    });
  });

  it('declares every named CHECK constraint from the Drizzle schema in the actual DDL', () => {
    withMigratedDatabase((db) => {
      for (const [tableName, table] of SCHEMA_TABLES) {
        const ddl = tableDdl(db, tableName);
        const actualNames = [...ddl.matchAll(/CONSTRAINT\s+([A-Za-z0-9_]+)\s+CHECK/g)].map(
          (match) => match[1],
        );
        const expectedNames = getTableConfig(table).checks.map((check) => check.name).sort();
        expect(
          actualNames.sort(),
          `${tableName} 的 CHECK 约束必须与 Drizzle Schema 一致`,
        ).toEqual(expectedNames);
      }
    });
  });

  it('keeps declared indexes and UNIQUE constraints aligned, including composite keys', () => {
    withMigratedDatabase((db) => {
      for (const [tableName, table] of SCHEMA_TABLES) {
        const configIndexes = getTableConfig(table).indexes;
        const actualRows = db
          .prepare<[], { name: string; unique: number; origin: string; partial: number }>(
            `PRAGMA index_list(${tableName})`,
          )
          .all()
          .filter((row) => row.origin === 'c');
        expect(
          actualRows.map((row) => row.name).sort(),
          `${tableName} 的 CREATE INDEX 索引必须与 Drizzle Schema 一致`,
        ).toEqual(configIndexes.map((index) => index.config.name).sort());
        for (const index of configIndexes) {
          const row = actualRows.find((candidate) => candidate.name === index.config.name);
          expect(row, `${tableName} 索引 ${index.config.name} 必须存在`).toBeDefined();
          expect(row?.unique).toBe(index.config.unique ? 1 : 0);
          // 部分索引（条件唯一）：DDL 的 WHERE 谓词存在性与 Drizzle .where() 一致。
          expect(
            row?.partial ?? 0,
            `${tableName} 索引 ${index.config.name} 的 partial 标志必须一致`,
          ).toBe(index.config.where ? 1 : 0);
          const actualColumns = db
            .prepare<[string], { name: string }>('SELECT name FROM pragma_index_info(?)')
            .all(index.config.name)
            .map((info) => info.name);
          expect(actualColumns).toEqual(
            (index.config.columns as readonly { name: string }[]).map((column) => column.name),
          );
        }
      }
    });
  });

  it('enforces same-project RESTRICT foreign keys declared by the Drizzle schema', () => {
    withMigratedDatabase((db) => {
      // 期望的外键映射（子列 → 父列；复合外键逐列对应），含 F-008 补齐的同项目复合外键
      // 与 P02-3 / F-007 基线四表的同项目复合外键/制品引用外键。
      const expectedFks = new Set([
        'run_execution_baselines:(project_id,run_id)->runs.(project_id,id)',
        'run_execution_baselines:(project_id,integration_id)->integration_plans.(project_id,id)',
        'run_execution_baselines:(project_id,repository_binding_id)->repository_bindings.(project_id,id)',
        'integration_execution_claims:(project_id,run_id)->runs.(project_id,id)',
        'integration_execution_claims:(project_id,source_plan_id)->integration_plans.(project_id,id)',
        'integration_processes:(project_id,operation_id)->integration_execution_claims.(project_id,operation_id)',
        'batch_delivery_processes:(project_id,operation_id)->git_operations.(project_id,id)',
        'batch_repair_events:(project_id,authorization_id)->batch_delivery_repair_authorizations.(project_id,authorization_id)',
        'integration_repair_authorizations:(project_id,operation_id)->integration_execution_claims.(project_id,operation_id)',
        'integration_repair_authorizations:(project_id,run_id)->runs.(project_id,id)',
        'integration_repair_attempts:(project_id,repair_id)->integration_repair_authorizations.(project_id,repair_id)',
        'integration_repair_attempts:(project_id,operation_id)->integration_execution_claims.(project_id,operation_id)',
        'integration_repair_attempts:(project_id,run_id)->runs.(project_id,id)',
        'integration_repair_contexts:(project_id,repair_id)->integration_repair_authorizations.(project_id,repair_id)',
        'integration_repair_contexts:(project_id,artifact_id)->artifacts.(project_id,id)',
        'integration_repair_candidate_holds:(project_id,repair_id)->integration_repair_authorizations.(project_id,repair_id)',
        'integration_repair_candidate_holds:(project_id,attempt_id)->integration_repair_attempts.(project_id,attempt_id)',
        'integration_repair_verifications:(project_id,repair_id)->integration_repair_authorizations.(project_id,repair_id)',
        'integration_repair_verifications:(project_id,attempt_id)->integration_repair_attempts.(project_id,attempt_id)',
        'integration_repair_verifications:(project_id,artifact_id)->artifacts.(project_id,id)',
        'entity_display_codes:(project_id)->projects.(id)',
        'feature_closeouts:(project_id)->projects.(id)',
        'feature_closeouts:(project_id,run_id)->runs.(project_id,id)',
        'feature_closeouts:(project_id,feature_id)->features.(project_id,id)',
        'feature_repair_attempts:(project_id)->projects.(id)',
        'feature_repair_attempts:(project_id,run_id)->runs.(project_id,id)',
        'git_pushes:(project_id)->projects.(id)',
        'git_pushes:(project_id,run_id)->runs.(project_id,id)',
        'project_delete_steps:(operation_id)->project_delete_operations.(id)',
        'verification_processes:(batch_id)->verification_batches.(id)',
        'projects:(repository_binding_id)->repository_bindings.(id)',
        'projects:(id,repository_binding_id)->repository_bindings.(project_id,id)',
        'repository_bindings:(project_id)->projects.(id)',
        'repository_binding_snapshots:(project_id)->projects.(id)',
        'repository_binding_snapshots:(binding_id)->repository_bindings.(id)',
        'repository_binding_snapshots:(project_id,binding_id)->repository_bindings.(project_id,id)',
        'project_settings:(project_id)->projects.(id)',
        'project_profiles:(project_id)->projects.(id)',
        'capability_modules:(project_id)->projects.(id)',
        'documents:(project_id)->projects.(id)',
        'managed_document_sources:(project_id)->projects.(id)',
        'document_catalogs:(project_id)->projects.(id)',
        'document_decisions:(project_id)->projects.(id)',
        'managed_document_sources:(project_id,document_id)->documents.(project_id,id)',
        'feature_document_sources:(project_id,feature_id)->features.(project_id,id)',
        'feature_document_sources:(project_id,path)->managed_document_sources.(project_id,path)',
        'document_versions:(project_id)->projects.(id)',
        'document_versions:(project_id,document_id)->documents.(project_id,id)',
        'document_versions:(project_id,content_ref)->artifacts.(project_id,id)',
        'memory_records:(project_id)->projects.(id)',
        'memory_records:(project_id,content_ref)->artifacts.(project_id,id)',
        'artifacts:(project_id)->projects.(id)',
        'attempts:(project_id)->projects.(id)',
        'attempts:(project_id,feature_id)->features.(project_id,id)',
        'attempts:(feature_id,run_id)->runs.(feature_id,id)',
        'attempts:(feature_id,task_id)->tasks.(feature_id,id)',
        'attempts:(project_id,input_ref)->artifacts.(project_id,id)',
        'attempts:(project_id,code_ref)->artifacts.(project_id,id)',
        'attempts:(project_id,diagnostic_ref)->artifacts.(project_id,id)',
        'task_claim_receipts:(project_id,attempt_id)->attempts.(project_id,id)',
        'attempt_notifications:(project_id,attempt_id)->attempts.(project_id,id)',
        'attempt_notification_diagnostics:(project_id,attempt_id)->attempts.(project_id,id)',
        'workspace_leases:(project_id)->projects.(id)',
        'workspace_leases:(project_id,owner_id)->attempts.(project_id,id)',
        'state_events:(project_id)->projects.(id)',
        // P07-4 / F-004（迁移 v61）：独立通知 delivery 的项目/源事件归属链。
        'notification_deliveries:(project_id)->projects.(id)',
        'notification_deliveries:(event_id)->state_events.(id)',
        'notification_deliveries:(project_id,event_id)->state_events.(project_id,id)',
        'notification_delivery_results:(project_id)->projects.(id)',
        'notification_delivery_results:(delivery_id)->notification_deliveries.(id)',
        'notification_delivery_results:(project_id,delivery_id)->notification_deliveries.(project_id,id)',
        // P03-3 / F-006：Task 尝试预占账本的同项目归属外键链。
        'task_attempt_reservations:(project_id)->projects.(id)',
        'task_attempt_reservations:(project_id,batch_id)->execution_batches.(project_id,id)',
        'task_attempt_reservations:(project_id,batch_id,run_id)->runs.(project_id,batch_id,id)',
        'task_attempt_reservations:(project_id,task_id)->tasks.(project_id,id)',
        // P03-3 / F-007：Runtime 启动预占账本的同项目归属外键链。
        'runtime_start_reservations:(project_id)->projects.(id)',
        'runtime_start_reservations:(project_id,batch_id)->execution_batches.(project_id,id)',
        'runtime_start_reservations:(project_id,batch_id,run_id)->runs.(project_id,batch_id,id)',
        'run_outcome_settlements:(project_id)->projects.(id)',
        'run_outcome_settlements:(project_id,batch_id)->execution_batches.(project_id,id)',
        'run_outcome_settlements:(project_id,batch_id,run_id)->runs.(project_id,batch_id,id)',
        'run_outcome_settlements:(project_id,progress_task_id)->tasks.(project_id,id)',
        'command_receipts:(project_id)->projects.(id)',
        'command_receipts:(baseline_operation_id)->baseline_operations.(id)',
        'command_receipts:(project_id,baseline_operation_id)->baseline_operations.(project_id,id)',
        'command_receipts:(project_id,batch_id)->execution_batches.(project_id,id)',
        'command_receipts:(project_id,batch_id,run_id)->runs.(project_id,batch_id,id)',
        // P05-1 / F-003（迁移 v36）：planning.start accepted v7 回执的候选外键。
        'command_receipts:(project_id,candidate_id)->planning_contexts.(project_id,candidate_id)',
        'baseline_authorizations:(project_id)->projects.(id)',
        'baseline_authorizations:(repository_binding_id)->repository_bindings.(id)',
        'baseline_authorizations:(project_id,repository_binding_id)->repository_bindings.(project_id,id)',
        'baseline_operations:(project_id)->projects.(id)',
        'baseline_operations:(authorization_id)->baseline_authorizations.(id)',
        'baseline_operations:(project_id,authorization_id)->baseline_authorizations.(project_id,id)',
        'baseline_check_results:(project_id)->projects.(id)',
        'baseline_check_results:(operation_id)->baseline_operations.(id)',
        'baseline_check_results:(project_id,operation_id)->baseline_operations.(project_id,id)',
        'baseline_check_results:(output_artifact_id)->artifacts.(id)',
        'baseline_occupancy:(holder_operation_id)->baseline_operations.(id)',
        // P03-1 / F-002 计划结构四表（迁移 v6）：同项目/同 Feature 复合外键。
        'phases:(project_id)->projects.(id)',
        'features:(project_id)->projects.(id)',
        'features:(phase_id)->phases.(id)',
        'features:(project_id,phase_id)->phases.(project_id,id)',
        'tasks:(project_id)->projects.(id)',
        'tasks:(feature_id)->features.(id)',
        'tasks:(project_id,feature_id)->features.(project_id,id)',
        'task_approval_items:(project_id)->projects.(id)',
        'task_approval_items:(project_id,feature_id)->features.(project_id,id)',
        'task_approval_items:(feature_id,task_id)->tasks.(feature_id,id)',
        'task_dependencies:(project_id)->projects.(id)',

        'task_dependencies:(feature_id)->features.(id)',
        'task_dependencies:(project_id,feature_id)->features.(project_id,id)',
        'task_dependencies:(task_id)->tasks.(id)',
        'task_dependencies:(feature_id,task_id)->tasks.(feature_id,id)',
        'task_dependencies:(depends_on_id)->tasks.(id)',
        'task_dependencies:(feature_id,depends_on_id)->tasks.(feature_id,id)',
        // P05-2 / F-001：Feature DAG 两端必须属于同一项目同一 Phase。
        'feature_dependencies:(project_id)->projects.(id)',
        'feature_dependencies:(phase_id)->phases.(id)',
        'feature_dependencies:(feature_id)->features.(id)',
        'feature_dependencies:(depends_on_id)->features.(id)',
        'feature_dependencies:(project_id,phase_id)->phases.(project_id,id)',
        'feature_dependencies:(project_id,phase_id,feature_id)->features.(project_id,phase_id,id)',
        'feature_dependencies:(project_id,phase_id,depends_on_id)->features.(project_id,phase_id,id)',
        'approvals:(project_id)->projects.(id)',
        'approvals:(project_id,subject_id)->features.(project_id,id)',
        // P03-3 / F-002 单 Feature 执行域三表（迁移 v9）：同项目/同范围复合外键。
        'execution_batches:(project_id)->projects.(id)',
        'execution_batches:(phase_id)->phases.(id)',
        'execution_batches:(feature_id)->features.(id)',
        'execution_batches:(project_id,feature_id)->features.(project_id,id)',
        'execution_batch_members:(project_id)->projects.(id)',
        'execution_batch_members:(project_id,batch_id)->execution_batches.(project_id,id)',
        'execution_batch_members:(project_id,phase_id,feature_id)->features.(project_id,phase_id,id)',
        'runs:(project_id)->projects.(id)',
        'runs:(batch_id)->execution_batches.(id)',
        'runs:(feature_id)->features.(id)',
        'runs:(project_id,batch_id)->execution_batches.(project_id,id)',
        'runs:(project_id,feature_id)->features.(project_id,id)',
        'runs:(project_id,batch_id,feature_id)->execution_batch_members.(project_id,batch_id,feature_id)',
        'batch_budget_revisions:(project_id)->projects.(id)',
        'batch_budget_revisions:(batch_id)->execution_batches.(id)',
        'batch_budget_revisions:(project_id,batch_id)->execution_batches.(project_id,id)',
        // P03-5 / F-002: managed workspace and operation project-scoped references.
        'managed_workspaces:(project_id)->projects.(id)',
        'managed_workspaces:(project_id,feature_id)->features.(project_id,id)',
        'managed_workspaces:(project_id,repository_binding_id)->repository_bindings.(project_id,id)',
        'managed_workspaces:(project_id,run_id)->runs.(project_id,id)',
        'managed_workspaces:(project_id,attempt_id)->attempts.(project_id,id)',
        'workspace_operations:(project_id)->projects.(id)',
        'workspace_operations:(project_id,workspace_id)->managed_workspaces.(project_id,id)',
        'workspace_operations:(project_id,feature_id)->features.(project_id,id)',
        'workspace_operations:(project_id,run_id)->runs.(project_id,id)',
        'workspace_operations:(project_id,attempt_id)->attempts.(project_id,id)',
        'workspace_operations:(receipt_id)->command_receipts.(id)',
        // P03-6 / F-006 最小 Work Session（迁移 v20）：同项目 Attempt/父会话/制品引用外键。
        'sessions:(project_id)->projects.(id)',
        'sessions:(project_id,attempt_id)->attempts.(project_id,id)',
        'sessions:(project_id,parent_session_id)->sessions.(project_id,id)',
        'sessions:(project_id,input_ref)->artifacts.(project_id,id)',
        'sessions:(project_id,result_ref)->artifacts.(project_id,id)',
        // P04-5 / F-001 Work recording：索引只能引用同项目的 Session/Run/Attempt/Artifact。
        'session_messages:(project_id)->projects.(id)',
        'session_messages:(project_id,session_id)->sessions.(project_id,id)',
        'session_messages:(project_id,run_id)->runs.(project_id,id)',
        'session_messages:(project_id,attempt_id)->attempts.(project_id,id)',
        'session_messages:(project_id,content_ref)->artifacts.(project_id,id)',
        'recording_manifests:(project_id)->projects.(id)',
        'recording_manifests:(project_id,session_id)->sessions.(project_id,id)',
        'recording_manifests:(project_id,run_id)->runs.(project_id,id)',
        'recording_manifests:(project_id,attempt_id)->attempts.(project_id,id)',
        'recording_manifests:(project_id,manifest_ref)->artifacts.(project_id,id)',
        // P03-7 / F-002 验证记录两表（迁移 v21）：同项目 Feature/Run/Task/Attempt 关联与制品引用外键。
        'verification_batches:(project_id)->projects.(id)',
        'verification_batches:(project_id,feature_id)->features.(project_id,id)',
        'verification_batches:(project_id,run_id)->runs.(project_id,id)',
        'verification_batches:(feature_id,task_id)->tasks.(feature_id,id)',
        'verification_batches:(project_id,attempt_id)->attempts.(project_id,id)',
        'check_results:(project_id)->projects.(id)',
        'check_results:(project_id,batch_id)->verification_batches.(project_id,id)',
        'check_results:(project_id,output_artifact_id)->artifacts.(project_id,id)',
        // P03-8 / F-002 Git 操作意图/回执（迁移 v26）：同项目 Feature/Run/Attempt/绑定关联。
        'git_operations:(project_id)->projects.(id)',
        'git_operations:(repository_binding_id)->repository_bindings.(id)',
        'git_operations:(project_id,feature_id)->features.(project_id,id)',
        'git_operations:(feature_id,run_id)->runs.(feature_id,id)',
        'git_operations:(project_id,attempt_id)->attempts.(project_id,id)',
        'git_operations:(project_id,repository_binding_id)->repository_bindings.(project_id,id)',
        // P04-9 / F-001 Run 级派发认领与槽位（迁移 v33）：同项目/同 Feature Run、
        // 恢复血缘与 claim 绑定外键。
        'run_dispatch_claims:(project_id)->projects.(id)',
        'run_dispatch_claims:(project_id,run_id)->runs.(project_id,id)',
        'run_dispatch_claims:(feature_id,run_id)->runs.(feature_id,id)',
        'run_dispatch_claims:(project_id,resumed_from_claim_id)->run_dispatch_claims.(project_id,id)',
        'execution_slot_claims:(project_id)->projects.(id)',
        'execution_slot_claims:(project_id,run_id)->runs.(project_id,id)',
        'execution_slot_claims:(project_id,claim_id)->run_dispatch_claims.(project_id,id)',
        // P04-9 / F-002 入队意图（迁移 v34）：同项目/同 Feature Run 归属。
        'run_dispatch_intents:(project_id)->projects.(id)',
        'run_dispatch_intents:(project_id,run_id)->runs.(project_id,id)',
        'run_dispatch_intents:(feature_id,run_id)->runs.(feature_id,id)',
        // P05-1 / F-002 规划上下文（迁移 v35）：同项目三层归属/规划 Run/planning
        // Task/候选 Artifact 关联。
        'planning_contexts:(project_id)->projects.(id)',
        'planning_contexts:(project_id,phase_id)->phases.(project_id,id)',
        'planning_contexts:(project_id,phase_id,feature_id)->features.(project_id,phase_id,id)',
        'planning_contexts:(project_id,run_id)->runs.(project_id,id)',
        'planning_contexts:(feature_id,run_id)->runs.(feature_id,id)',
        'planning_contexts:(feature_id,planning_task_id)->tasks.(feature_id,id)',
        'planning_contexts:(project_id,candidate_artifact_id)->artifacts.(project_id,id)',
        'feature_resource_leases:(project_id)->projects.(id)',
        // P05-6 / F-002 集成计划及前置成果快照（迁移 v42）。
        'git_integration_commands:(project_id,operation_id)->git_operations.(project_id,id)',
        'git_integration_observations:(project_id,operation_id)->git_operations.(project_id,id)',
        'integration_plans:(project_id)->projects.(id)',
        'integration_plans:(project_id,phase_id)->phases.(project_id,id)',
        'integration_plans:(project_id,batch_id)->execution_batches.(project_id,id)',
        'integration_plans:(project_id,phase_id,successor_feature_id)->features.(project_id,phase_id,id)',
        'integration_predecessor_snapshots:(project_id)->projects.(id)',
        'integration_predecessor_snapshots:(project_id,plan_id)->integration_plans.(project_id,id)',
        'integration_predecessor_snapshots:(project_id,phase_id,feature_id)->features.(project_id,phase_id,id)',
        'phase_delivery_candidates:(project_id)->projects.(id)',
        'batch_delivery_repair_authorizations:(project_id,candidate_id)->phase_delivery_candidates.(project_id,id)',
        'batch_delivery_repair_authorizations:(project_id,operation_id)->git_operations.(project_id,id)',
        'phase_delivery_approvals:(project_id)->projects.(id)',
        'phase_delivery_approvals:(project_id,phase_id)->phases.(project_id,id)',
        'phase_delivery_approvals:(project_id,candidate_id)->phase_delivery_candidates.(project_id,id)',
        'phase_delivery_candidates:(project_id,phase_id)->phases.(project_id,id)',
        'phase_delivery_candidates:(project_id,batch_id)->execution_batches.(project_id,id)',
        // P03-9 / F-002 取消停止 operation（迁移 v28）：同项目 Batch/Run 关联。
        'execution_stop_operations:(project_id)->projects.(id)',
        'execution_stop_operations:(project_id,batch_id)->execution_batches.(project_id,id)',
        'execution_stop_operations:(project_id,feature_id)->features.(project_id,id)',
        'execution_stop_operations:(project_id,run_id)->runs.(project_id,id)',
      ]);
      type FkPragmaRow = { id: number; seq: number; table: string; from: string; to: string; on_update: string; on_delete: string };
      const actualFks = new Set<string>();
      for (const [tableName, table] of SCHEMA_TABLES) {
        const pragmaRows = db
          .prepare<[], FkPragmaRow>(`PRAGMA foreign_key_list(${tableName})`)
          .all();
        // 按 FK id 分组：pragma 中每个外键占一组（复合外键一组多行）。
        const groups = new Map<number, FkPragmaRow[]>();
        for (const row of pragmaRows) {
          const group = groups.get(row.id) ?? [];
          group.push(row);
          groups.set(row.id, group);
        }
        const configFks = getTableConfig(table).foreignKeys;
        expect(groups.size, `${tableName} 外键数量必须一致`).toBe(configFks.length);
        for (const foreignKey of configFks) {
          const reference = foreignKey.reference();
          expect(foreignKey.onDelete, `${tableName} 外键必须 RESTRICT`).toBe('restrict');
          const childNames = reference.columns.map((column) => column.name);
          const parentTable = getTableName(reference.foreignTable);
          const parentNames = reference.foreignColumns.map((column) => column.name);
          // 逐列核对：找到列映射完全匹配且全组 RESTRICT 的外键组。
          const orderedGroups = [...groups.values()].map((group) => [...group].sort((a, b) => a.seq - b.seq));
          const match = orderedGroups.find(
            (group) =>
              group.length === childNames.length &&
              group.every((row) => row.table === parentTable && row.on_delete === 'RESTRICT') &&
              group.every((row, index) => row.from === childNames[index] && row.to === parentNames[index]),
          );
          expect(
            match,
            `${tableName} 外键 (${childNames.join(',')}) -> ${parentTable}(${parentNames.join(',')}) 必须在实际 DDL 中逐列存在且 RESTRICT`,
          ).toBeDefined();
          actualFks.add(`${tableName}:(${childNames.join(',')})->${parentTable}.(${parentNames.join(',')})`);
        }
      }
      expect([...actualFks].sort()).toEqual([...expectedFks].sort());
    });
  });
});

// ---------------------------------------------------------------------------
// 真实 Drizzle 会话在迁移后的库上往返（中文多字节、JSON 默认值、ready 转换）
// ---------------------------------------------------------------------------

describe('F-003 real Drizzle session round-trip on the migrated database', () => {
  it('inserts and reads back every table through the Drizzle schema objects', () => {
    withMigratedDatabase((db) => {
      const session = drizzle(db);
      session
        .insert(schema.projects)
        .values({
          id: 'proj-1',
          createdAt: NOW_MS,
          updatedAt: NOW_MS,
          displayName: '示例项目🚢',
          description: '中文说明',
          labels: JSON.stringify(['alpha', 'beta']),
        })
        .run();
      session
        .insert(schema.repositoryBindings)
        .values({
          id: 'bind-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          canonicalPath: '/repos/example',
          repoIdentity: 'identity-1',
        })
        .run();
      session
        .update(schema.projects)
        .set({ repositoryBindingId: 'bind-1' })
        .run();
      session
        .insert(schema.globalSettings)
        .values({
          id: 'global',
          createdAt: NOW_MS,
          updatedAt: NOW_MS,
          schemaVersion: 1,
          payload: JSON.stringify({ schemaVersion: 1, strategies: {} }),
        })
        .run();
      session
        .insert(schema.projectSettings)
        .values({
          id: 'ps-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          schemaVersion: 1,
          payload: JSON.stringify({ schemaVersion: 1, strategies: {} }),
        })
        .run();
      session
        .insert(schema.artifacts)
        .values({
          id: 'art-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          kind: 'verification-report',
          mediaType: 'application/json',
          expectedHash: VALID_SHA256,
          storageLocator: 'artifacts/art-1/v1/report.json',
        })
        .run();
      // P02-2 / F-006：幂等命令回执表经同一 Drizzle Schema 往返。
      session
        .insert(schema.commandReceipts)
        .values({
          id: 'rc-1',
          createdAt: NOW_MS,
          updatedAt: NOW_MS,
          principalId: 'local-owner',
          commandId: '11111111-1111-4111-8111-111111111111',
          scopeKind: 'registration',
          projectId: null,
          operation: 'project.register',
          requestDigest: VALID_SHA256,
          status: 'completed',
          resultJson: JSON.stringify({ status: 'registered' }),
          resultRef: `v1.${'A'.repeat(43)}`,
          issuedAt: NOW_MS,
          completedAt: NOW_MS,
        })
        .run();
      const receipt = session.select().from(schema.commandReceipts).all()[0];
      expect(receipt?.status).toBe('completed');
      expect(receipt?.resultRef).toBe(`v1.${'A'.repeat(43)}`);
      expect(receipt?.scopeKind).toBe('registration');
      expect(receipt?.revision).toBe(1);

      // P02-3 / F-007：基线作用域四表经同一 Drizzle Schema 往返（授权 → 操作 →
      // 检查种子 → 占用；同项目复合外键链与 plan/argv JSON 列）。
      session
        .insert(schema.baselineAuthorizations)
        .values({
          id: '11111111-1111-4111-8111-111111111111',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          repositoryBindingId: 'bind-1',
          headCommit: null,
          workingTreeDigest: VALID_SHA256,
          hasUncommittedChanges: 0,
          policyRevision: VALID_SHA256,
          planDigest: VALID_SHA256,
          planJson: JSON.stringify({ checks: [] }),
          authorizedBy: 'local-owner',
          authorizedAt: NOW_MS,
        })
        .run();
      session
        .insert(schema.baselineOperations)
        .values({
          id: '3ba11ba1-0000-4000-8000-000000000001',
          createdAt: NOW_MS,
          updatedAt: NOW_MS,
          projectId: 'proj-1',
          kind: 'baseline',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          status: 'accepted',
        })
        .run();
      session
        .insert(schema.baselineCheckResults)
        .values({
          id: randomUUID(),
          createdAt: NOW_MS,
          updatedAt: NOW_MS,
          projectId: 'proj-1',
          operationId: '3ba11ba1-0000-4000-8000-000000000001',
          checkKey: 'unit-tests',
          argvJson: JSON.stringify(['node', '--test']),
          cwdRef: 'packages/core',
          environmentRef: 'minimal',
          timeoutMs: 600_000,
          required: 1,
          status: 'not_run',
        })
        .run();
      session
        .insert(schema.baselineOccupancy)
        .values({
          id: 'global',
          holderOperationId: '3ba11ba1-0000-4000-8000-000000000001',
          acquiredAt: NOW_MS,
          heartbeatAt: NOW_MS,
          processIdentity: JSON.stringify({ pid: 42_424 }),
        })
        .run();
      const authorization = session.select().from(schema.baselineAuthorizations).all()[0];
      expect(authorization?.planDigest).toBe(VALID_SHA256);
      const baselineOperation = session.select().from(schema.baselineOperations).all()[0];
      expect(baselineOperation?.status).toBe('accepted');
      expect(baselineOperation?.revision).toBe(1);
      const baselineCheck = session.select().from(schema.baselineCheckResults).all()[0];
      expect(JSON.parse(baselineCheck?.argvJson ?? 'null')).toEqual(['node', '--test']);
      expect(baselineCheck?.timedOut).toBe(0);
      const occupancy = session.select().from(schema.baselineOccupancy).all()[0];
      expect(occupancy?.holderOperationId).toBe('3ba11ba1-0000-4000-8000-000000000001');
      expect(JSON.parse(occupancy?.processIdentity ?? 'null')).toEqual({ pid: 42_424 });

      // P03-2 / F-002：计划决策记录经同一 Drizzle Schema 往返（Phase → Feature →
      // 绑定当前摘要的已决定记录；同项目复合外键链）。
      session
        .insert(schema.phases)
        .values({
          id: 'phase-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          title: '阶段一',
        })
        .run();
      session
        .insert(schema.features)
        .values({
          id: 'feature-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          phaseId: 'phase-1',
          title: '特性一',
          planDigest: VALID_SHA256,
        })
        .run();
      session
        .insert(schema.approvals)
        .values({
          id: randomUUID(),
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          subjectType: 'feature_plan',
          subjectId: 'feature-1',
          subjectDigest: VALID_SHA256,
          status: 'approved',
          decisionActor: 'local-owner',
          reason: '首次批准',
          decidedAt: NOW_MS,
        })
        .run();
      const approval = session.select().from(schema.approvals).all()[0];
      expect(approval?.subjectDigest).toBe(VALID_SHA256);
      expect(approval?.status).toBe('approved');
      expect(approval?.decisionActor).toBe('local-owner');
      // 未显式提供的默认值来自 DDL 默认表达式，而非内存缓存。
      expect(approval?.revision).toBe(1);

      // P03-3 / F-002：单 Feature 执行域三表经同一 Drizzle Schema 往返（Batch →
      // Run → 预算修订初始版本；同项目/同范围复合外键链与快照 JSON 列）。
      session
        .insert(schema.executionBatches)
        .values({
          id: 'batch-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          phaseId: 'phase-1',
          featureId: 'feature-1',
          scopeSnapshot: JSON.stringify({ schemaVersion: 1, featureIds: ['feature-1'], purpose: 'execute' }),
          configSnapshot: JSON.stringify({ schemaVersion: 2, strategyKey: 'defaultStrategy' }),
          budgetSnapshot: JSON.stringify({
            schemaVersion: 1,
            batch: { maxRuns: 2, maxTotalAttempts: 6, maxRuntimeStarts: 6, maxNoProgressRuns: 2, deadlineUtcMs: NOW_MS + 86_400_000 },
            run: { maxAttemptsPerRun: 3, runTimeLimitMs: 3_600_000 },
          }),
          deadlineAt: NOW_MS + 86_400_000,
        })
        .run();
      session
        .insert(schema.runs)
        .values({
          id: 'run-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          batchId: 'batch-1',
          featureId: 'feature-1',
          purpose: 'execute',
          inputSnapshot: JSON.stringify({ schemaVersion: 1, tasks: ['t-1'], acceptance: ['验收一'] }),
          configSnapshot: JSON.stringify({ schemaVersion: 2, strategyKey: 'defaultStrategy' }),
          scopeDigest: VALID_SHA256,
          workKey: 'work-1',
          maxAttemptsPerRun: 3,
          runTimeLimitMs: 3_600_000,
          startedAt: NOW_MS,
        })
        .run();
      session
        .insert(schema.batchBudgetRevisions)
        .values({
          id: 'bre-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          batchId: 'batch-1',
          version: 1,
          budgetSnapshot: JSON.stringify({ schemaVersion: 1 }),
          deadlineAt: NOW_MS + 86_400_000,
          approvedBy: 'local-owner',
          reason: '初始授权',
        })
        .run();
      const batch = session.select().from(schema.executionBatches).all()[0];
      expect(batch?.featureId).toBe('feature-1');
      expect(JSON.parse(batch?.scopeSnapshot ?? 'null')).toEqual({
        schemaVersion: 1,
        featureIds: ['feature-1'],
        purpose: 'execute',
      });
      expect(batch?.runsCreated).toBe(0);
      const run = session.select().from(schema.runs).all()[0];
      expect(run?.workKey).toBe('work-1');
      expect(run?.dispatchOrdinal).toBe(1);
      expect(run?.maxAttemptsPerRun).toBe(3);
      const budgetRevision = session.select().from(schema.batchBudgetRevisions).all()[0];
      expect(budgetRevision?.version).toBe(1);
      expect(budgetRevision?.approvedBy).toBe('local-owner');

      // P03-3 / F-006：Task 尝试预占账本经同一 Drizzle Schema 往返（同项目归属
      // 复合外键链 + 受信分类定值；tasks 双计数列默认 0）。
      session
        .insert(schema.tasks)
        .values({
          id: 'task-1',
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          featureId: 'feature-1',
          title: '任务一',
          acceptance: JSON.stringify({ criteria: ['验收一'] }),
          executionConfig: JSON.stringify({ schemaVersion: 2, runtime: 'pi', provider: 'anthropic', model: 'claude-sonnet' }),
          configSource: 'project_default',
        })
        .run();
      const seededTask = session.select().from(schema.tasks).all()[0];
      expect(seededTask?.attemptCounter).toBe(0);
      expect(seededTask?.codeAttemptsUsed).toBe(0);
      session
        .insert(schema.taskAttemptReservations)
        .values({
          id: randomUUID(),
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          batchId: 'batch-1',
          runId: 'run-1',
          taskId: 'task-1',
          attemptKey: 'attempt-1',
          classification: 'code',
          classifiedBy: 'core',
        })
        .run();
      const reservation = session.select().from(schema.taskAttemptReservations).all()[0];
      expect(reservation?.classification).toBe('code');
      expect(reservation?.classifiedBy).toBe('core');
      expect(reservation?.reason).toBeNull();
      expect(reservation?.revision).toBe(1);

      // P03-3 / F-007：Runtime 启动预占账本经同一 Drizzle Schema 往返（同项目归属
      // 复合外键链 + 幂等启动身份；无用量/已启动列）。
      session
        .insert(schema.runtimeStartReservations)
        .values({
          id: randomUUID(),
          createdAt: NOW_MS,
          projectId: 'proj-1',
          updatedAt: NOW_MS,
          batchId: 'batch-1',
          runId: 'run-1',
          startKey: 'start-1',
        })
        .run();
      const startReservation = session.select().from(schema.runtimeStartReservations).all()[0];
      expect(startReservation?.startKey).toBe('start-1');
      expect(startReservation?.batchId).toBe('batch-1');
      expect(startReservation?.revision).toBe(1);

      const project = session.select().from(schema.projects).all()[0];
      expect(project?.displayName).toBe('示例项目🚢');
      expect(JSON.parse(project?.labels ?? 'null')).toEqual(['alpha', 'beta']);
      expect(project?.status).toBe('active');
      expect(project?.repositoryBindingId).toBe('bind-1');

      // pending → ready 的真实更新经 Drizzle 完成（hash/size 由 DB CHECK 保护）。
      session
        .update(schema.artifacts)
        .set({
          status: 'ready',
          contentHash: VALID_SHA256,
          sizeBytes: 128,
          updatedAt: NOW_MS + 1,
        })
        .run();
      const artifact = session.select().from(schema.artifacts).all()[0];
      expect(artifact?.status).toBe('ready');
      expect(artifact?.contentHash).toBe(VALID_SHA256);
      expect(artifact?.sizeBytes).toBe(128);
      // 未显式提供的默认值来自 DDL 默认表达式，而非内存缓存。
      expect(artifact?.version).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// DDL 约束失败矩阵：每个样例断言真实 SQLite 抛错且行数不变
// ---------------------------------------------------------------------------

type ConstraintCase = {
  readonly name: string;
  readonly seed: (db: CoreDatabase) => void;
  readonly statement: string;
  readonly params: readonly unknown[];
  readonly table: string;
  readonly error: RegExp;
};

const CONSTRAINT_CASES: readonly ConstraintCase[] = [
  {
    name: 'projects.revision 必须为正整数（拒绝 0）',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('bad', ?, 0, ?, 'x', 'active', '[]')",
    params: [NOW_MS, NOW_MS],
    table: 'projects',
    error: /CHECK constraint failed: projects_revision_positive_check/,
  },
  {
    name: 'projects.status 枚举外的取值拒绝写入',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('bad', ?, 1, ?, 'x', 'bogus', '[]')",
    params: [NOW_MS, NOW_MS],
    table: 'projects',
    error: /CHECK constraint failed: projects_status_enum_check/,
  },
  {
    name: 'projects.display_name 空字符串拒绝写入',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('bad', ?, 1, ?, '', 'active', '[]')",
    params: [NOW_MS, NOW_MS],
    table: 'projects',
    error: /CHECK constraint failed: projects_display_name_not_empty_check/,
  },
  {
    name: 'projects.labels 必须是合法 JSON',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('bad', ?, 1, ?, 'x', 'active', 'not-json')",
    params: [NOW_MS, NOW_MS],
    table: 'projects',
    error: /CHECK constraint failed: projects_labels_json_array_check/,
  },
  {
    name: 'projects.labels 必须是 JSON 数组（对象拒绝）',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('bad', ?, 1, ?, 'x', 'active', '{\"a\":1}')",
    params: [NOW_MS, NOW_MS],
    table: 'projects',
    error: /CHECK constraint failed: projects_labels_json_array_check/,
  },
  {
    name: 'global_settings 单例限制 id=global',
    seed: (db) => seedGlobalSettings(db),
    statement:
      "INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) VALUES ('other', ?, 1, ?, 1, '{}')",
    params: [NOW_MS, NOW_MS],
    table: 'global_settings',
    error: /CHECK constraint failed: global_settings_singleton_id_check/,
  },
  {
    name: 'global_settings 主键拒绝第二条 global 记录',
    seed: (db) => seedGlobalSettings(db),
    statement:
      "INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) VALUES ('global', ?, 1, ?, 1, '{}')",
    params: [NOW_MS, NOW_MS],
    table: 'global_settings',
    error: /UNIQUE constraint failed: global_settings\.id/,
  },
  {
    name: 'global_settings.schema_version 必须为正整数',
    seed: (db) => seedGlobalSettings(db),
    statement:
      "INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) VALUES ('global', ?, 1, ?, 0, '{}')",
    params: [NOW_MS, NOW_MS],
    table: 'global_settings',
    error: /CHECK constraint failed: global_settings_schema_version_positive_check/,
  },
  {
    name: 'global_settings.payload 必须是合法 JSON',
    seed: (db) => seedGlobalSettings(db),
    statement:
      "INSERT INTO global_settings (id, created_at, revision, updated_at, schema_version, payload) VALUES ('global', ?, 1, ?, 1, 'broken')",
    params: [NOW_MS, NOW_MS],
    table: 'global_settings',
    error: /CHECK constraint failed: global_settings_payload_json_check/,
  },
  {
    name: 'project_settings 缺失项目时外键失败',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO project_settings (id, created_at, project_id, revision, updated_at, schema_version, payload) VALUES ('ps-x', ?, 'missing', 1, ?, 1, '{}')",
    params: [NOW_MS, NOW_MS],
    table: 'project_settings',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'project_settings 每项目仅一条（UNIQUE project_id）',
    seed: (db) => {
      seedProject(db);
      seedProjectSettings(db);
    },
    statement:
      "INSERT INTO project_settings (id, created_at, project_id, revision, updated_at, schema_version, payload) VALUES ('ps-2', ?, 'proj-1', 1, ?, 1, '{}')",
    params: [NOW_MS, NOW_MS],
    table: 'project_settings',
    error: /UNIQUE constraint failed: project_settings\.project_id/,
  },
  {
    name: 'project_settings.payload 必须是合法 JSON',
    seed: (db) => {
      seedProject(db);
      seedProjectSettings(db);
    },
    statement:
      "INSERT INTO project_settings (id, created_at, project_id, revision, updated_at, schema_version, payload) VALUES ('ps-x', ?, 'proj-1', 1, ?, 1, 'nope')",
    params: [NOW_MS, NOW_MS],
    table: 'project_settings',
    error: /CHECK constraint failed: project_settings_payload_json_check/,
  },
  {
    name: 'repository_bindings.canonical_path 唯一',
    seed: (db) => {
      seedProject(db);
      seedBinding(db);
    },
    statement:
      "INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, repo_identity) VALUES ('bind-2', ?, 'proj-1', 1, ?, '/repo/a', 'identity-2')",
    params: [NOW_MS, NOW_MS],
    table: 'repository_bindings',
    error: /UNIQUE constraint failed: repository_bindings\.canonical_path/,
  },
  {
    name: 'repository_bindings 缺失项目时外键失败',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, repo_identity) VALUES ('bind-x', ?, 'missing', 1, ?, '/repo/x', 'identity-x')",
    params: [NOW_MS, NOW_MS],
    table: 'repository_bindings',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'repository_bindings.repo_identity 空字符串拒绝',
    seed: (db) => {
      seedProject(db);
      seedBinding(db);
    },
    statement:
      "INSERT INTO repository_bindings (id, created_at, project_id, revision, updated_at, canonical_path, repo_identity) VALUES ('bind-2', ?, 'proj-1', 1, ?, '/repo/b', '')",
    params: [NOW_MS, NOW_MS],
    table: 'repository_bindings',
    error: /CHECK constraint failed: repository_bindings_repo_identity_not_empty_check/,
  },
  {
    name: 'artifacts 缺失项目时外键失败',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, storage_locator) VALUES ('art-x', ?, 'missing', 1, ?, 'report', 'application/json', ?, 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS, VALID_SHA256],
    table: 'artifacts',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'artifacts.status 枚举外的取值拒绝',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, status, media_type, expected_hash, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'published', 'application/json', ?, 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS, VALID_SHA256],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_status_enum_check/,
  },
  {
    name: 'artifacts.expected_hash 长度必须是 64',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'application/json', 'ab', 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_expected_hash_sha256_check/,
  },
  {
    name: 'artifacts.expected_hash 必须是小写 hex（拒绝大写）',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'application/json', ?, 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS, 'AB'.repeat(32)],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_expected_hash_sha256_check/,
  },
  {
    name: 'artifacts.size_bytes 必须非负',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, size_bytes, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'application/json', ?, -1, 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS, VALID_SHA256],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_size_bytes_non_negative_check/,
  },
  {
    name: 'artifacts.version 必须为正整数',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, version, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'application/json', ?, 0, 'artifacts/x/v1/r.json')",
    params: [NOW_MS, NOW_MS, VALID_SHA256],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_version_positive_check/,
  },
  {
    name: 'artifacts ready 状态必须携带 hash 与 size',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement: "UPDATE artifacts SET status = 'ready' WHERE id = 'art-1'",
    params: [],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_ready_identity_check/,
  },
  {
    name: 'artifacts ready 的 content_hash 必须是小写 hex',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "UPDATE artifacts SET status = 'ready', content_hash = 'ZZ', size_bytes = 1 WHERE id = 'art-1'",
    params: [],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_content_hash_sha256_check/,
  },
  {
    name: 'artifacts.storage_locator 空字符串拒绝',
    seed: (db) => {
      seedProject(db);
      seedArtifact(db);
    },
    statement:
      "INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, media_type, expected_hash, storage_locator) VALUES ('art-x', ?, 'proj-1', 1, ?, 'report', 'application/json', ?, '')",
    params: [NOW_MS, NOW_MS, VALID_SHA256],
    table: 'artifacts',
    error: /CHECK constraint failed: artifacts_locator_not_empty_check/,
  },
  {
    name: 'state_events.sequence 必须为正整数',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-x', ?, 1, ?, 'proj-1', 0, 'project.metadata_updated', 'project', 'proj-1', 1, '{}', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /CHECK constraint failed: state_events_sequence_positive_check/,
  },
  {
    name: 'state_events.sequence 唯一',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db);
    },
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-2', ?, 1, ?, 'proj-1', 1, 'project.metadata_updated', 'project', 'proj-1', 1, '{}', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /UNIQUE constraint failed: state_events\.sequence/,
  },
  {
    name: 'state_events.payload 必须是合法 JSON',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-x', ?, 1, ?, 'proj-1', 1, 'project.metadata_updated', 'project', 'proj-1', 1, 'broken', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /CHECK constraint failed: state_events_payload_json_object_check/,
  },
  {
    name: 'state_events.payload 必须是 JSON 对象（拒绝数组）',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-x', ?, 1, ?, 'proj-1', 1, 'project.metadata_updated', 'project', 'proj-1', 1, '[]', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /CHECK constraint failed: state_events_payload_json_object_check/,
  },
  {
    name: 'state_events 非全局事件不得缺 project_id',
    seed: () => undefined,
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-x', ?, 1, ?, NULL, 1, 'project.metadata_updated', 'project', 'proj-1', 1, '{}', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /CHECK constraint failed: state_events_project_scope_check/,
  },
  {
    name: 'state_events 缺失项目时外键失败',
    seed: () => undefined,
    statement:
      "INSERT INTO state_events (id, created_at, revision, updated_at, project_id, sequence, event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at) VALUES ('ev-x', ?, 1, ?, 'missing', 1, 'project.metadata_updated', 'project', 'missing', 1, '{}', ?)",
    params: [NOW_MS, NOW_MS, NOW_MS],
    table: 'state_events',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'schema_migrations.version 必须为正整数',
    seed: () => undefined,
    statement:
      "INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES ('m-1', ?, 0, ?, ?)",
    params: [NOW_MS, VALID_SHA256, NOW_MS],
    table: 'schema_migrations',
    error: /CHECK constraint failed: schema_migrations_version_positive_check/,
  },
  {
    name: 'schema_migrations.version 唯一',
    seed: (db) => {
      db.prepare(
        "INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES ('m-1', ?, 1, ?, ?)",
      ).run(NOW_MS, VALID_SHA256, NOW_MS);
    },
    statement:
      "INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES ('m-2', ?, 1, ?, ?)",
    params: [NOW_MS, OTHER_SHA256, NOW_MS],
    table: 'schema_migrations',
    error: /UNIQUE constraint failed: schema_migrations\.version/,
  },
  {
    name: 'schema_migrations.checksum 必须是 64 位小写 hex',
    seed: (db) => {
      db.prepare(
        "INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES ('m-1', ?, 1, ?, ?)",
      ).run(NOW_MS, VALID_SHA256, NOW_MS);
    },
    statement:
      "INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES ('m-2', ?, 2, 'ZZ', ?)",
    params: [NOW_MS, NOW_MS],
    table: 'schema_migrations',
    error: /CHECK constraint failed: schema_migrations_checksum_sha256_check/,
  },
  {
    // P02-3 / F-008（迁移 v5）：accepted 合法，但必须携带同事务 operation_id
    // 且不带 result/result_ref/error（缺 operation_id 由交叉字段 CHECK 拒绝）。
    name: 'command_receipts accepted 必须携带同事务 operation_id',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', NULL, 'project.register', ?, 'accepted', NULL, NULL, NULL, NULL, NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_accepted_check/,
  },
  {
    name: 'command_receipts project scope 必须携带 project_id',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'project', NULL, 'project.metadata.update', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_scope_check/,
  },
  {
    name: 'command_receipts registration scope 不允许携带 project_id',
    seed: (db) => seedProject(db),
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', 'proj-1', 'project.register', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_scope_check/,
  },
  {
    name: 'command_receipts.request_digest 必须是 64 位小写 hex（拒绝大写）',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', NULL, 'project.register', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256.toUpperCase(), NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_digest_check/,
  },
  {
    name: 'command_receipts completed 必须携带 result 与 result_ref',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', NULL, 'project.register', ?, 'completed', '{}', NULL, NULL, NULL, NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_completed_check/,
  },
  {
    name: 'command_receipts rejected 不允许携带 result_json',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', NULL, 'project.register', ?, 'rejected', '{}', NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /CHECK constraint failed: command_receipts_rejected_check/,
  },
  {
    name: 'command_receipts project scope 缺失项目时外键失败',
    seed: () => undefined,
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-x', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'project', 'missing', 'project.metadata.update', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'command_receipts (principal_id, command_id) 复合唯一',
    seed: (db) => seedCommandReceipt(db),
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-2', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'registration', NULL, 'project.register', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, OTHER_SHA256, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /UNIQUE constraint failed: command_receipts\.principal_id, command_receipts\.command_id/,
  },
  {
    name: 'command_receipts.result_ref 全库唯一',
    seed: (db) => seedCommandReceipt(db),
    statement:
      "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-2', ?, 1, ?, 'local-owner', '22222222-2222-4222-8222-222222222222', 'registration', NULL, 'project.register', ?, 'completed', '{}', ?, NULL, NULL, NULL, ?, ?)",
    params: [NOW_MS, NOW_MS, OTHER_SHA256, `v1.${'A'.repeat(43)}`, NOW_MS, NOW_MS],
    table: 'command_receipts',
    error: /UNIQUE constraint failed: command_receipts\.result_ref/,
  },
  // P03-2 / F-002：approvals 决策记录约束（项目归属、摘要、状态、CAS、竞争决策）。
  {
    name: 'approvals.subject_type 只允许 feature_plan',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 1, ?, 'change_request', 'feature-1', ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256, NOW_MS],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_subject_type_enum_check/,
  },
  {
    name: 'approvals.subject_digest 必须 64 位小写 hex',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 1, ?, 'feature_plan', 'feature-1', ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256.toUpperCase(), NOW_MS],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_subject_digest_sha256_check/,
  },
  {
    name: 'approvals.status 枚举外取值拒绝',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 1, ?, 'feature_plan', 'feature-1', ?, 'undecided', 'local-owner', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256, NOW_MS],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_status_enum_check/,
  },
  {
    name: 'approvals 已决定必须携带 decision_actor 与 decided_at',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 1, ?, 'feature_plan', 'feature-1', ?, 'rejected', NULL, NULL, NULL)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_decided_shape_check/,
  },
  {
    name: 'approvals 缺失项目外键失败',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, 'missing', 1, ?, 'feature_plan', 'feature-1', ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS],
    table: 'approvals',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'approvals 跨项目 Feature 主体被同项目复合外键拒绝',
    seed: (db) => {
      seedProject(db, 'proj-1');
      seedProject(db, 'proj-2');
      seedPhase(db, 'phase-1', 'proj-1');
      seedPhase(db, 'phase-2', 'proj-2');
      seedFeature(db, 'feature-1', 'proj-1', 'phase-1');
      seedFeature(db, 'feature-2', 'proj-2', 'phase-2');
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, 'proj-2', 1, ?, 'feature_plan', 'feature-1', ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, NOW_MS, VALID_SHA256, NOW_MS],
    table: 'approvals',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'approvals 同主体同身份（摘要 + 检查政策）至多一条决策（两个竞争决定最多一个生效的 DDL 兑现）',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
      seedApproval(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, check_policy_digest, status, decision_actor, reason, decided_at) VALUES ('ap-2', ?, ?, 1, ?, 'feature_plan', 'feature-1', ?, ?, 'rejected', 'other-actor', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256, VALID_SHA256_B, NOW_MS],
    table: 'approvals',
    error: /UNIQUE constraint failed: approvals\.project_id, approvals\.subject_type, approvals\.subject_id, approvals\.subject_digest, approvals\.check_policy_digest/,
  },
  {
    name: 'approvals.check_policy_digest 非空时必须 64 位小写 hex（F-003 / v8）',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, check_policy_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 1, ?, 'feature_plan', 'feature-1', ?, ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256, VALID_SHA256.toUpperCase(), NOW_MS],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_check_policy_digest_sha256_check/,
  },
  {
    name: 'approvals.revision 必须为正整数（CAS 纪律）',
    seed: (db) => {
      seedProject(db);
      seedPhase(db);
      seedFeature(db);
    },
    statement:
      "INSERT INTO approvals (id, created_at, project_id, revision, updated_at, subject_type, subject_id, subject_digest, status, decision_actor, reason, decided_at) VALUES ('ap-x', ?, ?, 0, ?, 'feature_plan', 'feature-1', ?, 'approved', 'local-owner', NULL, ?)",
    params: [NOW_MS, 'proj-1', NOW_MS, VALID_SHA256, NOW_MS],
    table: 'approvals',
    error: /CHECK constraint failed: approvals_revision_positive_check/,
  },
  // ---------------------------------------------------------------------
  // P07-4 / F-004（迁移 v61）：独立通知三表的 DDL 约束失败矩阵。
  // ---------------------------------------------------------------------
  {
    name: 'notification_deliveries 同 (event_id,channel_id) 至多一条（幂等去重底线）',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
      seedNotificationDelivery(db);
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-2', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'pending', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /UNIQUE constraint failed: notification_deliveries\.event_id, notification_deliveries\.channel_id/,
  },
  {
    name: 'notification_deliveries 状态只允许冻结词汇',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'maybe', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /CHECK constraint failed: notification_deliveries_status_check/,
  },
  {
    name: 'notification_deliveries 未知渠道被拒绝（内置固定本地渠道）',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'webhook', 1, 'execution.run.cancelled', '{}', 'pending', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /CHECK constraint failed: notification_deliveries_channel_check/,
  },
  {
    name: 'notification_deliveries 超界尝试次数被拒绝',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'retry_scheduled', 17, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /CHECK constraint failed: notification_deliveries_attempt_count_check/,
  },
  {
    name: 'notification_deliveries 状态形状：delivered 必须携带回执',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'delivered', 1, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /CHECK constraint failed: notification_deliveries_delivered_shape_check/,
  },
  {
    name: 'notification_deliveries 不一致时间字段（下次时间早于创建）被拒绝',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'pending', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS - 1, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /CHECK constraint failed: notification_deliveries_next_attempt_check/,
  },
  {
    name: 'notification_deliveries 跨项目事件被同项目复合外键拒绝',
    seed: (db) => {
      seedProject(db, 'proj-1');
      seedProject(db, 'proj-2');
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111', 'proj-2');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'execution.run.cancelled', '{}', 'pending', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'notification_deliveries 全局范围事件（project_id NULL）不能产生投递',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111', null, 'global_settings');
    },
    statement:
      "INSERT INTO notification_deliveries (id, revision, created_at, updated_at, project_id, event_id, channel_id, event_sequence, event_type, summary_json, status, attempt_count, next_attempt_at, policy_version, policy_digest) VALUES ('nd-x', 1, ?, ?, 'proj-1', '11111111-1111-4111-8111-111111111111', 'local-results', 1, 'settings.global_updated', '{}', 'pending', 0, ?, 1, ?)",
    params: [NOW_MS, NOW_MS, NOW_MS, computeNotificationPolicyDigest(DEFAULT_NOTIFICATION_DELIVERY_POLICY)],
    table: 'notification_deliveries',
    error: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'notification_scan_state 未知渠道与负序号被拒绝',
    seed: () => {},
    statement:
      "INSERT INTO notification_scan_state (channel_id, revision, created_at, updated_at, last_scanned_sequence) VALUES ('external', 1, ?, ?, -1)",
    params: [NOW_MS, NOW_MS],
    table: 'notification_scan_state',
    error: /CHECK constraint failed: notification_scan_state_channel_check/,
  },
  {
    name: 'notification_delivery_results 同 (delivery,attempt) 至多一条',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
      seedNotificationDelivery(db);
      db.prepare(
        "INSERT INTO notification_delivery_results (id, created_at, project_id, delivery_id, attempt, outcome, failure_reason, occurred_at) VALUES ('res-1', ?, 'proj-1', 'nd-1', 1, 'failed', 'busy', ?)",
      ).run(NOW_MS, NOW_MS);
    },
    statement:
      "INSERT INTO notification_delivery_results (id, created_at, project_id, delivery_id, attempt, outcome, failure_reason, occurred_at) VALUES ('res-2', ?, 'proj-1', 'nd-1', 1, 'failed', 'busy', ?)",
    params: [NOW_MS, NOW_MS],
    table: 'notification_delivery_results',
    error: /UNIQUE constraint failed: notification_delivery_results\.delivery_id, notification_delivery_results\.attempt/,
  },
  {
    name: 'notification_delivery_results 结果形状：failed 必须带原因且不得带回执',
    seed: (db) => {
      seedProject(db);
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
      seedNotificationDelivery(db);
    },
    statement:
      "INSERT INTO notification_delivery_results (id, created_at, project_id, delivery_id, attempt, outcome, receipt, occurred_at) VALUES ('res-x', ?, 'proj-1', 'nd-1', 1, 'failed', '{}', ?)",
    params: [NOW_MS, NOW_MS],
    table: 'notification_delivery_results',
    error: /CHECK constraint failed: notification_delivery_results_failed_shape_check/,
  },
  {
    name: 'notification_delivery_results 跨项目投递被同项目复合外键拒绝',
    seed: (db) => {
      seedProject(db, 'proj-1');
      seedProject(db, 'proj-2');
      seedStateEvent(db, '11111111-1111-4111-8111-111111111111');
      seedNotificationDelivery(db);
    },
    statement:
      "INSERT INTO notification_delivery_results (id, created_at, project_id, delivery_id, attempt, outcome, failure_reason, occurred_at) VALUES ('res-x', ?, 'proj-2', 'nd-1', 1, 'failed', 'busy', ?)",
    params: [NOW_MS, NOW_MS],
    table: 'notification_delivery_results',
    error: /FOREIGN KEY constraint failed/,
  },
];

describe.each(CONSTRAINT_CASES)('F-003 DDL constraint: %s', (testCase) => {
  it('rejects the illegal record without changing stored rows', () => {
    withMigratedDatabase((db) => {
      testCase.seed(db);
      const before = countRows(db, testCase.table);
      expect(() => db.prepare(testCase.statement).run(...testCase.params)).toThrow(testCase.error);
      expect(countRows(db, testCase.table)).toBe(before);
    });
  });
});

describe('F-003 RESTRICT delete protection and schema_migrations record', () => {
  it('blocks deleting a project referenced by settings, artifacts or bindings', () => {
    withMigratedDatabase((db) => {
      seedProject(db);
      seedBinding(db);
      seedProjectSettings(db);
      seedArtifact(db);
      // F-006：project scope 回执同样以 RESTRICT 外键保护项目行。
      db.prepare(
        "INSERT INTO command_receipts (id, created_at, revision, updated_at, principal_id, command_id, scope_kind, project_id, operation, request_digest, status, result_json, result_ref, error_code, error_message, error_details, issued_at, completed_at) VALUES ('rc-1', ?, 1, ?, 'local-owner', '11111111-1111-4111-8111-111111111111', 'project', 'proj-1', 'project.metadata.update', ?, 'rejected', NULL, NULL, 'conflict', '冲突', NULL, ?, ?)",
      ).run(NOW_MS, NOW_MS, VALID_SHA256, NOW_MS, NOW_MS);
      for (const table of ['projects', 'project_settings', 'artifacts', 'repository_bindings', 'command_receipts']) {
        expect(countRows(db, table)).toBe(1);
      }
      expect(() => db.prepare("DELETE FROM projects WHERE id = 'proj-1'").run()).toThrow(
        /FOREIGN KEY constraint failed/,
      );
      for (const table of ['projects', 'project_settings', 'artifacts', 'repository_bindings', 'command_receipts']) {
        expect(countRows(db, table), `${table} 行必须保留`).toBe(1);
      }
    });
  });

  it('blocks deleting a binding referenced by its project (RESTRICT)', () => {
    withMigratedDatabase((db) => {
      seedProject(db);
      seedBinding(db);
      db.prepare("UPDATE projects SET repository_binding_id = 'bind-1' WHERE id = 'proj-1'").run();
      expect(() => db.prepare("DELETE FROM repository_bindings WHERE id = 'bind-1'").run()).toThrow(
        /FOREIGN KEY constraint failed/,
      );
      expect(countRows(db, 'repository_bindings')).toBe(1);
      expect(countRows(db, 'projects')).toBe(1);
    });
  });

  it('accepts a valid migration record and returns it unchanged after reopen', () => {
    withTempSandbox(
      (root) => {
        const dbPath = join(root, 'state.db');
        const first = openSqliteConnection(dbPath);
        first.database.exec(SQLITE_MIGRATIONS[0]?.sql ?? '');
        first.database
          .prepare(
            'INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('m-1', NOW_MS, SQLITE_MIGRATIONS[0]?.version ?? 1, SQLITE_MIGRATIONS[0]?.checksum, NOW_MS);
        first.close();

        const second = openSqliteConnection(dbPath);
        try {
          const row = second.database
            .prepare<[], { version: number; checksum: string }>(
              'SELECT version, checksum FROM schema_migrations',
            )
            .get();
          expect(row?.version).toBe(SQLITE_MIGRATIONS[0]?.version);
          expect(row?.checksum).toBe(SQLITE_MIGRATIONS[0]?.checksum);
        } finally {
          second.close();
        }
      },
      { prefix: 'shiploop-f003-migration-record-' },
    );
  });
});
