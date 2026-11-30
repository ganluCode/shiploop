import { expect, it } from 'vitest';
import { validateSecurityParameters } from '../../../helpers/harness-security/scenarios.ts';

it('accepts bounded scenario parameters as an immutable snapshot', () => {
  const input = { timeoutMs: 5000, maxOutputBytes: 4096 };
  const result = validateSecurityParameters(input);
  input.timeoutMs = 1;
  expect(result).toEqual({ timeoutMs: 5000, maxOutputBytes: 4096 });
  expect(Object.isFrozen(result)).toBe(true);
});
it.each([null, {}, { timeoutMs: 0, maxOutputBytes: 4096 }, { timeoutMs: 5000, maxOutputBytes: Infinity },
  { timeoutMs: 5000, maxOutputBytes: 4096, extra: true }])('rejects invalid scenario parameters', input => {
  expect(() => validateSecurityParameters(input)).toThrow('invalid_security_parameters');
});
