/** F-010: frozen Phase requirements and local predicates, never a dispatch/merge engine. */
export const DAG_PHASE_SCENARIOS = ([
  ['serial', ['default-capacity-one', 'B-waits-while-A-held']],
  ['overlap', ['approved-product-capacity-two', 'both-start-before-either-release']],
  ['contention', ['duplicate-scan-and-command-replay', 'single-attempt', 'only-lease-owner-writes', 'git-common-dir-lock', 'sqlite-git-worktree-identity']],
  ['conflict', ['C-blocked', 'branches-and-worktrees-retained', 'unmerged-index-and-conflict-content', 'no-model-merge']],
  ['dependency-failed', ['failed-A-blocks-C', 'B-result-retained']],
  ['verification-failed', ['combined-verification-blocks-C', 'failure-evidence-retained']],
  ['pause-A', ['A-paused-at-barrier', 'B-continues', 'B-files-and-lease-unchanged']],
  ['cancel-A', ['A-stopped-confirmed', 'B-continues', 'C-blocked']],
  ['stale-owner', ['old-owner-fenced', 'late-success-rejected', 'new-integration-unchanged']],
  ['merge-replay', ['inspect-git-before-retry', 'same-parents-and-tree', 'no-extra-merge']],
  ['lost-receipt', ['inspect-git-before-retry', 'reconstructed-receipt', 'no-extra-merge']],
] as const).map(([id, assertions]) => ({
  id: `dag-${id}` as const, group: 'concurrency-dag' as const, status: 'not_run' as const,
  entry: 'test/phase/p09/harness-concurrency-integration.test.ts',
  scope: 'phase-required', assertions,
  facts: ['sqlite', 'git', 'host', 'worktrees', 'barriers', 'processes', 'verification', 'operation-journal'],
  route: ['CLI', 'Host', 'Core', 'codex_cli/claude_code-offline'],
  dataRoot: 'temporary-only', sqliteAccess: 'read-only', mergeMode: 'deterministic-no-model',
  gitAgent: 'existing-authorization-and-budget-only; live-repair-separately-authorized',
  codingFeatureConcurrencyAuthorized: false,
}));

export const DAG_REGRESSION_CHECKS = [
  { id: 'f010-dispatch-admission', caseId: 'contention', file: 'test/modules/scheduling/p05-4-f003-concurrent-dispatch.test.ts',
    pattern: 'case:approved-', minimum: 2, facts: ['approved-capacity', 'single-slot-owner'] },
  { id: 'f010-dag-normal', caseId: 'overlap', file: 'test/modules/acceptance/p05-10-f003-normal-flow.test.ts',
    pattern: 'case:p05-f003-', minimum: 2, facts: ['C-waits-for-integration', 'fixed-inputs', 'real-git-leaves'] },
  { id: 'f010-resource-faults', caseId: 'contention', file: 'test/modules/acceptance/p05-10-f004-fault-matrix.test.ts',
    pattern: 'case:f004-', minimum: 6, facts: ['default-capacity', 'resource-exclusion', 'single-attempt', 'old-owner-fenced', 'quarantine'] },
  { id: 'f010-git-normal', caseId: 'overlap', file: 'test/modules/acceptance/p05-10-f005-git-integration.test.ts',
    pattern: 'case:f005-fixed-order-and-verification', minimum: 1, facts: ['real-parents', 'A-B-content', 'integration-verification'] },
  { id: 'f010-git-conflict', caseId: 'conflict', file: 'test/modules/acceptance/p05-10-f005-git-integration.test.ts',
    pattern: 'case:f005-conflict-retains-scoped-facts', minimum: 1, facts: ['unmerged-index', 'conflict-content', 'worktree-retained'] },
  { id: 'f010-git-verification', caseId: 'verification-failed', file: 'test/modules/acceptance/p05-10-f005-git-integration.test.ts',
    pattern: 'case:f005-verification-failure-stays-blocked', minimum: 1, facts: ['verification-failed', 'failed-evidence-retained'] },
  { id: 'f010-git-receipt', caseId: 'lost-receipt', file: 'test/modules/acceptance/p05-10-f005-git-integration.test.ts',
    pattern: 'case:f005-.*(receipt|reconcil)', minimum: 1, facts: ['git-facts-reconciled', 'no-extra-merge'] },
  { id: 'f010-git-agent-boundary', caseId: 'conflict', file: 'test/modules/acceptance/p05-10-f005-git-integration.test.ts',
    pattern: 'case:f005-git-agent-bounded-authorization', minimum: 1, facts: ['authorized-scope', 'bounded-budget', 'no-model'] },
] as const;

export interface DagBaseline {
  readonly base: string;
  readonly inputs: { readonly A: string; readonly B: string };
  readonly files: Readonly<Record<string, string>>;
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const oid = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

/** Collector order is the start/release barrier acknowledgement order, not wall time. */
export function assertDagBarriers(mode: 'serial' | 'overlap', raw: unknown): void {
  const fail = (): never => { throw Error('dag_barrier_invalid'); };
  if (!Array.isArray(raw)) return fail();
  const state = { A: 'new', B: 'new' };
  const started = { A: -1, B: -1 }, released = { A: -1, B: -1 };
  let waiting = false;
  for (const [index, item] of raw.entries()) {
    if (!record(item) || (item.feature !== 'A' && item.feature !== 'B')) return fail();
    const feature = item.feature;
    if (item.event === 'started' && state[feature] === 'new') {
      state[feature] = 'held'; started[feature] = index;
    } else if (item.event === 'released' && state[feature] === 'held') {
      state[feature] = 'released'; released[feature] = index;
    } else if (item.event === 'waiting' && mode === 'serial' && feature === 'B' && state.A === 'held' && state.B === 'new') {
      waiting = true;
    } else return fail();
  }
  if (state.A !== 'released' || state.B !== 'released') return fail();
  if (mode === 'serial' ? !waiting || started.B <= released.A
    : Math.max(started.A, started.B) >= Math.min(released.A, released.B)) return fail();
}

/** Expected commits come from frozen predecessor deliveries, never latest branch heads.
 * This checks collected facts only; passing it cannot grant delivery or Phase approval. */
export function assertDagBaseline(expected: DagBaseline, raw: unknown): void {
  const fail = (): never => { throw Error('dag_baseline_invalid'); };
  if (!oid(expected.base) || !oid(expected.inputs.A) || !oid(expected.inputs.B)
    || !Object.keys(expected.files).length || !record(raw) || raw.targetBase !== expected.base
    || raw.verification !== 'passed' || !Array.isArray(raw.steps) || raw.steps.length !== 2
    || !record(raw.dependencies) || !record(raw.files)) return fail();
  let parent = expected.base;
  for (const [index, feature] of (['A', 'B'] as const).entries()) {
    const dependency = raw.dependencies[feature];
    const step: unknown = raw.steps[index];
    if (!record(dependency) || dependency.passed !== true || dependency.delivered !== true
      || !record(step) || step.feature !== feature || step.input !== expected.inputs[feature] || !oid(step.commit)
      || !Array.isArray(step.parents) || step.parents.length !== 2
      || step.parents[0] !== parent || step.parents[1] !== expected.inputs[feature]) return fail();
    parent = step.commit;
  }
  const files = raw.files;
  if (raw.successorBase !== parent || Object.entries(expected.files).some(([path, content]) => files[path] !== content)) return fail();
}
