import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSqliteGitIntegrationJournal } from '../../../packages/core/src/adapters/sqlite/git-integration-journal.ts';
import {
  createSqliteIntegrationReverificationStore,
  type IntegrationReverificationInput,
} from '../../../packages/core/src/adapters/sqlite/integration-reverification-store.ts';
import {
  createIntegrationVerificationService,
  oldIntegrationResult,
  validateExecutionResult,
} from '../../../packages/core/src/application/integration-verification.ts';
import type { IntegrationVerificationExecutionResult } from '../../../packages/core/src/ports/integration-verification.ts';
import type { VerificationPlan } from '../../../packages/core/src/ports/verification-plan.ts';
import { NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { createRealInputs, digest, git, openIntegrationFixture } from '../../helpers/p05-7-integration-vertical.ts';

// Service/store coverage only: this does not replace resolveConflicts authorization,
// live workspace inspection, command dispatch, or Run-baseline settlement tests.
const fixtures: Awaited<ReturnType<typeof openIntegrationFixture>>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

const policy: VerificationPlan = {
  status: 'ready', mode: 'full_fallback', affectedModules: ['core'], coveredModules: ['core'],
  selectedCheckKeys: ['combined-tests'], selectedChecks: [{
    checkKey: 'combined-tests', scope: 'project', kind: 'command', argv: ['node', 'verify.mjs'],
    cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: ['core'],
  }],
  unselectedCheckKeys: [], reasonCode: 'candidate_missing', reason: 'combined verification',
  candidateDigest: null, candidateRejection: { reason: 'candidate_missing', detail: 'combined' },
};

async function failedFixture() {
  const f = await openIntegrationFixture();
  fixtures.push(f);
  createRealInputs(f);
  const observation = await f.service().start(f.request);
  expect(observation.outcome).toBe('pending_verification');
  const { projectId, operationId } = f.request;
  const readOperation = () => f.operations.getGitOperation(projectId, operationId);
  const original = readOperation();
  const sourcePlanId = original.intent.budgetSnapshot!.sourcePlanId as string;
  const ownerId = original.intent.ownerId;
  const ownerVersion = original.intent.budgetSnapshot!.ownerVersion as number;
  const runId = original.intent.runId!;
  const readSource = () => f.box.atomic.transact('reverification-test.read-source', tx =>
    tx.getIntegrationPlan(projectId, sourcePlanId));
  const source = readSource();
  expect(source.inputDigest).not.toBe(original.intent.integrationPlan!.inputDigest);
  const workspace = observation.workspace!;
  const failed: IntegrationVerificationExecutionResult = {
    status: 'failed', stopped: true, integrationId: original.intent.integrationPlan!.integrationId,
    commitSha: workspace.currentHead, treeSha: workspace.facts.tree,
    targetBase: source.targetBaseline, targetBaseline: source.targetBaseline, inputDigest: source.inputDigest,
    verificationPlan: { id: 'original-plan', digest: digest('a') },
    verificationResult: { id: 'original-failed-result', digest: digest('b') },
  };
  const start = vi.fn(async () => failed);
  const service = createIntegrationVerificationService({
    atomic: f.box.atomic, journal: createSqliteGitIntegrationJournal(f.box.session),
    executor: { start }, readAuthorization: () => true, nowUtcMs: () => NOW + 10,
  });
  const request = { projectId, operationId, ownerId, ownerVersion, verificationPlan: policy, targets: policy.selectedCheckKeys };
  expect(await service.run(request)).toMatchObject({ outcome: 'failed', reason: 'verification_failed' });
  expect(readOperation()).toMatchObject({ status: 'failed', reasonCode: 'verification_failed' });
  expect(readSource().status).toBe('blocked');

  // Seed only the DAG admission row missing from the shared deterministic fixture.
  // All writes below target the fixture's isolated SQLite database, never a Host.
  f.box.session.transactWrite('reverification-test.seed-claim', () => {
    f.box.session.database.prepare(`INSERT INTO integration_execution_claims
      (project_id,operation_id,run_id,source_plan_id,owner_id,owner_version,intent,admission,
       verification_started,verification_result,reason,created_at)
      VALUES(?,?,?,?,?,?,?,'owned',1,?,'verification_failed',?)`)
      .run(projectId, operationId, runId, sourcePlanId, ownerId, ownerVersion,
        JSON.stringify(original.intent), JSON.stringify(failed), NOW);
  });
  const store = createSqliteIntegrationReverificationStore(f.box.session);
  const input: IntegrationReverificationInput = {
    projectId, attemptId: randomUUID(), operationId, runId, ownerId, ownerVersion,
    head: workspace.currentHead, tree: workspace.facts.tree, inputDigest: source.inputDigest,
    policyDigest: digest('c'), sourcePlanRevision: readSource().revision, startedAt: NOW + 20,
  };
  const candidate = () => ({ operation: readOperation(), sourcePlan: readSource(), sourcePlanId, observation });
  const claim = () => f.box.session.database.prepare(`SELECT * FROM integration_execution_claims
    WHERE project_id=? AND operation_id=?`).get(projectId, operationId);
  const snapshot = () => ({ operation: readOperation(), claim: claim() });
  const create = (value = input) => f.box.session.transactWrite('reverification-test.create', () => store.createInTransaction(value));
  const settle = (result: IntegrationVerificationExecutionResult) =>
    f.box.session.transactWrite('reverification-test.settle', () => store.settleInTransaction(projectId, input.attemptId, result));
  const passed: IntegrationVerificationExecutionResult = {
    ...failed, status: 'passed', verificationPlan: { id: 'retry-plan', digest: digest('d') },
    verificationResult: { id: 'retry-passed-result', digest: digest('e') },
  };
  return { f, input, store, failed, passed, service, request, start, candidate, readSource, snapshot, create, settle };
}

describe('integration reverification with real SQLite/Git and verification service', () => {
  it('binds passing evidence to a repair commit while retaining the failed candidate', async () => {
    const f = await failedFixture();
    const before = f.snapshot();
    const candidate = f.candidate();
    const path = candidate.observation.workspace!.path;
    writeFileSync(join(path, 'repair.txt'), 'repair\n');
    git(path, 'add', '--', 'repair.txt');
    git(path, 'commit', '-m', 'Repair integration candidate');
    const head = git(path, 'rev-parse', 'HEAD');
    const tree = git(path, 'rev-parse', 'HEAD^{tree}');
    expect(git(path, 'rev-parse', 'HEAD^')).toBe(f.input.head);
    f.create({ ...f.input, head, tree });
    expect(() => f.settle(f.passed)).toThrow(expect.objectContaining({ details: { reason: 'result_identity_conflict' } }));
    const verified = { ...f.passed, commitSha: head, treeSha: tree };
    validateExecutionResult(verified, candidate);
    f.f.box.atomic.transact('reverification-test.bind-repair', tx => {
      f.store.settleInTransaction(f.input.projectId, f.input.attemptId, verified);
      tx.updateIntegrationPlanResult({ projectId: f.input.projectId, integrationId: candidate.sourcePlanId,
        expectedRevision: candidate.sourcePlan.revision, operationId: f.input.operationId,
        ownerId: f.input.ownerId, ownerVersion: f.input.ownerVersion,
        integrationResult: oldIntegrationResult(candidate, verified) });
    });
    expect(f.readSource()).toMatchObject({ status: 'integration_passed', integrationResult: { commitSha: head, treeSha: tree } });
    expect(f.snapshot()).toEqual(before);
  });

  it('keeps the original failed operation and claim while storing independent passing evidence', async () => {
    const f = await failedFixture();
    const before = f.snapshot();
    f.create();
    validateExecutionResult(f.passed, f.candidate());
    f.settle(f.passed);
    const candidate = f.candidate();
    const source = f.f.box.atomic.transact('reverification-test.update-source', tx => tx.updateIntegrationPlanResult({
      projectId: f.input.projectId, integrationId: candidate.sourcePlanId,
      expectedRevision: candidate.sourcePlan.revision, operationId: f.input.operationId,
      ownerId: f.input.ownerId, ownerVersion: f.input.ownerVersion,
      integrationResult: oldIntegrationResult(candidate, f.passed),
    }));
    expect(source).toMatchObject({ status: 'integration_passed', integrationResult: {
      operationId: f.input.operationId, ownerId: f.input.ownerId, ownerVersion: f.input.ownerVersion,
      commitSha: f.input.head, treeSha: f.input.tree, inputDigest: f.input.inputDigest,
      verificationEvidence: { resultRef: f.passed.verificationResult, planRef: f.passed.verificationPlan },
    } });
    expect(f.store.read(f.input.projectId, f.input.attemptId)).toMatchObject({ ...f.input, result: f.passed });
    expect(f.snapshot()).toEqual(before);
    expect(JSON.parse((before.claim as { verification_result: string }).verification_result)).toEqual(f.failed);
  });

  it('the original service replays its failed result without rerunning verification', async () => {
    const f = await failedFixture();
    const before = f.snapshot();
    await expect(f.service.run(f.request)).resolves.toMatchObject({ outcome: 'failed', reason: 'verification_failed' });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.snapshot()).toEqual(before);
  });

  it('replays the same attempt durably and rejects changed attempt identity or replacement results', async () => {
    const f = await failedFixture();
    const before = f.snapshot();
    f.create();
    f.settle(f.passed);
    const freshStore = createSqliteIntegrationReverificationStore(f.f.box.session);
    expect(freshStore.read(f.input.projectId, f.input.attemptId)?.result).toEqual(f.passed);
    expect(f.create().result).toEqual(f.passed);
    expect(f.settle(f.passed).result).toEqual(f.passed);
    for (const changed of [
      { head: 'f'.repeat(40) }, { policyDigest: digest('f') }, { inputDigest: digest('f') },
    ]) {
      expect(() => f.create({ ...f.input, ...changed })).toThrow(expect.objectContaining({
        details: { reason: 'attempt_identity_conflict' },
      }));
    }
    expect(() => f.settle({ ...f.passed, verificationResult: f.failed.verificationResult }))
      .toThrow(expect.objectContaining({ details: { reason: 'result_conflict' } }));
    expect(f.store.read(f.input.projectId, f.input.attemptId)?.result).toEqual(f.passed);
    expect(f.snapshot()).toEqual(before);
  });

  it('rejects a different owner or Run and permits only one active attempt per operation', async () => {
    const f = await failedFixture();
    const before = f.snapshot();
    for (const changed of [{ ownerId: 'different-owner' }, { ownerVersion: f.input.ownerVersion + 1 }, { runId: 'different-run' }]) {
      expect(() => f.create({ ...f.input, ...changed })).toThrow(expect.objectContaining({
        details: { reason: 'source_not_failed_or_identity_changed' },
      }));
    }
    f.create();
    expect(() => f.create({ ...f.input, attemptId: randomUUID() })).toThrow(expect.objectContaining({
      details: { reason: 'attempt_active' },
    }));
    expect(f.snapshot()).toEqual(before);
  });

  it.each(['head', 'tree', 'input', 'stop'] as const)('does not store a passing result with changed %s facts', async change => {
    const f = await failedFixture();
    const before = f.snapshot();
    f.create();
    const changed = { ...f.passed,
      ...(change === 'head' ? { commitSha: 'f'.repeat(40) } : {}),
      ...(change === 'tree' ? { treeSha: 'f'.repeat(40) } : {}),
      ...(change === 'input' ? { inputDigest: digest('f') } : {}),
      ...(change === 'stop' ? { stopped: false } : {}),
    };
    expect(() => f.settle(changed)).toThrow(expect.objectContaining({ details: {
      reason: change === 'stop' ? 'verification_stop_unconfirmed' : 'result_identity_conflict',
    } }));
    expect(f.store.read(f.input.projectId, f.input.attemptId)?.result).toBeNull();
    expect(f.readSource().status).toBe('blocked');
    expect(f.snapshot()).toEqual(before);
  });
});
