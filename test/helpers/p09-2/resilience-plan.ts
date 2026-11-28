/** Phase-only windows. Importing this file never starts a Host or changes policy. */
const base = { modelCalls: 0, timeoutMs: 180_000, required: true } as const;
export const resilienceScenarios = [
  ...(['none', 'node-write', 'serialization', 'cursor', 'close', 'recorder-required'] as const).map(boundary =>
    ({ ...base, id: `fault-${boundary}`, group: 'fault' as const, boundary })),
  ...(['before-node', 'before-cursor', 'notification-receipt'] as const).map(boundary =>
    ({ ...base, id: `restart-${boundary}`, group: 'restart' as const, boundary })),
  ...(['pause-resume', 'new-attempt', 'finalization-only', 'git-receipt', 'notification-missing', 'late-result'] as const).map(boundary =>
    ({ ...base, id: `recovery-${boundary}`, group: 'recovery' as const, boundary })),
  ...(['independent-tasks', 'feature-runs', 'feature-failure'] as const).map(boundary =>
    ({ ...base, id: `concurrency-${boundary}`, group: 'concurrency' as const, boundary,
      scheduling: boundary === 'independent-tasks' ? 'serial-tasks' as const : 'parallel-features' as const })),
] as const;
export type ResilienceScenario = typeof resilienceScenarios[number];
export type ResilienceId = ResilienceScenario['id'];
export type ResilienceGroup = ResilienceScenario['group'];
export function validateResilienceScenario(id: string): ResilienceScenario {
  const value = resilienceScenarios.find(item => item.id === id);
  if (!value) throw Error('resilience_scenario_invalid');
  return value;
}
