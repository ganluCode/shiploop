export const NODE_CHECK_DIAGNOSTIC_PREFIX = 'SHIPLOOP_NODE_CHECK_DIAGNOSTIC=';
export const NODE_CHECK_DIAGNOSTIC_CODES = ['required_test_missing', 'invalid_test_target',
  'test_target_outside_workspace', 'test_runner_unavailable', 'test_report_unavailable'] as const;
export type NodeCheckDiagnosticCode = typeof NODE_CHECK_DIAGNOSTIC_CODES[number];
export interface NodeCheckDiagnostic {
  readonly schemaVersion: 1;
  readonly protocol: 'shiploop.node-check-diagnostic';
  readonly checkKey: string;
  readonly code: NodeCheckDiagnosticCode;
  readonly target: string | null;
}

export function parseNodeCheckDiagnostic(value: unknown, expectedTargets: readonly string[]): NodeCheckDiagnostic | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['schemaVersion', 'protocol', 'checkKey', 'code', 'target'].includes(key))
    || record.schemaVersion !== 1 || record.protocol !== 'shiploop.node-check-diagnostic'
    || typeof record.checkKey !== 'string' || !expectedTargets.includes(record.checkKey)
    || !NODE_CHECK_DIAGNOSTIC_CODES.includes(record.code as NodeCheckDiagnosticCode)
    || (record.target !== null && (typeof record.target !== 'string' || record.target.length > 4096 || /[\x00-\x1f\x7f]/.test(record.target)))
    || (record.code === 'required_test_missing' && typeof record.target !== 'string')) return null;
  return record as unknown as NodeCheckDiagnostic;
}
