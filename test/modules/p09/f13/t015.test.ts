import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  buildP09CompatibilityReport,
  renderP09Summary,
  verifyP09ReportDirectory,
  writeP09CompatibilityReport,
  type P09CompatibilityReportInput,
  type P09ReportCheckInput,
} from '../../../../scripts/acceptance/p09-report.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = {
  runId: 'p09-f015-run', commit: 'a'.repeat(40), tree: 'b'.repeat(40), sourceDirty: false,
  inputDigest: 'c'.repeat(64), lockDigest: 'd'.repeat(64), scopeDigest: 'e'.repeat(64),
  platform: 'darwin', arch: 'arm64', nodeVersion: '22.19.0', npmVersion: '10.9.3',
  nodeExecutableDigest: '1'.repeat(64), npmExecutableDigest: '2'.repeat(64),
  harness: { runtime: 'codex', cliVersion: '1.2.3', provider: 'provider', model: 'model', configVersion: 'p09-v1', businessIdentity: 'project/feature/task/run/attempt' },
} as const;
const evidence = (path: string, content: string, override: Partial<P09ReportCheckInput['evidence'][number]> = {}) => ({
  path, sha256: sha(content), category: 'structured', ...override,
});
const check = (overrides: Partial<P09ReportCheckInput> = {}): P09ReportCheckInput => ({
  checkId: 'P09-T015-LOCAL', category: 'task-local', status: 'pass', required: true,
  durationMs: 12, budget: { limitMs: 1000, usedMs: 12, inputTokens: 10, outputTokens: 5, costUsdMicros: 0 },
  matrix: { node: '22.19.0', runtime: 'codex', provider: 'provider', model: 'model', cliVersion: '1.2.3', mode: 'offline' },
  assertions: [{ id: 'assert-1', passed: true }], evidence: [evidence('evidence/local.json', '{}')],
  reason: null, ...overrides,
});
function input(overrides: Partial<P09CompatibilityReportInput> = {}): P09CompatibilityReportInput {
  return {
    identity, scope: { name: 'p09-f015-local', digest: 'f'.repeat(64), selected: ['test/modules/p09/f13/t015.test.ts'], fullRepository: { status: 'not_run', reason: 'task scope' } },
    checks: [check()],
    layers: { 'code-delivery': { status: 'pass', reason: null }, 'task-local': { status: 'pass', reason: null }, 'feature-gate': { status: 'not_run', reason: 'Core gate pending' }, 'phase-integration': { status: 'not_run', reason: 'Phase check pending' }, live: { status: 'not_run', reason: 'not authorized' }, manual: { status: 'not_run', reason: 'owner pending' } },
    productFeatureReport: { path: 'product/feature.json', content: JSON.stringify({ schemaVersion: 1, kind: 'feature-delivery-report', projectId: 'project', featureId: 'feature', taskId: 'task', runId: identity.runId, attemptId: 'attempt', testedCommit: identity.commit, status: 'not_run' }) },
    knownGaps: ['feature-gate-not_run'], ...overrides,
  };
}

describe('P09 F-015 offline compatibility report', () => {
  it('reports identity, matrix, usage, evidence and all six layers without claiming phase acceptance', () => {
    const report = buildP09CompatibilityReport(input());
    expect(report.conclusion).toBe('fail');
    expect(report.layers.map(layer => layer.id)).toEqual(['code-delivery', 'task-local', 'feature-gate', 'phase-integration', 'live', 'manual']);
    expect(report.checks[0]).toMatchObject({ status: 'pass', matrix: { node: '22.19.0', runtime: 'codex' }, durationMs: 12 });
    expect(report.checks[0]!.evidence[0]).toMatchObject({ path: 'evidence/local.json', sha256: sha('{}') });
    expect(renderP09Summary(report)).toContain('P09 Harness compatibility');
    expect(report.baseline).toMatchObject({ phaseAccepted: false, ownerSignature: 'pending' });
  });

  it('preserves mixed failures and blocks offline-as-live, partial matrix and missing evidence', () => {
    const value = input({ checks: [check({ checkId: 'P09-LIVE-22', category: 'live', matrix: { ...check().matrix, mode: 'offline' }, evidence: [] }), check({ checkId: 'P09-FAIL', status: 'fail', reason: 'assertion_failed', assertions: [{ id: 'assert-1', passed: false }] })] });
    const report = buildP09CompatibilityReport(value);
    expect(report.checks.map(item => item.status)).toEqual(['fail', 'fail']);
    expect(report.blockingIssues).toEqual(expect.arrayContaining(['P09-LIVE-22:live_requires_live_mode', 'P09-FAIL:assertion_failed']));
    expect(report.conclusion).toBe('fail');
  });

  it('rejects check identity drift, empty checks, and product report identity drift', () => {
    expect(() => buildP09CompatibilityReport(input({ checks: [check({ matrix: { ...check().matrix, node: '24.14.1' } })] }))).toThrow('check_identity_mismatch');
    expect(() => buildP09CompatibilityReport(input({ checks: [] }))).toThrow('empty_check_set');
    expect(() => buildP09CompatibilityReport(input({ productFeatureReport: { path: 'product/feature.json', content: '{}', } }))).toThrow('product_report_identity_mismatch');
  });

  it('writes a self-contained report, rereads it deterministically and rejects tampering without overwriting a run', () => {
    const root = mkdtempSync(join(tmpdir(), 'p09-f015-'));
    try {
      mkdirSync(join(root, 'evidence'), { recursive: true }); writeFileSync(join(root, 'evidence/local.json'), '{}');
      mkdirSync(join(root, 'product'), { recursive: true });
      writeFileSync(join(root, 'product/feature.json'), input().productFeatureReport.content);
      const result = writeP09CompatibilityReport({ reportRoot: root, sourceDirectory: root, input: input() });
      expect(result.verification.ok).toBe(true);
      expect(verifyP09ReportDirectory(result.directory, identity).ok).toBe(true);
      const original = readFileSync(join(result.directory, 'summary.md'), 'utf8');
      writeFileSync(join(result.directory, 'summary.md'), `${original}tampered`);
      expect(verifyP09ReportDirectory(result.directory, identity).ok).toBe(false);
      expect(() => writeP09CompatibilityReport({ reportRoot: root, sourceDirectory: root, input: input() })).toThrow('run_exists');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('redacts credentials and machine paths in the rendered report', () => {
    const report = buildP09CompatibilityReport(input({ knownGaps: ['Bearer secret-token /Users/private/project'] }));
    const rendered = JSON.stringify(report) + renderP09Summary(report);
    expect(rendered).not.toContain('secret-token');
    expect(rendered).not.toContain('/Users/private/project');
    expect(rendered).toContain('<redacted>');
  });
});
