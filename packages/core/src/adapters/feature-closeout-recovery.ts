import { createHash, randomUUID } from 'node:crypto';
import { stableStringify } from '../ports/feature-plan.js';
import { StorageError } from '../ports/errors.js';
import { deriveFeatureDispatchResourceSet } from '../ports/feature-resources.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createSqliteFeatureCloseoutContext } from './sqlite/feature-closeout-context.js';
import { createSqliteFeatureCloseoutStopVerifier } from './sqlite/feature-closeout-stop.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import { createSqliteDispatchRecovery } from './sqlite/dispatch-recovery.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';

type Options = Pick<Parameters<typeof assembleFeatureCloseout>[0],
  'session' | 'resources' | 'artifacts' | 'files' | 'processes' | 'publisher' | 'inspectorFor' | 'nowUtcMs'>;

/** Explicit original-Run resume only; stop proof releases the retained generation,
 * while a fresh Feature verification (never old passed flags) authorizes delivery. */
export function createFeatureCloseoutRecovery(options: Options) {
  const { session } = options, db = session.database;
  const atomic = createSqliteAtomicCommandStore(session, options);
  const contexts = createSqliteFeatureCloseoutContext(session, { ...options, allowPausedVerificationRecovery: true });
  const resources = createSqliteFeatureResourceAccess(session, options);
  const artifacts = createArtifactVerifier({ artifacts: options.artifacts, files: options.files,
    limits: { maxReadBytes: 16_000_000 } });
  const pending = new Map<string, Promise<boolean>>();
  const fail = (reason: string): never => { throw new StorageError('conflict', 'FeatureCloseout.recover', reason,
    { details: { reason } }); };
  async function recover(projectId: string, runId: string, expectedRevision: number): Promise<boolean> {
    const eligible = db.prepare(`SELECT 1 FROM feature_closeouts c JOIN runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=? AND c.run_id=? AND c.stage='reconcile_required' AND c.reason='verification_outcome_unknown'
      AND r.status='paused' AND r.reason=c.reason AND r.revision=? AND r.pause_requested_at IS NULL`)
      .get(projectId, runId, expectedRevision);
    if (!eligible) return false;
    const read = (tx: CommandTransaction) => {
      const context = contexts.readInTransaction(tx, projectId, runId);
      if (context.run.revision !== expectedRevision || context.run.status !== 'paused'
        || context.run.reason !== 'verification_outcome_unknown' || context.run.purpose === 'plan') fail('closeout_recovery_stale');
      const ledger = db.prepare('SELECT * FROM feature_closeouts WHERE project_id=? AND run_id=?')
        .get(projectId, runId) as { revision: number; input_digest: string; stage: string; reason: string };
      if (ledger.input_digest !== context.key.inputDigest || ledger.stage !== 'reconcile_required'
        || ledger.reason !== 'verification_outcome_unknown') fail('closeout_recovery_identity_changed');
      const unsafe = db.prepare(`SELECT id FROM attempts WHERE project_id=? AND feature_id=? AND status IN ('preparing','executing','verifying')
        UNION ALL SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id WHERE a.project_id=? AND a.feature_id=?
        UNION ALL SELECT id FROM verification_batches WHERE project_id=? AND feature_id=? AND status='running'
        UNION ALL SELECT id FROM git_operations WHERE project_id=? AND feature_id=? AND (status IN ('pending','unknown') OR delivery_status='pending')
        UNION ALL SELECT id FROM workspace_operations WHERE project_id=? AND feature_id=? AND status IN ('pending','reconcile_required') LIMIT 1`)
        .get(projectId, context.key.featureId, projectId, context.key.featureId, projectId, context.key.featureId,
          projectId, context.key.featureId, projectId, context.key.featureId);
      if (unsafe) fail('closeout_recovery_writer_active');
      const claims = db.prepare(`SELECT * FROM run_dispatch_claims WHERE project_id=? AND feature_id=? AND state<>'released' ORDER BY id`)
        .all(projectId, context.key.featureId) as { id: string; run_id: string; claim_version: number; owner_id: string; host_instance_id: string }[];
      if (claims.length > 1 || claims.some(claim => claim.run_id !== runId)) fail('closeout_recovery_claim_changed');
      const claim = claims[0];
      const slots = db.prepare(`SELECT * FROM execution_slot_claims WHERE project_id=? AND feature_id=? AND state<>'released' ORDER BY id`)
        .all(projectId, context.key.featureId) as { run_id: string; claim_id: string; claim_version: number; owner_id: string; host_instance_id: string }[];
      const leases = claim ? resources.listOwnerInTransaction(projectId, { ownerId: claim.id, ownerVersion: claim.claim_version })
        .filter(lease => lease.state !== 'released') : [];
      const required = deriveFeatureDispatchResourceSet({ projectId, featureId: context.key.featureId, purpose: 'code', batch: context.batch });
      if (claim ? slots.length !== 1 || slots.some(slot => slot.run_id !== runId || slot.claim_id !== claim.id
        || slot.claim_version !== claim.claim_version || slot.owner_id !== claim.owner_id || slot.host_instance_id !== claim.host_instance_id)
        || leases.length !== required.resources.length || required.resources.some(resource => !leases.some(lease =>
          stableStringify(lease.resource) === stableStringify(resource))) : slots.length !== 0) fail('closeout_recovery_resources_changed');
      return { context, ledger, claims, slots, leases };
    };
    const before = atomic.transact('FeatureCloseout.recovery.read', read);
    const frozen = stableStringify(before);
    const assertCurrent = (tx?: CommandTransaction) => {
      if (stableStringify(tx ? read(tx) : atomic.transact('FeatureCloseout.recovery.check', read)) !== frozen)
        fail('closeout_recovery_changed');
    };
    const { context } = before;
    let stopFailure: Readonly<Record<string, unknown>> | null = null;
    const stop = createSqliteFeatureCloseoutStopVerifier({ session, key: context.key,
      token: { signal: new AbortController().signal }, assertLease: () => assertCurrent(), artifacts, processes: options.processes,
      onRejected: facts => { stopFailure = facts; } });
    const anchor = context.anchor;
    const snapshot = options.resources.read({ projectId, attemptId: anchor.id, owner: anchor.owner,
      hostInstanceId: anchor.hostInstanceId, executionVersion: anchor.executionVersion });
    if (!await stop.verify(snapshot)) throw new StorageError('conflict', 'FeatureCloseout.recover', 'closeout_recovery_stop_unconfirmed',
      { details: { reason: 'closeout_recovery_stop_unconfirmed', ...(stopFailure ?? {}) } });
    const inspector = await options.inspectorFor(projectId), workspace = context.workspace;
    const baseline = { repositoryBindingId: workspace.repositoryBindingId, repositoryBindingRevision: workspace.repositoryBindingRevision,
      repoIdentity: workspace.repoIdentity, canonicalPath: workspace.canonicalPath, gitCommonDir: workspace.gitCommonDir!,
      branch: workspace.branch, baseCommit: workspace.baseCommit };
    const first = await inspector.inspect(baseline);
    assertCurrent();
    const second = await inspector.inspect(baseline);
    if (!first.complete || !second.complete
      || stableStringify(verificationCodeIdentity(first)) !== stableStringify(verificationCodeIdentity(second)))
      fail('closeout_recovery_workspace_changed');
    if (!await stop.verify(snapshot)) fail('closeout_recovery_stop_unconfirmed');
    assertCurrent();
    const content = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'closeout-verification-recovery',
      projectId, runId, inputDigest: context.key.inputDigest, stopConfirmed: true,
      priorLedger: before.ledger, claims: before.claims, slots: before.slots, leases: before.leases,
      codeIdentity: verificationCodeIdentity(second), disposition: 'fresh_feature_verification_required' }));
    await options.publisher.publishArtifact({ projectId, kind: 'recovery_evidence', mediaType: 'application/json',
      locator: `recovery/closeout-${runId}-${randomUUID()}.json`,
      expectedHash: createHash('sha256').update(content).digest('hex'), content: [content] });
    atomic.transact('FeatureCloseout.recovery.release', tx => {
      assertCurrent(tx);
      createSqliteDispatchRecovery(session, options).releaseForRun(runId, (options.nowUtcMs ?? Date.now)(), 'closeout_verification_reconciled');
      db.prepare(`UPDATE feature_closeouts SET stage='pending',reason=NULL,evidence_ref=NULL,revision=revision+1
        WHERE project_id=? AND run_id=? AND revision=? AND stage='reconcile_required' AND reason='verification_outcome_unknown'`)
        .run(projectId, runId, before.ledger.revision);
    });
    return true;
  }
  return { recover(projectId: string, runId: string, expectedRevision: number): Promise<boolean> {
    const key = `${projectId}:${runId}:${expectedRevision}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const result = recover(projectId, runId, expectedRevision).finally(() => { pending.delete(key); });
    pending.set(key, result); return result;
  } };
}
