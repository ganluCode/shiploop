import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SqliteStorageSession } from './session.js';
import type { MaintenanceLease, MaintenanceWriteGate } from '../../ports/data-maintenance.js';
import type { DiskUsageObserver } from '../../ports/retention-evaluation.js';
import type { RetentionPolicyV2 } from '../../ports/settings-schema.js';
import type {
  RetentionCleanupCandidate, RetentionCleanupSnapshot, RetentionCleanupStore, RetentionObjectIdentity,
  RetentionReference,
  RetentionCleanupRunResult,
} from '../../ports/evidence-retention.js';
import { RETENTION_CLEANUP_OPERATION, RETENTION_CLEANUP_SCHEMA_VERSION } from '../../ports/evidence-retention.js';
import { deriveArtifactFinalRelativePath } from '../../ports/artifact-files.js';
import { StorageError } from '../../ports/errors.js';
import { randomUUID } from 'node:crypto';

const OPERATION = 'retention.cleanup';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX = /^[0-9a-f]{64}$/;
const MAX_SCAN_ROWS = 10_000;
const LARGE_CATALOG_CANDIDATES = 256;
const MAX_REFERENCE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_REFERENCE_ROW_BYTES = 1024 * 1024;
const MAX_BACKUP_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_COMPRESSION_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
type Row = Record<string, unknown>;
type ReferenceCheckpoint = { stamp: string; table: number; cursor: string | null; bodyCursor: string | null; done: boolean; refs: RetentionReference[] };

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stable(object[key])}`).join(',')}}`;
}
function digest(value: unknown): string { return createHash('sha256').update(stable(value)).digest('hex'); }
function validId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new StorageError('validation', OPERATION, `${field} 非法`);
  return value;
}
function tableExists(session: SqliteStorageSession, name: string): boolean {
  return session.database.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}
function columns(session: SqliteStorageSession, table: string): string[] {
  return (session.database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name);
}
function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}
function collectArtifactIds(value: unknown, known: ReadonlySet<string>, output: Set<string>): boolean {
  // References appear as typed ids, scalar refs and arrays. A conservative
  // exact-id match also protects future JSON shapes without guessing keys.
  if (typeof value === 'string') { if (known.has(value)) output.add(value); return true; }
  if (Array.isArray(value)) return value.reduce((ok, item) => collectArtifactIds(item, known, output) && ok, true);
  if (value === null || typeof value !== 'object') return value === undefined;
  let valid = true;
  for (const [key, child] of Object.entries(value as Row)) {
    if ((key === 'artifactId' || key === 'artifact_id' || key.endsWith('_artifact_id')) && typeof child === 'string' && known.has(child)) output.add(child);
    else if (key.endsWith('Ref') || key.endsWith('_ref')) {
      if (typeof child === 'string' && known.has(child)) output.add(child);
      else if (child !== null && child !== undefined && typeof child !== 'string') valid = collectArtifactIds(child, known, output) && valid;
    } else valid = collectArtifactIds(child, known, output) && valid;
  }
  return valid;
}
function sourceKind(table: string): RetentionReference['sourceKind'] {
  const lower = table.toLowerCase();
  if (lower.includes('verification') || lower.includes('check')) return 'verification-output';
  if (lower.includes('recording') || lower.includes('session')) return 'recorder';
  if (lower.includes('attempt') || lower.includes('run')) return 'execution-input';
  if (lower.includes('document')) return 'document-version';
  if (lower.includes('git') || lower.includes('delivery')) return 'delivery-input';
  if (lower.includes('operation')) return 'operation';
  return 'unknown';
}
function safeObjectPath(root: string, relativePath: string): string {
  const absolute = resolve(root, ...relativePath.split('/'));
  if (absolute !== root && !absolute.startsWith(root + sep)) throw new StorageError('ownership', OPERATION, '受管文件越出数据根');
  let current = root;
  for (const part of ['', ...relative(root, absolute).split(sep)]) {
    if (part) current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new StorageError('ownership', OPERATION, 'symlink_rejected');
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') break;
      throw error;
    }
  }
  return absolute;
}

export interface SqliteRetentionCleanupStoreOptions {
  readonly session: SqliteStorageSession;
  readonly dataRoot: string;
  readonly backupRoot?: string;
  readonly maintenanceGate: MaintenanceWriteGate;
  readonly owner?: string;
  readonly hostInstanceId?: string;
  readonly nowUtcMs?: () => number;
  readonly disk?: DiskUsageObserver;
}

export function createSqliteRetentionCleanupStore(options: SqliteRetentionCleanupStoreOptions): RetentionCleanupStore {
  if (!isAbsolute(options.dataRoot) || options.dataRoot.includes('\0')) throw new TypeError('dataRoot 必须是绝对路径');
  const dataRoot = resolve(options.dataRoot);
  if (!existsSync(dataRoot)) throw new StorageError('not_found', OPERATION, '受管数据根不存在');
  const backupRoot = resolve(options.backupRoot ?? join(dataRoot, 'backups'));
  const owner = validId(options.owner ?? 'retention-cleanup', 'owner');
  const hostInstanceId = validId(options.hostInstanceId ?? 'core', 'hostInstanceId');
  let lease: MaintenanceLease | undefined;
  let activeOperationId: string | undefined;
  let activePolicy: RetentionPolicyV2 = {};
  let activeSnapshotAt: number | undefined;
  const removedRows: Row[] = [];
  const removedBackups: RetentionObjectIdentity[] = [];
  const removedLogs: RetentionObjectIdentity[] = [];
  const removedOrphans: RetentionObjectIdentity[] = [];

  function readProgressLog(name: string, policy: RetentionPolicyV2, at: number): RetentionObjectIdentity | undefined {
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.log\.[12](\.gz)?$/.exec(name);
    if (!match) return undefined;
    const batch = options.session.database.prepare(`SELECT revision,updated_at FROM execution_batches
      WHERE id=? AND status IN ('succeeded','failed','cancelled')`).get(match[1]) as
      { revision: number; updated_at: number } | undefined;
    if (!batch) return undefined;
    const fileRelativePath = `logs/batches/${name}`;
    const file = safeObjectPath(dataRoot, fileRelativePath);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    if (match[2] && (policy.progressLogRetentionDays === undefined || existsSync(file.slice(0, -3)))) return undefined;
    const object: RetentionObjectIdentity = { kind: 'progress-log', id: name, revision: batch.revision, fileRelativePath,
      createdAtUtcMs: Math.floor(stat.mtimeMs), updatedAtUtcMs: Math.max(batch.updated_at, Math.floor(stat.mtimeMs)), bytes: stat.size,
      fileIdentity: { dev: stat.dev, ino: stat.ino, sizeBytes: stat.size, mtimeMs: stat.mtimeMs } };
    if (policy.progressLogRetentionDays !== undefined && object.updatedAtUtcMs <= at - policy.progressLogRetentionDays * DAY_MS) return object;
    if (!match[2] && policy.progressLogCompressionDays !== undefined && stat.size > 0 && stat.size <= MAX_COMPRESSION_BYTES) {
      return { ...object, metadata: { action: 'compress', reclaimableBytes: 0 } };
    }
    return policy.progressLogRetentionDays === undefined ? undefined : object;
  }

  function compressProgressLog(object: RetentionObjectIdentity): number {
    const file = safeObjectPath(dataRoot, object.fileRelativePath!);
    const archive = `${file}.gz`;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let packed: Buffer;
    try {
      const stat = fstatSync(fd);
      const identity = object.fileIdentity!;
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== identity.dev || stat.ino !== identity.ino
        || stat.size !== identity.sizeBytes || stat.mtimeMs !== identity.mtimeMs || stat.size > MAX_COMPRESSION_BYTES) {
        throw new Error('progress_log_identity_changed');
      }
      const body = readFileSync(fd);
      if (body.length !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error('progress_log_identity_changed');
      packed = gzipSync(body);
    } finally { closeSync(fd); }
    if (packed.length >= object.bytes) return 0;
    const temp = `${archive}.${randomUUID()}.tmp`;
    const output = openSync(temp, 'wx', 0o600);
    try {
      try { writeFileSync(output, packed); fsyncSync(output); } finally { closeSync(output); }
      utimesSync(temp, object.createdAtUtcMs / 1000, object.createdAtUtcMs / 1000);
      try { linkSync(temp, archive); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = lstatSync(archive);
        if (!existing.isFile() || existing.size !== packed.length || !readFileSync(archive).equals(packed)) throw new Error('progress_log_archive_conflict');
      }
      const directory = openSync(safeObjectPath(dataRoot, 'logs/batches'), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { fsyncSync(directory); } finally { closeSync(directory); }
      const current = lstatSync(file);
      if (current.dev !== object.fileIdentity!.dev || current.ino !== object.fileIdentity!.ino
        || current.size !== object.bytes || current.mtimeMs !== object.fileIdentity!.mtimeMs) throw new Error('progress_log_identity_changed');
      unlinkSync(file);
      return object.bytes - packed.length;
    } finally { unlinkSync(temp); }
  }

  function readOrphans(policy: RetentionPolicyV2, at: number) {
    const objects: RetentionObjectIdentity[] = [];
    if (policy.orphanArtifactRetentionDays === undefined) return { objects, partial: false };
    const cutoff = at - policy.orphanArtifactRetentionDays * DAY_MS;
    const project = options.session.database.prepare('SELECT id FROM projects WHERE id=?');
    const artifact = options.session.database.prepare('SELECT id FROM artifacts WHERE id=?');
    let remaining = MAX_SCAN_ROWS;
    function* directories(path: string) {
      let dir;
      try { dir = opendirSync(safeObjectPath(dataRoot, path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (--remaining < 0) return;
          if (entry.isDirectory() && ID.test(entry.name)) yield entry.name;
        }
      } finally { dir.closeSync(); }
    }
    for (const projectId of directories('projects')) {
      if (!project.get(projectId)) continue;
      for (const id of directories(`projects/${projectId}/artifacts`)) {
        if (artifact.get(id) || removedOrphans.some(item => item.id === id)) continue;
        const fileRelativePath = deriveArtifactFinalRelativePath({ projectId, artifactId: id });
        const stat = lstatSync(safeObjectPath(dataRoot, fileRelativePath), { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.nlink !== 1 || stat.mtimeMs > cutoff) continue;
        objects.push({ kind: 'artifact', id, projectId, revision: 1, createdAtUtcMs: Math.floor(stat.mtimeMs),
          updatedAtUtcMs: Math.floor(stat.mtimeMs), bytes: stat.size, fileRelativePath,
          fileIdentity: { dev: stat.dev, ino: stat.ino, sizeBytes: stat.size, mtimeMs: stat.mtimeMs }, metadata: { orphan: true } });
        if (objects.length + removedOrphans.length >= LARGE_CATALOG_CANDIDATES) { remaining = -1; break; }
      }
      if (remaining < 0) break;
    }
    const counts = new Map<string, number>();
    for (const object of objects) counts.set(object.id, (counts.get(object.id) ?? 0) + 1);
    return { objects: objects.filter(object => counts.get(object.id) === 1), partial: remaining < 0 };
  }

  function readBackupManifest(directory: string, backupId: string) {
    const manifestPath = safeObjectPath(dataRoot, relative(dataRoot, join(directory, 'manifest.json')));
    const stat = lstatSync(manifestPath);
    if (!stat.isFile() || stat.size > MAX_BACKUP_MANIFEST_BYTES) throw new Error('backup_manifest_unreadable');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Row;
    const createdAt = Date.parse(String(manifest.createdAtUtc));
    if (manifest.backupId !== backupId || !Number.isFinite(createdAt) || !Array.isArray(manifest.files)) {
      throw new Error('backup_manifest_invalid');
    }
    let bytes = 0;
    for (const entry of manifest.files as Row[]) {
      const size = entry?.sizeBytes;
      if (typeof size !== 'number' || size < 0 || !Number.isSafeInteger(size) || !Number.isSafeInteger(bytes + size)) {
        throw new Error('backup_manifest_invalid');
      }
      bytes += size;
    }
    return { manifest, createdAt, bytes };
  }

  function artifactRows(): Row[] {
    return tableExists(options.session, 'artifacts')
      ? options.session.database.prepare('SELECT * FROM artifacts ORDER BY project_id, id LIMIT ?').all(MAX_SCAN_ROWS + 1) as Row[] : [];
  }
  const checkpointPath = join(dataRoot, '.retention-reference-checkpoint.json');
  let checkpoint: ReferenceCheckpoint | undefined;
  let latestTargets = new Set<string>();
  function sourceStamp(known: ReadonlySet<string>): string {
    const files = [options.session.path, `${options.session.path}-wal`].map(path => {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) : null;
    });
    return digest({ version: 2, files, targets: [...known].sort() });
  }
  function readCheckpoint(stamp: string): ReferenceCheckpoint {
    if (checkpoint?.stamp === stamp) return checkpoint;
    try {
      const info = lstatSync(checkpointPath);
      if (info.isFile() && info.size <= MAX_REFERENCE_BODY_BYTES) {
        const value = JSON.parse(readFileSync(checkpointPath, 'utf8')) as ReferenceCheckpoint;
        if (value.stamp === stamp && Number.isSafeInteger(value.table) && value.table >= 0
          && (value.cursor === null || /^-?\d{1,19}$/.test(value.cursor))
          && (value.bodyCursor === null || ID.test(value.bodyCursor)) && typeof value.done === 'boolean'
          && Array.isArray(value.refs) && value.refs.length <= MAX_SCAN_ROWS) return value;
      }
    } catch { /* Missing or obsolete checkpoints are rebuilt. */ }
    return { stamp, table: 0, cursor: null, bodyCursor: null, done: false, refs: [] };
  }
  function saveCheckpoint(value: ReferenceCheckpoint): void {
    checkpoint = value;
    const temp = `${checkpointPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      renameSync(temp, checkpointPath);
    } catch {
      try { unlinkSync(temp); } catch { /* Cache persistence is optional. */ }
    }
  }
  function readSnapshotSync(policy: RetentionPolicyV2, at: number): RetentionCleanupSnapshot {
    const initial = artifactRows();
    const candidateScopePartial = initial.length + removedRows.length > MAX_SCAN_ROWS;
    const rows = !candidateScopePartial ? initial : policy.evidenceRetentionDays === undefined ? []
      : options.session.database.prepare(`SELECT * FROM artifacts WHERE status='ready' AND updated_at<=?
        ORDER BY updated_at,id LIMIT ?`).all(at - policy.evidenceRetentionDays * 86_400_000,
          Math.max(0, LARGE_CATALOG_CANDIDATES - removedRows.length)) as Row[];
    const unknownReasons: string[] = [];
    let orphans: ReturnType<typeof readOrphans> = { objects: [], partial: false };
    try { orphans = readOrphans(policy, at); } catch { unknownReasons.push('orphan_catalog_unavailable'); }
    const known = new Set([...rows, ...removedRows].map(row => String(row.id)).concat([...orphans.objects, ...removedOrphans].map(item => item.id)));
    latestTargets = known;
    const stamp = sourceStamp(known);
    const scan = readCheckpoint(stamp);
    const indexed = new Map(scan.refs.map(ref => [`${ref.objectId}:${ref.sourceKind}:${ref.reason}`, ref]));
    let remainingRows = MAX_SCAN_ROWS;
    let remainingReferenceBytes = MAX_REFERENCE_BODY_BYTES;
    const refColumns = new Set(['input_ref', 'code_ref', 'diagnostic_ref', 'result_ref', 'content_ref', 'manifest_ref', 'output_artifact_id', 'candidate_artifact_id', 'native_ref', 'checkpoint_ref']);
    const isJsonColumn = (column: string) => /_(json|refs|snapshot)$/.test(column);
    const isReferenceColumn = (column: string) => isJsonColumn(column)
      || column.endsWith('_ref') || column.endsWith('_artifact_id') || column === 'artifact_id' || refColumns.has(column);
    const tables = options.session.database.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; sql: string }>;
    let tableIndex = scan.table;
    let cursor = scan.cursor;
    let bodyCursor = scan.bodyCursor;
    scanReferences: for (; !scan.done && tableIndex < tables.length; tableIndex += 1, cursor = null) {
      const { name: table, sql } = tables[tableIndex]!;
      // Cleanup identities are a deletion journal, not business references.
      if (['artifacts', 'schema_migrations', 'retention_operations', 'retention_operation_items'].includes(table)) continue;
      const tableColumns = columns(options.session, table);
      const referenceColumns = tableColumns.filter(isReferenceColumn);
      if (referenceColumns.length === 0 && !table.includes('operation')) continue;
      const projection = [...new Set([...referenceColumns, ...tableColumns.filter(column => column === 'id' || column === 'status')])];
      const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
      const rowId = ['_rowid_', 'rowid', 'oid'].find(name => !tableColumns.some(column => column.toLowerCase() === name));
      if (!rowId || /\bWITHOUT\s+ROWID\b/i.test(sql)) { unknownReasons.push(`reference_cursor_unavailable:${table}`); break; }
      const rowBytes = referenceColumns.map(column => `COALESCE(length(CAST(${quote(column)} AS BLOB)),0)`).join('+') || '0';
      const boundedProjection = projection.map(column => `CASE WHEN (${rowBytes})<=${MAX_REFERENCE_ROW_BYTES}
        THEN ${quote(column)} END AS ${quote(column)}`);
      const statement = options.session.database.prepare(`SELECT CAST(${rowId} AS TEXT) AS retention_cursor, (${rowBytes}) AS reference_byte_count
        ${boundedProjection.length === 0 ? '' : `,${boundedProjection.join(',')}`} FROM ${quote(table)}
        ${cursor === null ? '' : `WHERE ${rowId}>CAST(? AS INTEGER)`} ORDER BY ${rowId} LIMIT ?`);
      for (const row of statement.iterate(...(cursor === null ? [remainingRows + 1] : [cursor, remainingRows + 1])) as Iterable<Row>) {
        if (remainingRows-- === 0) { unknownReasons.push('reference_scan_limit'); break scanReferences; }
        const referenceBytes = Number(row.reference_byte_count);
        if (referenceBytes > MAX_REFERENCE_ROW_BYTES || referenceBytes > remainingReferenceBytes) {
          unknownReasons.push('reference_scan_byte_limit');
          break scanReferences;
        }
        remainingReferenceBytes -= referenceBytes;
        cursor = String(row.retention_cursor);
        const found = new Set<string>();
        for (const column of referenceColumns) {
          const value = row[column];
          if (typeof value === 'string' && isJsonColumn(column)) {
            const parsed = parseJson(value);
            if (parsed === undefined) { unknownReasons.push(`invalid_reference_json:${table}.${column}`); continue; }
            collectArtifactIds(parsed, known, found);
          } else if (typeof value === 'string' && known.has(value)) found.add(value);
        }
        for (const artifactId of found) {
          const kind = sourceKind(table);
          const key = `${artifactId}:${kind}:${table}_reference`;
          if (!indexed.has(key)) indexed.set(key, { sourceKind: kind, sourceId: String(row.id ?? table), objectKind: 'artifact', objectId: artifactId, reason: `${table}_reference` });
        }
        if (indexed.size > MAX_SCAN_ROWS) { unknownReasons.push('reference_index_limit'); break scanReferences; }
        if (table.includes('operation') && typeof row.status === 'string' && !['completed', 'succeeded', 'failed', 'cancelled', 'rejected'].includes(row.status)) {
          unknownReasons.push(`pending_operation:${table}:${String(row.id ?? 'unknown')}`);
        }
      }
    }
    let remainingBodyBytes = MAX_REFERENCE_BODY_BYTES;
    const bodyRows = !scan.done && known.size !== 0 && unknownReasons.length === 0
      ? options.session.database.prepare(`SELECT id,project_id,size_bytes,content_hash FROM artifacts
        WHERE id>? AND status='ready' AND instr(media_type,'json')>0 ORDER BY id LIMIT ?`).iterate(bodyCursor ?? '', MAX_SCAN_ROWS + 1) as Iterable<Row>
      : [];
    let bodyCount = 0;
    for (const row of bodyRows) {
      if (++bodyCount > MAX_SCAN_ROWS) { unknownReasons.push('reference_body_scan_limit'); break; }
      const size = Number(row.size_bytes);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REFERENCE_BODY_BYTES) {
        unknownReasons.push('reference_body_too_large'); break;
      }
      if (size > remainingBodyBytes) {
        unknownReasons.push('reference_body_scan_limit'); break;
      }
      remainingBodyBytes -= size;
      try {
        const path = safeObjectPath(dataRoot, deriveArtifactFinalRelativePath({ projectId: String(row.project_id), artifactId: String(row.id) }));
        // Check ancestors as well as the final file before reading evidence.
        let current = dataRoot;
        for (const part of relative(dataRoot, path).split(sep)) {
          current = join(current, part);
          if (lstatSync(current).isSymbolicLink()) throw new Error('reference_symlink');
        }
        if (!lstatSync(path).isFile() || lstatSync(path).size !== size) throw new Error('reference_body_changed');
        const body = readFileSync(path);
        if (body.length !== size || createHash('sha256').update(body).digest('hex') !== row.content_hash) throw new Error('reference_body_changed');
        const found = new Set<string>();
        collectArtifactIds(JSON.parse(body.toString('utf8')), known, found);
        for (const artifactId of found) {
          const key = `${artifactId}:artifact:artifact_body_reference`;
          if (!indexed.has(key)) indexed.set(key, { sourceKind: 'artifact', sourceId: String(row.id),
            objectKind: 'artifact', objectId: artifactId, reason: 'artifact_body_reference' });
        }
        if (indexed.size > MAX_SCAN_ROWS) { unknownReasons.push('reference_index_limit'); break; }
        bodyCursor = String(row.id);
      } catch { unknownReasons.push('reference_body_unavailable'); break; }
    }
    const transientScanReasons = ['reference_scan_limit', 'reference_scan_byte_limit', 'reference_body_scan_limit'];
    if (sourceStamp(known) !== stamp) unknownReasons.push('reference_source_changed');
    const refs = [...indexed.values()];
    const done = unknownReasons.length === 0;
    if (!scan.done && unknownReasons.every(reason => transientScanReasons.includes(reason))
      && (done || scan.table !== tableIndex || scan.cursor !== cursor || scan.bodyCursor !== bodyCursor)) {
      const next = { stamp, table: tableIndex, cursor, bodyCursor, done, refs };
      if (done && scan.table === 0 && scan.cursor === null && scan.bodyCursor === null) checkpoint = next;
      else saveCheckpoint(next);
    }
    const objects: RetentionObjectIdentity[] = rows.map(row => {
      const projectId = validId(row.project_id, 'artifact.project_id');
      const artifactId = validId(row.id, 'artifact.id');
      const fileRelativePath = deriveArtifactFinalRelativePath({ projectId, artifactId });
      let fileIdentity: RetentionObjectIdentity['fileIdentity'];
      try {
        const stat = lstatSync(safeObjectPath(dataRoot, fileRelativePath));
        if (stat.isFile() && stat.nlink === 1 && stat.size === row.size_bytes) {
          fileIdentity = { dev: stat.dev, ino: stat.ino, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
        }
      } catch { /* missing/invalid bodies become an explicit unknown below */ }
      return {
        kind: 'artifact', id: artifactId, projectId, revision: Number(row.revision), createdAtUtcMs: Number(row.created_at), updatedAtUtcMs: Number(row.updated_at),
        bytes: row.size_bytes === null ? 0 : Number(row.size_bytes), fileRelativePath, ...(fileIdentity === undefined ? {} : { fileIdentity }),
        digest: row.content_hash === null ? undefined : String(row.content_hash), metadata: { status: row.status, kind: row.kind, version: row.version, fileIdentityRequired: true },
      };
    });


    const backups: RetentionObjectIdentity[] = [];
    if (existsSync(backupRoot)) {
      try {
        const directory = opendirSync(safeObjectPath(dataRoot, relative(dataRoot, backupRoot)));
        try {
          let scanned = 0;
          for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
            if (++scanned > MAX_SCAN_ROWS) { unknownReasons.push('backup_catalog_scan_limit'); break; }
            if (!entry.isDirectory() || !ID.test(entry.name) || entry.name === 'operations') continue;
            const path = join(backupRoot, entry.name);
            try {
              const { manifest, createdAt, bytes } = readBackupManifest(path, entry.name);
              backups.push({ kind: 'backup', id: entry.name, revision: 1, createdAtUtcMs: createdAt, updatedAtUtcMs: createdAt,
                bytes, fileRelativePath: relative(dataRoot, path), digest: digest(manifest) });
            } catch { unknownReasons.push('backup_manifest_unreadable'); }
          }
        } finally { directory.closeSync(); }
      } catch { unknownReasons.push('backup_catalog_unavailable'); }
    }
    const logs: RetentionObjectIdentity[] = [];
    if (policy.progressLogRetentionDays !== undefined || policy.progressLogCompressionDays !== undefined) {
      try {
        const directory = opendirSync(safeObjectPath(dataRoot, 'logs/batches'));
        try {
          let scanned = 0;
          for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
            if (++scanned > MAX_SCAN_ROWS) { unknownReasons.push('progress_log_scan_limit'); break; }
            if (!entry.isFile()) continue;
            if (removedLogs.some(item => entry.name === `${item.id}.gz` && item.metadata?.action === 'compress')) continue;
            const log = readProgressLog(entry.name, policy, at);
            if (log) logs.push(log);
          }
        } finally { directory.closeSync(); }
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') unknownReasons.push('progress_log_scan_unavailable');
      }
    }
    const revision = digest({ artifacts: [...rows, ...removedRows].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map(row => [row.id, row.revision, row.updated_at, row.content_hash, row.size_bytes]), refs,
      backups: [...backups, ...removedBackups].sort((a, b) => a.id.localeCompare(b.id)).map(item => [item.id, item.digest]),
      logs: [...logs, ...removedLogs].sort((a, b) => a.id.localeCompare(b.id)),
      orphans: [...orphans.objects, ...removedOrphans].sort((a, b) => a.id.localeCompare(b.id)), policy });
    return { schemaVersion: 1, generatedAtUtcMs: at, policy, revision, objects: [...objects, ...orphans.objects, ...logs], references: refs,
      unknownReasons: [...new Set(unknownReasons)], backups, ...(candidateScopePartial || orphans.partial ? { candidateScopePartial: true } : {}) };
  }

  async function readSnapshot(policy: RetentionPolicyV2, at: number): Promise<RetentionCleanupSnapshot> {
    const snapshot = readSnapshotSync(policy, at);
    if (options.disk === undefined) return snapshot;
    let observation;
    try { observation = await options.disk.observe(); }
    catch { return { ...snapshot, unknownReasons: [...snapshot.unknownReasons, 'disk_observation_unknown'] }; }
    const hasUnknown = observation.status !== 'observed'
      || typeof observation.availableBytes !== 'number' || typeof observation.totalBytes !== 'number';
    const bytesTriggered = policy.diskMinFreeBytes !== undefined && observation.availableBytes !== undefined
      && observation.availableBytes < policy.diskMinFreeBytes;
    const percent = observation.totalBytes === undefined || observation.totalBytes <= 0 || observation.availableBytes === undefined
      ? undefined : (observation.availableBytes / observation.totalBytes) * 100;
    const percentTriggered = policy.diskMinFreePercent !== undefined && percent !== undefined
      && percent < policy.diskMinFreePercent;
    const reasons = hasUnknown && (policy.diskMinFreeBytes !== undefined || policy.diskMinFreePercent !== undefined)
      ? [...snapshot.unknownReasons, 'disk_observation_unknown'] : snapshot.unknownReasons;
    // A triggered threshold authorizes evaluation of eligible objects; it never
    // weakens reference, identity, or unique-backup protection.
    void bytesTriggered; void percentTriggered;
    return { ...snapshot, unknownReasons: [...new Set(reasons)] };
  }
  async function beginOperation(input: Parameters<RetentionCleanupStore['beginOperation']>[0]): Promise<void> {
    const operationId = validId(input.operationId, 'operationId');
    const existing = options.session.database.prepare('SELECT status FROM retention_operations WHERE id = ?').get(operationId) as { status: string } | undefined;
    if (existing !== undefined) throw new StorageError('conflict', OPERATION, 'cleanup_operation_already_started',
      { details: { reason: 'cleanup_operation_already_started' } });
    // v55 maintenance_occupancy is shared with backup and referenced by v56 guards;
    // cleanup uses that existing exclusive category without rebuilding the table.
    let preserveReferenceProof = false;
    lease = options.session.transactWrite(OPERATION, db => {
      preserveReferenceProof = checkpoint?.done === true && checkpoint.stamp === sourceStamp(latestTargets);
      const acquired = options.maintenanceGate.acquire({ operation: 'backup', operationId, owner, hostInstanceId, nowUtcMs: input.nowUtcMs });
      db.prepare(`INSERT INTO retention_operations (id, revision, created_at, updated_at, operation_kind, status, policy_digest, snapshot_revision, input_json) VALUES (?, 1, ?, ?, 'cleanup', 'running', ?, ?, ?)`)
        .run(operationId, input.nowUtcMs, input.nowUtcMs, digest(input.policy), input.snapshot.revision,
          JSON.stringify({ schemaVersion: 1, policy: input.policy, previewDigest: input.previewDigest }));
      const all = [...input.snapshot.objects, ...input.snapshot.backups];
      const insert = db.prepare('INSERT INTO retention_operation_items (operation_id, item_index, object_kind, object_id, object_revision, status, bytes, identity_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      all.forEach((item, index) => insert.run(operationId, index, item.kind, item.id, item.revision, 'pending', item.bytes, JSON.stringify(item)));
      return acquired;
    });
    if (preserveReferenceProof && checkpoint) checkpoint = { ...checkpoint, stamp: sourceStamp(latestTargets) };
    activePolicy = input.policy;
    activeSnapshotAt = input.snapshot.generatedAtUtcMs;
    removedRows.length = 0;
    removedBackups.length = 0;
    removedLogs.length = 0;
    removedOrphans.length = 0;
    activeOperationId = operationId;
  }
  async function readOperation(operationId: string) {
    const row = options.session.database.prepare('SELECT status, snapshot_revision, next_index, items_deleted, bytes_deleted FROM retention_operations WHERE id = ?').get(validId(operationId, 'operationId')) as Row | undefined;
    if (row === undefined) throw new StorageError('not_found', OPERATION, '清理操作不存在');
    return { status: String(row.status), snapshotRevision: String(row.snapshot_revision), nextIndex: Number(row.next_index), itemsDeleted: Number(row.items_deleted), bytesDeleted: Number(row.bytes_deleted) };
  }
  function inspectCandidate(candidate: RetentionCleanupCandidate, at: number) {
    const object = candidate.object;
    if (object.kind === 'progress-log') {
      const snapshot = readSnapshotSync(activePolicy, activeSnapshotAt ?? at);
      if (snapshot.unknownReasons.length || candidate.expectedSnapshotRevision !== snapshot.revision) {
        return { allowed: false, reason: 'snapshot_revision_changed', candidate };
      }
      const current = snapshot.objects.find(item => item.kind === 'progress-log' && item.id === object.id);
      return current && stable(current) === stable(object) ? { allowed: true, candidate }
        : { allowed: false, reason: 'progress_log_identity_changed', candidate };
    }
    if (object.kind === 'artifact') {
      const row = options.session.database.prepare('SELECT revision, updated_at, content_hash, size_bytes, project_id FROM artifacts WHERE id = ?').get(object.id) as Row | undefined;
      if (object.metadata?.orphan === true ? row !== undefined : row === undefined) return { allowed: false, reason: 'artifact_registry_changed', candidate };
      if (row && (row.project_id !== object.projectId || row.content_hash !== object.digest || Number(row.revision) !== object.revision
        || Number(row.updated_at) !== object.updatedAtUtcMs || Number(row.size_bytes ?? 0) !== object.bytes)) {
        return { allowed: false, reason: 'object_revision_changed', candidate };
      }
      const snapshot = readSnapshotSync(activePolicy, activeSnapshotAt ?? at);
      if (snapshot.unknownReasons.length > 0) return { allowed: false, reason: 'reference_analysis_unknown', candidate };
      if (snapshot.references.some(ref => ref.objectId === object.id)) return { allowed: false, reason: 'reference_added_after_snapshot', candidate };
      if (candidate.expectedSnapshotRevision !== snapshot.revision) return { allowed: false, reason: 'snapshot_revision_changed', candidate };
      const file = safeObjectPath(dataRoot, object.fileRelativePath ?? '');
      try {
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || object.fileIdentity === undefined
          || stat.dev !== object.fileIdentity.dev || stat.ino !== object.fileIdentity.ino
          || stat.size !== object.fileIdentity.sizeBytes || stat.mtimeMs !== object.fileIdentity.mtimeMs) {
          return { allowed: false, reason: 'file_identity_changed', candidate };
        }
      } catch { return { allowed: false, reason: 'file_identity_unavailable', candidate }; }
      return { allowed: true, candidate };
    }
    if (object.kind === 'backup') {
      const snapshot = readSnapshotSync(activePolicy, activeSnapshotAt ?? at);
      if (snapshot.unknownReasons.length || candidate.expectedSnapshotRevision !== snapshot.revision) return { allowed: false, reason: 'snapshot_revision_changed', candidate };
      const path = safeObjectPath(dataRoot, object.fileRelativePath ?? '');
      if (!existsSync(path)) return { allowed: false, reason: 'backup_missing', candidate };
      try { if (digest(readBackupManifest(path, object.id).manifest) !== object.digest) return { allowed: false, reason: 'backup_manifest_changed', candidate }; }
      catch { return { allowed: false, reason: 'backup_manifest_unreadable', candidate }; }
      return { allowed: true, candidate };
    }
    return { allowed: false, reason: 'unsupported_object_kind', candidate };
  }
  async function deleteCandidate(candidate: RetentionCleanupCandidate) {
    const object = candidate.object;
    const operationId = activeOperationId;
    if (operationId === undefined || lease === undefined) throw new StorageError('conflict', OPERATION, '清理操作未运行');
    let preserveReferenceProof = false;
    const result = options.session.transactWrite(OPERATION, db => {
      const item = db.prepare(`SELECT i.item_index, i.identity_json FROM retention_operation_items i
        JOIN retention_operations o ON o.id=i.operation_id
        WHERE o.id=? AND o.status='running' AND o.snapshot_revision=? AND i.status='pending'
          AND i.object_kind=? AND i.object_id=? AND i.object_revision=?`)
        .get(operationId, candidate.expectedSnapshotRevision, object.kind, object.id, object.revision) as
        { item_index: number; identity_json: string } | undefined;
      if (!item || stable(JSON.parse(item.identity_json)) !== stable(JSON.parse(JSON.stringify(object)))) {
        throw new StorageError('conflict', OPERATION, 'cleanup_candidate_not_current');
      }
      const settle = (status: string, reason: string | null = null) => db.prepare(`UPDATE retention_operation_items
        SET status=?,reason=? WHERE operation_id=? AND item_index=?`).run(status, reason, operationId, item.item_index);
      const checked = inspectCandidate(candidate, (options.nowUtcMs ?? Date.now)());
      preserveReferenceProof = checkpoint?.done === true && checkpoint.stamp === sourceStamp(latestTargets);
      if (!checked.allowed) {
        settle('skipped', checked.reason);
        return { deleted: false, bytesDeleted: 0, reason: checked.reason };
      }
      let bytesDeleted = object.bytes;
      if (object.kind === 'artifact' && object.metadata?.orphan === true) {
        unlinkSync(safeObjectPath(dataRoot, object.fileRelativePath!));
        removedOrphans.push(object);
      } else if (object.kind === 'artifact') {
        const file = safeObjectPath(dataRoot, object.fileRelativePath ?? '');
        const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(object.id) as Row | undefined;
        if (row === undefined || Number(row.revision) !== object.revision) throw new StorageError('conflict', OPERATION, '制品修订已变化');
        db.prepare('DELETE FROM artifacts WHERE id = ? AND revision = ?').run(object.id, object.revision);
        unlinkSync(file);
        removedRows.push(row);
      } else if (object.kind === 'progress-log') {
        if (object.metadata?.action === 'compress') {
          bytesDeleted = compressProgressLog(object);
          if (bytesDeleted === 0) {
            settle('skipped', 'progress_log_not_compressible');
            return { deleted: false, bytesDeleted: 0, reason: 'progress_log_not_compressible' };
          }
        } else unlinkSync(safeObjectPath(dataRoot, object.fileRelativePath ?? ''));
        removedLogs.push(object);
      } else {
        const path = safeObjectPath(dataRoot, object.fileRelativePath ?? '');
        rmSync(path, { recursive: true, force: false });
        removedBackups.push(object);
      }
      settle('deleted');
      db.prepare(`UPDATE retention_operations SET items_deleted=items_deleted+1,
        bytes_deleted=bytes_deleted+?,revision=revision+1 WHERE id=?`).run(bytesDeleted, operationId);
      return { deleted: true, bytesDeleted };
    });
    if (preserveReferenceProof && checkpoint) checkpoint = { ...checkpoint, stamp: sourceStamp(latestTargets) };
    return result;
  }
  async function finishOperation(input: { readonly operationId: string; readonly status: string; readonly nextIndex: number; readonly itemsDeleted: number; readonly bytesDeleted: number; readonly reason?: string; readonly nowUtcMs: number; readonly result?: RetentionCleanupRunResult }): Promise<void> {
    const storedStatus = input.status === 'partial' || input.status === 'blocked' ? 'paused' : input.status;
    options.session.transactWrite(OPERATION, db => {
      db.prepare('UPDATE retention_operations SET revision = revision + 1, updated_at = ?, status = ?, next_index = ?, items_examined = ?, items_deleted = ?, bytes_deleted = ?, last_error = ?, result_json = ? WHERE id = ?').run(input.nowUtcMs, storedStatus, input.nextIndex, input.nextIndex, input.itemsDeleted, input.bytesDeleted, input.reason ?? null, input.result ? JSON.stringify(input.result) : null, input.operationId);
      if (lease !== undefined) {
        const confirmed = input.status === 'completed' || input.status === 'partial'
          || (input.status === 'blocked' && input.nextIndex === 0 && input.itemsDeleted === 0);
        options.maintenanceGate.release({ ...lease, confirmed, ...(confirmed ? {} : { reason: 'cleanup_unconfirmed' }) });
      }
    });
    lease = undefined;
    removedRows.length = 0;
    removedBackups.length = 0;
    removedLogs.length = 0;
    removedOrphans.length = 0;
    activeOperationId = undefined;
    activeSnapshotAt = undefined;
  }
  async function readResult(operationId: string, policy: RetentionPolicyV2, previewDigest?: string): Promise<RetentionCleanupRunResult | null> {
    const row = options.session.database.prepare(`SELECT result_json,policy_digest,input_json,snapshot_revision,created_at,
      items_deleted,bytes_deleted FROM retention_operations WHERE id=?`).get(validId(operationId, 'operationId')) as
      { result_json: string | null; policy_digest: string; input_json: string; snapshot_revision: string;
        created_at: number; items_deleted: number; bytes_deleted: number } | undefined;
    if (!row) return null;
    if (row.policy_digest !== digest(policy) || JSON.parse(row.input_json).previewDigest !== previewDigest) throw new StorageError('conflict', OPERATION, 'cleanup_operation_input_changed',
      { details: { reason: 'cleanup_operation_input_changed' } });
    if (row.result_json) return JSON.parse(row.result_json) as RetentionCleanupRunResult;
    if (activeOperationId === operationId) throw new StorageError('busy', OPERATION, 'Cleanup is in progress', {
      details: { reason: 'cleanup_in_progress' },
    });
    const reason = 'cleanup_operation_recovery_required';
    return { operationId, status: 'unknown', itemsDeleted: row.items_deleted, bytesDeleted: row.bytes_deleted,
      evaluated: { schemaVersion: RETENTION_CLEANUP_SCHEMA_VERSION, operation: RETENTION_CLEANUP_OPERATION,
        evaluatedAtUtcMs: row.created_at, snapshotRevision: row.snapshot_revision, candidates: [], retained: [],
        backupCandidates: [], unknownReasons: [reason] },
      deleted: [], retained: [], skipped: [], reasons: [reason] };
  }
  return { readResult, readSnapshot: async (policy, at) => readSnapshot(policy, at), beginOperation, readOperation,
    recheckCandidate: async (candidate, at) => inspectCandidate(candidate, at), deleteCandidate, finishOperation };
}
