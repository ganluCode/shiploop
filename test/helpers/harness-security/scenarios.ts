export function validateSecurityParameters(input: unknown): { timeoutMs: number; maxOutputBytes: number } {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'timeoutMs') || !Object.hasOwn(input, 'maxOutputBytes'))
    throw new Error('invalid_security_parameters');
  const values = input as Record<string, unknown>;
  const timeoutMs = values.timeoutMs, maxOutputBytes = values.maxOutputBytes;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000
    || typeof maxOutputBytes !== 'number' || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > 16_777_216)
    throw new Error('invalid_security_parameters');
  return Object.freeze({ timeoutMs, maxOutputBytes });
}
