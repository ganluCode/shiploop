import { StorageError } from '../errors.js';
import { projectRun, projectVerification } from './compatibility.js';
import type { FactIdentity, ModelDecision, RunProjectionFacts, RunState, VerificationProjectionFacts, VerificationState } from './contract.js';
export interface TransitionFacts {
  identity: FactIdentity;
  run: RunProjectionFacts;
  verification?: VerificationProjectionFacts;
}
export function assertModelTransition<S extends RunState | VerificationState, R extends string>(
  expected: FactIdentity, readCurrent: () => TransitionFacts, domain: 'run' | 'verification', target: S,
  decide: (facts: TransitionFacts) => ModelDecision<S, R>,
): ModelDecision<S, R> {
  const reject = (reason: string): never => { throw new StorageError('conflict', 'execution.model', 'Model consistency rejected', { details: { reason } }); };
  const current = readCurrent();
  // Explicit keys prevent omitted/extra caller fields from changing identity semantics.
  const keys = ['projectId', 'featureId', 'batchId', 'runId', 'runRevision', 'attemptId', 'executionVersion',
    'owner', 'hostInstanceId', 'verificationBatchId', 'verificationRevision', 'codeDigest', 'policyDigest', 'environmentDigest'] as const;
  for (const key of keys) {
    if (current.identity[key] === undefined || current.identity[key] !== expected[key]) reject('model_facts_conflict');
  }
  for (const revision of [current.identity.runRevision, current.identity.executionVersion, current.identity.verificationRevision]) {
    if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) reject('model_facts_unknown');
  }
  const refs = current.identity.evidenceRefs;
  if (!Array.isArray(refs) || refs.length > 256 || refs.some(ref => typeof ref !== 'string' || !ref || ref.length > 2048)
    || JSON.stringify(refs) !== JSON.stringify(expected.evidenceRefs)) reject('model_facts_conflict');
  if (current.identity.attemptId !== null && (!current.identity.owner || !current.identity.hostInstanceId || current.identity.executionVersion === null)) reject('model_facts_missing');
  if ((current.identity.verificationBatchId === null) !== (current.identity.verificationRevision === null)) reject('model_facts_conflict');
  if (current.run.run?.id !== current.identity.runId) reject('model_facts_conflict');
  const projection = domain === 'run' ? projectRun(current.run)
    : current.verification === undefined ? null : projectVerification(current.verification);
  if (projection === null) return reject('model_facts_missing');
  if (projection.kind === 'rejected') return reject(projection.reason);
  const decision = decide(current); // Model exceptions propagate; never fall back to a write.
  if (decision.kind !== 'allowed') return reject(decision.reason);
  if (decision.source !== projection.value.state || decision.target !== target) reject('model_facts_conflict');
  return decision;
}
