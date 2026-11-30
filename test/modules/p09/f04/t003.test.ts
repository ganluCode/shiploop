import { describe, expect, it } from 'vitest';
import * as poc from '../../../../packages/core/src/ports/run-verification-poc/index.js';
import { aggregateMachineVerification } from '../../../../packages/core/src/application/verification-aggregate.js';
import type { MachineVerificationInput } from '../../../../packages/core/src/ports/verification-aggregate.js';

const identity = Object.freeze({ projectId: 'p', runId: 'r', attemptId: 'a', owner: 'o', hostInstanceId: 'h', executionVersion: 2, verificationBatchId: 'v' });
const code = { headCommit: 'head', codeDigest: 'code', executionDigest: 'policy' };
const input: MachineVerificationInput = {
  runtime: { result: { schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0, signal: null, durationMs: 1, usage: null, lastEventSequence: 1 }, failure: null, stopped: { schemaVersion: 1, confirmed: true, checkedAtUtc: '2026-01-01T00:00:00Z', detail: null } },
  workspaceHeld: true, beforeIdentity: code, afterIdentity: code,
  plan: { status: 'ready', selectedChecks: [{ checkKey: 'unit', required: true }] },
  results: [{ checkKey: 'unit', status: 'passed', outputArtifactId: 'artifact' } as never],
  evidence: { unit: { status: 'complete', reference: 'evidence' } }, testCounts: { unit: 2 },
};
const sample = (overrides: Partial<MachineVerificationInput> = {}) => Object.freeze(aggregateMachineVerification({ ...input, ...overrides }));
const facts = (machine = sample(), extra = {}) => Object.freeze({ identity, currentIdentity: identity, machine, classification: machine.status === 'passed' ? 'passed' as const : 'non_code_failure' as const, evidence: 'current' as const, approval: 'allowed' as const, repair: 'denied' as const, stop: 'confirmed' as const, observationDigest: 'obs', ...extra });
const finish = { type: 'finish' as const, verificationBatchId: 'v', executionVersion: 2 };

describe('Verification workflow model', () => {
  it('exports a real XState model and registered transition entry', () => {
    expect(typeof poc.createVerificationMachine).toBe('function');
    expect(typeof poc.decideVerificationTransition).toBe('function');
  });
  it('keeps machine evidence separate from current approval and repair decisions', () => {
    const machine = sample();
    const f = facts(machine);
    expect(poc.decideVerificationTransition('running', finish, f)).toMatchObject({ kind: 'allowed', target: 'passed', machine });
    expect(poc.decideVerificationTransition('running', finish, facts(machine, { approval: 'required' }))).toMatchObject({ target: 'manual_approval_required', machine });
    const failed = sample({ results: [{ checkKey: 'unit', status: 'failed', outputArtifactId: 'artifact' } as never] });
    expect(poc.decideVerificationTransition('running', finish, facts(failed, { classification: 'code_failure', repair: 'authorized' }))).toMatchObject({ target: 'repair_required', machine: failed });
    expect(poc.decideVerificationTransition('running', finish, facts(failed, { classification: 'code_failure', repair: 'denied' }))).toMatchObject({ target: 'failed' });
    expect(machine.status).toBe('passed');
  });
  it('retains diagnosable non-success results for incomplete checks and runtime failure', () => {
    const samples = [sample({ plan: { status: 'ready', selectedChecks: [] } }), sample({ testCounts: { unit: 0 } }), sample({ results: [{ checkKey: 'unit', status: 'not_run', outputArtifactId: null } as never] }), sample({ evidence: { unit: { status: 'incomplete' } } }), sample({ afterIdentity: { ...code, codeDigest: 'changed' } }), sample({ afterIdentity: { ...code, executionDigest: 'changed' } }), sample({ runtime: { ...input.runtime, failure: { kind: 'provider', reason: 'failed' } } })];
    for (const machine of samples) expect(poc.decideVerificationTransition('running', finish, facts(machine))).toMatchObject({ kind: 'allowed', target: machine.status, reason: machine.category, machine });
    expect(poc.decideVerificationTransition('running', finish, facts(sample(), { stop: 'unknown' }))).toMatchObject({ target: 'inconclusive', reason: 'stop_unknown' });
    expect(poc.decideVerificationTransition('running', finish, facts(sample(), { evidence: 'invalid' }))).toMatchObject({ target: 'inconclusive', reason: 'evidence_invalid' });
    expect(poc.decideVerificationTransition('running', finish, facts(sample(), { stop: 'cancelled' }))).toMatchObject({ target: 'inconclusive', reason: 'cancelled' });
    expect(poc.decideVerificationTransition('running', finish, facts(sample(), { approval: 'unknown' }))).toMatchObject({ target: 'inconclusive', reason: 'approval_unknown' });
  });
  it('rejects stale, foreign and repeated completions and creates only a checked recovery intent', () => {
    const f = facts();
    expect(poc.decideVerificationTransition('running', { ...finish, executionVersion: 1 }, f)).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
    expect(poc.decideVerificationTransition('running', { ...finish, verificationBatchId: 'old' }, f)).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
    expect(poc.decideVerificationTransition('passed', finish, f)).toMatchObject({ kind: 'rejected' });
    expect(poc.decideVerificationTransition('running', finish, { ...f, currentIdentity: { ...identity, owner: 'new-owner' } })).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
    expect(poc.decideVerificationTransition('pending', { type: 'start' }, f)).toMatchObject({ target: 'running' });
    expect(poc.decideVerificationTransition('manual_approval_required', { type: 'continue-passed', verificationBatchId: 'v', observationDigest: 'obs' }, f)).toMatchObject({ target: 'passed', next: { kind: 'reuse-passed' } });
    expect(poc.decideVerificationTransition('manual_approval_required', { type: 'continue-passed', verificationBatchId: 'v', observationDigest: 'old' }, f)).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
    expect(poc.decideVerificationTransition('failed', { type: 'retry-verification' }, { ...f, currentIdentity: identity })).toMatchObject({ kind: 'allowed', target: 'failed', next: { kind: 'delegate-resume', operation: 'execution.resume', mode: 'verification-recovery' } });
    expect(poc.decideVerificationTransition('failed', { type: 'retry-verification' }, { ...f, currentIdentity: { ...identity, executionVersion: 3 } })).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
  });
});
