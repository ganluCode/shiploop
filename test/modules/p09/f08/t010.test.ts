import { expect, it, vi } from 'vitest';
import { RECOVERY_SCENARIOS, selectRecoveryGroup, validateFaultParameters, aggregateRecoveryEvidence,
  createRecoveryBarrier, initialRecoveryMatrix } from '../../../helpers/harness-recovery/scenarios.ts';

it('registers four independently selectable real Phase entries and macOS Node dimensions as not_run', () => {
  expect([...new Set(RECOVERY_SCENARIOS.map(s => s.group))]).toEqual(['timeout', 'orphan', 'lease', 'git']);
  for (const group of ['timeout', 'orphan', 'lease', 'git'] as const) {
    const selected = selectRecoveryGroup(group);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every(s => s.group === group && s.triggers.length && s.facts.length && s.components.includes('SQLite'))).toBe(true);
  }
  expect(() => selectRecoveryGroup('unknown')).toThrow('unknown_group');
  expect(initialRecoveryMatrix()).toHaveLength(RECOVERY_SCENARIOS.length * 3);
  expect(initialRecoveryMatrix().every(r => r.status === 'not_run' && r.platform === 'darwin' && r.evidence.length === 0)).toBe(true);
});
it.each([0, -1, NaN, Infinity, 1.1, 600001])('rejects invalid fault deadline %s', deadlineMs => {
  expect(() => validateFaultParameters({ deadlineMs, graceMs: 100, stopMs: 1000 })).toThrow();
});
it('validates fault bounds without silently extending the budget', () => {
  expect(validateFaultParameters({ deadlineMs: 5000, graceMs: 100, stopMs: 1000 })).toEqual({ deadlineMs: 5000, graceMs: 100, stopMs: 1000 });
  expect(() => validateFaultParameters({ deadlineMs: 500, graceMs: 100, stopMs: 1000 })).toThrow();
});
it('rejects missing, unknown and non-object fault parameters at runtime', () => {
  for (const value of [null, {}, {deadlineMs: 5000, graceMs: 100}, {deadlineMs: 5000, graceMs: 100, stopMs: 1000, sleepMs: 1}])
    expect(() => Reflect.apply(validateFaultParameters, undefined, [value])).toThrow('invalid_fault_parameters');
});
it('requires observable participants before release, rejects replay and disposes waits', async () => {
  const b = createRecoveryBarrier(['writer', 'core'], 5000);
  const writer = b.arrive('writer');
  expect(() => b.release()).toThrow('participants_missing');
  expect(() => b.arrive('writer')).toThrow('duplicate_participant');
  const core = b.arrive('core'); await b.ready; b.release(); await Promise.all([writer, core]);
  expect(() => b.arrive('other')).toThrow(); b.dispose();
  const closed = createRecoveryBarrier(['writer'], 5000); const wait = closed.arrive('writer'); closed.dispose();
  await expect(wait).rejects.toThrow('barrier_disposed');
});
it('bounds barrier lifetime without a fixed race sleep', async () => {
  vi.useFakeTimers();
  try { const b = createRecoveryBarrier(['writer'], 20); const rejection = expect(b.ready).rejects.toThrow('barrier_timeout');
    await vi.advanceTimersByTimeAsync(20); await rejection;
  } finally { vi.useRealTimers(); }
});
const envelope = () => ({ sha: 'a'.repeat(40), node: 'v22.19.0', platform: 'darwin', runtime: 'script', authorizationDigest: 'b'.repeat(64),
  scenario: RECOVERY_SCENARIOS[0]!.id, cleanup: 'confirmed' as const,
  evidence: RECOVERY_SCENARIOS[0]!.facts.map(fact => ({ fact, ref: `artifact:${fact}`, sha256: 'c'.repeat(64) })) });
it('aggregates referenced facts only after confirmed cleanup; missing evidence cannot pass', () => {
  expect(aggregateRecoveryEvidence(envelope()).status).toBe('passed');
  expect(() => aggregateRecoveryEvidence({ ...envelope(), evidence: [] })).toThrow('evidence_missing');
  expect(() => aggregateRecoveryEvidence({ ...envelope(), cleanup: 'unknown' })).toThrow('cleanup_unknown');
  expect(() => aggregateRecoveryEvidence({ ...envelope(), node: 'v24.0.0' })).toThrow('unsupported_dimension');
  expect(() => aggregateRecoveryEvidence({ ...envelope(), sha: '' })).toThrow('identity_missing');
  const e = envelope(); e.evidence[0]!.sha256 = 'forged'; expect(() => aggregateRecoveryEvidence(e)).toThrow('evidence_invalid');
});
it('refuses duplicated or foreign facts instead of counting one log for every component', () => {
  const e = envelope(); e.evidence.push(e.evidence[0]!); expect(() => aggregateRecoveryEvidence(e)).toThrow('evidence_duplicate');
  const f = envelope(); f.evidence[0]!.fact = 'unregistered'; expect(() => aggregateRecoveryEvidence(f)).toThrow('evidence_invalid');
});
