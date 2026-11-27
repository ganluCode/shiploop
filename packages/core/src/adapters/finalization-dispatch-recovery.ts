import { createHash } from 'node:crypto';
import { stableStringify } from '../ports/feature-plan.js';
import { isFinalizationOnlyRun } from '../ports/finalization-execution.js';
import { deriveFeatureDispatchResourceSet } from '../ports/feature-resources.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createSqliteDispatchRecovery } from './sqlite/dispatch-recovery.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import { createSqliteFeatureCloseoutStopVerifier } from './sqlite/feature-closeout-stop.js';
import type { createSqliteFeatureCloseoutContext } from './sqlite/feature-closeout-context.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';
import type { ArtifactVerifier } from '../application/artifact-verify.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';

type Context = ReturnType<ReturnType<typeof createSqliteFeatureCloseoutContext>['read']>;
type Options = Pick<Parameters<typeof assembleFeatureCloseout>[0],
  'session' | 'resources' | 'processes' | 'publisher' | 'inspectorFor' | 'nowUtcMs'>;

/** A failed closeout can strand a dispatch generation with no coding Attempt of its own. */
export async function recoverHistoricalCloseoutDispatch(options: Options, context: Context,
  artifacts: ArtifactVerifier, assertCurrent: (tx?: CommandTransaction) => void): Promise<void> {
  const { session } = options, db = session.database;
  const atomic = createSqliteAtomicCommandStore(session);
  const resources = createSqliteFeatureResourceAccess(session);
  const readInTransaction = (tx: CommandTransaction) => {
    const runs = [];
    const seen = new Set<string>([context.run.id]);
    let current = tx.getExecutionRun(context.key.projectId, context.run.id);
    while (isFinalizationOnlyRun(current)) {
      const scope = current.inputSnapshot.finalization as { historicalRunId: string };
      if (seen.has(scope.historicalRunId) || seen.size > 8) throw new Error('closeout_recovery_lineage_invalid');
      seen.add(scope.historicalRunId);
      current = tx.getExecutionRun(context.key.projectId, scope.historicalRunId);
      if (current.featureId !== context.key.featureId || current.batchId !== context.batch.id
        || !['failed', 'cancelled', 'succeeded'].includes(current.status)) throw new Error('closeout_recovery_run_active');
      const claims = db.prepare("SELECT * FROM run_dispatch_claims WHERE run_id=? AND state<>'released' ORDER BY id")
        .all(current.id) as { id: string; claim_version: number; project_id: string; feature_id: string; run_id: string;
          owner_id: string; host_instance_id: string }[];
      if (claims.length > 1) throw new Error('closeout_recovery_claim_ambiguous');
      if (!claims.length) continue;
      const ledger = db.prepare('SELECT * FROM feature_closeouts WHERE project_id=? AND run_id=?').get(current.projectId, current.id);
      if (!ledger) throw new Error('closeout_recovery_ledger_missing');
      const unsafe = db.prepare(`SELECT id FROM attempts WHERE run_id=? AND status IN ('preparing','executing','verifying')
        UNION ALL SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id WHERE a.run_id=?
        UNION ALL SELECT id FROM git_operations WHERE project_id=? AND feature_id=? AND status='pending'
        UNION ALL SELECT id FROM workspace_operations WHERE project_id=? AND feature_id=? AND status='pending' LIMIT 1`)
        .get(current.id, current.id, current.projectId, current.featureId, current.projectId, current.featureId);
      if (unsafe) throw new Error('closeout_recovery_writer_active');
      const claim = claims[0]!;
      if (claim.project_id !== current.projectId || claim.feature_id !== current.featureId) throw new Error('closeout_recovery_claim_changed');
      const leases = resources.listOwnerInTransaction(current.projectId, { ownerId: claim.id, ownerVersion: claim.claim_version })
        .filter(lease => lease.state !== 'released');
      const expected = deriveFeatureDispatchResourceSet({ projectId: current.projectId, featureId: current.featureId,
        purpose: 'code', batch: tx.getExecutionBatch(current.projectId, current.batchId) });
      if (leases.length !== expected.resources.length || expected.resources.some(resource => !leases.some(lease =>
        stableStringify(lease.resource) === stableStringify(resource)))) throw new Error('closeout_recovery_resources_changed');
      const slots = db.prepare('SELECT * FROM execution_slot_claims WHERE claim_id=? ORDER BY id').all(claim.id) as {
        project_id: string; feature_id: string; run_id: string; claim_version: number; owner_id: string;
        host_instance_id: string; state: string;
      }[];
      if (slots.length !== 1 || slots.some(slot => slot.project_id !== claim.project_id || slot.feature_id !== claim.feature_id
        || slot.run_id !== claim.run_id || slot.claim_version !== claim.claim_version || slot.owner_id !== claim.owner_id
        || slot.host_instance_id !== claim.host_instance_id || !['held', 'quarantined'].includes(slot.state)))
        throw new Error('closeout_recovery_slot_changed');
      runs.push({ run: current, claims, leases, slots, ledger });
    }
    return runs;
  };
  const read = () => atomic.transact('Finalization.dispatchRecovery.read', readInTransaction);
  const before = read();
  if (!before.length) return;
  const frozen = stableStringify(before);
  const check = () => { assertCurrent(); if (stableStringify(read()) !== frozen) throw new Error('closeout_recovery_changed'); };
  const anchor = context.anchor;
  const stop = createSqliteFeatureCloseoutStopVerifier({ session, key: context.key,
    token: { signal: new AbortController().signal }, assertLease: check, artifacts, processes: options.processes });
  if (!await stop.verify(options.resources.read({ projectId: context.key.projectId, attemptId: anchor.id,
    owner: anchor.owner, hostInstanceId: anchor.hostInstanceId, executionVersion: anchor.executionVersion })))
    throw new Error('closeout_recovery_stop_unconfirmed');
  const inspector = await options.inspectorFor(context.key.projectId);
  const workspace = context.workspace;
  const inspection = await inspector.inspect({ repositoryBindingId: workspace.repositoryBindingId,
    repositoryBindingRevision: workspace.repositoryBindingRevision, repoIdentity: workspace.repoIdentity,
    canonicalPath: workspace.canonicalPath, gitCommonDir: workspace.gitCommonDir!, branch: workspace.branch, baseCommit: workspace.baseCommit });
  check();
  if (!inspection.complete || inspection.repository.headCommit !== workspace.headCommit || inspection.codeDigest !== workspace.codeDigest)
    throw new Error('closeout_recovery_workspace_changed');
  const content = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'closeout-dispatch-recovery',
    projectId: context.key.projectId, runId: context.run.id, historicalRunIds: before.map(item => item.run.id),
    inputDigest: context.key.inputDigest, stopConfirmed: true, claims: before }));
  await options.publisher.publishArtifact({ projectId: context.key.projectId, kind: 'recovery_evidence', mediaType: 'application/json',
    expectedHash: createHash('sha256').update(content).digest('hex'), locator: `recovery/closeout-${context.run.id}.json`, content: [content] });
  check();
  atomic.transact('Finalization.dispatchRecovery.release', tx => {
    assertCurrent(tx);
    if (stableStringify(readInTransaction(tx)) !== frozen) throw new Error('closeout_recovery_changed');
    for (const item of before) createSqliteDispatchRecovery(session).releaseForRun(item.run.id,
      (options.nowUtcMs ?? Date.now)(), 'terminal_closeout_reconciled');
  });
}
