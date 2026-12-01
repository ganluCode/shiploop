/** Pure scenario assembly. Importing this module starts no resource or model. */
import { createHash } from 'node:crypto';
import { DAG_PHASE_SCENARIOS } from './dag-concurrency.ts';
import { HARNESS_RECOVERY_SCENARIOS } from './recovery-plan.ts';
export const INTEGRATION_SCENARIOS = Object.freeze([
  ...HARNESS_RECOVERY_SCENARIOS,
  ...DAG_PHASE_SCENARIOS,
  ...(['pi', 'codex_cli', 'claude_code'] as const).map(runtime => ({
    id: `planner-${runtime}`, group: 'planning', runtime, status: 'not_run' as const,
    entry: 'test/phase/p09/harness-planning.test.ts',
    facts: ['request', 'workspace', 'artifact', 'receipt', 'approval-gate'],
  })),
  ...(['push-enabled', 'no-change'] as const).map(mode => ({
    id: mode, group: 'single-feature', mode, status: 'not_run' as const,
    entry: 'test/phase/p09/harness-main-chain.test.ts',
    facts: ['sqlite', 'git', 'process', 'artifact', 'notification'],
  })),
  { id: 'FREEZE-SESSION-A-TASK-B', group: 'freeze', status: 'not_run' as const,
    entry: 'test/phase/p09/harness-configuration.test.ts',
    facts: ['request', 'input-digest', 'sqlite', 'budget', 'single-start'] },
]);
export type ScenarioId = typeof INTEGRATION_SCENARIOS[number]['id'];
export interface Identity { sha: string; node: string; adapter: string; inputDigest: string; configDigest: string; scenario: ScenarioId; runId: string }
export interface Fact { kind: string; ref: string; sha256: string }
export interface ScenarioEvidence { identity: Identity; status: 'not_run' | 'passed' | 'failed'; facts: Fact[]; reason?: string }
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export function validateEvidence(value: ScenarioEvidence, expected: Identity, read: (ref: string) => Uint8Array): void {
  const scenario = INTEGRATION_SCENARIOS.find(s => s.id === expected.scenario);
  if (!scenario || Object.keys(expected).some(k => value.identity[k as keyof Identity] !== expected[k as keyof Identity])
    || !/^[a-f0-9]{40}$/.test(expected.sha) || !/^v\d+\.\d+\.\d+$/.test(expected.node)
    || !expected.adapter || !expected.runId || ![expected.inputDigest, expected.configDigest].every(d => /^[a-f0-9]{64}$/.test(d)))
    throw new Error('scenario_identity_mismatch');
  if (value.status !== 'passed') throw new Error('scenario_not_passed');
  if (new Set(value.facts.map(f => f.ref)).size !== value.facts.length)
    throw new Error('scenario_fact_missing_or_changed:duplicate_reference');
  for (const kind of scenario.facts) {
    const fact = value.facts.find(f => f.kind === kind);
    if (!fact || !fact.ref || !/^[a-f0-9]{64}$/.test(fact.sha256) || hash(read(fact.ref)) !== fact.sha256)
      throw new Error(`scenario_fact_missing_or_changed:${kind}`);
  }
}
/** Sequential orchestration keeps failed/unexecuted cases explicit; it never upgrades not_run. */
export async function executeScenarioPlan(ids: readonly ScenarioId[], execute: (id: ScenarioId) => Promise<void>) {
  if (new Set(ids).size !== ids.length || ids.some(id => !INTEGRATION_SCENARIOS.some(s => s.id === id))) throw new Error('scenario_plan_invalid');
  const results = ids.map(id => ({ id, status: 'not_run' as 'not_run'|'passed'|'failed' }));
  for (const result of results) {
    try { await execute(result.id); result.status = 'passed'; }
    catch (cause) { result.status = 'failed'; throw Object.assign(new Error('scenario_execution_failed', { cause }), { results }); }
  }
  return results;
}
