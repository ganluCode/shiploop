import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { StorageError } from '../../ports/errors.js';
import { createMaintenanceWriteGate } from '../../ports/data-maintenance.js';
import { validateWorkProcessIdentity } from '../../ports/work-resources.js';
import type { CommandProcessIdentity } from '../../ports/command-process.js';
import { createArtifactFileStore } from '../fs/artifact-files.js';
import { createBackupPackageVerificationService } from '../fs/backup-verification.js';
import { createPassiveStopCensus } from '../process/command-process.js';
import { findMatchingUpgradeBackup } from './upgrade-backup-reuse.js';
import { matchesSupervisorIdentity, type StopEscalationProbe } from '../process/stop-escalation.js';
import { createBackupPackageService } from './backup-package.js';
import { inspectSqliteSchema, migrateSqliteStorage, SqliteMigrationError } from './migrator.js';
import { DOCUMENT_DECISIONS_SQL, FEATURE_REPAIR_RECOVERY_SQL, PLANNING_CONCURRENCY_SQL, NOTIFICATION_DESTINATION_PROGRESS_SQL, PAUSED_RUN_BUDGET_RECOVERY_SQL, RUN_ATTEMPT_CAP_SWITCH_SQL, RUN_BUDGET_AMENDMENT_SQL, RUN_DEADLINE_AMENDMENT_SQL, SQLITE_MIGRATIONS, type SqliteMigration } from './migrations.js';
import { openSqliteStorageSession, type SqliteStorageSession, type SqliteStorageSessionOptions } from './session.js';

type Row = Record<string, unknown>;
const LIMIT = 256;
const VERIFIER_LIMIT = 2048;
const OPERATION = 'storage.upgrade';
export function upgradeBackupFileLimit(artifactCount: number): number {
  if (!Number.isSafeInteger(artifactCount) || artifactCount < 0 || artifactCount > Number.MAX_SAFE_INTEGER - 2) {
    throw new TypeError('Invalid upgrade artifact count');
  }
  // Include the database and one spare slot for the verifier's inclusive budget check.
  return Math.max(20_000, artifactCount + 2);
}
/** Upgrade snapshots include the whole retained database; ordinary backup defaults stay unchanged. */
export function upgradeBackupLimits(artifactCount: number) {
  return { maxFiles: upgradeBackupFileLimit(artifactCount), maxFileBytes: 1024 * 1024 * 1024,
    maxBytes: 2 * 1024 * 1024 * 1024, timeoutMs: 600_000 };
}

/** These known DDL-only changes leave every artifact reference and body unchanged.
 * migrateSqliteStorage still creates and verifies the complete SQLite rollback snapshot.
 */
export function requiresUpgradeArtifactBackup(pending: readonly SqliteMigration[]): boolean {
  const identifier = '[A-Za-z_][A-Za-z0-9_]*';
  const index = new RegExp(`^\\s*CREATE\\s+INDEX\\s+${identifier}\\s+ON\\s+${identifier}\\s*\\(\\s*${identifier}(?:\\s*,\\s*${identifier})*\\s*\\)\\s*;\\s*$`, 'i');
  return pending.some(migration => migration.foreignKeysOff === true
    || (migration.sql !== RUN_BUDGET_AMENDMENT_SQL && migration.sql !== RUN_DEADLINE_AMENDMENT_SQL
      && migration.sql !== PAUSED_RUN_BUDGET_RECOVERY_SQL
      && migration.sql !== RUN_ATTEMPT_CAP_SWITCH_SQL
      && migration.sql !== NOTIFICATION_DESTINATION_PROGRESS_SQL
      && migration.sql !== PLANNING_CONCURRENCY_SQL
      && migration.sql !== FEATURE_REPAIR_RECOVERY_SQL
      && migration.sql !== DOCUMENT_DECISIONS_SQL
      && !index.test(migration.sql)));
}
function blocked(reason: string, details: Record<string, unknown> = {}): never {
  throw new StorageError('busy', OPERATION, '升级前执行停止核验未通过', { details: { reason, ...details } });
}
function table(db: Database.Database, name: string): boolean {
  return db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name = ?').get(name) !== undefined;
}
function rows(db: Database.Database, sql: string, limit = LIMIT): Row[] {
  const result = db.prepare(`${sql} LIMIT ${limit + 1}`).all() as Row[];
  if (result.length > limit) blocked('process_census_incomplete');
  return result;
}
function identity(raw: unknown, envelope: boolean): CommandProcessIdentity {
  try {
    const parsed = JSON.parse(String(raw)) as Row;
    if (!envelope) return validateWorkProcessIdentity(parsed);
    if (parsed.schemaVersion !== 2) return blocked('process_identity_unsupported');
    const { schemaVersion: _schema, ...value } = parsed;
    return validateWorkProcessIdentity(value);
  } catch { return blocked('process_identity_unknown'); }
}

/** No fencing writes, signals or lease expiry shortcuts. Standard Pi native writers run in
 * the recorded Runner group; unbound native sessions are uncertain and block upgrading. */
export async function assertUpgradeProcessesStopped(db: Database.Database, options: {
  readonly probe?: StopEscalationProbe;
  readonly budgetMs?: number;
} = {}): Promise<void> {
  const budgetMs = options.budgetMs ?? 10_000;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 10_000) throw new TypeError('Invalid upgrade stop budget');
  const deadline = Date.now() + budgetMs;
  const identities = new Map<string, CommandProcessIdentity>();
  const add = (raw: unknown, envelope = false, limit = LIMIT) => {
    if (raw === null || raw === undefined) blocked('process_identity_missing');
    const value = identity(raw, envelope);
    identities.set(JSON.stringify(value), value);
    if (identities.size > limit) blocked('process_census_incomplete');
  };
  const owners = new Set<string>();
  const leaseGroups = new Map<string, Array<string>>();
  // All retained leases count, including expired/quarantined and terminal Attempts.
  if (table(db, 'workspace_leases')) for (const row of rows(db, 'SELECT owner_id, process_identity FROM workspace_leases ORDER BY id')) {
    add(row.process_identity, true); owners.add(String(row.owner_id));
    const group = leaseGroups.get(String(row.owner_id)) ?? [];
    group.push(String(row.process_identity)); leaseGroups.set(String(row.owner_id), group);
  }
  for (const group of leaseGroups.values()) {
    if (group.length !== 3 || group.some(raw => raw !== group[0])) blocked('runner_census_incomplete');
  }
  if (table(db, 'attempts')) for (const row of rows(db, "SELECT id FROM attempts WHERE status IN ('preparing', 'executing', 'verifying') ORDER BY id")) {
    if (!owners.has(String(row.id))) blocked('runner_census_incomplete');
  }
  const baselineOwners = new Set<string>();
  if (table(db, 'baseline_occupancy')) for (const row of rows(db, 'SELECT holder_operation_id, process_identity FROM baseline_occupancy WHERE holder_operation_id IS NOT NULL')) {
    baselineOwners.add(String(row.holder_operation_id));
    // Baseline snapshots also contain publication/workspace facts; only the exact process keys are probed.
    if (row.process_identity === null) blocked('baseline_stop_unknown');
    try {
      const value = JSON.parse(String(row.process_identity)) as Row;
      add(JSON.stringify({ launchId: value.launchId, pid: value.pid, processGroupId: value.processGroupId, startTime: value.startTime }));
    } catch { blocked('baseline_stop_unknown'); }
  }
  if (table(db, 'baseline_operations')) for (const row of rows(db, "SELECT id FROM baseline_operations WHERE status IN ('accepted', 'running', 'cancelling') ORDER BY id")) {
    if (!baselineOwners.has(String(row.id))) blocked('baseline_census_incomplete');
  }
  const verificationBatches = new Set<string>();
  if (table(db, 'verification_processes')) for (const row of rows(db,
    'SELECT batch_id, process_identity FROM verification_processes ORDER BY batch_id, check_key', VERIFIER_LIMIT)) {
    add(row.process_identity, false, LIMIT + VERIFIER_LIMIT);
    verificationBatches.add(String(row.batch_id));
  }
  if (table(db, 'verification_batches')) for (const row of rows(db, "SELECT id FROM verification_batches WHERE status = 'running' ORDER BY id")) {
    if (!verificationBatches.has(String(row.id))) blocked('verifier_census_incomplete');
  }
  // A pre-v54 verifier cannot supply the persisted process census. Do not infer stopped from a result row.
  if (table(db, 'verification_batches') && !table(db, 'verification_processes')
    && rows(db, 'SELECT id FROM verification_batches ORDER BY id').length > 0) blocked('verifier_census_unavailable');
  if (table(db, 'sessions')) for (const row of rows(db, "SELECT attempt_id, native_ref, status FROM sessions WHERE native_ref IS NOT NULL OR status = 'started' ORDER BY id")) {
    if (!owners.has(String(row.attempt_id))) blocked('native_writer_stop_unknown');
  }
  // An interrupted maintenance operation needs its own recovery, never an implicit release here.
  if (table(db, 'maintenance_occupancy') && rows(db, "SELECT id FROM maintenance_occupancy WHERE state <> 'idle'").length > 0) blocked('maintenance_stop_unknown');
  // GitAgent repair writers are not ordinary Work Runners. Retain uncertainty rather than reuse a parent PID.
  if (table(db, 'git_agent_repair_attempts') && rows(db, "SELECT id FROM git_agent_repair_attempts WHERE stopped_at IS NULL").length > 0) blocked('repair_stop_unknown');

  async function bounded<T>(action: () => Promise<T>): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) blocked('stop_confirmation_timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([action(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new StorageError('busy', OPERATION, '升级前停止确认超时', { details: { reason: 'stop_confirmation_timeout' } })), remaining);
      })]);
    } finally { clearTimeout(timer); }
  }
  const probe = options.probe ?? await bounded(() => createPassiveStopCensus());
  for (const value of identities.values()) {
    const row = await bounded(() => probe.readSupervisorRow(value.pid));
    if (row === undefined) blocked('process_stop_unknown');
    const members = await bounded(() => probe.listGroupMembers(value.processGroupId));
    if (members === undefined) blocked('process_stop_unknown');
    // A live group ID prevents the kernel from allocating that ID to a new leader.
    // A newer leader with the same PID/PGID therefore proves the old group is gone.
    const recordedStart = Date.parse(value.startTime);
    const observedStart = row === null ? NaN : Date.parse(row.startTime);
    if (row !== null && value.pid === value.processGroupId && row.pid === value.pid
      && row.processGroupId === value.processGroupId && Number.isFinite(recordedStart)
      && Number.isFinite(observedStart) && observedStart > recordedStart) continue;
    if (members.length !== 0) blocked('process_group_active', { pid: value.pid, processGroupId: value.processGroupId,
      recordedStartTime: value.startTime, observedStartTime: row?.startTime ?? null,
      observedProcessGroupId: row?.processGroupId ?? null, memberCount: members.length });
    // A different start time AND group prove PID reuse; still require the original group to be empty.
    if (row !== null && (matchesSupervisorIdentity(row, value) || row.startTime === value.startTime
      || row.processGroupId === value.processGroupId)) blocked('process_group_active');
  }
}

export class SqliteUpgradeError extends Error {
  constructor(
    readonly step: 'backup' | 'apply',
    readonly fromVersion: number,
    readonly toVersion: number,
    readonly packagePath: string | undefined,
    readonly version: number | null,
    cause: unknown,
  ) {
    super(`SQLite 升级失败（step=${step}, from=${fromVersion}, to=${toVersion}, version=${version ?? 'unknown'}）`, { cause });
    this.name = 'SqliteUpgradeError';
  }
}

/** Trusted assembly only: Host holds its data-root lock throughout this function and
 * subsequent Core use. No Runtime/owner request can inject migrations or stop probes. */
export async function openUpgradedSqliteStorage(options: SqliteStorageSessionOptions & {
  readonly dataRoot: string;
  readonly migrations?: readonly SqliteMigration[];
  readonly stopProbe?: StopEscalationProbe;
  readonly stopBudgetMs?: number;
}): Promise<SqliteStorageSession> {
  const migrations = options.migrations ?? SQLITE_MIGRATIONS;
  let fromVersion = 0;
  if (existsSync(options.path)) {
    const db = new Database(options.path, { readonly: true, fileMustExist: true });
    try {
      fromVersion = inspectSqliteSchema(db, migrations).fromVersion;
      if (fromVersion > 0 && fromVersion < migrations.length) await assertUpgradeProcessesStopped(db, { probe: options.stopProbe, budgetMs: options.stopBudgetMs });
    } finally { db.close(); }
  }
  const session = openSqliteStorageSession(options);
  let packagePath: string | undefined;
  try {
    if (fromVersion > 0 && fromVersion < migrations.length
      && requiresUpgradeArtifactBackup(migrations.slice(fromVersion))) {
      try {
        const count = table(session.database, 'artifacts')
          ? (session.database.prepare('SELECT count(*) AS count FROM artifacts').get() as { count: number }).count : 0;
        const limits = upgradeBackupLimits(count);
        packagePath = await findMatchingUpgradeBackup(session, options.dataRoot, fromVersion);
        if (packagePath === undefined) {
        const service = createBackupPackageService({ session, dataRoot: options.dataRoot,
          backupRoot: join(options.dataRoot, 'backups'), files: createArtifactFileStore({ dataRoot: options.dataRoot }),
          preserveRecordingGapsForUpgrade: true,
          limits,
          // Startup holds the OS lock, no adapters/listeners exist yet, and this gate never writes the old schema.
          maintenanceGate: createMaintenanceWriteGate() });
        const result = await service.create({ backupId: `upgrade-v${fromVersion}-${randomUUID()}`, owner: 'host-upgrade', hostInstanceId: randomUUID() });
        packagePath = result.packagePath;
        }
        const report = await createBackupPackageVerificationService({ dataRoot: options.dataRoot, limits }).verify({ packagePath });
        // A rollback snapshot must faithfully retain old gaps, not invent lost
        // recording events. Ordinary restore verification still reports them as
        // incomplete; every other check must pass, including files and SQLite.
        const gapOnly = report.status === 'incomplete' && report.manifest !== undefined
          && report.checks.some(check => check.name === 'recorder' && check.status === 'incomplete')
          && report.checks.every(check => check.status === 'available' || (check.name === 'recorder'
            && check.status === 'incomplete' && check.details?.reason === 'recorder_coverage_partial'));
        if (report.status !== 'complete' && !gapOnly) {
          throw Object.assign(new Error('upgrade_backup_verification_failed'), { details: {
            status: report.status, scannedFiles: report.scannedFiles, durationMs: report.durationMs,
            checks: report.checks.filter(check => check.status !== 'available').slice(0, 20)
              .map(check => ({ name: check.name, status: check.status, reason: check.details?.reason })),
          } });
        }
        // Recheck the entire census after asynchronous backup, still before migration writes.
        await assertUpgradeProcessesStopped(session.database, { probe: options.stopProbe, budgetMs: options.stopBudgetMs });
      } catch (cause) { throw new SqliteUpgradeError('backup', fromVersion, migrations.length, packagePath, null, cause); }
    }
    try { await migrateSqliteStorage(session, { migrations }); }
    catch (cause) {
      if (cause instanceof SqliteMigrationError) throw new SqliteUpgradeError(cause.step === 'apply' ? 'apply' : 'backup', fromVersion, migrations.length, packagePath, cause.version, cause);
      throw cause;
    }
    return session;
  } catch (cause) { session.close(); throw cause; }
}
