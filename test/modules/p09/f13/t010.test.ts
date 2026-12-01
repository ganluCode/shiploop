import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INTEGRATION_SCENARIOS } from '../../../helpers/harness-integration/scenarios.ts';
import { selectConcurrencyCases, validateConcurrencyEvidence, concurrencyDigest } from '../../../helpers/harness-integration/concurrency-plan.ts';
import { DAG_REGRESSION_CHECKS, DAG_PHASE_SCENARIOS } from '../../../helpers/harness-integration/dag-concurrency.ts';

const oid = (c: string) => c.repeat(40);
const expected = { base: oid('a'), inputs: { A: oid('b'), B: oid('c') }, files: { 'a.txt': 'A\n', 'b.txt': 'B\n' } };
const events = [
  { feature: 'A', event: 'started' }, { feature: 'B', event: 'started' },
  { feature: 'A', event: 'released' }, { feature: 'B', event: 'released' },
];
const commits = { targetBase: expected.base, steps: [
  { feature: 'A', input: expected.inputs.A, commit: oid('d'), parents: [expected.base, expected.inputs.A] },
  { feature: 'B', input: expected.inputs.B, commit: oid('e'), parents: [oid('d'), expected.inputs.B] },
], successorBase: oid('e'), files: expected.files, dependencies: { A: { passed: true, delivered: true }, B: { passed: true, delivered: true } }, verification: 'passed' };
function fixture(id = 'overlap', barriers: unknown = events, git: unknown = commits) {
  const identity = { sha: oid('f'), node: 'v22.19.0', adapter: 'mixed-offline', caseId: id, inputDigest: 'a'.repeat(64), configDigest: 'b'.repeat(64), runId: 'fixture' };
  const bodies = new Map(selectConcurrencyCases().find(c => c.id === id)!.facts.map(kind => [kind + '.json', Buffer.from(JSON.stringify(kind === 'barriers' ? barriers : kind === 'commits' ? git : { kind }))]));
  const facts = [...bodies].map(([ref, body]) => ({ kind: ref.slice(0, -5), ref, sha256: concurrencyDigest(body) }));
  const read = (ref: string) => bodies.get(ref)!;
  return () => validateConcurrencyEvidence(id, { status: 'passed', identity, facts }, identity, read, expected);
}

describe('F-010 DAG scenario contracts (Task local; Phase facts remain not_run)', () => {
  it('registers the mixed-runtime DAG as required Phase work, without claiming execution', () => {
    const dag = INTEGRATION_SCENARIOS.filter(s => s.group === 'concurrency-dag');
    expect(dag.map(s => s.id)).toEqual(['dag-serial', 'dag-overlap', 'dag-contention', 'dag-conflict', 'dag-dependency-failed', 'dag-verification-failed', 'dag-pause-A', 'dag-cancel-A', 'dag-stale-owner', 'dag-merge-replay', 'dag-lost-receipt']);
    for (const scene of dag) {
      expect(scene.status).toBe('not_run');
      expect(existsSync(scene.entry)).toBe(true);
      expect(scene.facts).toEqual(expect.arrayContaining(['sqlite', 'git', 'host', 'worktrees', 'barriers']));
    }
  });
  it('keeps the original normal, lock/fencing and deterministic Git windows wired into Phase', () => {
    const entry = readFileSync('test/phase/p09/harness-concurrency-integration.test.ts', 'utf8');
    expect(entry).toContain('...DAG_REGRESSION_CHECKS');
    expect(new Set(DAG_REGRESSION_CHECKS.map(c => c.id)).size).toBe(DAG_REGRESSION_CHECKS.length);
    for (const check of DAG_REGRESSION_CHECKS) {
      expect(existsSync(check.file)).toBe(true);
      const source = readFileSync(check.file, 'utf8');
      const caseNames = source.split('\n').filter(line => line.includes("it('[case:"));
      expect(caseNames.filter(line => new RegExp(check.pattern).test(line)).length, check.id).toBeGreaterThanOrEqual(check.minimum);
      expect(check.facts.length).toBeGreaterThan(1);
    }
    for (const scene of DAG_PHASE_SCENARIOS) {
      expect(scene.assertions.length).toBeGreaterThan(1);
      expect(scene).toMatchObject({ dataRoot: 'temporary-only', sqliteAccess: 'read-only', mergeMode: 'deterministic-no-model', codingFeatureConcurrencyAuthorized: false });
    }
  });
  it('keeps A and B independent and C dependent on both; product concurrency requires approval', () => {
    const [serial, overlap] = selectConcurrencyCases();
    expect(serial).toMatchObject({ concurrency: 1, approvalRequired: false });
    expect(overlap).toMatchObject({ concurrency: 2, approvalRequired: true });
    expect(serial!.features).toEqual([
      { id: 'A', runtime: 'codex_cli', dependsOn: [] }, { id: 'B', runtime: 'claude_code', dependsOn: [] },
      { id: 'C', runtime: 'pi', dependsOn: ['A', 'B'] },
    ]);
  });
  it('accepts actual start-before-release overlap and fixed A then B merge parents', () => {
    expect(fixture()).not.toThrow();
  });
  it('rejects a serial trace masquerading as overlap even when all facts have valid hashes', () => {
    expect(fixture('overlap', [events[0], events[2], events[1], events[3]])).toThrow('dag_barrier_invalid');
  });
  it('requires an observed waiting scan while A is held for the default serial case', () => {
    expect(fixture('serial', [events[0], { feature: 'B', event: 'waiting' }, events[2], events[1], events[3]])).not.toThrow();
    expect(fixture('serial', [events[0], events[2], events[1], events[3]])).toThrow('dag_barrier_invalid');
    expect(fixture('serial')).toThrow('dag_barrier_invalid');
  });
  it.each([
    [], events.slice(0, -1), [...events, events[0]],
    [events[2], events[0], events[1], events[3]],
    [{ feature: 'C', event: 'started' }, ...events],
  ].map(trace => [trace]))('rejects incomplete, duplicate, reversed and foreign barrier traces: %j', trace => {
    expect(fixture('overlap', trace)).toThrow('dag_barrier_invalid');
  });
  it.each([
    { ...commits, targetBase: oid('0') }, { ...commits, successorBase: expected.inputs.A },
    { ...commits, steps: [...commits.steps].reverse() },
    { ...commits, steps: [{ ...commits.steps[0], parents: [expected.inputs.B, expected.inputs.A] }, commits.steps[1]] },
    { ...commits, steps: [commits.steps[0], { ...commits.steps[1], input: oid('0') }] },
    { ...commits, files: { 'a.txt': 'A\n' } }, { ...commits, files: { ...expected.files, 'b.txt': 'wrong' } },
    { ...commits, dependencies: { A: { passed: false, delivered: true }, B: { passed: true, delivered: true } } },
    { ...commits, dependencies: { A: { passed: true, delivered: false }, B: { passed: true, delivered: true } } },
    { ...commits, verification: 'failed' }, { ...commits, steps: [] },
  ])('rejects drift, missing delivery, merge conflicts or failed verification: %j', facts => {
    expect(fixture('overlap', events, facts)).toThrow('dag_baseline_invalid');
  });
});
