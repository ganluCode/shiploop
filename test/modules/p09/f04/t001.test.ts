import { describe, expect, expectTypeOf, it } from 'vitest';
import { PublicError, mapToPublicError } from '../../../../packages/core/src/ports/commands.js';
import { EXECUTION_RESUME_REJECTED_REASONS } from '../../../../packages/core/src/ports/execution-resume.js';
import { FINALIZATION_RETRY_REJECTED_REASONS } from '../../../../packages/core/src/ports/finalization-retry.js';
import { CONTINUE_REJECTION_CODES, HOST_STOP_REJECTION_MAPPING, hostStopRejection, legacyRejection, selectRejection } from '../../../../packages/core/src/ports/run-verification-poc/rejections.js';
import { EXECUTION_RUN_STATUSES } from '../../../../packages/core/src/ports/execution-store.js';
import { VERIFICATION_BATCH_STATUSES } from '../../../../packages/core/src/ports/verification-store.js';
import { projectRun, projectVerification } from '../../../../packages/core/src/ports/run-verification-poc/index.js';
import { EVENT_OPERATIONS, RUN_STATES, VERIFICATION_STATES } from '../../../../packages/core/src/ports/run-verification-poc/contract.js';
import type { RunEvent, VerificationEvent, RunProjectionFacts, VerificationProjectionFacts } from '../../../../packages/core/src/ports/run-verification-poc/contract.js';

const stop: NonNullable<RunProjectionFacts['stop']> = {
  runId: 'run-1', operationId: 'stop-1', status: 'stopped', stopConfirmed: true,
  evidenceRef: 'evidence-1', checkedAtUtcMs: 1, recordsSettled: true, resourcesReleasable: true,
};
const run = (status: string, changes: Partial<RunProjectionFacts> = {}): RunProjectionFacts => ({
  run: { id: 'run-1', status }, phase: 'persisted', stop: null, ...changes,
});
const verification = (changes: Partial<VerificationProjectionFacts> = {}): VerificationProjectionFacts => ({
  batch: { status: 'passed' }, machine: { status: 'passed', machinePassed: true, category: 'passed', diagnostic: false },
  evidence: 'current', approval: 'allowed', classification: 'passed', repair: 'denied', ...changes,
});
const rejected = (reason: string) => ({ kind: 'rejected', reason, persistentWrite: false });

describe('stable rejection compatibility', () => {
  it.each(EXECUTION_RESUME_REJECTED_REASONS)('preserves resume reason %s', reason => {
    const error = legacyRejection('execution.resume', reason);
    expect(error.operation).toBe('execution.resume');
    expect(error.toErrorShape()).toMatchObject({ code: 'conflict', details: { reason } });
    expect(error.httpStatus).toBe(409);
  });
  it.each(FINALIZATION_RETRY_REJECTED_REASONS)('preserves retryFinal reason %s', reason => {
    expect(legacyRejection('execution.retryFinal', reason).toErrorShape()).toMatchObject({ code: 'conflict', details: { reason } });
  });
  it.each(Object.entries(CONTINUE_REJECTION_CODES))('preserves continue reason %s', (reason, code) => {
    expect(legacyRejection('task.verification.continue', reason).toErrorShape()).toMatchObject({ code, details: { reason } });
  });
  it.each([
    ['lifecycle_starting', 'not_ready', 'reason'],
    ['stop_in_progress', 'resource_busy', 'reasonCode'],
    ['command_digest_conflict', 'conflict', 'reason'],
    ['quiesce_not_confirmed', 'resource_busy', 'reasonCode'],
    ['stop_teardown_unconfirmed', 'internal', 'reason'],
  ] as const)('preserves Host stop %s', (reason, code, field) => {
    expect(HOST_STOP_REJECTION_MAPPING[reason]).toEqual({ code, field });
    const error = hostStopRejection(reason);
    expect(error).toEqual({ code, operation: 'host.stop', details: { [field]: reason } });
  });
  it('keeps the existing service winner, including its stage-dependent priority and receipt semantics', () => {
    const authorization = new PublicError('forbidden', 'execution.resume', undefined, { details: { reason: 'authorization_invalid' } });
    expect(selectRejection('execution.resume', authorization, ['model_facts_conflict'])).toBe(authorization);
    const stale = legacyRejection('execution.pause', 'stale_revision');
    expect(selectRejection('execution.pause', stale, ['model_facts_missing'])).toBe(stale);
    expect(selectRejection('execution.resume', null, [])).toBeNull();
    // Terminal pause/cancel is a completed no-op in the old path, not a newly fabricated rejection.
    expect(legacyRejection('execution.pause', 'already_terminal').code).toBe('internal');
  });
  it('uses bounded model reasons with deterministic conflict > unknown > missing priority', () => {
    for (const operation of ['execution.resume', 'execution.retryFinal', 'execution.pause', 'execution.cancel', 'task.verification.continue', 'host.stop'] as const) {
      const error = selectRejection(operation, null, ['model_facts_missing', 'model_facts_conflict', 'model_facts_unknown']);
      expect(error?.operation).toBe(operation);
      expect(error?.toErrorShape()).toEqual({ code: 'conflict', message: '请求冲突', details: { reason: 'model_facts_conflict' } });
      expect(selectRejection(operation, null, ['model_facts_missing', 'model_facts_unknown'])?.details).toEqual({ reason: 'model_facts_unknown' });
      expect(selectRejection(operation, null, ['model_facts_missing'])?.details).toEqual({ reason: 'model_facts_missing' });
    }
  });
  it('never serializes unknown reason text or internal snapshots', () => {
    const error = legacyRejection('execution.resume', '/private/secret?credential=hidden');
    expect(error.toErrorShape()).toMatchObject({ code: 'internal', details: { reason: 'model_facts_unknown' } });
    expect(JSON.stringify(error.toErrorShape())).not.toContain('private');
    expect(mapToPublicError(error, { operation: 'commands.submit' })).toBe(error);
  });
});

describe('Run/Verification PoC compatibility contract', () => {
  it('events carry intent and identity without caller-reported gate assertions', () => {
    type KeysOfUnion<T> = T extends T ? keyof T : never;
    type GateClaims = 'gates' | 'budgetPassed' | 'authorized' | 'stopConfirmed' | 'approvalPassed' | 'machinePassed';
    expectTypeOf<Extract<KeysOfUnion<RunEvent>, GateClaims>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<KeysOfUnion<VerificationEvent>, GateClaims>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<RunEvent, { type: 'retry-final' }>['historicalRunId']>().toEqualTypeOf<string>();
  });
  it('retains interrupted even when a matching stopped operation has been confirmed', () => {
    expect(projectRun(run('interrupted', { stop }))).toMatchObject({ value: { state: 'interrupted', persistedStatus: 'interrupted' } });
    expect(projectRun(run('cancelling', { stop: { ...stop, status: 'uncertain', stopConfirmed: null } }))).toMatchObject({ value: { state: 'stopping' } });
  });
  it('preserves original verification facts on both mapped and rejected paths', () => {
    for (const facts of [verification(), verification({ evidence: 'invalid' }), verification({ approval: 'required' })]) {
      const before = structuredClone(facts);
      Object.freeze(facts);
      projectVerification(facts);
      expect(facts).toEqual(before);
    }
  });
  it('covers all required model states independently of storage enums', () => {
    expect(RUN_STATES).toEqual(['queued', 'preflight', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'interrupted', 'failed', 'completed']);
    expect(VERIFICATION_STATES).toEqual(['pending', 'running', 'passed', 'failed', 'repair_required', 'manual_approval_required', 'error', 'inconclusive']);
    expect(EXECUTION_RUN_STATUSES).not.toContain('preflight');
    expect(VERIFICATION_BATCH_STATUSES).not.toContain('repair_required');
  });
  const mappings = { queued: 'queued', running: 'running', pausing: 'pausing', paused: 'paused', cancelling: 'stopping',
    cancelled: 'stopped', succeeded: 'completed', failed: 'failed', interrupted: 'interrupted' };
  it.each(EXECUTION_RUN_STATUSES)('projects persisted Run %s without rewriting it', status => {
    const facts = run(status, { stop: status === 'cancelled' ? stop : null });
    const before = structuredClone(facts);
    expect(projectRun(facts)).toEqual({ kind: 'mapped', persistentWrite: false,
      value: { state: mappings[status], runId: 'run-1', persistedStatus: status } });
    expect(facts).toEqual(before);
  });
  it('preflight is a transient phase, including before a Run exists', () => {
    expect(projectRun({ run: null, phase: 'preflight', stop: null })).toEqual({ kind: 'mapped', persistentWrite: false,
      value: { state: 'preflight', runId: null, persistedStatus: null } });
    expect(projectRun(run('queued', { phase: 'preflight' }))).toMatchObject({ value: { state: 'preflight', persistedStatus: 'queued' } });
    expect(projectRun({ run: null, phase: 'persisted' })).toEqual(rejected('model_facts_missing'));
    expect(projectRun(run('succeeded', { phase: 'preflight' }))).toEqual(rejected('model_facts_conflict'));
  });
  it('unknown or missing facts fail closed', () => {
    expect(projectRun(run('future'))).toEqual(rejected('model_facts_unknown'));
    expect(projectRun(run('cancelled'))).toEqual(rejected('model_facts_missing'));
    expect(projectRun(run('cancelled', { stop: undefined }))).toEqual(rejected('model_facts_missing'));
    expect(projectRun(run('cancelled', { stop: { ...stop, stopConfirmed: null } }))).toEqual(rejected('model_facts_unknown'));
    expect(projectRun(run('cancelled', { stop: { ...stop, evidenceRef: null } }))).toEqual(rejected('model_facts_missing'));
  });
  it.each([
    { runId: 'other' }, { status: 'uncertain' as const }, { status: 'stopping' as const },
    { stopConfirmed: false }, { recordsSettled: false }, { resourcesReleasable: false },
  ])('rejects conflicting stopped facts %j, retaining the original record', changes => {
    const facts = run('cancelled', { stop: { ...stop, ...changes } });
    const before = structuredClone(facts);
    expect(projectRun(facts)).toEqual(rejected('model_facts_conflict'));
    expect(facts).toEqual(before);
  });
  it.each(['succeeded', 'failed', 'running', 'paused'])('does not accept contradictory stop facts for %s', status => {
    expect(projectRun(run(status, { stop }))).toEqual(rejected('model_facts_conflict'));
  });
  it.each(VERIFICATION_BATCH_STATUSES)('preserves batch %s separately from the workflow', status => {
    const terminal = status !== 'running';
    const facts = verification({ batch: { status }, machine: terminal ? {
      status, machinePassed: status === 'passed', category: status === 'passed' ? 'passed' : 'check_not_passed', diagnostic: false,
    } : null, classification: status === 'passed' ? 'passed' : status === 'failed' ? 'code_failure' : 'non_code_failure' });
    expect(projectVerification(facts)).toMatchObject({ kind: 'mapped', persistentWrite: false,
      value: { state: status, batchStatus: status, machinePassed: status === 'passed', businessAllowed: status === 'passed' } });
  });
  it('pending means no batch started and cannot hide prior machine evidence', () => {
    expect(projectVerification(verification({ batch: null, machine: null, classification: null }))).toMatchObject({ value: { state: 'pending', batchStatus: null, businessAllowed: false } });
    expect(projectVerification(verification({ batch: null }))).toEqual(rejected('model_facts_conflict'));
  });
  it('separates machine passed, current evidence and current human approval', () => {
    expect(projectVerification(verification({ approval: 'required' }))).toMatchObject({ value: {
      state: 'manual_approval_required', machinePassed: true, batchStatus: 'passed', businessAllowed: false,
    } });
    expect(projectVerification(verification({ approval: 'unknown' }))).toEqual(rejected('model_facts_unknown'));
    expect(projectVerification(verification({ evidence: 'invalid' }))).toEqual(rejected('model_facts_conflict'));
    expect(projectVerification(verification({ evidence: 'unknown' }))).toEqual(rejected('model_facts_unknown'));
  });
  it('repair requires the existing code failure classification and current authorization/budget', () => {
    const facts = verification({ batch: { status: 'failed' }, machine: {
      status: 'failed', machinePassed: false, category: 'check_not_passed', diagnostic: false,
    }, classification: 'code_failure', repair: 'authorized' });
    expect(projectVerification(facts)).toMatchObject({ value: { state: 'repair_required', batchStatus: 'failed', businessAllowed: false } });
    expect(projectVerification({ ...facts, repair: 'denied' })).toMatchObject({ value: { state: 'failed' } });
    expect(projectVerification({ ...facts, repair: 'unknown' })).toEqual(rejected('model_facts_unknown'));
    expect(projectVerification({ ...facts, classification: 'non_code_failure' })).toMatchObject({ value: { state: 'failed' } });
    expect(projectVerification({ ...facts, approval: 'required' })).toMatchObject({ value: { state: 'manual_approval_required' } });
  });
  it('infrastructure failures do not become code repair or business success', () => {
    for (const status of ['error', 'inconclusive'] as const) {
      expect(projectVerification(verification({ batch: { status }, machine: {
        status, machinePassed: false, category: 'runtime_error', diagnostic: false,
      }, classification: 'non_code_failure', repair: 'authorized' }))).toMatchObject({ value: { state: status, businessAllowed: false } });
    }
  });
  it('rejects missing, unknown and contradictory verification facts', () => {
    expect(projectVerification(verification({ batch: { status: 'future' } }))).toEqual(rejected('model_facts_unknown'));
    expect(projectVerification(verification({ machine: null }))).toEqual(rejected('model_facts_missing'));
    expect(projectVerification(verification({ batch: { status: 'failed' } }))).toEqual(rejected('model_facts_conflict'));
    expect(projectVerification(verification({ machine: { status: 'passed', machinePassed: false, category: 'passed', diagnostic: false } }))).toEqual(rejected('model_facts_conflict'));
    expect(projectVerification(verification({ machine: { status: 'passed', machinePassed: true, category: 'diagnostic_only', diagnostic: true } }))).toEqual(rejected('model_facts_conflict'));
  });
  it('freezes actual command semantics without inventing retry-verification CLI operations', () => {
    expect(EVENT_OPERATIONS['retry-final']).toEqual({ operation: 'execution.retryFinal', effect: 'new-finalization-only-run' });
    expect(EVENT_OPERATIONS['retry-verification']).toEqual({ operation: 'execution.resume', effect: 'verification-recovery' });
    expect(EVENT_OPERATIONS['continue-passed']).toEqual({ operation: 'task.verification.continue', effect: 'reuse-current-passed' });
    expect(EVENT_OPERATIONS.stop.operation).toBe('execution.cancel');
    expect(EVENT_OPERATIONS['graceful-shutdown'].effect).toBe('drain-only');
    expect(Object.values(EVENT_OPERATIONS).map(entry => entry.operation)).not.toContain('resolution.retryVerification');
  });
});
