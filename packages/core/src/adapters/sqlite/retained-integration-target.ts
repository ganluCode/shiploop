import type { SqliteStorageSession } from './session.js';
import type { FeatureDependencyRecord } from '../../ports/feature-dag.js';
import { stableStringify } from '../../ports/feature-plan.js';
import { createHash } from 'node:crypto';
import { StorageError } from '../../ports/errors.js';

/** A replacement authorization continues the same Feature lineage, not the source checkout's new HEAD. */
export function readRetainedIntegrationTarget(session: SqliteStorageSession, input: {
  projectId: string; phaseId: string; featureId: string; planDigest: string | null;
  repoIdentity: string;
  dependencies: readonly FeatureDependencyRecord[];
}): string | null {
  const row = session.database.prepare(`SELECT r.input_snapshot,r.status,b.phase_id FROM runs r
    JOIN execution_batches b ON b.id=r.batch_id WHERE r.project_id=? AND r.feature_id=? AND r.purpose='execute'
    ORDER BY r.created_at DESC,r.id DESC LIMIT 1`).get(input.projectId,input.featureId) as {
      input_snapshot: string; status: string; phase_id: string;
    } | undefined;
  if (!row || !['cancelled','failed','succeeded'].includes(row.status) || row.phase_id !== input.phaseId) return null;
  const snapshot = JSON.parse(row.input_snapshot);
  const auth = snapshot.integrationAuthorization;
  if (!auth || snapshot.planDigest !== input.planDigest) return null;
  const { authorizationDigest, ...material } = auth;
  if (createHash('sha256').update(stableStringify(material)).digest('hex') !== authorizationDigest
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(auth.targetBaseline)) {
    throw new StorageError('corrupt','ExecutionPreview.retainedTarget','Invalid retained authorization');
  }
  const dependencies = input.dependencies.filter(edge=>edge.featureId===input.featureId)
    .map(edge=>({featureId:edge.featureId,dependsOnId:edge.dependsOnId,revision:edge.revision??1}));
  const edges = (items: typeof dependencies) => items.map(edge=>stableStringify(edge)).sort();
  const binding = session.database.prepare('SELECT id,binding_revision FROM repository_bindings WHERE project_id=? AND repo_identity=?')
    .get(input.projectId,input.repoIdentity) as {id:string;binding_revision:number}|undefined;
  if (!binding || auth.repositoryBindingId !== binding.id || auth.repositoryBindingRevision !== binding.binding_revision
    || auth.repoIdentity !== input.repoIdentity || !Array.isArray(auth.dependencies)
    || stableStringify(edges(auth.dependencies)) !== stableStringify(edges(dependencies))) return null;
  return auth.targetBaseline;
}
