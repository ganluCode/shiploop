/** F-009 pure Phase manifest. No process, Host, SQLite or model runs on import.
 * Entries reuse existing regression assets; each additional Harness window still
 * needs actual Phase facts. Registration never promotes a window to passed.
 */
import type { RuntimeFailureCategory } from '../../../packages/core/src/ports/runtime-failure.ts';

/** Guidance over existing Core categories/reasons, never a replacement error code
 * or an authorization to resume. Permission remains unknown + permission kind;
 * unknown without that kind is conservatively unrecoverable until inspected.
 */
export const RECOVERY_FAULT_GROUPS = Object.freeze([
  { group: 'manual', categories: ['authentication', 'unknown'], errorKinds: ['authentication', 'permission'], action: 'pause-for-authorized-intervention' },
  { group: 'retryable', categories: ['transient_connection', 'transient_server', 'tool_failure'], action: 'bounded-retry-only-if-safe' },
  { group: 'budget', reasons: ['budget_exhausted', 'deadline_exhausted'], action: 'pause-with-cumulative-budget' },
  { group: 'stop-unknown', reasons: ['stop_unconfirmed'], action: 'retain-occupancy-and-block-successor' },
  { group: 'unrecoverable', categories: ['configuration', 'protocol', 'unknown'], action: 'stop-with-history' },
] satisfies readonly { group: string; categories?: RuntimeFailureCategory[]; errorKinds?: string[]; reasons?: string[]; action: string }[]);

const processMatrix = 'test/modules/runtime/p04-7-process-fault-matrix.test.ts';
const retrySettlement = 'test/modules/runtime/p04-3-runtime-retry-settlement.test.ts';
const stopReprobe = 'test/modules/runtime/command-process-recovery-reprobe.test.ts';
const singleWriter = 'test/modules/runtime/recovery/p07-5-f006-native-single-writer.test.ts';
const faultEntry = 'test/phase/p09/harness-faults.test.ts';
const recoveryEntry = 'test/phase/p09/harness-recovery-orphan.test.ts';
const windows = [
  ['before-tool-write', 'side-effect', ['tool-ready', 'interrupt-before-write', 'fresh-host-reconcile'],
    ['file-absent-before-release', 'no-write-before-authorization', 'no-passed-task-replay'], faultEntry, [processMatrix]],
  ['after-write-unconfirmed', 'side-effect', ['file-write-fsynced', 'result-held', 'interrupt', 'fresh-host-reconcile'],
    ['file-hash-before-after', 'verified-write-not-replayed', 'unconfirmed-result-not-passed'], faultEntry, [processMatrix, retrySettlement]],
  ['stream-interrupted', 'transport', ['stream-delta-observed', 'interrupt-before-terminal'],
    ['partial-events-and-usage-retained', 'no-success-from-delta', 'no-uncertain-tool-replay'], faultEntry, [retrySettlement]],
  ['host-restart-window', 'crash', ['writer-ready', 'test-host-terminated', 'fresh-host-opened', 'identity-reprobed'],
    ['old-writer-stopped-before-resume', 'no-memory-cache-dependency', 'no-budget-reset'], recoveryEntry, [processMatrix, singleWriter]],
  ['graceful-stop', 'stop', ['writers-ready', 'cancel-requested', 'all-group-members-absent'],
    ['durable-stop-before-release', 'one-settlement', 'history-retained'], 'test/phase/p09/harness-recovery-timeout.test.ts', [processMatrix]],
  ['timeout-stop', 'stop', ['writers-ready', 'deadline-expired', 'stop-reprobed'],
    ['timeout-not-success', 'unknown-retains-occupancy', 'successor-blocked-until-independent-stop'], faultEntry, [processMatrix, stopReprobe]],
  ['duplicate-cancel', 'stop', ['cancel-entered', 'duplicate-cancel-entered', 'result-ready'],
    ['one-settlement', 'cancel-accepted-not-stop-proof', 'known-usage-retained'], 'test/phase/p09/harness-recovery-timeout.test.ts', [processMatrix, retrySettlement]],
  ['runner-exit-child-alive', 'stop-unknown', ['child-writing', 'runner-exited', 'child-still-writing'],
    ['persistent-child-identity', 'quarantine-retained', 'successor-blocked', 'independent-stop-before-release'], faultEntry, [processMatrix, singleWriter]],
  ['stop-probe-failed', 'stop-unknown', ['writer-ready', 'census-failed', 'stop-reprobe'],
    ['no-unknown-signal', 'quarantine-retained', 'successor-blocked'], recoveryEntry, [stopReprobe]],
  ['process-identity-unknown', 'stop-unknown', ['identity-mismatch', 'cancel-requested', 'fresh-identity-probe'],
    ['no-signal-to-reused-pid', 'resources-retained', 'successor-blocked'], recoveryEntry, [stopReprobe, singleWriter]],
  ['late-attempt-success', 'fencing', ['old-success-held', 'new-execution-version-committed', 'old-success-released'],
    ['old-result-ignored', 'current-result-unchanged', 'no-release-from-old-completed'], faultEntry, [retrySettlement]],
  ['duplicate-events-usage', 'idempotency', ['usage-recorded', 'same-event-and-usage-replayed'],
    ['one-accounting-entry', 'no-cumulative-budget-reset', 'watermark-stable'], faultEntry, [retrySettlement]],
  ['duplicate-resume', 'idempotency', ['resume-receipt-committed', 'same-commandId-replayed', 'host-reopened'],
    ['same-receipt', 'no-new-attempt-or-start', 'conflicting-payload-rejected'], faultEntry,
    ['test/modules/recovery/p03-9-f008-workflow-resume.test.ts']],
  ['pause-resume', 'history', ['pause-boundary', 'stop-confirmed', 'authorized-resume'],
    ['original-failure-and-attempt-chain-retained', 'cumulative-budget-retained', 'passed-tasks-not-reopened'], recoveryEntry,
    ['test/modules/execution/control/p03-9-f001-execution-pause.test.ts']],
  ['explicit-rework', 'history', ['failed-attempt-recorded', 'explicit-rework-authorized', 'successor-claim'],
    ['original-failure-and-attempt-chain-retained', 'cumulative-budget-retained', 'verified-side-effects-not-replayed'], faultEntry,
    ['test/modules/verification/p03-7-f012-work-loop-rework.test.ts']],
] as const;

/** Scenario-specific barriers must be proved by controlled subprocess rendezvous,
 * actual files, read-only SQLite snapshots, Git and independent process census.
 * Existing baseline entries are scope mappings, not proof of these new windows.
 */
export const HARNESS_RECOVERY_SCENARIOS = Object.freeze(windows.map(([id, faultClass, barriers, assertions, entry, regressions]) => Object.freeze({
  id: `recovery-${id}`, group: 'recovery', faultClass, entry,
  status: 'not_run' as const, required: true, dataRoot: 'temporary-only', sqliteAccess: 'read-only',
  nodes: [22, 24, 26] as const, runtimes: ['codex_cli', 'claude_code'] as const,
  barriers, assertions, regressions,
  facts: ['files', 'sqlite', 'budget', 'leases', 'process', 'history', 'git', 'barriers'],
  releasePolicy: 'independent-identity-and-stop-proof',
  preserve: ['cumulative-budget', 'failed-attempt-chain', 'passed-tasks', 'verified-side-effects'],
  reason: 'phase_window_facts_not_collected',
})));
