export class MissingLoggingEvidenceError extends Error {
  constructor(observation: string) { super(`logging_evidence_missing:${observation}`); }
}

/** An observed business mismatch fails; missing observations or stop confirmation remain inconclusive. */
export function loggingFailureResult(error: unknown): 'fail' | 'inconclusive' {
  if (error instanceof MissingLoggingEvidenceError) return 'inconclusive';
  if (error instanceof AggregateError && error.errors.some(item => loggingFailureResult(item) === 'inconclusive')) return 'inconclusive';
  if (error instanceof Error && /cleanup|exit_unconfirmed|stop_unconfirmed|snapshot_capture_failed/.test(error.message)) return 'inconclusive';
  return 'fail';
}
