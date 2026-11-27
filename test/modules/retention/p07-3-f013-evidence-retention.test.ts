import { describe, expect, it } from 'vitest';
import { createRetentionCleanupService, retentionPreviewDigest } from '../../../packages/core/src/application/evidence-retention.ts';
import { createRetentionEvaluationService } from '../../../packages/core/src/application/retention-evaluation.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import type { RetentionPolicyV2 } from '../../../packages/core/src/ports/settings-schema.ts';
import type { RetentionCleanupSnapshot, RetentionCleanupStore } from '../../../packages/core/src/ports/evidence-retention.ts';
import { createSqliteRetentionCleanupStore } from '../../../packages/core/src/adapters/sqlite/evidence-retention.ts';
import { createSqliteMaintenanceWriteGate } from '../../../packages/core/src/adapters/sqlite/data-maintenance.ts';
import { migrateSqliteStorage } from '../../../packages/core/src/adapters/sqlite/migrator.ts';
import { openSqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import { mkdirSync, writeFileSync, existsSync, unlinkSync, utimesSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';

const NOW = 1_900_000_000_000;
const policy: RetentionPolicyV2 = { evidenceRetentionDays: 10, backupRetentionDays: 10, maxBackupCount: 2 };
const artifact = (id: string, days: number, bytes = 10) => ({
  kind: 'artifact' as const, id, projectId: 'p1', revision: 1, createdAtUtcMs: NOW - days * 86_400_000,
  updatedAtUtcMs: NOW - days * 86_400_000, bytes, fileRelativePath: `projects/p1/artifacts/${id}/content`,
});
const backup = (id: string, days: number, bytes = 20) => ({
  kind: 'backup' as const, id, revision: 1, createdAtUtcMs: NOW - days * 86_400_000,
  updatedAtUtcMs: NOW - days * 86_400_000, bytes,
});

async function cleanupFixture() {
  const sandbox = createTempSandbox('shiploop-retention-safety-');
  const session = openSqliteStorageSession({ path: join(sandbox.path, 'core.sqlite') });
  await migrateSqliteStorage(session);
  const at = NOW - 40 * 86_400_000;
  session.transactWrite('fixture.project', db => db.prepare("INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('p1', ?, 1, ?, 'P1', 'active', '[]')").run(at, at));
  const store = createSqliteRetentionCleanupStore({ session, dataRoot: sandbox.path,
    maintenanceGate: createSqliteMaintenanceWriteGate(session), nowUtcMs: () => NOW });
  return { root: sandbox.path, session, store, service: createRetentionCleanupService({ store, nowUtcMs: () => NOW }),
    seed(id: string, content = 'expired evidence', mediaType = 'text/plain') {
      const path = join(sandbox.path, 'projects/p1/artifacts', id, 'content');
      mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content);
      const hash = createHash('sha256').update(content).digest('hex');
      session.transactWrite('fixture.artifact', db => db.prepare("INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, status, media_type, expected_hash, content_hash, size_bytes, version, storage_locator, failure_reason) VALUES (?, ?, 'p1', 1, ?, 'recording', 'ready', ?, ?, ?, ?, 1, ?, NULL)")
        .run(id, at, at, mediaType, hash, hash, Buffer.byteLength(content), `recording/${id}`));
      return path;
    }, close() { session.close(); sandbox.cleanup(); } };
}

it('cleans multiple expired artifacts in one operation without invalidating its own snapshot', async () => {
  const f = await cleanupFixture();
  try {
    const paths = [f.seed('a1'), f.seed('a2')];
    const result = await f.service.execute({ operationId: 'batch-cleanup', policy, limits: { maxItems: 10 } });
    expect(result.itemsDeleted, JSON.stringify(result.skipped)).toBe(2);
    expect(paths.map(path => existsSync(path))).toEqual([false, false]);
    const later = f.seed('a3');
    expect(await f.service.execute({ operationId: 'batch-cleanup', policy, limits: { maxItems: 10 } })).toEqual(result);
    expect(existsSync(later)).toBe(true);
    await expect(f.service.execute({ operationId: 'batch-cleanup', policy: { evidenceRetentionDays: 1 } }))
      .rejects.toMatchObject({ details: { reason: 'cleanup_operation_input_changed' } });
  } finally { f.close(); }
});

it('replays confirmed progress after interruption without deleting the remaining candidate', async () => {
  const f = await cleanupFixture();
  try {
    const first = f.seed('a1');
    const second = f.seed('a2');
    const snapshot = await f.store.readSnapshot(policy, NOW);
    const evaluation = await f.service.evaluate({ policy });
    const input = { operationId: 'interrupted-cleanup', policy, previewDigest: retentionPreviewDigest(evaluation) };
    await f.store.beginOperation({ ...input, snapshot, nowUtcMs: NOW });
    expect(await f.store.deleteCandidate(evaluation.candidates[0]!)).toMatchObject({ deleted: true });
    const restartedStore = createSqliteRetentionCleanupStore({ session: f.session, dataRoot: f.root,
      maintenanceGate: createSqliteMaintenanceWriteGate(f.session), nowUtcMs: () => NOW });
    const restarted = createRetentionCleanupService({ store: restartedStore, nowUtcMs: () => NOW });
    const result = await restarted.execute(input);
    expect(result).toMatchObject({ status: 'unknown', itemsDeleted: 1, bytesDeleted: Buffer.byteLength('expired evidence'),
      reasons: ['cleanup_operation_recovery_required'] });
    expect(await restarted.execute(input)).toEqual(result);
    expect([existsSync(first), existsSync(second)]).toEqual([false, true]);
  } finally { f.close(); }
});

it('cleans only expired rotated logs from a finished Batch under explicit policy', async () => {
  const f = await cleanupFixture();
  try {
    const old = NOW - 40 * 86_400_000;
    const { phase, feature } = createSqliteAtomicCommandStore(f.session).transact('test.seed', tx => {
      const phase = tx.insertPhase({ projectId: 'p1', title: 'Phase', labels: [] });
      const feature = tx.insertFeature({ projectId: 'p1', phaseId: phase.id, title: 'Feature', labels: [] });
      return { phase, feature };
    });
    for (const [id, status] of [['finished', 'succeeded'], ['active', 'running']]) {
      f.session.database.prepare(`INSERT INTO execution_batches (id, created_at, updated_at, project_id, phase_id, feature_id,
        scope_snapshot, config_snapshot, status, budget_snapshot, deadline_at) VALUES (?, ?, ?, 'p1', ?, ?, ?, '{}', ?, '{}', ?)`)
        .run(id, old, old, phase.id, feature.id, JSON.stringify({ featureIds: [feature.id] }), status, NOW);
    }
    const dir = join(f.root, 'logs', 'batches');
    mkdirSync(dir, { recursive: true });
    const names = ['finished.log.1', 'finished.log', 'active.log.1', 'unknown.log.1', '.cursor'];
    for (const name of names) { const path = join(dir, name); writeFileSync(path, 'log'); utimesSync(path, old / 1000, old / 1000); }
    const result = await f.service.execute({ operationId: 'log-cleanup', policy: { progressLogRetentionDays: 10 } });
    expect(result).toMatchObject({ status: 'completed', itemsDeleted: 1, bytesDeleted: 3 });
    expect(names.map(name => existsSync(join(dir, name)))).toEqual([false, true, true, true, true]);
    const body = 'historical progress line\n'.repeat(100);
    writeFileSync(join(dir, 'finished.log.1'), body);
    utimesSync(join(dir, 'finished.log.1'), old / 1000, old / 1000);
    const compressPolicy = { progressLogCompressionDays: 5 };
    const preview = await f.service.evaluate({ policy: compressPolicy });
    expect(preview.candidates.map(item => item.object.id)).toEqual(['finished.log.1']);
    const compressed = await f.service.execute({ operationId: 'compress-logs', policy: compressPolicy,
      previewDigest: retentionPreviewDigest(preview) });
    const gzip = readFileSync(join(dir, 'finished.log.1.gz'));
    expect(gunzipSync(gzip).toString()).toBe(body);
    expect(compressed.bytesDeleted).toBe(Buffer.byteLength(body) - gzip.length);
    expect(existsSync(join(dir, 'finished.log.1'))).toBe(false);
  } finally { f.close(); }
});

it('reclaims only old orphan bodies owned by a known project and absent from references', async () => {
  const f = await cleanupFixture();
  try {
    const old = NOW - 40 * 86_400_000;
    const orphan = (id: string, project = 'p1') => {
      const path = join(f.root, 'projects', project, 'artifacts', id, 'content');
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, 'orphan');
      utimesSync(path, old / 1000, old / 1000);
      return path;
    };
    const removable = orphan('unreferenced');
    const referenced = orphan('referenced');
    const unknown = orphan('unknown-owner', 'p2');
    f.seed('parent', JSON.stringify({ artifactId: 'referenced' }), 'application/json');
    const result = await f.service.execute({ operationId: 'orphan-cleanup', policy: { orphanArtifactRetentionDays: 10 } });
    expect(result).toMatchObject({ status: 'completed', itemsDeleted: 1, bytesDeleted: 6 });
    expect([removable, referenced, unknown].map(path => existsSync(path))).toEqual([false, true, true]);
  } finally { f.close(); }
});

it('resumes reference pages across store instances and invalidates them on intervening writes', async () => {
  const f = await cleanupFixture();
  try {
    const free = f.seed('free');
    const held = f.seed('held');
    f.session.database.exec(`CREATE TABLE retention_test_pages (id INTEGER PRIMARY KEY, payload_json TEXT);
      INSERT INTO retention_test_pages WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<22000)
      SELECT n, '{}' FROM ids`);
    const restart = () => createRetentionCleanupService({ nowUtcMs: () => NOW,
      store: createSqliteRetentionCleanupStore({ session: f.session, dataRoot: f.root,
        maintenanceGate: createSqliteMaintenanceWriteGate(f.session) }) });
    expect((await f.service.evaluate({ policy })).unknownReasons).toContain('reference_scan_limit');
    expect((await restart().evaluate({ policy })).unknownReasons).toContain('reference_scan_limit');
    f.session.database.prepare('UPDATE retention_test_pages SET payload_json=? WHERE id=1').run('{"artifactId":"held"}');
    expect((await restart().evaluate({ policy })).unknownReasons).toContain('reference_scan_limit');
    expect((await restart().evaluate({ policy })).unknownReasons).toContain('reference_scan_limit');
    const service = restart();
    const preview = await service.evaluate({ policy });
    expect(preview.candidates.map(item => item.object.id)).toEqual(['free']);
    expect(await service.execute({ operationId: 'paged-reference-cleanup', policy,
      previewDigest: retentionPreviewDigest(preview) })).toMatchObject({ itemsDeleted: 1 });
    expect([free, held].map(path => existsSync(path))).toEqual([false, true]);
  } finally { f.close(); }
});

it('retains evidence when reference scanning exceeds its bounded row budget', async () => {
  const f = await cleanupFixture();
  try {
    f.seed('a1');
    f.session.database.exec(`CREATE TABLE retention_test_refs (id INTEGER, payload_json TEXT);
      INSERT INTO retention_test_refs WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1000000)
      SELECT n, '{}' FROM ids`);
    const evaluation = await f.service.evaluate({ policy });
    expect(evaluation.unknownReasons).toContain('reference_scan_limit');
    expect(evaluation.candidates).toEqual([]);
    const input = { operationId: 'unknown-ref-scan', policy };
    const blocked = await f.service.execute(input);
    expect(blocked).toMatchObject({ status: 'blocked', itemsDeleted: 0, bytesDeleted: 0 });
    expect(await f.service.execute(input)).toEqual(blocked);
    f.session.database.exec('DELETE FROM retention_test_refs');
    expect(await f.service.execute({ ...input, operationId: 'known-ref-scan' }))
      .toMatchObject({ status: 'completed', itemsDeleted: 1 });
  } finally { f.close(); }
});

it('rejects a stale cleanup preview before recording a destructive operation', async () => {
  const f = await cleanupFixture();
  try {
    const path = f.seed('original');
    const previewDigest = retentionPreviewDigest(await f.service.evaluate({ policy }));
    expect(previewDigest).toMatch(/^[a-f0-9]{64}$/);
    f.seed('new-candidate');
    await expect(f.service.execute({ operationId: 'stale-preview', policy, previewDigest }))
      .rejects.toMatchObject({ details: { reason: 'retention_preview_stale' } });
    expect(f.session.database.prepare('SELECT count(*) AS n FROM retention_operations').get()).toEqual({ n: 0 });
    expect(existsSync(path)).toBe(true);
    const fresh = retentionPreviewDigest(await f.service.evaluate({ policy }));
    expect(await f.service.execute({ operationId: 'fresh-preview', policy, previewDigest: fresh }))
      .toMatchObject({ status: 'completed', itemsDeleted: 2 });
    await expect(f.service.execute({ operationId: 'fresh-preview', policy, previewDigest }))
      .rejects.toMatchObject({ details: { reason: 'cleanup_operation_input_changed' } });
  } finally { f.close(); }
});

it('protects typed and array references, including references inside JSON artifact bodies', async () => {
  const f = await cleanupFixture();
  try {
    f.seed('typed'); f.seed('array'); f.seed('child');
    f.seed('parent', JSON.stringify({ evidence: { kind: 'artifact', id: 'child' } }), 'application/json');
    f.session.database.exec('CREATE TABLE retention_test_refs (id TEXT, payload_json TEXT)');
    f.session.database.prepare('INSERT INTO retention_test_refs VALUES (?, ?)').run('root', JSON.stringify({
      source: { kind: 'artifact', id: 'typed' }, artifactRefs: ['array', 'parent'],
    }));
    const evaluation = await f.service.evaluate({ policy });
    expect(evaluation.candidates).toEqual([]);
    expect(evaluation.retained.map(item => item.object.id).sort()).toEqual(['array', 'child', 'parent', 'typed']);
  } finally { f.close(); }
});

it('protects evidence named by scalar artifact-id columns', async () => {
  const f = await cleanupFixture();
  try {
    const path = f.seed('checkpoint');
    f.session.database.exec(`CREATE TABLE retention_test_link (id TEXT, checkpoint_artifact_id TEXT);
      INSERT INTO retention_test_link VALUES ('record', 'checkpoint')`);
    const result = await f.service.execute({ operationId: 'scalar-ref-cleanup', policy });
    expect(result.itemsDeleted).toBe(0);
    expect(existsSync(path)).toBe(true);
  } finally { f.close(); }
});

it('cleans a bounded batch in a large catalog and protects references from newer JSON bodies', async () => {
  const f = await cleanupFixture();
  try {
    const eligible = f.seed('expired-free');
    const referenced = f.seed('expired-referenced');
    f.seed('recent-parent', JSON.stringify({ artifactId: 'expired-referenced' }), 'application/json');
    f.session.database.prepare("UPDATE artifacts SET updated_at=? WHERE id='recent-parent'").run(NOW);
    f.session.database.prepare(`INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, status,
      media_type, expected_hash, content_hash, size_bytes, version, storage_locator, failure_reason)
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10001)
      SELECT 'recent-'||n,?,project_id,1,?,kind,status,'text/plain',expected_hash,content_hash,size_bytes,1,'recent/'||n,NULL
      FROM seq CROSS JOIN artifacts WHERE id='expired-free'`).run(NOW, NOW);
    const evaluation = await f.service.evaluate({ policy });
    expect(evaluation).toMatchObject({ candidateScopePartial: true, unknownReasons: [] });
    expect(evaluation.candidates.map(item => item.object.id)).toEqual(['expired-free']);
    const result = await f.service.execute({ operationId: 'large-catalog-cleanup', policy,
      previewDigest: retentionPreviewDigest(evaluation) });
    expect(result).toMatchObject({ status: 'partial', itemsDeleted: 1 });
    expect(existsSync(eligible)).toBe(false);
    expect(existsSync(referenced)).toBe(true);
  } finally { f.close(); }
});

it('reports cleanable evidence through the public read-only evaluation without deleting it', async () => {
  const f = await cleanupFixture();
  try {
    const path = f.seed('a1');
    const evaluation = createRetentionEvaluationService({
      configurationService: { getCurrentSettings: async () => ({ id: 'global', schemaVersion: 2,
        revision: 1, createdAtUtcMs: NOW, updatedAtUtcMs: NOW,
        payload: { schemaVersion: 2, policies: { retentionPolicy: policy } } }) },
      disk: { observe: async () => ({ status: 'observed', availableBytes: 1000, totalBytes: 10000 }) },
      managedScan: { scan: async () => ({ areas: [], entriesExamined: 0, budgetExhausted: false }) },
      backups: { list: async () => ({ status: 'listed', entries: [], unreadable: 0 }) },
      evidence: f.service, nowUtcMs: () => NOW,
    });
    const result = await evaluation.evaluate(createLocalOwnerPrincipal());
    expect(result.cleanable.components.find(item => item.kind === 'evidence_retention'))
      .toEqual({ kind: 'evidence_retention', status: 'assessed', bytes: Buffer.byteLength('expired evidence'), items: 1 });
    expect(existsSync(path)).toBe(true);
    expect(f.session.database.prepare('SELECT count(*) AS n FROM retention_operations').get()).toEqual({ n: 0 });
  } finally { f.close(); }
});

it('preserves the database row when the body changes after recheck', async () => {
  const f = await cleanupFixture();
  try {
    const path = f.seed('a1');
    const service = createRetentionCleanupService({ nowUtcMs: () => NOW, store: { ...f.store,
      recheckCandidate: async (...args) => {
        const checked = await f.store.recheckCandidate(...args);
        if (checked.allowed) { unlinkSync(path); mkdirSync(path); }
        return checked;
      },
    } });
    const result = await service.execute({ operationId: 'failed-unlink', policy });
    expect(result.bytesDeleted).toBe(0);
    expect(result.itemsDeleted).toBe(0);
    expect(result.status).toBe('partial');
    expect(f.session.database.prepare("SELECT id FROM artifacts WHERE id='a1'").get()).toEqual({ id: 'a1' });
    expect(f.session.database.prepare("SELECT status FROM retention_operation_items WHERE object_id='a1'").get()).toEqual({ status: 'skipped' });
  } finally { f.close(); }
});

it('rechecks references before deletion when a reference arrives after preflight', async () => {
  const f = await cleanupFixture();
  try {
    const path = f.seed('late-ref');
    f.session.database.exec('CREATE TABLE retention_test_refs (id TEXT, artifact_id TEXT)');
    const service = createRetentionCleanupService({ nowUtcMs: () => NOW, store: { ...f.store,
      recheckCandidate: async (...args) => {
        const checked = await f.store.recheckCandidate(...args);
        if (checked.allowed) f.session.database.prepare('INSERT INTO retention_test_refs VALUES (?, ?)').run('late', 'late-ref');
        return checked;
      },
    } });
    expect(await service.execute({ operationId: 'late-ref-cleanup', policy }))
      .toMatchObject({ status: 'partial', itemsDeleted: 0, bytesDeleted: 0 });
    expect(existsSync(path)).toBe(true);
  } finally { f.close(); }
});

function storeOf(snapshot: RetentionCleanupSnapshot): RetentionCleanupStore & { deleted: string[] } {
  const deleted: string[] = [];
  let operation = { status: 'planned', snapshotRevision: snapshot.revision, nextIndex: 0, itemsDeleted: 0, bytesDeleted: 0 };
  return {
    deleted,
    readSnapshot: async () => snapshot,
    beginOperation: async () => { operation = { ...operation, status: 'running' }; },
    readOperation: async () => operation,
    recheckCandidate: async candidate => ({ allowed: candidate.referenceCount === 0, reason: candidate.referenceCount === 0 ? undefined : 'referenced', candidate }),
    deleteCandidate: async candidate => { deleted.push(candidate.object.id); return { deleted: true, bytesDeleted: candidate.object.bytes }; },
    finishOperation: async input => { operation = { ...operation, status: input.status, nextIndex: input.nextIndex, itemsDeleted: input.itemsDeleted, bytesDeleted: input.bytesDeleted }; },
  };
}

describe('P07-3 F-013 evidence retention', () => {
  it('[case:reference-protection-and-bounded-rotation] protects referenced evidence and keeps newest backup', async () => {
    const store = storeOf({
      schemaVersion: 1, generatedAtUtcMs: NOW, policy, revision: 'r1',
      objects: [artifact('old-unreferenced', 30), artifact('old-referenced', 30)],
      references: [{ sourceKind: 'verification-output', sourceId: 'check-1', objectKind: 'artifact', objectId: 'old-referenced', reason: 'verification_output' }],
      unknownReasons: [], backups: [backup('newest', 1), backup('old', 30), backup('older', 40)],
    });
    const service = createRetentionCleanupService({ store, nowUtcMs: () => NOW });
    const evaluation = await service.evaluate({ policy });
    expect(evaluation.candidates.map(item => item.object.id)).toContain('old-unreferenced');
    expect(evaluation.retained.find(item => item.object.id === 'old-referenced')?.reasons).toContain('verification_output');
    expect(evaluation.backupCandidates.map(item => item.object.id)).toEqual(['old', 'older']);

    const result = await service.execute({ operationId: 'retention-1', policy, limits: { maxItems: 1, maxBytes: 10 } });
    expect(result.status).toBe('partial');
    expect(store.deleted).toEqual(['old-unreferenced']);
    expect(result.retained.some(item => item.object.id === 'old-referenced')).toBe(true);
  });

  it('[case:sqlite-progress-and-real-file-cleanup] persists the cleanup operation and removes only an unreferenced expired artifact', async () => {
    const sandbox = createTempSandbox('shiploop-p07-3-f013-');
    const session = openSqliteStorageSession({ path: join(sandbox.path, 'core.sqlite') });
    try {
      await migrateSqliteStorage(session);
      const body = new TextEncoder().encode('expired evidence');
      const artifactPath = join(sandbox.path, 'projects', 'p1', 'artifacts', 'a1', 'content');
      mkdirSync(join(artifactPath, '..'), { recursive: true });
      writeFileSync(artifactPath, body);
      session.transactWrite('fixture.seed', db => {
        db.prepare("INSERT INTO projects (id, created_at, revision, updated_at, display_name, status, labels) VALUES ('p1', ?, 1, ?, 'P1', 'active', '[]')").run(NOW - 40 * 86_400_000, NOW - 40 * 86_400_000);
        db.prepare("INSERT INTO artifacts (id, created_at, project_id, revision, updated_at, kind, status, media_type, expected_hash, content_hash, size_bytes, version, storage_locator, failure_reason) VALUES ('a1', ?, 'p1', 1, ?, 'recording', 'ready', 'text/plain', ?, ?, ?, 1, 'recording/a1', NULL)").run(NOW - 40 * 86_400_000, NOW - 40 * 86_400_000, 'a'.repeat(64), 'a'.repeat(64), body.byteLength);
      });
      const store = createSqliteRetentionCleanupStore({ session, dataRoot: sandbox.path, maintenanceGate: createSqliteMaintenanceWriteGate(session), nowUtcMs: () => NOW });
      const service = createRetentionCleanupService({ store, nowUtcMs: () => NOW });
      const result = await service.execute({ operationId: 'cleanup-1', policy: { evidenceRetentionDays: 10 }, limits: { maxItems: 10, maxBytes: 1000 } });
      expect(result.status).toBe('completed');
      expect(result.itemsDeleted).toBe(1);
      expect(existsSync(artifactPath)).toBe(false);
      expect(session.database.prepare("SELECT id FROM artifacts WHERE id = 'a1'").get()).toBeUndefined();
      expect(session.database.prepare("SELECT status, items_deleted FROM retention_operations WHERE id = 'cleanup-1'").get()).toEqual({ status: 'completed', items_deleted: 1 });
      expect(session.database.prepare("SELECT status FROM retention_operation_items WHERE operation_id = 'cleanup-1' AND object_id = 'a1'").get()).toEqual({ status: 'deleted' });
    } finally {
      session.close();
      sandbox.cleanup();
    }
  });
});
