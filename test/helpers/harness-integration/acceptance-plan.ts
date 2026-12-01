/** Import-safe selection only: no Runtime, Host, Git or SQLite is opened here. */
export const ACCEPTANCE_RUN_SCENARIOS = ['push-enabled', 'push-disabled', 'verification-failed', 'manual-gate'] as const;
/** Supplemental existing protocol windows retain their own assertions and resource owners.
 * They do not replace a same-identity full P09 Phase run or native CLI/model evidence. */
export const ACCEPTANCE_CHECKS = [
  { id: 'feature-check-repair', file: 'test/modules/execution/feature-closeout-default.test.ts',
    pattern: 'repairs the failed Feature check', minimum: 3,
    facts: ['feature-check-failure', 'authorized-repair', 'passed-tasks-not-replayed'] },
  { id: 'commit-receipt-replay', file: 'test/modules/verification/task-commit-recovery.test.ts',
    pattern: 'lost-commit-receipt', minimum: 1,
    facts: ['real-git-commit', 'lost-receipt', 'no-new-runtime'] },
  { id: 'push-publication-recovery', file: 'test/modules/verification/task-push-recovery.test.ts',
    pattern: 'legacy environment=false', minimum: 1,
    facts: ['temporary-bare-remote', 'rejection', 'publication-only-retry', 'stale-revision-rejection'] },
  { id: 'phase-scope-gates', file: 'test/modules/delivery/p05-9-f008-batch-delivery-vertical.test.ts',
    pattern: 'case:vertical-', minimum: 4,
    facts: ['fixed-member-range', 'failed-leaf-gate', 'conflict-gate', 'scope-coverage', 'approval'] },
  { id: 'finalization-replay', file: 'test/modules/delivery/retry/p09-2-finalization-closeout.test.ts',
    pattern: 'case:', minimum: 7,
    facts: ['manual-wait-preserved', 'no-check-replay', 'no-new-runtime', 'receipt-reconciliation'] },
] as const;

/** Matrix completeness is a planning view, never authority to declare the Phase passed. */
export function acceptanceCoverage(outcomes: Readonly<Record<string, string>>) {
  const ids: readonly string[] = [...ACCEPTANCE_RUN_SCENARIOS, ...ACCEPTANCE_CHECKS.map(c => c.id)];
  const missing = ids.filter(id => outcomes[id] !== 'passed');
  const values = Object.values(outcomes);
  const status = Object.keys(outcomes).some(id => !ids.includes(id)) || values.some(v => !['passed', 'failed', 'not_run'].includes(v))
    ? 'invalid' : values.includes('failed') ? 'failed'
      : values.length === 0 || values.every(v => v === 'not_run') ? 'not_run'
        : missing.length ? 'incomplete' : 'collected';
  return { status, missing, phaseAccepted: false as const, nativeRuntimeEvidence: 'not_run' as const };
}
