/** F-016 documentation/index constants. Importing this module reads no files and allocates no resources. */

export const F016_REQUIREMENTS_SHA256 = '81963e50e15dc975ecfa8329da3c51cfdcf6156a3a3788a07fb6c9547ac9bd93';
export const F016_DOC_PATH = 'docs/phases/p09/p09-12-t016-acceptance-handoff.md';
export const F016_HANDOFF_PATH = 'test/index/phases/P09/features/P09-12/f016-handoff.json';
export const F016_FEATURE_INDEX_PATH = 'test/index/phases/P09/features/P09-12/feature.json';
export const F016_RUN_FLOW_DOC_PATH = 'docs/engineering/run-flow/harness-runtimes.md';
export const F016_RUN_FLOW_README_PATH = 'docs/engineering/run-flow/README.md';
export const F016_PHASE_TEST_SCOPE_PATH = 'docs/acceptance/phase-test-scope.md';

export const F016_TASK_IDS = Object.freeze(Array.from({ length: 16 }, (_, index) =>
  `F-${String(index + 1).padStart(3, '0')}`));
export const F016_TASK_TESTS = Object.freeze(F016_TASK_IDS.map((_, index) =>
  `test/modules/p09/f12/t${String(index + 1).padStart(3, '0')}.test.ts`));

export const F016_PHASE_INDEXES = Object.freeze([
  'test/index/phases/P09/features/P09-12/f012-phase-integration.json',
  'test/index/phases/P09/features/P09-12/f013-phase-integration.json',
  'test/index/phases/P09/features/P09-12/f014-phase-integration.json',
  'test/index/phases/P09/features/P09-12/f015-phase-integration.json',
]);

export const F016_PHASE_TESTS = Object.freeze([
  'test/phase/p09/harness-planning.test.ts',
  'test/phase/p09/harness-main-chain.test.ts',
  'test/phase/p09/harness-configuration.test.ts',
  'test/phase/p09/harness-concurrency-integration.test.ts',
  'test/phase/p09/harness-failure-routing.test.ts',
  'test/phase/p09/harness-verification-gates.test.ts',
  'test/phase/p09/harness-git-notification.test.ts',
  'test/phase/p09/harness-stop-control.test.ts',
  'test/phase/p09/harness-stop-cancellation.test.ts',
  'test/phase/p09/harness-stop-restart.test.ts',
  'test/phase/p09/harness-stop-fencing.test.ts',
]);

export const F016_CONFIRMATION_TESTS = Object.freeze([
  'test/modules/runtime/task-model-hot-update.test.ts',
  'test/modules/engineering/test-layout.test.ts',
  'test/modules/engineering/test-stages.test.ts',
  'test/modules/engineering/deterministic-test-harness.test.ts',
]);

export const F016_ENGINEERING_CHECKS = Object.freeze([
  'npm run typecheck',
  'npm run check:boundaries',
  'npm run build',
]);

export const F016_CI_WORKFLOWS = Object.freeze([
  '.github/workflows/release-ci.yml',
  '.github/workflows/node-compatibility.yml',
]);

export const F016_EVIDENCE_SURFACES = Object.freeze([
  'sqlite-snapshot',
  'git-refs',
  'process-identity',
  'artifact-sha256',
  'notification-delivery',
]);

export const F016_REUSE_IDENTITY_FIELDS = Object.freeze([
  'sha',
  'node',
  'adapter',
  'inputDigest',
  'configDigest',
  'scenario',
  'runId',
]);

export interface ScenarioIdentity {
  readonly sha: string;
  readonly node: string;
  readonly adapter: string;
  readonly inputDigest: string;
  readonly configDigest: string;
  readonly scenario: string;
  readonly runId: string;
}

/**
 * Reusable Phase evidence must match every frozen identity field. Missing fields,
 * a different scenario or a different Run cannot be promoted by copying references.
 */
export function assertReusableIdentity(prior: ScenarioIdentity, expected: ScenarioIdentity): void {
  for (const field of F016_REUSE_IDENTITY_FIELDS) {
    if (prior[field as keyof ScenarioIdentity] !== expected[field as keyof ScenarioIdentity]) {
      throw new Error(`scenario_identity_mismatch:${field}`);
    }
  }
}
