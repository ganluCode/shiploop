import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openUpgradedSqliteStorage, upgradeBackupLimits } from '../../../../packages/core/src/adapters/sqlite/startup-upgrade.js';
import { openSqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.js';
import { migrateSqliteStorage } from '../../../../packages/core/src/adapters/sqlite/migrator.js';
import { SQLITE_MIGRATIONS } from '../../../../packages/core/src/adapters/sqlite/migrations.js';
import { createBackupPackageService } from '../../../../packages/core/src/adapters/sqlite/backup-package.js';
import { createBackupPackageVerificationService } from '../../../../packages/core/src/adapters/fs/backup-verification.js';
import { createArtifactFileStore } from '../../../../packages/core/src/adapters/fs/artifact-files.js';
import { createMaintenanceWriteGate } from '../../../../packages/core/src/ports/data-maintenance.js';
import { createTempSandbox } from '../../../helpers/temp-sandbox.js';

it('keeps upgrade backup byte and file budgets finite', () => {
  expect(upgradeBackupLimits(27_057)).toEqual({ maxFiles:27_059, maxFileBytes:1024 ** 3, maxBytes:2 * 1024 ** 3, timeoutMs:600_000 });
  expect(() => upgradeBackupLimits(-1)).toThrow();
});

it('backs up and verifies a v79 database over 64 MiB before v80 while ordinary defaults remain strict', async () => {
  const box = createTempSandbox('upgrade-large-backup-');
  const path = join(box.path, 'core.sqlite');
  let session: ReturnType<typeof openSqliteStorageSession> | undefined;
  try {
    session = openSqliteStorageSession({ path });
    await migrateSqliteStorage(session, { migrations:SQLITE_MIGRATIONS.slice(0,79) });
    session.database.exec('CREATE TABLE upgrade_backup_padding (body BLOB); INSERT INTO upgrade_backup_padding VALUES (zeroblob(68157440));');
    const ordinary = createBackupPackageService({ session, dataRoot:box.path, backupRoot:join(box.path,'backups'),
      files:createArtifactFileStore({dataRoot:box.path}), maintenanceGate:createMaintenanceWriteGate() });
    await expect(ordinary.create({backupId:'ordinary',owner:'test',hostInstanceId:'test'})).rejects.toMatchObject({
      reason:'failed', cause:{message:'file_size_limit'},
    });
    session.close(); session = undefined;
    session = await openUpgradedSqliteStorage({ path, dataRoot:box.path, migrations:SQLITE_MIGRATIONS.slice(0,80) });
    expect(session.database.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({version:80});
    const backupRoot = join(box.path,'backups');
    const name = readdirSync(backupRoot).find(name => existsSync(join(backupRoot,name,'manifest.json')))!;
    const packagePath = join(backupRoot,name);
    expect(statSync(join(packagePath,'core.sqlite')).size).toBeGreaterThan(64 * 1024 * 1024);
    const verifier = createBackupPackageVerificationService({dataRoot:box.path});
    const report = await verifier.verify({packagePath,limits:upgradeBackupLimits(0)});
    expect(report.status).toBe('complete');
    expect(report.manifest?.database.schemaVersion).toBe(79);
    const ordinaryReport = await verifier.verify({packagePath});
    expect(ordinaryReport.checks).toContainEqual({name:'database-file',status:'corrupt',details:{reason:'database_size_mismatch'}});
  } finally { session?.close(); box.cleanup(); }
}, 30_000);
