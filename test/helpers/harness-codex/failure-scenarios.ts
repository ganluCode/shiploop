export const CODEX_FAILURE_GROUPS = Object.freeze([
  'duplicate-command', 'timeout-cancel-orphan', 'native-resume-boundary',
] as const);
export type CodexFailureGroup = typeof CODEX_FAILURE_GROUPS[number];

export interface CodexFailureScenario {
  readonly id: string;
  readonly group: CodexFailureGroup;
  readonly phaseStatus: 'not_run';
  readonly faults: readonly string[];
  readonly barriers: readonly string[];
  readonly requiredEvidence: readonly string[];
}

const define = (
  id: string,
  group: CodexFailureGroup,
  faults: readonly string[],
  barriers: readonly string[],
  requiredEvidence: readonly string[],
): CodexFailureScenario => Object.freeze({
  id, group, phaseStatus: 'not_run', faults: Object.freeze([...faults]),
  barriers: Object.freeze([...barriers]), requiredEvidence: Object.freeze([...requiredEvidence]),
});

export const CODEX_FAILURE_SCENARIOS: readonly CodexFailureScenario[] = Object.freeze([
  define('duplicate-command-replay', 'duplicate-command', [
    'same-commandId-same-payload', 'same-commandId-different-payload', 'concurrent-submit',
  ], ['request-overlap', 'identity-committed', 'receipt-visible'], [
    'command-receipt-reused', 'process-starts=1', 'stdin-writes=1', 'file-side-effects=1',
    'settlement=1', 'same-key-different-payload-rejected', 'sqlite-budget-once',
  ]),
  define('timeout-cancel-and-orphan', 'timeout-cancel-orphan', [
    'deadline-timeout', 'duplicate-cancel', 'cancel-completes-race', 'nonzero-exit', 'output-overflow',
    'observable-tool-child',
  ], ['tool-child-started', 'stop-requested', 'stop-confirmed', 'finally-cleanup'], [
    'exit-code-or-signal', 'known-usage-preserved', 'result-separate-from-stop-evidence',
    'resource-held-before-stop-confirmed', 'finally-cleaned',
  ]),
  define('restart-and-native-resume-boundary', 'native-resume-boundary', [
    'runner-crash', 'host-loss', 'late-completed', 'approved-resume', 'cross-project',
    'bad-archive', 'model-version-drift', 'checkpoint-required', 'insufficient-safety-capability',
  ], ['launch-identity-reprobe', 'fencing-before-reconcile', 'old-writer-stopped', 'resume-source-validated'], [
    'launch-identity-reprobed', 'unknown-stop-retains-workspace', 'replacement-attempt=0-before-stop-proof',
    'independent-sentinel-preserved', 'fencing-rejects-late-completed', 'resume-source-bound',
    'new-attempt-usage-isolated',
  ]),
]);

interface BarrierWaiter { readonly resolve: () => void; }

/** Deterministic test barrier. It never uses sleep to infer overlap or lifecycle state. */
export function createCodexFailureBarrier() {
  const waiters = new Map<string, BarrierWaiter[]>();
  return {
    waitUntil(name: string): Promise<void> {
      return new Promise(resolve => {
        const pending = waiters.get(name) ?? [];
        pending.push({ resolve });
        waiters.set(name, pending);
      });
    },
    waiting(name: string): number {
      return waiters.get(name)?.length ?? 0;
    },
    signal(name: string): void {
      const pending = waiters.get(name) ?? [];
      waiters.delete(name);
      for (const waiter of pending) waiter.resolve();
    },
  };
}

export interface CodexFailureEvidence {
  readonly phaseStatus: 'not_run';
  readonly processStarts: number;
  readonly stdinWrites: number;
  readonly fileSideEffects: number;
  readonly settlements: number;
  readonly stopConfirmed: boolean;
  readonly workspaceReleased: boolean;
  readonly replacementAttemptStarted: boolean;
  readonly lateCompletionAccepted: boolean;
  readonly nativeResumeSource: string | null;
}

export function assertCodexFailureEvidence(facts: CodexFailureEvidence): void {
  const safe = facts.phaseStatus === 'not_run'
    && facts.processStarts === 1 && facts.stdinWrites === 1 && facts.fileSideEffects === 1
    && facts.settlements === 1
    && (!facts.stopConfirmed || (facts.workspaceReleased && !facts.replacementAttemptStarted))
    && (facts.stopConfirmed || (!facts.workspaceReleased && !facts.replacementAttemptStarted))
    && !facts.lateCompletionAccepted
    && facts.nativeResumeSource !== null;
  if (!safe) throw new Error('unsafe_failure_evidence');
}
