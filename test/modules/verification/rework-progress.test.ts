import { expect, it } from 'vitest';
import { reworkFailureFingerprint } from '../../../packages/core/src/application/rework-progress.ts';
const observation = { codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), environment: { nodeVersion: 'v22', platform: 'darwin' },
  checks: [{ checkKey: 'local', status: 'failed', exitCode: 1, signal: null, timedOut: false,
    outputTail: 'JSON report written to /tmp/check-one/result.json\nAssertionError: expected undefined to be defined\n at /tmp/check-one/t.ts:1:2' }] };
it('matches semantic failures while ignoring incidental report paths', () => {
  expect(reworkFailureFingerprint({ ...observation, checks: [{ ...observation.checks[0]!, outputTail: observation.checks[0]!.outputTail.replaceAll('check-one','check-two') }] }))
    .toBe(reworkFailureFingerprint(observation));
});
it('requires identical code, policy, environment and failing assertion', () => {
  const baseline = reworkFailureFingerprint(observation);
  for (const changed of [{ ...observation, codeDigest: 'c'.repeat(64) }, { ...observation, policyDigest: 'd'.repeat(64) },
    { ...observation, environment: { nodeVersion: 'v26', platform: 'darwin' } },
    { ...observation, checks: [{ ...observation.checks[0]!, outputTail: 'AssertionError: expected false to be true' }] }]) {
    expect(reworkFailureFingerprint(changed)).not.toBe(baseline);
  }
});
it('never infers repeated deterministic failure from missing or inconclusive evidence', () => {
  for (const checks of [[], [{ ...observation.checks[0]!, outputTail: null }], [{ ...observation.checks[0]!, status: 'error' }],
    [{ ...observation.checks[0]!, status: 'passed' }]]) expect(reworkFailureFingerprint({ ...observation, checks })).toBeNull();
});
