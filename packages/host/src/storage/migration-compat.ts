import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, open, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATABASE_FILE_NAME, deriveArtifactFinalRelativePath, validateDataLifecycleIntent, validateDataLifecycleResult,
  validateDataLifecycleStep } from 'shiploop-core';
import { AUTH_TOKEN_RELATIVE_PATH, DISCOVERY_RELATIVE_PATH, HOST_DIR_MODE, WRITER_LOCK_RELATIVE_PATH } from './layout.js';
import { createHostFileStore } from './host-file-store.js';
import { isManagedWorktree } from './migration-git.js';

const dbFile = DATABASE_FILE_NAME;
const registry = 'project-resource-sources.json';
const restoreJournal = 'restore-operation.json';
const retentionCache = '.retention-reference-checkpoint.json';
const instanceFiles = [DISCOVERY_RELATIVE_PATH, AUTH_TOKEN_RELATIVE_PATH, WRITER_LOCK_RELATIVE_PATH];
const hashPattern = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const restoreId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const gitHint = '请先用 ShipLoop 受支持的清理/恢复流程处理相关 Git 工作树，保全未提交内容与分支；不要只删除 .git 指针。';
const dependencyHint = '请先确认是可重建的生成依赖，备份后按锁文件重建或经审核移出缓存；不要对原目录去引用复制。';
const fail = (code: string, hint: string, cause?: unknown): never => {
  throw Object.assign(new Error(`${code}: ${hint}`, { cause }), { code });
};
const inside = (root: string, path: string) => root === path || path.startsWith(root + sep);
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const stamp = (s: BigIntStats | undefined) => s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : '';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const info = (path: string) => lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
});

function absolute(path: string): string {
  if (!isAbsolute(path) || path.includes('\0') || path.split(sep).some(p => p === '.' || p === '..')) {
    fail('migration_path_invalid', '请使用无 . 或 .. 的绝对路径。');
  }
  return normalize(path).replace(/\/$/, '') || sep;
}

async function directory(path: string) {
  const canonical = await realpath(absolute(path));
  const stat = await lstat(canonical, { bigint: true });
  if (!stat.isDirectory() || canonical === sep) fail('migration_root_invalid', '数据根必须是普通目录。');
  return { path: canonical, stat };
}
type Root = Awaited<ReturnType<typeof directory>>;

function distinct(a: Root, b: Root) {
  if (inside(a.path, b.path) || inside(b.path, a.path) || sameInode(a.stat, b.stat)) {
    fail('migration_roots_overlap', '源目录、复制目录和目标必须互相隔离。');
  }
}

function volatile(name: string) {
  return instanceFiles.includes(name) || [dbFile, dbFile + '-wal', dbFile + '-shm', retentionCache,
    'host/migration.id', 'pi/auth.lock'].includes(name)
    || name.startsWith('host/pi-work/') || name === 'host/pi-work'
    || /^host\/\.(?:auth\.token|discovery\.json)\..+\.tmp$/.test(name)
    || /^pi\/\.auth-[0-9a-f-]{36}$/.test(name);
}

function modulesRoot(name: string): string | undefined {
  const parts = name.split('/');
  const index = parts.indexOf('node_modules');
  return index >= 0 && index < parts.length - 1 ? parts.slice(0, index + 1).join('/') : undefined;
}

async function tree(root: Root, independentFiles = false) {
  const files = new Map<string, BigIntStats>();
  const entries = new Map<string, BigIntStats>();
  const links = new Map<string, string>();
  const hardLinks = new Map<bigint, { expected: bigint; seen: bigint }>();
  async function walk(dir: string): Promise<void> {
    const children = await readdir(join(root.path, dir));
    const names = new Set(children.map(name => name.toLowerCase()));
    if ((names.has('.git') && (!children.includes('.git') || !isManagedWorktree(dir)))
      || (names.has('head') && names.has('objects') && names.has('refs'))) {
      fail('migration_git_worktree', gitHint);
    }
    for (const name of children) {
      const key = dir ? `${dir}/${name}` : name;
      const path = join(root.path, key);
      const stat = await lstat(path, { bigint: true });
      if (name.toLowerCase() === '.git' && (!stat.isFile() || stat.nlink !== 1n)) fail('migration_git_worktree', gitHint);
      if ((key === 'host' || key === 'pi') && !stat.isDirectory()) {
        fail('migration_unsafe_entry', 'Host 或 Pi 私有目录不是预期类型。');
      }
      if (stat.dev !== root.stat.dev || (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink())) {
        fail('migration_unsafe_entry', key.split('/').includes('node_modules') ? dependencyHint
          : '目录含链接、跨卷挂载或特殊文件，请先审查并通过受支持的方式处理。');
      }
      if (volatile(key)) {
        if (key === 'host/pi-work' ? !stat.isDirectory() : !stat.isFile()) {
          fail('migration_unsafe_entry', '运行态文件位置不是预期类型。');
        }
        continue;
      }
      entries.set(key, stat);
      if (stat.isDirectory()) {
        await walk(key);
      } else if (stat.isSymbolicLink()) {
        if (!modulesRoot(key) || stat.nlink !== 1n) fail('migration_unsafe_link', dependencyHint);
        const raw = await readlink(path, { encoding: 'buffer' });
        const value = raw.toString('utf8');
        if (!value || isAbsolute(value) || !raw.equals(Buffer.from(value))) fail('migration_unsafe_link', dependencyHint);
        links.set(key, value);
      } else {
        if (stat.nlink !== 1n) {
          if (independentFiles || !modulesRoot(key)) fail('migration_unsafe_hardlink', dependencyHint);
          const group = hardLinks.get(stat.ino) ?? { expected: stat.nlink, seen: 0n };
          group.seen++;
          hardLinks.set(stat.ino, group);
        }
        files.set(key, stat);
      }
    }
  }
  await walk('');
  if ([...hardLinks.values()].some(group => group.seen !== group.expected)) fail('migration_unsafe_hardlink', dependencyHint);
  for (const [name, target] of links) {
    const boundary = modulesRoot(name)!;
    let current = dirname(name), steps = 1;
    const pending = target.split('/');
    // Expand links before consuming "..", so neither the link itself nor any
    // intermediate lookup can escape the original node_modules boundary.
    while (pending.length) {
      const part = pending.shift()!;
      if (!part || part === '.') continue;
      if (part === '..') {
        if (current === boundary) fail('migration_unsafe_link', dependencyHint);
        current = dirname(current);
        continue;
      }
      const next = current + '/' + part;
      const linked = links.get(next);
      if (linked !== undefined) {
        if (++steps > 32) fail('migration_unsafe_link', dependencyHint);
        pending.unshift(...linked.split('/'));
      } else {
        const stat = entries.get(next);
        if (!stat || (pending.length > 0 && !stat.isDirectory())) fail('migration_unsafe_link', dependencyHint);
        current = next;
      }
    }
    if (name.startsWith(current + '/')) fail('migration_unsafe_link', dependencyHint);
  }
  return { files, links };
}

async function readStable<T>(path: string, stat: BigIntStats, read: (fd: Awaited<ReturnType<typeof open>>) => Promise<T>) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(stat) !== stamp(await fd.stat({ bigint: true }))) fail('migration_input_changed', '请停写后重试。');
    const result = await read(fd);
    if (stamp(stat) !== stamp(await fd.stat({ bigint: true })) || stamp(stat) !== stamp(await info(path))) {
      fail('migration_input_changed', '请停写后重试。');
    }
    return result;
  } finally { await fd.close(); }
}

async function fileHash(path: string, stat: BigIntStats) {
  return readStable(path, stat, async fd => {
    const digest = createHash('sha256');
    for await (const chunk of fd.createReadStream({ autoClose: false })) digest.update(chunk);
    return digest.digest('hex');
  });
}

async function records(root: Root, files: Map<string, BigIntStats>, name: string, max: bigint): Promise<unknown> {
  const stat = files.get(name);
  if (!stat) {
    if (await info(join(root.path, name))) fail('migration_metadata_invalid', `${name} 必须是普通文件。`);
    return undefined;
  }
  if (stat.size > max) fail('migration_metadata_invalid', `${name} 大小超限。`);
  try {
    return await readStable(join(root.path, name), stat, async fd => JSON.parse(await fd.readFile('utf8')));
  } catch (error) { return fail('migration_metadata_invalid', `${name} 无法读取或格式无效。`, error); }
}

// SQLite may create or write SHM even for a read-only connection. Never open the
// live paths for inspection: copy main + WAL, let SQLite rebuild the index privately.
async function withSnapshot<T>(root: Root, scratch: string, read: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const main = join(root.path, dbFile);
  const paths = [main, main + '-wal', main + '-journal'];
  const before = await Promise.all(paths.map(info));
  if (!before[0]?.isFile() || before.some(s => s && (!s.isFile() || s.nlink !== 1n || s.dev !== root.stat.dev))) {
    fail('migration_database_invalid', '数据库与日志必须是独立的普通文件。');
  }
  if (before[2]) fail('migration_rollback_journal', '请先用原 Host 恢复 SQLite 回滚日志并正常停机。');
  const dir = await mkdtemp(join(scratch, 'sqlite-'));
  const path = join(dir, dbFile);
  for (const [index, destination] of [path, path + '-wal'].entries()) {
    const stat = before[index];
    if (stat) {
      await copyFile(paths[index]!, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await chmod(destination, 0o600);
    }
  }
  const after = await Promise.all(paths.map(info));
  if (before.some((s, index) => stamp(s) !== stamp(after[index]))) {
    fail('migration_database_changed', 'SQLite 在取样期间发生变化，请等待停写或就绪后重试。');
  }
  if (before[1] && before[1].size > 0n) {
    const wal = await open(path + '-wal', 'r');
    try {
      const header = Buffer.alloc(32);
      const { bytesRead } = await wal.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || ![0x377f0682, 0x377f0683].includes(header.readUInt32BE(0))) {
        fail('migration_wal_invalid', 'SQLite WAL 头部不完整或无效，请保留日志并先核对源库。');
      }
    } finally { await wal.close(); }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
    return await read(db);
  } finally { db.close(); }
}

async function isolated<T>(roots: string[], action: (scratch: string) => Promise<T>): Promise<T> {
  const parent = await realpath(tmpdir());
  if (roots.some(root => inside(root, parent))) fail('migration_temp_overlap', '请将 TMPDIR 指向数据目录以外。');
  const scratch = await mkdtemp(join(parent, 'shiploop-compat-'));
  try { return await action(scratch); }
  finally { await rm(scratch, { recursive: true, force: true }); }
}

type Row = Record<string, unknown>;
function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('migration_metadata_invalid', '持久元数据格式无效。');
  }
  return value as Row;
}
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const tables = (db: DatabaseSync) => new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => String(row.name)));
const fields = (db: DatabaseSync, table: string) => db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(v => String(v.name));

function checkDatabase(db: DatabaseSync) {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    fail('migration_database_integrity', 'SQLite 完整性或外键检查失败，请先修复源库或重新复制。');
  }
  const names = tables(db);
  if (!['schema_migrations', 'projects', 'repository_bindings', 'artifacts'].every(name => names.has(name))
    || !db.prepare('SELECT 1 FROM schema_migrations LIMIT 1').get()) {
    fail('migration_database_schema', '缺少已初始化的 ShipLoop 库结构。');
  }
  return names;
}

async function pointsInto(root: string, value: unknown): Promise<boolean> {
  if (typeof value !== 'string' || !isAbsolute(value)) return false;
  let path = normalize(value);
  if (inside(root, path)) return true;
  // Detect a differently spelled path (e.g. /var on macOS), even for a removed leaf.
  while (path !== sep) {
    try { return inside(root, await realpath(path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      path = dirname(path);
    }
  }
  return false;
}

async function checkGit(root: Root, db: DatabaseSync, names: Set<string>) {
  const bindings = db.prepare(`SELECT b.canonical_path, b.git_common_dir
    FROM repository_bindings b JOIN projects p ON p.repository_binding_id=b.id`).iterate();
  const commonDirs = new Set<string>();
  for (const row of bindings) {
    if (await pointsInto(root.path, row.canonical_path) || await pointsInto(root.path, row.git_common_dir)) {
      fail('migration_git_binding', '活动仓库绑定落在源目录内，请先用项目迁移/重新绑定流程处理。');
    }
    if (typeof row.git_common_dir === 'string') commonDirs.add(row.git_common_dir);
  }
  for (const common of commonDirs) {
    const registrations = join(common, 'worktrees');
    const stat = await info(registrations);
    if (!stat) continue;
    if (!stat.isDirectory()) fail('migration_git_registration', gitHint);
    for (const name of await readdir(registrations)) {
      const entry = join(registrations, name);
      const pointer = join(entry, 'gitdir');
      const entryStat = await info(entry);
      if (!entryStat?.isDirectory()) fail('migration_git_registration', gitHint);
      const pointerStat = await info(pointer);
      if (!pointerStat?.isFile() || pointerStat.nlink !== 1n || pointerStat.size > 16384n) {
        fail('migration_git_registration', gitHint);
      }
      const gitdir = await readStable(pointer, pointerStat!, async fd => (await fd.readFile('utf8')).replace(/\r?\n$/, ''));
      if (!gitdir || /[\x00\r\n]/.test(gitdir)) fail('migration_git_registration', gitHint);
      const registeredPointer = resolve(entry, gitdir);
      if (await pointsInto(root.path, registeredPointer)) {
        const worktree = dirname(registeredPointer);
        const marker = await info(registeredPointer);
        if (!inside(root.path, worktree) || basename(registeredPointer) !== '.git'
          || !isManagedWorktree(worktree.slice(root.path.length + 1))
          || !marker?.isFile() || marker.nlink !== 1n) fail('migration_git_registration', gitHint);
      }
    }
  }
  if (names.has('managed_workspaces')) {
    for (const row of db.prepare("SELECT canonical_path, git_common_dir FROM managed_workspaces WHERE status <> 'cleaned'").iterate()) {
      if (await pointsInto(root.path, row.canonical_path) || await pointsInto(root.path, row.git_common_dir)) {
        fail('migration_managed_worktree', gitHint);
      }
    }
  }
  if (names.has('git_operations')) {
    const hasRecovery = fields(db, 'git_operations').includes('recovery_state');
    const rows = db.prepare(`SELECT status, worktree_path FROM git_operations WHERE status IN ('pending', 'unknown')
      ${hasRecovery ? "OR recovery_state IN ('resumable','preserved','quarantined')" : ''}`).iterate();
    for (const row of rows) {
      if (row.status === 'pending' || row.status === 'unknown' || await pointsInto(root.path, row.worktree_path)) {
        fail('migration_git_operation', '请先通过 ShipLoop 结算待处理、结果未知或仍关联源目录的 Git 操作。');
      }
    }
  }
  if ((names.has('maintenance_occupancy') && db.prepare("SELECT 1 FROM maintenance_occupancy WHERE state <> 'idle' LIMIT 1").get())
    || (names.has('project_delete_operations') && db.prepare("SELECT 1 FROM project_delete_operations WHERE status <> 'completed' LIMIT 1").get())) {
    fail('migration_maintenance_pending', '请先在源 Host 结算未完成的维护或项目删除操作。');
  }
}

function databaseDigest(db: DatabaseSync, names: Set<string>) {
  const digest = createHash('sha256');
  const write = (row: unknown) => digest.update(JSON.stringify(row, (_key, value: unknown) =>
    typeof value === 'bigint' ? ['integer', value.toString()] : value instanceof Uint8Array ? ['blob', Buffer.from(value).toString('base64')] : value) + '\n');
  for (const row of db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').iterate()) write(row);
  for (const table of [...names].sort()) {
    const columns = fields(db, table).map(quote);
    const order = columns.flatMap(col => [`typeof(${col})`, `${col} COLLATE BINARY`]).join(',');
    const st = db.prepare(`SELECT ${columns.join(',')} FROM ${quote(table)} ORDER BY ${order}`);
    st.setReadBigInts(true);
    for (const row of st.iterate()) write(row);
  }
  return digest.digest('hex');
}

function artifactRows(db: DatabaseSync) {
  const statement = db.prepare("SELECT id, project_id, size_bytes, content_hash FROM artifacts WHERE status='ready'");
  statement.setReadBigInts(true);
  return statement.iterate();
}

async function checkArtifact(root: Root, row: Row, files?: Map<string, BigIntStats>) {
  const location = deriveArtifactFinalRelativePath({ projectId: String(row.project_id), artifactId: String(row.id) });
  let stat: BigIntStats | undefined;
  if (files) stat = files.get(location);
  else {
    const segments = location.split('/');
    let current = root.path;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      const parent = await info(current);
      if (!parent?.isDirectory() || parent.dev !== root.stat.dev) {
        fail('migration_artifact_integrity', '就绪制品缺少安全可读的目标目录。');
      }
    }
    stat = await info(join(root.path, location));
  }
  if (!stat?.isFile() || stat.nlink !== 1n || stat.dev !== root.stat.dev || stat.size !== row.size_bytes
    || await fileHash(join(root.path, location), stat) !== row.content_hash) {
    fail('migration_artifact_integrity', '就绪制品缺失或正文与库中的大小/摘要不符。');
  }
}

function restoreIdentity(path: string, stat: BigIntStats) {
  return sha(JSON.stringify([path, Number(stat.dev), Number(stat.ino)]));
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const row = value as Row;
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + stableJson(row[key])).join(',') + '}';
}

function restoreLifecycle(value: Row, targetIdentity: string) {
  const { operationId, backupId, manifestDigest, reportDigest, nonce, files } = value;
  const summary = { operationId, targetIdentity, backupId, manifestDigest, reportDigest };
  return {
    lifecycleIntent: validateDataLifecycleIntent({ schemaVersion: 1, operationId, kind: 'restore', targetId: targetIdentity,
      intentDigest: sha(stableJson({ ...summary, nonce, files })) }),
    lifecycleStep: validateDataLifecycleStep({ schemaVersion: 1, operationId, step: 'published', status: 'completed' }),
    lifecycleResult: validateDataLifecycleResult({ schemaVersion: 1, operationId, status: 'completed', resultDigest: sha(stableJson(summary)) }),
  };
}

async function metadata(root: Root, files: Map<string, BigIntStats>, replica = root, final = root.path) {
  const expected = new Map<string, string>();
  const sources = await records(root, files, registry, 1048576n);
  if (sources !== undefined) {
    const value = object(sources);
    if ((files.get(registry)!.mode & 0o077n) !== 0n || value.schemaVersion !== 1 || !Array.isArray(value.entries)
      || Object.keys(value).sort().join() !== 'entries,schemaVersion') {
      return fail('migration_metadata_invalid', '项目资源来源注册格式无效。');
    }
    const seen = new Set<string>();
    for (const entry of value.entries.map(object)) {
      const key = `${entry.projectId}:${entry.sourceId}`;
      if (Object.keys(entry).sort().join() !== 'path,projectId,revision,sourceId' || !uuid.test(String(entry.projectId))
        || !uuid.test(String(entry.sourceId)) || !Number.isSafeInteger(entry.revision) || Number(entry.revision) < 1
        || (entry.path !== null && (typeof entry.path !== 'string' || !isAbsolute(entry.path) || entry.path.includes('\0')))
        || seen.has(key)) fail('migration_metadata_invalid', '项目资源来源注册条目无效。');
      seen.add(key);
      if (typeof entry.path !== 'string' || !await pointsInto(root.path, entry.path)) continue;
      const rel = entry.path.slice(root.path.length + 1);
      if (!inside(root.path, entry.path) || !files.has(rel) || volatile(rel) || await realpath(entry.path) !== entry.path) {
        fail('migration_resource_source', '源目录内的资源清单已缺失或不是规范路径，请先修复注册。');
      }
      entry.path = join(final, rel);
    }
    expected.set(registry, JSON.stringify(value));
  }
  const journal = await records(root, files, restoreJournal, 16_777_216n);
  if (journal !== undefined) {
    const value = object(journal);
    if (value.schemaVersion !== 1 || value.step !== 'published' || value.activated !== true
      || value.targetIdentity !== restoreIdentity(root.path, root.stat) || !hashPattern.test(String(value.manifestDigest))
      || !hashPattern.test(String(value.reportDigest)) || !Array.isArray(value.files)
      || ![value.operationId, value.backupId, value.nonce].every(id => typeof id === 'string' && restoreId.test(id))
      || (value.stagingRelativePath !== null && (typeof value.stagingRelativePath !== 'string'
        || !/^restore-staging\/[A-Za-z0-9._:-]+$/.test(value.stagingRelativePath)))) {
      return fail('migration_restore_pending', '恢复日志未完成或身份不可验证，请先在源 Host 处理恢复状态。');
    }
    const entries = new Set<string>();
    for (const entry of value.files.map(object)) {
      if (typeof entry.logicalPath !== 'string' || !(entry.logicalPath === dbFile
        || /^artifacts\/[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(entry.logicalPath))
        || entries.has(entry.logicalPath) || !hashPattern.test(String(entry.sha256))
        || !Number.isSafeInteger(entry.sizeBytes) || Number(entry.sizeBytes) < 0) {
        return fail('migration_restore_pending', '恢复日志文件清单不合法，请先核对原恢复记录。');
      }
      entries.add(entry.logicalPath);
    }
    if (!entries.has(dbFile)) fail('migration_restore_pending', '恢复日志缺少数据库记录。');
    const targetIdentity = restoreIdentity(final, replica.stat);
    let lifecycle;
    if (['lifecycleIntent', 'lifecycleStep', 'lifecycleResult'].some(key => key in value)) {
      const original = restoreLifecycle(value, String(value.targetIdentity));
      for (const [key, record] of Object.entries(original)) {
        if (!(key in value) || stableJson(value[key]) !== stableJson(record)) {
          fail('migration_restore_pending', '恢复日志的身份衍生记录不一致，请先核对原恢复记录。');
        }
      }
      lifecycle = restoreLifecycle(value, targetIdentity);
    }
    expected.set(restoreJournal, JSON.stringify({ ...value, targetIdentity, ...lifecycle }));
  }
  return expected;
}

async function compareFiles(from: Root, left: Awaited<ReturnType<typeof tree>>, to: Root, right: Awaited<ReturnType<typeof tree>>, afterStart: boolean) {
  const source = left.files, target = right.files;
  const ignore = (name: string) => name === registry || name === restoreJournal || (afterStart &&
    (name.startsWith('logs/debug/') || name.startsWith('logs/batches/')));
  for (const name of new Set([...left.links.keys(), ...right.links.keys()])) {
    if (left.links.get(name) !== right.links.get(name)) fail('migration_link_mismatch', '副本的相对依赖链接与源不一致。');
  }
  for (const name of new Set([...source.keys(), ...target.keys()])) {
    if (ignore(name)) continue;
    const a = source.get(name), b = target.get(name);
    if (!a || !b || a.size !== b.size || (a.mode & 0o100n) !== (b.mode & 0o100n)
      || await fileHash(join(from.path, name), a) !== await fileHash(join(to.path, name), b)) {
      fail('migration_file_mismatch', '副本与源的持久文件清单、内容或执行权限不一致，请重新复制。');
    }
  }
}

async function matchDatabases(from: Root, to: Root, files: Map<string, BigIntStats>, scratch: string) {
  const digest = await withSnapshot(from, scratch, async db => {
    const names = checkDatabase(db);
    await checkGit(from, db, names);
    return databaseDigest(db, names);
  });
  await withSnapshot(to, scratch, async db => {
    if (databaseDigest(db, checkDatabase(db)) !== digest) {
      fail('migration_database_mismatch', '副本与源的 SQLite 业务数据不一致；请检查 WAL、停写状态或 Host 版本。');
    }
    for (const row of artifactRows(db)) await checkArtifact(to, row, files);
  });
  return digest;
}

/** Read-only with respect to the source. A live preview may fail if SQLite changes during sampling. */
export async function inspectCompatibility(source: string): Promise<void> {
  const root = await directory(source);
  const { files } = await tree(root);
  await metadata(root, files);
  await isolated([root.path], scratch => withSnapshot(root, scratch, async db => checkGit(root, db, checkDatabase(db))));
}

/** The caller holds the stopped source's writer lock and exclusively owns staging until rename. */
export async function prepareReplica(source: string, staging: string, target: string): Promise<void> {
  const from = await directory(source), stage = await directory(staging);
  const requested = absolute(target);
  const parent = await realpath(dirname(requested));
  const final = join(parent, basename(requested));
  distinct(from, stage);
  if (inside(from.path, final) || inside(final, from.path) || inside(stage.path, final) || inside(final, stage.path)
    || await info(final) || (await lstat(parent, { bigint: true })).dev !== stage.stat.dev
    || stage.stat.uid !== BigInt(process.getuid?.() ?? -1) || (stage.stat.mode & 0o022n) !== 0n) {
    fail('migration_stage_invalid', 'staging 必须独立、由当前用户独占写入，且与尚不存在的目标同卷。');
  }
  const fromTree = await tree(from), stageTree = await tree(stage, true);
  const left = fromTree.files, right = stageTree.files;
  const rewrites = await metadata(from, left, stage, final);
  const original = await metadata(from, left);
  for (const name of [registry, restoreJournal]) {
    if (left.has(name) !== right.has(name) || (left.has(name) && await fileHash(join(from.path, name), left.get(name)!)
      !== await fileHash(join(stage.path, name), right.get(name)!))) {
      fail('migration_metadata_mismatch', '复制后的持久元数据不一致。');
    }
  }
  await compareFiles(from, fromTree, stage, stageTree, false);
  const expectedDb = await isolated([from.path, stage.path, final], scratch => matchDatabases(from, stage, right, scratch));

  const path = join(stage.path, dbFile);
  // A copied SHM is an ephemeral index. Drop it only in staging, not the WAL.
  await rm(path + '-shm', { force: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint?.busy !== 0 || checkpoint.log !== checkpoint.checkpointed
      || db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
      fail('migration_checkpoint_failed', 'staging SQLite 无法安全合并 WAL，请重新复制。');
    }
    if (databaseDigest(db, checkDatabase(db)) !== expectedDb) fail('migration_checkpoint_failed', '合并 WAL 后的业务数据与源库不一致。');
  } finally { db.close(); }
  if (await info(path + '-wal') || await info(path + '-shm') || await info(path + '-journal')) {
    fail('migration_checkpoint_failed', 'staging 仍有 SQLite 旁文件，拒绝发布。');
  }
  for (const [name, next] of rewrites) {
    if (next === original.get(name)) continue;
    const temp = join(stage.path, '.migration-compat-' + randomUUID());
    try {
      await writeFile(temp, next, { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, join(stage.path, name));
    } finally { await rm(temp, { force: true }); }
  }
  for (const name of [...instanceFiles, retentionCache]) await rm(join(stage.path, name), { force: true });
  const host = join(stage.path, 'host');
  for (const changed of [path, host, stage.path]) {
    if (!await info(changed)) continue;
    const fd = await open(changed, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (changed === host) await fd.chmod(HOST_DIR_MODE);
      await fd.sync();
    } finally { await fd.close(); }
  }
}

/** Compare the frozen source to the published replica, before business writes are enabled. */
export async function verifyReplica(source: string, target: string): Promise<void> {
  const from = await directory(source), to = await directory(target);
  distinct(from, to);
  const left = await tree(from), right = await tree(to, true);
  const expected = await metadata(from, left.files, to, to.path);
  const actual = await metadata(to, right.files);
  for (const name of [registry, restoreJournal]) {
    if (actual.get(name) !== expected.get(name)) fail('migration_metadata_mismatch', '目标路径注册或恢复身份不匹配。');
  }
  const afterStart = await checkHostIdentity(to);
  await compareFiles(from, left, to, right, afterStart);
  await isolated([from.path, to.path], scratch => matchDatabases(from, to, right.files, scratch));
}

async function checkHostIdentity(to: Root) {
  const afterStart = await info(join(to.path, DISCOVERY_RELATIVE_PATH)) !== undefined;
  if (afterStart) {
    const store = createHostFileStore({ canonicalRoot: to.path });
    store.readTrustedDiscovery();
    store.readTrustedAuthToken();
  } else if (await info(join(to.path, AUTH_TOKEN_RELATIVE_PATH))) {
    fail('migration_host_identity', '目标有未配对的 Host 凭据，拒绝确认迁移。');
  }
  return afterStart;
}

/** Cleanup verification after business writes resume; SQLite remains the source of durable facts. */
export async function verifyLiveReplica(source: string, target: string): Promise<void> {
  const from = await directory(source), to = await directory(target);
  distinct(from, to);
  await checkHostIdentity(to);
  await isolated([from.path, to.path], scratch => withSnapshot(from, scratch, async original => {
    const sourceTables = checkDatabase(original);
    await withSnapshot(to, scratch, async live => {
      const liveTables = checkDatabase(live);
      const project = live.prepare('SELECT 1 FROM projects WHERE id=?');
      for (const row of original.prepare('SELECT id FROM projects').iterate()) {
        if (!project.get(String(row.id))) fail('migration_live_project_missing', '目标无法查询到原项目，保留源目录。');
      }
      if (sourceTables.has('runs')) {
        if (!liveTables.has('runs')) fail('migration_live_run_missing', '目标缺少原 Run 所需的库结构，保留源目录。');
        const run = live.prepare('SELECT 1 FROM runs WHERE project_id=? AND id=?');
        for (const row of original.prepare('SELECT project_id, id FROM runs').iterate()) {
          if (!run.get(String(row.project_id), String(row.id))) fail('migration_live_run_missing', '目标无法查询到原 Run，保留源目录。');
        }
      }
      const artifact = live.prepare("SELECT size_bytes, content_hash FROM artifacts WHERE project_id=? AND id=? AND status='ready'");
      artifact.setReadBigInts(true);
      for (const row of artifactRows(original)) {
        const found = artifact.get(String(row.project_id), String(row.id));
        if (!found || found.content_hash !== row.content_hash || found.size_bytes !== row.size_bytes) {
          fail('migration_live_artifact_missing', '目标缺少原就绪制品或其事实已改变，保留源目录。');
        }
      }
      for (const row of artifactRows(live)) await checkArtifact(to, row);
    });
  }));
}
