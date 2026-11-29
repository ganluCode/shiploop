import { isDeepStrictEqual } from 'node:util';
import { createFaultBarrier } from '../harness-faults/scenarios.ts';
export { createFaultBarrier as createClaudeFaultBarrier };
export type ClaudeFaultGroup = 'replay' | 'stop' | 'hooks-security' | 'recovery';
export interface ClaudeFaultScenario { readonly id: string; readonly group: ClaudeFaultGroup; readonly barrier: 'prepared' | 'tool-running'; readonly budgetMs: number; readonly phaseStatus: 'not_run'; }
const group = (name: ClaudeFaultGroup, ids: string[], barrier: ClaudeFaultScenario['barrier'] = 'tool-running'): ClaudeFaultScenario[] =>
  ids.map(id => Object.freeze({ id, group: name, barrier, budgetMs: 60_000, phaseStatus: 'not_run' }));
export const CLAUDE_FAULT_SCENARIOS: readonly ClaudeFaultScenario[] = Object.freeze([
  ...group('replay', ['replay-starting', 'replay-ended', 'receipt-lost', 'host-restart', 'digest-conflict']),
  ...group('stop', ['timeout', 'duplicate-cancel', 'nonzero-exit', 'cli-crash', 'output-truncated', 'result-tool-alive', 'identity-probe-failed', 'resource-verification-failed']),
  ...group('hooks-security', ['hook-disconnected', 'hook-malformed']),
  ...group('hooks-security', ['workspace-binding-drift', 'permission-revoked', 'lease-lost', 'source-edit', 'late-generation'], 'prepared'),
  ...group('recovery', ['new', 'authorized-new-fallback', 'required-unavailable', 'bad-archive', 'old-writer', 'unknown-stop', 'fake-authorized-resume'], 'prepared'),
]);
export function selectClaudeFaultGroup(name: ClaudeFaultGroup) { return CLAUDE_FAULT_SCENARIOS.filter(s => s.group === name); }
export function initialClaudeFaultMatrix() {
  return CLAUDE_FAULT_SCENARIOS.flatMap(s => ['^22.19.0', '^24.14.1', '^26.7.0'].map(node => ({ scenario: s.id, group: s.group, node,
    platform: 'darwin', protocol: 'claude-fake-v1', status: 'not_run', cleanup: 'not_run', nativeClaude: 'not_run',
    entry: `test/phase/p09/claude-fault-${s.group}.test.ts` })));
}
// Evidence functions consume unknown because reports are persisted JSON, never authority tokens.
function row(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_evidence');
  return value as Record<string, unknown>;
}
function requireFact(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }
function persistent(value: unknown) {
  const f = row(value);
  for (const key of ['sqlite', 'processes', 'markers']) {
    const ref = f[key];
    requireFact(ref && typeof ref === 'object' && 'ref' in ref && typeof ref.ref === 'string' && ref.ref.length > 0
      && 'sha256' in ref && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256), 'persistent_evidence_missing');
  }
  return f;
}
export function assertReplay(value: unknown): void {
  const f = persistent(value);
  requireFact(isDeepStrictEqual(f.before, f.after), 'replay_changed_persistent_facts');
  const before = row(f.before);
  for (const key of ['sessions', 'starts', 'reservations', 'settlements', 'usage'])
    requireFact(Number.isSafeInteger(before[key]) && Number(before[key]) >= 0, 'replay_snapshot_missing');
  requireFact(Array.isArray(before.launches) && before.launches.length === 1, 'launch_identity_missing');
  requireFact(f.receiptSame === true || f.conflict === true, 'receipt_changed');
}
export function assertFault(value: unknown): void {
  const f = persistent(value);
  requireFact(typeof f.expectedReason === 'string' && f.reason === f.expectedReason, 'fault_reason_lost');
  requireFact(f.usage && typeof f.usage === 'object' && 'inputTokens' in f.usage && f.usage.inputTokens === 5
    && 'outputTokens' in f.usage && f.usage.outputTokens === 2, 'known_usage_lost');
  requireFact(Number.isSafeInteger(f.watermark) && Number(f.watermark) >= 3, 'watermark_lost');
  requireFact(f.workspaceExists === true, 'workspace_lost');
  requireFact(f.terminal !== 'completed', 'false_completion');
  requireFact(typeof f.stopConfirmed === 'boolean', 'independent_stop_missing');
}
export function assertIsolation(value: unknown): void {
  const f = persistent(value);
  requireFact(f.stopConfirmed === false, 'stop_must_remain_unknown');
  const tool = row(f.liveTool);
  requireFact(typeof tool.launchId === 'string' && Number.isSafeInteger(tool.pid) && Number(tool.pid) > 0
    && Number.isSafeInteger(tool.processGroupId) && typeof tool.startTime === 'string', 'live_tool_identity_missing');
  requireFact(Number(f.occupied) > 0 && f.occupied === f.quarantined, 'quarantine_missing');
  requireFact(f.replacementBlocked === true, 'replacement_not_blocked');
  requireFact(f.workspaceExists === true, 'workspace_lost');
  requireFact(f.recoveryControl === 'startup-reconciliation', 'recovery_bypass');
}
export function assertRecovery(value: unknown): void {
  const f = persistent(value);
  requireFact(['new', 'resumed', 'rejected'].includes(String(f.decision)), 'recovery_decision_missing');
  requireFact(f.historyEventsAdded === 0 && f.historyUsageAdded === 0, 'history_double_accounted');
  requireFact(f.nativeClaudeVerified === false, 'fake_is_not_native_evidence');
  if (f.decision === 'rejected') requireFact(f.starts === 0, 'rejected_recovery_launched');
  else requireFact(f.authorized === true && f.starts === 1, 'recovery_not_authorized');
}
