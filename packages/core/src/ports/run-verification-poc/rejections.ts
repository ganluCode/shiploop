import { PublicError } from '../commands.js';
import { EXECUTION_RESUME_REJECTED_REASONS } from '../execution-resume.js';
import { FINALIZATION_RETRY_REJECTED_REASONS } from '../finalization-retry.js';
import type { ModelFactReason } from './contract.js';

export const CONTINUE_REJECTION_CODES = {
  task_revision_conflict: 'conflict', attempt_not_awaiting_verification_release: 'conflict',
  saved_observation_required: 'conflict', settlement_reason_corrupt: 'corrupt_state',
  observation_digest_mismatch: 'conflict', continue_requires_passed_observation: 'conflict',
  verification_batch_identity_mismatch: 'conflict', verification_evidence_stale: 'conflict',
} as const;
export const HOST_STOP_REJECTION_MAPPING = {
  lifecycle_starting: { code: 'not_ready', field: 'reason' },
  stop_in_progress: { code: 'resource_busy', field: 'reasonCode' },
  command_digest_conflict: { code: 'conflict', field: 'reason' },
  quiesce_not_confirmed: { code: 'resource_busy', field: 'reasonCode' },
  stop_teardown_unconfirmed: { code: 'internal', field: 'reason' },
} as const;
export type ModelOperation = 'execution.resume' | 'execution.retryFinal' | 'execution.pause' | 'execution.cancel' | 'task.verification.continue' | 'host.stop';

/** Host owns HostProtocolError/not_ready; Core exports data only, without importing Host. */
export function hostStopRejection(reason: keyof typeof HOST_STOP_REJECTION_MAPPING) {
  const spec = HOST_STOP_REJECTION_MAPPING[reason];
  return { code: spec.code, operation: 'host.stop' as const, details: { [spec.field]: reason } };
}

export function legacyRejection(operation: Exclude<ModelOperation, 'host.stop'>, reason: string): PublicError {
  if ((operation === 'execution.resume' && EXECUTION_RESUME_REJECTED_REASONS.some(value => value === reason))
    || (operation === 'execution.retryFinal' && FINALIZATION_RETRY_REJECTED_REASONS.some(value => value === reason))
    || ((operation === 'execution.pause' || operation === 'execution.cancel') && reason === 'stale_revision')) {
    return new PublicError('conflict', operation, undefined, { details: { reason } });
  }
  if (operation === 'task.verification.continue' && Object.hasOwn(CONTINUE_REJECTION_CODES, reason)) {
    const code = CONTINUE_REJECTION_CODES[reason as keyof typeof CONTINUE_REJECTION_CODES];
    return new PublicError(code, operation, undefined, { details: { reason } });
  }
  return new PublicError('internal', operation, undefined, { details: { reason: 'model_facts_unknown' } });
}

/** Existing services choose their own first failure before this additional consistency guard.
 * Do not globally sort legacy reason enums: prepare and submit intentionally have different order.
 */
export const MODEL_REJECTION_PRIORITY = ['model_facts_conflict', 'model_facts_unknown', 'model_facts_missing'] as const;
export function selectRejection(operation: ModelOperation, legacy: PublicError | null, modelReasons: readonly ModelFactReason[]): PublicError | null {
  if (legacy !== null) return legacy;
  const reason = MODEL_REJECTION_PRIORITY.find(reason => modelReasons.includes(reason));
  return reason === undefined ? null : new PublicError('conflict', operation, undefined, { details: { reason } });
}
