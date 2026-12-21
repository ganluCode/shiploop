import { createHash } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import type { DocumentService } from '../../application/document-service.js';
import type { ArtifactPublisher } from '../../application/artifact-publish.js';
import { assertTrustedPrincipal, requireCapability, requireProjectVisible } from '../../ports/authorization.js';
import { validateStableId } from '../../ports/validation.js';
import { validateManagedDocumentSources, type ManagedDocumentBody, type ManagedDocumentSource } from '../../ports/managed-documents.js';
import { createManagedDocumentDrafts } from '../fs/managed-document-drafts.js';
import { StorageError } from '../../ports/errors.js';
import { relatesToPlan, resolveManagedDependencies } from '../../application/managed-document-dependencies.js';

export function createManagedDocuments(options: { session: SqliteStorageSession; dataRoot: string;
  repositoryRoot: (projectId: string) => Promise<string>;
  verifier: import('../../application/artifact-verify.js').ArtifactVerifier;
  documents: DocumentService; publisher: ArtifactPublisher; maintenanceGate?: import('../../ports/data-maintenance.js').MaintenanceWriteGate }) {
  const { session, documents, publisher } = options, files = createManagedDocumentDrafts(options.dataRoot);
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  let tail: Promise<void> = Promise.resolve();
  async function serialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }
  function authorize(principal: unknown, projectId: string, write = false) {
    const operation = 'ManagedDocuments';
    assertTrustedPrincipal(principal);
    validateStableId(projectId, { operation }, 'projectId');
    requireCapability(principal, write ? 'project.metadata.write' : 'project.read', operation);
    requireProjectVisible(principal, projectId, operation);
    const project = session.database.prepare('SELECT status FROM projects WHERE id=?').get(projectId) as { status: string } | undefined;
    if (!project || project.status !== 'active') throw new StorageError('not_found', operation, 'Project unavailable');
    if (write && options.maintenanceGate?.read().state !== undefined && options.maintenanceGate.read().state !== 'idle') {
      throw new StorageError('conflict', operation, 'Managed documents are unavailable during maintenance');
    }
  }
  async function capture(principal: unknown, projectId: string, featureId: string) {
    authorize(principal, projectId, true);
    validateStableId(featureId, { operation: 'ManagedDocuments' }, 'featureId');
    if (!session.database.prepare('SELECT 1 FROM features WHERE project_id=? AND id=?').get(projectId, featureId)) {
      throw new StorageError('not_found', 'ManagedDocuments', 'Feature unavailable');
    }
    const bound = session.database.prepare('SELECT path,role FROM feature_document_sources WHERE project_id=? AND feature_id=? ORDER BY path')
      .all(projectId, featureId) as ManagedDocumentSource[];
    if (!bound.some(doc => doc.role === 'prd')) throw new Error('managed_feature_prd_missing');
    const selected = [...bound];
    for (const doc of [{ path: 'README.md', role: 'index' }, { path: 'product/overview.md', role: 'product' },
      { path: 'architecture/overview.md', role: 'architecture' }] as const) {
      if (selected.some(item => item.path === doc.path)) continue;
      try { await files.read(projectId, doc.path); selected.push(doc); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const bodies: (ManagedDocumentBody & { required: true })[] = [];
    const resolved = await resolveManagedDependencies(selected, path => files.read(projectId, path));
    for (const { source, body, parent } of resolved) {
      let row = session.database.prepare('SELECT document_id FROM managed_document_sources WHERE project_id=? AND path=?')
        .get(projectId, source.path) as { document_id: string | null } | undefined;
      if (!row?.document_id) {
        const doc = await documents.createDocument(principal, projectId, { title: source.path, documentType: source.role });
        session.transactWrite('ManagedDocuments.bindIdentity', () => {
          session.database.prepare(`INSERT INTO managed_document_sources(project_id,path,document_id) VALUES (?,?,?)
            ON CONFLICT(project_id,path) DO UPDATE SET document_id=excluded.document_id WHERE document_id IS NULL`)
            .run(projectId, source.path, doc.id);
        });
        row = { document_id: doc.id };
      }
      const existing = session.database.prepare(`SELECT version,content_hash FROM document_versions
        WHERE project_id=? AND document_id=? ORDER BY version DESC LIMIT 1`).get(projectId, row.document_id) as
        { version: number; content_hash: string } | undefined;
      let version;
      if (existing?.content_hash === body.sha256) version = (await documents.readDocument(principal, projectId, row.document_id!, existing.version)).version;
      else {
        const bytes = Buffer.from(body.content);
        const frozen = await publisher.publishArtifact({ projectId, kind: 'managed-document-source', mediaType: 'text/markdown',
          expectedHash: body.sha256, locator: `managed-documents/${row.document_id}/${body.sha256}`, content: [bytes] });
        version = (await documents.registerDocumentVersion(principal, projectId, { title: source.path, documentType: source.role,
          documentId: row.document_id, version: (existing?.version ?? 0) + 1, status: 'published', reviewStatus: 'pending',
          source: { kind: 'artifact', artifactId: frozen.artifact.id } })).version;
      }
      if (version.contentHash !== body.sha256) throw new Error('managed_document_version_conflict');
      bodies.push({ ...source, ...body, required: true, documentId: row.document_id!, version: version.version,
        ...(parent ? { referencedBy: parent } : {}) });
    }
    const catalog = await files.discover(projectId);
    const required = new Set(bodies.map(doc => doc.path));
    const scope = bound.find(d => d.role === 'prd')!.path.split('/').slice(0, -2).join('/') + '/';
    const candidates = catalog.paths.filter(path => !required.has(path)).sort((a, b) =>
      Number(b.startsWith(scope)) - Number(a.startsWith(scope)) || (a < b ? -1 : a > b ? 1 : 0));
    const frozen: (ManagedDocumentSource & { required: boolean })[] = [...bodies];
    const pathsJson = JSON.stringify(catalog.paths.sort());
    const catalogId = digest(projectId + ':' + pathsJson);
    session.transactWrite('ManagedDocuments.catalog', () => {
      session.database.prepare('INSERT OR IGNORE INTO document_catalogs(id,project_id,paths_json) VALUES(?,?,?)')
        .run(catalogId, projectId, pathsJson);
    });
    let remaining = 1048576 - Buffer.byteLength(JSON.stringify(bodies)) - 1024;
    let truncated = catalog.truncated;
    for (const path of candidates.slice(0, 20)) {
      if (frozen.length >= 128 || remaining < 256) break;
      const body = await files.read(projectId, path).catch(() => null);
      if (!body) continue;
      const entry = { path, role: 'design' as const, required: false, ...body };
      const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > remaining) continue;
      remaining -= bytes;
      frozen.push(entry);
    }
    truncated ||= frozen.length < bodies.length + candidates.length;
    const snapshot = Buffer.from(JSON.stringify({ schemaVersion: 1, featureId, documents: frozen, missing: [], omissions: [],
      mapping: null, featureMapped: true, repositoryHead: null, source: 'managed-project-documents',
      catalogId,
      ...(truncated ? { discoveryTruncated: true } : {}) }));
    if (snapshot.length > 1048576) throw new Error('managed_document_context_limit');
    const hash = createHash('sha256').update(snapshot).digest('hex');
    const context = await publisher.publishArtifact({ projectId, kind: 'managed-document-context', mediaType: 'application/json',
      expectedHash: hash, locator: `managed-documents/contexts/${featureId}/${hash}`, content: [snapshot] });
    return { documents: bodies, requirementRefs: [{ artifactId: context.artifact.id, contentHash: hash }],
      context: { artifactId: context.artifact.id, contentHash: hash } };
  }
  async function currentHash(projectId: string, path: string, repository: string) {
    try {
      return (path.startsWith('repository/') ? await files.read(projectId, path.slice(11), repository)
        : await files.read(projectId, path)).sha256;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('managed_document_unreadable');
    }
  }
  async function changes(projectId: string, featureId: string, text: string) {
    const data = JSON.parse(text);
    if (data.featureId !== featureId || data.source !== 'managed-project-documents') throw new Error('managed_document_context_invalid');
    const repository = await options.repositoryRoot(projectId);
    const changes: { path: string; previous: string | null; current: string | null }[] = [];
    const known = new Set<string>(data.catalogHashes ?? []);
    for (const doc of data.documents) {
      known.add(digest(doc.path));
      if (!doc.required) continue;
      const current = await currentHash(projectId, doc.path, repository);
      if (current !== doc.sha256) changes.push({ path: doc.path, previous: doc.sha256, current });
    }
    const plan = session.database.prepare('SELECT phase_id,plan_digest FROM features WHERE project_id=? AND id=?')
      .get(projectId, featureId) as { phase_id: string; plan_digest: string | null };
    const bound = new Set<string>(data.documents.filter((doc: { required: boolean }) => doc.required)
      .map((doc: { path: string }) => doc.path));
    if (data.catalogId) {
      const catalogRow = session.database.prepare('SELECT paths_json FROM document_catalogs WHERE project_id=? AND id=?')
        .get(projectId, data.catalogId) as { paths_json: string } | undefined;
      if (!catalogRow || digest(projectId + ':' + catalogRow.paths_json) !== data.catalogId) throw new Error('managed_catalog_invalid');
      for (const path of JSON.parse(catalogRow.paths_json)) known.add(digest(path));
    }
    const additions: string[] = [];
    if (data.catalogId || (data.catalogHashes && !data.discoveryTruncated)) {
      const catalog = await files.discover(projectId);
      const otherPrds = new Set((session.database.prepare("SELECT path FROM feature_document_sources WHERE project_id=? AND role='prd' AND feature_id<>?")
        .all(projectId, featureId) as { path: string }[]).map(row => row.path));
      for (const path of catalog.paths.sort()) {
        if (known.has(digest(path)) || otherPrds.has(path)) continue;
        const body = await files.read(projectId, path).catch(() => null);
        if (body && relatesToPlan(body.content, path, featureId, plan.phase_id, bound))
          changes.push({ path, previous: null, current: body?.sha256 ?? null });
        else additions.push(path);
      }
    }
    const decisionDigest = digest(JSON.stringify([projectId, featureId, plan.plan_digest, digest(text), changes]));
    const accepted = session.database.prepare('SELECT created_at FROM document_decisions WHERE id=? AND project_id=? AND feature_id=?')
      .get(decisionDigest, projectId, featureId) as { created_at: number } | undefined;
    return { changes, additions, decisionDigest, planDigest: plan.plan_digest, confirmedAt: accepted?.created_at ?? null,
      pending: changes.length > 0 && !accepted };
  }
  async function inspectSnapshots(projectId: string, featureId: string) {
    const refs = session.database.prepare(`WITH inputs(stage, refs) AS (
      SELECT 'feature', source_refs FROM features WHERE project_id=? AND id=?
      UNION ALL SELECT 'planner', requirements_refs FROM tasks WHERE project_id=? AND id=(
        SELECT planning_task_id FROM planning_contexts WHERE project_id=? AND feature_id=? ORDER BY created_at DESC, id DESC LIMIT 1)
      )
      SELECT inputs.stage, a.id, a.content_hash AS digest FROM inputs, json_each(inputs.refs) AS ref
      JOIN artifacts a ON a.id=json_extract(ref.value,'$.artifactId')
      WHERE a.project_id=? AND a.kind='managed-document-context' AND a.status='ready'`)
      .all(projectId, featureId, projectId, projectId, featureId, projectId) as { stage: string; id: string; digest: string }[];
    if (!refs.length) return [];
    const criteria = session.database.prepare(`SELECT t.id AS taskId, c.value AS criterion FROM tasks t,
      json_each(t.acceptance,'$.criteria') c WHERE t.project_id=? AND t.feature_id=? AND t.kind='coding'
      AND c.value LIKE '[design:%' ORDER BY t.id, c.key`).all(projectId, featureId) as { taskId: string; criterion: string }[];
    const reads = session.database.prepare(`SELECT m.run_id AS runId, m.attempt_id AS attemptId, m.occurred_at AS readAt,
      json_extract(m.source_refs,'$[1]') AS evidence FROM runs r JOIN session_messages m
      ON m.project_id=r.project_id AND m.run_id=r.id WHERE r.project_id=? AND r.feature_id=?
      AND m.kind='message' AND (json_extract(m.source_refs,'$[1]') LIKE 'document:%'
        OR json_extract(m.source_refs,'$[1]') LIKE 'delivered:%')
      ORDER BY m.occurred_at DESC LIMIT 501`).all(projectId, featureId) as
      { runId: string; attemptId: string; readAt: number; evidence: string }[];
    const snapshots = [];
    for (const ref of refs) {
      const artifact = await options.verifier.readVerifiedContent(projectId, ref.id);
      const text = new TextDecoder().decode(artifact.content);
      const data = JSON.parse(text);
      const drift = ref.stage === 'feature' ? await changes(projectId, featureId, text) : null;
      const repository = await options.repositoryRoot(projectId);
      if (data.featureId !== featureId || data.source !== 'managed-project-documents' || artifact.contentHash !== ref.digest)
        throw new Error('managed_document_context_invalid');
      const entries = [];
      for (const doc of data.documents) {
        const key = 'document:' + createHash('sha256').update(doc.path).digest('hex') + ':' + doc.sha256;
        const current = await currentHash(projectId, doc.path, repository).catch(() => null);
        const bindings = (data.designBindings ?? []).filter((binding: import('../../application/design-bindings.js').DesignBinding) => binding.path === doc.path);
        entries.push({ path: doc.path, role: doc.role, version: doc.version ?? null, sha256: doc.sha256, required: doc.required,
          bindings,
          deliveries: reads.slice(0, 500).filter(row => row.evidence === key.replace('document:', 'delivered:')).map(({ evidence, ...identity }) => identity),
          taskIds: data.designBindings ? [...new Set(bindings.map((binding: {taskId:string}) => binding.taskId))] : ref.stage === 'feature' ? [...new Set(criteria.filter(row => row.criterion.startsWith('[design:' + doc.path + '] '))
            .map(row => row.taskId))] : [],
          referencedBy: doc.referencedBy ?? null, changed: current ? current !== doc.sha256 : null,
          reads: reads.slice(0, 500).filter(row => row.evidence === key).map(({ evidence, ...identity }) => identity) });
      }
      snapshots.push({ ...ref, drift, documents: entries, discoveryTruncated: data.discoveryTruncated === true, readsTruncated: reads.length > 500 });
    }
    return snapshots;
  }
  return {
    changes,
    async keepFrozen(principal: unknown, projectId: string, featureId: string, decisionDigest: string) {
      authorize(principal, projectId, true);
      assertTrustedPrincipal(principal);
      requireCapability(principal, 'feature.plan.decide', 'ManagedDocuments.keepFrozen');
      validateStableId(featureId, { operation: 'ManagedDocuments' }, 'featureId');
      if (typeof decisionDigest !== 'string' || !/^[a-f0-9]{64}$/.test(decisionDigest)) throw new Error('managed_document_input_invalid');
      return serialized(async () => {
        const snapshot = (await inspectSnapshots(projectId, featureId)).find(ref => ref.stage === 'feature');
        if (!snapshot?.drift?.changes.length || decisionDigest !== snapshot.drift.decisionDigest) throw new Error('managed_document_changed');
        authorize(principal, projectId, true);
        session.transactWrite('ManagedDocuments.keepFrozen', () => {
          const plan = session.database.prepare('SELECT plan_digest FROM features WHERE project_id=? AND id=?')
            .get(projectId, featureId) as { plan_digest: string } | undefined;
          if (!plan?.plan_digest || plan.plan_digest !== snapshot.drift?.planDigest) throw new Error('managed_document_changed');
          session.database.prepare(`INSERT OR IGNORE INTO document_decisions
            (id,project_id,feature_id,plan_digest,snapshot_digest,principal_id,created_at) VALUES(?,?,?,?,?,?,?)`)
            .run(decisionDigest, projectId, featureId, plan.plan_digest, snapshot.digest, principal.principalId, Date.now());
        });
        return { featureId, decisionDigest, keptFrozen: true };
      });
    },
    async checkSources(principal: unknown, projectId: string, sources: readonly ManagedDocumentSource[]) {
      authorize(principal, projectId, true);
      for (const source of validateManagedDocumentSources(sources)) await files.read(projectId, source.path);
    },
    async locations(principal: unknown, projectId: string, featureId?: string, includeSnapshots = false) {
      authorize(principal, projectId);
      if (featureId !== undefined) {
        validateStableId(featureId, { operation: 'ManagedDocuments' }, 'featureId');
        if (!session.database.prepare('SELECT 1 FROM features WHERE project_id=? AND id=?').get(projectId, featureId)) throw new Error('managed_feature_missing');
      }
      return { schemaVersion: 1 as const, projectId, workingDirectory: await files.ensure(projectId),
        ...(featureId && includeSnapshots ? { snapshots: await inspectSnapshots(projectId, featureId) } : {}),
        ...(featureId === undefined ? {} : { featureId, documents: session.database.prepare(
          'SELECT path,role FROM feature_document_sources WHERE project_id=? AND feature_id=? ORDER BY path').all(projectId, featureId) as ManagedDocumentSource[] }) };
    },
    async writeDraft(principal: unknown, projectId: string, input: { path: string; content: string; expectedHash?: string }) {
      authorize(principal, projectId, true);
      if (!input || Object.keys(input).some(key => !['path', 'content', 'expectedHash'].includes(key)) || typeof input.content !== 'string'
        || input.expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedHash)) throw new Error('managed_document_input_invalid');
      return serialized(() => {
        authorize(principal, projectId, true);
        return files.write(projectId, input.path, input.content, input.expectedHash);
      });
    },
    async capture(principal: unknown, projectId: string, featureId: string) {
      return serialized(() => capture(principal, projectId, featureId));
    },
  };
}
export type ManagedDocuments = ReturnType<typeof createManagedDocuments>;
