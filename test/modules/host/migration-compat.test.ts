import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLITE_MIGRATIONS } from '../../../packages/core/src/adapters/sqlite/migrations.ts';
import { computeDataRootIdentity } from '../../../packages/host/src/contract/identifiers.ts';
import { createHostFileStore } from '../../../packages/host/src/storage/host-file-store.ts';
import { inspectCompatibility, prepareReplica, verifyLiveReplica, verifyReplica } from '../../../packages/host/src/storage/migration-compat.ts';

const project = '00000000-0000-4000-8000-000000000001';
const sourceId = '00000000-0000-4000-8000-000000000002';
const content = 'durable artifact';
const hash = (input: string) => createHash('sha256').update(input).digest('hex');
const integration = `projects/${project}/integrations/${'a'.repeat(64)}`;
const body = `projects/${project}/artifacts/artifact-1/content`;
const registry = 'project-resource-sources.json';
const journal = 'restore-operation.json';

let temp: string, source: string, stage: string, target: string;
let connections: DatabaseSync[];
const path = (root = source) => join(root, 'core.sqlite');
function connect(root = source) {
  const db = new DatabaseSync(path(root));
  connections.push(db);
  return db;
}
function close(db: DatabaseSync) {
  db.close();
  connections = connections.filter(item => item !== db);
}
function file(root: string, relative: string, value: string) {
  const dest = join(root, relative);
  mkdirSync(dirname(dest), { mode: 0o700, recursive: true });
  writeFileSync(dest, value, { mode: 0o600 });
}
function copy() {
  cpSync(source, stage, { recursive: true, verbatimSymlinks: true });
}
function setup() {
  const db = connect();
  db.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
    INSERT INTO schema_migrations VALUES(1);
    CREATE TABLE projects(id TEXT PRIMARY KEY, repository_binding_id TEXT, display_name TEXT);
    INSERT INTO projects VALUES('${project}', NULL, 'original');
    CREATE TABLE repository_bindings(id TEXT PRIMARY KEY, canonical_path TEXT, git_common_dir TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), status TEXT);
    INSERT INTO runs VALUES('run-1', '${project}', 'paused');
    CREATE TABLE artifacts(id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), status TEXT, size_bytes INTEGER, content_hash TEXT);
    INSERT INTO artifacts VALUES('artifact-1', '${project}', 'ready', ${content.length}, '${hash(content)}');
    CREATE TABLE evidence(id INTEGER PRIMARY KEY, bytes BLOB);
    INSERT INTO evidence VALUES(9223372036854775807, X'0000FF');
  `);
  file(source, body, content);
  return db;
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'shiploop-compat-test-')));
  source = join(temp, '旧目录');
  stage = join(temp, 'stage');
  target = join(temp, 'new-root');
  connections = [];
  mkdirSync(source, { mode: 0o700 });
});

afterEach(() => {
  for (const db of connections) db.close();
  rmSync(temp, { recursive: true, force: true });
});

describe('data-root compatibility', () => {
  it('merges committed WAL from a copy without SHM and does not modify the source or read-only target', async () => {
    const db = setup();
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE runs SET status='succeeded'; BEGIN; UPDATE runs SET status='uncommitted';");
    const original = [path(), path() + '-wal', path() + '-shm'].map(name => readFileSync(name));
    await inspectCompatibility(source);
    copy();
    unlinkSync(path(stage) + '-shm');
    await prepareReplica(source, stage, target);
    expect(existsSync(path(stage) + '-wal')).toBe(false);
    expect(existsSync(path(stage) + '-shm')).toBe(false);
    expect(existsSync(target)).toBe(false);
    renameSync(stage, target);
    await verifyReplica(source, target);
    expect(existsSync(path(target) + '-shm')).toBe(false);
    const replica = connect(target);
    expect(replica.prepare('SELECT status FROM runs').get()).toMatchObject({ status: 'succeeded' });
    expect([path(), path() + '-wal', path() + '-shm'].map(name => readFileSync(name))).toEqual(original);
  });

  it('rejects a checkpoint-consistent main file if the copy omitted committed WAL', async () => {
    const db = setup();
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE runs SET status='succeeded';");
    copy();
    unlinkSync(path(stage) + '-wal');
    unlinkSync(path(stage) + '-shm');
    await expect(prepareReplica(source, stage, target)).rejects.toMatchObject({ code: 'migration_database_mismatch' });
    expect(existsSync(target)).toBe(false);
  });

  it('repoints only registered in-root paths and an activated restore identity, not history or external paths', async () => {
    close(setup());
    const manifest = join(source, 'inputs', 'manifest.json');
    const sibling = source + '-external/manifest.json';
    const expected = { schemaVersion: 1, entries: [
      { projectId: project, sourceId, revision: 7, path: manifest },
      { projectId: sourceId, sourceId, revision: 2, path: sibling },
    ] };
    const intent = { schemaVersion: 1, step: 'published', activated: true, targetIdentity: identity(source),
      operationId: 'restore-1', backupId: 'backup-1', nonce: sourceId, stagingRelativePath: 'restore-staging/publish-1',
      manifestDigest: 'a'.repeat(64), reportDigest: 'b'.repeat(64),
      files: [{ logicalPath: 'core.sqlite', sha256: 'c'.repeat(64), sizeBytes: 4096 }] };
    const summary = (targetIdentity: string) => ({ backupId: intent.backupId, manifestDigest: intent.manifestDigest,
      operationId: intent.operationId, reportDigest: intent.reportDigest, targetIdentity });
    const intentDigest = (targetIdentity: string) => hash(JSON.stringify({
      backupId: intent.backupId, files: intent.files, manifestDigest: intent.manifestDigest, nonce: intent.nonce,
      operationId: intent.operationId, reportDigest: intent.reportDigest, targetIdentity,
    }));
    const originalJournal = { ...intent,
      lifecycleIntent: { schemaVersion: 1, operationId: intent.operationId, kind: 'restore',
        targetId: intent.targetIdentity, intentDigest: intentDigest(intent.targetIdentity) },
      lifecycleStep: { schemaVersion: 1, operationId: intent.operationId, step: 'published', status: 'completed' },
      lifecycleResult: { schemaVersion: 1, operationId: intent.operationId, status: 'completed',
        resultDigest: hash(JSON.stringify(summary(intent.targetIdentity))) },
    };
    file(source, registry, JSON.stringify(expected));
    file(source, journal, JSON.stringify(originalJournal));
    file(source, 'inputs/manifest.json', '{}');
    file(source, 'history.txt', manifest);
    file(source, 'host/auth.token', 'stale');
    file(source, 'host/discovery.json', '{}');
    file(source, 'host/writer.lock', '');
    file(source, 'pi/auth.json', '{"durable":true}');
    copy();
    await prepareReplica(source, stage, target);
    expect(JSON.parse(readFileSync(join(stage, registry), 'utf8')).entries.map((e: { path: string }) => e.path))
      .toEqual([join(target, 'inputs/manifest.json'), sibling]);
    expect(readFileSync(join(source, registry), 'utf8')).toBe(JSON.stringify(expected));
    expect(readFileSync(join(source, journal), 'utf8')).toBe(JSON.stringify(originalJournal));
    expect(existsSync(join(stage, 'host/discovery.json'))).toBe(false);
    expect(existsSync(join(stage, 'host/auth.token'))).toBe(false);
    expect(existsSync(join(stage, 'host/writer.lock'))).toBe(false);
    expect(lstatSync(join(stage, 'host')).mode & 0o777).toBe(0o700);
    renameSync(stage, target);
    const migrated = JSON.parse(readFileSync(join(target, journal), 'utf8'));
    expect(migrated.targetIdentity).toBe(identity(target));
    expect(migrated.lifecycleIntent.targetId).toBe(identity(target));
    expect(migrated.lifecycleIntent.intentDigest).toBe(intentDigest(identity(target)));
    expect(migrated.lifecycleResult.resultDigest).toBe(hash(JSON.stringify(summary(identity(target)))));
    expect(readFileSync(join(target, 'history.txt'), 'utf8')).toBe(manifest);
    expect(readFileSync(join(target, 'pi/auth.json'), 'utf8')).toBe('{"durable":true}');
    await verifyReplica(source, target);
    publishDiscovery();
    const live = connect(target);
    live.exec('PRAGMA journal_mode=WAL');
    await verifyReplica(source, target);
    expect(readFileSync(join(source, 'host/auth.token'), 'utf8')).toBe('stale');
  });

  it('allows historical integration files, internal relative dependencies and independent copies of source hard links', async () => {
    const db = setup();
    db.exec("CREATE TABLE git_operations(status TEXT, worktree_path TEXT, recovery_state TEXT)");
    db.prepare("INSERT INTO git_operations VALUES('succeeded', ?, 'cleaned')").run(join(source, integration));
    close(db);
    const modules = `${integration}/node_modules`;
    file(source, modules + '/pkg/cli', 'binary');
    mkdirSync(join(source, modules, '.bin'));
    symlinkSync('../pkg/cli', join(source, modules, '.bin/pkg'));
    linkSync(join(source, modules, 'pkg/cli'), join(source, modules, 'pkg/duplicate'));
    await inspectCompatibility(source);
    copy();
    await prepareReplica(source, stage, target);
    renameSync(stage, target);
    await verifyReplica(source, target);
    expect(lstatSync(join(target, modules, 'pkg/cli')).nlink).toBe(1);
    expect(readFileSync(join(target, modules, '.bin/pkg'), 'utf8')).toBe('binary');
  });

  it('refuses escaping dependency links and source hard links with an alias outside the copy', async () => {
    close(setup());
    const modules = `${integration}/node_modules`;
    file(source, integration + '/outside.json', '{}');
    mkdirSync(join(source, modules));
    const link = join(source, modules, 'escape');
    symlinkSync('../outside.json', link);
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_unsafe_link' });
    unlinkSync(link);
    linkSync(join(source, integration, 'outside.json'), link);
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_unsafe_hardlink' });
  });

  it('blocks an unrecognized Git pointer and a .git directory at an otherwise allowed path', async () => {
    close(setup());
    file(source, 'projects/unmanaged/.git', 'gitdir: /external/.git/worktrees/example\n');
    await expect(inspectCompatibility(source)).rejects.toThrow(/migration_git_worktree.*Git 工作树/);
    unlinkSync(join(source, 'projects/unmanaged/.git'));
    file(source, integration + '/.git/HEAD', 'ref: refs/heads/main\n');
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_git_worktree' });
  });

  it('admits a managed .git marker and registration, but not a stale registration or unsettled operation', async () => {
    const db = setup();
    const repo = join(temp, 'external-repo'), common = join(repo, '.git');
    const registration = join(common, 'worktrees', 'example');
    db.prepare('INSERT INTO repository_bindings VALUES(?, ?, ?)').run('binding', repo, common);
    db.prepare('UPDATE projects SET repository_binding_id=?').run('binding');
    db.exec('CREATE TABLE git_operations(status TEXT, worktree_path TEXT, recovery_state TEXT)');
    close(db);
    file(source, integration + '/.git', 'gitdir: ' + registration + '\n');
    file(registration, 'gitdir', join(source, integration, '.git') + '\n');
    await inspectCompatibility(source);
    file(registration, 'gitdir', join(source, 'unmanaged/.git') + '\n');
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_git_registration' });
    file(registration, 'gitdir', join(source, integration, '.git') + '\n');
    const edit = connect();
    edit.prepare("INSERT INTO git_operations VALUES('unknown', ?, 'none')").run(repo);
    close(edit);
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_git_operation' });
    expect(readFileSync(join(registration, 'gitdir'), 'utf8')).toBe(join(source, integration, '.git') + '\n');
  });

  it('validates a live, advancing replica without mistaking new projects, Runs or logs for migration loss', async () => {
    close(setup());
    copy();
    await prepareReplica(source, stage, target);
    renameSync(stage, target);
    publishDiscovery();
    const live = connect(target);
    live.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      UPDATE projects SET display_name='renamed';
      UPDATE runs SET status='succeeded';
      INSERT INTO projects VALUES('${sourceId}', NULL, 'new project');
      INSERT INTO runs VALUES('run-2', '${sourceId}', 'queued');`);
    file(target, 'logs/batches/batch.jsonl', '{"new":true}\n');
    file(target, integration + '/.git', 'new legitimate worktree created after migration');
    const wal = readFileSync(path(target) + '-wal');
    await verifyLiveReplica(source, target);
    expect(readFileSync(path(target) + '-wal')).toEqual(wal);
    await expect(verifyReplica(source, target)).rejects.toMatchObject({ code: 'migration_file_mismatch' });
    live.exec("DELETE FROM runs WHERE id='run-1'");
    await expect(verifyLiveReplica(source, target)).rejects.toMatchObject({ code: 'migration_live_run_missing' });
    live.exec(`INSERT INTO runs VALUES('run-1', '${project}', 'succeeded')`);
    file(target, body, 'tampered');
    await expect(verifyLiveReplica(source, target)).rejects.toMatchObject({ code: 'migration_artifact_integrity' });
  });

  it('refuses foreign-key damage, source overlap and a source that still has a restore intent', async () => {
    const db = setup();
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO runs VALUES('orphan', 'missing', 'queued');");
    close(db);
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_database_integrity' });
    await expect(prepareReplica(source, source, target)).rejects.toMatchObject({ code: 'migration_roots_overlap' });
    file(source, journal, '{"schemaVersion":1,"step":"publishing","activated":false}');
    await expect(inspectCompatibility(source)).rejects.toMatchObject({ code: 'migration_restore_pending' });
  });

  it('reads and compares the current production migration schema', async () => {
    const db = connect();
    for (const migration of SQLITE_MIGRATIONS) {
      db.exec('PRAGMA foreign_keys=OFF;');
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, created_at, version, checksum, applied_at) VALUES (?, 1, ?, ?, 1)')
        .run(String(migration.version), migration.version, migration.checksum);
    }
    db.prepare('INSERT INTO projects (id, created_at, updated_at, display_name) VALUES (?, 1, 1, ?)').run(project, 'real schema');
    close(db);
    await inspectCompatibility(source);
    copy();
    await prepareReplica(source, stage, target);
    renameSync(stage, target);
    await verifyReplica(source, target);
    await verifyLiveReplica(source, target);
  });
});

function identity(root: string) {
  const stat = lstatSync(root);
  return hash(JSON.stringify([root, stat.dev, stat.ino]));
}

function publishDiscovery() {
  const store = createHostFileStore({ canonicalRoot: target });
  store.ensureHostDir();
  store.issueAuthToken();
  store.publishDiscovery({
    schemaVersion: 1, protocolVersion: 1, hostInstanceId: sourceId, dataRootIdentity: computeDataRootIdentity(target),
    listenAddress: '127.0.0.1', port: 43210, pid: process.pid, startedAt: new Date().toISOString(),
  });
}
