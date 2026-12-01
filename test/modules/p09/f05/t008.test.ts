import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as recovery from '../../../helpers/process-recovery-matrix.ts';
import type { CommandProcessPort } from '../../../../packages/core/src/ports/command-process.ts';

// Deliberately no Host, Git, SQLite or process launch in the Task check.
describe('F-008 recovery fixture wiring and Phase evidence', () => {
  it('uses one explicitly selected Port for recovery and Git, accepting injected Ports', () => {
    const calls: string[] = [];
    const port: CommandProcessPort = { start: async () => { throw new Error('unit must not launch'); } };
    const wire = Reflect.get(recovery, 'recoveryProcessWiring');
    expect(typeof wire).toBe('function');
    for (const backend of ['native', 'execa'] as const) {
      const result = wire({ backend }, (options) => { calls.push(options.backend ?? 'native'); return port; });
      expect(result).toMatchObject({ backend, processes: port });
      expect(result.inspectorProcesses).toBe(port);
      expect(result.gitProcesses).toBe(port);
    }
    expect(wire({}, () => port).backend).toBe('native');
    expect(calls).toEqual(['native', 'execa']);
    expect(wire({ backend: 'execa', processes: port }, () => { throw new Error('must reuse injection'); }).processes).toBe(port);
    expect(() => Reflect.apply(wire, undefined, [{ backend: 'other' }])).toThrow();
    expect(calls).toHaveLength(2);
  });

  it('registers every required real scenario for both backends, with regressions retained and no fabricated execution', () => {
    const rows = Reflect.get(recovery, 'hostRecoveryScenarios');
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.map((row: { id: string }) => row.id)).toEqual([
      'normal', 'restart', 'identity-mismatch', 'census-failure', 'unauthorized', 'cwd', 'environment', 'redaction', 'truncation',
    ]);
    for (const row of rows) {
      expect(row.backends).toEqual(['execa', 'native']);
      expect(row.status).toBe('not_run');
      expect(row.scope).toBe('phase');
      expect(row.required).toBe(true);
      expect(existsSync(row.entry)).toBe(true);
      expect(row.entry).toBe('test/modules/runtime/p09-execa-host-recovery.test.ts');
      expect(row.requiredFacts.length).toBeGreaterThan(2);
    }
    expect(recovery.hostRecoveryRegressions).toEqual(expect.arrayContaining([
      'test/modules/onboarding/baseline-host-faults.test.ts',
      'test/modules/onboarding/baseline-host-recovery.test.ts',
      'test/modules/onboarding/baseline-execution.test.ts',
      'test/modules/runtime/p04-8-recovery-recording-fault-matrix.test.ts',
    ]));
    expect(recovery.hostRecoveryRegressions.every(path => existsSync(path))).toBe(true);
  });

  it('redacts evidence fields before JSON serialization without corrupting the manifest', () => {
    const sanitize = Reflect.get(recovery, 'redactHostRecoveryEvidence');
    expect(typeof sanitize).toBe('function');
    const sanitized = sanitize({ diagnostic: 'authorization: sensitive-marker\ncomplete', nested: ['prefix sensitive-marker suffix'], status: 'not_run' }, ['sensitive-marker']);
    const json = JSON.stringify(sanitized);
    expect(JSON.parse(json)).toEqual({ diagnostic: 'authorization: [REDACTED]\ncomplete', nested: ['prefix [REDACTED] suffix'], status: 'not_run' });
    expect(json).not.toContain('sensitive-marker');
  });

  it('requires actual facts, preserves not_run, and never equates unknown stop with safe cleanup', () => {
    const classify = Reflect.get(recovery, 'classifyHostRecoveryEvidence');
    expect(typeof classify).toBe('function');
    const rows = Reflect.get(recovery, 'hostRecoveryScenarios');
    for (const row of rows) {
      expect(classify(row.id)).toEqual({ status: 'not_run', missing: row.requiredFacts, cleanupAllowed: false });
      const facts = Object.fromEntries(row.requiredFacts.map((key: string) => [key, true]));
      expect(classify(row.id, { facts, ownedGroupsAbsent: true })).toEqual({ status: 'pass', missing: [], cleanupAllowed: true });
      for (const key of row.requiredFacts) {
        const result = classify(row.id, { facts: { ...facts, [key]: false }, ownedGroupsAbsent: true });
        expect(result.status).toBe('failed');
        expect(result.missing).toContain(key);
        expect(result.cleanupAllowed).toBe(false);
      }
      expect(classify(row.id, { facts, ownedGroupsAbsent: false })).toMatchObject({ status: 'unconfirmed', cleanupAllowed: false });
    }
    expect(() => Reflect.apply(classify, undefined, ['invented'])).toThrow();
  });
});
