const base = { taskIds: ['run-chain-a', 'run-chain-b'], debugModes: [false, true], modelCalls: 0,
  notificationChannel: 'local-results', workMs: 90_000 } as const;
export const runScenarios = [
  { ...base, id: 'push-enabled', push: true, noChange: false, failCheck: false },
  { ...base, id: 'push-disabled', push: false, noChange: false, failCheck: false },
  { ...base, id: 'no-change', push: true, noChange: true, failCheck: false },
  { ...base, id: 'preflight-rejected', push: false, noChange: false, failCheck: false },
  { ...base, id: 'verification-failed', push: false, noChange: false, failCheck: true },
  { ...base, id: 'manual-gate', push: false, noChange: false, failCheck: false },
] as const;
export function validateRunScenario(id: string) {
  const scenario = runScenarios.find(s => s.id === id);
  if (!scenario) throw new Error('run_scenario_invalid');
  return scenario;
}
export const runScenarioTaskIds = base.taskIds;
