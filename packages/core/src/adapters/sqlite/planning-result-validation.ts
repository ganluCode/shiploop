import type { SqliteStorageSession } from './session.js';
import type { ArtifactVerifier } from '../../application/artifact-verify.js';
import { checkPlanningTestBindings } from '../../application/work-tool-channel.js';
import { mergeEffectiveSettings } from '../../application/effective-settings.js';
import { computeFeatureCheckPolicyDigest } from '../../ports/plan-approval-verification.js';
import { PlanningTestRegistrationError } from '../../application/planning-test-registration.js';
import { validatePlanningCandidatePayload } from '../../ports/planning-candidates.js';
import { PLANNING_VALIDATION_PRINCIPAL, PLANNING_DIAGNOSTIC_PRINCIPAL, savePlanningJournal,
  type PlanningResultValidation } from '../../application/planning-result-validation.js';
import { createSqliteAtomicCommandStore } from './atomic-commands.js';

export interface PlanningValidationIdentity {
  readonly projectId: string; readonly runId: string; readonly taskId: string;
  readonly attemptId: string; readonly executionVersion: number;
}

export function createPlanningResultValidator(session: SqliteStorageSession, verifier: Pick<ArtifactVerifier, 'readVerifiedContent'>,
  now: () => number) {
  const atomic = createSqliteAtomicCommandStore(session, { nowUtcMs: now });
  return async (identity: PlanningValidationIdentity): Promise<PlanningResultValidation> => {
    const existing = atomic.findReceipt(PLANNING_VALIDATION_PRINCIPAL, identity.attemptId);
    if (existing?.status === 'completed') return (existing.result as { validation: PlanningResultValidation }).validation;
    const context = atomic.transact('PlanningResult.read', tx => tx.getPlanningContextByRun(identity.projectId, identity.runId));
    let candidate: ReturnType<typeof validatePlanningCandidatePayload> | undefined;
    let artifactFailed = false;
    if (context?.candidateArtifactRef) {
      try {
        const content = await verifier.readVerifiedContent(identity.projectId, context.candidateArtifactRef.artifactId);
        if (content.contentHash !== context.candidateArtifactRef.contentHash) throw new Error('identity');
        candidate = validatePlanningCandidatePayload(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content.content)),
          { operation: 'PlanningResult.validate' });
        if (candidate.projectId !== identity.projectId || candidate.runId !== identity.runId
          || candidate.candidateId !== context.candidateId || candidate.featureId !== context.featureId
          || candidate.candidateDigest !== context.candidateDigest) throw new Error('identity');
      } catch { artifactFailed = true; }
    }
    return atomic.transact('PlanningResult.validate', tx => {
      const replay = tx.findReceipt(PLANNING_VALIDATION_PRINCIPAL, identity.attemptId);
      if (replay?.status === 'completed') return (replay.result as { validation: PlanningResultValidation }).validation;
      const fresh = tx.getPlanningContextByRun(identity.projectId, identity.runId);
      const global = tx.getGlobalSettingsOrNull(); const project = tx.getProjectSettingsOrNull(identity.projectId);
      const policy = mergeEffectiveSettings({ global: global && { scopeRevision: global.revision, payload: global.payload },
        project: project && { scopeRevision: project.revision, payload: project.payload } }).policies.verification?.value;
      const policyDigest = computeFeatureCheckPolicyDigest(policy);
      let validation: PlanningResultValidation;
      if (!fresh || fresh.planningTaskId !== identity.taskId || fresh.candidateId !== context?.candidateId
        || fresh.candidateArtifactRef?.artifactId !== context?.candidateArtifactRef?.artifactId) {
        validation = { outcome: 'blocked', reason: 'planning_context_changed', policyDigest };
      } else if (artifactFailed) validation = { outcome: 'blocked', reason: 'planning_candidate_invalid', policyDigest };
      else if (candidate) {
        try { checkPlanningTestBindings(tx, candidate); validation = { outcome: 'passed', reason: 'planning_candidate_valid', policyDigest }; }
        catch (error) {
          if (!(error instanceof PlanningTestRegistrationError)) throw error;
          validation = { outcome: 'blocked', reason: error.reason, field: `taskVerification.${error.taskId}`, policyDigest };
        }
      } else {
        const row = session.database.prepare(`SELECT result_json FROM command_receipts WHERE principal_id=? AND project_id=?
          AND json_extract(result_json,'$.attemptId')=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
          .get(PLANNING_DIAGNOSTIC_PRINCIPAL, identity.projectId, identity.attemptId) as { result_json: string } | undefined;
        const diagnostic = row ? JSON.parse(row.result_json) as { reason: string; field?: string } : undefined;
        const reason = diagnostic?.reason ?? 'planning_candidate_missing';
        validation = { outcome: reason === 'planning_test_runner_not_configured' ? 'blocked' : 'content_failure', reason,
          ...(diagnostic?.field ? { field: diagnostic.field } : {}), policyDigest };
      }
      savePlanningJournal(tx, PLANNING_VALIDATION_PRINCIPAL, identity.attemptId, identity.projectId,
        { ...identity, validation }, now());
      return validation;
    });
  };
}
