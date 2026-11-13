import { featureCheckRefs, validateConfirmedTaskVerificationPolicy } from '../ports/task-verification-policy.js';
import type { VerificationPlan } from '../ports/verification-plan.js';
import { buildVerificationPlan } from './verification-plan.js';

/** Select the whole approved Feature scope, not the project-wide fallback. */
export function buildFeatureCloseoutPlan(policy: unknown, featureCheckKeys?: readonly string[], featureId?: string): VerificationPlan {
  const unavailable: VerificationPlan = { status: 'inconclusive', mode: 'full_fallback', affectedModules: [], coveredModules: [],
    selectedCheckKeys: [], selectedChecks: [], unselectedCheckKeys: [], reasonCode: 'feature_scope_unavailable',
    reason: 'Explicit Feature check scope is required', candidateDigest: null, candidateRejection: null };
  try {
    const confirmed = validateConfirmedTaskVerificationPolicy(policy, { operation: 'FeatureCloseout.plan' });
    const allowed = featureCheckRefs(confirmed, featureId);
    if (!allowed.length || !featureCheckKeys?.length) return unavailable;
    if (new Set(featureCheckKeys).size !== featureCheckKeys.length || featureCheckKeys.some(ref => !allowed.includes(ref))) return { ...unavailable, status: 'error' };
    const refs = allowed.filter(ref => featureCheckKeys.includes(ref));
    const checks = refs.map(ref => confirmed.checkDefinitions!.find(check => check.checkKey === ref)!);
    return { ...unavailable, status: 'ready', reasonCode: 'feature_scope_configured', reason: 'Confirmed Feature-local check scope',
      selectedCheckKeys: refs, selectedChecks: checks.map(check => ({ ...check, argv: [...check.argv], requirementRefs: [...check.requirementRefs] })),
      unselectedCheckKeys: confirmed.checkDefinitions!.filter(check => !refs.includes(check.checkKey)).map(check => check.checkKey) };
  } catch { return { ...unavailable, status: 'error' }; }
}

/** Integration runs before successor code exists; select only delivered inputs. */
export function buildPredecessorCheckPlan(policy: unknown, predecessorIds: readonly string[]): VerificationPlan {
  const confirmed = validateConfirmedTaskVerificationPolicy(policy ?? {}, { operation: 'Integration.checkPlan' });
  const plans = predecessorIds.map(id => buildFeatureCloseoutPlan(confirmed, featureCheckRefs(confirmed, id), id));
  const failed = plans.find(plan => plan.status !== 'ready');
  if (failed) return failed;
  if (!plans.length) return buildFeatureCloseoutPlan(confirmed);
  const checks = [...new Map(plans.flatMap(plan => plan.selectedChecks).map(check => [check.checkKey, check])).values()];
  const refs = checks.map(check => check.checkKey);
  return { ...plans[0], selectedChecks: checks, selectedCheckKeys: refs,
    unselectedCheckKeys: confirmed.checkDefinitions!.filter(check => !refs.includes(check.checkKey)).map(check => check.checkKey) };
}

/** A merge must exercise explicitly confirmed cross-module wiring, without a project-wide fallback. */
export function buildPhaseIntegrationCheckPlan(policy: unknown, phaseId: string, leafIds: readonly string[]): VerificationPlan {
  const confirmed=validateConfirmedTaskVerificationPolicy(policy ?? {},{operation:'PhaseIntegration.checkPlan'});
  const base=buildPredecessorCheckPlan(confirmed,leafIds);
  const refs=confirmed.phaseChecksByPhase?.[phaseId];
  if(base.status!=='ready')return base;
  if(!refs?.length)return {...base,status:'inconclusive',selectedChecks:[],selectedCheckKeys:[],reasonCode:'phase_integration_checks_missing',reason:'Explicit cross-module integration checks are required'};
  const checks=[...new Map([...base.selectedChecks,...refs.map(ref=>confirmed.checkDefinitions!.find(check=>check.checkKey===ref)!)].map(check=>[check.checkKey,check])).values()];
  const keys=checks.map(check=>check.checkKey);
  return {...base,selectedChecks:checks,selectedCheckKeys:keys,unselectedCheckKeys:confirmed.checkDefinitions!.filter(check=>!keys.includes(check.checkKey)).map(check=>check.checkKey)};
}
