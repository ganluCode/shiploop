/** Trusted test-only controls. Nothing here is accepted by product CLI/HTTP. */
export const loggingFaults = ['none', 'write', 'serialization', 'redaction', 'rotation', 'close', 'recorder-required'] as const;
export type LoggingFault = typeof loggingFaults[number];
export const sentinels = {
  prompt: 'P09_PRIVATE_PROMPT_7ad5', output: 'P09_PRIVATE_OUTPUT_d29b',
  code: 'P09_PRIVATE_CODE_8f27', credential: 'P09_PRIVATE_CREDENTIAL_e7b2',
} as const;
export const phaseGroups = ['normal-query', 'fault-isolation', 'context-overlap', 'restart-persistence'] as const;
export type PhaseGroup = typeof phaseGroups[number];
export const fixtureLimits = Object.freeze({ readyMs: 20_000, messageMs: 30_000, workMs: 90_000,
  stopMs: 2_000, pageLimit: 2, maxPages: 200, maxFileBytes: 4 * 1024 * 1024, rotationBytes: 2048 });

export function validateFixtureConfig(value: { fault: string; group: string; commit: string; node: string }) {
  if (!loggingFaults.includes(value.fault as LoggingFault) || !phaseGroups.includes(value.group as PhaseGroup)
    || !/^[a-f0-9]{40}$/.test(value.commit) || !/^v\d+\.\d+\.\d+$/.test(value.node)) throw new Error('logging_fixture_config_invalid');
  return value;
}
