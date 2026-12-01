/** F-015 Phase 场景目录与证据判定。导入不启动 Host、SQLite、Git 或子进程。 */

export type StopScenarioGroup = 'control' | 'cancellation' | 'restart' | 'fencing';
export type PhaseStatus = 'not_run' | 'passed' | 'failed';

export interface StopScenario {
  readonly id: string;
  readonly group: StopScenarioGroup;
  readonly entry: string;
  readonly barriers: readonly string[];
  readonly requiredFacts: readonly string[];
  readonly components: readonly string[];
  readonly phaseStatus: 'not_run';
}

const components = Object.freeze(['Host', 'HostClient', 'Core', 'SQLite', 'Git', 'worktree', 'supervised script process']);
const define = (id: string, group: StopScenarioGroup, barriers: readonly string[], requiredFacts: readonly string[], entry: string): StopScenario =>
  Object.freeze({ id, group, entry, barriers: Object.freeze([...barriers]), requiredFacts: Object.freeze([...requiredFacts]), components, phaseStatus: 'not_run' });

export const STOP_SCENARIOS: readonly StopScenario[] = Object.freeze([
  define('pause-graceful-stop', 'control', ['task-or-verifier-barrier', 'pause-requested', 'allowed-check-and-commit'],
    ['successor-blocked', 'current-task-settled', 'passed-task-not-rerun', 'duplicate-control-idempotent', 'barrier-snapshot'],
    'test/phase/p09/harness-stop-control.test.ts'),
  define('cancel-confirmed', 'cancellation', ['tool-child-active', 'cancel-or-timeout', 'stop-confirmation'],
    ['process-identity', 'confirmed-exit', 'lease-release-after-settlement', 'worktree-files', 'stop-proof'],
    'test/phase/p09/harness-stop-cancellation.test.ts'),
  define('cancel-unknown', 'cancellation', ['tool-child-active', 'cancel-or-timeout', 'stop-probe-unavailable'],
    ['process-identity', 'writer-retained', 'quarantined-lease', 'successor-blocked', 'retained-worktree', 'unknown-stop-proof'],
    'test/phase/p09/harness-stop-cancellation.test.ts'),
  define('host-restart-resume', 'restart', ['durable-write-barrier', 'host-interrupted', 'fresh-host-recovery'],
    ['recovery-before-dispatch', 'explicit-resume-new-attempt', 'auto-new-required-capability', 'history-retained', 'budget-cumulative', 'workspace-retained'],
    'test/phase/p09/harness-stop-restart.test.ts'),
  define('late-result-fencing', 'fencing', ['old-owner-late-result', 'new-generation-claimed', 'late-result-arrives'],
    ['stale-result-rejected', 'new-lease-retained', 'successor-unchanged', 'single-resumed-execution', 'shared-resource-no-overlap'],
    'test/phase/p09/harness-stop-fencing.test.ts'),
]);

export const STOP_PHASE_ENTRIES = Object.freeze([...new Set(STOP_SCENARIOS.map(s => s.entry))]);

export function selectStopScenarios(group: StopScenarioGroup): readonly StopScenario[] {
  const selected = STOP_SCENARIOS.filter(scenario => scenario.group === group);
  if (selected.length === 0) throw new Error('unknown_stop_scenario_group');
  return selected;
}

export interface StopEvidence {
  readonly scenario: string;
  readonly phaseStatus: PhaseStatus;
  readonly cleanup: 'not_run' | 'confirmed' | 'unknown';
  readonly identity: {
    readonly sha: string;
    readonly node: string;
    readonly adapter: string;
    readonly dataRoot: string;
  };
  readonly facts: readonly { readonly kind: string; readonly ref: string; readonly sha256: string }[];
}

export function initialStopEvidence(scenario: string): StopEvidence {
  if (!STOP_SCENARIOS.some(candidate => candidate.id === scenario)) throw new Error('unknown_stop_scenario');
  return Object.freeze({ scenario, phaseStatus: 'not_run', cleanup: 'not_run',
    identity: { sha: '', node: '', adapter: '', dataRoot: '' }, facts: Object.freeze([]) });
}

export function validateStopEvidence(evidence: StopEvidence, read: (ref: string) => Uint8Array,
  hash: (value: string | Uint8Array) => string): void {
  const scenario = STOP_SCENARIOS.find(candidate => candidate.id === evidence.scenario);
  if (!scenario) throw new Error('unknown_stop_scenario');
  if (evidence.phaseStatus === 'not_run') {
    if (evidence.cleanup !== 'not_run') throw new Error('not_run_cleanup_must_be_not_run');
    return;
  }
  if (evidence.phaseStatus !== 'passed' || evidence.cleanup !== 'confirmed') throw new Error('phase_evidence_not_passed');
  if (!/^[a-f0-9]{40,64}$/.test(evidence.identity.sha) || !/^v\d+\.\d+\.\d+$/.test(evidence.identity.node)
    || !evidence.identity.adapter || !evidence.identity.dataRoot) throw new Error('phase_identity_missing');
  const seen = new Set<string>();
  for (const fact of evidence.facts) {
    if (seen.has(fact.kind) || !scenario.requiredFacts.includes(fact.kind) || !/^[a-f0-9]{64}$/.test(fact.sha256)
      || hash(read(fact.ref)) !== fact.sha256) throw new Error('phase_fact_invalid');
    seen.add(fact.kind);
  }
  if (scenario.requiredFacts.some(fact => !seen.has(fact))) throw new Error('phase_fact_missing');
}

export function assertUniquePhaseEntries(entries: readonly string[]): void {
  if (new Set(entries).size !== entries.length || entries.some(entry => !STOP_PHASE_ENTRIES.includes(entry)))
    throw new Error('phase_entry_set_invalid');
  if (entries.length !== 4) throw new Error('phase_entry_set_incomplete');
}
