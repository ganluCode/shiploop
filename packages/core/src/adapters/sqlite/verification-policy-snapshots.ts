import { mergeEffectiveSettings } from '../../application/effective-settings.js';
import { computeFeatureCheckPolicyDigest } from '../../ports/plan-approval-verification.js';
import type { VerificationPolicyV2 } from '../../ports/settings-schema.js';
import type { SqliteStorageSession } from './session.js';
import { StorageError } from '../../ports/errors.js';

function available(session: SqliteStorageSession): boolean {
  return session.database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='verification_policy_snapshots'").get() !== undefined;
}

/** Capture the OLD effective policy before a settings CAS, in the same transaction.
 * A failed CAS rolls this back. No approval or frozen Run is rewritten. */
export function rememberVerificationPolicies(session: SqliteStorageSession, projectId?: string): void {
  if (!session.database.inTransaction) throw new TypeError('policy_snapshot_requires_transaction');
  if (!available(session)) return;
  const db = session.database;
  const global = db.prepare('SELECT revision,payload FROM global_settings LIMIT 1').get() as {revision:number;payload:string}|undefined;
  const projects = db.prepare(`SELECT project_id,revision,payload FROM project_settings${projectId ? ' WHERE project_id=?' : ''}`)
    .all(...(projectId ? [projectId] : [])) as {project_id:string;revision:number;payload:string}[];
  const scopes = [undefined, ...projects];
  for (const local of scopes) {
    const policy = mergeEffectiveSettings({
      global: global ? {scopeRevision:global.revision,payload:JSON.parse(global.payload)} : null,
      project: local ? {scopeRevision:local.revision,payload:JSON.parse(local.payload)} : null,
    }).policies.verification?.value;
    if (policy) db.prepare('INSERT OR IGNORE INTO verification_policy_snapshots (digest,payload) VALUES (?,?)')
      .run(computeFeatureCheckPolicyDigest(policy), JSON.stringify(policy));
  }
}

export function readVerificationPolicySnapshot(session: SqliteStorageSession, digest: string | null): VerificationPolicyV2 | undefined {
  if (!digest || !available(session)) return undefined;
  const row = session.database.prepare('SELECT payload FROM verification_policy_snapshots WHERE digest=?').get(digest) as {payload:string}|undefined;
  if (!row) return undefined;
  const policy = JSON.parse(row.payload) as VerificationPolicyV2;
  if (computeFeatureCheckPolicyDigest(policy) !== digest) throw new StorageError('corrupt','PlanStore.readApproval','Policy snapshot digest mismatch');
  return policy;
}
