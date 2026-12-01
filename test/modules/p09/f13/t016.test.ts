import { describe, expect, it } from 'vitest';
import { buildP09CompatibilityReport, type P09CompatibilityReportInput } from '../../../../scripts/acceptance/p09-report.ts';

const hash = 'a'.repeat(64);
const identity = { runId: 't016', commit: 'b'.repeat(40), tree: 'c'.repeat(40), sourceDirty: false, inputDigest: hash, lockDigest: hash, scopeDigest: hash, platform: 'darwin', arch: 'arm64', nodeVersion: '22.19.0', npmVersion: '10.9.3', nodeExecutableDigest: hash, npmExecutableDigest: hash, harness: null } as const;
const input: P09CompatibilityReportInput = {
  identity,
  scope: { name: 'p09-affected', digest: hash, selected: ['test/modules/p09/f13/t016.test.ts'], fullRepository: { status: 'not_run', reason: 'outside affected scope' } },
  checks: [{ checkId: 'local', category: 'task-local', status: 'pass', required: true, durationMs: 1, budget: { limitMs: 10, usedMs: 1, inputTokens: 'unknown', outputTokens: 'unknown', costUsdMicros: 'unknown' }, matrix: { node: '22.19.0', runtime: 'pi', provider: 'offline', model: 'offline', cliVersion: 'unknown', mode: 'offline' }, assertions: [{ id: 'local', passed: true }], evidence: [{ path: 'evidence/local.json', sha256: hash, category: 'structured' }], reason: null }],
  layers: { 'code-delivery': { status: 'not_run', reason: 'pending' }, 'task-local': { status: 'pass', reason: null }, 'feature-gate': { status: 'not_run', reason: 'pending' }, 'phase-integration': { status: 'not_run', reason: 'pending' }, live: { status: 'not_run', reason: 'not authorized' }, manual: { status: 'not_run', reason: 'owner pending' } },
  productFeatureReport: { path: 'product/feature.json', content: JSON.stringify({ schemaVersion: 1, kind: 'feature-delivery-report', projectId: 'project', featureId: 'feature', taskId: 'task', runId: identity.runId, attemptId: 'attempt', testedCommit: identity.commit }) }, knownGaps: [],
};

describe('P09 entry report prerequisites', () => {
  it('preserves missing Phase, live, Feature and manual layers as not_run', () => {
    const report = buildP09CompatibilityReport(input);
    for (const id of ['feature-gate', 'phase-integration', 'live', 'manual']) {
      expect(report.layers.find(layer => layer.id === id)?.status, id).toBe('not_run');
    }
  });
});
