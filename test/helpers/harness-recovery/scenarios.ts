import { createFaultBarrier } from '../harness-faults/scenarios.ts';
export type RecoveryGroup = 'timeout' | 'orphan' | 'lease' | 'git';
export interface RecoveryScenario { id: string; group: RecoveryGroup; triggers: readonly string[]; facts: readonly string[]; components: readonly string[] }
export const RECOVERY_SCENARIOS: readonly RecoveryScenario[] = Object.freeze([
  define('timeout-escalation', 'timeout', ['writers-ready', 'deadline-expired'], ['group-stopped', 'exit-duration', 'release-after-finalize']),
  define('duplicate-cancel-complete', 'timeout', ['cancel/result-ready'], ['one-settlement', 'accepted-keeps-lease', 'usage-retained']),
  define('runner-orphan', 'orphan', ['writers-ready', 'runner-killed'], ['orphan-writing', 'persistent-identity', 'sentinel-unharmed', 'unknown-keeps-lease', 'explicit-recovery']),
  define('host-loss', 'orphan', ['writers-ready', 'test-host-terminated'], ['orphan-writing', 'persistent-identity', 'sentinel-unharmed', 'unknown-keeps-lease', 'explicit-recovery']),
  define('identity-uncommitted', 'orphan', ['identity-rejected'], ['command-not-executed', 'unstarted-vs-unknown']),
  define('lease-late-result', 'lease', ['writer-advancing', 'clock-expired', 'late-result-held'], ['sqlite-owner-version', 'competitor-blocked', 'forged-stale-proof-rejected', 'budget-history-retained']),
  define('audit-cleanup-failure', 'lease', ['required-evidence-rejected', 'cleanup-rejected'], ['unknown-keeps-lease', 'failed-scene-retained']),
  define('git-lock-recovery', 'git', ['holder-entered', 'contender-busy', 'holder-released'], ['no-overlap', 'unknown-native-drift-retained', 'exact-stopped-owner-only', 'files-refs-preserved', 'no-model-under-lock']),
]);
function define(id: string, group: RecoveryGroup, triggers: string[], facts: string[]): RecoveryScenario {
  return Object.freeze({ id, group, triggers: Object.freeze(triggers), facts: Object.freeze(facts),
    components: Object.freeze(['Core', 'SQLite', 'Git', 'Host', 'CommandProcessPort', 'script parent/child']) });
}
export const createRecoveryBarrier = createFaultBarrier;
export function selectRecoveryGroup(group: string): readonly RecoveryScenario[] {
  const selected = RECOVERY_SCENARIOS.filter(s => s.group === group);
  if (!selected.length) throw new Error('unknown_group');
  return selected;
}
export function validateFaultParameters(input: {deadlineMs: number; graceMs: number; stopMs: number}) {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 3
    || !['deadlineMs', 'graceMs', 'stopMs'].every(key => Object.hasOwn(input, key))
    || Object.values(input).some(n => !Number.isSafeInteger(n) || n <= 0 || n > 600_000)
    || input.graceMs + input.stopMs >= input.deadlineMs) throw new Error('invalid_fault_parameters');
  return Object.freeze({...input});
}
export const NODE_DIMENSIONS = ['^22.19.0', '^24.14.1', '^26.7.0'] as const;
export function initialRecoveryMatrix() {
  return RECOVERY_SCENARIOS.flatMap(s => NODE_DIMENSIONS.map(node => ({ scenario: s.id, node,
    platform: 'darwin', status: 'not_run', evidence: [] as unknown[],
    entry: `test/phase/p09/harness-recovery-${s.group}.test.ts` })));
}
export interface RecoveryEnvelope { sha: string; node: string; platform: string; runtime: string; authorizationDigest: string; scenario: string;
 cleanup: 'confirmed' | 'unknown'; evidence: readonly {fact: string; ref: string; sha256: string}[] }
export function aggregateRecoveryEvidence(input: RecoveryEnvelope) {
  const scenario = RECOVERY_SCENARIOS.find(s => s.id === input.scenario);
  if (!scenario) throw new Error('unknown_scenario');
  if (!/^[a-f0-9]{40,64}$/.test(input.sha) || !/^[a-f0-9]{64}$/.test(input.authorizationDigest)
    || input.runtime !== 'script') throw new Error('identity_missing');
  const version = /^v(22|24|26)\.(\d+)\.(\d+)$/.exec(input.node);
  const minimum = {22: [19, 0], 24: [14, 1], 26: [7, 0]} as const;
  const floor = version ? minimum[Number(version[1]) as 22 | 24 | 26] : undefined;
  if (input.platform !== 'darwin' || !floor || !version
    || Number(version[2]) < floor[0] || (Number(version[2]) === floor[0] && Number(version[3]) < floor[1]))
    throw new Error('unsupported_dimension');
  if (input.cleanup !== 'confirmed') throw new Error('cleanup_unknown');
  const seen = new Set<string>();
  for (const e of input.evidence) {
    if (seen.has(e.fact)) throw new Error('evidence_duplicate');
    if (!scenario.facts.includes(e.fact) || !e.ref || !/^[a-f0-9]{64}$/.test(e.sha256)) throw new Error('evidence_invalid');
    seen.add(e.fact);
  }
  if (scenario.facts.some(fact => !seen.has(fact))) throw new Error('evidence_missing');
  return Object.freeze({...input, evidence: Object.freeze(input.evidence.map(e => Object.freeze({...e}))), status: 'passed' as const});
}
