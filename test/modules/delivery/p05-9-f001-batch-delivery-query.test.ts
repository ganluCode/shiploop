import { describe, expect, it } from 'vitest';
import { buildBatchDeliveryResult, deriveBatchDeliveryItemStatus, isBatchDeliveryPublicSummary } from '../../../packages/core/src/ports/batch-delivery-query.ts';
import { validateBatchDeliveryResultWire } from '../../../packages/host/src/client/app-wire.ts';
import { createSqliteBatchDeliveryQueryStore } from '../../../packages/core/src/adapters/sqlite/batch-delivery-query-store.ts';
import { openBudgetFixture, NOW } from '../../helpers/p03-3/budget-fixture.ts';


describe('Batch delivery status projection', () => {
  it('summarizes real verification commands and outputs without exposing local paths or losing check evidence', async () => {
    const fixture = await openBudgetFixture();
    try {
      const ids = await fixture.start();
      const store = createSqliteBatchDeliveryQueryStore(fixture.session, { nowUtcMs: () => NOW });
      const view = store.readBatchDeliveryView(fixture.projectId, ids.batchId, { afterId: null, limit: 10 })!;
      const delivery = view.records[0]!.delivery;
      const batch = {
        id: 'verification-batch', projectId: fixture.projectId, featureId: fixture.featureId,
        runId: ids.runId, taskId: 'task-1', attemptId: 'attempt-1', executionVersion: 1,
        operation: 'FeatureVerification.full', codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
        environmentSummary: { workspace: '/Users/test/project', body: 'private metadata' },
        selection: { mode: 'full_fallback' as const, reason: 'confirmed verification', selectedCheckKeys: ['unit'] },
        status: 'passed' as const, startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW + 100).toISOString(),
        checks: [{ id: 'check-1', checkKey: 'unit', argv: ['/Users/test/bin/node', 'check.js'],
          cwdRef: null, environmentRef: null, timeoutMs: 1000, required: true, status: 'passed' as const,
          exitCode: 0, signal: null, timedOut: false, outputArtifactId: 'output-1', outputDigest: 'c'.repeat(64),
          outputTail: 'private test output /tmp/report.json', startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW + 100).toISOString() }],
      };
      const full = { ...delivery, axes: { ...delivery.axes, verification: { status: 'passed' as const, batch } } };
      const withVerification = { ...view, records: [{ ...view.records[0]!, delivery: full }] };
      const result = buildBatchDeliveryResult(withVerification, null, 10);
      expect(validateBatchDeliveryResultWire(result)).toEqual(result);
      const candidate = { candidateId: 'candidate', candidateRevision: 2, status: 'blocked' as const,
        reason: 'verification_failed', integrationOperationId: 'integration', repairAuthorizationId: null,
        integrationCommitSha: 'a'.repeat(40), verificationScope: ['unit'], reverifyAvailable: true };
      expect(validateBatchDeliveryResultWire({ ...result, finalization: candidate }).finalization).toEqual(candidate);
      for (const changed of [{ integrationCommitSha: 'main' }, { verificationScope: [null] }, { reverifyAvailable: 'true' }]) {
        expect(() => validateBatchDeliveryResultWire({ ...result, finalization: { ...candidate, ...changed } })).toThrow();
      }
      expect(isBatchDeliveryPublicSummary(result)).toBe(true);
      const check = result.records[0]!.delivery.axes.verification.batch!.checks[0]!;
      expect(check).toMatchObject({ id: 'check-1', status: 'passed', exitCode: 0,
        outputArtifactId: 'output-1', outputDigest: 'c'.repeat(64), outputTail: null });
      expect(check.argv).toEqual(['[omitted]']);
      expect(result.records[0]!.delivery.axes.verification.batch!.environmentSummary).toEqual({});
      expect(JSON.stringify(result)).not.toMatch(/private test output|private metadata|\/Users\/test|\/tmp\/report/);
      expect(batch.checks[0]!.argv[0]).toBe('/Users/test/bin/node');
      expect(batch.checks[0]!.outputTail).toContain('private test output');
    } finally { fixture.close(); }
  });

  it('[case:completed] only reports completed after delivery evidence succeeds', () => {
    expect(deriveBatchDeliveryItemStatus({
      featureStatus: 'completed',
      deliveryStatus: 'succeeded',
      taskStatuses: ['passed'],
      runStatus: 'succeeded',
      approvalStatus: 'approved',
      integrationBlocked: false,
      stopStatus: null,
      budgetExhausted: false,
      manualBlock: false,
    })).toBe('completed');
  });

  it('[case:budget-exhausted] preserves budget exhaustion before generic in-progress', () => {
    expect(deriveBatchDeliveryItemStatus({
      featureStatus: 'running',
      deliveryStatus: 'not_requested',
      taskStatuses: ['running'],
      runStatus: 'running',
      approvalStatus: 'none',
      integrationBlocked: false,
      stopStatus: null,
      budgetExhausted: true,
      manualBlock: false,
    })).toBe('budget_exhausted');
  });

  it('[case:cancelled] preserves confirmed cancellation', () => {
    expect(deriveBatchDeliveryItemStatus({
      featureStatus: 'partial',
      deliveryStatus: 'not_requested',
      taskStatuses: ['cancelled'],
      runStatus: 'cancelled',
      approvalStatus: 'none',
      integrationBlocked: false,
      stopStatus: 'stopped',
      budgetExhausted: false,
      manualBlock: false,
    })).toBe('cancelled');
  });

  it('[case:sqlite-consistent-read] aggregates the fixed batch without changing persisted counters', async () => {
    const fixture = await openBudgetFixture();
    try {
      const ids = await fixture.start();
      const before = fixture.snapshot();
      const store = createSqliteBatchDeliveryQueryStore(fixture.session, { nowUtcMs: () => NOW });
      const first = store.readBatchDeliveryView(fixture.projectId, ids.batchId, { afterId: null, limit: 10 });
      const second = store.readBatchDeliveryView(fixture.projectId, ids.batchId, { afterId: null, limit: 10 });
      expect(first).toBeDefined();
      expect(second).toEqual(first);
      expect(first?.batch.featureIds).toEqual([fixture.featureId]);
      expect(first?.records).toHaveLength(1);
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      fixture.close();
    }
  });
});
